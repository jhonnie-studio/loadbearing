// "Load sample plan": builds a labelled sample plan page and the Jira issues it counts.
// No Forge imports here: everything that touches Atlassian comes in through `deps`, so this is unit-testable.
import { createHash } from 'node:crypto';
import { normalizeConfig } from './engine.js';

export const PAGE_TITLE = '[Sample] Website relaunch plan (Loadbearing sample data)';
export const SAMPLE_LABEL = 'loadbearing-sample';
const BUG = 'loadbearing-sample-bug';
const LAUNCH = 'loadbearing-sample-launch';
const CONTENT = 'loadbearing-sample-content';

/** An expected problem, shown to the user word for word. */
export class SampleError extends Error {}

// `slot` is also a label on the issue: it is how a second click knows what already exists.
// The "break" issues are created last, so the sample starts HOLDING and then goes BROKEN.
export const ISSUES = [
  { slot: 'launch-1', kind: LAUNCH, summary: 'Announce the new website to customers' },
  { slot: 'launch-2', kind: LAUNCH, summary: 'Switch the domain to the new website' },
  { slot: 'content-1', kind: CONTENT, summary: 'Move the help articles' },
  { slot: 'content-2', kind: CONTENT, summary: 'Move the product pages' },
  { slot: 'bug-1', kind: BUG, bug: true, summary: 'Critical: contact form does not send' },
  { slot: 'bug-2', kind: BUG, bug: true, breaks: true, summary: 'Critical: search returns no results' },
  { slot: 'bug-3', kind: BUG, bug: true, breaks: true, summary: 'Critical: sign-in page fails on mobile' },
].map((i) => ({ ...i, summary: `[Sample] ${i.summary}`, label: `${SAMPLE_LABEL}-${i.slot}` }));

