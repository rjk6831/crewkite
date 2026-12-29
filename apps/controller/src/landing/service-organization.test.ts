import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  DEFAULT_LANDING_POLICY,
  type LandingPolicy,
  type OrganizationRead,
  type OrganizationRules,
} from '@crewkite/contracts';
import { awayFor } from '../chat/service-test-support.ts';
import { landingWorld, SUM, writes } from './landing-test-support.ts';
import { policyDigest } from './records.ts';

// The rules of an organization in a project whose person lets changes merge.

const timeout = 60_000;
const DIGEST = 'd'.repeat(64);
const PROBLEM = 'The rules of your organization do not check out, so nothing lands here.';
const ASKS = /Nothing lands here until you save these rules in the CrewKite window/;
const signed = (landing: OrganizationRules['landing']): OrganizationRead => ({
  rules: { version: 1, organization: 'Acme Security', landing },
  digest: DIGEST,
  problem: null,
});
const broken: OrganizationRead = { rules: null, digest: null, problem: PROBLEM };

/** A world whose organization the test can change while a change is on its way. */
async function ruled(
  t: TestContext,
  first: OrganizationRead | null,
  options: Partial<Parameters<typeof landingWorld>[1]> = {},
) {
  const now = { rules: first };
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM })],
    organization: () => now.rules,
    ...options,
  });
  const read = () => {
    const { data } = w.command('ReadLanding', { projectId: w.project.id });
    assert(data?.kind === 'landing');
    return data;
  };
  return { w, now, read };
}
const merges = (w: Awaited<ReturnType<typeof ruled>>['w']) =>
  w.writes().filter(({ method }) => method === 'PUT').length;

test('looser rules are refused by name, and tighter ones land with the organization on record', {
  timeout,
}, async (t) => {
  const { w, read } = await ruled(t, signed({ limits: { perDay: 5 }, hold: ['infra'] }));
  const { policy } = w;
  const save = (limits: Partial<LandingPolicy['limits']>, patch: Partial<LandingPolicy> = {}) =>
    w.save({ ...policy, ...patch, limits: { ...policy.limits, ...limits } });
  const refused = save({ perDay: 6 });
  assert.equal(refused.reason, 'landing-organization');
  assert.match(
    refused.next ?? '',
    /^Acme Security sets rules on this computer that these are looser than\. Merges a day: 5 at most\.$/,
  );
  assert.equal(save({ perDay: 2 }, { hold: ['src/billing'] }).outcome, 'applied');
  assert.deepEqual(read().policy.hold, ['infra', 'src/billing']);
  assert.equal(read().organization?.rules?.organization, 'Acme Security');
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  const [start] = w.landing().records.events(landing.id);
  assert.deepEqual(
    start?.facts?.find(({ name }) => name === 'organization')?.value,
    `Acme Security, fingerprint ${DIGEST}`,
  );
});

test('a path the organization holds waits, and it is not kept as mine', { timeout }, async (t) => {
  const { w, now, read } = await ruled(t, signed({ hold: ['src'] }));
  const landing = await w.work();
  assert.deepEqual([landing.state, landing.findings[0]?.rule], ['held', 'path']);
  assert.deepEqual(w.writes(), []);
  // The form showed the path among the person's own, and a save sends it back.
  assert.equal(w.save(read().policy).outcome, 'applied');
  now.rules = null;
  assert.deepEqual(read().policy.hold, []);
  assert.match(read().unconfirmed ?? '', ASKS, 'rules that got wider need a new yes');
});

test('rules that arrive over looser ones take them back, and stop what is on its way', {
  timeout,
}, async (t) => {
  const { w, now, read } = await ruled(t, null);
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  now.rules = signed({ level: 'pull-request', limits: { files: 10 } });
  w.release();
  const landing = await end;
  assert.deepEqual(
    [landing.state, landing.reason],
    ['held', 'The landing rules changed while this ran.'],
  );
  assert.equal(merges(w), 0);
  assert.deepEqual([read().policy.level, read().policy.limits.files], ['pull-request', 10]);
  // Without them the person's own rules stand again, and the yes they had was for exactly those.
  now.rules = null;
  assert.deepEqual([read().policy.level, read().unconfirmed], ['merge', null]);
});

