import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type CaptainBoard,
  CaptainBoardSchema,
  type CaptainThread,
  CaptainTurnSchema,
} from '@crewkite/contracts';
import {
  askLine,
  boardGroups,
  keepLabel,
  keepLevels,
  omittedLine,
  planLine,
  sentLine,
} from './model.ts';

const mint = (prefix: string, n: number) => `${prefix}_0${String(n).padStart(25, '0')}`;
const AT = '2026-10-15T17:00:00.000Z';
const thread = (n: number, state: CaptainThread['state'], project = 1): CaptainThread => ({
  taskId: mint('tsk', n),
  projectId: mint('prj', project),
  title: `Thread ${n}`,
  state,
  line: 'A line.',
  plan: null,
  resetsAt: null,
  at: AT,
});
const board = (threads: CaptainThread[], omitted = { threads: 0, projects: 0 }): CaptainBoard =>
  CaptainBoardSchema.parse({
    projects: [
      { projectId: mint('prj', 1), name: 'shop' },
      { projectId: mint('prj', 2), name: 'docs' },
    ],
    threads,
    omitted,
  });
const turn = (family: string, sent: { threads: number; bytes: number } | null) =>
  CaptainTurnSchema.parse({
    id: mint('cpt', 1),
    question: 'Where does everything stand?',
    selection: { family, model: 'model-a', effort: 'default' },
    projects: [],
    state: 'done',
    startedAt: AT,
    endedAt: AT,
    answer: 'Fine.',
    note: null,
    resetsAt: null,
    suggestions: [],
    sent,
  });

// Claim: the board leads with what waits on the person, names every thread's project, and draws no
// empty group.
test('the board groups threads by state, with what needs the person first', () => {
  const groups = boardGroups(
    board([thread(1, 'waiting', 2), thread(2, 'waiting'), thread(3, 'quiet')]),
  );
  assert.deepEqual(
    groups.map(({ label, threads }) => [
      label,
      threads.map(({ title, project }) => [title, project]),
    ]),
    [
      [
        'Needs you',
        [
          ['Thread 1', 'docs'],
          ['Thread 2', 'shop'],
        ],
      ],
      ['Quiet', [['Thread 3', 'shop']]],
    ],
  );
});

// Claim: a board that leaves something out says so, so a short list never reads as the whole.
test('the board says what it leaves out', () => {
  assert.equal(omittedLine(board([])), null);
  assert.equal(omittedLine(board([], { threads: 1, projects: 0 })), '1 older thread not shown.');
  assert.equal(
    omittedLine(board([], { threads: 12, projects: 3 })),
    '12 older threads and 3 projects not shown.',
  );
});

// Claim: the page names the provider a question goes to before it is sent, and what went after.
test('a question says who it goes to, and an answer what was sent', () => {
  const some = board([thread(1, 'quiet')]);
  assert.match(
    askLine(some, 'anthropic'),
    /sends Anthropic .*quotes.*counts toward your Anthropic/,
  );
  assert.doesNotMatch(askLine(board([]), 'anthropic'), /quotes/);
  const local = askLine(some, 'local');
  assert.equal(askLine(null, 'local'), local);
  assert.doesNotMatch(local, /Nothing leaves this computer/);
  assert.match(local, /Local.*another computer on your network/);
  for (const line of [local, askLine(board([]), 'anthropic')]) {
    assert.match(line, /project.*names/);
    assert.match(line, /allowances.*recent questions and answers.*suggestions/);
  }
  assert.equal(
    sentLine(turn('openai', { threads: 1, bytes: 9216 })),
    'Sent 9 KB about 1 thread to OpenAI',
  );
  assert.equal(
    sentLine(turn('local', { threads: 4, bytes: 512 })),
    'Sent 512 B about 4 threads to your Local model',
  );
  // A question that never reached a provider claims nothing.
  assert.equal(sentLine(turn('openai', null)), null);
});

test('a plan shows how far it is, and a thread without one shows nothing', () => {
  assert.equal(
    planLine({ ...thread(1, 'running'), plan: { done: 0, total: 1 } }),
    '0 of 1 slice done',
  );
  assert.equal(
    planLine({ ...thread(1, 'limit'), plan: { done: 2, total: 5 } }),
    '2 of 5 slices done',
  );
  assert.equal(planLine(thread(1, 'quiet')), null);
});

// Claim: a share saved from the command line that Settings does not offer still shows as saved.
test('the share kept for threads lists the saved one', () => {
  assert.deepEqual(keepLevels(10), [0, 5, 10, 20, 30, 50]);
  assert.deepEqual(keepLevels(15), [0, 5, 10, 15, 20, 30, 50]);
  assert.equal(keepLabel(0), 'Use all of it');
  assert.equal(keepLabel(15), 'Keep the last 15%');
});
