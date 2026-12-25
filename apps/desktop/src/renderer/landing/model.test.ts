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
  rulesLine,
  savedNote,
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
  const says = confirmation({
    ...policy,
    repository: { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' },
  });
  assert.match(says ?? '', /^Changes a model wrote go into main on crew-kite\/demo-shop with your/);
  assert.match(says ?? '', /release\.yml then runs with whatever it can reach\./);
  assert.match(says ?? '', /Your own checks run that code as you/);
  assert.match(confirmation(policy) ?? '', /go into main on origin with your/);
});

test('a save says so only when the rules count from now on', () => {
  assert.deepEqual(savedNote({ unconfirmed: null }), { text: 'Saved.', failed: false });
  const unconfirmed = 'Nothing lands here until you save these rules in the CrewKite window.';
  assert.deepEqual(savedNote({ unconfirmed }), { text: unconfirmed, failed: true });
});

test('the question names the rules it is about', () => {
  assert.equal(
    rulesLine(policy),
    'May land: src/**, docs. Your paths that wait: none. Your checks: pnpm verify. Reviewer: a provider that wrote none of the change. Changed tests: wait. Dependencies: wait. Scheduled runs: do not land. At most 5 a day, each up to 40 files, 1,000 lines, 2 repairs and 60 minutes. Usage kept: 20%.',
  );
  const looser = { ...policy, allow: [], checks: [], hold: ['src/billing'], reviewer: 'any' };
  assert.equal(
    rulesLine({
      ...looser,
      tests: 'allow',
      dependencies: 'allow',
      scheduled: true,
    } as LandingPolicy),
    'May land: any path. Your paths that wait: src/billing. Your checks: only what the thread has. Reviewer: any provider. Changed tests: may land. Dependencies: may land. Scheduled runs: may land. At most 5 a day, each up to 40 files, 1,000 lines, 2 repairs and 60 minutes. Usage kept: 20%.',
  );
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
  ending: null,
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
  assert.equal(
    landingLine({ state: 'waiting', level: 'merge', reason: 'You stopped it. It had merged.' }),
    'You stopped it. It had merged.',
  );
  assert.equal(landingLine({ state: 'held', level: 'merge', reason: 'Read it.' }), 'Read it.');
  const at = '2026-03-02T10:00:00.000Z';
  assert.equal(pausedLine({ paused: null }), null);
  assert.equal(
    pausedLine({ paused: { scope: 'all', at, by: 'person', reason: 'You paused landing.' } }),
    'Paused in every project.',
  );
});
