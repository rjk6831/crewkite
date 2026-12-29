import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CommandSchema, DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { Controller } from '../commands/controller.ts';
import { Store } from '../store/index.ts';
import { landingWorld, writes } from './landing-test-support.ts';
import { underPolicy } from './records.ts';

// An upgrade falls between a command and its repeat. The digests below are the ones the real
// controller of each earlier release saved for these two requests, and the answers are its answers.
// A digest that this release computed itself would prove nothing about them.

const PROJECT = 'prj_01M50838M00000000000000000';
const at = '2026-10-15T17:00:09.000Z';
const repository = { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' };
const RULES_1_2 = {
  ...{ level: 'merge', remote: 'origin', base: 'main', repository, allow: [], hold: [] },
  ...{ checks: ['node verify.mjs'], sites: [], reviewer: 'other-family', tests: 'hold' },
  ...{ dependencies: 'hold', scheduled: false, workflow: null },
  limits: { repairs: 2, minutes: 60, perDay: 5, files: 40, lines: 1000, usageLeft: 20 },
};
const NO_HOOKS = { hooks: { push: null, merge: null, deploy: null } };
const SAVE = 'cmd_01M50838M00000000000000091';
const PAUSE = 'cmd_01M50838M00000000000000092';
const PAUSED = 'b4c3d3e5ef8d62a068b15e4e024ceb61e2880d2b44757ce62065b2300dc63d66';
const RELEASES = [
  {
    release: '1.2.0',
    rules: RULES_1_2,
    saved: '915361ee4802c22f0eeaade7208247a2debbcb2bcad9c729446c155d4b815ef4',
  },
  {
    release: '1.3.0',
    rules: { ...RULES_1_2, ...NO_HOOKS, scanner: { path: '/usr/bin/true', sha256: null } },
    saved: '9e96c53d55e9efdd11ee2b1ac391a2761b8ad340b163a923f986df9c7219e892',
  },
  {
    release: '1.3.0 without a scanner',
    rules: { ...RULES_1_2, level: 'pull-request', ...NO_HOOKS, scanner: null },
    saved: '92e4c78cc142824d5d5d1a8645479e23795a4d2a2e452f0230978a8102057ca9',
  },
];

const request = <Key extends string>(key: Key, command: string, payload: object) => ({
  ...{ protocol: 1, key, actor: { kind: 'desktop', id: 'owner' }, expectedRevision: 0 },
  ...{ command, payload },
});

/** A home with the two answers an earlier release saved, open in this one. */
function upgraded(t: TestContext, { rules, saved }: (typeof RELEASES)[number]) {
  const directory = mkdtempSync(join(tmpdir(), 'ck-landing-replay-'));
  const home = join(directory, 'home');
  const first = new Controller({ home });
  first.close();
  const store = new Store(join(home, 'state.sqlite'));
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  const read = {
    ...{ kind: 'landing', projectId: PROJECT, policy: rules, updatedAt: at, paused: null },
    ...{ unconfirmed: null, repository, remoteMoved: null, landings: [] },
  };
  const reason = 'You paused landing.';
  const paused = { scope: PROJECT, at: '2026-10-15T17:00:10.000Z', reason, by: 'person' };
  const answers = {
    [SAVE]: { outcome: 'applied', data: read },
    [PAUSE]: { outcome: 'applied', data: { ...read, paused } },
  };
  for (const [key, hash] of [
    [SAVE, saved],
    [PAUSE, PAUSED],
  ] as const)
    store.db
      .prepare('INSERT INTO receipts(command_key,request_hash,principal,result) VALUES (?,?,?,?)')
      .run(key, hash, 'local-owner', JSON.stringify(answers[key]));
  store.close();
  const controller = new Controller({ home });
  t.after(async () => {
    await controller.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { controller, answers };
}

/** What a repeat must leave as it is: the answers, the rules, the pauses and every event. */
const kept = ({ store: { db } }: Controller) =>
  ['receipts', 'landing_policies', 'landing_pauses', 'events'].map((table) =>
    db.prepare(`SELECT * FROM ${table}`).all(),
  );

for (const saved of RELEASES)
  test(`a command that ${saved.release} answered gets that answer again and does nothing new`, async (t) => {
    const { controller, answers } = upgraded(t, saved);
    const before = kept(controller);
    const { rules } = saved;
    const save = (policy: object, confirm: object = { confirm: 'explicit' }) =>
      request(SAVE, 'SetLandingPolicy', { projectId: PROJECT, policy, ...confirm });
    const pause = (projectId: string | null) => request(PAUSE, 'PauseLanding', { projectId });
    const send = (raw: object, principal = 'local-owner') =>
      controller.commitCommand(CommandSchema.parse(raw), principal);

    for (const raw of [save(rules), pause(PROJECT)]) {
      const again = await controller.execute(raw, 'local-owner', true);
      assert.partialDeepStrictEqual(again, { ...answers[raw.key], outcome: 'already-applied' });
      assert.equal(send(raw, 'someone-else').reason, 'idempotency-key-reused');
    }
    const other = { path: '/opt/hooks/freeze', sha256: null };
    for (const changed of [
      save({ ...rules, level: 'deploy', workflow: 'release.yml' }),
      save({ ...rules, limits: { ...rules.limits, perDay: 6 } }),
      save({ ...rules, hooks: { push: null, merge: other, deploy: null } }),
      save({ ...rules, scanner: other }),
      save({ ...rules, limits: { ...rules.limits, spotCheck: 4 } }),
      save(rules, {}),
      { ...save(rules), expectedRevision: 1 },
      pause(null),
      { ...pause(PROJECT), command: 'ResumeLanding' },
    ]) {
      const refused = await controller.execute(changed, 'local-owner', true);
      assert.equal(refused.reason, 'idempotency-key-reused', JSON.stringify(changed));
    }
    assert.deepEqual(kept(controller), before);
  });

test('a merge from before the upgrade stays known, and its rules read as they were', {
  timeout: 60_000,
}, async (t) => {
  const SUM = 'export const total = (items) => items.reduce((sum, item) => sum + item, 0);\n';
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })] });
  const parked = w.parkAt('after');
  w.send('Sum the order.');
  await parked;
  const [landing] = w.landings();
  assert.ok(landing);
  // The record as 1.2.0 wrote it, whose rules had no hooks, no scanner and no spot check.
  const { hooks, scanner, limits, ...rest } = landing.policy;
  const { spotCheck: _spotCheck, ...before } = limits;
  const rules = { ...rest, limits: before };
  const body = { ...landing, policy: rules, policyDigest: hashCanonical(rules) };
  w.store.db.prepare('UPDATE landings SET body=?').run(JSON.stringify(body));
  w.store.db.prepare('UPDATE landing_policies SET body=?').run(JSON.stringify(rules));
  const end = w.ended();
  await w.restart();
  const ended = await end;
  // This release lets nothing merge without a scanner, so here the rules did change. The merge from
  // before stays known.
  assert.equal(ended.state, 'held');
  assert.match(
    ended.reason ?? '',
    /^The landing rules changed while this ran\. Pull request #7 had merged into main already, at [0-9a-f]{7}\.$/,
  );
  assert.equal(ended.mergeCommit, w.main());
  assert.equal(underPolicy(ended, ended.policy), true);
  assert.equal(underPolicy(ended, landing.policy), false);
  assert.equal(underPolicy(ended, { ...ended.policy, limits: { ...limits, spotCheck: 4 } }), false);
  assert.equal(underPolicy(ended, DEFAULT_LANDING_POLICY), false);
  // And as 1.3.0 wrote it, with hooks and a scanner.
  const later = { ...ended, policyDigest: hashCanonical({ ...rules, hooks, scanner }) };
  assert.equal(underPolicy(later, landing.policy), true);
});
