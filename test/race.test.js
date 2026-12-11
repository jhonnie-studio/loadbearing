// Runs the real service.js and store.js against an in-memory Jira, so concurrent checks can be
// interleaved exactly: an open plan page polls (Confluence side) while a Jira event is handled.
import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

const props = new Map();
let comments = [];
let queue = [];
let count = 0; // what the watched JQL returns
let gate = null; // when set, the next search waits for it after reading the count
let failRead = null; // property name whose reads fail

const reply = (status, body) => ({ status, ok: status < 300, json: async () => structuredClone(body), text: async () => '' });

async function requestJira(path, { method = 'GET', body } = {}) {
  const prop = path.match(/^\/rest\/api\/3\/project\/(\w+)\/properties\/(.+)$/);
  if (prop) {
    const key = `${prop[1]}/${prop[2]}`;
    if (method === 'PUT') { props.set(key, JSON.parse(body)); return reply(200, {}); }
    if (method === 'DELETE') { props.delete(key); return reply(204); }
    if (failRead && prop[2] === failRead) return reply(503, {});
    return props.has(key) ? reply(200, { value: props.get(key) }) : reply(404, {});
  }
  if (path === '/rest/api/3/search/jql') {
    const { jql } = JSON.parse(body);
    if (jql.includes('launch')) return reply(200, { issues: [{ key: 'T-1' }, { key: 'T-2' }] });
    const issues = Array.from({ length: count }, (_, i) => ({ key: `B-${i}` }));
    if (gate) { const g = gate; gate = null; await g; }
    return reply(200, { issues });
  }
  const c = path.match(/issue\/([\w-]+)\/comment$/);
  if (c) { comments.push(`${c[1]} ${JSON.stringify(JSON.parse(body)).includes('just broke') ? 'broke' : 'holds'}`); return reply(201, {}); }
  if (path.startsWith('/rest/api/3/project/search')) return reply(200, { values: [{ key: 'TT' }], isLast: true });
  return reply(204);
}

const kv = new Map();
mock.module('@forge/api', {
  defaultExport: { asApp: () => ({ requestJira }), asUser: () => ({ requestConfluence: async () => reply(404, {}) }) },
  namedExports: { route: (s, ...v) => String.raw({ raw: s }, ...v) },
});
mock.module('@forge/kvs', { namedExports: { kvs: { get: async (k) => kv.get(k), set: async (k, v) => { kv.set(k, v); } } } });
mock.module('@forge/events', { namedExports: { Queue: class { async push(e) { queue.push(e.body); } } } });

const { evaluate, deliverNotification, register } = await import('../src/backend/service.js');
const { getAssumption } = await import('../src/backend/store.js');

const config = { statement: 'fewer than 3 bugs', checkType: 'count', jql: 'project = TT AND labels = bug', op: '<', threshold: '3', impactJql: 'project = TT AND labels = launch', owner: 'u1' };
const drain = async () => { while (queue.length) { const q = queue.shift(); await deliverNotification(q.id, q.home); } };
const read = () => getAssumption('a1', 'TT');
const jiraCheck = async () => { await evaluate(await read(), 'Jira issue'); await drain(); };
/** An open page reads the record, then its Jira search is slow. Returns a function that lets it finish. */
const slowPagePoll = async () => {
  let release;
  const a = await read();
  gate = new Promise((r) => { release = r; });
  const done = evaluate(a, 'live check', { notify: false });
  await new Promise((r) => setTimeout(r, 5));
  return async () => { release(); await done; };
};

beforeEach(async () => {
  props.clear(); kv.clear(); comments = []; queue = []; count = 0; gate = null; failRead = null;
  await register({ id: 'a1', pageId: null, config });
});

test('race: a page check that started before the break does not make the comment repeat', async () => {
  count = 3;
  const finishPoll = await slowPagePoll();
  await jiraCheck();
  assert.deepEqual(comments, ['T-1 broke', 'T-2 broke']);
  await finishPoll(); // saves what it read before the notification
  await jiraCheck(); // the follow-up check, a few seconds after the Jira event
  assert.deepEqual(comments, ['T-1 broke', 'T-2 broke']);
});

test('race: each real flip is told once, whatever page checks are running', async () => {
  for (const [n, word] of [[3, 'broke'], [0, 'holds'], [3, 'broke'], [0, 'holds']]) {
    comments = [];
    const finishPoll = await slowPagePoll();
    count = n;
    await jiraCheck();
    await finishPoll();
    await jiraCheck();
    assert.deepEqual(comments, [`T-1 ${word}`, `T-2 ${word}`]);
  }
});

test('race: a check that started earlier does not put its older result back', async () => {
  const finishPoll = await slowPagePoll(); // counted 0 bugs
  await new Promise((r) => setTimeout(r, 5));
  count = 3;
  await jiraCheck();
  await finishPoll();
  const a = await read();
  assert.equal(a.state, 'broken');
  assert.deepEqual(a.history.map((h) => h.state), ['holding', 'broken']);
});

test('work that 4.0 already told about a break is not told again after the upgrade', async () => {
  const [a] = props.get('TT/tripwire.assumptions');
  Object.assign(a, { state: 'broken', notified: 'broken' });
  count = 3;
  await jiraCheck();
  assert.deepEqual(comments, []);
  count = 0;
  await jiraCheck();
  assert.deepEqual(comments, ['T-1 holds', 'T-2 holds']);
});

test('a changed definition starts over: its first break is told', async () => {
  count = 3;
  await jiraCheck();
  comments = [];
  await register({ id: 'a1', pageId: null, config: { ...config, threshold: '2' } });
  await jiraCheck();
  assert.deepEqual(comments, ['T-1 broke', 'T-2 broke']);
});

test('a failed read of the project neither wipes other assumptions nor repeats a comment', async () => {
  await register({ id: 'a2', pageId: null, config: { ...config, statement: 'second' } });
  count = 3;
  const a = await read();
  failRead = 'tripwire.assumptions';
  await assert.rejects(evaluate(a, 'Jira issue'));
  failRead = null;
  assert.equal(props.get('TT/tripwire.assumptions').length, 2);
  await jiraCheck();
  assert.equal(comments.length, 2);
  failRead = 'loadbearing.notified.a1';
  await jiraCheck();
  assert.equal(comments.length, 2);
});
