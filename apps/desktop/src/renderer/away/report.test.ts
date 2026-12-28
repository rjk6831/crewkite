import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AwayChange, AwayRecord } from '@crewkite/contracts';
import { shortTime } from '../format-time.ts';
import { summary } from './model.ts';
import { byProject, carriedLine, changeWord, ended, reportText } from './report.ts';

const at = (hour: number) => `2026-12-26T0${hour}:00:00.000Z`;
const change = (last: string, over: Partial<AwayChange> = {}): AwayChange => ({
  landingId: `lnd_01J0000000000000000000000${last}`,
  taskId: `tsk_01J0000000000000000000000${last}`,
  title: `Change ${last}`,
  project: 'shop',
  at: at(1),
  state: 'landed',
  takenBack: false,
  line: 'Merged pull request #7 into main at 1a2b3c4. No person reviewed it.',
  url: 'https://github.com/crew-kite/shop/pull/7',
  ...over,
});
const back = change('B', {
  at: at(3),
  state: 'held',
  takenBack: true,
  line: 'smoke failed on main. Pull request #9 took the change back.',
});
const held = change('C', { project: 'docs', at: at(2), state: 'held', line: 'A key is in it.' });
const changes = [back, held, change('A')];
const stops = [{ project: 'shop', at: at(3), reason: 'smoke failed on main.' }];
const record: AwayRecord = {
  since: '2026-12-25T22:00:00.000Z',
  until: at(6),
  ended: null,
  refused: [
    {
      taskId: change('A').taskId,
      title: 'Change A',
      at: at(1),
      kind: 'command',
      question: 'Reach evil.example.com from a command',
      count: 3,
    },
  ],
  moreRefused: 2,
  events: [
    { taskId: held.taskId, title: 'Change C', at: at(2), event: 'held', line: 'Held.' },
    { taskId: null, title: 'Updates', at: at(1), event: 'finished', line: 'the run finished.' },
    {
      taskId: change('D').taskId,
      title: 'Change D',
      at: at(4),
      event: 'failed',
      line: 'It broke.',
    },
  ],
  moreEvents: 0,
  restarts: 0,
  carried: [],
  nightPass: ['shop'],
  sandbox: { sites: [] },
};

test('a stopped project and a change taken back come first', () => {
  assert.deepEqual(
    byProject({ changes: [change('A', { at: at(5) }), held, back], stops }).map(
      ({ project, stop, changes }) => [project, !!stop, changes.map(changeWord)],
    ),
    [
      ['shop', true, ['Taken back', 'Landed']],
      ['docs', false, ['Held for you']],
    ],
  );
  assert.deepEqual(byProject({ changes: [], stops }), [
    { project: 'shop', stop: stops[0], changes: [] },
  ]);
});

test('a thread whose change is in the report is not named twice', () => {
  assert.deepEqual(
    ended(record, changes).map(({ title }) => title),
    ['Change D', 'Updates'],
  );
  assert.equal(ended(record, []).length, 3);
});

test('the summary counts a change taken back as neither landed nor held', () => {
  assert.deepEqual(summary(record, changes), [
    '1 landed',
    '1 taken back',
    '1 finished',
    '2 need a look',
    '5 questions refused',
  ]);
});

test('the report reads as text, and a part with nothing in it is left out', () => {
  const text = reportText(record, { changes, moreChanges: 0, stops });
  const [head, ...parts] = text.split('\n\n');
  assert.match(
    head ?? '',
    /^CrewKite, .+\n1 landed, .+ refused\. A night pass let changes land in shop\.$/,
  );
  assert.deepEqual(
    parts.map((part) => part.split('\n')[0]),
    [
      'Changes in shop',
      'Changes in docs',
      'Threads and loops',
      'Refused, because nobody was here to answer',
    ],
  );
  assert.equal(
    parts[0],
    `Changes in shop
- Landing stopped (${shortTime(at(3))}). smoke failed on main.
- Taken back: Change B (${shortTime(at(3))}). ${back.line} ${back.url}
- Landed: Change A (${shortTime(at(1))}). ${change('A').line} ${change('A').url}`,
  );
  assert.match(
    parts[3] ?? '',
    /- 3 times: Change A .+ Reach evil\.example\.com from a command\n- And 2 more\.$/,
  );
});

test('work a restart cut off says what went on, or why it is held', () => {
  const row = { taskId: held.taskId, title: '', at: at(1), turnId: null, state: 'going' as const };
  assert.equal(
    carriedLine({ ...row, what: 'plan', step: null, slice: 2, tries: 2, line: '' }),
    'Slice 2 went on from the last finished step, 2 times.',
  );
  assert.equal(
    carriedLine({ ...row, what: 'crew', step: 'fix', slice: null, tries: 1, line: 'No sign-in.' }),
    'No sign-in.',
  );
});
