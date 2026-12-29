import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { CLEAN, git, landingWorld, SUM, writes } from './landing-test-support.ts';

const timeout = 60_000;
const SHIP = 'export const ship = 5;\n';
const TAX = 'export const tax = (sum) => sum * 0.2;\n';
const TAX_FIXED = 'export const tax = (sum) => Math.round(sum * 0.2);\n';

/**
 * Two threads of one project. The first has its turn and stands at a read of its pull request. The
 * second has got in line behind it.
 */
async function twoInLine(
  t: TestContext,
  options: Partial<Parameters<typeof landingWorld>[1]> = {},
) {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/ship.mjs': SHIP }), writes({ 'src/tax.mjs': TAX })],
    reviewer: [CLEAN, CLEAN],
    // The checks pass on main already, so each change can pass them without the other.
    files: { 'src/total.mjs': SUM },
    ...options,
  });
  const other = w.beside('Add the tax');
  const first = w.ended();
  const here = w.stopAt('pulls/7/reviews');
  w.send('Add shipping.');
  const go = await here;
  other.send('Add the tax.');
  await w.until(() => !!other.landing()?.line || other.landing()?.state === 'held');
  return { w, other, first, go };
}
const merges = (w: Awaited<ReturnType<typeof landingWorld>>) =>
  w.writes().flatMap(({ method, path }) => (method === 'PUT' ? [path.split('/').at(-2)] : []));

test('two changes merge one after the other, and the second is checked on top of the first', {
  timeout,
}, async (t) => {
  const { w, other, first, go } = await twoInLine(t);
  const waits = other.landing();
  assert.equal(waits?.line?.turn, null);
  assert.equal(waits?.updates, 0);
  assert.equal(other.shown()?.inLine, true);
  assert.deepEqual(merges(w), []);
  go();
  const one = await first;
  const two = await other.ended();
  assert.equal(one.state, 'landed', one.reason ?? '');
  assert.equal(two.state, 'landed', two.reason ?? '');
  assert.deepEqual(merges(w), ['7', '8']);
  // The commit that merged second holds the first merge, and it went through every gate again.
  assert.equal(two.onto, one.mergeCommit);
  assert.equal(two.updates, 1);
  assert.equal(other.shown()?.inLine, undefined);
  assert.notEqual(two.commit, waits?.commit);
  assert.equal(git(w.bare, 'rev-parse', `${two.mergeCommit}^`), one.mergeCommit);
  assert.equal(git(w.bare, 'show', 'main:src/ship.mjs'), SHIP.trim());
  assert.equal(git(w.bare, 'show', 'main:src/tax.mjs'), TAX.trim());
  assert.equal((two.line?.turn ?? '') > one.updatedAt, true);
  const said = other.events();
  assert.ok(said.includes('In line to merge, behind 1 other change.'), said.join('\n'));
  assert.ok(said.includes('It is the turn of this change to merge.'), said.join('\n'));
});

for (const [name, resume] of [
  ['the first pull request merges first even when the second checks GitHub sooner', false],
  ['a resumed pull request merges before one that opens during its first wait', true],
] as const)
  test(name, { timeout }, async (t) => {
    const w = await landingWorld(t, {
      builder: [writes({ 'src/ship.mjs': SHIP }), writes({ 'src/tax.mjs': TAX })],
      reviewer: [CLEAN, CLEAN],
      files: { 'src/total.mjs': SUM },
    });
    const other = w.beside('Add the tax');
    const parked = w.parkAt('checks');
    w.send('Add shipping.');
    await parked;
    assert.equal(w.landings()[0].pr?.number, 7);
    if (resume) {
      const task = { taskId: w.taskId };
      assert.equal(w.command('StopLanding', task).outcome, 'applied');
      w.release();
      const again = w.parkAt('checks');
      assert.equal(w.command('StartLanding', task).outcome, 'applied');
      await again;
      assert.equal(w.landings()[1]?.pr?.number, 7);
    }
    const reading = w.stopAt('pulls/8/reviews');
    other.send('Add the tax.');
    const go = await reading;
    go();
    w.release();
    await w.until(() => w.landing().records.allRunning().length === 0);
    assert.deepEqual(merges(w), ['7', '8']);
    assert.deepEqual(
      w.landings().map(({ state }) => state),
      resume ? ['stopped', 'landed'] : ['landed'],
    );
    assert.equal(other.landing()?.state, 'landed');
  });

test('a merge that breaks main stops the line', { timeout }, async (t) => {
  const { w, other, first, go } = await twoInLine(t);
  w.hub({
    checks: {
      '*': [{ name: 'verify' }],
      main: [{ name: 'verify', conclusion: 'failure' }],
    },
  });
  go();
  const one = await first;
  const two = await other.ended();
  assert.ok(one.mergeCommit);
  const broke = `verify failed on main after the merge at ${one.mergeCommit.slice(0, 7)}.`;
  assert.equal(one.state, 'held');
  assert.equal(
    one.reason,
    `${broke} Landing is paused in this project. Undo opens a pull request that takes the change back.`,
  );
  assert.equal(two.state, 'held');
  assert.equal(two.reason, `Landing is paused after a problem. ${broke}`);
  assert.deepEqual(merges(w), ['7']);
  assert.equal(w.main(), one.mergeCommit);
});

test('time the computer sleeps does not count against a change', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })] });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  w.sleep(8 * 60);
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
});

test('time in line does not count against a change', { timeout }, async (t) => {
  const { w, other, first, go } = await twoInLine(t);
  const since = other.landing()?.startedAt ?? '';
  w.pass(90);
  go();
  assert.match((await first).reason ?? '', /took longer than 60 minutes/);
  const two = await other.ended();
  assert.equal(two.state, 'landed', two.reason ?? '');
  assert.equal(two.policy.limits.minutes, 60);
  assert.equal(Date.parse(two.updatedAt) - Date.parse(since) > 90 * 60_000, true);
});

test('a change repairs its own red check while it waits, and keeps its place', {
  timeout,
}, async (t) => {
  const { w, other, first, go } = await twoInLine(t, {
    builder: [
      writes({ 'src/ship.mjs': SHIP }),
      writes({ 'src/tax.mjs': TAX }),
      writes({ 'src/tax.mjs': TAX_FIXED }),
    ],
    reviewer: [CLEAN, CLEAN, CLEAN],
  });
  const place = other.landing()?.line;
  const checked = w.main();
  w.hub({ checks: { '*': [{ name: 'verify', conclusion: 'failure' }] } });
  await w.until(() => other.landing()?.repairs === 1);
  w.hub({ checks: { '*': [{ name: 'verify' }] } });
  await w.until(
    () => git(w.bare, 'show', `${other.landing()?.branch}:src/tax.mjs`) === TAX_FIXED.trim(),
  );
  assert.deepEqual(other.landing()?.line, place);
  assert.equal(w.main(), checked);
  go();
  await first;
  const two = await other.ended();
  assert.equal(two.state, 'landed', two.reason ?? '');
  assert.equal(two.line?.since, place?.since);
  assert.deepEqual(merges(w), ['7', '8']);
});

test('the line goes on when the change in front of it is stopped', { timeout }, async (t) => {
  const { w, other, first, go } = await twoInLine(t);
  w.command('StopLanding', { taskId: w.taskId });
  go();
  assert.equal((await first).state, 'stopped');
  const two = await other.ended();
  assert.equal(two.state, 'landed', two.reason ?? '');
  assert.deepEqual(merges(w), ['8']);
});
