import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, landingWorld, SUM, says, writes } from './landing-test-support.ts';

const timeout = 60_000;
const CHANGE = [writes({ 'src/total.mjs': SUM })];
type World = Awaited<ReturnType<typeof landingWorld>>;
const LIMITS = {
  repairs: 2,
  minutes: 60,
  perDay: 5,
  files: 40,
  lines: 1000,
  usageLeft: 20,
  spotCheck: 0,
};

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

for (const [name, act, state, reason] of [
  [
    'a stop',
    (w: World) => w.command('StopLanding', { taskId: w.taskId }),
    'stopped',
    /^You stopped it\.$/,
  ],
  [
    'a pause',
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
] as const)
  test(`${name} ends a waiting landing before its merge`, { timeout }, async (t) => {
    const w = await landingWorld(t, { builder: CHANGE });
    const landing = await atChecks(w, () => assert.equal(act(w).outcome, 'applied', name));
    assert.equal(landing.state, state, name);
    assert.match(landing.reason ?? '', reason, name);
    assert.equal(merges(w), 0, name);
  });

test('a side question leaves a waiting landing alone', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: [...CHANGE, says('It adds them.')] });
  const landing = await atChecks(w, async () => {
    const answered = Promise.withResolvers<void>();
    const stop = w.store.subscribe(({ type, payload }) => {
      if (type === 'conversation.entry' && (payload as { text?: string }).text === 'It adds them.')
        answered.resolve();
    });
    t.after(stop);
    const question = { taskId: w.taskId, family: 'openai', question: 'What does it do?' } as const;
    assert.equal(w.act((after) => w.service().ask(question, after)).outcome, 'applied');
    await answered.promise;
    stop();
  });
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(merges(w), 1);
  assert.equal(w.landings().length, 1);
});

/** Runs a landing up to its last look at GitHub, does `act` there, and lets the merge go on. */
async function atLastLook(w: World, part: string, nth: number, act: () => unknown) {
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const stopped = w.stopAt(part, nth);
  w.release();
  const goOn = await stopped;
  await act();
  goOn();
  return end;
}
/** The pull request is read twice for the checks, so the third read is the first of the last look. */
const PULL = ['/pulls/7', 3] as const;

test('a stop during the very last read is seen before the merge goes out', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const landing = await atLastLook(w, '/pulls/7/reviews', 2, () => {
    assert.equal(w.landings().at(-1)?.step, 'merge');
    assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
  });
  assert.equal(landing.state, 'stopped');
  assert.equal(landing.reason, 'You stopped it.');
  // The landing ends at once, and the write it had confirmed is refused a moment later.
  const merge = () => w.effects.list(w.taskId).find(({ kind }) => kind === 'merge');
  while (merge()?.state === 'confirmed' || merge()?.state === 'sent')
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(merge()?.state, 'refused');
  assert.equal(merges(w), 0);
  assert.equal(w.hub().pulls[0].state, 'open');
});

for (const [name, change, reason] of [
  [
    'a request for changes',
    { reviews: [{ user: { login: 'dana' }, state: 'CHANGES_REQUESTED' }] },
    /^dana asked for changes on the pull request\.$/,
  ],
  [
    'a base that requires nothing any more',
    { required: [] },
    /^GitHub requires no check on the branch/,
  ],
  [
    'a required check that turned red',
    { checks: { '*': [{ name: 'verify', conclusion: 'failure' }] } },
    /^verify failed on GitHub\. The rules allow no repair\.$/,
  ],
  [
    'a required check GitHub skipped',
    { checks: { '*': [{ name: 'verify', conclusion: 'skipped' }] } },
    /^GitHub counts verify as green, but it did not run to a pass on this commit\./,
  ],
] as const)
  test(`the last look before the merge sees ${name}`, { timeout }, async (t) => {
    const w = await landingWorld(t, {
      builder: CHANGE,
      policy: { limits: { ...LIMITS, repairs: 0 } },
    });
    const landing = await atLastLook(w, ...PULL, () => w.hub(change as never));
    assert.equal(landing.state, 'held');
    assert.match(landing.reason ?? '', reason);
    assert.equal(merges(w), 0);
  });

