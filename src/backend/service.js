import api, { route } from '@forge/api';
import { Queue } from '@forge/events';

// Legacy key, kept for installed sites (the app was called Tripwire before).
const notifyQueue = new Queue({ key: 'tripwire-recheck' });
import { applyCheck, homeProject, judge, measurementJql, normalizeConfig, shownState, validate } from './engine.js';
import { countIssues, sumField, impactIssues, setAtRiskLabel, commentTransition } from './jira.js';
import { getAssumption, listAssumptions, readNotified, updateAssumption, writeNotified } from './store.js';

const today = () => new Date().toISOString().slice(0, 10);

async function pageInfo(pageId) {
  if (!pageId) return {};
  try {
    const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      console.error('page lookup failed', res.status, (await res.text()).slice(0, 200));
      return {};
    }
    const p = await res.json();
    const base = p._links?.base || '';
    return { pageTitle: p.title, pageUrl: p._links?.webui ? `${base}${p._links.webui}` : undefined };
  } catch (e) {
    console.error('page lookup error', e.message);
    return {};
  }
}

/** Called by the Confluence macro every time it renders with a config. */
export async function register({ id, pageId, config, siteUrl, pageTitle }) {
  const def = normalizeConfig(config);
  const errors = validate(def);
  const existing = await getAssumption(id, homeProject(def));
  const sameDef = existing && JSON.stringify(existing.def) === JSON.stringify(def);
  if (errors.length) return { ...(existing || {}), id, def, errors };

  // A changed definition is a new assumption: start its history fresh.
  let a = existing && sameDef ? existing : {
    id, def, state: 'unknown', history: [], impact: [], createdAt: existing?.createdAt || new Date().toISOString(),
  };
  a.statement = def.statement;
  a.owner = def.owner;
  const newPage = !a.pageId || a.pageId !== pageId || !a.pageTitle;
  if (newPage) {
    Object.assign(a, { pageId }, await pageInfo(pageId));
    if (!a.pageTitle && pageTitle) a.pageTitle = pageTitle;
    if (a.pageUrl && a.pageUrl.startsWith('/') && siteUrl) a.pageUrl = `${siteUrl}/wiki${a.pageUrl}`;
    if (!a.pageUrl && siteUrl && pageId) a.pageUrl = `${siteUrl}/wiki/pages/viewpage.action?pageId=${pageId}`;
  }
  if (!sameDef || !a.checkedAt) {
    a = await evaluate(a, 'configured', { notify: false, create: true });
    if (existing && !sameDef) await writeNotified(a, 'ok'); // dependent work has not been told about the new definition
  } else if (newPage) {
    const { pageTitle: title, pageUrl } = a;
    a = await updateAssumption(a, (stored) => stored && { ...stored, pageId, pageTitle: title, pageUrl }) || a;
  }
  return a;
}

async function measure(def) {
  const jql = measurementJql(def);
  if (def.checkType === 'sum') return { value: await sumField(jql, def.field) };
  return { value: await countIssues(jql) };
}

/**
 * Re-measure one assumption, store the result and queue side-effects on a state change.
 * `create`: `a` is new or redefined, so it replaces whatever is stored.
 */
export async function evaluate(a, cause = 'check', { notify: mayNotify = true, create = false } = {}) {
  const def = a.def;
  const startedAt = new Date().toISOString();
  let result;
  try {
    result = judge(def, await measure(def), today());
  } catch (e) {
    result = { state: 'error', value: null, reason: String(e.message || e).slice(0, 200) };
  }
  const impact = await impactIssues(def.impactJql).catch(() => null);

  // Checks overlap (open pages, Jira events, the follow-up), so apply this one to the copy stored now.
  const saved = await updateAssumption(a, (stored) => applyCheck(create ? a : stored, { def, result, impact, cause, startedAt }));
  if (!saved) return a; // removed while we measured

  // Side-effects on Jira work are never done here: a serialised queue job (one at a time per
  // assumption) compares the stored state with what the work was last told.
  if (mayNotify && result.state !== 'error') {
    try {
      if (await readNotified(saved) !== told(saved)) {
        await notifyQueue.push({ body: { kind: 'notify', id: saved.id, home: saved.home }, concurrency: { key: `n-${saved.id}`.slice(0, 60), limit: 1 } });
      }
    } catch (e) {
      console.error('could not queue the notification', e.message); // the next check tries again
    }
  }
  return saved;
}

const told = (a) => (a.state === 'broken' ? 'broken' : 'ok');

/** Queue consumer: tell dependent work about a break/recovery once. */
export async function deliverNotification(id, home) {
  const a = await getAssumption(id, home);
  if (!a) return;
  const target = told(a);
  if (await readNotified(a) === target) return;
  await writeNotified(a, target);
  await notify(a, target === 'broken' ? 'tripped' : 'restored');
}

async function notify(a, kind) {
  const all = kind === 'restored' ? await listAssumptions() : [];
  for (const issue of a.impact.slice(0, 25)) {
    try {
      if (kind === 'tripped') {
        await setAtRiskLabel(issue.key, true);
      } else {
        const stillBroken = all.some((o) => o.id !== a.id && o.state === 'broken' && o.impact?.some((i) => i.key === issue.key));
        if (!stillBroken) await setAtRiskLabel(issue.key, false);
      }
      await commentTransition(issue.key, a, kind);
    } catch (e) {
      console.error('notify failed', issue.key, e.message);
    }
  }
}

export async function evaluateAll(cause = 'check', projectKeys, opts = {}) {
  const all = await listAssumptions(projectKeys);
  const out = [];
  for (const a of all) {
    if (!a.def || validate(a.def).length) continue;
    out.push(await evaluate(a, cause, opts));
  }
  return out;
}

/** Re-measure only if the last check is older than maxAgeMs (used by open pages). */
export async function freshen(a, maxAgeMs = 10000) {
  if (!a || validate(a.def).length) return a;
  if (a.checkedAt && Date.now() - Date.parse(a.checkedAt) < maxAgeMs) return a;
  return evaluate(a, 'live check', { notify: false });
}

export async function risksForIssue(issueKey) {
  const all = await listAssumptions();
  return all.filter((a) => a.impact?.some((i) => i.key === issueKey));
}

/** Plain-text summary used by the Rovo agent and MCP tools. */
export function describe(a) {
  const state = shownState(a);
  const icon = { holding: '🟢', 'at-risk': '🟡', broken: '🔴', unknown: '⚪' }[state] || '⚪';
  const lines = [
    `${icon} ${state === 'error' ? `COULD NOT CHECK (last known: ${a.state})` : state.toUpperCase()}: "${a.statement}"`,
    `   ${a.last?.reason || 'Not checked yet.'}`,
    `   Watches: ${a.def.jql}`,
  ];
  if (a.pageTitle) lines.push(`   Plan: ${a.pageTitle}${a.pageUrl ? ` (${a.pageUrl})` : ''}`);
  if (a.impact?.length) lines.push(`   Dependent work (${a.impact.length}): ${a.impact.slice(0, 8).map((i) => i.key).join(', ')}`);
  if (a.trippedAt && a.state === 'broken') lines.push(`   Broke at: ${a.trippedAt}`);
  return lines.join('\n');
}
