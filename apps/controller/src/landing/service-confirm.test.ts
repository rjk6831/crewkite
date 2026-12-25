import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LandingPolicy } from '@crewkite/contracts';
import { git, landingWorld, SUM, writes } from './landing-test-support.ts';

// Rules that let changes merge count once the person saved them in the window of the app that runs
// this controller. The database is a file that every program of this person can write, so nothing
// in it stands for that yes.

const timeout = 60_000;
const CHANGE = [writes({ 'src/total.mjs': SUM })];
const TAX = writes({ 'src/tax.mjs': 'export const TAX = 20;\n' });
type World = Awaited<ReturnType<typeof landingWorld>>;

const ASKS = /^Nothing lands here until you save these rules in the CrewKite window/;
const read = (w: World) => {
  const { data } = w.command('ReadLanding', { projectId: w.project.id });
  assert(data?.kind === 'landing');
  return data;
};
/** Writes the project's rules as a program with the database open would. */
const plant = (w: World, policy: LandingPolicy) =>
  w.store.db
    .prepare('UPDATE landing_policies SET body=? WHERE project_id=?')
    .run(JSON.stringify(policy), w.project.id);
const rowOf = (w: World) =>
  JSON.parse(
    w.store.db.prepare('SELECT body FROM landing_policies WHERE project_id=?').get(w.project.id)
      ?.body as string,
  );
/** Sends a request whose finished change must wait, and answers with what the thread says. */
async function waits(w: World, text = 'Sum the order.') {
  const before = [w.landings().length, w.main(), w.writes().length];
  const held = w.thread(({ landing }) => landing?.state === 'held' && landing.id === null);
  w.send(text);
  const { landing } = await held;
  assert.deepEqual([w.landings().length, w.main(), w.writes().length], before);
  return landing?.reason ?? '';
}

test('rules written into the database let nothing merge until the window saves them', {
  timeout,
}, async (t) => {
  for (const level of ['merge', 'deploy'] as const) {
    const w = await landingWorld(t, { builder: CHANGE, policy: { level: 'pull-request' } });
    assert.equal(read(w).unconfirmed, null);
    const wider = { ...rowOf(w), level, workflow: level === 'deploy' ? 'release.yml' : null };
    plant(w, wider);
    assert.equal(read(w).policy.level, level);
    assert.match(read(w).unconfirmed ?? '', ASKS);
    assert.match(await waits(w), ASKS);
    assert.deepEqual(
      w.notices.map(({ kind }) => kind),
      ['held'],
    );
    assert.equal(
      w.command('StartLanding', { taskId: w.taskId }).reason,
      'landing-unconfirmed',
      'the start needs the rules saved as well',
    );
    // The same rules from a terminal loosen nothing, and they are no yes either.
    assert.equal(w.save(wider, false).outcome, 'applied');
    assert.match(read(w).unconfirmed ?? '', ASKS);
    // Nor are they without the second yes.
    const silent = { projectId: w.project.id, policy: wider };
    assert.equal(w.command('SetLandingPolicy', silent).outcome, 'applied');
    assert.match(read(w).unconfirmed ?? '', ASKS);

    assert.equal(w.save(wider).outcome, 'applied');
    assert.equal(read(w).unconfirmed, null);
    const end = w.ended();
    assert.equal(w.command('StartLanding', { taskId: w.taskId }).outcome, 'applied');
    const landing = await end;
    assert.equal(landing.state, 'landed', landing.reason ?? '');
    assert.equal(landing.mergeCommit, w.main());
  }
});

test('the rules of an earlier yes do not count again once the person lowered them', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const agreed = rowOf(w);
  assert.equal(read(w).unconfirmed, null);
  assert.equal(w.save({ ...w.policy, level: 'branch' }, false).outcome, 'applied');
  plant(w, agreed);
  assert.match(read(w).unconfirmed ?? '', ASKS);
  assert.match(await waits(w), ASKS);
});

