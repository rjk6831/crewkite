import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Command, CommandSchema, DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import { CommandReceipts, discardHeld, dropRemoved, removedBy, sendRetained } from './receipts.ts';

// A change that keeps its receipt for exact retry.
const command: Command = CommandSchema.parse({
  protocol: 1,
  key: `cmd_${'0'.repeat(25)}1`,
  actor: { id: 'desktop', kind: 'desktop' },
  expectedRevision: 3,
  command: 'RegisterProject',
  payload: { path: '/synthetic/project' },
});

// The receipt list without the disk, so a test sees what is held at each step.
function memoryReceipts() {
  const receipts = {
    commands: [] as Command[],
    retain(value: Command, pending: boolean) {
      receipts.commands = receipts.commands.filter((item) => item.key !== value.key);
      if (pending) receipts.commands.push(value);
    },
  };
  return receipts;
}

test('a change in flight holds its receipt and announces nothing until it answers', async () => {
  const receipts = memoryReceipts();
  const announced: boolean[] = [];
  let answer: (value: { outcome: string }) => void = () => {};
  const sent = sendRetained(
    receipts,
    command,
    () => new Promise<{ outcome: string }>((done) => (answer = done)),
    (available) => announced.push(available),
  );
  assert.deepEqual(receipts.commands, [command]);
  assert.deepEqual(announced, []);
  answer({ outcome: 'blocked' });
  assert.deepEqual(await sent, { outcome: 'blocked' });
  assert.deepEqual(receipts.commands, []);
  assert.deepEqual(announced, [false]);
});

test('an unknown outcome or a lost answer keeps the receipt and announces the retry', async () => {
  const receipts = memoryReceipts();
  const announced: boolean[] = [];
  await sendRetained(
    receipts,
    command,
    async () => ({ outcome: 'outcome-unknown' }),
    (available) => announced.push(available),
  );
  assert.deepEqual(receipts.commands, [command]);
  await assert.rejects(
    sendRetained(
      receipts,
      command,
      async () => {
        throw new Error('The controller closed the connection.');
      },
      (available) => announced.push(available),
    ),
  );
  assert.deepEqual(receipts.commands, [command]);
  assert.deepEqual(announced, [true, true]);
});

// A command that is safe to send again keeps no receipt, so a late answer never holds every other
// change. Stop and a permission answer are refused harmlessly on a repeat, like Local setup.
test('a Local or Grok connect, a Stop or a permission answer with a lost answer leaves no receipt', async () => {
  const turn = { taskId: `tsk_${'0'.repeat(25)}1`, turnId: `trn_${'0'.repeat(25)}1` };
  const rows = [
    { command: 'BeginLocalConnectionInput', payload: { consent: 'explicit' } },
    { command: 'ConnectXai', payload: {} },
    { command: 'StopChatTurn', payload: turn },
    {
      command: 'ResolveChatPermission',
      payload: { ...turn, requestId: 'run-1', choice: 'allow-once' },
    },
  ];
  for (const row of rows) {
    const receipts = memoryReceipts();
    const announced: boolean[] = [];
    const result = await sendRetained(
      receipts,
      CommandSchema.parse({ ...command, ...row }),
      async () => ({ outcome: 'outcome-unknown', reason: 'response-timeout' }),
      (available) => announced.push(available),
    );
    assert.equal(result.outcome, 'outcome-unknown', row.command);
    assert.deepEqual(receipts.commands, [], row.command);
    assert.deepEqual(announced, [], row.command);
  }
});

