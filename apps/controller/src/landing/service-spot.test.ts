import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { AssemblyLineReadSchema, DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import { CLEAN, landingWorld, SUM, writes } from './landing-test-support.ts';

// A share of the changes waits for the person although every gate let them through.

const timeout = 60_000;
const CHANGE = writes({ 'src/total.mjs': SUM });
const PICKED =
  /^Every gate let it through, and it was picked for a spot check\. Read pull request #7, then press Try again to merge it\.$/;
type Options = Parameters<typeof landingWorld>[1];
type World = Awaited<ReturnType<typeof landingWorld>>;

const spotWorld = (t: TestContext, spotCheck: number, options: Partial<Options> = {}) =>
  landingWorld(t, {
    builder: [CHANGE],
    policy: { limits: { ...DEFAULT_LANDING_POLICY.limits, spotCheck } },
    ...options,
  });
const merges = (w: World) => w.writes().filter(({ method }) => method === 'PUT').length;
const line = (w: World) => {
  const { data } = w.command('ReadAssemblyLine', { days: 7 });
  assert(data?.kind === 'assembly-line');
  const { kind: _kind, ...rest } = data;
  const [first] = AssemblyLineReadSchema.parse(rest).lines;
  assert(first);
  const { landed, firstTime, repaired, held, picked, unread } = first.numbers;
  return {
    waits: first.changes.map(({ station, state }) => `${station} ${state}`),
    numbers: { landed, firstTime, repaired, held, picked, unread },
  };
};
const again = async (w: World) => {
  const end = w.ended();
  const start = w.command('StartLanding', { taskId: w.taskId });
  assert.equal(start.outcome, 'applied', start.next);
  return end;
};

test('a picked change waits with its pull request open, and merges as it is once I start it', {
  timeout,
}, async (t) => {
  const w = await spotWorld(t, 10, { draws: [true] });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  assert.deepEqual(w.drawn, [], 'nothing is drawn while a gate is still open');
  w.release();
  const first = await end;
  assert.deepEqual([first.state, first.picked, first.streak], ['held', true, null]);
  assert.match(first.reason ?? '', PICKED);
  assert.deepEqual([w.drawn, merges(w), w.hub().pulls[0]?.state], [[10], 0, 'open']);
  assert.deepEqual(line(w), {
    waits: ['merge waiting'],
    numbers: { landed: 0, firstTime: 0, repaired: 0, held: 0, picked: 1, unread: 1 },
  });

  const second = await again(w);
  assert.equal(second.state, 'landed', second.reason ?? '');
  assert.deepEqual([second.startedBy, second.commit], ['person', first.commit]);
  assert.deepEqual([w.drawn, merges(w)], [[10], 1]);
  assert.match(w.events(second.id).at(-1) ?? '', /\. You let it merge after a spot check\.$/);
  assert.deepEqual(line(w), {
    waits: [],
    numbers: { landed: 1, firstTime: 1, repaired: 0, held: 0, picked: 1, unread: 0 },
  });
});

test('more work in the thread does not free a picked change', { timeout }, async (t) => {
  const w = await spotWorld(t, 10, {
    builder: [CHANGE, writes({ 'src/note.mjs': 'export const note = 1;\n' })],
    reviewer: [CLEAN, CLEAN],
    draws: [true],
  });
  await w.work();
  const second = await w.work('Add a note.');
  assert.deepEqual([second.startedBy, second.state, second.picked], ['thread', 'held', true]);
  assert.deepEqual([w.drawn, merges(w)], [[10], 0]);
  assert.equal((await again(w)).state, 'landed');
  // The person had it changed, so it was not right the first time.
  assert.deepEqual(line(w).numbers, {
    landed: 1,
    firstTime: 0,
    repaired: 1,
    held: 0,
    picked: 1,
    unread: 0,
  });
});

test('a change that is not picked merges, and a base that moved draws again', {
  timeout,
}, async (t) => {
  const w = await spotWorld(t, 4, { draws: [false, true] });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  // The third read of the pull request is the first of the last look, after the draw.
  const stopped = w.stopAt('/pulls/7', 3);
  w.release();
  const goOn = await stopped;
  assert.deepEqual(w.drawn, [4]);
  w.pushToMain({ 'src/other.mjs': 'export const OTHER = 1;\n' });
  goOn();
  const landing = await end;
  assert.deepEqual([landing.state, landing.picked], ['held', true], landing.reason ?? '');
  assert.deepEqual([w.drawn, merges(w)], [[4, 4], 0]);
});

test('what a repair wrote after I started it can be picked too', { timeout }, async (t) => {
  const w = await spotWorld(t, 10, {
    builder: [
      CHANGE,
      writes({ 'src/total.mjs': `${SUM}// An empty order costs nothing.\n` }),
      writes({ 'src/total.mjs': `${SUM}// No order costs nothing.\n` }),
    ],
    reviewer: [CLEAN, CLEAN, CLEAN],
    draws: [true, false],
  });
  const first = await w.work();
  assert.equal(first.picked, true);
  w.hub({
    checks: {
      ...w.hub().checks,
      [first.commit as string]: [{ name: 'verify', conclusion: 'failure' }],
    },
  });
  const second = await again(w);
  assert.equal(second.repairs, 1, second.reason ?? '');
  assert.deepEqual([second.startedBy, second.state, second.picked], ['person', 'held', true]);
  assert.equal(merges(w), 0);
});

test('one in one waits every time, by the real draw', { timeout }, async (t) => {
  const w = await spotWorld(t, 1);
  assert.equal((await w.work()).picked, true);
});

test('with no share set nothing is drawn', { timeout }, async (t) => {
  const w = await spotWorld(t, 0, { draws: [true] });
  assert.equal((await w.work()).state, 'landed');
  assert.deepEqual(w.drawn, []);
  assert.equal(line(w).numbers.picked, 0);
});