test('a yes counts for the repository its question named and for no other', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE, policy: { level: 'pull-request' } });
  const answer = (repository: LandingPolicy['repository'], fromWindow = true) =>
    w.command(
      'SetLandingPolicy',
      {
        projectId: w.project.id,
        policy: { ...w.policy, level: 'merge', repository },
        confirm: 'explicit',
      },
      fromWindow,
    );
  const asked = read(w).repository;
  assert.deepEqual(asked, { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' });
  // The question stands open, and the remote moves under it.
  git(w.root, 'remote', 'set-url', 'origin', 'https://github.com/someone/else.git');
  const refused = answer(asked);
  assert.equal(refused.reason, 'landing-repository-changed');
  assert.match(
    refused.next ?? '',
    /^origin names someone\/else now, and you were asked about crew-kite\/demo-shop\. Nothing was saved\./,
  );
  assert.equal(answer(null).reason, 'landing-repository-changed');
  assert.equal(read(w).policy.level, 'pull-request');
  assert.deepEqual(read(w).policy.repository, asked);

  const moved = read(w).repository;
  assert.deepEqual(moved, { host: 'github.com', owner: 'someone', name: 'else' });
  assert.equal(answer(moved).outcome, 'applied');
  assert.equal(read(w).unconfirmed, null);
  // The same rules confirmed again are held to it as well.
  assert.equal(answer(asked).reason, 'landing-repository-changed');
  // GitHub takes a name in any case, and so does the answer.
  assert.equal(answer({ host: 'github.com', owner: 'Someone', name: 'Else' }).outcome, 'applied');

  // Another remote is looked up before its question is asked.
  git(w.root, 'remote', 'add', 'fork', 'https://github.com/dana/demo-shop.git');
  const { data } = w.command('ReadLanding', { projectId: w.project.id, remote: 'fork' });
  assert(data?.kind === 'landing');
  assert.deepEqual(data.repository, { host: 'github.com', owner: 'dana', name: 'demo-shop' });
  assert.equal(data.policy.remote, 'origin');
});

test('tighter rules from a terminal keep the yes, and any other hand on them ends it', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  assert.equal(w.save({ ...w.policy, hold: ['src/billing'] }, false).outcome, 'applied');
  assert.equal(read(w).unconfirmed, null);
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  plant(w, { ...rowOf(w), hold: [] });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'held');
  assert.equal(landing.reason, 'The landing rules changed while this ran.');
  assert.equal(landing.mergeCommit, null);
  assert.match(read(w).unconfirmed ?? '', ASKS);
});

test("a landing whose own copy of the rules changed is held, and so is one of a planted project's rules", {
  timeout,
}, async (t) => {
  for (const [name, change] of [
    // Its steps read this copy, and the project's rules still are the ones the person saved.
    ['its copy', (w: World) => ({ policy: { ...rowOf(w), base: 'release' } })],
    ['its level', (w: World) => ({ policy: { ...rowOf(w), level: 'deploy', workflow: 'x.yml' } })],
  ] as const) {
    const w = await landingWorld(t, { builder: CHANGE });
    const parked = w.parkAt('checks');
    const end = w.ended();
    w.send('Sum the order.');
    await parked;
    const [running] = w.landings();
    w.store.db
      .prepare('UPDATE landings SET body=? WHERE id=?')
      .run(JSON.stringify({ ...running, ...change(w) }), running.id);
    w.release();
    const landing = await end;
    assert.equal(landing.state, 'held', name);
    assert.equal(landing.reason, 'The landing rules changed while this ran.', name);
    assert.deepEqual(
      w.writes().map(({ method }) => method),
      ['POST'],
      name,
    );
  }
});

test('a pause stays when its row goes from the database', { timeout }, async (t) => {
  for (const projectId of ['project', null]) {
    const w = await landingWorld(t, { builder: CHANGE });
    const scope = { projectId: projectId && w.project.id };
    assert.equal(w.command('PauseLanding', scope).outcome, 'applied');
    w.store.db.prepare('DELETE FROM landing_pauses').run();
    assert.equal(read(w).paused?.by, 'person');
    const free = w.finished();
    w.send('Sum the order.');
    await free;
    assert.deepEqual(w.landings(), []);
    assert.equal(w.command('StartLanding', { taskId: w.taskId }).reason, 'landing-paused');
    assert.equal(w.command('ResumeLanding', scope).outcome, 'applied');
    assert.equal(read(w).paused, null);
    const end = w.ended();
    assert.equal(w.command('StartLanding', { taskId: w.taskId }).outcome, 'applied');
    assert.equal((await end).state, 'landed');
  }
});

test('each start of the app asks once more, and a landing cut off before its merge waits', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: [...CHANGE, TAX] });
  const parked = w.parkAt('checks');
  w.send('Sum the order.');
  await parked;
  const cut = w.ended();
  // Rules that another controller saved look the same here: they were there when this one started.
  await w.restart();
  const held = await cut;
  assert.equal(held.state, 'held');
  assert.match(held.reason ?? '', ASKS);
  assert.equal(held.mergeCommit, null);
  assert.deepEqual(
    w.writes().map(({ method }) => method),
    ['POST'],
  );
  assert.match(read(w).unconfirmed ?? '', ASKS);
  assert.match(await waits(w, 'Add the tax.'), ASKS);
  assert.equal(w.save().outcome, 'applied');
  const end = w.ended();
  assert.equal(w.command('StartLanding', { taskId: w.taskId }).outcome, 'applied');
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
});

test('below a merge the rules count across a restart', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE, policy: { level: 'pull-request' } });
  await w.restart();
  assert.equal(read(w).unconfirmed, null);
  assert.equal((await w.work()).state, 'landed');
});
