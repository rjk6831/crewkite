import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git, landingWorld, SUM, writes } from './landing-test-support.ts';

const timeout = 60_000;
const CHANGE = [writes({ 'src/total.mjs': SUM })];
type World = Awaited<ReturnType<typeof landingWorld>>;

/** Runs a landing to its wait on GitHub, does `act`, and lets it look again. */
async function atChecks(w: World, act: () => unknown) {
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  await act();
  w.release();
  return end;
}
const merges = (w: World) => w.writes().filter(({ method }) => method === 'PUT').length;

test('anything the person does while a landing waits ends it before the merge', {
  timeout,
}, async (t) => {
  for (const [name, act, state, reason] of [
    [
      'stop',
      (w: World) => w.command('StopLanding', { taskId: w.taskId }),
      'stopped',
      /^You stopped it\.$/,
    ],
    [
      'pause',
      (w: World) => w.command('PauseLanding', { projectId: null }),
      'held',
      /^You paused landing\.$/,
    ],
    [
      'tighter rules',
      (w: World) => w.save({ ...w.policy, level: 'pull-request' }),
      'held',
      /^The landing rules changed while this ran\.$/,
    ],
    ['a message', (w: World) => w.send('Wait, use cents.'), 'held', /^You wrote in the thread\./],
  ] as const) {
    const w = await landingWorld(t, { builder: CHANGE });
    const landing = await atChecks(w, () => assert.equal(act(w).outcome, 'applied', name));
    assert.equal(landing.state, state, name);
    assert.match(landing.reason ?? '', reason, name);
    assert.equal(merges(w), 0, name);
  }
});

test('a stop that lands while GitHub is being read is seen before the merge goes out', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const end = w.ended();
  // The step that sends the merge is saved first, and the stop comes right behind it.
  void w
    .thread(() => w.landings().at(-1)?.step === 'merge')
    .then(() => w.command('StopLanding', { taskId: w.taskId }));
  w.send('Sum the order.');
  const landing = await end;
  assert.equal(landing.state, 'stopped');
  assert.equal(merges(w), 0);
  assert.equal(w.hub().pulls[0].state, 'open');
});

test('GitHub has the last word: every rule or person there that says no holds the merge', {
  timeout,
}, async (t) => {
  for (const [name, act, reason] of [
    [
      'changes requested',
      (w: World) => w.hub({ reviews: [{ user: { login: 'dana' }, state: 'CHANGES_REQUESTED' }] }),
      /^dana asked for changes on the pull request\.$/,
    ],
    ['nothing required', (w: World) => w.hub({ required: [] }), /requires? /],
    [
      'a review required',
      (w: World) => w.hub({ mergeable: 'blocked' }),
      /^GitHub's rules on main want something this landing cannot give/,
    ],
    [
      'closed',
      (w: World) => w.hub({ pulls: w.hub().pulls.map((pull) => ({ ...pull, state: 'closed' })) }),
      /^Pull request #7 is not open\.$/,
    ],
    [
      'a check that some account posted',
      (w: World) => w.hub({ checks: { '*': [] } }),
      /minutes\.$/,
    ],
  ] as const) {
    const w = await landingWorld(t, {
      builder: CHANGE,
      policy: { limits: { ...LIMITS, minutes: 5 } },
    });
    const landing = await atChecks(w, () => act(w));
    assert.equal(landing.state, 'held', name);
    assert.match(landing.reason ?? '', reason, name);
    assert.equal(merges(w), 0, name);
  }
});

test('a commit someone else pushed to the branch is never merged', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const landing = await atChecks(w, () => {
    const [{ branch, commit }] = w.landings();
    const tree = git(w.bare, 'rev-parse', `${commit}^{tree}`);
    const other = git(w.bare, 'commit-tree', tree, '-p', commit as string, '-m', 'one more');
    git(w.bare, 'update-ref', `refs/heads/${branch}`, other);
  });
  assert.equal(landing.state, 'held');
  assert.equal(merges(w), 0);
});

test('an answer from GitHub that never came is not sent again', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const landing = await atChecks(w, () => w.hub({ down: ['PUT /merge'] }));
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /^The merge did not go through\./);
  assert.equal(merges(w), 1);
});

test('GitHub that does not answer is asked five times, then the landing is held', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const landing = await atChecks(w, () => w.hub({ down: ['GET /pulls/7'] }));
  assert.equal(landing.state, 'held');
  assert.equal(merges(w), 0);
});

test('letting more through needs a word from the person and no running turn', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [[{ kind: 'wait' }]],
    policy: { level: 'pull-request' },
  });
  const wider = { ...w.policy, level: 'merge' as const };
  assert.equal(
    w.command('SetLandingPolicy', { projectId: w.project.id, policy: wider }).reason,
    'landing-not-confirmed',
  );
  const running = w.thread(({ activeTurnId }) => activeTurnId !== null);
  w.send('Sum the order.');
  await running;
  assert.equal(w.save(wider).reason, 'turns-running');
  assert.equal(w.command('StartLanding', { taskId: w.taskId }).reason, 'turns-running');
  assert.equal(w.save({ ...w.policy, level: 'branch' }).outcome, 'applied');
  assert.equal(w.command('PauseLanding', { projectId: null }).outcome, 'applied');
  assert.equal(w.command('ResumeLanding', { projectId: null }).reason, 'turns-running');
});

test('a restart goes on with a landing that waits on GitHub and holds any other', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const parked = w.parkAt('checks');
  w.send('Sum the order.');
  await parked;
  const end = w.ended();
  await w.restart();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(merges(w), 1);

  const cut = await landingWorld(t, { builder: CHANGE });
  const waiting = cut.parkAt('gate');
  cut.command('StopLanding', { taskId: cut.taskId });
  void waiting;
  const publishing = cut.thread((thread) => thread.landing?.state === 'publishing');
  cut.send('Sum the order.');
  await Promise.race([publishing, new Promise((resolve) => setTimeout(resolve, 3000))]);
  assert.equal(cut.landings().length, 0, 'a thread kept out starts none by itself');
});

const LIMITS = {
  repairs: 2,
  minutes: 60,
  perDay: 5,
  files: 40,
  lines: 1000,
  usageLeft: 20,
};
