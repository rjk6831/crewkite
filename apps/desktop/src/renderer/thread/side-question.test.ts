import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatFailure } from '@crewkite/contracts';
import { type SideLine, sideLine, sideRequest } from './side-question.ts';
import { blankTurn, type TurnView } from './turn-fold.ts';

const failure = (stage: ChatFailure['stage'], kind: ChatFailure['kind'], message: string) =>
  ({
    stage,
    kind,
    message,
    providerMessage: null,
    method: null,
    code: null,
    resetsAt: null,
    nextAction: 'Try again.',
  }) satisfies ChatFailure;

const turn = (patch: Partial<TurnView>): TurnView => ({
  ...blankTurn('trn_01M51M322B2AEBXD9MA74CBCFM'),
  ended: true,
  status: 'done',
  ...patch,
});
const answer = { kind: 'text' as const, id: 'text:reply', text: 'It clamps at zero.', done: true };
const ask = {
  kind: 'permission' as const,
  id: 'permission:p1',
  requestId: 'p1',
  callId: null,
  question: 'Read package.json?',
  detail: null,
  options: [{ id: 'once', label: 'Allow once', kind: 'allow-once' as const }],
  choice: null,
};
const waiting = turn({ ended: false, status: 'waiting-permission', blocks: [ask] });

test('each side question shows one line that names how it ended', () => {
  const counts =
    "This request takes 13,034 tokens of the Local model's 8,192 token context and leaves 0 for the reply, short of the 2,458 it needs.";
  const rows: [string, TurnView, SideLine][] = [
    ['running', turn({ ended: false, status: 'running' }), { status: 'running', reason: null }],
    ['waiting on the person', waiting, { status: 'waiting', reason: null }],
    ['answered', turn({ blocks: [answer] }), { status: 'answered', reason: null }],
    [
      'stopped',
      turn({ status: 'stopped', stopNote: 'Stopped: you pressed Stop.' }),
      { status: 'stopped', reason: 'Stopped: you pressed Stop.' },
    ],
    [
      'refused by the window',
      turn({ status: 'failed', failure: failure('prompt', 'protocol', counts) }),
      { status: 'refused', reason: counts },
    ],
    [
      'refused at a usage limit',
      turn({ status: 'failed', failure: failure('stream', 'usage-limit', 'Usage limit reached.') }),
      { status: 'refused', reason: 'Usage limit reached.' },
    ],
    [
      'failed mid-stream',
      turn({ status: 'failed', failure: failure('stream', 'client-exit', 'The client exited.') }),
      { status: 'failed', reason: 'The client exited.' },
    ],
    [
      'done with nothing written',
      turn({}),
      { status: 'failed', reason: 'It ended without an answer.' },
    ],
  ];
  for (const [name, view, expected] of rows) assert.deepEqual(sideLine(view), expected, name);
  // The block draws the ask it waits on, and only while the attempt runs.
  assert.equal(sideRequest(waiting), ask);
  assert.equal(sideRequest({ ...waiting, ended: true }), null);
});
