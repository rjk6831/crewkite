import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCommandKey } from '@crewkite/client/node';
import {
  ChatThreadSchema,
  type Command,
  type CommandResult,
  type Connection,
} from '@crewkite/contracts';
import { createDemoFixtures } from '../../../../packages/testkit/src/index.ts';
import { type ChatTransport, chatClient } from './client.ts';
import { terminalActor } from './connect.ts';
import { connectionsText, runConnectionsCommand } from './connections.ts';
import { runThreadCommand } from './scripting.ts';

const taskId = 'tsk_01KA0000000000000000000001';
const connectionId = 'con_01KA0000000000000000000002';
const connection: Connection = {
  connectionId,
  family: 'anthropic',
  backend: 'native-client',
  billingMode: 'api',
  profileId: 'api-01ka0000000000000000000002',
  label: 'Client work',
  keepConnected: false,
  readiness: 'ready',
  proofGeneration: 1,
  observedMode: 'api',
  observedAt: '2026-11-18T08:00:00.000Z',
};

// A controller that answers the two reads use-api makes and records every command it receives.
function controller(listed: Connection[] = [connection], assigned = false) {
  const sent: Command[] = [];
  const answer = (command: Command): CommandResult => {
    if (command.command === 'ReadConnections')
      return {
        outcome: 'applied',
        data: {
          kind: 'connections',
          connections: listed,
          assignments: assigned ? [{ taskId, role: 'thread', family: 'google', connectionId }] : [],
          spend: [],
          loginLines: [],
        },
      };
    if (command.command === 'ReadChatCatalog') {
      const model =
        command.payload.taskId === taskId && command.payload.role === 'builder'
          ? 'assigned'
          : 'primary';
      return {
        outcome: 'applied',
        data: {
          kind: 'chat-catalog',
          families: [
            {
              family: 'openai',
              connected: true,
              reason: null,
              defaultModel: model,
              models: [{ model, label: model, efforts: ['low'], defaultEffort: 'low' }],
              remaining: [],
              accepts: null,
            },
          ],
        },
      };
    }
    if (command.command === 'ReadChatThread')
      return {
        outcome: 'applied',
        data: {
          kind: 'chat-thread',
          thread: ChatThreadSchema.parse({
            taskId,
            scratchReady: true,
            base: null,
            selection: { family: 'anthropic', model: 'large-2', effort: 'default' },
            crew: {
              name: 'Tandem',
              members: [
                {
                  role: 'builder',
                  selection: { family: 'anthropic', model: 'large-2', effort: 'default' },
                },
                {
                  role: 'reviewer',
                  selection: { family: 'openai', model: 'large-1', effort: 'default' },
                },
              ],
            },
          }),
          turns: [],
          messages: [],
          liveEvents: [],
          cursor: '0',
        },
      };
    if (command.command === 'CreateTask') {
      const { task } = createDemoFixtures(connection.observedAt as string);
      return { outcome: 'applied', entity: { ...task, id: taskId } };
    }
    if (command.command === 'AddConnection')
      return {
        outcome: 'applied',
        data: { kind: 'connection-added', connection: listed[0], loginLine: 'codex login' },
      };
    return { outcome: 'applied' };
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
  return { sent, connect };
}

function capture() {
  const io = { out: '', err: '' };
  return {
    io,
    output: {
      out: (text: string) => {
        io.out += text;
      },
      err: (text: string) => {
        io.err += text;
      },
    },
  };
}

test('use-api names the connection and the charge, and assigns it only with --confirm', async () => {
  const { sent, connect } = controller();
  const args = ['use-api', taskId, connectionId, '--role', 'builder'];

  const dry = capture();
  assert.equal(await runThreadCommand(args, dry.output, connect), 2);
  assert.equal(dry.io.out, '');
  assert.equal(
    dry.io.err,
    "This runs the builder's turns on Client work (Anthropic). Provider charges may apply. Run it again with --confirm to use it.\n",
  );
  assert.deepEqual(
    sent.map(({ command }) => command).sort(),
    ['ReadChatThread', 'ReadConnections'],
    'the dry run only reads',
  );

  sent.length = 0;
  const confirmed = capture();
  assert.equal(await runThreadCommand([...args, '--confirm'], confirmed.output, connect), 0);
  assert.equal(
    confirmed.io.out,
    "Client work (Anthropic) now runs the builder's turns. Provider charges may apply.\n",
  );
  const assigned = sent.filter(({ command }) => command === 'AssignConnection');
  assert.deepEqual(
    assigned.map(({ payload }) => payload),
    [{ taskId, role: 'builder', connectionId, consent: 'explicit' }],
  );
});

test('connections add --subscription sends nothing without --confirm and adds a subscription account with it', async () => {
  const { sent, connect } = controller();
  const args = ['add', '--subscription', 'openai'];

  const dry = capture();
  assert.equal(await runConnectionsCommand(args, dry.output, connect), 2);
  assert.equal(dry.io.out, '');
  assert.match(dry.io.err, /second OpenAI subscription account.*Run it again with --confirm/);
  assert.deepEqual(sent, [], 'a refused add never reaches the controller');

  const confirmed = capture();
  assert.equal(
    await runConnectionsCommand([...args, '--confirm', '--json'], confirmed.output, connect),
    0,
  );
  assert.deepEqual(
    sent.map(({ command, payload }) => ({ command, payload })),
    [{ command: 'AddConnection', payload: { family: 'openai', billingMode: 'subscription' } }],
  );
});

test('use-account names the set and assigns it only with --confirm', async () => {
  const { sent, connect } = controller();
  const args = ['use-account', taskId, '2'];

  const dry = capture();
  assert.equal(await runThreadCommand(args, dry.output, connect), 2);
  assert.equal(dry.io.out, '');
  assert.match(dry.io.err, /accounts of set 2.*Run it again with --confirm/);
  assert.deepEqual(sent, [], 'a refused move never reaches the controller');

  const confirmed = capture();
  assert.equal(await runThreadCommand([...args, '--confirm'], confirmed.output, connect), 0);
  assert.equal(
    confirmed.io.out,
    'This thread is on set 2. A provider it has used keeps its account.\n',
  );
  assert.deepEqual(
    sent.map(({ command, payload }) => ({ command, payload })),
    [{ command: 'AssignAccountSet', payload: { taskId, set: 2, consent: 'explicit' } }],
  );
});

// Claim: a new thread can start on set 2. The set is chosen before the first message, and the model
// comes from that set's catalog.
test('thread new --account 2 puts the thread on set 2 before its first message', async () => {
  const { sent, connect } = controller();
  const project = 'prj_01KA0000000000000000000001';
  const run = capture();
  const args = ['new', project, 'Fix the totals', '--account', '2'];
  assert.equal(await runThreadCommand(args, run.output, connect), 0, run.io.err);
  const steps = sent.filter(({ command }) => /Create|Assign|Send|ChatCatalog/.test(command));
  assert.deepEqual(
    steps.map(({ command }) => command),
    ['CreateTask', 'AssignAccountSet', 'ReadChatCatalog', 'SendChatMessage'],
  );
  assert.deepEqual(steps[1]?.payload, { taskId, set: 2, consent: 'explicit' });
  const message = steps[3];
  assert(message?.command === 'SendChatMessage');
  assert.equal(message.payload.selection?.model, 'assigned');

  const late = capture();
  const send = ['send', taskId, 'More', '--account', '2'];
  assert.equal(await runThreadCommand(send, late.output, connect), 2);
  assert.match(late.io.err, /thread use-account/);
});

test('connections lists a second account as the app names it, with Preview, beside API connections', () => {
  const second: Connection = {
    ...connection,
    connectionId: 'con_01KA0000000000000000000003',
    family: 'openai',
    billingMode: 'subscription',
    profileId: 'account-01ka0000000000000000000003',
    label: undefined,
    keepConnected: true,
    observedMode: 'subscription',
  };
  const text = connectionsText({
    connections: [connection, second],
    assignments: [],
    spend: [],
    loginLines: [],
    usage: [],
  });
  assert.match(text, /^con_01KA0000000000000000000002 {2}Client work \(Anthropic\)$/m);
  assert.match(
    text,
    /^con_01KA0000000000000000000003 {2}OpenAI account 2 \(Preview\)\n {2}Ready, Subscription\. Keep connected on\.$/m,
  );
});

test('add and check name a second account as the app does and check says only Ready', async () => {
  const second: Connection = {
    ...connection,
    connectionId: 'con_01KA0000000000000000000003',
    family: 'openai',
    billingMode: 'subscription',
    label: undefined,
    observedMode: 'subscription',
  };
  const { connect } = controller([second]);

  const added = capture();
  assert.equal(
    await runConnectionsCommand(
      ['add', '--subscription', 'openai', '--confirm'],
      added.output,
      connect,
    ),
    0,
  );
  assert.match(
    added.io.err,
    /^Added con_01KA0000000000000000000003, OpenAI account 2 \(Preview\)\./,
  );

  const checked = capture();
  assert.equal(
    await runConnectionsCommand(['check', second.connectionId], checked.output, connect),
    0,
  );
  assert.equal(checked.io.out, 'Ready.\n');
});

// Claim: a budget typed in dollars reaches the controller as millionths of a dollar, off clears
// it, and an amount the controller would refuse is refused before anything is sent.
test('connections budget and cap send dollars as millionths, and off clears them', async () => {
  const { sent, connect } = controller();
  const run = async (args: string[]) => {
    const { output } = capture();
    return runConnectionsCommand(args, output, connect);
  };
  assert.equal(await run(['budget', connectionId, '$1,250.50']), 0);
  assert.equal(await run(['budget', connectionId, 'off']), 0);
  assert.equal(await run(['cap', '100']), 0);
  assert.equal(await run(['cap', 'off']), 0);
  assert.equal(await run(['budget', connectionId, '0']), 2);
  assert.equal(await run(['cap', 'ten']), 2);
  assert.deepEqual(
    sent
      .filter(({ command }) => command !== 'ReadConnections')
      .map(({ command, payload }) => ({ command, payload })),
    [
      { command: 'SetApiBudget', payload: { connectionId, usdMicros: 1_250_500_000 } },
      { command: 'SetApiBudget', payload: { connectionId, usdMicros: null } },
      { command: 'SetApiBudgetCap', payload: { usdMicros: 100_000_000 } },
      { command: 'SetApiBudgetCap', payload: { usdMicros: null } },
    ],
  );
});

test('Google authorization needs explicit consent before reading any input', async () => {
  const { sent, connect } = controller();
  const { output, io } = capture();
  assert.equal(await runConnectionsCommand(['authorize', connectionId], output, connect), 2);
  assert.match(io.err, /Google API terms/);
  assert.deepEqual(sent, []);
});

test('Google shows the data and billing terms before hidden key entry on add and resume', async () => {
  const { connect } = controller([
    {
      ...connection,
      family: 'google',
      backend: 'google-api',
      proofGeneration: 0,
      observedMode: null,
      observedAt: null,
      readiness: 'needs-attention',
    },
  ]);
  for (const args of [['add', 'google'], ['list']]) {
    const { output, io } = capture();
    assert.equal(await runConnectionsCommand(args, output, connect), 0);
    const [notice, send] = io.out.split('read -rs crewkite_key');
    assert.match(notice ?? '', /Free or paid.*EEA, Switzerland and UK/);
    assert.match(
      notice ?? '',
      /thread context[\s\S]*unpaid requests[\s\S]*estimates at paid rates/,
    );
    assert.match(send ?? '', /connections authorize .* --confirm/);
  }
});

test('checking a Google key establishes model access only', async () => {
  const { connect } = controller([{ ...connection, family: 'google', backend: 'google-api' }]);
  for (const args of [['check', connectionId], ['list']]) {
    const { output, io } = capture();
    assert.equal(await runConnectionsCommand(args, output, connect), 0);
    assert.match(io.out, /billing tier unknown/i);
    assert.doesNotMatch(io.out + io.err, /client reports|API billing|signed in/i);
  }
});

test('thread send takes the model default from the account assigned to the thread', async () => {
  const { sent, connect } = controller([]);
  const { output, io } = capture();
  assert.equal(
    await runThreadCommand(
      ['send', taskId, 'Explain the total', '--model', 'openai'],
      output,
      connect,
    ),
    0,
    io.err,
  );
  const send = sent.find((c) => c.command === 'SendChatMessage');
  assert.deepEqual(send?.payload.selection, { family: 'openai', model: 'assigned', effort: 'low' });
});

test('a named Google model on an assigned thread needs no subscription sign-in', async () => {
  const { sent, connect } = controller(
    [{ ...connection, family: 'google', backend: 'google-api' }],
    true,
  );
  const { output, io } = capture();
  assert.equal(
    await runThreadCommand(
      ['send', taskId, 'Explain the total', '--model', 'google/fixture-model'],
      output,
      connect,
    ),
    0,
    io.err,
  );
  assert.equal(
    sent.some((c) => c.command === 'ReadChatCatalog'),
    false,
  );
  const send = sent.find((c) => c.command === 'SendChatMessage');
  assert.deepEqual(send?.payload.selection, {
    family: 'google',
    model: 'fixture-model',
    effort: 'default',
  });
});
