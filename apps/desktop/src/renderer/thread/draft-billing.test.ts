import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConnectionRole } from '@crewkite/contracts';
import type { ThreadSource } from './commands.ts';
import { draftSendGate, sendDraftMessage } from './draft-billing.ts';

const id = (prefix: string, n: number) => `${prefix}_0${String(n).padStart(25, '0')}`;
const taskId = id('tsk', 1);
const threadConnection = id('con', 1);
const reviewerConnection = id('con', 2);
const message = { taskId, text: 'Review the patch', files: [] };

test('draft billing reaches the thread before its first message and follows edits on retry', async () => {
  const assignments = new Map<ConnectionRole, string>();
  const submitted: [ConnectionRole, string][][] = [];
  let refuse = true;
  const source = {
    command: async ({ command, payload }) => {
      switch (command) {
        case 'ReadConnections':
          return {
            outcome: 'applied',
            data: {
              kind: 'connections',
              connections: [],
              spend: [],
              loginLines: [],
              assignments: [...assignments].map(([role, connectionId]) => ({
                taskId,
                role,
                family: 'openai' as const,
                connectionId,
              })),
            },
          };
        case 'AssignConnection':
          assert.equal(payload.taskId, taskId);
          assert.equal(payload.consent, 'explicit');
          if (payload.role === 'reviewer' && refuse)
            return { outcome: 'blocked', next: 'Reconnect the account.' };
          assignments.set(payload.role, payload.connectionId);
          break;
        case 'UnassignConnection':
          assert.equal(payload.taskId, taskId);
          assignments.delete(payload.role);
          break;
        case 'SendChatMessage':
          submitted.push([...assignments]);
          break;
        default:
          assert.fail(`Unexpected command ${command}`);
      }
      return { outcome: 'applied' };
    },
    subscribe: () => () => {},
  } satisfies ThreadSource;

  await assert.rejects(
    sendDraftMessage(
      source,
      message,
      new Map([
        ['thread', threadConnection],
        ['reviewer', reviewerConnection],
      ]),
    ),
    /Reconnect the account/,
  );
  assert.deepEqual(submitted, []);
  assert.deepEqual([...assignments], [['thread', threadConnection]]);
  refuse = false;
  const builderConnection = id('con', 3);
  assignments.set('builder', builderConnection);
  await sendDraftMessage(
    source,
    message,
    new Map([
      ['thread', null],
      ['reviewer', reviewerConnection],
    ]),
  );
  assert.deepEqual(submitted, [
    [
      ['builder', builderConnection],
      ['reviewer', reviewerConnection],
    ],
  ]);
});

test('a new thread assigns the set before checking the model and can return to set 1 on retry', async () => {
  const seen: string[] = [];
  const source = {
    command: async ({ command, payload }) => {
      seen.push(command === 'AssignAccountSet' ? `set ${payload.set}` : command);
      return { outcome: 'applied' };
    },
    subscribe: () => () => {},
  } satisfies ThreadSource;
  for (const set of [2, 1] as const)
    await sendDraftMessage(source, message, null, set, [
      {
        selection: { family: 'openai', model: 'shared', effort: set === 2 ? 'persistent' : 'low' },
      },
    ]);
  assert.deepEqual(seen, [
    'set 2',
    'ConfigureChatThread',
    'SendChatMessage',
    'set 1',
    'ConfigureChatThread',
    'SendChatMessage',
  ]);
});

test('a draft can send again only after the first attempt settles', async () => {
  const gate = draftSendGate();
  const attempt = Promise.withResolvers<void>();
  const first = gate.run(() => attempt.promise);
  try {
    await assert.rejects(
      gate.run(async () => assert.fail('The first send is still in progress.')),
      /Sending the first message/,
    );
    assert.equal(gate.pending(), true);
  } finally {
    attempt.reject(new Error('Reconnect the account.'));
    await assert.rejects(first, /Reconnect the account/);
  }
  assert.equal(gate.pending(), false);
  await gate.run(async () => {});
});
