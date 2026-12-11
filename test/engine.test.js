import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeProject, judge, normalizeConfig, shownState, transition, validate, measurementJql } from '../src/backend/engine.js';

const def = (o) => normalizeConfig({ statement: 's', jql: 'project = OPS', ...o });

test('count below threshold holds', () => {
  assert.equal(judge(def({ op: '<', threshold: '3' }), { value: 0 }, '2026-11-10').state, 'holding');
});
test('count one below threshold is at risk', () => {
  assert.equal(judge(def({ op: '<', threshold: '3' }), { value: 2 }, '2026-11-10').state, 'at-risk');
});
test('count reaching threshold breaks', () => {
  const r = judge(def({ op: '<', threshold: '3' }), { value: 3 }, '2026-11-10');
  assert.equal(r.state, 'broken');
  assert.match(r.reason, /fewer than 3/);
});
test('>= capacity check', () => {
  assert.equal(judge(def({ op: '>=', threshold: '40', checkType: 'sum', field: 'f' }), { value: 30 }, '2026-11-10').state, 'broken');
  assert.equal(judge(def({ op: '>=', threshold: '40', checkType: 'sum', field: 'f' }), { value: 60 }, '2026-11-10').state, 'holding');
});
test('deadline states', () => {
  const d = def({ checkType: 'deadline', deadline: '2026-12-01' });
  assert.equal(judge(d, { value: 0 }, '2026-12-05').state, 'holding');
  assert.equal(judge(d, { value: 2 }, '2026-12-05').state, 'broken');
  assert.equal(judge(d, { value: 2 }, '2026-11-28').state, 'at-risk');
  assert.equal(judge(d, { value: 2 }, '2026-11-10').state, 'holding');
  assert.match(measurementJql(d), /statusCategory != Done/);
});
test('transitions', () => {
  assert.equal(transition('holding', 'broken'), 'tripped');
  assert.equal(transition('broken', 'holding'), 'restored');
  assert.equal(transition('holding', 'holding'), null);
  assert.equal(transition('holding', 'at-risk'), 'warning');
});
test('validation', () => {
  assert.equal(validate(normalizeConfig({})).length, 2);
  assert.equal(validate(def({ checkType: 'deadline' })).length, 1);
});
test('a JQL without a project is rejected with a helpful message', () => {
  assert.match(validate(def({ jql: 'priority = Highest' }))[0], /project key/);
  assert.deepEqual(validate(def({ jql: 'priority = Highest', impactJql: 'project = WEB' })), []);
  assert.deepEqual(validate(def({ jql: 'project in (OPS, WEB)' })), []);
  assert.equal(homeProject(def({ jql: 'project = atlas AND labels = sev1' })), 'ATLAS');
});
test('a failed check is never shown as holding', () => {
  assert.equal(shownState({ state: 'holding', last: { state: 'error' } }), 'error');
  assert.equal(shownState({ state: 'holding', last: { state: 'holding' } }), 'holding');
  assert.equal(shownState({ state: 'unknown' }), 'unknown');
});

import { LABEL, labelOps } from '../src/backend/labels.js';
test('at-risk label is generic and the legacy tripwire label is cleaned up', () => {
  assert.equal(LABEL, 'assumption-at-risk');
  assert.deepEqual(labelOps(true), [{ add: 'assumption-at-risk' }, { remove: 'tripwire-at-risk' }]);
  assert.deepEqual(labelOps(false), [{ remove: 'assumption-at-risk' }, { remove: 'tripwire-at-risk' }]);
});
