import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git, landingWorld, SUM, writes } from './landing-test-support.ts';

// A merge that went out cannot be called back. Whatever happens to its landing afterwards, the
// record says what GitHub did.

const timeout = 60_000;
const CHANGE = [writes({ 'src/total.mjs': SUM })];
const TAX = writes({ 'src/tax.mjs': 'export const TAX = 20;\n' });
type World = Awaited<ReturnType<typeof landingWorld>>;

const sent = (w: World, part: string) => w.writes().filter(({ path }) => path.includes(part));
const mergedToday = (w: World) => w.landing().records.mergedOn(w.project.id, w.now());
const paused = (w: World) => {
  const { data } = w.command('ReadLanding', { projectId: w.project.id });
  assert(data?.kind === 'landing');
  return data.paused;
};

/** Does `act` after GitHub merged and before its answer is here. */
async function whileMerging(w: World, act: () => unknown) {
  const end = w.ended();
  const stopped = w.stopAt('/merge');
  w.send('Sum the order.');
  const goOn = await stopped;
  await act();
  goOn();
  return end;
}

for (const [name, act, state, reason] of [
  [
    'a stop',
    (w: World) => w.command('StopLanding', { taskId: w.taskId }),
    'stopped',
    /^You stopped it\. Pull request #7 had merged into main already, at [0-9a-f]{7}\.$/,
  ],
  [
    'a pause',
    (w: World) => w.command('PauseLanding', { projectId: null }),
    'held',
    /^You paused landing\. Pull request #7 had merged into main already/,
  ],
  [
    'a change of the rules',
    (w: World) => w.save({ ...w.policy, hold: ['src/billing'] }),
    'held',
    /^The landing rules changed while this ran\. Pull request #7 had merged into main already/,
  ],
] as const)
  test(`a merge that was out before ${name} is recorded, counted and can be undone`, {
    timeout,
  }, async (t) => {
    const w = await landingWorld(t, {
      builder: CHANGE,
      policy: { level: 'deploy', workflow: 'release.yml' },
    });
    const before = git(w.bare, 'rev-parse', 'main^{tree}');
    const landing = await whileMerging(w, () => {
      assert.equal(act(w).outcome, 'applied', name);
      const [running] = w.landings();
      assert.equal(running.ending?.state, state, name);
      assert.match(
        w.service().landingFacts(w.taskId)?.thread.landing?.reason ?? '',
        /A write was on its way to GitHub already, so this waits for the answer\.$/,
      );
    });
    assert.equal(landing.state, state, name);
    assert.match(landing.reason ?? '', reason, name);
    assert.equal(landing.mergeCommit, w.main(), name);
    assert.equal(mergedToday(w), 1, name);
    assert.deepEqual(sent(w, 'dispatches'), [], name);
    const undo = await w.undo({ landingId: landing.id, confirm: 'explicit' });
    assert.equal(undo.outcome, 'applied', undo.next);
    assert.equal(git(w.bare, 'rev-parse', `${w.hub().pulls[1].branch}^{tree}`), before, name);
  });

test('the base is still watched after a stop, and a red check pauses the project', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: [...CHANGE, TAX] });
  const landing = await whileMerging(w, () => {
    assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
    w.hub({
      checks: { ...w.hub().checks, [w.main()]: [{ name: 'smoke', conclusion: 'failure' }] },
    });
  });
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /^smoke failed on main after the merge at [0-9a-f]{7}\./);
  assert.equal(paused(w)?.by, 'landing');

  // Resume concerns the project. Only Land this thread can take back this Stop.
  assert.equal(w.command('ResumeLanding', { projectId: w.project.id }).outcome, 'applied');
  assert.equal(paused(w), null);
  const done = w.finished();
  assert.equal(w.send('Add tax.').outcome, 'applied');
  await done;
  assert.equal(w.landings().length, 1);
  assert.equal(sent(w, '/merge').length, 1);
});

