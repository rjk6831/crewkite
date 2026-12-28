import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AwayRead, NO_AWAY_CHANGES } from '@crewkite/contracts';
import { NightWatch, Revivals } from './night.ts';

const START = Date.parse('2026-12-25T22:00:00.000Z');
const at = (hours: number) => new Date(START + hours * 3_600_000).toISOString();

const read = (row: {
  active?: boolean;
  until?: number;
  running?: number;
  next?: number | null;
}): AwayRead => ({
  active: row.active ?? true,
  record: {
    since: at(0),
    until: at(row.until ?? 8),
    ended: null,
    refused: [],
    moreRefused: 0,
    events: [],
    moreEvents: 0,
    restarts: 0,
    carried: [],
    nightPass: [],
    sandbox: { sites: [] },
  },
  work: { running: row.running ?? 0, asking: 0, next: row.next == null ? null : at(row.next) },
  ...NO_AWAY_CHANGES,
});

function watch(first: AwayRead | null) {
  let says: AwayRead | null | Error = first;
  let now = START;
  const holds: boolean[] = [];
  const timers = new Set<() => void>();
  const night = new NightWatch({
    read: async () => {
      if (says instanceof Error) throw says;
      return says;
    },
    hold: (on) => holds.push(on),
    now: () => now,
    schedule: (work) => {
      timers.add(work);
      return () => timers.delete(work);
    },
  });
  return {
    night,
    holds,
    timers,
    says: (value: typeof says) => {
      says = value;
    },
    clock: (hours: number) => {
      now = START + hours * 3_600_000;
    },
  };
}

test('the computer stays awake for work that runs or starts before the person is back', async () => {
  const rows: [string, AwayRead | null, boolean][] = [
    ['a reply runs', read({ running: 1 }), true],
    ['a loop starts at three', read({ next: 5 }), true],
    ['a loop starts after breakfast', read({ next: 10 }), false],
    ['nothing runs', read({}), false],
    ['the person is here', read({ active: false, running: 2 }), false],
    ['the controller does not answer', null, false],
  ];
  for (const [name, says, expected] of rows) {
    const on = watch(says);
    await on.night.refresh();
    assert.deepEqual(on.holds, expected ? [true] : [], name);
    on.night.stop();
    assert.deepEqual(on.holds, expected ? [true, false] : [], `${name}, after the app quits`);
  }
});

test('a controller that is down changes nothing until the time the person named', async () => {
  const on = watch(read({ running: 1 }));
  await on.night.refresh();
  for (const says of [null, Error('offline')]) {
    on.says(says);
    await on.night.refresh();
    assert.equal(on.night.away(), true);
    assert.deepEqual(on.holds, [true]);
  }
  on.clock(8);
  assert.equal(on.night.away(), false);
  await on.night.refresh();
  assert.deepEqual(on.holds, [true, false], 'the computer may sleep again');
});

test('the work ends, the computer sleeps, and one read is due at a time', async () => {
  const on = watch(read({ running: 1 }));
  await Promise.all([on.night.refresh(), on.night.refresh()]);
  assert.equal(on.timers.size, 1);
  on.says(read({}));
  await on.night.refresh();
  assert.deepEqual(on.holds, [true, false]);
  assert.equal(on.night.away(), true);
  on.night.stop();
  assert.equal(on.timers.size, 0);
});

test('Quit asks the controller again, and an older reply never undoes a newer one', async () => {
  const on = watch(read({}));
  await on.night.refresh();
  assert.equal(on.night.running(), 0);
  on.says(read({ running: 1 }));
  assert.equal(await on.night.runningNow(), 1, 'work that started since the last read counts');
  on.says(null);
  assert.equal(await on.night.runningNow(), null);

  const replies: ((value: AwayRead) => void)[] = [];
  const timers: (() => void)[] = [];
  const holds: boolean[] = [];
  const night = new NightWatch({
    read: () => new Promise((resolve) => replies.push(resolve)),
    hold: (value) => holds.push(value),
    now: () => START,
    schedule: (work) => {
      timers.push(work);
      return () => {};
    },
  });
  const reads = [night.refresh(), night.refresh()];
  replies[1]?.(read({ running: 1 }));
  await reads[1];
  replies[0]?.(read({ active: false }));
  await reads[0];
  assert.deepEqual([night.away(), night.running(), holds], [true, 1, [true]]);
  const quit = night.runningNow();
  timers.at(-1)?.();
  assert.equal(await quit, null, 'a controller that hangs does not hold Quit');
});

test('a controller that keeps dying is started three times in ten minutes', () => {
  let now = 0;
  const revivals = new Revivals(() => now);
  assert.deepEqual([revivals.next(), revivals.next(), revivals.next()], [1000, 5000, 30_000]);
  assert.equal(revivals.next(), null);
  now = 10 * 60_000;
  assert.equal(revivals.next(), 1000);
});