test('a base that moves during the last look goes into the change before the merge', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  let moved = '';
  const landing = await atLastLook(w, ...PULL, () => {
    moved = w.pushToMain({ 'src/other.mjs': 'export const OTHER = 1;\n' });
  });
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.updates, 1);
  assert.equal(landing.onto, moved);
  assert.equal(merges(w), 1);
});

for (const [name, act, reason] of [
  [
    'a request for changes',
    (w: World) => w.hub({ reviews: [{ user: { login: 'dana' }, state: 'CHANGES_REQUESTED' }] }),
    /^dana asked for changes on the pull request\.$/,
  ],
  ['a base that requires nothing', (w: World) => w.hub({ required: [] }), /requires? /],
  [
    'a required check that was skipped',
    (w: World) => w.hub({ checks: { '*': [{ name: 'verify', conclusion: 'skipped' }] } }),
    /^GitHub counts verify as green, but it did not run to a pass on this commit\./,
  ],
  [
    'a review required',
    (w: World) => w.hub({ mergeable: 'blocked' }),
    /^GitHub's rules on main want something this landing cannot give/,
  ],
  [
    'a closed pull request',
    (w: World) => w.hub({ pulls: w.hub().pulls.map((pull) => ({ ...pull, state: 'closed' })) }),
    /^Pull request #7 is not open\.$/,
  ],
  ['a check that no app posted', (w: World) => w.hub({ checks: { '*': [] } }), /minutes\.$/],
] as const)
  test(`GitHub has the last word on ${name}`, { timeout }, async (t) => {
    const w = await landingWorld(t, {
      builder: CHANGE,
      policy: { limits: { ...LIMITS, minutes: 5 } },
    });
    const landing = await atChecks(w, () => act(w));
    assert.equal(landing.state, 'held', name);
    assert.match(landing.reason ?? '', reason, name);
    assert.equal(merges(w), 0, name);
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

test('GitHub that does not answer is asked five times, then the landing is held', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const landing = await atChecks(w, () => w.hub({ down: ['GET /pulls/7'] }));
  assert.equal(landing.state, 'held');
  assert.equal(merges(w), 0);
});

test('letting changes merge takes the app window, whatever runs and whatever the request confirms', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE, policy: { level: 'pull-request' } });
  const refused = (result: { reason?: string }) =>
    assert.equal(result.reason, 'landing-window-only');
  const wider = { ...w.policy, level: 'merge' as const };
  refused(w.save(wider, false));
  refused(w.save({ ...wider, level: 'deploy', workflow: 'release.yml' }, false));
  assert.equal(
    w.command('SetLandingPolicy', { projectId: w.project.id, policy: wider }).reason,
    'landing-not-confirmed',
  );
  assert.equal(w.save(wider).outcome, 'applied');
  // Every rule that gets looser counts, and what starts a landing under these rules counts too.
  refused(w.save({ ...wider, checks: [] }, false));
  refused(w.save({ ...wider, hold: [], reviewer: 'any' }, false));
  refused(w.command('StartLanding', { taskId: w.taskId }, false));
  assert.equal(w.command('PauseLanding', { projectId: null }, false).outcome, 'applied');
  refused(w.command('ResumeLanding', { projectId: null }, false));
  assert.equal(w.save({ ...wider, hold: ['src/billing'] }, false).outcome, 'applied');
  assert.equal(w.save({ ...w.policy, level: 'branch' }, false).outcome, 'applied');
  assert.equal(w.command('ResumeLanding', { projectId: null }, false).outcome, 'applied');
});

test('below a merge a terminal waits until no turn and no check runs, and the window does not', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [[{ kind: 'wait' }]],
    policy: { level: 'branch' },
  });
  const wider = { ...w.policy, level: 'pull-request' as const };
  assert.equal(w.save(wider, false).outcome, 'applied');
  assert.equal(w.save(w.policy, false).outcome, 'applied');
  const running = w.thread(({ activeTurnId }) => activeTurnId !== null);
  w.send('Sum the order.');
  await running;
  assert.equal(w.save(wider, false).reason, 'work-running');
  assert.equal(w.command('StartLanding', { taskId: w.taskId }, false).reason, 'work-running');
  assert.equal(w.command('PauseLanding', { projectId: null }, false).outcome, 'applied');
  assert.equal(w.command('ResumeLanding', { projectId: null }, false).reason, 'work-running');
  assert.equal(w.command('ResumeLanding', { projectId: null }).outcome, 'applied');
  assert.equal(w.save(wider).outcome, 'applied');
});