test('a stop while the base is watched keeps the merge on record and starts no deploy', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: CHANGE,
    policy: { level: 'deploy', workflow: 'release.yml' },
  });
  const parked = w.parkAt('after');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
  assert.equal(w.landings()[0].state, 'waiting');
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'stopped');
  assert.equal(landing.mergeCommit, w.main());
  assert.deepEqual(sent(w, 'dispatches'), []);
});

test('a merge whose answer never came is looked up on GitHub and never sent again', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  w.hub({ silent: true });
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.mergeCommit, w.main());
  assert.equal(sent(w, '/merge').length, 1);
  assert.equal(mergedToday(w), 1);

  const lost = await landingWorld(t, { builder: CHANGE });
  lost.hub({ down: ['PUT /merge'] });
  const held = await lost.work();
  assert.equal(held.state, 'held');
  assert.match(held.reason ?? '', /^The merge did not go through\. /);
  assert.equal(held.mergeCommit, null);
  assert.equal(sent(lost, '/merge').length, 1);
});

test('after a restart the landing first reads what its merge came to', { timeout }, async (t) => {
  const w = await landingWorld(t, {
    builder: CHANGE,
    policy: { level: 'deploy', workflow: 'release.yml' },
  });
  w.hub({ silent: true });
  const parked = w.parkAt('merge');
  w.send('Sum the order.');
  await parked;
  assert.equal(w.landings()[0].mergeCommit, null);
  const end = w.ended();
  await w.restart();
  const landing = await end;
  // The new start has no yes to its rules yet, so the merge is recorded and no deploy begins.
  assert.equal(landing.state, 'held');
  assert.match(
    landing.reason ?? '',
    /^Nothing lands here until you save these rules in the CrewKite window.* Pull request #7 had merged into main already, at [0-9a-f]{7}\.$/,
  );
  assert.equal(landing.mergeCommit, w.main());
  assert.equal(mergedToday(w), 1);
  assert.equal(sent(w, '/merge').length, 1);
  assert.deepEqual(sent(w, 'dispatches'), []);
});

test('a change that finishes while the last merge is watched lands after it', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: [...CHANGE, TAX] });
  const parked = w.parkAt('after');
  const first = w.ended();
  w.send('Sum the order.');
  await parked;
  const free = w.finished();
  w.send('Add the tax.');
  await free;
  assert.equal(w.landings().length, 1);
  w.release();
  await first;
  assert.equal(w.landings()[0].state, 'landed', w.landings()[0].reason ?? '');
  const second = await w.ended();
  assert.equal(second.state, 'landed', second.reason ?? '');
  assert.equal(second.pr?.number, 8);
  assert.equal(git(w.bare, 'show', 'main:src/tax.mjs'), 'export const TAX = 20;');
});

test('a deploy needs a check that passed on the merge itself', { timeout }, async (t) => {
  for (const [name, checks] of [
    ['none', []],
    ['skipped', [{ name: 'smoke', conclusion: 'skipped' }]],
  ] as const) {
    const w = await landingWorld(t, {
      builder: CHANGE,
      policy: { level: 'deploy', workflow: 'release.yml' },
    });
    const parked = w.parkAt('after');
    const end = w.ended();
    w.send('Sum the order.');
    await parked;
    w.hub({ checks: { ...w.hub().checks, [w.main()]: [...checks] } });
    w.release();
    const landing = await end;
    assert.equal(landing.state, 'held', name);
    assert.match(
      landing.reason ?? '',
      /^The merge is done and release\.yml did not start\. No check passed on main after the merge/,
      name,
    );
    assert.deepEqual(sent(w, 'dispatches'), [], name);
  }
});

test('a workflow with jobs still to list keeps the landing waiting', { timeout }, async (t) => {
  const w = await landingWorld(t, {
    builder: CHANGE,
    policy: { level: 'deploy', workflow: 'release.yml' },
  });
  w.hub({ queued: true });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const again = w.parkAt('checks');
  w.release();
  await again;
  assert.deepEqual(sent(w, '/merge'), []);
  w.hub({ queued: false });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.run?.id, '9001');
});