test('nothing lands while the rules do not check out, and the checks keep their sandbox', {
  timeout,
}, async (t) => {
  const { w, now, read } = await ruled(t, null);
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  now.rules = broken;
  w.release();
  const landing = await end;
  assert.deepEqual([landing.state, landing.reason, merges(w)], ['held', PROBLEM, 0]);
  assert.deepEqual([read().policy.level, read().organization?.problem], ['off', PROBLEM]);
  assert.deepEqual(w.landing().sites(w.project.id), []);
  const line = w.command('ReadAssemblyLine', { days: 7 }).data;
  assert(line?.kind === 'assembly-line');
  assert.equal(line.lines[0]?.unconfirmed, PROBLEM);
  for (const result of [w.command('StartLanding', { taskId: w.taskId }), w.save()])
    assert.deepEqual([result.reason, result.next], ['landing-organization', PROBLEM]);
  assert.equal(w.save({ ...w.policy, level: 'off' }).outcome, 'applied', 'off is always there');
});

test('a repository the organization does not name gets no pull request', { timeout }, async (t) => {
  const { w } = await ruled(t, signed({ repositories: ['acme/*'] }), {
    policy: { level: 'branch' },
  });
  const refused = w.save({ ...w.policy, level: 'pull-request' });
  assert.match(refused.next ?? '', /Repositories: acme\/\*\.$/);
  assert.equal((await w.work()).state, 'landed');
  assert.deepEqual(w.writes(), []);
});

test('the hook of the organization is asked before mine, and either can stop the merge', {
  timeout,
  skip: process.platform === 'win32' && 'A hook is a program with a POSIX path.',
}, async (t) => {
  const { w, now } = await ruled(t, null);
  const folder = join(w.directory, 'programs');
  mkdirSync(folder);
  const program = (name: string, code: number) => {
    const path = join(folder, name);
    writeFileSync(path, `#!/bin/sh\necho ${name} >> "${folder}/asked"\nexit ${code}\n`, {
      mode: 0o700,
    });
    return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
  };
  const asked = () => readFileSync(join(folder, 'asked'), 'utf8').trim().split('\n');
  const mine = program('mine', 1);
  now.rules = signed({ hooks: { merge: program('theirs', 0) } });
  const saved = w.save({
    ...w.policy,
    hooks: { push: null, merge: { path: mine.path, sha256: null }, deploy: null },
  });
  assert.equal(saved.outcome, 'applied', saved.next);
  const first = await w.work();
  assert.deepEqual([first.state, asked()], ['held', ['theirs', 'mine']]);
  assert.match(first.reason ?? '', /^Your merge hook stopped it/);
  assert.ok(w.events(first.id).includes('The merge hook of Acme Security let it go on.'));

  // Its file is another one now, so it stops the change before mine is asked.
  program('theirs', 1);
  const end = w.ended();
  w.command('StartLanding', { taskId: w.taskId });
  const second = await end;
  assert.match(
    second.reason ?? '',
    /^The merge hook of Acme Security is not the file its rules name\. Ask the people who look after .*theirs\.$/,
  );
  assert.deepEqual([asked().length, merges(w)], [2, 0]);
});

test('an organization can keep changes from merging at night', { timeout }, async (t) => {
  const away = awayFor();
  const { w, now } = await ruled(t, null, { away });
  await w.restart();
  away.leave(10, { sites: [] });
  const rules = policyDigest(w.landing().records.policy(w.project.id).policy);
  const open = () =>
    w.command('OpenNightPass', {
      since: away.away.current()?.since,
      until: away.until(10),
      projects: [{ projectId: w.project.id, rules, loops: [], takeBack: false }],
      again: null,
    });
  now.rules = signed({ nightPass: false });
  assert.deepEqual(
    [open().reason, open().next],
    ['night-pass-held', 'demo-shop: Acme Security does not allow night passes.'],
  );
  // A pass that was open before stops counting too.
  now.rules = null;
  assert.equal(open().outcome, 'applied');
  now.rules = signed({ nightPass: false });
  const waits = w.thread(({ landing }) => landing?.state === 'held');
  w.send('Sum the order.');
  assert.match((await waits).landing?.reason ?? '', ASKS);
  assert.equal(merges(w), 0);
});

test('without rules of an organization nothing changes for the person', { timeout }, async (t) => {
  const { w, read } = await ruled(t, null);
  const scanner = realpathSync(w.policy.scanner?.path ?? '');
  assert.equal(read().organization, null);
  assert.deepEqual(read().policy, {
    ...DEFAULT_LANDING_POLICY,
    ...w.policy,
    repository: { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' },
    // The save names the exact file of the scanner.
    scanner: {
      path: scanner,
      sha256: createHash('sha256').update(readFileSync(scanner)).digest('hex'),
    },
  });
});
