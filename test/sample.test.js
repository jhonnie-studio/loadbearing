import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ISSUES, issueFields, loadSamplePlan, macroStorage, PAGE_TITLE, pageStorage, sampleAssumptions, SampleError, sampleId } from '../src/backend/sample.js';
import { homeProject, judge, normalizeConfig, validate } from '../src/backend/engine.js';

const APP = { appId: 'app-1', environmentId: 'env-1', environmentType: 'PRODUCTION' };

/** A pretend site that records every write. */
function site(over = {}) {
  const s = { record: null, page: null, issues: {}, assumptions: [], rechecks: 0, log: [], n: 0 };
  s.deps = {
    today: () => '2026-12-11',
    app: () => APP,
    readRecord: async () => structuredClone(s.record),
    writeRecord: async (r) => { s.record = structuredClone(r); },
    projectExists: async () => true,
    readAssumptions: async () => s.assumptions,
    findPage: async () => s.page,
    findSpaces: async () => ['10'],
    createPage: async ({ title, body }) => { s.log.push('page'); s.page = { id: '99', title, body, url: 'https://site/wiki/99' }; return s.page; },
    findIssues: async () => ({ ...s.issues }),
    createIssues: async (project, specs) => {
      const created = Object.fromEntries(specs.map((i) => [i.slot, `${project}-${++s.n}`]));
      Object.assign(s.issues, created);
      s.log.push(`issues:${specs.map((i) => i.slot).join(',')}`);
      return { created, error: null };
    },
    watch: async ({ id, def }) => { s.log.push('watch'); s.assumptions.push({ id, def }); },
    recheckSoon: async () => { s.rechecks += 1; },
    ...over,
  };
  return s;
}
const go = (s, projectKey = 'OPS') => loadSamplePlan(s.deps, { projectKey, owner: 'me' });

test('sample: one click makes the page, 7 issues and 3 assumptions, breaking bugs last', async () => {
  const s = site();
  const r = await go(s);
  assert.equal(r.createdIssues, 7);
  assert.equal(s.assumptions.length, 3);
  assert.deepEqual(s.log, ['issues:launch-1,launch-2,content-1,content-2,bug-1', 'page', 'watch', 'watch', 'watch', 'issues:bug-2,bug-3']);
  assert.equal(s.rechecks, 1);
});

test('sample: a second click, even with another project, creates nothing', async () => {
  const s = site();
  await go(s);
  const before = s.log.length;
  const r = await go(s, 'WEB');
  assert.equal(s.log.length, before);
  assert.equal(r.project, 'OPS');
  assert.equal(r.createdIssues, 0);
  assert.equal(r.createdPage, false);
});

test('sample: it still opens after the person adds an assumption of their own to that project', async () => {
  const s = site();
  await go(s);
  s.assumptions.push({ id: 'my-own' });
  assert.equal((await go(s)).pageUrl, 'https://site/wiki/99');
});

test('sample: after the app storage is lost, the existing page and issues are reused', async () => {
  const s = site();
  await go(s);
  s.record = null;
  const before = s.log.length;
  await go(s);
  assert.equal(s.log.length, before);
});

test('sample: a run that failed half-way continues without duplicates', async () => {
  const s = site();
  const createPage = s.deps.createPage;
  s.deps.createPage = async () => { throw new Error('Confluence 500'); };
  await assert.rejects(go(s), /Confluence 500/);
  s.deps.createPage = createPage;
  const r = await go(s);
  assert.equal(r.createdIssues, 2);
  assert.equal(Object.keys(s.issues).length, 7);
  assert.equal(s.n, 7);
});

test('sample: a partly failed issue creation is reported and the created issues are remembered', async () => {
  const s = site({ createIssues: async () => ({ created: { 'launch-1': 'OPS-1' }, error: 'Component is required.' }) });
  await assert.rejects(go(s), (e) => e instanceof SampleError && /Component is required/.test(e.message));
  assert.equal(s.record.issues['launch-1'], 'OPS-1');
});

test('sample: nothing is written when Confluence, the project or the page title is not usable', async () => {
  const cases = [
    [site({ findSpaces: async () => [] }), 'OPS', /Install Loadbearing on Confluence too/],
    [site({ readAssumptions: async () => [{ id: 'someone-elses' }] }), 'OPS', /already has real assumptions/],
    [site({ findPage: async () => ({ id: '5', body: '<p>my own page</p>' }) }), 'OPS', /Rename it/],
    [site(), '', /Pick the Jira project/],
  ];
  for (const [s, project, message] of cases) {
    await assert.rejects(go(s, project), (e) => e instanceof SampleError && message.test(e.message));
    assert.deepEqual(s.log, []);
    assert.equal(s.record, null);
  }
});

test('sample: a deleted project lets the sample start again elsewhere', async () => {
  const s = site({ projectExists: async () => false });
  s.record = { project: 'GONE', pageId: '1', issues: {} };
  assert.equal((await go(s)).project, 'OPS');
});

test('sample: assumptions are valid, and the numbers give one BROKEN and two HOLDING', () => {
  const [bugs, content, scope] = sampleAssumptions('OPS', '2027-02-09', 'me').map((a) => normalizeConfig(a.config));
  for (const d of [bugs, content, scope]) {
    assert.deepEqual(validate(d), []);
    assert.equal(homeProject(d), 'OPS');
  }
  const count = (label) => ISSUES.filter((i) => i.kind === label).length;
  const bugCount = count('loadbearing-sample-bug');
  const breaking = ISSUES.filter((i) => i.breaks).length;
  assert.equal(judge(bugs, { value: bugCount - breaking }, '2026-12-11').state, 'holding');
  assert.equal(judge(bugs, { value: bugCount }, '2026-12-11').state, 'broken');
  assert.equal(judge(content, { value: count('loadbearing-sample-content') }, '2026-12-11').state, 'holding');
  assert.equal(judge(scope, { value: count('loadbearing-sample-launch') }, '2026-12-11').state, 'holding');
});

test('sample: issues and page are labelled as sample data', () => {
  const types = [{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '2', name: 'Sub-task', subtask: true }, { id: '3', name: 'Task' }, { id: '4', name: 'Bug' }];
  for (const i of ISSUES) {
    const f = issueFields(i, 'OPS', types);
    assert.match(f.summary, /^\[Sample\]/);
    assert.ok(f.labels.includes('loadbearing-sample'));
    assert.equal(f.issuetype.id, i.bug ? '4' : '3');
  }
  assert.throws(() => issueFields(ISSUES[0], 'OPS', types.slice(0, 2)), SampleError);
  assert.match(PAGE_TITLE, /^\[Sample\]/);
  assert.match(pageStorage([], 'OPS', APP), /Sample data/);
});

test('sample: the macro carries a stable id and an escaped query', () => {
  const [bugs] = sampleAssumptions('OPS', '2027-02-09', 'me');
  const xml = macroStorage(bugs, APP);
  assert.match(bugs.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(bugs.id, sampleId('OPS', 'bugs'));
  assert.ok(xml.includes(`<ac:adf-attribute key="local-id">${bugs.id}</ac:adf-attribute>`));
  assert.ok(xml.includes('app-1/env-1/static/tripwire-assumption'));
  assert.ok(xml.includes('project = &quot;OPS&quot; AND labels = loadbearing-sample-bug'));
  assert.ok(xml.includes('<ac:adf-parameter key="op">&lt;</ac:adf-parameter>'));
});