// Claim: the file of held changes can be written by any program of this person, so a command that
// may let changes merge is never read from it, and none is ever written to it.
test('a command that lets changes merge is neither kept to send again nor taken from the file', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-receipts-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectId = `prj_${'0'.repeat(25)}1`;
  const taskId = `tsk_${'0'.repeat(25)}1`;
  const policy = { ...DEFAULT_LANDING_POLICY, level: 'merge' };
  const landing = [
    { command: 'SetLandingPolicy', payload: { projectId, policy, confirm: 'explicit' } },
    { command: 'StartLanding', payload: { taskId } },
    { command: 'ResumeLanding', payload: { projectId: null } },
  ].map((row, index) =>
    CommandSchema.parse({ ...command, ...row, key: `cmd_${'0'.repeat(25)}${index + 2}` }),
  );
  const receipts = new CommandReceipts(home, 'profile');
  writeFileSync(
    receipts.path,
    [landing[0], command, landing[1], landing[2]].map((row) => JSON.stringify(row)).join('\n'),
    { mode: 0o600 },
  );
  receipts.load();
  assert.deepEqual(receipts.commands, [command]);

  for (const row of landing) {
    const announced: boolean[] = [];
    const lost = sendRetained(
      receipts,
      row,
      async () => {
        const kept = new CommandReceipts(home, 'profile');
        kept.load();
        assert.deepEqual(kept.commands, [command], row.command);
        throw new Error('The controller closed the connection.');
      },
      (available) => announced.push(available),
    );
    await assert.rejects(lost, /closed the connection/);
    assert.deepEqual(receipts.commands, [command], row.command);
    assert.deepEqual(announced, [], row.command);
  }
});

// Claim: Discard drops only the held change the person saw, sends nothing, and refuses when the
// first held change is another one, so a confirm never discards a change it did not name.
test('discard drops the named first held change and sends nothing', () => {
  const receipts = memoryReceipts();
  const rename = CommandSchema.parse({
    ...command,
    key: `cmd_${'0'.repeat(25)}2`,
    command: 'RenameChatThread',
    payload: { taskId: `tsk_${'0'.repeat(25)}1`, title: 'Checkout' },
  });
  receipts.commands = [command, rename];
  assert.throws(() => discardHeld(receipts, 'RenameChatThread'), /moved/);
  assert.deepEqual(receipts.commands, [command, rename]);
  discardHeld(receipts, 'RegisterProject');
  assert.deepEqual(receipts.commands, [rename]);
  discardHeld(receipts, 'RenameChatThread');
  assert.deepEqual(receipts.commands, []);
});

// Claim: a thread delete or a project removal that took something away drops every held change
// naming it, so a change lost on its way to a thread never holds the window after the thread is
// gone. A delete that finds no thread took it earlier. A refusal drops nothing.
test('a delete or a project removal drops the held changes of what it removed', () => {
  const task = (n: number) => `tsk_${'0'.repeat(25)}${n}`;
  const project = `prj_${'0'.repeat(25)}1`;
  const held = (n: number, name: string, payload: object) =>
    CommandSchema.parse({
      ...command,
      key: `cmd_${'0'.repeat(24)}${String(n).padStart(2, '0')}`,
      command: name,
      payload,
    });
  const renameOne = held(10, 'RenameChatThread', { taskId: task(1), title: 'One' });
  const renameTwo = held(11, 'RenameChatThread', { taskId: task(2), title: 'Two' });
  const thread = held(12, 'CreateTask', {
    projectId: project,
    title: 'New',
    outcome: 'It works.',
    criteria: ['It runs.'],
  });
  const remove = held(20, 'RemoveProject', { projectId: project, confirm: 'explicit' });
  const removal: Parameters<typeof removedBy>[1] = {
    outcome: 'applied',
    data: { kind: 'project-removed', projectId: project, taskIds: [task(2)] },
  };
  const rows: [string, Command, Parameters<typeof removedBy>[1], Command[]][] = [
    [
      'applied delete',
      held(21, 'DeleteChatThread', { taskId: task(1) }),
      { outcome: 'applied' },
      [renameTwo, thread],
    ],
    [
      'delete of a thread already gone',
      held(22, 'DeleteChatThread', { taskId: task(1) }),
      { outcome: 'blocked', reason: 'task-not-found' },
      [renameTwo, thread],
    ],
    [
      'refused delete',
      held(23, 'DeleteChatThread', { taskId: task(1) }),
      { outcome: 'blocked', reason: 'turn-running' },
      [renameOne, renameTwo, thread],
    ],
    ['applied project removal', remove, removal, [renameOne]],
  ];
  for (const [name, sent, result, kept] of rows) {
    const receipts = memoryReceipts();
    receipts.commands = [renameOne, renameTwo, thread];
    const removed = removedBy(sent, result);
    if (removed) dropRemoved(receipts, removed);
    assert.deepEqual(receipts.commands, kept, name);
  }
});
