import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_LANDING_POLICY,
  type Landing,
  type LandingPolicy,
  type LandingRecordCheck,
} from '@crewkite/contracts';
import {
  atLevel,
  canUndo,
  confirmation,
  draftOf,
  LEVELS,
  landingLine,
  outcomeLine,
  pausedLine,
  policyOf,
  recordNote,
  rulesLine,
  savedNote,
  spotCheckWords,
} from './model.ts';

const policy: LandingPolicy = {
  ...DEFAULT_LANDING_POLICY,
  level: 'deploy',
  allow: ['src/**', 'docs'],
  checks: ['pnpm verify'],
  workflow: 'release.yml',
  scanner: { path: '/opt/scan', sha256: null },
};

test('the form gives back the rules it was filled from', () => {
  for (const saved of [DEFAULT_LANDING_POLICY, policy])
    assert.deepEqual(policyOf(draftOf(saved)), { policy: saved });
  const typed = { ...draftOf(policy), allow: ' src/** \n\nsrc/**\ndocs', base: ' main ' };
  assert.deepEqual(policyOf(typed), { policy });
});

test('a check of the record says what fits and what does not', () => {
  const landingId = `lnd_${'0'.repeat(26)}`;
  const pull = (number: number, says: LandingRecordCheck['pulls'][number]['says']) => ({
    landingId,
    number,
    url: `https://github.com/crew-kite/demo-shop/pull/${number}`,
    says,
  });
  const check: LandingRecordCheck = {
    projectId: `prj_${'0'.repeat(26)}`,
    lines: 9,
    unsigned: 0,
    newest: 'a'.repeat(64),
    broken: null,
    pulls: [pull(8, 'same'), pull(7, 'same')],
  };
  const rows: [Partial<LandingRecordCheck>, string, boolean][] = [
    [{}, '9 lines fit together. 2 pull requests on GitHub name lines of this record.', false],
    [
      { lines: 1, unsigned: 3, pulls: [pull(8, 'unread'), pull(7, 'none')] },
      '1 line fits together. 1 pull request could not be read. 1 pull request names no line. 3 older lines have no fingerprint.',
      false,
    ],
    [{ lines: 0, newest: null, pulls: [] }, 'The record holds no line to check yet.', false],
    [
      { pulls: [pull(8, 'other'), pull(7, 'same')] },
      'The lines fit each other, and pull request #8 on GitHub names a line this record does not hold. Something other than CrewKite changed the record or that text.',
      true,
    ],
    [
      { broken: { landingId, title: 'Sum it', at: '2026-03-02T10:00:00.000Z' }, pulls: [] },
      'Something other than CrewKite changed this record. The first line that does not fit belongs to "Sum it" and says 2026-03-02T10:00:00.000Z. 9 lines before it fit.',
      true,
    ],
  ];
  for (const [patch, text, failed] of rows)
    assert.deepEqual(recordNote({ ...check, ...patch }), { text, failed });
});

test('a hook is typed as a path, and the question names it', () => {
  const draft = draftOf(policy);
  const typed = policyOf({ ...draft, hooks: { ...draft.hooks, merge: ' /opt/may-merge ' } });
  assert.ok('policy' in typed);
  assert.deepEqual(typed.policy.hooks.merge, { path: '/opt/may-merge', sha256: null });
  assert.match(rulesLine(typed.policy), /\. Your hooks: \/opt\/may-merge before a merge\. /);
  assert.match(rulesLine(policy), /\. Your hooks: none\. /);
  assert.deepEqual(policyOf({ ...draft, hooks: { ...draft.hooks, push: 'may-push' } }), {
    problem: 'A hook is the full path of a program, such as /usr/local/bin/may-merge.',
  });
});

test('the form names the first rule to correct', () => {
  const draft = draftOf(policy);
  for (const [patch, says] of [
    [{ workflow: '' }, /workflow file/],
    [{ base: 'a b' }, /base branch/],
    [{ hold: '/etc' }, /stays held/],
    [{ checks: 'a | b' }, /shell syntax/],
    [{ limits: { ...draft.limits, minutes: '4' } }, /Minutes is a whole number from 5 to 1,440/],
    [{ limits: { ...draft.limits, repairs: '' } }, /Repairs is a whole number from 0 to 2/],
    [{ limits: { ...draft.limits, lines: '1e3' } }, /Lines is a whole number/],
  ] as const) {
    const read = policyOf({ ...draft, ...patch });
    assert.ok('problem' in read, says.source);
    assert.match(read.problem, says);
  }
});

