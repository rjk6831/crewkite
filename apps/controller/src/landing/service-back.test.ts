import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type Landing, type LandingPolicy, NO_LANDING_HOOKS } from '@crewkite/contracts';
import { awayFor } from '../chat/service-test-support.ts';
import { git, landingWorld, SUM, writes } from './landing-test-support.ts';
import { policyDigest } from './records.ts';

// A merge that breaks the base at night. The pass lets CrewKite take its own merge back.

const timeout = 60_000;
const RED = [{ name: 'smoke', conclusion: 'failure' }];
const BROKE = /^smoke failed on main after the merge at [0-9a-f]{7}\./;

/** A night whose pass covers the project, with the first change merged and its checks still out. */
async function merged(
  t: TestContext,
  { takeBack = true, policy = {} }: { takeBack?: boolean; policy?: Partial<LandingPolicy> } = {},
) {
  const away = awayFor();
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM })],
    away,
    policy,
  });
  const before = git(w.bare, 'rev-parse', 'main^{tree}');
  const start = w.main();
  away.leave(10, { sites: [] });
  const rules = policyDigest(w.landing().records.policy(w.project.id).policy);
  const open = (again = false) =>
    w.command('OpenNightPass', {
      since: again ? undefined : away.away.current()?.since,
      until: away.until(10),
      projects: [{ projectId: w.project.id, rules, loops: [], takeBack }],
      again: again ? (away.away.record()?.since ?? null) : null,
    });
  assert.equal(open().outcome, 'applied');
  const parked = w.parkAt('after');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const merge = w.main();
  const checks = (more: ReturnType<typeof w.hub>['checks']) =>
    w.hub({ checks: { ...w.hub().checks, ...more } });
  /** Turns the merge red and lets the landing read it, up to its first wait on the way back. */
  const turnRed = async () => {
    checks({ [merge]: RED });
    const waits = w.parkAt('back');
    w.release();
    await waits;
  };
  return { w, away, before, checks, end, merge, open, start, turnRed };
}
type Night = Awaited<ReturnType<typeof merged>>;
const paused = ({ w }: Night) => {
  const { data } = w.command('ReadLanding', { projectId: w.project.id });
  assert(data?.kind === 'landing');
  return data.paused?.by ?? null;
};
const merges = ({ w }: Night) => w.writes().filter(({ path }) => path.endsWith('/merge')).length;
const tree = ({ w }: Night) => git(w.bare, 'rev-parse', 'main^{tree}');
const held = (landing: Landing, reason: RegExp) => {
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', reason);
};

