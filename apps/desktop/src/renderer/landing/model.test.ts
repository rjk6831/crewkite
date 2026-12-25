import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LANDING_POLICY, type Landing, type LandingPolicy } from '@crewkite/contracts';
import {
  canUndo,
  confirmation,
  draftOf,
  LEVELS,
  landingLine,
  outcomeLine,
  pausedLine,
  policyOf,
} from './model.ts';

const policy: LandingPolicy = {
  ...DEFAULT_LANDING_POLICY,
  level: 'deploy',
  allow: ['src/**', 'docs'],
  checks: ['pnpm verify'],
  workflow: 'release.yml',
};

test('the form gives back the rules it was filled from', () => {
  for (const saved of [DEFAULT_LANDING_POLICY, policy])
    assert.deepEqual(policyOf(draftOf(saved)), { policy: saved });
  const typed = { ...draftOf(policy), allow: ' src/** \n\nsrc/**\ndocs', base: ' main ' };
  assert.deepEqual(policyOf(typed), { policy });
});

test('the form names the first rule to correct', () => {
  const draft = draftOf(policy);
  for (const [patch, says] of [
    [{ workflow: '' }, /workflow file/],
    [{ base: 'a b' }, /base branch/],
    [{ hold: '/etc' }, /stays held/],
    [{ checks: 'a | b' }, /shell syntax/],
    [{ limits: { ...draft.limits, minutes: '4' } }, /Minutes is a whole number from 5 to 1,440/],
    [{ limits: { ...draft.limits, repairs: '' } }, /Repairs is a whole number from 0 to 5/],
    [{ limits: { ...draft.limits, lines: '1e3' } }, /Lines is a whole number/],
  ] as const) {
    const read = policyOf({ ...draft, ...patch });
    assert.ok('problem' in read, says.source);
    assert.match(read.problem, says);
  }
});

test('only a level that merges asks for a yes, and a deploy names its workflow', () => {
  for (const { id } of LEVELS)
    assert.equal(
      confirmation({ ...policy, level: id }) !== null,
      id === 'merge' || id === 'deploy',
      id,
    );
  assert.match(confirmation(policy) ?? '', /release\.yml then runs with whatever it can reach\./);
});

const landing = (patch: Partial<Landing>): Landing => ({
  id: `lnd_${'0'.repeat(26)}`,
  taskId: `tsk_${'0'.repeat(26)}`,
  projectId: `prj_${'0'.repeat(26)}`,
  title: 'Sum the order',
  policy,
  policyDigest: 'a'.repeat(64),
  startedBy: 'thread',
  state: 'landed',
  step: 'deploy',
  startedAt: '2026-03-02T10:00:00.000Z',
  updatedAt: '2026-03-02T10:01:00.000Z',
  until: '2026-03-02T11:00:00.000Z',
  repairs: 0,
  updates: 0,
  branch: 'feat/sum',
  onto: null,
  commit: null,
  pr: null,
  mergeCommit: 'b'.repeat(40),
  run: null,
  reason: null,
  findings: [],
  undo: null,
  ...patch,
});

test('a landing says where it went, why it waits, and offers Undo only after a merge', () => {
  assert.equal(outcomeLine(landing({})), 'Merged into main and ran release.yml');
  assert.equal(outcomeLine(landing({ state: 'held', reason: 'No.' })), 'No.');
  assert.ok(canUndo(landing({})));
  assert.ok(!canUndo(landing({ mergeCommit: null })));
  assert.ok(!canUndo(landing({ undo: { branch: 'revert/sum', url: 'https://x' } })));
  assert.equal(
    landingLine({ state: 'waiting', level: 'merge', reason: null }),
    'Waiting for GitHub. This may go as far as: merge.',
  );
  assert.equal(landingLine({ state: 'held', level: 'merge', reason: 'Read it.' }), 'Read it.');
  const at = '2026-03-02T10:00:00.000Z';
  assert.equal(pausedLine({ paused: null }), null);
  assert.equal(
    pausedLine({ paused: { scope: 'all', at, by: 'person', reason: 'You paused landing.' } }),
    'Paused in every project.',
  );
});
