import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AwayRecord, NO_AWAY_CHANGES } from '@crewkite/contracts';
import { askLine, nextAt, sandboxLine, some, summary, typedSites, unread, until } from './model.ts';

const record = (over: Partial<AwayRecord> = {}): AwayRecord => ({
  since: '2026-12-25T22:00:00.000Z',
  until: '2026-12-26T06:00:00.000Z',
  ended: null,
  refused: [],
  moreRefused: 0,
  events: [],
  moreEvents: 0,
  restarts: 0,
  carried: [],
  nightPass: [],
  sandbox: { sites: [] },
  ...over,
});
const event = (name: AwayRecord['events'][number]['event'], taskId: string) => ({
  taskId,
  title: 'A thread',
  at: '2026-12-26T01:00:00.000Z',
  event: name,
  line: 'A line.',
});

test('a time to be back is the next one on the clock, today or tomorrow', () => {
  const evening = new Date(2026, 11, 25, 22, 30);
  assert.equal(nextAt('08:00', evening), new Date(2026, 11, 26, 8, 0).toISOString());
  assert.equal(nextAt('23:15', evening), new Date(2026, 11, 25, 23, 15).toISOString());
  // The same minute is a whole day off, never now.
  assert.equal(nextAt('22:30', evening), new Date(2026, 11, 26, 22, 30).toISOString());
  assert.equal(nextAt('', evening), null);
  assert.equal(nextAt('8', evening), null);
});

test('how far off a time is reads in hours and minutes', () => {
  const now = new Date('2026-12-25T22:00:00.000Z');
  assert.equal(until('2026-12-26T07:35:00.000Z', now), '9 hours 35 minutes');
  assert.equal(until('2026-12-25T23:01:00.000Z', now), '1 hour 1 minute');
  assert.equal(until('2026-12-26T00:00:00.000Z', now), '2 hours');
  assert.equal(until('2026-12-25T21:00:00.000Z', now), '1 minute');
  assert.equal(some(1, 'thread'), '1 thread');
});

test('the summary counts every refusal and never hides what needs a look', () => {
  const refused = (count: number) => ({
    taskId: 'a',
    title: 'A thread',
    at: '2026-12-26T01:00:00.000Z',
    kind: 'command' as const,
    question: 'Run a command?',
    count,
  });
  assert.deepEqual(summary(record()), ['nothing ended']);
  assert.deepEqual(
    summary(
      record({
        events: [
          event('finished', 'a'),
          event('failed', 'b'),
          event('limit', 'c'),
          event('landed', 'd'),
          event('held', 'e'),
        ],
        refused: [refused(3), refused(1)],
        moreRefused: 2,
        restarts: 2,
      }),
    ),
    [
      '1 landed',
      '1 finished',
      '3 need a look',
      '6 questions refused',
      'CrewKite started again 2 times',
    ],
  );
});

test('a summary shows once the time away is over, until it is closed', () => {
  const work = { running: 0, asking: 0, next: null };
  const read = (active: boolean, last: AwayRecord | null) => ({
    active,
    record: last,
    work,
    ...NO_AWAY_CHANGES,
  });
  const over = record({ ended: '2026-12-26T05:00:00.000Z' });
  assert.equal(unread(read(true, record()), null), null);
  assert.equal(unread(read(false, over), null), over);
  assert.equal(unread(read(false, over), '2026-12-20T22:00:00.000Z'), over);
  assert.equal(unread(read(false, over), over.since), null);
  assert.equal(unread(read(false, null), null), null);
});

test('leaving says how many running threads ask about steps nobody can answer', () => {
  const line = (running: number, asking: number) =>
    askLine({
      active: false,
      record: null,
      work: { running, asking, next: null },
      ...NO_AWAY_CHANGES,
    });
  assert.equal(line(3, 0), null);
  assert.match(line(1, 1) ?? '', /^The running thread asks about some steps\. /);
  assert.match(line(2, 1) ?? '', /^1 of 2 running threads asks /);
  assert.match(line(5, 3) ?? '', /^3 of 5 running threads ask /);
  assert.match(line(2, 2) ?? '', /^All 2 running threads ask /);
});

test('typed sites are names, once each, and a wrong one is named', () => {
  assert.deepEqual(typedSites(''), { sites: [] });
  assert.deepEqual(typedSites(' Registry.npmjs.org, *.pypi.org  registry.npmjs.org '), {
    sites: ['registry.npmjs.org', '*.pypi.org'],
  });
  for (const wrong of ['https://registry.npmjs.org', '10.0.0.1', 'localhost', '*', 'a.org:443']) {
    const typed = typedSites(`pypi.org ${wrong}`);
    assert.ok('problem' in typed && typed.problem.startsWith(`${wrong} is not a site name.`));
  }
  const many = Array.from({ length: 21 }, (_, index) => `s${index}.org`).join(',');
  assert.deepEqual(typedSites(many), { problem: 'The sandbox takes 20 sites at most.' });
});

test('the page says where checks and commands run', () => {
  assert.match(sandboxLine(record()), /Landing.*sites.*checks/);
  assert.match(sandboxLine(record()), /macOS.*local services/);
  assert.match(sandboxLine(record({ sandbox: null })), /Landing.*checks stay in the sandbox/);
  assert.match(sandboxLine(record()), /in the sandbox and reach no site\.$/);
  assert.match(sandboxLine(record({ sandbox: { sites: ['pypi.org'] } })), /reach pypi\.org\.$/);
  assert.match(
    sandboxLine(record({ sandbox: null })),
    /outside the sandbox\. Anthropic, Google and Local run no commands\.$/,
  );
});