test('a merge that turns the base red is taken back, and the project waits for the person', {
  timeout,
}, async (t) => {
  const night = await merged(t);
  const { w, away, before, end, merge, turnRed } = night;
  await turnRed();
  assert.match(
    w.service().landingFacts(w.taskId)?.thread.landing?.reason ?? '',
    /CrewKite takes the change back\.$/,
  );
  w.release();
  const landing = await end;
  held(landing, BROKE);
  assert.match(
    landing.reason ?? '',
    /Pull request #8 took the change back\. The checks on main pass again\. Landing stays paused in this project until you look\.$/,
  );
  assert.equal(tree(night), before);
  assert.equal(git(w.bare, 'rev-parse', 'main^'), merge, 'one merge on top, no rewrite');
  const pull = w.hub().pulls[1];
  assert.equal(pull?.title, 'revert: Sum the order total');
  assert.match(pull?.body ?? '', /^smoke failed on main.+\n\nThis takes back pull request #7/);
  assert.equal(merges(night), 2);
  assert.equal(landing.back?.mergeCommit, w.main());
  assert.equal(landing.mergeCommit, merge);
  assert.equal(landing.pr?.number, 7);
  assert.equal(paused(night), 'landing');
  const report = () => w.landing().report(away.away.record());
  const overnight = report();
  assert.deepEqual(
    overnight.changes.map(({ project, state, takenBack, url }) => [project, state, takenBack, url]),
    [['demo-shop', 'held', true, landing.pr?.url]],
  );
  assert.equal(overnight.changes[0]?.line, `${landing.reason} Scanner: passed.`);
  assert.deepEqual(
    overnight.stops.map(({ project, reason }) => [project, BROKE.test(reason)]),
    [['demo-shop', true]],
  );
  assert.equal(
    (await w.undo({ landingId: landing.id, confirm: 'explicit' })).reason,
    'landing-undone',
  );
  away.back();
  w.landing().passEnded();
  assert.deepEqual(report(), overnight);
  assert.equal(w.command('ResumeLanding', { projectId: w.project.id }).outcome, 'applied');
  assert.equal(paused(night), null);
  assert.deepEqual(report(), overnight, 'Resume keeps the stop in the report');
  const record = away.away.record();
  assert.ok(record);
  const saved = w.store.awayChanges(record);
  assert.equal(saved?.changes[0]?.project, w.project.id);
  assert.equal(saved?.stops[0]?.project, w.project.id);
  await w.restart();
  assert.deepEqual(report(), overnight, 'the last report survives a restart');
  away.leave(1);
  assert.deepEqual(report(), { changes: [], moreChanges: 0, stops: [] });
});

test('a pass that does not allow it leaves the red base to the person', { timeout }, async (t) => {
  const night = await merged(t, { takeBack: false });
  const { w, checks, end, merge } = night;
  checks({ [merge]: RED });
  w.release();
  held(await end, /Undo opens a pull request that takes the change back\.$/);
  assert.equal(w.main(), merge);
  assert.equal(paused(night), 'landing');

  // The time can end without an open window. Resume happens before anyone reads the report.
  w.sleep(11 * 60);
  assert.equal(night.away.away.current(), null);
  assert.equal(w.command('ResumeLanding', { projectId: w.project.id }).outcome, 'applied');
  assert.equal(paused(night), null);
  await w.restart();
  const report = w.landing().report(night.away.away.record());
  assert.match(report.stops[0]?.reason ?? '', BROKE);
  assert.equal(report.changes[0]?.takenBack, false);
});

test('a merge hook is asked about the way back too, and can leave the base as it is', {
  timeout,
  skip: process.platform === 'win32' && 'A hook is a program with a POSIX path.',
}, async (t) => {
  const mine = mkdtempSync(join(tmpdir(), 'ck-hook-'));
  t.after(() => rmSync(mine, { recursive: true, force: true }));
  const path = join(mine, 'may-merge');
  writeFileSync(path, '#!/bin/sh\n! grep -q \'"takesBack": true\' "$1"\n', { mode: 0o700 });
  const night = await merged(t, {
    policy: { hooks: { ...NO_LANDING_HOOKS, merge: { path, sha256: null } } },
  });
  const { w, end, merge, turnRed } = night;
  await turnRed();
  w.release();
  held(
    await end,
    /CrewKite could not take the change back\. Pull request #8 did not merge\. Your merge hook stopped it with the exit status 1\.$/,
  );
  assert.equal(w.main(), merge);
  assert.equal(merges(night), 1);
  assert.equal(w.hub().pulls[1]?.state, 'open');
});

test('a check that failed before the merge too is no reason to take it back', {
  timeout,
}, async (t) => {
  const night = await merged(t);
  const { w, checks, end, merge, start } = night;
  checks({ [merge]: RED, [start]: RED });
  w.release();
  held(await end, /could not take the change back\. smoke failed on main before the merge too\.$/);
  assert.equal(w.main(), merge);
  assert.equal(w.hub().pulls.length, 1);
});

test('someone who pushes meanwhile finds the pull request open and unmerged', {
  timeout,
}, async (t) => {
  const night = await merged(t);
  const { w, end, turnRed } = night;
  await turnRed();
  const theirs = w.pushToMain({ 'src/other.mjs': 'export const other = 1;\n' });
  w.release();
  held(await end, /main moved meanwhile\. Merge pull request #8 yourself\.$/);
  assert.equal(w.main(), theirs);
  assert.equal(w.hub().pulls[1]?.state, 'open');
});

test('checks that fail on the way back stop it before the merge', { timeout }, async (t) => {
  const night = await merged(t);
  const { w, checks, end, merge, turnRed } = night;
  await turnRed();
  checks({ '*': [{ name: 'verify', conclusion: 'failure' }] });
  w.release();
  held(await end, /could not take the change back\. verify failed on pull request #8\.$/);
  assert.equal(w.main(), merge);
});

test('a base that stays red after it says so', { timeout }, async (t) => {
  const night = await merged(t);
  const { checks, end, turnRed, w, before } = night;
  await turnRed();
  checks({ main: RED });
  w.release();
  held(await end, /Pull request #8 took the change back, and smoke still failed on main\.$/);
  assert.equal(tree(night), before);
});

test('a deploy that fails is made good by a deploy without the change', { timeout }, async (t) => {
  const night = await merged(t, { policy: { level: 'deploy', workflow: 'release.yml' } });
  const { w, before, end } = night;
  w.hub({ run: { status: 'completed', conclusion: 'failure' } });
  const waits = w.parkAt('back');
  w.release();
  await waits;
  w.hub({ run: { status: 'completed', conclusion: 'success' } });
  w.release();
  const landing = await end;
  held(landing, /^release\.yml ended with failure\. Pull request #8 took the change back\./);
  assert.match(
    landing.reason ?? '',
    /The checks on main pass again, and release\.yml deployed it\./,
  );
  assert.equal(tree(night), before);
  const deploys = w.writes().filter(({ path }) => path.endsWith('/dispatches'));
  assert.equal(deploys.length, 2);
});

for (const [who, act] of [
  ['Stop', ({ w }: Night) => w.command('StopLanding', { taskId: w.taskId })],
  ['a pause', ({ w }: Night) => w.command('PauseLanding', { projectId: null })],
] as const)
  test(`${who} ends the way back, and nothing more merges`, { timeout }, async (t) => {
    const night = await merged(t);
    const { w, end, merge, turnRed } = night;
    await turnRed();
    assert.equal(act(night).outcome, 'applied');
    const landing = await end;
    assert.equal(landing.state, who === 'Stop' ? 'stopped' : 'held');
    assert.equal(w.main(), merge);
    assert.equal(w.hub().pulls[1]?.state, 'open');
  });

test('the way back ends well when the person comes back in the middle of it', {
  timeout,
}, async (t) => {
  const night = await merged(t);
  const { w, away, before, end, turnRed } = night;
  await turnRed();
  away.back();
  w.landing().passEnded();
  const report = () => w.landing().report(away.away.record());
  const atReturn = report().changes;
  assert.equal(atReturn[0]?.takenBack, false);
  w.release();
  held(await end, /The checks on main pass again\./);
  assert.equal(tree(night), before);
  assert.deepEqual(report().changes, atReturn, 'a later rollback leaves the report as it was');
});

for (const comes of [true, false])
  test(`a restart ${comes ? 'goes on with the way back once the pass is back' : 'without the pass leaves the rest to the person'}`, {
    timeout,
  }, async (t) => {
    const night = await merged(t);
    const { w, before, merge, open, turnRed } = night;
    await turnRed();
    await w.restart();
    const end = w.ended();
    if (comes) assert.equal(open(true).outcome, 'applied');
    const landing = await end;
    if (comes) {
      held(landing, /The checks on main pass again\./);
      assert.equal(tree(night), before);
      assert.equal(w.hub().pulls.length, 2);
      return;
    }
    held(landing, BROKE);
    assert.match(landing.reason ?? '', /The night pass is over\.$/);
    assert.equal(w.main(), merge);
    assert.equal(merges(night), 1);
    assert.equal(open(true).outcome, 'applied');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(w.landing().records.allRunning().length, 0);
    assert.equal(merges(night), 1, 'a late pass cannot start a finished rollback again');
  });

test('a pass restored after the first poll still covers the same rollback', {
  timeout,
}, async (t) => {
  const night = await merged(t);
  const { w, before, merge, open, turnRed } = night;
  await turnRed();
  const requests = w.writes();
  await w.restart();
  const end = w.ended();
  // The fixture advances its clock by one poll on the next turn.
  const restarted = Date.parse(w.now());
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(Date.parse(w.now()) - restarted >= 30_000);
  assert.equal(w.main(), merge);
  assert.deepEqual(w.writes(), requests);
  assert.equal(open(true).outcome, 'applied');
  held(await end, /The checks on main pass again\./);
  assert.equal(tree(night), before);
  assert.equal(w.hub().pulls.length, 2);
  assert.equal(merges(night), 2);
});

test('a later night cannot take over a rollback that was still finishing', {
  timeout,
}, async (t) => {
  const night = await merged(t);
  const { w, away, merge, open, start, turnRed } = night;
  const checking = w.stopAt(`commits/${start}/check-runs`);
  const waiting = turnRed();
  const go = await checking;
  try {
    away.back();
    assert.equal(w.command('ResumeLanding', { projectId: w.project.id }).outcome, 'applied');
    away.leave(1);
    assert.equal(open().outcome, 'applied');
  } finally {
    go();
  }
  await waiting;
  const sent = w.writes();
  await w.restart();
  const end = w.ended();
  assert.equal(open(true).outcome, 'applied');
  held(await end, /The night pass is over\.$/);
  assert.equal(w.main(), merge);
  assert.deepEqual(w.writes(), sent);
  assert.equal(w.hub().pulls[1]?.state, 'open');
});

test('a restored pass cannot replace a closed rollback pull request', { timeout }, async (t) => {
  const { w, end, merge, open, turnRed } = await merged(t);
  w.hub({ down: ['POST /pulls'] });
  await turnRed();
  const request = w.effects.list(w.taskId).at(-1);
  assert(request?.kind === 'pr-open' && request.state === 'unknown');

  // GitHub got the request. Someone closed the pull request before CrewKite read it back.
  const sent = w.writes();
  const input = sent.at(-1)?.input;
  assert(input);
  const { head, base, title, body } = input;
  assert(typeof head === 'string' && typeof base === 'string');
  assert(typeof title === 'string' && typeof body === 'string');
  const closed = { number: 8, branch: head, base, title, body, state: 'closed' };
  w.hub({ down: [], pulls: [...w.hub().pulls, closed] });

  const firstPoll = w.parkAt('back');
  await w.restart();
  await firstPoll;
  const nextPoll = w.parkAt('back');
  w.release();
  await Promise.race([nextPoll, end]);
  assert.equal(w.store.remoteEffect(request.id)?.state, 'refused');
  assert.equal(open(true).outcome, 'applied');
  held(await end, /Pull request #8 was closed without a merge\.$/);
  assert.deepEqual(w.writes(), sent);
  assert.equal(w.main(), merge);
});

for (const [name, answered] of [
  ['Stop records a rollback that went out before a restart without sending it again', false],
  ['Stop reports a rollback that the controller just confirmed after restart', true],
] as const)
  test(name, { timeout }, async (t) => {
    const night = await merged(t);
    const { w, before, turnRed } = night;
    await turnRed();
    w.hub({ silent: true });
    const parked = w.parkAt('back');
    w.release();
    await parked;
    assert.equal(tree(night), before);
    assert.equal(w.landings()[0].back?.mergeCommit, null);
    const sent = w.writes();
    const reading = w.stopAt('pulls/8');
    await w.restart();
    const end = w.ended();
    const go = await reading;
    if (answered) {
      const waiting = w.parkAt('back');
      go();
      await waiting;
      assert.equal(w.landings()[0].back?.mergeCommit, w.main());
    }
    try {
      assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
    } finally {
      if (!answered) go();
    }
    const landing = await end;
    assert.equal(landing.state, 'stopped');
    assert.equal(landing.back?.mergeCommit, w.main());
    assert.match(landing.reason ?? '', /Pull request #8 had taken the change back already\./);
    assert.equal(merges(night), 2);
    assert.deepEqual(w.writes(), sent);
  });

test('a failure to save the report cannot prevent Stop', { timeout }, async (t) => {
  const night = await merged(t);
  const { w, away, end, merge, turnRed } = night;
  await turnRed();
  away.back();
  w.store.db.exec(
    "CREATE TEMP TRIGGER refused BEFORE UPDATE ON receipts WHEN NEW.command_key='away' BEGIN SELECT RAISE(ABORT, 'refused'); END",
  );
  assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
  assert.equal((await end).state, 'stopped');
  assert.equal(w.main(), merge);
  assert.equal(merges(night), 1);
});

test('Stop while the way back merges says what GitHub did', { timeout }, async (t) => {
  const night = await merged(t);
  const { w, before, end, turnRed } = night;
  await turnRed();
  const stands = w.stopAt('/merge');
  w.release();
  const go = await stands;
  assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
  go();
  const landing = await end;
  assert.equal(landing.state, 'stopped');
  assert.match(landing.reason ?? '', / Pull request #8 had taken the change back already\.$/);
  assert.equal(tree(night), before);
});

test('a merge that GitHub never answers is read and not sent again', { timeout }, async (t) => {
  const night = await merged(t);
  const { w, before, end, turnRed } = night;
  await turnRed();
  w.hub({ silent: true });
  w.release();
  held(await end, /Pull request #8 took the change back\. The checks on main pass again\./);
  assert.equal(tree(night), before);
  assert.equal(merges(night), 2);
});