test('a level that merges takes the review by another provider and two repairs with it', () => {
  const loose = draftOf({ ...policy, level: 'pull-request', reviewer: 'any' });
  const five = { ...loose, scanner: '/opt/scan', limits: { ...loose.limits, repairs: '5' } };
  assert.ok('policy' in policyOf(five));
  for (const level of ['merge', 'deploy'] as const) {
    const draft = atLevel(five, level);
    assert.deepEqual([draft.reviewer, draft.limits.repairs], ['other-family', '2']);
    assert.ok('policy' in policyOf(draft));
    // The command line sets a level without the form, so it says what is wrong.
    assert.deepEqual(policyOf({ ...draft, reviewer: 'any' }), {
      problem:
        'Where changes merge by themselves, the review comes from a provider that wrote none of the change.',
    });
    const none = policyOf({ ...draft, scanner: ' ' });
    assert.match(
      'problem' in none ? none.problem : '',
      /only where a scanner reads each one first/,
    );
    assert.deepEqual(policyOf({ ...five, reviewer: 'other-family', level }), {
      problem: 'Repairs is a whole number from 0 to 2.',
    });
  }
  assert.equal(atLevel(five, 'branch').limits.repairs, '5');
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
  assert.match(
    says ?? '',
    /^This one approval covers every merge and deploy inside the rules below, until you quit/,
  );
  assert.match(says ?? '', / Changes a model wrote go into main on crew-kite\/demo-shop with your/);
  assert.match(
    confirmation({ ...policy, level: 'merge' }) ?? '',
    /covers every merge inside the rules/,
  );
  assert.match(says ?? '', /release\.yml then runs with whatever it can reach\./);
  assert.match(
    says ?? '',
    /Your own checks run that code in a sandbox\. They can read files in \/tmp/,
  );
  assert.match(says ?? '', /The sandbox hides your home folder and provider sign-ins\./);
  assert.doesNotMatch(says ?? '', /away from your files/);
  assert.match(says ?? '', /sites you allow here or in Away/);
  assert.match(says ?? '', /macOS.*local services/);
  assert.match(confirmation(policy) ?? '', /go into main on origin with your/);
  // The checks run in the sandbox. What the person names as a scanner or a hook does not.
  const hook = { path: '/opt/may-merge', sha256: null };
  const withHook = { ...policy.hooks, merge: hook };
  for (const [patch, last] of [
    [{}, /sign-ins\. Your scanner runs as you, outside that sandbox\.$/],
    [
      { hooks: withHook },
      /sign-ins\. Your scanner and your hooks run as you, outside that sandbox\.$/,
    ],
    [
      { scanner: null, hooks: withHook },
      /sign-ins\. Your hooks run as you, outside that sandbox\.$/,
    ],
    [{ scanner: null }, /The sandbox hides your home folder and provider sign-ins\.$/],
  ] as const)
    assert.match(confirmation({ ...policy, ...patch }) ?? '', last);
  assert.match(says ?? '', /GitHub account, and no person reads them first\. release/);
  const spot = (spotCheck: number) => {
    const rules = { ...policy, limits: { ...policy.limits, spotCheck } };
    assert.ok(rulesLine(rules).includes(`Spot check: ${spotCheckWords(spotCheck)}. `));
    return confirmation(rules) ?? '';
  };
  assert.match(
    spot(10),
    /account\. About one change in 10 waits for you first, and no person reads the others\. /,
  );
  assert.match(spot(1), /^Changes a model wrote .+ account\. Each one waits for you first\. /);
});

test('a save says so only when the rules count from now on', () => {
  assert.deepEqual(savedNote({ unconfirmed: null }), { text: 'Saved.', failed: false });
  const unconfirmed = 'Nothing lands here until you save these rules in the CrewKite window.';
  assert.deepEqual(savedNote({ unconfirmed }), { text: unconfirmed, failed: true });
});

test('the question names the rules it is about', () => {
  assert.equal(
    rulesLine(policy),
    'May land: src/**, docs. Your paths that wait: none. Your checks: pnpm verify. Sites the checks reach: none. Reviewer: a provider that wrote none of the change. Changed tests: wait. Dependencies: wait. Scheduled runs: do not land. Scanner: /opt/scan. Your hooks: none. At most 5 a day, each up to 40 files, 1,000 lines, 2 repairs and 60 minutes. Spot check: none. Usage kept: 20%.',
  );
  const looser = {
    ...policy,
    allow: [],
    checks: [],
    sites: ['registry.npmjs.org'],
    hold: ['src/billing'],
    reviewer: 'any',
    scanner: null,
  };
  assert.equal(
    rulesLine({
      ...looser,
      tests: 'allow',
      dependencies: 'allow',
      scheduled: true,
    } as LandingPolicy),
    'May land: any path. Your paths that wait: src/billing. Your checks: only what the thread has. Sites the checks reach: registry.npmjs.org. Reviewer: any provider. Changed tests: may land. Dependencies: may land. Scheduled runs: may land. Scanner: none. Your hooks: none. At most 5 a day, each up to 40 files, 1,000 lines, 2 repairs and 60 minutes. Spot check: none. Usage kept: 20%.',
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
  fixes: 0,
  updates: 0,
  line: null,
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
  back: null,
  streak: null,
  files: null,
  behind: null,
  scan: null,
  picked: false,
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
    landingLine({ state: 'waiting', level: 'merge', reason: null, inLine: true }),
    'In line to merge. Another change of this project goes first.',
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