/** Stable per project, so a reload finds the same assumptions instead of adding new ones. */
export function sampleId(projectKey, slot) {
  const h = createHash('sha256').update(`loadbearing-sample:${projectKey}:${slot}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Only the sample's own assumptions (or none) may live in the project we add sample issues to. */
export function hasRealAssumptions(projectKey, assumptions) {
  const ids = ['bugs', 'content', 'scope'].map((slot) => sampleId(projectKey, slot));
  return assumptions.some((a) => !ids.includes(a.id));
}

export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

/** The three sample assumptions, as macro configs. */
export function sampleAssumptions(projectKey, deadline, owner) {
  const project = `project = "${projectKey}"`;
  const impactJql = `${project} AND labels = ${LAUNCH}`;
  return [
    { slot: 'bugs', statement: 'Sample: we relaunch only while fewer than 3 critical bugs are open', checkType: 'count',
      jql: `${project} AND labels = ${BUG} AND statusCategory != Done`, op: '<', threshold: '3' },
    { slot: 'content', statement: `Sample: all content is moved by ${deadline}`, checkType: 'deadline',
      jql: `${project} AND labels = ${CONTENT}`, op: '<', threshold: '0', deadline },
    { slot: 'scope', statement: 'Sample: the relaunch stays at 5 launch tasks or fewer', checkType: 'count',
      jql: `${project} AND labels = ${LAUNCH}`, op: '<=', threshold: '5' },
  ].map(({ slot, ...config }) => ({ id: sampleId(projectKey, slot), config: { ...config, field: '', impactJql, owner } }));
}

export function issueFields(issue, projectKey, types) {
  const usable = (types || []).filter((t) => !t.subtask && t.hierarchyLevel !== 1);
  const named = (n) => usable.find((t) => t.name === n);
  const type = (issue.bug && named('Bug')) || named('Task') || named('Story') || usable.find((t) => t.name !== 'Epic');
  if (!type) throw new SampleError(`Project ${projectKey} has no issue type the sample can use. Pick another project.`);
  return {
    project: { key: projectKey },
    issuetype: { id: type.id },
    summary: issue.summary,
    labels: [SAMPLE_LABEL, issue.kind, issue.label],
    description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Sample data created by Loadbearing\'s "Load sample plan" button. Not real work.' },
    ] }] },
  };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const param = (k, v) => (v === '' || v == null ? `<ac:adf-parameter key="${k}" />` : `<ac:adf-parameter key="${k}">${esc(v)}</ac:adf-parameter>`);

/** One Loadbearing block in Confluence storage format. */
export function macroStorage({ id, config }, app) {
  const suffix = app.environmentType === 'PRODUCTION' ? '' : ` (${app.environmentType[0]}${app.environmentType.slice(1).toLowerCase()})`;
  const key = `${app.appId}/${app.environmentId}/static/tripwire-assumption`;
  const title = `Loadbearing assumption${suffix}`;
  const guest = [
    ['statement', config.statement], ['check-type', config.checkType], ['jql', config.jql], ['op', config.op],
    ['threshold', config.threshold], ['field', config.field], ['impact-jql', config.impactJql], ['owner', config.owner],
    ...(config.deadline ? [['deadline', config.deadline]] : []),
  ].map(([k, v]) => param(k, v)).join('');
  const attr = (k, v) => `<ac:adf-attribute key="${k}">${esc(v)}</ac:adf-attribute>`;
  const node = '<ac:adf-node type="extension">'
    + attr('layout', 'default') + attr('extension-type', 'com.atlassian.ecosystem') + attr('extension-key', key) + attr('text', title)
    + `<ac:adf-attribute key="parameters">${param('layout', 'extension')}<ac:adf-parameter key="guest-params">${guest}</ac:adf-parameter>`
    + param('forge-environment', app.environmentType) + param('local-id', id)
    + param('extension-id', `ari:cloud:ecosystem::extension/${key}`) + param('render', 'native') + param('extension-title', title)
    + `</ac:adf-attribute>${attr('local-id', id)}</ac:adf-node>`;
  return `<ac:adf-extension>${node}<ac:adf-fallback>${node}</ac:adf-fallback></ac:adf-extension>`;
}

export function pageStorage(assumptions, projectKey, app) {
  return '<ac:structured-macro ac:name="info"><ac:rich-text-body>'
    + `<p><strong>Sample data.</strong> Loadbearing's "Load sample plan" button made this page and 7 issues in project ${esc(projectKey)} labelled <code>${SAMPLE_LABEL}</code>. It is not a real plan.</p>`
    + '</ac:rich-text-body></ac:structured-macro>'
    + '<h2>Goal</h2><p>Relaunch the website with new content and a simpler sign-in.</p>'
    + '<h2>What this plan assumes</h2>'
    + assumptions.map((a) => macroStorage(a, app)).join('')
    + '<h2>Try it</h2>'
    + `<p>Move one sample bug to Done in Jira and keep this page open: the first block leaves BROKEN. Reopen the bug and it breaks again. Sample bugs: <code>project = &quot;${esc(projectKey)}&quot; AND labels = ${BUG}</code></p>`;
}

/**
 * Create whatever part of the sample is missing. Safe to call again: it reuses what exists,
 * never edits an existing issue or page, and continues after a run that failed half-way.
 * Anything that is likely to fail (Confluence access, project choice) is checked before the first write.
 */
export async function loadSamplePlan(deps, { projectKey, owner }) {
  const stored = await deps.readRecord();
  const saved = stored?.project && await deps.projectExists(stored.project) ? stored : {};
  // The sample lives in one project: a later click with another project opens the first one.
  const project = saved.project || String(projectKey || '').toUpperCase();
  if (!/^[A-Z][A-Z0-9_]+$/.test(project)) throw new SampleError('Pick the Jira project that should hold the sample issues.');

  let page = await deps.findPage({ id: saved.pageId, title: PAGE_TITLE });
  const spaceIds = page ? [] : await deps.findSpaces();
  if (!page && !spaceIds.length) {
    throw new SampleError('Loadbearing could not find a Confluence space. Install Loadbearing on Confluence too, open Confluence once, then try again.');
  }
  const deadline = saved.deadline || addDays(deps.today(), 60);
  const assumptions = sampleAssumptions(project, deadline, saved.owner || owner);
  if (page && page.id !== saved.pageId && !assumptions.some((a) => page.body.includes(a.id))) {
    throw new SampleError(`A page called "${PAGE_TITLE}" already exists and was not made for project ${project}. Rename it, then try again.`);
  }
  const record = { ...saved, project, deadline, owner: saved.owner || owner, issues: { ...(saved.issues || {}) } };
  const found = await deps.findIssues(project, ISSUES, record.issues);
  const missing = ISSUES.filter((i) => !found[i.slot]);
  record.issues = found;

  const watched = await deps.readAssumptions(project);
  if (missing.length && hasRealAssumptions(project, watched)) {
    throw new SampleError(`Project ${project} already has real assumptions. Pick another project, so sample issues cannot change their result.`);
  }
  await deps.writeRecord(record);

  const create = async (list) => {
    if (!list.length) return;
    const { created, error } = await deps.createIssues(project, list);
    Object.assign(record.issues, created);
    await deps.writeRecord(record);
    if (error) throw new SampleError(`Jira did not create all the sample issues in ${project}: ${error}`);
  };
  await create(missing.filter((i) => !i.breaks));

  const createdPage = !page;
  if (!page) page = await deps.createPage({ spaceIds, title: PAGE_TITLE, body: pageStorage(assumptions, project, deps.app()) });
  record.pageId = page.id;
  await deps.writeRecord(record);

  // Register now, while the plan still holds, so the next step is a real HOLDING → BROKEN change.
  for (const a of assumptions) {
    if (!watched.some((w) => w.id === a.id)) await deps.watch({ id: a.id, def: normalizeConfig(a.config), page });
  }
  await create(missing.filter((i) => i.breaks));
  if (createdPage || missing.length) await deps.recheckSoon(project);

  return { project, pageUrl: page.url, pageTitle: PAGE_TITLE, createdIssues: missing.length, createdPage, issues: Object.values(record.issues) };
}