test('a check of the change cannot loosen the rules while it runs', { timeout }, async (t) => {
  const marks = mkdtempSync(join(tmpdir(), 'ck-check-'));
  t.after(() => rmSync(marks, { recursive: true, force: true }));
  const [here, go] = [join(marks, 'here'), join(marks, 'go')];
  const w = await landingWorld(t, {
    builder: CHANGE,
    policy: { level: 'branch', checks: ['node wait.mjs'] },
    files: {
      'wait.mjs': `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(here)}, '');
while (!existsSync(${JSON.stringify(go)})) await new Promise((next) => setTimeout(next, 5));
`,
    },
  });
  const end = w.ended();
  w.send('Sum the order.');
  while (!existsSync(here)) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(w.landings().at(-1)?.step, 'accept');
  assert.equal(w.save({ ...w.policy, level: 'merge' }, false).reason, 'landing-window-only');
  assert.equal(w.save({ ...w.policy, checks: [] }, false).reason, 'work-running');
  assert.equal(w.save({ ...w.policy, level: 'pull-request' }, false).reason, 'work-running');
  writeFileSync(go, '');
  assert.equal((await end).state, 'landed');
  assert.equal(w.save({ ...w.policy, level: 'pull-request' }, false).outcome, 'applied');
});

test('the rules hold for the repository the remote named when they were saved', {
  timeout,
}, async (t) => {
  const elsewhere = (w: World) =>
    git(w.root, 'remote', 'set-url', 'origin', 'https://github.com/someone/else.git');
  const line =
    /^origin names someone\/else now, and these rules were saved for crew-kite\/demo-shop\. Save them again to land there\.$/;
  const read = (w: World) => {
    const { data } = w.command('ReadLanding', { projectId: w.project.id });
    assert(data?.kind === 'landing');
    return data;
  };
  const before = await landingWorld(t, { builder: CHANGE });
  assert.equal(read(before).remoteMoved, null);
  assert.deepEqual(read(before).policy.repository, {
    host: 'github.com',
    owner: 'crew-kite',
    name: 'demo-shop',
  });
  elsewhere(before);
  assert.match(read(before).remoteMoved ?? '', line);
  const held = await before.work();
  assert.equal(held.state, 'held');
  assert.match(held.reason ?? '', line);
  assert.deepEqual(before.writes(), []);

  const during = await landingWorld(t, { builder: CHANGE });
  const moved = await atChecks(during, () => elsewhere(during));
  assert.equal(moved.state, 'held');
  assert.match(moved.reason ?? '', line);
  assert.equal(merges(during), 0);
  // Saving the same rules for another repository lets more through, so a terminal cannot.
  assert.equal(during.save(during.policy, false).reason, 'landing-window-only');
  assert.equal(during.save().outcome, 'applied');
  assert.equal(read(during).remoteMoved, null);
});

test('a restart in the middle of the checks here holds the landing', { timeout }, async (t) => {
  const marks = mkdtempSync(join(tmpdir(), 'ck-check-'));
  t.after(() => rmSync(marks, { recursive: true, force: true }));
  const here = join(marks, 'here');
  const w = await landingWorld(t, {
    builder: CHANGE,
    policy: { level: 'branch', checks: ['node wait.mjs'] },
    files: {
      'wait.mjs': `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(here)}, '');
setInterval(() => {}, 1000);
`,
    },
  });
  w.send('Sum the order.');
  while (!existsSync(here)) await new Promise((resolve) => setTimeout(resolve, 5));
  await w.restart();
  const landing = w.landings().at(-1);
  assert.equal(landing?.state, 'held');
  assert.match(landing?.reason ?? '', /^CrewKite closed while this was at the accept step\./);
});

test('a thread the person kept out starts no landing by itself', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
  const free = w.finished();
  w.send('Sum the order.');
  await free;
  assert.deepEqual(w.landings(), []);
  assert.deepEqual(w.writes(), []);
});
