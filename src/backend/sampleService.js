// Forge side of "Load sample plan": the Jira, Confluence and storage calls behind sample.js.
import api, { getAppContext, NeedsAuthenticationError, RequestProductNotAllowedError, route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { hasRealAssumptions, issueFields, loadSamplePlan, SampleError, SAMPLE_LABEL } from './sample.js';
import { jira, searchIssues } from './jira.js';
import { evaluate } from './service.js';
import { listProjects, readProjectStrict } from './store.js';

const RECORD = 'loadbearing:sample';
const LOCK = 'loadbearing:sample:lock';

/** As the person who clicked: apps have no space access of their own. Returns null on 404. */
async function confluence(path, opts = {}) {
  const res = await api.asUser().requestConfluence(path, {
    ...opts,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = new Error(`Confluence ${res.status}: ${(await res.text()).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

const toPage = (p, base) => ({
  id: p.id,
  title: p.title,
  url: `${p._links?.base || base || ''}${p._links?.webui || ''}`,
  body: p.body?.storage?.value || '',
});

async function findPage({ id, title }) {
  if (id) {
    const p = await confluence(route`/wiki/api/v2/pages/${id}?body-format=storage`);
    if (p?.status === 'current') return toPage(p);
  }
  const r = await confluence(route`/wiki/api/v2/pages?title=${title}&status=current&body-format=storage&limit=1`);
  return r?.results?.[0] ? toPage(r.results[0], r._links?.base) : null;
}

/** Spaces of the most recently edited pages this person can see (needs no extra space scope). */
async function findSpaces() {
  const r = await confluence(route`/wiki/api/v2/pages?status=current&sort=-modified-date&limit=50`);
  return [...new Set((r?.results || []).map((p) => p.spaceId))].slice(0, 5);
}

async function createPage({ spaceIds, title, body }) {
  for (const spaceId of spaceIds) {
    try {
      const p = await confluence(route`/wiki/api/v2/pages`, {
        method: 'POST',
        body: JSON.stringify({ spaceId, status: 'current', title, body: { representation: 'storage', value: body } }),
      });
      if (p) return toPage(p);
    } catch (e) {
      if (e.status !== 403) throw e; // 403: no right to add pages in this space, try the next one
    }
  }
  throw new SampleError('You cannot create pages in the Confluence spaces Loadbearing found. Ask for permission to add pages, then try again.');
}

async function findIssues(projectKey, specs, known) {
  const issues = await searchIssues(`project = "${projectKey}" AND labels = ${SAMPLE_LABEL}`, ['labels'], 100);
  const found = {};
  for (const { slot, label } of specs) {
    const hit = issues.find((i) => i.fields?.labels?.includes(label));
    // Jira search can lag a few seconds behind, so look up what we created by key as well.
    if (hit) found[slot] = hit.key;
    else if (known[slot] && await issueExists(known[slot])) found[slot] = known[slot];
  }
  return found;
}

async function issueExists(key) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=labels`);
  if (!res.ok && res.status !== 404) throw new Error(`Jira ${res.status} reading ${key}`);
  return res.ok;
}

async function createIssues(projectKey, specs) {
  const project = await jira(route`/rest/api/3/project/${projectKey}`);
  const issueUpdates = specs.map((s) => ({ fields: issueFields(s, projectKey, project.issueTypes) }));
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/bulk`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ issueUpdates }),
  });
  const body = await res.json().catch(() => ({}));
  const errors = body.errors || [];
  const failed = new Set(errors.map((e) => e.failedElementNumber));
  const ok = specs.filter((_, i) => !failed.has(i));
  const created = Object.fromEntries((body.issues || []).map((issue, i) => [ok[i].slot, issue.key]));
  const first = errors[0]?.elementErrors;
  const error = Object.keys(created).length === specs.length ? null
    : [...(first?.errorMessages || body.errorMessages || []), ...Object.values(first?.errors || {})].join(' ') || `Jira answered ${res.status}.`;
  return { created, error };
}

function app() {
  const c = getAppContext();
  return { appId: c.appAri.appId, environmentId: c.environmentAri.environmentId, environmentType: c.environmentType };
}

const watch = ({ id, def, page }) => evaluate({
  id, def, state: 'unknown', history: [], impact: [], createdAt: new Date().toISOString(),
  statement: def.statement, owner: def.owner, pageId: page.id, pageTitle: page.title, pageUrl: page.url,
}, 'sample plan loaded', { notify: false, create: true });

/** One load at a time, so two quick clicks (or two people) cannot both create the sample. */
async function takeLock() {
  const take = () => kvs.set(LOCK, Date.now(), { keyPolicy: 'FAIL_IF_EXISTS' });
  try {
    await take();
  } catch (e) {
    const since = await kvs.get(LOCK);
    if (!since) throw e; // not a taken lock: storage itself failed
    if (Date.now() - since < 60000) return false;
    await kvs.delete(LOCK); // left behind by a run that was cut off
    await take();
  }
  return true;
}

/** What the dashboard needs to offer the button. Projects with real assumptions are left out. */
export async function sampleOptions() {
  const [record, projects] = await Promise.all([kvs.get(RECORD), listProjects()]);
  const usable = await Promise.all(projects.map(async (p) => !hasRealAssumptions(p.key, await readProjectStrict(p.key).catch(() => [{}]))));
  return {
    project: projects.some((p) => p.key === record?.project) ? record.project : null,
    projects: projects.filter((_, i) => usable[i]).map(({ key, name }) => ({ key, name })),
  };
}

/** Returns the result, or { error } with a message for the person who clicked. */
export async function loadSample({ projectKey, accountId, recheckSoon }) {
  if (!(await takeLock())) return { error: 'The sample plan is already being loaded. Wait a minute, then try again.' };
  try {
    return await loadSamplePlan({
      today: () => new Date().toISOString().slice(0, 10),
      app,
      readRecord: () => kvs.get(RECORD),
      writeRecord: (r) => kvs.set(RECORD, r),
      projectExists: async (key) => (await listProjects()).some((p) => p.key === key),
      readAssumptions: readProjectStrict,
      findPage, findSpaces, createPage, findIssues, createIssues, watch, recheckSoon,
    }, { projectKey, owner: accountId });
  } catch (e) {
    // Not caught on purpose: Forge then asks the person to allow access and runs the click again.
    if (e instanceof NeedsAuthenticationError) throw e;
    console.error('sample plan failed', e.message);
    if (e instanceof SampleError) return { error: e.message };
    if (e instanceof RequestProductNotAllowedError) {
      return { error: 'Loadbearing is not installed on Confluence yet. Install it there too, then try again.' };
    }
    return { error: `The sample plan was not finished: ${String(e.message).slice(0, 200)} Try again: it continues from where it stopped.` };
  } finally {
    await kvs.delete(LOCK).catch(() => {});
  }
}
