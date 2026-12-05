import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCommandKey } from '@crewkite/client/node';
import type { Command, CommandResult } from '@crewkite/contracts';
import { type ChatTransport, chatClient } from './client.ts';
import { terminalActor } from './connect.ts';
import { runProjectRemove } from './project.ts';

const projectId = 'prj_01KA0000000000000000000001';

// Claim: removing a project is never one keystroke away. Without --confirm the command only reads
// and says what would go and what stays, and with it the removal names the project once.
test('project remove says what goes and removes only with --confirm', async () => {
  const sent: Command[] = [];
  const answer = (command: Command): CommandResult =>
    command.command === 'ReadProjectRemoval'
      ? {
          outcome: 'applied',
          data: {
            kind: 'project-removal',
            projectId,
            path: '/work/shop',
            threads: 2,
            runTasks: 0,
            recipes: 1,
            results: 3,
            notes: 0,
            holding: [],
          },
        }
      : {
          outcome: 'applied',
          data: { kind: 'project-removed', projectId, taskIds: [] },
        };
  const transport = {
    command: async (command: Command) => {
      sent.push(command);
      return answer(command);
    },
    close: () => {},
  } as unknown as ChatTransport;
  const connect = async () =>
    chatClient(transport, { key: createCommandKey, actor: terminalActor });
  const io = { out: '', err: '' };
  const output = {
    out: (text: string) => {
      io.out += text;
    },
    err: (text: string) => {
      io.err += text;
    },
  };

  assert.equal(await runProjectRemove([projectId], output, connect), 2);
  assert.equal(
    io.err,
    'This deletes 2 threads and their scratch copies, 1 recipe, 3 results and 0 notes. The folder /work/shop stays on disk, untouched. Run it again with --confirm to remove the project.\n',
  );
  assert.deepEqual(
    sent.map(({ command }) => command),
    ['ReadProjectRemoval'],
  );

  sent.length = 0;
  io.err = '';
  assert.equal(await runProjectRemove([projectId, '--confirm'], output, connect), 0);
  assert.equal(io.out, `Removed ${projectId}. Its folder stays on disk.\n`);
  assert.deepEqual(
    sent.map(({ command, payload }) => [command, payload]),
    [['RemoveProject', { projectId, confirm: 'explicit' }]],
  );
});
