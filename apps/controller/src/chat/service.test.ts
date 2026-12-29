import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { assertMode } from '@crewkite/client/path-mode';
import type {
  AcceptanceAttempt,
  AgentEvent,
  ChatAttachment,
  ChatCheckRun,
  ChatCrew,
  ChatFamily,
  ChatModelSelection,
  ChatThread,
  ChatThreadRead,
  ChatToolKind,
  ChatTurn,
  ChatTurnEventsRead,
  CommandResult,
  Connection,
  DependencyPreparation,
  DesignSystem,
  Event,
  RemoteEffect,
  Task,
} from '@crewkite/contracts';
import { createTestClock } from '@crewkite/testkit';
import {
  type ChatScriptStep,
  createScriptedChatAdapter,
  type ScriptedChatRequest,
} from '@crewkite/testkit/chat-adapter';
import { ArtifactFiles } from '../artifacts/index.ts';
import { Controller } from '../commands/controller.ts';
import { liveOperations } from '../commands/live-operations.ts';
import { OperationStore } from '../commands/operation-store.ts';
import { createOwnedProjectCommandRunner } from '../commands/owned-runner.ts';
import type {
  OwnedProjectCommandRunner,
  OwnedProjectCommandTerminal,
} from '../commands/project-command.ts';
import { designBrief } from '../design/brief.ts';
import { DesignSystems } from '../design/service.ts';
import { DependencyPreparer, detectDependencies } from '../host/dependencies.ts';
import { git } from '../host/source.ts';
import { unavailableNativeProfile } from '../providers/openai/profile.ts';
import type { PlanEvent } from '../recipes/events.ts';
import { installedTools, setup } from '../store/controller-fixture.ts';
import { type LaunchIdentity, Store } from '../store/index.ts';
import { type ChatAdapter, type ChatTurnRequest, chatFailure } from './adapter.ts';
import { deleteThreadRefs, listChanges, threadBaseRef } from './changes.ts';
import { detectType } from './files.ts';
import { McpRegistry } from './mcp-servers.ts';
import { parsePlan } from './plan.ts';
import { treeDigest } from './plan-lanes.ts';
import { stripTurnNotes } from './prompt.ts';
import { SavedCrews } from './saved-crews.ts';
import { chatScratchDirectory } from './scratch-folder.ts';
import type { ChatService, ChatServiceDeps } from './service.ts';
import {
  act,
  agentEvents,
  apiConnection,
  assignConnection,
  awayFor,
  chat,
  checkCopy,
  editingAdapter,
  familyEntry,
  gated,
  grantThread,
  installTiny,
  journaledCheck,
  lanePlan,
  launched,
  limitThread,
  lockPath,
  next,
  open,
  ownershipPlan,
  pick,
  RELEASED_LINE,
  recipeRun,
  selection,
  settledCheck,
  settles,
  standalone,
  textReply,
  turnReaches,
  turnState,
  writes,
} from './service-test-support.ts';
import { redact } from './thread-reader.ts';
import { AskingTurnError, answer } from './thread-tools/broker.ts';

test('a sent message streams agent events and saves the reply when the turn finishes', {
  timeout: 30000,
}, async (t) => {
  const { controller, adapter, task, run, read, source } = await chat(t, [
    [{ kind: 'text', itemId: 'reply', chunks: ['It sells ', 'things.'] }],
  ]);
  const states: string[] = [];
  controller.store.subscribe((event) => {
    if (event.type === 'chat.turn') states.push(event.payload.state);
  });
  const done = turnReaches(controller, 'done');
  const message = {
    text: 'What does this project do?',
    selection,
    attachments: ['net.mjs', join(source.directory, 'package.json'), '../outside.txt'],
  };
  assert.equal((await run('SendChatMessage', message, task.revision)).outcome, 'applied');
  const turn = await done;

  assert.deepEqual(states, ['running', 'done']);
  assert.deepEqual(
    agentEvents(controller).map((event) => event.type),
    ['turn.started', 'text.delta', 'text.delta', 'text.completed', 'turn.completed'],
  );
  const thread = await read();
  assert.deepEqual(
    thread.messages.map((message) => [message.author.kind, message.text]),
    [
      ['user', 'What does this project do?'],
      ['assistant', 'It sells things.'],
    ],
  );
  assert.equal(turn.assistantMessageId, thread.messages[1].id);
  assert.equal(thread.thread.activeTurnId, null);
  assert.equal(thread.thread.sessions[0]?.sessionId, `session-${turn.id}`);
  const [request] = adapter.requests;
  assert.equal(
    request.prompt,
    'What does this project do?\n\nAttached paths:\nnet.mjs\npackage.json\n\nAttachment outside the scratch copy was not included: ../outside.txt',
  );
  assert.deepEqual(request.history, []);
  assert.match(request.systemContext, /demo-shop/);
  assert.match(request.systemContext, /no `\.git` folder and no installed dependencies/);
  assert.ok(existsSync(join(request.scratch.directory, 'net.mjs')));
  // A new thread's copy is named after the project, so a client that lists saved sessions by
  // folder shows the project name.
  assert.equal(basename(request.scratch.directory), 'demo-shop');
});

test('the saved reply preserves a paragraph break across a tool in an open text item', async (t) => {
  const first = 'I see changes worth making.';
  const answer = 'demo-shop handles orders.';
  const earlier = 'I checked the repository.';
  const prelude = (itemId: string): ChatScriptStep => ({ kind: 'text', itemId, chunks: [earlier] });
  const split = (id: string, complete: string | false, end = id): ChatScriptStep[] => [
    { kind: 'text', itemId: id, chunks: [first], complete: false },
    { kind: 'tool', callId: id, toolKind: 'other', title: 'List folder' },
    { kind: 'text', itemId: end, chunks: [answer], complete },
  ];
  const paragraphs = [first, answer, 'I would test discounts.'];
  const cases: [string, ChatScriptStep[], string[]][] = [
    ['Whole item', [prelude('a'), ...split('m', first + answer)], [earlier, first, answer]],
    ['Last paragraph', [prelude('a'), ...split('m', answer)], [earlier, first, answer]],
    ['Reused id', [prelude('m'), ...split('m', first + answer)], [earlier, first, answer]],
    ['New id after the tool', split('m', answer, 'n'), [first, answer]],
    [
      'A whole item with paragraph breaks across two tool groups',
      [
        ...split('m', false),
        { kind: 'tool', callId: 'c', toolKind: 'command', title: 'Check tests' },
        { kind: 'text', itemId: 'm', chunks: ['I would test.'], complete: paragraphs.join('\n\n') },
      ],
      paragraphs,
    ],
    [
      'Breaks in the middle delta',
      [
        { kind: 'text', itemId: 'm', chunks: [first], complete: false },
        { kind: 'tool', callId: 'r', toolKind: 'read', title: 'Read' },
        { kind: 'text', itemId: 'm', chunks: [`\n\n${answer}`], complete: false },
        { kind: 'tool', callId: 's', toolKind: 'search', title: 'Search' },
        {
          kind: 'text',
          itemId: 'm',
          chunks: [paragraphs[2]],
          complete: `${first}\n\n${answer}${paragraphs[2]}`,
        },
      ],
      paragraphs,
    ],
    [
      'A trailing call before a correction to the answer',
      [
        ...split('m', false),
        { kind: 'tool', callId: 's', toolKind: 'search', title: 'Search' },
        { kind: 'text', itemId: 'm', chunks: [], complete: `${first}demo-shop handles payments.` },
      ],
      [first, 'demo-shop handles payments.'],
    ],
    ...['', ' '].map((gap): [string, ChatScriptStep[], string[]] => [
      gap
        ? 'A space follows a corrected introduction'
        : 'An exact answer follows a corrected introduction',
      [
        { kind: 'text', itemId: 'm', chunks: ['I see room for changes.'], complete: false },
        { kind: 'tool', callId: 'r', toolKind: 'read', title: 'Read' },
        { kind: 'text', itemId: 'm', chunks: [answer], complete: first + gap + answer },
      ],
      [first, answer],
    ]),
    [
      'A paragraph break finishes a word with no later delta',
      [
        { kind: 'text', itemId: 'm', chunks: [first.slice(0, -2)], complete: false },
        { kind: 'tool', callId: 'r', toolKind: 'read', title: 'Read' },
        { kind: 'text', itemId: 'm', chunks: [], complete: [first, answer].join('\n\n') },
      ],
      [first, answer],
    ],
    [
      'The last period arrives after the call',
      [
        { kind: 'text', itemId: 'm', chunks: [first.slice(0, -1)], complete: false },
        { kind: 'tool', callId: 'r', toolKind: 'read', title: 'Read' },
        { kind: 'text', itemId: 'm', chunks: [], complete: first },
      ],
      [first],
    ],
    [
      'Completion supplies the beginning of the answer',
      [
        { kind: 'text', itemId: 'm', chunks: [first], complete: false },
        { kind: 'tool', callId: 'r', toolKind: 'read', title: 'Read' },
        { kind: 'text', itemId: 'm', chunks: ['orders.'], complete: first + answer },
      ],
      [first, answer],
    ],
    ...[first.slice(0, -2), 'I see changes worth ', 'I see changes worth'].map(
      (prefix): [string, ChatScriptStep[], string[]] => [
        `Completion supplies the introduction after ${prefix.length} characters`,
        [
          { kind: 'text', itemId: 'm', chunks: [prefix], complete: false },
          { kind: 'tool', callId: 'r', toolKind: 'read', title: 'Read' },
          { kind: 'text', itemId: 'm', chunks: [answer], complete: first + answer },
        ],
        [first, answer],
      ],
    ),
    [
      'Mixed completions',
      [...split('m', first + answer), ...split('n', answer)],
      [first, answer, first, answer],
    ],
  ];
  const { controller, send, read } = await chat(
    t,
    cases.map(([, steps]) => steps),
  );
  const saved = [];
  for (const [question] of cases) {
    const done = turnReaches(controller, 'done');
    assert.equal((await send(question)).outcome, 'applied');
    await done;
    saved.push([question, (await read()).messages.at(-1)?.text]);
  }
  assert.deepEqual(
    saved,
    cases.map(([question, , paragraphs]) => [question, paragraphs.join('\n\n')]),
  );
});

test('a permission request parks the turn until the person answers through the command', {
  timeout: 30000,
}, async (t) => {
  const { controller, run, send } = await chat(t, [
    [
      { kind: 'permission', requestId: 'edit-1', question: 'Edit net.mjs?' },
      { kind: 'text', itemId: 'reply', chunks: ['Edited.'] },
    ],
  ]);
  const parked = turnReaches(controller, 'waiting-permission');
  await send('Fix the rounding.');
  const turn = await parked;

  const answer = (choice: string) =>
    run('ResolveChatPermission', { turnId: turn.id, requestId: 'edit-1', choice }, 0);
  assert.equal((await answer('always')).reason, 'permission-not-pending');
  const resumed = turnReaches(controller, 'running');
  const done = turnReaches(controller, 'done');
  assert.equal((await answer('allow-once')).outcome, 'applied');
  await resumed;
  await done;
  assert.ok(
    agentEvents(controller).some(
      (event) => event.type === 'permission.resolved' && event.choice === 'allow-once',
    ),
  );
});

test('stop ends the turn as stopped, keeps the text already streamed and says the person stopped it', {
  timeout: 30000,
}, async (t) => {
  const { controller, run, send, read } = await chat(t, [
    [
      { kind: 'text', itemId: 'reply', chunks: ['Partial ', 'answer'], complete: false },
      { kind: 'wait' },
    ],
  ]);
  const streamed = next(
    controller,
    (event) =>
      event.type === 'agent.event' &&
      event.payload.type === 'text.delta' &&
      event.payload.text === 'answer',
  );
  await send('Explain the checkout flow.');
  const { turnId } = (await streamed).payload as AgentEvent;
  const stopped = turnReaches(controller, 'stopped');
  assert.equal((await run('StopChatTurn', { turnId }, 0)).outcome, 'applied');
  const turn = await stopped;

  assert.equal(turn.failure, null);
  assert.equal(turn.stopCause, 'person');
  const thread = await read();
  assert.equal(thread.messages.at(-2)?.text, 'Partial answer');
  assert.equal(thread.messages.at(-2)?.id, turn.assistantMessageId);
  assert.deepEqual(
    [thread.messages.at(-1)?.author, thread.messages.at(-1)?.text],
    [{ kind: 'system', turnId }, 'Stopped: you pressed Stop.'],
  );
  assert.equal(thread.thread.activeTurnId, null);
  assert.equal((await run('StopChatTurn', { turnId }, 0)).reason, 'no-active-turn');
});

// Claim: an ask still open when Stop ends the turn was never sent an answer, so the client never
// ran it. The thread records it as not run before the turn ends, and nothing is left uncertain.
test('stop settles each unanswered permission request as not run', {
  timeout: 30000,
}, async (t) => {
  const { controller, run, send } = await chat(t, [
    [
      {
        kind: 'permission',
        requestId: 'run-1',
        question: 'Run this command?',
        toolKind: 'command',
      },
      { kind: 'tool', callId: 'tests', toolKind: 'command', title: 'npm test' },
    ],
  ]);
  const parked = turnReaches(controller, 'waiting-permission');
  await send('Run the tests.');
  const turn = await parked;
  const stopped = turnReaches(controller, 'stopped');
  assert.equal((await run('StopChatTurn', { turnId: turn.id }, 0)).outcome, 'applied');
  await stopped;

  const tail = agentEvents(controller)
    .filter((event) => event.type === 'permission.resolved' || event.type === 'turn.completed')
    .map((event) =>
      event.type === 'permission.resolved' ? [event.requestId, event.choice] : event.type,
    );
  assert.deepEqual(tail, [['run-1', 'cancelled'], 'turn.completed']);
  assert.equal(
    (
      await run(
        'ResolveChatPermission',
        { turnId: turn.id, requestId: 'run-1', choice: 'allow-once' },
        0,
      )
    ).reason,
    'no-active-turn',
  );
});

test('a failed turn keeps its failure and tells the person the next action', {
  timeout: 30000,
}, async (t) => {
  const failure = chatFailure({
    stage: 'stream',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.',
    resetsAt: '2026-10-20T00:00:00.000Z',
  });
  const { controller, send, read } = await chat(t, [
    [{ kind: 'fail', stopReason: 'limit', failure }],
  ]);
  const failed = turnReaches(controller, 'failed');
  await send('Refactor the cart.');
  const turn = await failed;

  assert.deepEqual(turn.failure, failure);
  assert.equal(turn.assistantMessageId, null);
  const thread = await read();
  assert.deepEqual(thread.messages.at(-1)?.author, { kind: 'system', turnId: turn.id });
  assert.equal(thread.messages.at(-1)?.text, `${failure.message} ${failure.nextAction}`);
  assert.equal(thread.thread.activeTurnId, null);
});

test('startup recovery fails a turn whose controller stopped before it finished', (t) => {
  const { store, taskId, start, read } = standalone(t, {
    adapters: new Map([['openai', createScriptedChatAdapter({ family: 'openai', turns: [] })]]),
  });
  // The command commits, then the process ends before its launch effect runs.
  store.transaction(() =>
    start().sendMessage(
      {
        taskId,
        text: 'Start the change.',
        selection,
        role: 'assistant',
        attachments: [],
        files: [],
      },
      [],
    ),
  );

  const restarted = start();
  restarted.recover();
  const thread = read(restarted);
  const [turn] = thread.turns;
  assert.equal(turn.state, 'failed');
  assert.equal(turn.failure?.kind, 'internal');
  assert.equal(turn.failure?.message, 'The turn did not finish before the controller restarted.');
  assert.equal(thread.thread.activeTurnId, null);
  assert.deepEqual(thread.messages.at(-1)?.author, { kind: 'system', turnId: turn.id });
});

test('recovery removes the folders one-off turns left behind and leaves a linked folder alone', (t) => {
  for (const linked of ['nothing', 'one-turns', 'chat'] as const) {
    const home = mkdtempSync(join(tmpdir(), 'crewkite-home-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    // A folder outside the home shaped like the one the sweep removes.
    const outside = mkdtempSync(join(tmpdir(), 'crewkite-outside-'));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    mkdirSync(join(outside, 'one-turns', 'x'), { recursive: true });
    writeFileSync(join(outside, 'one-turns', 'x', 'file'), 'kept');
    const chat = join(home, 'chat');
    const root = join(chat, 'one-turns');
    if (linked === 'nothing') {
      mkdirSync(join(root, 'trn_left', 'scratch'), { recursive: true });
      writeFileSync(join(root, 'trn_left', 'scratch', 'file'), 'left');
    } else if (linked === 'one-turns') {
      mkdirSync(chat);
      symlinkSync(join(outside, 'one-turns'), root);
    } else symlinkSync(outside, chat);

    standalone(t, { home }).service.recover();

    if (linked === 'nothing') assert.equal(existsSync(root), false);
    else if (linked === 'one-turns') assert.equal(readlinkSync(root), join(outside, 'one-turns'));
    else assert.equal(readFileSync(join(outside, 'one-turns', 'x', 'file'), 'utf8'), 'kept');
  }
});

// The test replaces the process table, so no group number is signaled for real.
test('a provider process that outlives its turn blocks the thread until a later check finds it gone', {
  timeout: 30000,
}, async (t) => {
  const group = 4242;
  const reused = 4300;
  const present = new Set([group]);
  const signals: string[] = [];
  const thread = standalone(t, {
    adapters: new Map([
      [
        'openai',
        createScriptedChatAdapter({
          family: 'openai',
          groups: [group, reused],
          turns: [[{ kind: 'text', itemId: 'reply', chunks: ['Done.'] }]],
        }),
      ],
    ]),
    groupAbsent: (value) => !present.has(value),
    signalGroup: (value, signal) => {
      signals.push(`${value} ${signal}`);
    },
    schedule: (work) => {
      setImmediate(work);
      return () => {};
    },
  });
  const { store, taskId } = thread;
  // The second group has exited by the time the turn row first saves its groups. Later in the
  // turn its number belongs to another process.
  const stop = store.subscribe((event) => {
    if (event.type !== 'chat.turn' || !event.payload.groups) return;
    present.add(reused);
    stop();
  });
  const failed = turnReaches(thread, 'failed');
  thread.send('Fix the rounding.');
  const turn = await failed;
  present.delete(reused);

  assert.deepEqual(signals, [`${group} SIGTERM`, `${group} SIGKILL`]);
  assert.deepEqual(
    [turn.failure?.message, turn.failure?.nextAction],
    [
      'The provider process (group 4242) did not exit.',
      'CrewKite checks again before the next command. If it stays, export diagnostics before taking further action.',
    ],
  );
  assert.deepEqual(turn.groups, [group]);
  const completed = agentEvents(thread).at(-1);
  assert.equal(completed?.type === 'turn.completed' && completed.stopReason, 'error');
  assert.equal(thread.read().thread.ownershipUnknown, true);
  const accept = store.transaction(() =>
    thread.service.accept({ taskId, branch: 'crewkite/fix-rounding' }, undefined),
  );
  assert.deepEqual(
    [accept.reason, accept.next],
    [
      'ownership-unknown',
      'CrewKite cannot confirm that provider process group 4242 ended. This process number may now belong to another program. Other threads still work. Export diagnostics from Settings, under General, before taking further action.',
    ],
  );
  // Preparing the copy's dependencies waits the same way, since the process may still use them.
  const prepare = store.transaction(() => thread.service.preparationRefusal(taskId));
  assert.deepEqual([prepare?.reason, prepare?.next], [accept.reason, accept.next]);
  // So does /i-compact, whatever sessions the thread holds.
  const compact = store.transaction(() => thread.service.compact({ taskId }));
  assert.deepEqual([compact.reason, compact.next], [accept.reason, accept.next]);

  // A message sent meanwhile waits. A restart while the group is present keeps the block and
  // starts nothing, after a reboot too: a clock comparison never proves a process ended.
  assert.equal(thread.send('Again.').outcome, 'applied');
  const restarted = thread.start();
  restarted.recover();
  const blocked = thread.read(restarted);
  assert.equal(blocked.thread.ownershipUnknown, true);
  assert.deepEqual(
    blocked.thread.queued.map((message) => message.text),
    ['Again.'],
  );
  assert.equal(blocked.turns.length, 1);
  // Once the group is gone, the next send checks again without a restart. The waiting message
  // goes first.
  present.clear();
  const idle = settles(thread);
  assert.equal(thread.send('And again.', selection, restarted).outcome, 'applied');
  const after = thread.read(restarted);
  assert.equal(after.thread.ownershipUnknown, undefined);
  assert.equal(after.turns[0].groups, undefined);
  assert.equal(after.messages.at(-1)?.text, 'Again.');
  assert.deepEqual(
    after.thread.queued.map((message) => message.text),
    ['And again.'],
  );
  await idle;
});

// The first turn parks on a permission request, so later messages have a turn to wait behind. Each
// row ends that turn its own way: the answer lets it finish, or Stop ends it.
test('a message sent during a turn waits and starts when the turn ends', {
  timeout: 30000,
}, async (t) => {
  const first = 'Fix the rounding.';
  const later = ['Then the totals.', 'Then the docs.'];
  const many = Array.from({ length: 9 }, (_, index) => `Step ${index + 1}.`);
  const full = ['queue-full', 'Wait for a queued message to start, or remove one.'];
  const cases = [
    {
      name: 'queue then start',
      send: later,
      remove: null,
      end: 'answer',
      asked: [first, ...later],
    },
    { name: 'stop pauses', send: later, remove: null, end: 'stop', asked: [first] },
    {
      name: 'dequeue removes',
      send: later,
      remove: later[0],
      end: 'answer',
      asked: [first, later[1]],
    },
    { name: 'queue-full refuses', send: many, remove: null, end: 'stop', asked: [first] },
  ];
  const users = (read: ChatThreadRead) => read.messages.filter((m) => m.author.kind === 'user');
  for (const row of cases) {
    const scripted = createScriptedChatAdapter({
      family: 'openai',
      turns: [
        [
          { kind: 'permission', requestId: 'edit-1', question: 'Edit net.mjs?' },
          { kind: 'text', itemId: 'reply', chunks: ['Done.'] },
        ],
        [{ kind: 'text', itemId: 'reply', chunks: ['Done.'] }],
      ],
    });
    const mcp = new McpRegistry();
    const thread = standalone(t, {
      // The thread tools socket failed to open: every cloud turn says so and runs without them.
      threadToolsDown: () => true,
      mcp,
      adapters: new Map([['openai', scripted]]),
    });
    const { store, service, taskId } = thread;
    // The thread turned a server on. OpenAI cannot route its calls through the gate, so the
    // controller leaves it out of the request and says so in the request's notes.
    mcp.set({
      servers: [
        {
          name: 'notes',
          command: 'notes-server',
          args: [],
          secretArgs: [],
          env: {},
          readTools: [],
        },
      ],
      threads: { [taskId]: { notes: 'all' } },
    });
    const parked = turnReaches(thread, 'waiting-permission');
    thread.send(first);
    const { id: turnId } = await parked;
    const sent = (scripted.requests as unknown as ChatTurnRequest[])[0]?.mcp;
    assert.deepEqual(sent?.servers, []);
    assert.match(sent?.notes[0] ?? '', /^MCP server notes is off for this turn\./);
    const refused = row.send
      .map((text) => thread.send(text))
      .flatMap((result) => (result.outcome === 'applied' ? [] : [[result.reason, result.next]]));
    assert.deepEqual(refused, row.send.length > 8 ? [full] : [], row.name);
    const waiting = thread.read();
    assert.deepEqual(
      users(waiting).map((message) => message.text),
      [first],
      row.name,
    );
    assert.deepEqual(
      waiting.thread.queued.map((message) => message.text),
      row.send.slice(0, 8),
      row.name,
    );
    const removed = waiting.thread.queued.find((message) => message.text === row.remove);
    if (removed) store.transaction(() => service.configure({ taskId, dequeue: removed.id }));

    // A stopped turn leaves its queue paused, so the thread frees with messages still waiting.
    const idle =
      row.end === 'stop'
        ? next(
            thread,
            (event) =>
              event.type === 'chat.thread' && (event.payload as ChatThread).activeTurnId === null,
          )
        : settles(thread);
    const effects: (() => void)[] = [];
    const ended = store.transaction(() =>
      row.end === 'stop'
        ? service.stopTurn({ taskId, turnId }, effects)
        : service.resolvePermission(
            { taskId, turnId, requestId: 'edit-1', choice: 'allow-once' },
            effects,
          ),
    );
    // Stop names the messages still waiting. Nothing goes back to the composer.
    if (row.end === 'stop')
      assert.deepEqual(
        ended.data?.kind === 'chat-queue' ? ended.data.messages.map((m) => m.text) : null,
        row.send.slice(0, 8),
        row.name,
      );
    for (const effect of effects) effect();
    await idle;

    const after = thread.read();
    assert.deepEqual(
      users(after).map((message) => message.text),
      row.asked,
      row.name,
    );
    // The paused queue keeps every message, in order, and starts none of them by itself.
    assert.deepEqual(
      [after.thread.queued.map((message) => message.text), after.thread.queuePaused],
      row.end === 'stop' ? [row.send.slice(0, 8), true] : [[], undefined],
      row.name,
    );
    // A queued message joins the conversation under the ID it had while it waited.
    const started = waiting.thread.queued
      .filter((message) => row.asked.includes(message.text))
      .map((message) => message.id);
    assert.deepEqual(
      users(after)
        .slice(1)
        .map((message) => message.id),
      started,
      row.name,
    );
    assert.deepEqual(
      after.turns.slice(1).map((turn) => turn.userMessageId),
      started,
      row.name,
    );
    const ran = after.turns.map((turn) => turn.id);
    assert.deepEqual(
      after.messages
        .filter((message) => message.text.startsWith('Thread tools are unavailable'))
        .map((message) => message.author.kind === 'system' && message.author.turnId),
      ran,
      row.name,
    );
    assert.deepEqual(
      agentEvents(thread).flatMap((event) =>
        event.type === 'provider.notice' && event.trace && /thread_live/.test(event.message)
          ? [event.turnId]
          : [],
      ),
      ran,
      row.name,
    );

    // A side question carries the thread brief. With no thread tools, the brief does not name
    // them, and the turn carries the same answer for the client's config.
    // A new message starts at once beside a paused queue.
    const asking = turnReaches(thread, 'done');
    const effects2: (() => void)[] = [];
    store.transaction(() =>
      service.ask(
        { taskId, family: 'openai', model: selection.model, question: 'Which file?' },
        effects2,
      ),
    );
    for (const effect of effects2) effect();
    await asking;
    const side = (scripted.requests as unknown as ChatTurnRequest[]).at(-1);
    assert.match(side?.prompt ?? '', /^Side question to OpenAI about this thread\./, row.name);
    assert.doesNotMatch(side?.prompt ?? '', /Thread tools are available/, row.name);
    assert.equal(side?.threadTools, false, row.name);
    if (row.end !== 'stop') continue;
    assert.equal(thread.read().thread.queued.length, Math.min(row.send.length, 8), row.name);

    // Send now on a paused message starts that one. The rest stay paused, and the queue clears
    // its pause once it empties.
    const chosen = thread.read().thread.queued[1];
    const sentNow = turnReaches(thread, 'done');
    const now = act(store, (work) => service.steer({ taskId, messageId: chosen.id }, work));
    assert.equal(now.outcome, 'applied', row.name);
    await sentNow;
    const resumed = thread.read();
    assert.equal(users(resumed).at(-1)?.id, chosen.id, row.name);
    assert.deepEqual(
      resumed.thread.queued.map((message) => message.id),
      waiting.thread.queued.filter((message) => message.id !== chosen.id).map((m) => m.id),
      row.name,
    );
    assert.equal(resumed.thread.queuePaused, true, row.name);
    store.transaction(() => {
      for (const message of resumed.thread.queued)
        service.configure({ taskId, dequeue: message.id });
    });
    assert.equal(thread.read().thread.queuePaused, undefined, row.name);
  }

  // One running turn per family: a second thread's message on the same family waits in its own
  // queue and starts when the first thread's turn ends. Another family starts at once, and here
  // it stops on its limit.
  const shared = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      [{ kind: 'wait' }],
      [{ kind: 'text', itemId: 'reply', chunks: ['Answered.'] }],
      [{ kind: 'text', itemId: 'reply', chunks: ['Second.'] }],
    ],
  });
  const other = createScriptedChatAdapter({
    family: 'google',
    turns: [
      [
        {
          kind: 'fail',
          stopReason: 'limit',
          failure: chatFailure({
            stage: 'stream',
            kind: 'usage-limit',
            message: 'The weekly limit is reached.',
          }),
        },
      ],
    ],
  });
  const usage: [ChatFamily, string][] = [];
  const one = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', shared],
      ['google', other],
    ]),
    onTurnSettled: (family, taskId) => usage.push([family, taskId]),
  });
  const [second, third] = ['1', '2'].map((digit) => ({
    ...(one.store.get<Task>('task', one.taskId) as Task),
    id: `tsk_${digit.repeat(26)}`,
  }));
  one.store.transaction(() => {
    for (const task of [second, third]) one.store.put('task', task.id, 0, task);
  });
  const sendTo = (taskId: string, text: string, choice: ChatModelSelection) =>
    act(one.store, (effects) =>
      one.service.sendMessage(
        { taskId, text, selection: choice, role: 'assistant', attachments: [], files: [] },
        effects,
      ),
    );
  const busy = turnReaches(one, 'running');
  const launched = next(
    one,
    (event) => event.type === 'agent.event' && event.payload.type === 'turn.started',
  );
  one.send('First thread.');
  const held = await busy;
  await launched;
  const queued = sendTo(second.id, 'Second thread.', selection);
  assert.deepEqual(
    [queued.outcome, queued.next],
    ['applied', 'OpenAI is answering in another thread. This message starts when that reply ends.'],
  );
  const readSecond = () => one.service.readThreadResult(second, { taskId: second.id, limit: 100 });
  const waiting = readSecond();
  assert.equal(waiting.next, queued.next);
  assert.equal(
    waiting.data?.kind === 'chat-thread' && waiting.data.thread.queued[0]?.text,
    'Second thread.',
  );
  assert.equal(shared.requests.length, 1);
  const google = { family: 'google', model: 'google-model', effort: 'default' } as const;
  const elsewhere = turnReaches(one, 'failed');
  assert.equal(sendTo(third.id, 'On Google.', google).next, undefined);
  await elsewhere;
  assert.equal(other.requests.length, 1);
  // A side question reads only and runs in a fresh session of its own, so it starts at once on a
  // family busy in another thread, and it never joins the queue. Its usage is read when it ends,
  // like any turn's.
  const answered = next(
    one,
    (event) =>
      event.type === 'chat.turn' &&
      event.taskId === third.id &&
      (event.payload as ChatTurn).role === 'ask' &&
      (event.payload as ChatTurn).state === 'done',
  );
  const asked = act(one.store, (effects) =>
    one.service.ask(
      { taskId: third.id, family: 'openai', model: 'fixture-model', question: 'Why?' },
      effects,
    ),
  );
  assert.deepEqual([asked.outcome, asked.next], ['applied', undefined]);
  assert.deepEqual(one.service.readThread({ taskId: third.id, limit: 100 }).thread.queued, []);
  await answered;
  assert.deepEqual(usage.at(-1), ['openai', third.id]);
  const freed = next(
    one,
    (event) =>
      event.type === 'chat.turn' &&
      event.taskId === second.id &&
      (event.payload as ChatTurn).state === 'done',
  );
  act(one.store, (effects) =>
    one.service.stopTurn({ taskId: one.taskId, turnId: held.id }, effects),
  );
  await freed;
  assert.equal(readSecond().next, undefined);
  assert.deepEqual(
    shared.requests.map((request) => [request.role, request.prompt.split('\n').at(-1)]),
    [
      ['assistant', 'First thread.'],
      ['ask', 'Why?'],
      ['assistant', 'Second thread.'],
    ],
  );
});

test('a thread read explains a provider wait without resolving clients', {
  timeout: 30000,
}, async (t) => {
  const adapter = createScriptedChatAdapter({
    family: 'openai',
    turns: [[{ kind: 'wait' }]],
  });
  let resolutions = 0;
  const { controller, draft, command } = await setup(t, {
    chatAdapters: new Map([['openai', adapter]]),
    nativeProfile: () => {
      resolutions++;
      return unavailableNativeProfile();
    },
  });
  const run = (name: string, payload: object, revision?: number) =>
    controller.execute(command(name, payload, revision), 'local-owner');
  const first = (await controller.execute(draft, 'local-owner')).entity as Task;
  const second = (
    await run('CreateTask', { ...(draft.payload as object), title: 'Queued thread' }, 0)
  ).entity as Task;
  const send = (task: Task, text: string) =>
    run('SendChatMessage', { taskId: task.id, selection, text }, task.revision);
  const running = turnReaches(controller, 'running');
  assert.equal((await send(first, 'Keep answering.')).outcome, 'applied');
  await running;
  const routes = await controller.execute(
    { ...command('ReadConnections', {}), actor: { kind: 'desktop', id: 'desktop' } },
    'local-owner',
  );
  assert(routes.data?.kind === 'connections');
  assert.deepEqual(routes.data.activeRoutes, ['openai']);
  const queued = await send(second, 'Wait here.');
  assert.equal(
    queued.next,
    'OpenAI is answering in another thread. This message starts when that reply ends.',
  );
  const before = resolutions;
  assert.ok(before > 0);
  const read = await run('ReadChatThread', { taskId: second.id });
  assert.equal(read.next, queued.next);
  assert.equal(resolutions, before);
  const earlier = await run('ReadChatThread', { taskId: second.id, beforeCursor: '1' });
  assert.equal(earlier.next, queued.next);
  assert.equal(resolutions, before);
});

test('a thread read returns messages in cursor order and the live events of the open turn', {
  timeout: 30000,
}, async (t) => {
  const { controller, send, read, run, command, draft } = await chat(t, [
    [{ kind: 'text', itemId: 'first', chunks: ['First reply.'] }],
    [{ kind: 'text', itemId: 'second', chunks: ['Working'], complete: false }, { kind: 'wait' }],
  ]);
  const first = turnReaches(controller, 'done');
  await send('First question.');
  await first;
  const streaming = next(
    controller,
    (event) => event.type === 'agent.event' && event.payload.type === 'text.delta',
  );
  await send('Second question.');
  const streamed = await streaming;
  const { turnId } = streamed.payload as AgentEvent;

  const thread = await read();
  assert.deepEqual(
    thread.messages.map((message) => message.text),
    ['First question.', 'First reply.', 'Second question.'],
  );
  // The open turn waits after its delta, so the delta is the newest event the read reflects.
  assert.equal(thread.cursor, streamed.cursor);
  const cursors = thread.messages.map((message) => BigInt(message.cursor));
  assert.deepEqual(
    cursors,
    [...cursors].sort((left, right) => (left < right ? -1 : 1)),
  );
  assert.deepEqual(
    thread.liveEvents.map((event) => [event.type, event.turnId]),
    [
      ['turn.started', turnId],
      ['text.delta', turnId],
    ],
  );
  assert.deepEqual(
    thread.turns.map((turn) => turn.state),
    ['done', 'running'],
  );
  assert.equal(thread.more, false);
  const earlier = await read({ beforeCursor: thread.messages[2].cursor, limit: 1 });
  assert.deepEqual(
    earlier.messages.map((message) => message.text),
    ['First reply.'],
  );
  assert.equal(earlier.more, true);

  // A turn's stored events read back whole, oldest first, a page at a time under the cap.
  const [done, running] = thread.turns;
  const turnEvents = (payload: object) => run('ReadChatTurnEvents', payload);
  const pageOf = (result: CommandResult) => {
    assert.equal(result.outcome, 'applied', result.next);
    return result.data as ChatTurnEventsRead;
  };
  const stored = (turnId: string) =>
    agentEvents(controller).filter((event) => event.turnId === turnId);
  const whole = pageOf(await turnEvents({ turnId: done.id }));
  assert.deepEqual(whole.events, stored(done.id));
  assert.equal(whole.nextAfterCursor, null);
  assert.deepEqual(pageOf(await turnEvents({ turnId: running.id })).events, stored(running.id));
  let serial = 0;
  const append = (event: AgentEvent) => {
    serial += 1;
    return controller.store.transaction(() =>
      controller.store.append({
        protocol: 1,
        id: `evt_7${String(serial).padStart(25, '0')}`,
        at: '2026-10-25T10:00:00.000Z',
        taskId: done.taskId,
        revision: 0,
        type: 'agent.event',
        payload: event,
      }),
    );
  };
  const large = Array.from({ length: 12 }, (_, index) =>
    append({
      type: 'text.delta',
      turnId: done.id,
      itemId: 'large',
      text: 'abcdefghijkl'[index].repeat(60_000),
    }),
  );
  // The cursor is exclusive, so the read starts after the last event the turn already had.
  const pages = [pageOf(await turnEvents({ turnId: done.id, afterCursor: thread.cursor }))];
  for (let after = pages[0].nextAfterCursor; after; after = pages.at(-1)?.nextAfterCursor ?? null)
    pages.push(pageOf(await turnEvents({ turnId: done.id, afterCursor: after })));
  assert.ok(pages.length > 1);
  for (const page of pages)
    assert.ok(Buffer.byteLength(JSON.stringify({ kind: 'chat-turn-events', ...page })) <= 524_288);
  assert.deepEqual(
    pages.flatMap((page) => page.events),
    large.map((event) => event.payload),
  );
  // An event that alone exceeds the page is refused, and no later event is skipped past it.
  const oversized = append({
    type: 'tool.started',
    turnId: done.id,
    callId: 'call-1',
    kind: 'read',
    title: 'Read a large file',
    input: 'x'.repeat(600_000),
  });
  const refused = await turnEvents({ turnId: done.id, afterCursor: large.at(-1)?.cursor });
  assert.equal(refused.outcome, 'blocked');
  assert.equal(refused.reason, 'turn-event-too-large');
  assert.equal(
    pageOf(await turnEvents({ turnId: done.id, afterCursor: oversized.cursor })).events.length,
    0,
  );
  // A turn is read only through the thread it belongs to.
  const other = (await controller.execute(command('CreateTask', draft.payload, 0), 'local-owner'))
    .entity as Task;
  const foreign = await controller.execute(
    command('ReadChatTurnEvents', { taskId: other.id, turnId: done.id }),
    'local-owner',
  );
  assert.equal(foreign.outcome, 'blocked');
  assert.equal(foreign.reason, 'turn-not-found');
});

test('a usage limit writes a system line, and auto handoff runs the same message once on the next family', {
  timeout: 30000,
}, async (t) => {
  const on = limitThread(t, { autoHandoff: true, resetsAt: '2026-10-23T14:00:00.000Z' });
  const idle = settles(on);
  on.send('Fix the rounding.');
  // Sent while the first turn runs. It waits for the rerun and follows the thread to Google.
  on.send('Then the totals.');
  await idle;

  const thread = on.read();
  const line = 'OpenAI reached its usage limit. Resets at 2026-10-23 14:00 UTC.';
  assert.deepEqual(
    thread.messages.map((message) => message.text),
    [
      'Fix the rounding.',
      line,
      `${on.limit.message} ${on.limit.nextAction}`,
      'Continued on Google from OpenAI. Reason: usage limit reached.',
      'Carrying on.',
      'Then the totals.',
      'Carrying on.',
    ],
  );
  assert.deepEqual(
    thread.turns.map((turn) => [
      turn.state,
      turn.stopReason,
      turn.selection.family,
      turn.handoffFrom,
    ]),
    [
      ['failed', 'limit', 'openai', null],
      ['done', 'done', 'google', 'openai'],
      ['done', 'done', 'google', null],
    ],
  );
  assert.equal(thread.turns[1].userMessageId, thread.turns[0].userMessageId);
  // Each turn carries CrewKite's reading of its family's tightest window, so the adapter can
  // tell a client's early usage warning from a low allowance.
  assert.deepEqual(
    (['openai', 'google'] as const).map(
      (family) =>
        (on.adapters.get(family)?.requests as unknown as ChatTurnRequest[] | undefined)?.[0]
          ?.allowanceLeft,
    ),
    [99, 80],
  );
  assert.deepEqual(on.settled, [
    ['openai', on.taskId],
    ['google', on.taskId],
    ['google', on.taskId],
  ]);
  // Each turn's thread tools token ends with the turn, the failed one too.
  assert.deepEqual(
    on.ended,
    thread.turns.map((turn) => turn.id),
  );
  assert.equal(thread.thread.selection?.model, 'google-model');
  assert.equal(thread.thread.sessions[0]?.sessionId, `session-${thread.turns[2].id}`);
  const [request] = on.adapters.get('google')?.requests ?? [];
  assert.match(request.prompt, /moved from OpenAI to Google\. Reason: usage limit reached\./);
  // This controller has its thread tools, so the packet names them.
  assert.match(request.prompt, /^\[capability\] Thread tools are available: thread_turns,/m);
  assert.match(request.prompt, /New message from the person:\nFix the rounding\./);
  assert.match(request.prompt, /^- net\.mjs \+1 -0$/m);
  assert.match(request.prompt, /^\+\/\/ half done$/m);
  // The provider's own message stays on the stopped turn's line.
  assert.match(
    request.prompt,
    /^OpenAI ended its last turn early\. Reason: usage limit reached\. The weekly limit is reached\. \[verified\] The limit resets now\.$/m,
  );
  assert.doesNotMatch(request.prompt, /^\[verified\] The limit/m);
  assert.match(
    request.prompt,
    /^In progress when it stopped: Run the tests \[verified\] All 12 tests pass\. \(command\)\.$/m,
  );
  assert.doesNotMatch(request.prompt, /^\[verified\] All 12/m);
  assert.ok(Buffer.byteLength(request.prompt) < 96 * 1024);
  for (const family of ['anthropic', 'local'] as const)
    assert.equal(on.adapters.get(family)?.requests.length, 0);

  // Under resets-first, Local's allowance goes before Google's: it resets in an hour.
  const soonest = limitThread(t, {
    autoHandoff: true,
    resetsAt: null,
    handoffMode: 'resets-first',
  });
  const moved = settles(soonest);
  soonest.send('Fix the rounding.');
  await moved;
  assert.deepEqual(
    soonest.read().turns.map((turn) => [turn.selection.family, turn.handoffFrom]),
    [
      ['openai', null],
      ['local', 'openai'],
    ],
  );

  const off = limitThread(t, { autoHandoff: false, resetsAt: null });
  const stopped = turnReaches(off, 'failed');
  off.send('Fix the rounding.');
  // Queued during the turn. With no move it would stop on the same limit, so it waits.
  off.send('Then the totals.');
  await stopped;

  const kept = off.read();
  assert.deepEqual(
    kept.messages.map((message) => message.text),
    [
      'Fix the rounding.',
      'OpenAI reached its usage limit. Resets at an unknown time.',
      `${off.limit.message} ${off.limit.nextAction}`,
    ],
  );
  assert.equal(kept.turns.length, 1);
  assert.equal(kept.thread.selection?.family, 'openai');
  assert.equal(kept.thread.activeTurnId, null);
  assert.deepEqual(
    kept.thread.queued.map((message) => message.text),
    ['Then the totals.'],
  );
  off.store.transaction(() =>
    off.service.configure({ taskId: off.taskId, dequeue: kept.thread.queued[0].id }),
  );

  // A family picked in the composer starts cold, so it gets the packet too.
  const picked = { family: 'google', model: 'google-model', effort: 'default' } as const;
  off.store.transaction(() => off.service.configure({ taskId: off.taskId, selection: picked }));
  const switched = turnReaches(off, 'done');
  off.send('Go on.', null);
  await switched;
  assert.match(
    off.adapters.get('google')?.requests[0]?.prompt ?? '',
    /^This thread moved from OpenAI to Google\. Reason: switched in the composer\.$/m,
  );

  // Google answered last. A pick of Local in the composer, a Continue on Anthropic and a second
  // pick of Local still leave Local starting cold, so it gets the packet from Google.
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const { store, service, taskId } = off;
  store.transaction(() => service.configure({ taskId, selection: pick('local') }));
  store.transaction(() =>
    service.handoff({ taskId, selection: pick('anthropic'), reason: 'manual' }),
  );
  store.transaction(() => service.configure({ taskId, selection: pick('local') }));
  const local = turnReaches(off, 'done');
  off.send('Keep going.', null);
  await local;
  assert.equal(
    off.read().messages.at(-3)?.text,
    'Continued on Anthropic from Google. Reason: switched in the composer.',
  );
  assert.match(
    off.adapters.get('local')?.requests[0]?.prompt ?? '',
    /^This thread moved from Google to Local\. Reason: switched in the composer\.$/m,
  );
  // Back on Google after Local and Anthropic, the session resumes and hears exactly those two
  // turns. Nothing changed in the scratch copy since Google last ran.
  const answer = (text: string, choice: ChatModelSelection) => {
    const done = turnReaches(off, 'done');
    off.send(text, choice);
    return done;
  };
  const seen = off.read().turns.find((turn) => turn.selection.family === 'google') as ChatTurn;
  await answer('Then the tests.', pick('anthropic'));
  await answer('Back to you.', pick('google'));
  const google = off.adapters.get('google')?.requests ?? [];
  const back = google[1];
  assert.equal(back.session?.sessionId, `session-${seen.id}`);
  assert.match(
    back.prompt,
    /^This thread moved from Anthropic to Google\. Reason: switched in the composer\. This session holds the thread up to its last turn on Google\.$/m,
  );
  assert.deepEqual(back.prompt.match(/^Person \[instruction\]:\n.+$/gm), [
    'Person [instruction]:\nKeep going.',
    'Person [instruction]:\nThen the tests.',
  ]);
  assert.match(
    back.prompt,
    /^Local, builder \(local-model\), turn trn_\S+ \[conclusion; [^\]]+\]:\n> Not chosen\.$/m,
  );
  assert.match(
    back.prompt,
    /^Anthropic, builder \(anthropic-model\), turn trn_\S+ \[conclusion; [^\]]+\]:\n> Not chosen\.$/m,
  );
  assert.match(back.prompt, /^\[observation\] No files changed in the scratch copy since then\.$/m);
  assert.match(
    back.prompt,
    /^\[capability\] Thread tools are available: thread_turns, thread_turn, thread_diff, thread_checks, thread_live\.$/m,
  );
  assert.doesNotMatch(back.prompt, /Go on\.|Fix the rounding\./);
  assert.match(back.prompt, /New message from the person:\nBack to you\.$/);

  // A delta past the 96 KiB cap, even with each message cut, gives way to a new session with the
  // full packet, and the thread says so.
  const long = '\u20ac'.repeat(9000);
  for (let index = 0; index < 5; index++) await answer(`${index} ${long}`, pick('anthropic'));
  await answer('Still there?', pick('google'));
  const fresh = google[2];
  assert.equal(fresh.session, null);
  assert.match(
    fresh.prompt,
    /^This thread moved from Anthropic to Google\. Reason: switched in the composer\.$/m,
  );
  assert.ok(Buffer.byteLength(fresh.prompt) <= 96 * 1024);
  assert.equal(
    off.read().messages.at(-2)?.text,
    'Started a new Google session. The thread moved past what the old session could carry.',
  );

  // The same family at another effort resumes its session. Another model starts a new session
  // with the full packet, and the thread says why.
  await answer('Think harder.', { ...pick('google'), effort: 'high' });
  assert.equal(google[3].session?.sessionId, `session-${off.read().turns.at(-2)?.id}`);
  // The resumed message carries only the writing rules block in front of it.
  assert.equal(stripTurnNotes(google[3].prompt), 'Think harder.');
  await answer('Try the new model.', { ...pick('google'), model: 'google-model-2' });
  assert.equal(google[4].session, null);
  assert.match(
    google[4].prompt,
    /^This thread continues on Google in a new session\. Reason: model changed in the composer\.$/m,
  );
  assert.match(google[4].prompt, /^Person \[instruction\]:\nThink harder\.$/m);
  const changed = off.read();
  assert.equal(changed.turns.at(-1)?.handoffFrom, 'google');
  // The listed model shows its picker label (the fixture labels google-model as google), and an
  // ID the catalog does not list shows as itself.
  assert.equal(
    changed.messages.at(-2)?.text,
    'Continued on Google (google-model-2) from Google (google). Reason: model changed in the composer.',
  );

  // The cap decision clears the saved session before the turn runs. When that turn fails, the
  // next one starts fresh with the full packet and the thread says so only once.
  const broke = chatFailure({ stage: 'stream', kind: 'internal', message: 'Broke.' });
  const capped = limitThread(t, {
    autoHandoff: false,
    resetsAt: null,
    google: [
      [{ kind: 'text', itemId: 'reply', chunks: ['Carrying on.'] }],
      [{ kind: 'fail', stopReason: 'error', failure: broke }],
      [{ kind: 'text', itemId: 'reply', chunks: ['Back.'] }],
    ],
  });
  const step = (text: string, choice: ChatModelSelection, state: ChatTurn['state'] = 'done') => {
    const ended = turnReaches(capped, state);
    capped.send(text, choice);
    return ended;
  };
  await step('Start here.', pick('google'));
  for (let index = 0; index < 5; index++) await step(`${index} ${long}`, pick('anthropic'));
  await step('Still there?', pick('google'), 'failed');
  assert.deepEqual(
    capped.read().thread.sessions.map((value) => value.family),
    ['anthropic'],
  );
  await step('Try again.', pick('google'));
  const retried = capped.adapters.get('google')?.requests[2];
  assert.equal(retried?.session, null);
  assert.match(
    retried?.prompt ?? '',
    /^This thread continues on Google in a new session\. Reason: the thread moved past what the old session could carry\.$/m,
  );
  assert.equal(
    capped
      .read()
      .messages.filter((message) => message.text.startsWith('Started a new Google session')).length,
    1,
  );
});

// Every connected family stops on its limit. At zero the catalog offers nothing. At 50 percent it
// is stale, so the thread moves once, stops on the second limit and leaves the choice to the
// person.
test('auto handoff moves a message at most once and never to a family at zero', {
  timeout: 30000,
}, async (t) => {
  const limit = chatFailure({ stage: 'stream', kind: 'usage-limit', message: 'Limit.' });
  const failing = (family: ChatFamily) =>
    createScriptedChatAdapter({
      family,
      turns: [[{ kind: 'fail', stopReason: 'limit', failure: limit }]],
    });
  // Each turn as [family, handoffFrom], and the last line the thread shows.
  const cases = [
    { percent: 0, turns: [['openai', null]], line: limit.nextAction },
    {
      percent: 50,
      turns: [
        ['openai', null],
        ['google', 'openai'],
      ],
      line: 'Automatic handoff already moved this message once. Pick a provider to continue.',
    },
  ] as const;
  for (const { percent, turns, line } of cases) {
    const now = createTestClock().now();
    const families = [
      familyEntry('openai', percent, null, now),
      familyEntry('google', percent, null, now),
    ];
    const thread = standalone(t, {
      adapters: new Map([
        ['openai', failing('openai')],
        ['google', failing('google')],
      ]),
      catalog: () => ({ families }),
    });
    thread.store.transaction(() =>
      thread.service.configure({ taskId: thread.taskId, autoHandoff: true }),
    );
    const last = turns.at(-1)?.[0];
    // A further move would open its turn before this event's listeners run.
    const settled = next(
      thread,
      (event) =>
        event.type === 'chat.turn' &&
        event.payload.state === 'failed' &&
        event.payload.selection.family === last,
    );
    thread.send('Go.');
    await settled;

    const read = thread.read();
    assert.deepEqual(
      read.turns.map((turn) => [turn.selection.family, turn.handoffFrom]),
      turns,
      `${percent} percent`,
    );
    assert.ok(read.turns.every((turn) => turn.stopReason === 'limit'));
    assert.equal(read.thread.activeTurnId, null);
    assert.ok(read.messages.at(-1)?.text.endsWith(line), `${percent} percent`);
  }
});

test('automatic reviews on the writer family get a fresh session and only the current evidence', async (t) => {
  const now = createTestClock().now();
  const adapter = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      [...writes('tax.txt', 'new rate\n'), ...textReply('The writer says to approve.')],
      textReply('The reviewer agrees.\nFindings: 0'),
      textReply('Findings: 0'),
    ],
  });
  const thread = standalone(t, {
    adapters: new Map([['openai', adapter]]),
    catalog: () => ({ families: [familyEntry('openai', 50, null, now)] }),
    projectNotes: () => ['A private project note.'],
  });
  const { store, service, taskId } = thread;
  const selection = pick('openai');
  const crew: ChatCrew = {
    name: 'Full crew',
    members: [
      { role: 'builder', selection },
      { role: 'reviewer', selection },
      { role: 'challenger', selection },
    ],
  };
  store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
  const ended = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      /^Crew (finished|stopped)/.test((event.payload as { text: string }).text),
  );
  assert.equal(thread.send('Set the tax rate.', selection).outcome, 'applied');
  await ended;
  const requests = adapter.requests as unknown as ChatTurnRequest[];
  assert.deepEqual(
    requests.map(({ role }) => role),
    ['assistant', 'reviewer', 'challenger'],
  );
  const writer = requests[0];
  assert.ok(writer.systemContext.includes('A private project note.'));
  assert.equal(thread.read().thread.sessions[0]?.sessionId, `session-${writer.turnId}`);
  for (const review of requests.slice(1)) {
    assert.equal(review.readOnly, true);
    assert.equal(review.resumable, false);
    assert.equal(review.session, null);
    assert.deepEqual(review.history, []);
    assert.deepEqual(review.files, []);
    assert.doesNotMatch(JSON.stringify(review), /writer says|reviewer agrees|private project note/);
    assert.match(review.systemContext, /Set the tax rate\./);
    assert.match(review.systemContext, /^\+new rate$/m);
    assert.match(review.systemContext, /Keep it simple.*low severity/);
    assert.match(review.systemContext, /Count each broken rule/);
    assert.equal(review.systemContext.match(/^- /gm)?.length, 8);
    assert.match(review.systemContext, /`Findings: N`/);
    const reader = service.threadReads(taskId, review.scratch.directory, review.turnId);
    assert.match(reader.diff({}).diff, /^\+new rate$/m);
    assert.throws(() => reader.turn({ id: writer.turnId }), /Only the current diff/);
    assert.throws(() => reader.turns({ limit: 1 }), /Only the current diff/);
    assert.throws(() => reader.live(), /Only the current diff/);
    assert.throws(() => reader.checks(), /Only the current diff/);
  }
});

test('a reviewer turn runs read only with the review brief and the ask policy, whatever the thread allows', {
  timeout: 30000,
}, async (t) => {
  const { controller, adapter, task, run, send, read } = await chat(t, [
    [{ kind: 'text', itemId: 'answer', chunks: ['Changed net.mjs.'] }],
    [{ kind: 'text', itemId: 'review', chunks: ['One finding.'] }],
    [{ kind: 'text', itemId: 'ask', chunks: ['It rounds half up.'] }],
  ]);
  const configure = { permissionPolicy: 'allow-all' };
  assert.equal((await run('ConfigureChatThread', configure, task.revision)).outcome, 'applied');
  const first = turnReaches(controller, 'done');
  await send('Change net.mjs.');
  await first;
  // The scripted adapter hands back the request it received, which carries these two fields.
  const requests = adapter.requests as unknown as ChatTurnRequest[];
  appendFileSync(join(requests[0].scratch.directory, 'net.mjs'), '// reviewed\n');

  const second = turnReaches(controller, 'done');
  const review = { text: 'Review the current changes.', role: 'reviewer', selection };
  assert.equal((await run('SendChatMessage', review, task.revision)).outcome, 'applied');
  await second;

  const [assistant, reviewer] = requests;
  assert.equal(assistant.permissionPolicy, 'allow-all');
  assert.equal(assistant.readOnly, false);
  assert.equal(reviewer.permissionPolicy, 'ask');
  assert.equal(reviewer.readOnly, true);
  // Allow all reaches the review only as the project whose installed packages it may read. A
  // policy changed later counts at the next ask.
  assert.equal(assistant.dependencyRoot, undefined);
  const root = reviewer.dependencyRoot?.();
  assert.ok(root && existsSync(join(root, 'net.mjs')));
  assert.notEqual(root, reviewer.scratch.directory);
  for (const [permissionPolicy, open] of [
    ['allow-edits', false],
    ['ask', false],
    ['allow-all', true],
  ] as const) {
    assert.equal(
      (await run('ConfigureChatThread', { permissionPolicy }, task.revision)).outcome,
      'applied',
    );
    assert.equal(reviewer.dependencyRoot?.(), open ? root : null, permissionPolicy);
  }
  assert.equal(reviewer.session, null);
  // Only the builder's session is resumed, so the other two open no saved session.
  assert.equal(assistant.resumable, true);
  assert.equal(reviewer.resumable, false);
  assert.match(reviewer.systemContext, /ordered by severity/);
  assert.match(reviewer.systemContext, /Do not edit/);
  assert.match(reviewer.systemContext, /^net\.mjs \+1 -0$/m);
  assert.match(reviewer.systemContext, /^\+\/\/ reviewed$/m);
  const thread = await read();
  assert.equal(thread.thread.permissionPolicy, 'allow-all');
  assert.equal(thread.thread.sessions.length, 1);
  assert.equal(thread.turns.at(-1)?.role, 'reviewer');

  // Ask: a read-only side question with the thread brief, posted as a turn with the ask role.
  // The thread keeps its own pick and its builder session.
  const asked = turnReaches(controller, 'done');
  const question = {
    family: 'openai',
    model: 'fixture-model',
    effort: 'high',
    question: 'How does it round?',
  };
  assert.equal((await run('AskChatFamily', question, task.revision)).outcome, 'applied');
  await asked;
  const side = requests[2];
  assert.equal(side.role, 'ask');
  assert.equal(side.selection.effort, 'high');
  assert.equal(side.readOnly, true);
  assert.equal(side.permissionPolicy, 'ask');
  assert.equal(side.session, null);
  assert.equal(side.resumable, false);
  assert.match(side.systemContext, /answering a side question/);
  assert.match(side.prompt, /^Side question to OpenAI about this thread\./);
  assert.match(side.prompt, /^Person \[instruction\]:\nChange net\.mjs\.$/m);
  assert.ok(
    side.prompt.includes(
      `OpenAI, builder (fixture-model), turn ${thread.turns[0].id} [conclusion; the copy changed after this reply]:\n> Changed net.mjs.`,
    ),
  );
  assert.ok(
    side.prompt.includes(
      `OpenAI, reviewer (fixture-model), turn ${thread.turns[1].id} [conclusion; the copy is unchanged since]:\n> One finding.`,
    ),
  );
  assert.match(side.prompt, /^- net\.mjs \+1 -0$/m);
  assert.match(side.prompt, /Side question from the person:\nHow does it round\?$/);
  const after = await read();
  assert.equal(after.turns.at(-1)?.role, 'ask');
  assert.deepEqual(after.messages.at(-1)?.author, {
    kind: 'assistant',
    turnId: after.turns.at(-1)?.id,
    family: 'openai',
    model: 'fixture-model',
    role: 'ask',
    effort: question.effort,
  });
  assert.deepEqual(after.thread.selection, selection);
  assert.deepEqual(after.thread.sessions, thread.thread.sessions);
});

// The edit grant is kept. An ask with no tool call and an ask during a review stay with their turn.
// An ask that names its kind before its tool starts is kept by that kind.
test('allow for this thread records the tool kind for later assistant turns and nothing else', {
  timeout: 30000,
}, async (t) => {
  const { controller, adapter, task, run, send, read } = await open(
    t,
    editingAdapter(['edit', null, 'command', { first: 'command' }]),
  );
  const allow = async (sent: () => Promise<CommandResult>) => {
    const parked = turnReaches(controller, 'waiting-permission');
    const done = turnReaches(controller, 'done');
    await sent();
    const turn = await parked;
    const answer = { turnId: turn.id, requestId: 'edit-1', choice: 'allow-thread' };
    assert.equal((await run('ResolveChatPermission', answer, 0)).outcome, 'applied');
    await done;
  };
  await allow(() => send('Fix the rounding.'));
  await allow(() => send('Run the build.'));
  const review = { text: 'Review it.', role: 'reviewer', selection };
  await allow(() => run('SendChatMessage', review, task.revision));
  assert.deepEqual((await read()).thread.grants, [{ kind: 'edit', route: 'openai' }]);
  await allow(() => send('Now the totals.'));
  assert.deepEqual((await read()).thread.grants, [
    { kind: 'edit', route: 'openai' },
    { kind: 'command', route: 'openai' },
  ]);
  // The person's answer comes back from the adapter without a source, and the thread names them.
  assert.ok(
    agentEvents(controller).every(
      (event) => event.type !== 'permission.resolved' || event.answeredBy === 'person',
    ),
  );

  const last = turnReaches(controller, 'done');
  await send('Then the docs.');
  await last;
  assert.deepEqual(
    adapter.requests.map((request) => request.permissionGrants),
    [[], ['edit'], [], ['edit'], ['edit', 'command']],
  );
});

// Claim: a grant given while one provider ran never answers for the turn that follows a revoke.
// After Ask each time, after the next provider's sign-out, even one in the same tick as the send,
// and on a provider that was never allowed anything, the incoming turn's ask waits for the person
// or the turn never starts. An ask that brings its own reason keeps it, and a grant list saved
// before 1.0.0 answers nothing.
test('a revoke between the outgoing and the incoming turn leaves the incoming turn nothing the person did not allow', {
  timeout: 30000,
}, async (t) => {
  const allowedElsewhere =
    'Asked because you allowed commands on Anthropic. Each provider and sign-in asks for itself.';
  const outside = 'Asked because the command runs outside the scratch copy.';
  const rows: {
    between: 'ask each time' | 'sign out' | 'same tick' | 'nothing';
    next: 'anthropic' | 'openai';
    own?: string;
    reason?: string;
  }[] = [
    { between: 'ask each time', next: 'anthropic' },
    { between: 'sign out', next: 'openai' },
    { between: 'same tick', next: 'openai' },
    { between: 'nothing', next: 'openai', reason: allowedElsewhere },
    { between: 'nothing', next: 'openai', own: outside, reason: outside },
  ];
  for (const row of rows) {
    const on = grantThread(t, 2, row.own ? { reason: row.own } : undefined);
    // The outgoing turn: the person allows commands for the thread while Anthropic runs.
    await on.allow(await on.asks('Run the build.', 'anthropic'), 'allow-thread');
    assert.deepEqual(on.read().thread.grants, [{ kind: 'command', route: 'anthropic' }]);
    if (row.between === 'ask each time')
      on.store.transaction(() =>
        on.service.configure({ taskId: on.taskId, permissionPolicy: 'ask' }),
      );
    if (row.between === 'sign out') {
      on.signedOut.add('openai');
      const moved = on.store.transaction(() =>
        on.service.handoff({ taskId: on.taskId, selection: on.pick('openai'), reason: 'manual' }),
      );
      assert.deepEqual(
        [moved.outcome, (moved as { reason?: string }).reason, (moved as { next?: string }).next],
        [
          'blocked',
          'provider-signed-out',
          'OpenAI is signed out of CrewKite. Press Connect on its card in Settings, or pick another provider.',
        ],
        row.between,
      );
      assert.equal(on.send('Run it again.', on.pick('openai')).outcome, 'blocked', row.between);
      assert.equal(on.adapters.openai.requests.length, 0, row.between);
      assert.equal(on.read().thread.selection?.family, 'anthropic', row.between);
      continue;
    }
    if (row.between === 'same tick') {
      // The send is admitted, then the sign-out lands before the launch's last check.
      const failed = turnReaches(on, 'failed');
      assert.equal(on.send('Run it again.', on.pick('openai')).outcome, 'applied');
      on.signedOut.add('openai');
      await failed;
      assert.equal(on.adapters.openai.requests.length, 0, row.between);
      continue;
    }
    // A grant list saved before 1.0.0 carries no route, so nothing reads it.
    on.store.db
      .prepare(
        `UPDATE chat_threads SET body=json_set(body,'$.permissionGrants',json('["command"]')) WHERE task_id=?`,
      )
      .run(on.taskId);
    const incoming = await on.asks('Run it again.', row.next);
    assert.deepEqual(on.adapters[row.next].requests.at(-1)?.permissionGrants, [], row.between);
    const ask = agentEvents(on).find(
      (event) => event.type === 'permission.requested' && event.turnId === incoming.id,
    );
    assert.equal(
      ask?.type === 'permission.requested' ? ask.reason : undefined,
      row.reason,
      row.own ?? row.between,
    );
    await on.allow(incoming, 'allow-once');
    assert.deepEqual(on.answeredBy(incoming.id), ['person'], row.between);
  }
});

// Claim: a grant stays with the sign-in it was given under. It answers again when the thread
// comes back to that provider, never on another provider or on an API connection of the same
// family. Signing a route out takes back that route's grants and no other. An answer given in a
// turn that outlived its sign-in applies to that one ask, even after a new Connect.
test('a grant answers again only on the provider and sign-in it was given on', {
  timeout: 30000,
}, async (t) => {
  const on = grantThread(t, 7, undefined, ['command', 'command', null, 'command', 'command']);
  // What the adapter heard for each ask of one turn.
  const choices = (turnId: string) =>
    agentEvents(on).flatMap((event) =>
      event.type === 'permission.resolved' && event.turnId === turnId ? [event.choice] : [],
    );
  // The person signs OpenAI out while its ask waits, then answers it, before and after Connect.
  // The third ask has no kind. None of them is kept, and the adapter hears allow once.
  for (const connectFirst of [false, true, true]) {
    const late = await on.asks('Run the tests.', 'openai');
    on.signedOut.add('openai');
    on.store.transaction(() => on.service.dropGrants('openai'));
    if (connectFirst) on.signedOut.delete('openai');
    await on.allow(late, 'allow-thread');
    assert.deepEqual(on.answeredBy(late.id), ['person']);
    assert.deepEqual(choices(late.id), ['allow-once']);
    assert.deepEqual(on.read().thread.grants ?? [], []);
    on.signedOut.delete('openai');
  }

  // A drop marks only its own route. An Anthropic ask waiting through OpenAI's drop is kept.
  const build = await on.asks('Run the build.', 'anthropic');
  on.store.transaction(() => on.service.dropGrants('openai'));
  await on.allow(build, 'allow-thread');
  // A sign-out and a Connect before the launch leave the turn on the new sign-in, so its answer
  // is kept.
  const parked = turnReaches(on, 'waiting-permission');
  assert.equal(on.send('Run it on OpenAI.', on.pick('openai')).outcome, 'applied');
  on.signedOut.add('openai');
  on.store.transaction(() => on.service.dropGrants('openai'));
  on.signedOut.delete('openai');
  await on.allow(await parked, 'allow-thread');
  assert.deepEqual(on.read().thread.grants, [
    { kind: 'command', route: 'anthropic' },
    { kind: 'command', route: 'openai' },
  ]);
  // Back on Anthropic, its own grant answers without the person.
  const back = turnReaches(on, 'done');
  assert.equal(on.send('Run it once more.', on.pick('anthropic')).outcome, 'applied');
  const answered = await back;
  assert.deepEqual(on.answeredBy(answered.id), ['thread-grant']);
  assert.deepEqual(on.adapters.anthropic.requests.at(-1)?.permissionGrants, ['command']);

  // Signing Anthropic out takes back what it was allowed. OpenAI keeps its own.
  on.store.transaction(() => on.service.dropGrants('anthropic'));
  assert.deepEqual(on.read().thread.grants, [{ kind: 'command', route: 'openai' }]);
  await on.allow(await on.asks('After the new sign-in.', 'anthropic'), 'allow-thread');

  // An API connection on Anthropic is another account, so the subscription's grant stays out.
  const connectionId = 'con_01KA0000000000000000000007';
  assignConnection(
    on.store,
    on.taskId,
    'thread',
    apiConnection(connectionId, 'anthropic', on.clock.now()),
  );
  const connected = await on.asks('Run it on the API.', 'anthropic');
  assert.equal(connected.connectionId, connectionId);
  assert.deepEqual(on.adapters.anthropic.requests.at(-1)?.permissionGrants, []);
  await on.allow(connected, 'allow-thread');
  assert.deepEqual(on.read().thread.grants, [
    { kind: 'command', route: 'openai' },
    { kind: 'command', route: 'anthropic' },
    { kind: 'command', route: connectionId },
  ]);

  // The connection answers to its own state. With the Anthropic subscription signed out, a move
  // back from OpenAI still lands on the connection, and its grant still answers there.
  const away = turnReaches(on, 'done');
  assert.equal(on.send('Run it on OpenAI again.', on.pick('openai')).outcome, 'applied');
  await away;
  const move = () =>
    on.store.transaction(() =>
      on.service.handoff({ taskId: on.taskId, selection: on.pick('anthropic'), reason: 'manual' }),
    );
  // A connection that is not ready refuses the move before the thread moves.
  const ready = on.store.connection(connectionId) as Connection;
  const put = (value: Connection) =>
    on.store.transaction(() => on.store.putConnection(value, on.clock.now()));
  put({ ...ready, readiness: 'needs-attention' });
  const refused = move() as { outcome: string; reason?: string };
  assert.deepEqual([refused.outcome, refused.reason], ['blocked', 'provider-not-ready']);
  assert.equal(on.read().thread.selection?.family, 'openai');
  put(ready);
  on.signedOut.add('anthropic');
  assert.equal(move().outcome, 'applied');
  const kept = turnReaches(on, 'done');
  assert.equal(on.send('Run it on the API once more.', on.pick('anthropic')).outcome, 'applied');
  assert.deepEqual(on.answeredBy((await kept).id), ['thread-grant']);
  on.signedOut.delete('anthropic');

  // A Disconnect takes back the connection's grant, so the next turn there asks. A check that
  // finds another mode while it waits does the same. An answer given after a ready proof since is
  // still not kept, since that turn ran on the sign-in before.
  on.store.transaction(() => on.service.dropGrants(connectionId));
  const after = await on.asks('Run it on the API again.', 'anthropic');
  const connection = on.store.connection(connectionId) as Connection;
  const proven = (readiness: Connection['readiness']) =>
    on.store.transaction(() =>
      on.store.putConnection({ ...connection, readiness }, on.clock.now()),
    );
  proven('needs-attention');
  on.store.transaction(() => on.service.dropGrants(connectionId));
  proven('ready');
  await on.allow(after, 'allow-thread');
  assert.deepEqual(choices(after.id), ['allow-once']);
  assert.deepEqual(on.read().thread.grants, [
    { kind: 'command', route: 'openai' },
    { kind: 'command', route: 'anthropic' },
  ]);

  // A connection assigned to one role answers to its own state for that role too.
  on.store.transaction(() => {
    on.store.deleteConnectionAssignments(on.taskId, 'thread');
    on.store.putConnectionAssignment(
      { taskId: on.taskId, role: 'reviewer', family: 'anthropic', connectionId },
      on.clock.now(),
    );
  });
  on.signedOut.add('anthropic');
  const reviewing = turnReaches(on, 'waiting-permission');
  const review = act(on.store, (effects) =>
    on.service.sendMessage(
      {
        taskId: on.taskId,
        text: 'Review it on the API.',
        role: 'reviewer',
        attachments: [],
        files: [],
        selection: on.pick('anthropic'),
      },
      effects,
    ),
  );
  assert.equal(review.outcome, 'applied');
  const reviewed = await reviewing;
  assert.equal(reviewed.connectionId, connectionId);
  await on.allow(reviewed, 'allow-once');
});

// Claim: /i-compact drops every saved session and deletes nothing from the thread (ADR 0068).
// Until a provider whose session it dropped finishes a turn here again, each brief it gets leaves
// out the replies the copy moved past and keeps the person's messages and the reply that still
// matches: a side question, the next turn in a new session, the one after a turn that failed, and a
// handoff to it. A provider that held no session at the compact gets every reply, and a reply on
// Local is dated like any other, or reads as not recorded when listing the copy passed its time
// budget. A recipe's request keeps its recipe tag. No turn runs for the command, and a thread with
// no saved session refuses it.
test('a Grok thread keeps its conversation over a new session and is never told of thread tools', async (t) => {
  const grok = createScriptedChatAdapter({
    family: 'xai',
    turns: ['One.', 'Two.', 'Three.', 'Four.', 'Five.'].map(textReply),
  });
  const google = createScriptedChatAdapter({ family: 'google', turns: [textReply('Looked.')] });
  const on = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['xai', grok],
      ['google', google],
    ]),
  });
  const say = async (text: string, choice: ChatModelSelection) => {
    const done = turnReaches(on, 'done');
    on.send(text, choice);
    await done;
  };
  const other = { ...pick('xai'), model: 'xai-model-2' };
  await say('Add a total.', pick('xai'));
  await say('And the tax.', pick('xai'));
  const [first, resumed] = grok.requests;
  assert.equal(first.session, null);
  assert.ok(resumed.session);
  // A resumed session skips the instructions, so the writing rules travel with the message.
  assert.notEqual(resumed.prompt, 'And the tax.');
  assert.equal(stripTurnNotes(resumed.prompt), 'And the tax.');

  // Another model and a compact each start a new session, and it reads the thread so far.
  await say('Try the other model.', other);
  assert.equal(grok.requests[2].session, null);
  assert.match(grok.requests[2].prompt, /Reason: model changed in the composer\.$/m);
  assert.match(grok.requests[2].prompt, /^Person \[instruction\]:\nAdd a total\.$/m);
  on.store.transaction(() => on.service.compact({ taskId: on.taskId }));
  await say('Round it.', other);
  assert.equal(grok.requests[3].session, null);
  assert.match(grok.requests[3].prompt, /^Person \[instruction\]:\nTry the other model\.$/m);

  // Back from another provider, the session resumes and hears only what it missed.
  await say('Have a look.', pick('google'));
  await say('Go on.', other);
  assert.ok(grok.requests[4].session);
  assert.match(grok.requests[4].prompt, /^Person \[instruction\]:\nHave a look\.$/m);
  assert.doesNotMatch(grok.requests[4].prompt, /Round it\./);

  // Google gets the thread tools. Grok gets none, so nothing it reads names them.
  assert.match(google.requests[0].prompt, /Thread tools are available/);
  for (const request of grok.requests) {
    assert.equal((request as unknown as ChatTurnRequest).threadTools, false);
    assert.doesNotMatch(request.prompt, /thread_turn/);
  }
  assert.ok(on.read().messages.every((message) => !message.text.includes('Thread tools')));
});

test('/i-compact starts the next turn on the same provider in a new session from the brief and deletes nothing from the thread', {
  timeout: 30000,
}, async (t) => {
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      textReply('One.'),
      [
        {
          kind: 'tool',
          callId: 'w',
          toolKind: 'edit',
          title: 'Edit',
          write: { path: 'two.txt', content: '2\n' },
        },
        { kind: 'text', itemId: 'r', chunks: ['Two.'] },
      ],
      textReply('Asked.'),
      [
        {
          kind: 'fail',
          stopReason: 'error',
          failure: chatFailure({ stage: 'stream', kind: 'internal', message: 'Broke.' }),
        },
      ],
      textReply('Four.'),
      textReply('Back.'),
      textReply('Again.'),
    ],
  });
  const anthropic = createScriptedChatAdapter({
    family: 'anthropic',
    turns: [textReply('Looked.'), textReply('Handed.'), textReply('No plan is needed.')],
  });
  const local = createScriptedChatAdapter({
    family: 'local',
    turns: [textReply('Local here.'), textReply('Slow.')],
  });
  // While `slow` is set, each reading of the clock moves it past the copy listing's budget.
  const clock = createTestClock();
  let slow = false;
  const on = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['anthropic', anthropic],
      ['local', local],
    ]),
    now: () => (slow ? clock.advance(300) : clock.now()),
  });
  const compact = () => on.store.transaction(() => on.service.compact({ taskId: on.taskId }));
  const pick = (family: ChatFamily) =>
    on.store.transaction(() =>
      on.service.configure({
        taskId: on.taskId,
        selection:
          family === 'openai' ? selection : { family, model: `${family}-model`, effort: 'default' },
      }),
    );
  const say = async (text: string, family?: ChatFamily, state: ChatTurn['state'] = 'done') => {
    if (family) pick(family);
    const done = turnReaches(on, state);
    on.send(text, family ? null : undefined);
    return done;
  };
  assert.equal(compact().reason, 'nothing-to-compact');
  // The thread runs a recipe, and its saved version moves on after the run started.
  const now = createTestClock().now();
  const recipeId = recipeRun(on.store, on.taskId, now, {
    crew: {
      name: 'Solo',
      members: [
        { role: 'builder', selection },
        { role: 'orchestrator', selection },
      ],
    },
  });
  on.store.transaction(() =>
    on.store.putRecipe({
      id: recipeId,
      projectId: (on.store.get('task', on.taskId) as Task).projectId,
      path: '.crewkite/recipes/graph.json',
      version: 2,
      versionHash: 'b'.repeat(64),
      updatedAt: now,
    }),
  );
  const first = turnReaches(on, 'done');
  on.send('First.');
  assert.equal(compact().reason, 'turn-running');
  await first;
  await say('Have a look.', 'anthropic');
  await say('Second.', 'openai');
  assert.ok(openai.requests[1]?.session, 'the second OpenAI turn resumed the session');
  assert.deepEqual(
    on
      .read()
      .thread.sessions.map((value) => value.family)
      .sort(),
    ['anthropic', 'openai'],
  );
  const before = on.read().messages;
  const turns = on.read().turns.length;

  assert.equal(compact().outcome, 'applied');
  const after = on.read();
  assert.deepEqual(after.thread.sessions, []);
  assert.equal(after.turns.length, turns);
  assert.deepEqual(after.messages.slice(0, -1), before);
  assert.equal(
    after.messages.at(-1)?.text,
    'Dropped the saved OpenAI and Anthropic sessions. Their next turns start from a brief that leaves out replies that may no longer match the copy.',
  );
  assert.equal(compact().reason, 'nothing-to-compact');
  const [one, looked] = after.turns;
  const left = `Left out 2 earlier replies whose copy changed, was not recorded or was a plan slice's own: ${one.id}, ${looked.id}.`;

  // A side question gets the compact brief too, and its answer ends no compact.
  const asked = next(
    on,
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).role === 'ask' &&
      (event.payload as ChatTurn).state === 'done',
  );
  act(on.store, (effects) =>
    on.service.ask(
      { taskId: on.taskId, family: 'openai', model: selection.model, question: 'What changed?' },
      effects,
    ),
  );
  await asked;
  const side = openai.requests[2]?.prompt ?? '';
  assert.ok(side.includes(left));
  assert.match(side, /\[conclusion; the copy is unchanged since\]:\n> Two\.$/m);
  assert.ok(
    side.includes(
      'Person, from recipe Graph version 1 [recipe; the saved recipe is now version 2]:\nFirst.',
    ),
  );
  assert.doesNotMatch(side, /^> (One|Looked)\.$/m);

  // A turn that fails saves no session, so the next one still opens from the compact brief.
  await say('Third.', undefined, 'failed');
  await say('Fourth.');
  const opening =
    /^This thread continues on OpenAI in a new session\. Reason: the person compacted the thread\.$/m;
  assert.match(openai.requests[3]?.prompt ?? '', opening);
  const request = openai.requests[4];
  assert.equal(request?.session, null);
  const brief = request?.prompt ?? '';
  assert.match(brief, opening);
  assert.ok(
    brief.includes(
      'Person, from recipe Graph version 1 [recipe; the saved recipe is now version 2]:\nFirst.',
    ),
  );
  for (const text of ['Have a look.', 'Second.', 'Third.'])
    assert.ok(brief.includes(`Person [instruction]:\n${text}`), text);
  assert.match(brief, /\[conclusion; the copy is unchanged since\]:\n> Two\.$/m);
  assert.doesNotMatch(brief, /^> (One|Looked)\.$/m);
  assert.ok(brief.includes(left));

  // Anthropic has not run since the compact, so the handoff to it leaves the same replies out.
  await say('Your turn.', 'anthropic');
  const handoff = anthropic.requests[1]?.prompt ?? '';
  assert.equal(anthropic.requests[1]?.session, null);
  assert.match(handoff, /^> Two\.$/m);
  assert.doesNotMatch(handoff, /^> (One|Looked)\.$/m);

  // Local held no session, so the compact leaves its brief whole.
  await say('Over to Local.', 'local');
  const whole = local.requests[0]?.prompt ?? '';
  assert.match(whole, /^> One\.$/m);
  assert.match(whole, /^> Looked\.$/m);
  assert.doesNotMatch(whole, /^Left out/m);
  // The next Local reply settles while listing the copy runs past its budget.
  slow = true;
  await say('Again, Local.', 'local');
  slow = false;

  // OpenAI resumes the session its fourth turn saved and hears the turns since, each dated.
  await say('Back to you.', 'openai');
  const delta = openai.requests[5]?.prompt ?? '';
  assert.ok(openai.requests[5]?.session);
  const [handed, onLocal, late] = on.read().turns.slice(-4);
  for (const [heading, reply, words] of [
    [`Anthropic, builder (anthropic-model), turn ${handed.id}`, 'Handed.', 'is unchanged since'],
    [`Local, builder (local-model), turn ${onLocal.id}`, 'Local here.', 'is unchanged since'],
    [`Local, builder (local-model), turn ${late.id}`, 'Slow.', 'it saw was not recorded'],
  ])
    assert.ok(delta.includes(`${heading} [conclusion; the copy ${words}]:\n> ${reply}`), reply);

  // After a second compact, a rerun and then a plan each open from the compact brief, so neither
  // reads the reply whose copy was not recorded as a fact about the copy.
  assert.equal(compact().outcome, 'applied');
  const stale = new RegExp(`^Left out \\d+ earlier replies[^\n]*${late.id}`, 'm');
  const again = settles(on);
  act(on.store, (effects) =>
    on.service.retryTurn(
      { taskId: on.taskId, turnId: on.read().turns.at(-1)?.id as string, mode: 'regenerate' },
      effects,
    ),
  );
  await again;
  const rerun = openai.requests[6]?.prompt ?? '';
  assert.match(rerun, /^This message runs again on OpenAI in a new session\./m);
  assert.match(rerun, stale);
  assert.doesNotMatch(rerun, /^> Slow\.$/m);
  on.store.transaction(() =>
    on.service.configure({
      taskId: on.taskId,
      crew: {
        name: 'Plan crew',
        members: [
          { role: 'builder', selection },
          {
            role: 'orchestrator',
            selection: { family: 'anthropic', model: 'anthropic-model', effort: 'default' },
          },
        ],
      },
      flightMode: 'glide',
    }),
  );
  const planned = settles(on);
  on.send('Plan the rest.', selection);
  await planned;
  const plan = anthropic.requests[2];
  assert.equal(plan?.role, 'orchestrator');
  assert.match(plan?.prompt ?? '', stale);
  assert.match(
    plan?.prompt ?? '',
    /^You are the orchestrator of this thread\. The conversation below holds the earlier plans\. It leaves out the replies it names first, since the person compacted the thread\./m,
  );
  assert.doesNotMatch(plan?.prompt ?? '', /^> Slow\.$/m);
});

test('accept commits the scratch edit on the base as a new branch and leaves the checkout alone', {
  timeout: 30000,
}, async (t) => {
  const { controller, adapter, task, run, send, read, source } = await chat(t, [
    [{ kind: 'text', itemId: 'reply', chunks: ['Edited.'] }],
  ]);
  const repo = (...args: string[]) => git(source.directory, args).toString('utf8').trim();
  const identity = {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-10-15T18:00:00Z',
  };
  // Commit a tree on main without touching the checkout or the index.
  const advance = (tree: string) =>
    repo(
      'update-ref',
      'refs/heads/main',
      git(source.directory, ['commit-tree', tree, '-p', 'HEAD'], 'move\n', identity)
        .toString()
        .trim(),
    );
  // The base holds a link that stays inside and a submodule the copy skips.
  const blob = git(source.directory, ['hash-object', '-w', '--stdin'], 'net.mjs').toString().trim();
  const vendor = git(source.directory, ['mktree'], `160000 commit ${'c'.repeat(40)}\tlib\n`)
    .toString()
    .trim();
  advance(
    git(
      source.directory,
      ['mktree'],
      `${repo('ls-tree', 'HEAD')}\n120000 blob ${blob}\tNOTES.md\n040000 tree ${vendor}\tvendor\n`,
    )
      .toString()
      .trim(),
  );
  const done = turnReaches(controller, 'done');
  await send('Fix the rounding.');
  await done;
  const pinned = () => repo('rev-parse', threadBaseRef(task.id));
  const started = await read();
  assert.deepEqual(started.thread.skipped, [{ path: 'vendor/lib', reason: 'submodule' }]);
  assert.equal(started.thread.skippedTotal, 1);
  const skippedLine =
    'The scratch copy skipped 1 entry it cannot hold, such as submodules and links that lead outside. Changes lists them.';
  assert.equal(started.messages.filter((message) => message.text === skippedLine).length, 1);
  assert.equal(pinned(), started.thread.base);
  const scratch = adapter.requests[0].scratch.directory;
  // The edit goes through the link. The file under the skipped submodule is never accepted.
  appendFileSync(join(scratch, 'NOTES.md'), '// accepted\n');
  mkdirSync(join(scratch, 'vendor', 'lib'), { recursive: true });
  writeFileSync(join(scratch, 'vendor', 'lib', 'extra.txt'), 'local only\n');
  const checkout = () => [
    repo('rev-parse', 'HEAD'),
    repo('symbolic-ref', 'HEAD'),
    repo('status', '--porcelain=v1', '--untracked-files=all'),
  ];
  const before = checkout();
  const base = before[0];
  const branch = 'refs/heads/feat/fix-rounding';
  const accept = () => run('AcceptChatChanges', { branch: 'feat/fix-rounding' }, task.revision);

  const result = await accept();
  assert.equal(result.outcome, 'applied');
  const commit = repo('rev-parse', branch);
  assert.deepEqual(result.data, {
    kind: 'chat-acceptance',
    branch: 'feat/fix-rounding',
    commit,
    fileCount: 1,
  });
  assert.equal(repo('rev-parse', `${branch}^`), base);
  assert.equal(repo('rev-list', '--count', `${base}..${branch}`), '1');
  assert.equal(repo('diff', '--name-only', base, branch), 'net.mjs');
  assert.match(repo('show', `${branch}:net.mjs`), /\/\/ accepted$/);
  assert.equal(
    repo('ls-tree', '-r', branch, 'NOTES.md', 'vendor'),
    repo('ls-tree', '-r', base, 'NOTES.md', 'vendor'),
  );
  assert.equal(
    repo('log', '-1', '--format=%s|%an <%ae>', branch),
    // The title's plain first word goes to lower case, as the Changes tab suggests it.
    'feat: add netMinor(subtotalMinor, discountMinor)|Fixture owner <owner@example.invalid>',
  );
  assert.deepEqual(checkout(), before);
  assert.equal(pinned(), commit);
  const thread = await read();
  assert.equal(thread.thread.lastAcceptance?.commit, commit);
  assert.equal(thread.messages.at(-1)?.text, 'Accepted 1 file to branch feat/fix-rounding.');

  assert.equal((await accept()).reason, 'branch-exists');
  assert.equal(repo('rev-parse', branch), commit);

  // The push runs outside the command transaction and still journals the thread. Fetches name a
  // github.com repository and pushes go to a local bare one, so no network is used.
  const remote = join(source.directory, '..', 'remote.git');
  git(source.directory, ['init', '--quiet', '--bare', remote]);
  repo('remote', 'add', 'origin', 'git@github.com:crew-kite/demo-shop.git');
  repo('remote', 'set-url', '--push', 'origin', remote);
  const pushed = await run(
    'PushChatBranch',
    { branch: 'feat/fix-rounding', commit, confirmed: true },
    task.revision,
  );
  assert.equal(pushed.outcome, 'applied');
  assert.equal(git(remote, ['rev-parse', branch]).toString('utf8').trim(), commit);
  const after = await read();
  assert.equal(after.thread.lastPush?.commit, commit);
  assert.equal(after.messages.at(-1)?.text, 'Pushed feat/fix-rounding to origin.');

  // The base advanced to the accepted commit, so Changes is empty and the next Accept stacks on it.
  // Every read loads the thread record from the store, so a restarted controller sees the same base.
  assert.equal(after.thread.base, commit);
  const changes = await run('ReadChatChanges', {});
  assert.deepEqual(
    { ...(changes.data as object), listing: null },
    {
      kind: 'chat-changes',
      taskId: task.id,
      base: commit,
      files: [],
      total: 0,
      next: null,
      listing: null,
    },
  );
  // HEAD moves on. Accept still starts from the thread's base and leaves HEAD where it is.
  advance(repo('rev-parse', 'HEAD^{tree}'));
  const moved = checkout();
  appendFileSync(join(scratch, 'net.mjs'), '// second\n');
  const second = await run('AcceptChatChanges', { branch: 'feat/second' }, task.revision);
  const note = `The branch starts at this thread's base commit ${commit.slice(0, 7)}. HEAD stays where it is.`;
  assert.deepEqual([second.outcome, second.next], ['applied', note]);
  const stacked = repo('rev-parse', 'refs/heads/feat/second');
  assert.equal(repo('rev-parse', 'refs/heads/feat/second^'), commit);
  assert.equal(repo('diff', '--name-only', commit, stacked), 'net.mjs');
  assert.deepEqual(checkout(), moved);
  const last = await read();
  assert.equal(last.thread.base, stacked);
  assert.equal(pinned(), stacked);
  assert.equal(last.messages.at(-1)?.text, `Accepted 1 file to branch feat/second. ${note}`);
  // Thread delete removes the ref and nothing else.
  deleteThreadRefs(source.directory, [task.id]);
  assert.equal(repo('for-each-ref', 'refs/crewkite/'), '');
  assert.deepEqual(checkout(), moved);
});

test('accept, discard and a dependency preparation are refused while a turn is running', {
  timeout: 30000,
}, async (t) => {
  const { controller, task, run, send } = await chat(t, [
    [{ kind: 'text', itemId: 'reply', chunks: ['Working'], complete: false }, { kind: 'wait' }],
  ]);
  const streaming = next(
    controller,
    (event) => event.type === 'agent.event' && event.payload.type === 'text.delta',
  );
  await send('Fix the rounding.');
  await streaming;

  const result = await run('AcceptChatChanges', { branch: 'crewkite/fix-rounding' }, task.revision);
  assert.deepEqual([result.outcome, result.reason], ['blocked', 'turn-running']);
  const discard = await run('DiscardChatChange', { path: 'net.mjs' }, task.revision);
  assert.deepEqual([discard.outcome, discard.reason], ['blocked', 'turn-running']);
  // Preparing would remove the copy's node_modules under the turn.
  const prepare = await run(
    'PrepareDependencies',
    { scope: 'thread', scopeKey: task.id, consent: 'explicit' },
    task.revision,
  );
  assert.deepEqual([prepare.outcome, prepare.reason], ['blocked', 'thread-busy']);
});

test('discard restores, removes or recovers one path and refuses links and entries the copy never held', {
  timeout: 30000,
}, async (t) => {
  const { controller, adapter, task, run, send, read, source, command } = await chat(t, [
    [{ kind: 'text', itemId: 'reply', chunks: ['Edited.'] }],
  ]);
  const repo = (...args: string[]) => git(source.directory, args).toString('utf8').trim();
  // The base gains a link that stays inside and a submodule the copy skips.
  const blob = git(source.directory, ['hash-object', '-w', '--stdin'], 'net.mjs').toString().trim();
  const vendor = git(source.directory, ['mktree'], `160000 commit ${'c'.repeat(40)}\tlib\n`)
    .toString()
    .trim();
  const tree = git(
    source.directory,
    ['mktree'],
    `${repo('ls-tree', 'HEAD')}\n120000 blob ${blob}\tNOTES.md\n040000 tree ${vendor}\tvendor\n`,
  )
    .toString()
    .trim();
  const identity = {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-10-15T18:00:00Z',
  };
  repo(
    'update-ref',
    'refs/heads/main',
    git(source.directory, ['commit-tree', tree, '-p', 'HEAD'], 'link\n', identity)
      .toString()
      .trim(),
  );
  const done = turnReaches(controller, 'done');
  await send('Fix the rounding.');
  await done;
  const scratch = adapter.requests[0].scratch.directory;
  const outside = mkdtempSync(join(tmpdir(), 'crewkite-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const committed = (path: string) => git(source.directory, ['show', `HEAD:${path}`]);
  appendFileSync(join(scratch, 'net.mjs'), '// changed\n');
  appendFileSync(join(scratch, 'sentinels/executable.sh'), '# changed\n');
  chmodSync(join(scratch, 'sentinels/executable.sh'), 0o644);
  mkdirSync(join(scratch, 'notes/new'), { recursive: true });
  writeFileSync(join(scratch, 'notes/new/added.txt'), 'added\n');
  rmSync(join(scratch, 'index.html'));
  const discard = (path: string) => run('DiscardChatChange', { path }, task.revision);
  const changed = async () =>
    ((await run('ReadChatChanges', {})).data as { files: { path: string }[] }).files.map(
      (file) => file.path,
    );
  assert.deepEqual(await changed(), [
    'index.html',
    'net.mjs',
    'notes/new/added.txt',
    'sentinels/executable.sh',
  ]);
  const listed = async (path: string) =>
    ((await run('ReadChatChanges', {})).data as { files: { path: string; patch: string }[] }).files
      .find((file) => file.path === path)
      ?.patch.split('\n')[0];
  const relinked = () => assert.equal(readlinkSync(join(scratch, 'NOTES.md')), 'net.mjs');
  const replaceLink = () => {
    rmSync(join(scratch, 'NOTES.md'));
    writeFileSync(join(scratch, 'NOTES.md'), 'a file now\n');
  };
  const rows: {
    path: string;
    reason?: string;
    line?: string;
    check?: () => void;
    before?: () => void;
    /** The first patch line Changes shows for the path before the discard. */
    listed?: string;
    /** Accept to this branch first. It takes the link from the base. */
    accept?: string;
    /** The receipt commit fails after the restore, and the same key runs again. */
    crash?: boolean;
  }[] = [
    {
      path: 'sentinels/executable.sh',
      line: 'Discarded the changes to sentinels/executable.sh. It matches the base commit',
      check: () => {
        assert.deepEqual(
          readFileSync(join(scratch, 'sentinels/executable.sh')),
          committed('sentinels/executable.sh'),
        );
        assertMode(join(scratch, 'sentinels/executable.sh'), 0o755);
      },
    },
    {
      path: 'notes/new/added.txt',
      line: 'Discarded notes/new/added.txt, a file added in this thread.',
      check: () => assert.equal(existsSync(join(scratch, 'notes')), false),
    },
    {
      path: 'index.html',
      line: 'Restored index.html from the base commit',
      check: () =>
        assert.deepEqual(readFileSync(join(scratch, 'index.html')), committed('index.html')),
    },
    { path: 'index.html', reason: 'not-changed' },
    {
      path: 'net.mjs',
      line: 'Discarded the changes to net.mjs. It matches the base commit',
      crash: true,
      check: () => assert.deepEqual(readFileSync(join(scratch, 'net.mjs')), committed('net.mjs')),
    },
    { path: 'NOTES.md', reason: 'not-changed' },
    {
      path: 'NOTES.md',
      before: replaceLink,
      listed: 'Link replaced',
      line: 'Restored the link NOTES.md from the base commit',
      check: relinked,
    },
    {
      path: 'NOTES.md',
      before: () => rmSync(join(scratch, 'NOTES.md')),
      listed: 'Link removed',
      line: 'Restored the link NOTES.md from the base commit',
      check: relinked,
    },
    {
      path: 'NOTES.md',
      before: () => {
        replaceLink();
        appendFileSync(join(scratch, 'net.mjs'), '// changed\n');
      },
      listed: 'Link replaced',
      accept: 'feat/link-replaced',
      line: 'Restored the link NOTES.md from the base commit',
      check: relinked,
    },
    {
      path: 'NOTES.md',
      before: () => {
        rmSync(join(scratch, 'NOTES.md'));
        appendFileSync(join(scratch, 'net.mjs'), '// changed\n');
      },
      listed: 'Link removed',
      accept: 'feat/link-removed',
      line: 'Restored the link NOTES.md from the base commit',
      check: relinked,
    },
    { path: 'vendor/lib', reason: 'skipped-path' },
    {
      path: 'vendor/lib/extra.txt',
      reason: 'skipped-path',
      before: () => {
        mkdirSync(join(scratch, 'vendor/lib'), { recursive: true });
        writeFileSync(join(scratch, 'vendor/lib/extra.txt'), 'local only\n');
      },
    },
    {
      path: 'linked.md',
      reason: 'link-path',
      before: () => symlinkSync('net.mjs', join(scratch, 'linked.md')),
    },
    {
      path: 'away/secret.txt',
      reason: 'outside-copy',
      before: () => {
        writeFileSync(join(outside, 'secret.txt'), 'keep\n');
        symlinkSync(outside, join(scratch, 'away'));
      },
    },
  ];
  for (const row of rows) {
    row.before?.();
    if (row.listed) assert.equal(await listed(row.path), row.listed, row.path);
    if (row.accept) {
      const accepted = await run('AcceptChatChanges', { branch: row.accept }, task.revision);
      assert.deepEqual(accepted.data, {
        kind: 'chat-acceptance',
        branch: row.accept,
        commit: repo('rev-parse', row.accept),
        fileCount: 1,
      });
      assert.equal(repo('ls-tree', row.accept, 'NOTES.md'), repo('ls-tree', 'HEAD', 'NOTES.md'));
      // The copy's version is still there, and Changes still says it will not be accepted.
      assert.equal(await listed(row.path), row.listed, row.accept);
    }
    let result: CommandResult;
    if (row.crash) {
      const once = command('DiscardChatChange', { taskId: task.id, path: row.path }, task.revision);
      const save = controller.store.saveReceipt;
      controller.store.saveReceipt = () => {
        throw new Error('Crash before the receipt commits.');
      };
      await assert.rejects(controller.execute(once, 'local-owner'), /Crash/);
      controller.store.saveReceipt = save;
      result = await controller.execute(once, 'local-owner');
      const lines = (await read()).messages.filter((message) =>
        message.text.startsWith(row.line ?? ''),
      );
      assert.equal(lines.length, 1, row.path);
    } else result = await discard(row.path);
    if (row.reason) {
      assert.deepEqual([result.outcome, result.reason], ['blocked', row.reason], row.path);
      continue;
    }
    assert.equal(result.outcome, 'applied', row.path);
    assert.ok((await read()).messages.at(-1)?.text.startsWith(row.line ?? ''), row.path);
    row.check?.();
    // Accept carries only what is left.
    if (row.path === 'index.html') assert.deepEqual(await changed(), ['net.mjs']);
  }
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'keep\n');
  assert.match(readFileSync(join(scratch, 'net.mjs'), 'utf8'), /\/\/ changed\n$/);
});

// Builder and fixer run on OpenAI, the reviewer on Anthropic, the challenger on Google. The crew
// has no fixer of its own, so the fix runs on the builder's pick. A limit row stops the first
// review on Anthropic; Local has the most allowance left, so the step reruns there.
test('the crew chain runs review, fix, second review and challenger, and stops where a step stops', async (t) => {
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const reply = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
  const build = (id: number, text = `Built part ${id}.`): ChatScriptStep[] => [
    ...writes(`part-${id}.mjs`, `export const part = ${id};\n`),
    ...reply(text),
  ];
  const limit = chatFailure({ stage: 'stream', kind: 'usage-limit', message: 'Limit.' });
  const limited: ChatScriptStep[] = [{ kind: 'fail', stopReason: 'limit', failure: limit }];
  const twoFindings = 'Rounding drops a cent in net.mjs.\nTotals skip tax.\nFindings: 2';
  const slice = (id: number, difficulty: string, depends: number[]) => ({
    id,
    title: `Part ${id}`,
    brief: `Do part ${id}.`,
    files: [`part-${id}.mjs`],
    depends,
    difficulty,
    readOnly: false,
    doneWhen: [],
  });
  const twoSlices = {
    planId: 'p1',
    goal: 'Fix the rounding.',
    slices: [slice(1, 'medium', []), slice(2, 'hard', [1])],
  };
  const planReply = (plan: object) =>
    reply(`Two parts.\n\n\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``);
  const cleanClose = {
    step: 'finished',
    retry: false,
    reviewRounds: 1,
    fixes: 0,
    reason: null,
    closing: 'plan',
    skipChallenge: false,
    reviewFindings: 0,
    challengeFindings: 0,
  } as const;
  const challenged = {
    step: 'finished',
    closing: 'challenge',
    reviewFindings: 0,
    challengeFindings: 0,
    retry: false,
    reason: null,
  } as const;
  const cases = [
    {
      name: 'findings 2 then 0',
      reviews: [reply(twoFindings), reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      turns: [
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['fixer', 'openai'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 2 review rounds, 1 fix. Challenge: 0 findings, no checks ran.',
      chain: { ...challenged, reviewRounds: 2, fixes: 1 },
    },
    {
      name: 'a failing check goes to the fixer as its message, then the chain goes on',
      reviews: [reply(twoFindings), reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      gate: true,
      turns: [
        ['assistant', 'openai'],
        ['fixer', 'openai'],
        ['reviewer', 'anthropic'],
        ['fixer', 'openai'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 2 review rounds, 2 fixes. Challenge: 0 findings. Checks: node gate.mjs (exit 1), node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
      chain: { ...challenged, reviewRounds: 2, fixes: 2 },
    },
    {
      name: 'a fixer that edits the check script makes the chain ask before the check runs',
      reviews: [reply(twoFindings), reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      gate: true,
      edit: true,
      challenges: [reply('Still short a cent.\nFindings: 1')],
      turns: [
        ['assistant', 'openai'],
        ['fixer', 'openai'],
        ['reviewer', 'anthropic'],
        ['fixer', 'openai'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 2 review rounds, 2 fixes. Challenge: 1 finding. Checks: node gate.mjs (exit 1), node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
      chain: { ...challenged, reviewRounds: 2, fixes: 2, challengeFindings: 1 },
    },
    {
      name: 'findings 0 at once',
      reviews: [reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      turns: [
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 1 review round, 0 fixes. Challenge: 0 findings, no checks ran.',
      chain: { ...challenged, reviewRounds: 1, fixes: 0 },
    },
    {
      name: 'a missing review count gets one retry and a malformed count stops the crew',
      reviews: [reply('Looks fine to me.'), reply('Findings: unknown')],
      autoHandoff: undefined,
      turns: [
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'anthropic'],
      ],
      line: 'Crew stopped: the review did not state its findings. Ask for a fix or review again.',
      chain: {
        step: 'stopped',
        retry: true,
        reviewRounds: 0,
        fixes: 0,
        reason: 'The review did not state its findings.',
      },
    },
    {
      name: 'limit with handoff on',
      reviews: [limited],
      autoHandoff: undefined,
      turns: [
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'local'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 1 review round, 0 fixes. Challenge: 0 findings, no checks ran.',
      chain: { ...challenged, reviewRounds: 1, fixes: 0 },
    },
    {
      name: 'limit with handoff off',
      reviews: [limited],
      autoHandoff: false,
      turns: [
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
      ],
      line: 'Crew stopped: Anthropic reached its usage limit.',
      chain: {
        step: 'stopped',
        reviewRounds: 0,
        fixes: 0,
        reason: 'Anthropic reached its usage limit.',
      },
    },
    {
      name: 'findings from the closing review and challenge go to one builder fix',
      plan: [planReply(twoSlices)],
      builds: [build(1), build(2), build(2, 'Addressed both reports.')],
      reviews: [reply('Findings: 0'), reply('Findings: 0'), reply(twoFindings)],
      challenges: [reply('Rounding starts too early.\nFindings: 1')],
      autoHandoff: undefined,
      turns: [
        ['orchestrator', 'openai'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
        ['fixer', 'openai'],
      ],
      line: 'Crew finished: 2 slices, 3 reviews, 1 fix. Final review: 2 findings. Challenge: 1 finding. Closing fixes: 1, no checks ran.',
      chain: { ...cleanClose, fixes: 1, reviewFindings: 2, challengeFindings: 1 },
      builderAt: 3,
      card: ['finished', 'done', 'done'],
    },
    {
      name: 'a slice stops after one correction still leaves the count unknown',
      plan: [planReply(twoSlices)],
      builds: [build(1)],
      reviews: [reply('No issue.'), reply('Findings: none')],
      autoHandoff: undefined,
      turns: [
        ['orchestrator', 'openai'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'anthropic'],
      ],
      line: 'Plan stopped: the review of slice 1 did not state its findings.',
      chain: null,
      card: ['stopped', 'failed', 'not-run'],
    },
    {
      name: 'a plan reviews each slice, then reviews and challenges the whole change',
      plan: [planReply(twoSlices)],
      builds: [build(1), build(2)],
      reviews: [reply('Clean.\nFindings: 0'), reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      // An Ask sent while the orchestrator reads stops neither the plan nor a chain. It runs at
      // once beside the orchestrator.
      ask: 'Why two parts?',
      turns: [
        ['orchestrator', 'openai'],
        ['ask', 'google'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 2 slices, 3 reviews, 0 fixes. Final review: 0 findings. Challenge: 0 findings. Closing fixes: 0, no checks ran.',
      chain: cleanClose,
      builderAt: 4,
      card: ['finished', 'done', 'done'],
    },
    {
      name: 'an end challenge keeps its mark through a handoff, Regenerate and Continue',
      plan: [planReply(twoSlices)],
      builds: [build(1), build(2)],
      reviews: [reply('Clean.\nFindings: 0'), reply('Clean.\nFindings: 0')],
      challenges: [limited],
      again: true,
      autoHandoff: undefined,
      turns: [
        ['orchestrator', 'openai'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
        ['challenger', 'local'],
      ],
      line: 'Crew finished: 2 slices, 3 reviews, 0 fixes. Final review: 0 findings. Challenge: 0 findings. Closing fixes: 0, no checks ran.',
      chain: cleanClose,
      builderAt: 3,
      card: ['finished', 'done', 'done'],
    },
    {
      name: 'an end challenge stopped at its limit keeps its mark when Continue moves it',
      plan: [planReply(twoSlices)],
      builds: [build(1), build(2)],
      reviews: [reply('Clean.\nFindings: 0'), reply('Clean.\nFindings: 0')],
      challenges: [limited],
      moved: true,
      autoHandoff: false,
      turns: [
        ['orchestrator', 'openai'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew stopped: Google reached its usage limit.',
      chain: {
        step: 'stopped',
        reviewRounds: 1,
        closing: 'plan',
        skipChallenge: false,
        retry: false,
        reviewFindings: 0,
        fixes: 0,
        reason: 'Google reached its usage limit.',
      },
      builderAt: 3,
      card: ['stopped', 'done', 'done'],
    },
    {
      name: 'a read-only slice runs as an ask with no review, and the challenge follows the last write',
      plan: [
        planReply({
          ...twoSlices,
          slices: [twoSlices.slices[0], { ...twoSlices.slices[1], readOnly: true }],
        }),
      ],
      builds: [build(1), reply('Part 2 reads fine.')],
      reviews: [reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      turns: [
        ['orchestrator', 'openai'],
        ['assistant', 'openai'],
        ['reviewer', 'anthropic'],
        ['ask', 'openai'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 2 slices, 2 reviews, 0 fixes. Final review: 0 findings. Challenge: 0 findings. Closing fixes: 0, no checks ran.',
      chain: cleanClose,
      builderAt: 1,
      card: ['finished', 'done', 'done'],
      // The adapter request that carried the read-only slice.
      readOnlyAt: 2,
    },
    {
      name: "balanced waits for Run plan, and an override moves a slice to the crew's fixer model",
      plan: [planReply({ ...twoSlices, slices: [twoSlices.slices[0]] })],
      // OpenAI would build the slice without the override.
      builds: [reply('Unused.')],
      reviews: [build(1, 'Built on Anthropic.'), reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      balanced: true,
      builtOn: 'anthropic',
      picked: 'Slice 1 (medium) assigned to Anthropic: picked on the plan card.',
      turns: [
        ['orchestrator', 'openai'],
        ['assistant', 'anthropic'],
        ['reviewer', 'anthropic'],
        ['reviewer', 'anthropic'],
        ['challenger', 'google'],
      ],
      line: 'Crew finished: 1 slice, 2 reviews, 0 fixes. Final review: 0 findings. Challenge: 0 findings. Closing fixes: 0, no checks ran.',
      chain: cleanClose,
      builderAt: 1,
      card: ['finished', 'done'],
    },
    {
      name: 'a failed slice stops the plan and the rest do not run',
      plan: [planReply(twoSlices)],
      builds: [
        [
          {
            kind: 'fail',
            stopReason: 'error',
            failure: chatFailure({ stage: 'stream', kind: 'internal', message: 'Broke.' }),
          },
        ],
        // Retry under the failed slice runs it again, and the plan goes on to slice 2 (H9).
        build(1),
        build(2),
      ],
      retry: true,
      reviews: [reply('Clean.\nFindings: 0'), reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      turns: [
        ['orchestrator', 'openai'],
        ['assistant', 'openai'],
      ],
      line: 'Plan stopped: slice 1 failed. Run it again from the plan card.',
      chain: null,
      card: ['stopped', 'failed', 'not-run'],
    },
    {
      name: 'a plan that fails validation goes back once, then stops',
      plan: [
        reply('```json plan\n{"planId": "p1"}\n```'),
        reply('```json plan\n{"planId": "p1"}\n```'),
      ],
      builds: [reply('Unused.')],
      reviews: [reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      turns: [
        ['orchestrator', 'openai'],
        ['orchestrator', 'openai'],
      ],
      line: `Plan stopped: the plan did not pass validation. ${(parsePlan('```json plan\n{"planId": "p1"}\n```') as { error: string }).error}`,
      chain: null,
      card: null,
    },
    {
      // A slice may name only a check the project runs, and with none switched on it names none.
      name: 'a plan whose slice declares a check the project does not run goes back once, then stops',
      plan: [0, 1].map(() =>
        planReply({
          ...twoSlices,
          slices: [{ ...twoSlices.slices[0], doneWhen: ['package.json:test'] }],
        }),
      ),
      builds: [reply('Unused.')],
      reviews: [reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      turns: [
        ['orchestrator', 'openai'],
        ['orchestrator', 'openai'],
      ],
      line: 'Plan stopped: the plan did not pass validation. Slice 1 names package.json:test in doneWhen, and that is no enabled check. The project has no check switched on, so doneWhen stays empty.',
      chain: null,
      card: null,
    },
    {
      // A question gets its answer from the orchestrator, with no plan and nothing after it (H13).
      name: 'an orchestrator that answers directly runs no plan',
      plan: [reply('Halloween 2027 falls on a Sunday.')],
      builds: [reply('Unused.')],
      reviews: [reply('Clean.\nFindings: 0')],
      autoHandoff: undefined,
      turns: [['orchestrator', 'openai']],
      line: 'Halloween 2027 falls on a Sunday.',
      chain: null,
      card: null,
      answered: true,
    },
  ] as const;
  // Each row is a subtest with its own budget, and its thread closes when the row ends.
  for (const row of cases)
    await t.test(row.name, { timeout: 30000 }, async (t) => {
      const now = createTestClock().now();
      const planned = 'plan' in row;
      // The gate script lives in the scratch copy, as a project's own script would. It fails the
      // first time it runs, after the builder, and passes after the fixer it sends. Its marker
      // sits outside the copy, because a check that changes the copy cannot pass. The row turns
      // the check on when the builder starts, once the copy exists.
      let begun: ((scratch: string) => void) | undefined;
      let fixers = 0;
      const openai = createScriptedChatAdapter({
        family: 'openai',
        turns: planned
          ? [...row.plan, ...row.builds]
          : [
              reply('Built it.'),
              reply('Fixed both.'),
              reply('Fixed the gate.'),
              reply('Going on.'),
            ],
      });
      const gateAdapter = {
        ...openai,
        startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
          if (openai.requests.length === 0) begun?.(request.scratch.directory);
          if ('edit' in row && request.role === 'fixer' && fixers++ === 0)
            appendFileSync(
              join(request.scratch.directory, 'gate.mjs'),
              '\n// edited by the fixer\n',
            );
          return openai.startTurn(request, emit);
        },
      };
      const adapters = new Map([
        ['openai', 'gate' in row ? gateAdapter : openai],
        ['anthropic', createScriptedChatAdapter({ family: 'anthropic', turns: row.reviews })],
        [
          'google',
          createScriptedChatAdapter({
            family: 'google',
            turns:
              'challenges' in row
                ? row.challenges
                : [
                    reply('It holds.\nFindings: 0'),
                    reply('One part waits on the other.\nFindings: 0'),
                  ],
          }),
        ],
        [
          'local',
          createScriptedChatAdapter({ family: 'local', turns: [reply('Clean.\nFindings: 0')] }),
        ],
      ] as const);
      const families = [
        familyEntry('openai', 10, null, now),
        familyEntry('anthropic', 50, null, now),
        familyEntry('google', 10, null, now),
        familyEntry('local', 90, null, now),
      ];
      const thread = standalone(t, { adapters, catalog: () => ({ families }) });
      const { store, service, taskId } = thread;
      const crew: ChatCrew = {
        name: 'Full crew',
        members: [
          { role: 'builder', selection: pick('openai') },
          { role: 'reviewer', selection: pick('anthropic') },
          { role: 'challenger', selection: pick('google') },
          ...(planned ? [{ role: 'orchestrator', selection: pick('openai') } as const] : []),
          // The card offers the crew's own models, so the override picks the fixer's.
          ...('balanced' in row ? [{ role: 'fixer', selection: pick('anthropic') } as const] : []),
        ],
      };
      const balanced = 'balanced' in row;
      store.transaction(() =>
        service.configure({ taskId, crew, flightMode: balanced ? 'balanced' : 'glide' }),
      );
      // Entering glide turns automatic handoff on. The person may turn it off again.
      assert.equal(thread.read().thread.autoHandoff, !balanced, row.name);
      if (row.autoHandoff === false)
        store.transaction(() => service.configure({ taskId, autoHandoff: false }));
      const asks: ChatThread[] = [];
      store.subscribe((event) => {
        if (event.type === 'chat.thread' && (event.payload as ChatThread).checks?.ask)
          asks.push(event.payload as ChatThread);
      });
      if ('gate' in row)
        begun = (scratch) => {
          writeFileSync(
            join(scratch, 'gate.mjs'),
            [
              "import { existsSync, writeFileSync } from 'node:fs';",
              `const marker = ${JSON.stringify(join(dirname(thread.root), 'gate-ran'))};`,
              'if (existsSync(marker)) process.exit(0);',
              "writeFileSync(marker, 'x');",
              "console.log('gate: expected 3 got 2');",
              'process.exitCode = 1;',
            ].join('\n'),
          );
          store.transaction(() =>
            service.configure({
              taskId,
              permissionPolicy: 'allow-all',
              checks: { add: 'node gate.mjs' },
            }),
          );
        };
      // A direct answer writes no closing line, so the row waits for its reply.
      const ended =
        'answered' in row
          ? settles(thread)
          : next(
              thread,
              (event) =>
                event.type === 'conversation.entry' &&
                /^(Crew|Plan) (finished|stopped)/.test((event.payload as { text: string }).text),
            );
      if (balanced) {
        const proposed = next(
          thread,
          (event) =>
            event.type === 'chat.thread' &&
            (event.payload as ChatThread).plan?.phase === 'proposed',
        );
        thread.send('Fix the rounding.', pick('openai'));
        const shown = (await proposed).payload as ChatThread;
        const card = shown.plan;
        // Balanced runs nothing until Run plan: the card arrives on a free thread.
        assert.equal(shown.activeTurnId, null, row.name);
        assert.equal(thread.read().turns.length, 1, row.name);
        const run = (overrides: { sliceId: number; family: ChatFamily; model: string }[]) => {
          const effects: (() => void)[] = [];
          const result = store.transaction(() =>
            service.runPlan({ taskId, planId: 'p1', overrides }, effects),
          );
          for (const effect of effects) effect();
          return result;
        };
        // Only a candidate on the card can take a slice.
        assert.equal(
          run([{ sliceId: 1, family: 'google', model: 'google-unranked' }]).reason,
          'override-not-ranked',
          row.name,
        );
        const other = card?.slices[0].candidates.find((value) => value.family === 'anthropic');
        assert.ok(other, row.name);
        assert.equal(
          run([{ sliceId: 1, family: other.family, model: other.model }]).outcome,
          'applied',
          row.name,
        );
      } else thread.send('Fix the rounding.', pick('openai'));
      if ('edit' in row) {
        // The fixer changed the script the person turned on, so Glide asks even with Allow all.
        // Only the gate after the builder ran before the question.
        const raised = (
          await next(
            thread,
            (event) => event.type === 'chat.thread' && !!(event.payload as ChatThread).checks?.ask,
          )
        ).payload as ChatThread;
        assert.equal(raised.checks?.runs.length, 1, row.name);
        assert.deepEqual(raised.checks?.ask?.changed, ['node gate.mjs'], row.name);
        assert.deepEqual(
          raised.checks?.ask?.commands,
          [{ label: 'node gate.mjs', resolved: 'node gate.mjs' }],
          row.name,
        );
        const answer = act(store, (effects) =>
          service.resolvePermission(
            {
              taskId,
              turnId: thread.read().turns.at(-1)?.id as string,
              requestId: raised.checks?.ask?.requestId as string,
              choice: 'allow',
            },
            effects,
          ),
        );
        assert.equal(answer.outcome, 'applied', row.name);
      }
      const answered =
        'ask' in row &&
        next(
          thread,
          (event) =>
            event.type === 'chat.turn' &&
            (event.payload as ChatTurn).role === 'ask' &&
            (event.payload as ChatTurn).state === 'done',
        );
      if ('ask' in row) {
        const asked = act(store, (effects) =>
          service.ask(
            { taskId, family: 'google', model: 'google-model', question: row.ask },
            effects,
          ),
        );
        assert.equal(asked.outcome, 'applied', row.name);
      }
      await ended;
      await answered;

      const read = thread.read();
      assert.deepEqual(
        read.turns.map((turn) => [turn.role, turn.selection.family]),
        row.turns,
        row.name,
      );
      // Only the crew turns on the merged copy carry closing marks.
      assert.deepEqual(
        read.turns.flatMap((turn) => turn.step ?? []),
        planned
          ? read.turns.flatMap((turn) => {
              if (turn.slice !== undefined) return [];
              if (turn.role === 'reviewer') return ['final-review'];
              if (turn.role === 'challenger') return ['end-challenge'];
              return turn.role === 'fixer' ? ['closing-fix'] : [];
            })
          : [],
        row.name,
      );
      assert.equal(read.messages.at(-1)?.text, row.line, row.name);
      if (row.chain === null) assert.equal(read.thread.crewChain, null, row.name);
      else {
        const { builderTurnId, ...chain } = read.thread.crewChain ?? {};
        assert.equal(
          builderTurnId,
          read.turns['builderAt' in row ? row.builderAt : 0].id,
          row.name,
        );
        assert.deepEqual(chain, row.chain, row.name);
      }
      if (planned) {
        const card = read.thread.plan;
        assert.deepEqual(
          card ? [card.phase, ...card.slices.map((value) => value.status)] : null,
          row.card,
          row.name,
        );
        // Each new run of the end challenge is still the end challenge the chart reads.
        if ('again' in row)
          for (const mode of ['regenerate', 'continue'] as const) {
            const done = turnReaches(thread, 'done');
            const turnId = thread.read().turns.at(-1)?.id as string;
            assert.equal(
              act(store, (effects) => service.retryTurn({ taskId, turnId, mode }, effects)).outcome,
              'applied',
              row.name,
            );
            const turn = await done;
            assert.deepEqual([turn.role, turn.step], ['challenger', 'end-challenge'], row.name);
          }
        if ('moved' in row) {
          const done = turnReaches(thread, 'done');
          assert.equal(
            act(store, (effects) =>
              service.handoff({ taskId, selection: pick('local'), reason: 'limit' }, effects),
            ).outcome,
            'applied',
            row.name,
          );
          const turn = await done;
          assert.deepEqual([turn.role, turn.step], ['challenger', 'end-challenge'], row.name);
        }
        if ('retry' in row) {
          const failed = read.turns.find((turn) => turn.slice === 1);
          const finished = next(
            thread,
            (event) =>
              event.type === 'conversation.entry' &&
              /^Crew finished/.test((event.payload as { text: string }).text),
          );
          // A slice turn takes no Regenerate, and Retry runs only the slice, not a new message.
          assert.equal(
            act(store, (effects) =>
              service.retryTurn(
                { taskId, turnId: failed?.id as string, mode: 'regenerate' },
                effects,
              ),
            ).reason,
            'slice-turn',
            row.name,
          );
          assert.equal(
            act(store, (effects) =>
              service.retryTurn({ taskId, turnId: failed?.id as string, mode: 'retry' }, effects),
            ).outcome,
            'applied',
            row.name,
          );
          await finished;
          const again = thread.read();
          const plan = again.thread.plan;
          assert.deepEqual(
            plan ? [plan.phase, ...plan.slices.map((value) => value.status)] : null,
            ['finished', 'done', 'done'],
            row.name,
          );
          assert.equal(
            plan?.slices[0].assignment?.reason,
            "Slice 1 (medium) assigned to OpenAI (openai-model): Builder, the crew's model.",
            row.name,
          );
          // Only the closing review and challenge run outside the slice lanes.
          assert.deepEqual(
            again.turns.map((turn) => [turn.role, turn.slice ?? null]),
            [
              ['orchestrator', null],
              ['assistant', 1],
              ['assistant', 1],
              ['reviewer', 1],
              ['assistant', 2],
              ['reviewer', 2],
              ['reviewer', null],
              ['challenger', null],
            ],
            row.name,
          );
          return;
        }
        const asked = adapters.get('openai')?.requests ?? [];
        if (row.chain?.fixes === 1) {
          const fix = asked.at(-1);
          assert.match(fix?.prompt ?? '', /Totals skip tax/);
          assert.match(fix?.prompt ?? '', /Rounding starts too early/);
        }
        assert.equal(asked[0]?.role, 'orchestrator', row.name);
        assert.match(asked[0]?.systemContext ?? '', /```json plan/, row.name);
        if ('answered' in row) {
          assert.equal(asked.length, 1, row.name);
          return;
        }
        if (row.card === null) {
          assert.match(asked[1]?.prompt ?? '', /^The plan did not pass validation\. /m, row.name);
          assert.match(asked[1]?.prompt ?? '', /^> Fix the rounding\.$/m, row.name);
          return;
        }
        const lines = read.messages.map((message) => message.text);
        // The card carries the assignment reason, so the thread writes no line that repeats it.
        assert.ok(
          !lines.some(
            (line) =>
              /^Slice \d+ \(\w+\) assigned to /.test(line) &&
              !line.endsWith('picked on the plan card.'),
          ),
          row.name,
        );
        // An override adds the person's pick as a line.
        if ('picked' in row) assert.ok(lines.includes(row.picked), row.name);
        const builtOn = 'builtOn' in row ? row.builtOn : 'openai';
        assert.equal(card?.slices[0].assignment?.family, builtOn, row.name);
        const brief = (builtOn === 'openai' ? asked[1] : adapters.get(builtOn)?.requests[0])
          ?.prompt;
        const of = `Slice 1 of ${row.card.length - 1} in plan p1: Part 1`;
        assert.match(brief ?? '', new RegExp(`^${of}$`, 'm'), row.name);
        assert.match(brief ?? '', /^Do part 1\.$/m, row.name);
        if ('readOnlyAt' in row) {
          const readOnly = asked[row.readOnlyAt] as unknown as ChatTurnRequest | undefined;
          assert.match(readOnly?.prompt ?? '', /^Slice 2 of 2 in plan p1: Part 2$/m, row.name);
          assert.equal(readOnly?.role, 'ask', row.name);
          assert.equal(readOnly?.readOnly, true, row.name);
        }
        return;
      }
      // The person's pick stays on the builder whatever the crew borrowed.
      assert.equal(read.thread.selection?.family, 'openai', row.name);
      if ('gate' in row) {
        // The gate after the builder fails, and its fixer runs on the output before any review.
        const requests = adapters.get('openai')?.requests ?? [];
        assert.equal(requests[1]?.role, 'fixer');
        assert.match(requests[1]?.prompt ?? '', /^The project checks failed in the scratch copy\./);
        assert.match(requests[1]?.prompt ?? '', /gate: expected 3 got 2/);
        // The gate runs again after each fix and passes. The review's fix is the second and last.
        const runs = read.thread.checks?.runs ?? [];
        assert.deepEqual(
          runs.map((run) => [run.status, run.exitCode, run.reason, run.trigger]),
          [
            ['failed', 1, 'Exit code 1.', 'after-write'],
            ['passed', 0, null, 'after-write'],
            ['passed', 0, null, 'after-write'],
          ],
        );
        assert.equal(runs[0].tail, 'gate: expected 3 got 2');
        const files = new ArtifactFiles(join(dirname(thread.root), 'artifacts'));
        assert.equal(
          files.read(runs[0].stdout?.hash ?? '').toString('utf8'),
          'gate: expected 3 got 2\n',
        );
        // Only the edited script asked, and the gate after the second fix ran on the pin the
        // answer renewed.
        assert.equal(asks.length, 'edit' in row ? 1 : 0, row.name);
        const lines = read.messages.map((message) => message.text);
        assert.ok(lines.some((line) => line.startsWith('Checks failed: node ')));
        assert.ok(lines.some((line) => line.startsWith('Checks passed: node ')));
        // thread_checks says which copy the newest run ran on and names the run, as a brief does.
        const seen = service.threadReads(taskId).checks().lines;
        const last = runs.at(-1);
        assert.ok(
          seen.some((line) =>
            new RegExp(
              `^${last?.label} passed on the copy as it is now\\. Run ${last?.id}\\. Command: ${last?.command} \\(\\d+\\.\\d s\\)\\.$`,
            ).test(line),
          ),
          seen.join('\n'),
        );
        return;
      }
      const reviewed = adapters.get('anthropic')?.requests[0];
      assert.match(reviewed?.systemContext ?? '', /reads exactly `Findings: N`/, row.name);
      assert.equal(reviewed?.prompt, 'Review the current changes.', row.name);
      const assistant = read.messages.find((message) => message.author.kind === 'assistant');
      assert.equal(
        assistant?.author.kind === 'assistant' && assistant.author.effort,
        'default',
        row.name,
      );
      if (row.name !== 'findings 2 then 0') return;
      const fix = adapters.get('openai')?.requests[1];
      assert.equal(fix?.role, 'fixer');
      assert.match(fix?.prompt ?? '', /^> Totals skip tax\.$/m);
      assert.match(fix?.prompt ?? '', /Fix each one in the scratch copy/);
      // The fixer is the builder again: it resumes the builder's session.
      assert.equal(fix?.session?.sessionId, `session-${read.turns[0].id}`);
      // The builder's next message hears the reviews and the challenge, each named by family
      // and role and dated against the copy, and each brief CrewKite sent them as its own.
      store.transaction(() => service.configure({ taskId, flightMode: 'manual' }));
      const after = turnReaches(thread, 'done');
      thread.send('Ship it.', pick('openai'));
      await after;
      const delta = adapters.get('openai')?.requests[2]?.prompt ?? '';
      const [, , , review, challenge] = thread.read().turns;
      const unchanged = '[conclusion; the copy is unchanged since]';
      for (const text of [
        `CrewKite's brief to the reviewer:\n> Review the current changes.\n\nAnthropic, reviewer (anthropic-model), turn ${review.id} ${unchanged}:\n> Clean.\n> Findings: 0`,
        `CrewKite's brief to the challenger:\n> Challenge the assumptions behind the changes.\n\nGoogle, challenger (google-model), turn ${challenge.id} ${unchanged}:\n> It holds.\n> Findings: 0`,
      ])
        assert.ok(delta.includes(text), text);
      // After /i-compact the builder's brief heads every crew brief as CrewKite's, never as the
      // person's request.
      assert.equal(store.transaction(() => service.compact({ taskId })).outcome, 'applied');
      const more = turnReaches(thread, 'done');
      thread.send('Then go on.', pick('openai'));
      await more;
      const brief = adapters.get('openai')?.requests[3]?.prompt ?? '';
      assert.match(brief, /Reason: the person compacted the thread\.$/m);
      assert.equal(
        brief.split("CrewKite's brief to the reviewer:\n> Review the current changes.").length,
        3,
      );
      assert.match(brief, /^CrewKite's brief to the fixer:\n> /m);
      assert.match(brief, /^CrewKite's brief to the challenger:\n> Challenge the assumptions/m);
      assert.deepEqual(brief.match(/^Person \[instruction\]:\n.*$/gm), [
        'Person [instruction]:\nFix the rounding.',
        'Person [instruction]:\nShip it.',
      ]);
    });
});

// A plan's slices run side by side, each in its own scratch copy, and merge in plan order.
// The crew builder on OpenAI takes the medium slices and its fixer on Local the hard ones, so two
// families answer at once.
test('plan slices run side by side in their own copies, merge in plan order and stop together', {
  timeout: 60000,
}, async (t) => {
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const reply = (text: string): ChatScriptStep => ({ kind: 'text', itemId: 'r', chunks: [text] });
  const write = (path: string, content: string): ChatScriptStep => ({
    kind: 'tool',
    callId: `w-${path}`,
    toolKind: 'edit',
    title: `Write ${path}`,
    write: { path, content },
  });
  const park: ChatScriptStep = { kind: 'permission', requestId: 'park', question: 'Go on?' };
  const failed: ChatScriptStep = {
    kind: 'fail',
    stopReason: 'error',
    failure: chatFailure({ stage: 'stream', kind: 'internal', message: 'Broke.' }),
  };
  const slice = (id: number, difficulty: 'hard' | 'medium', depends: number[] = []) => ({
    id,
    title: `Part ${id}`,
    brief: `Do part ${id}.`,
    files: [],
    depends,
    difficulty,
    readOnly: false,
    doneWhen: [],
  });
  const planned = (slices: object[]): ChatScriptStep[] => [
    reply(
      `\`\`\`json plan\n${JSON.stringify({ planId: 'p1', goal: 'Split it.', slices })}\n\`\`\``,
    ),
  ];
  const rows = [
    {
      name: 'two families at once, a shared family waits, a dependency starts from merged work',
      slices: [slice(1, 'medium'), slice(2, 'hard'), slice(3, 'medium'), slice(4, 'hard', [1])],
      openai: [
        [park, write('a.txt', 'one\n'), reply('Built 1.')],
        [write('c.txt', 'three\n')],
        // The message queued during the plan, answered once the plan finished.
        [reply('Queued answer.')],
      ],
      local: [[write('b.txt', 'two\n')], [write('d.txt', 'four\n')], [reply('Findings: 0')]],
      line: 'Crew finished: 4 slices, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.',
      card: ['finished', 'done', 'done', 'done', 'done'],
      files: { 'a.txt': 'one\n', 'b.txt': 'two\n', 'c.txt': 'three\n', 'd.txt': 'four\n' },
    },
    {
      name: 'a conflict blocks the slice and the orchestrator merges it in one turn',
      slices: [slice(1, 'medium'), slice(2, 'hard')],
      openai: [
        [write('net.mjs', 'one\n')],
        [write('net.mjs', 'one\ntwo\n'), reply('Merged.')],
        [reply('After.')],
      ],
      // A builder turn saves a session and /i-compact drops it before the plan starts.
      compacted: true,
      // The clean c.txt merges only after the resolve turn ends done.
      local: [[write('net.mjs', 'two\n'), write('c.txt', 'clean\n')], [reply('Fixed the totals.')]],
      line: 'Crew finished: 2 slices, 4 reviews, 2 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.',
      card: ['finished', 'done', 'done'],
      files: { 'net.mjs': 'one\ntwo\n', 'c.txt': 'clean\n' },
      conflict: true,
      reviewed: true,
    },
    {
      // No part of the blocked slice reaches the thread copy, its clean c.txt included.
      name: 'a conflict the orchestrator cannot resolve stops the plan with the slice blocked',
      slices: [slice(1, 'medium'), slice(2, 'hard')],
      openai: [[write('net.mjs', 'one\n')], [failed]],
      local: [[write('net.mjs', 'two\n'), write('c.txt', 'clean\n')]],
      line: 'Plan stopped: the orchestrator could not resolve slice 2.',
      card: ['stopped', 'done', 'blocked'],
      files: { 'net.mjs': 'one\n', 'c.txt': null },
      conflict: true,
    },
    ...[false, true].map((edits) => ({
      name: edits
        ? 'a resolve edit inside the conflicting directory counts as the slice change'
        : 'an empty resolution of a file-directory collision holds the dependent slice',
      slices: [slice(1, 'medium'), slice(2, 'hard'), slice(3, 'medium', [2])],
      openai: [
        [write('shape/keep.txt', 'first slice\n')],
        edits ? [write('shape/keep.txt', 'resolved\n'), reply('Merged.')] : [reply('No edit.')],
        [write('dependent.txt', 'third slice\n')],
        [reply('Findings: 0')],
      ],
      local: [[write('shape', 'second slice\n')]],
      line: edits
        ? 'Crew finished: 3 slices, 1 review, 1 fix. Final review: 0 findings. Closing fixes: 0, no checks ran.'
        : 'Plan stopped: slice 2 did not merge: the resolve turn left no file changes. Run it again from the plan card.',
      card: edits ? ['finished', 'done', 'done', 'done'] : ['stopped', 'done', 'failed', 'not-run'],
      files: {
        'shape/keep.txt': edits ? 'resolved\n' : 'first slice\n',
        'dependent.txt': edits ? 'third slice\n' : null,
      },
      shapeConflict: edits,
    })),
    {
      // Slice 2 finished while slice 1 runs, so it merges before the stop and is not lost.
      name: 'stop ends every running slice and keeps the finished one',
      slices: [slice(1, 'medium'), slice(2, 'hard'), slice(3, 'hard', [2])],
      openai: [[{ kind: 'wait' } as const]],
      local: [[write('b.txt', 'two\n')]],
      line: 'Plan stopped: you cancelled it.',
      card: ['stopped', 'not-run', 'done', 'not-run'],
      files: { 'b.txt': 'two\n' },
      stop: true,
    },
    {
      // Slice 2 cannot start, and the slice 1 turn opened in the same step never runs.
      name: 'a slice that cannot start stops the plan before a sibling opened beside it runs',
      slices: [slice(1, 'medium'), slice(2, 'hard')],
      openai: [[write('a.txt', 'one\n')]],
      local: [],
      line: 'Plan stopped: slice 2 could not start. Connect this provider in Settings or pick another.',
      card: ['stopped', 'not-run', 'failed'],
      files: {},
      unplugged: true,
    },
    {
      // The thread copy replaced a base link, which never reaches the slice copy or its diff.
      name: "a read-only slice's thread diff reads its own copy",
      slices: [{ ...slice(1, 'hard'), readOnly: true }],
      openai: [],
      local: [[reply('Read it.')]],
      line: 'Crew finished: 1 slice, 0 reviews, 0 fixes, no checks ran.',
      card: ['finished', 'done'],
      files: { 'NOTES.md': 'a file now\n' },
      linked: true,
    },
  ];
  for (const row of rows) {
    const now = createTestClock().now();
    const scripted = (family: ChatFamily, turns: ChatScriptStep[][]) =>
      createScriptedChatAdapter({ family, turns });
    const openai = scripted('openai', [
      ...('compacted' in row ? [[reply('Warmed up.')]] : []),
      planned(row.slices),
      ...row.openai,
    ]);
    const local = scripted('local', row.local);
    // The review finds one problem in slice 2 alone, so its lane runs a fix before the conflict.
    const clean = scripted('anthropic', [[reply('Clean.\nFindings: 0')]]);
    const found = scripted('anthropic', [
      [reply('Totals skip tax.\nFindings: 1')],
      [reply('Clean.\nFindings: 0')],
    ]);
    const reviewer = {
      ...clean,
      startTurn: (request: ScriptedChatRequest, emit: (event: AgentEvent) => void) =>
        (request.scratch.directory.endsWith(join('slices', '2', 'copy')) ? found : clean).startTurn(
          request,
          emit,
        ),
    };
    // What each slice's copy held when its turn started.
    const held: Record<string, boolean> = {};
    const watch = (adapter: typeof openai) => ({
      ...adapter,
      startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
        held[request.turnId] = existsSync(join(request.scratch.directory, 'a.txt'));
        if ('linked' in row && request.role === 'orchestrator') {
          rmSync(join(request.scratch.directory, 'NOTES.md'));
          writeFileSync(join(request.scratch.directory, 'NOTES.md'), 'a file now\n');
        }
        return adapter.startTurn(request, emit);
      },
    });
    const families = [
      familyEntry('openai', 10, null, now),
      familyEntry('anthropic', 50, null, now),
      familyEntry('local', 90, null, now),
    ];
    const thread = standalone(t, {
      adapters: new Map([
        ['openai', watch(openai)],
        ['anthropic', reviewer],
        ...('unplugged' in row ? [] : [['local', watch(local)] as const]),
      ]),
      catalog: () => ({ families }),
      localContext: () => 32_768,
      localSliceFits: () => true,
    });
    const { store, service, taskId } = thread;
    if ('linked' in row) {
      // The base gains a link to net.mjs, committed without touching the checkout.
      const repo = (args: string[], input?: string) =>
        git(thread.root, args, input, {
          name: 'Fixture',
          email: 'fixture@example.invalid',
          at: '2026-10-15T18:00:00Z',
        })
          .toString('utf8')
          .trim();
      const blob = repo(['hash-object', '-w', '--stdin'], 'net.mjs');
      const tree = repo(
        ['mktree'],
        `${repo(['ls-tree', 'HEAD'])}\n120000 blob ${blob}\tNOTES.md\n`,
      );
      repo(['update-ref', 'refs/heads/main', repo(['commit-tree', tree, '-p', 'HEAD'], 'link\n')]);
    }
    const crew: ChatCrew = {
      name: 'Plan crew',
      members: [
        { role: 'builder', selection: pick('openai') },
        { role: 'fixer', selection: pick('local') },
        { role: 'orchestrator', selection: pick('openai') },
        ...('reviewed' in row ? [{ role: 'reviewer', selection: pick('anthropic') } as const] : []),
      ],
    };
    store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
    if ('compacted' in row) {
      store.transaction(() => service.configure({ taskId, flightMode: 'manual' }));
      const warmed = settles(thread);
      thread.send('Warm up.', pick('openai'));
      await warmed;
      assert.equal(store.transaction(() => service.compact({ taskId })).outcome, 'applied');
      store.transaction(() => service.configure({ taskId, flightMode: 'glide' }));
    }
    const cards: ChatThread[] = [];
    store.subscribe((event) => {
      if (event.type === 'chat.thread' && (event.payload as ChatThread).plan)
        cards.push(event.payload as ChatThread);
    });
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
    );
    const parked = next(
      thread,
      (event) => event.type === 'agent.event' && event.payload.type === 'permission.requested',
    );
    const merging = next(
      thread,
      (event) =>
        event.type === 'chat.thread' &&
        (event.payload as ChatThread).plan?.slices[1]?.lane?.step === 'merge',
    );
    const queuedAnswer =
      row.name.startsWith('two families') &&
      next(
        thread,
        (event) =>
          event.type === 'conversation.entry' &&
          (event.payload as { text: string }).text === 'Queued answer.',
      );
    thread.send('Split the work.', pick('openai'));
    if (row.name.startsWith('two families')) {
      await parked;
      // Slice 2 ran and finished while slice 1 still waits on its question. It merges after slice
      // 1, in plan order. Slice 3 waits for OpenAI, and slice 4 for slice 1.
      const shown = ((await merging).payload as ChatThread).plan;
      assert.deepEqual(
        shown?.slices.map((value) => [value.status, value.lane?.step ?? null]),
        [
          ['running', 'build'],
          ['running', 'merge'],
          ['queued', null],
          ['queued', null],
        ],
        row.name,
      );
      // A message sent while the plan runs waits in the queue, and the plan goes on (H16).
      assert.equal(thread.send('One more thing.', pick('openai')).outcome, 'applied', row.name);
      const waiting = thread.read().thread;
      assert.deepEqual(
        [waiting.plan?.phase, waiting.queued.map((message) => message.text)],
        ['running', ['One more thing.']],
        row.name,
      );
      // A running plan refuses /i-compact.
      assert.equal(
        store.transaction(() => service.compact({ taskId })).reason,
        'thread-busy',
        row.name,
      );
      const open = thread.read().turns.find((turn) => turn.slice === 1);
      assert.equal(
        act(store, (effects) =>
          service.resolvePermission(
            { taskId, turnId: open?.id as string, requestId: 'park', choice: 'allow-once' },
            effects,
          ),
        ).outcome,
        'applied',
        row.name,
      );
    }
    if ('stop' in row) {
      await merging;
      assert.equal(
        act(store, (effects) => service.cancelPlan({ taskId, planId: 'p1' }, effects)).outcome,
        'applied',
        row.name,
      );
    }
    await ended;
    if ('stop' in row || 'unplugged' in row) await settles(thread);
    const read = thread.read();
    const lines = read.messages.map((message) => message.text);
    // The message queued during the plan starts after the closing line. Each slice turn the stop
    // ended says so on a line of its own once it settles.
    const queuedLines = ['One more thing.', 'Queued answer.'];
    const own = (line: string) => !queuedLines.includes(line) && !line.startsWith('Stopped: ');
    assert.equal(lines.filter(own).at(-1), row.line, row.name);
    if ('stop' in row) assert.ok(lines.includes('Stopped: the plan was cancelled.'), row.name);
    const card = read.thread.plan;
    assert.deepEqual(
      card ? [card.phase, ...card.slices.map((value) => value.status)] : null,
      row.card,
      row.name,
    );
    const scratch = chatScratchDirectory(dirname(thread.root), taskId);
    // A null file is absent from the thread copy.
    for (const [path, content] of Object.entries(row.files as Record<string, string | null>))
      assert.equal(
        existsSync(join(scratch, path)) ? readFileSync(join(scratch, path), 'utf8') : null,
        content,
        `${row.name}: ${path}`,
      );
    // Every slice turn worked in its own copy, never in the thread's or another slice's.
    const requests = [...openai.requests, ...local.requests];
    const copies = requests.flatMap((request) => {
      const turn = read.turns.find((value) => value.id === request.turnId);
      return turn?.slice !== undefined && turn.role === 'assistant'
        ? [[turn.slice, request.scratch.directory] as const]
        : [];
    });
    assert.equal(new Set(copies.map(([, directory]) => directory)).size, copies.length, row.name);
    for (const [id, directory] of copies) {
      assert.notEqual(directory, scratch, row.name);
      assert.ok(directory.endsWith(join('slices', String(id), 'copy')), row.name);
    }
    if (row.name.startsWith('two families')) {
      // Slices start in one turn per family. Slice 4 started from slice 1's merged work.
      assert.deepEqual(
        read.turns.slice(0, 5).map((turn) => [turn.selection.family, turn.slice ?? null]),
        [
          ['openai', null],
          ['openai', 1],
          ['local', 2],
          ['openai', 3],
          ['local', 4],
        ],
        row.name,
      );
      // The queued message starts once the plan has finished, as the orchestrator's next turn.
      await queuedAnswer;
      const after = thread.read();
      assert.deepEqual(
        after.turns.slice(5).map((turn) => [turn.role, turn.state]),
        [
          ['reviewer', 'done'],
          ['orchestrator', 'done'],
        ],
        row.name,
      );
      assert.ok(!after.messages.some((message) => message.text.startsWith('Plan stopped')));
      // The next orchestrator turn reads the earlier plan and its slice results (H10).
      const planning = openai.requests.at(-1)?.prompt ?? '';
      assert.match(planning, /^Conversation so far, oldest first:/m, row.name);
      // Each slice brief reads as CrewKite's, and each slice reply as made in its own copy.
      assert.match(
        planning,
        /^CrewKite's brief to the builder:\n> Slice 1 of 4 in plan p1: Part 1$/m,
        row.name,
      );
      assert.match(planning, /\[conclusion; made in slice 1's own copy\]:\n> Built 1\.$/m);
      assert.match(
        planning,
        /^The last plan in this thread:\nGoal: Split it\.\nPlan: finished\.$/m,
        row.name,
      );
      assert.match(planning, /^Slice 1, Part 1: done, on OpenAI \(openai-model\)\.$/m, row.name);
      assert.match(planning, /^Slice 2, Part 2: done, on Local \(local-model\)\.$/m, row.name);
      const fourth = read.turns.find((turn) => turn.slice === 4);
      assert.equal(held[fourth?.id ?? ''], true, row.name);
      // A slice and the orchestrator never resume their sessions, so neither saves one.
      const sent = openai.requests as unknown as ChatTurnRequest[];
      const lanes = sent.filter((request) => request.slice !== undefined);
      assert.ok(lanes.length > 0, row.name);
      assert.ok(
        lanes.every((request) => request.resumable === false),
        row.name,
      );
      assert.equal(sent.at(-1)?.resumable, false, row.name);
      const finished = lines.filter((line) => /^Slice \d finished/.test(line));
      assert.deepEqual(
        finished,
        [1, 2, 3, 4].map((id) => `Slice ${id} finished: 1 file merged.`),
        row.name,
      );
      assert.ok(lines.includes('Slice 2 started on Local (local-model).'), row.name);
      // Each start line sits just before its slice's brief, so it reads ahead of the turn.
      for (const turn of read.turns.filter(
        (value) => value.slice !== undefined && value.role === 'assistant',
      )) {
        const brief = read.messages.findIndex((message) => message.id === turn.userMessageId);
        assert.match(
          read.messages[brief - 1]?.text ?? '',
          new RegExp(`^Slice ${turn.slice} started on `),
          row.name,
        );
      }
    }
    if ('shapeConflict' in row) {
      const blocked = cards.find((value) => value.plan?.slices[1]?.status === 'blocked')?.plan;
      assert.deepEqual(blocked?.slices[1]?.conflicts, ['shape'], row.name);
      assert.equal(
        copies.some(([id]) => id === 3),
        row.shapeConflict,
        row.name,
      );
      const merged = store.planSlices(taskId).find((record) => record.sliceId === 2)?.merged;
      assert.deepEqual(
        merged?.paths ?? null,
        row.shapeConflict ? ['shape/keep.txt'] : null,
        row.name,
      );
    }
    if ('conflict' in row) {
      const blocked = cards.find((value) => value.plan?.slices[1]?.status === 'blocked')?.plan;
      assert.deepEqual(blocked?.slices[1]?.conflicts, ['net.mjs'], row.name);
      assert.ok(
        lines.includes(
          'Slice 2 blocked: 1 file conflicts with the thread copy: net.mjs. The orchestrator gets one turn to resolve it.',
        ),
        row.name,
      );
      // The orchestrator's model resolves in the thread copy, with the slice's version quoted.
      const resolve = openai.requests.at(-1);
      assert.equal(resolve?.role, 'fixer', row.name);
      assert.equal(resolve?.scratch.directory, scratch, row.name);
      assert.match(resolve?.prompt ?? '', /^net\.mjs, as the slice left it:\n\n```\ntwo\n```$/m);
      // Only the resolve turn carries the mark, so a client can keep it apart from slice 2's fix.
      assert.deepEqual(
        read.turns.filter((turn) => turn.step === 'resolve').map((turn) => [turn.role, turn.slice]),
        [['fixer', 2]],
        row.name,
      );
      if (row.name.startsWith('a conflict blocks')) {
        // The resolve reply is stamped with the thread copy it left, before the replay added c.txt.
        const left = readFileSync(join(scratch, 'c.txt'));
        rmSync(join(scratch, 'c.txt'));
        const base = read.thread.base as string;
        const tree = treeDigest(listChanges(thread.root, scratch, base).candidates);
        writeFileSync(join(scratch, 'c.txt'), left);
        const fixed = read.turns.find((turn) => turn.id === resolve?.turnId);
        assert.deepEqual(fixed?.copy, { base, tree }, row.name);
        // The slice turns and the resolve ran after the compact in copies of their own, so none
        // of them ends it, and the next thread turn on OpenAI still opens from the compact brief.
        store.transaction(() => service.configure({ taskId, flightMode: 'manual' }));
        const after = settles(thread);
        thread.send('Go on.', pick('openai'));
        await after;
        assert.match(
          openai.requests.at(-1)?.prompt ?? '',
          /^This thread continues on OpenAI in a new session\. Reason: the person compacted the thread\.$/m,
        );
      }
    }
    if ('stop' in row) {
      const stopped = read.turns.find((turn) => turn.slice === 1);
      assert.equal(stopped?.state, 'stopped', row.name);
      assert.ok(lines.includes('Slice 2 finished: 1 file merged.'), row.name);
    }
    if ('linked' in row) {
      const asked = local.requests.at(-1) as ChatTurnRequest | undefined;
      assert.equal(asked?.role, 'ask', row.name);
      assert.ok(asked?.scratch.directory.endsWith(join('slices', '1', 'copy')), row.name);
      assert.doesNotMatch(asked.prompt, /\[observation\]|NOTES\.md/, row.name);
      assert.deepEqual(
        service.threadReads(taskId, asked.scratch.directory, asked.turnId).diff({}),
        { diff: '', more: null },
        row.name,
      );
      assert.ok(lines.includes('Slice 1 finished. No files changed.'), row.name);
    }
    if ('unplugged' in row) {
      assert.equal(read.turns.find((turn) => turn.slice === 1)?.state, 'stopped', row.name);
      assert.equal(openai.requests.length, 1, row.name);
      assert.ok(!existsSync(join(scratch, 'a.txt')), row.name);
    }
  }
});

// A new thread's first message goes to the orchestrator. The thread then holds the crew builder
// as its pick, so the composer offers the builder for the next message (H2).
test('the first message to an orchestrator leaves the crew builder as the thread pick', {
  timeout: 30000,
}, async (t) => {
  const builder: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'high' };
  const orchestrator: ChatModelSelection = {
    family: 'anthropic',
    model: 'anthropic-model',
    effort: 'medium',
  };
  const thread = standalone(t, {
    adapters: new Map([
      [
        'anthropic',
        createScriptedChatAdapter({
          family: 'anthropic',
          turns: [[{ kind: 'text', itemId: 'r', chunks: ['No plan needed.'] }]],
        }),
      ],
    ]),
  });
  const { store, service, taskId } = thread;
  const crew: ChatCrew = {
    name: 'Plan crew',
    members: [
      { role: 'builder', selection: builder },
      { role: 'orchestrator', selection: orchestrator },
    ],
  };
  store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
  assert.equal(thread.read().thread.selection, null);
  const idle = settles(thread);
  thread.send('What does this do?', builder);
  await idle;
  const read = thread.read();
  assert.deepEqual(read.turns[0] && [read.turns[0].role, read.turns[0].selection.family], [
    'orchestrator',
    'anthropic',
  ]);
  assert.deepEqual(read.thread.selection, builder);
  await service.close();
});

// A turn can end done with no text, as when the person denies a read. The line names Regenerate,
// the work ends as failed, and Regenerate runs the orchestrator again on its own model.
test('an orchestrator turn that ends with no reply says to regenerate, and regenerate runs it again', {
  timeout: 30000,
}, async (t) => {
  const builder: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'high' };
  const orchestrator: ChatModelSelection = {
    family: 'anthropic',
    model: 'anthropic-model',
    effort: 'medium',
  };
  const ended: PlanEvent[] = [];
  const thread = standalone(t, {
    adapters: new Map([
      [
        'anthropic',
        createScriptedChatAdapter({
          family: 'anthropic',
          turns: [[], [{ kind: 'text', itemId: 'reply', chunks: ['No plan is needed.'] }]],
        }),
      ],
    ]),
    observe: (event) => {
      if (event.kind === 'plan-ended') ended.push(event);
    },
  });
  const { store, service, taskId } = thread;
  const crew: ChatCrew = {
    name: 'Plan crew',
    members: [
      { role: 'builder', selection: builder },
      { role: 'orchestrator', selection: orchestrator },
    ],
  };
  store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
  const idle = settles(thread);
  thread.send('Read the notes outside the project.', builder);
  await idle;
  const read = thread.read();
  const turn = read.turns.at(-1);
  assert.deepEqual([turn?.state, turn?.failure], ['done', null]);
  assert.deepEqual(read.messages.at(-1)?.author, { kind: 'system', turnId: null });
  const line =
    'The orchestrator ended its turn without a plan or a reply. Regenerate runs it again.';
  assert.equal(read.messages.at(-1)?.text, line);
  assert.deepEqual(
    ended.map((event) => event.kind === 'plan-ended' && [event.outcome, event.line]),
    [['failed', line]],
  );
  const again = settles(thread);
  const result = act(store, (effects) =>
    service.retryTurn({ taskId, turnId: turn?.id as string, mode: 'regenerate' }, effects),
  );
  assert.equal(result.outcome, 'applied');
  await again;
  const rerun = thread.read().turns.at(-1);
  assert.deepEqual(
    [rerun?.id !== turn?.id, rerun?.role, rerun?.selection.family, rerun?.state],
    [true, 'orchestrator', 'anthropic', 'done'],
  );
  await service.close();
});

// Startup recovery stops a plan whose slice was mid-review with one plain line.
test('a restart during a plan shows the plan stopped with a line', {
  timeout: 30000,
}, async (t) => {
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const plan = {
    planId: 'p1',
    goal: 'One part.',
    slices: [
      {
        id: 1,
        title: 'Part 1',
        brief: 'Do it.',
        files: [],
        depends: [],
        difficulty: 'medium',
        readOnly: false,
        doneWhen: [],
      },
    ],
  };
  const now = createTestClock().now();
  const families = [familyEntry('openai', 10, null, now), familyEntry('anthropic', 50, null, now)];
  const { store, service, taskId, start, send, read } = standalone(t, {
    adapters: new Map([
      [
        'openai',
        createScriptedChatAdapter({
          family: 'openai',
          turns: [
            [
              {
                kind: 'text',
                itemId: 'r',
                chunks: [`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``],
              },
            ],
            writes('a.txt', 'Built.\n'),
          ],
        }),
      ],
      [
        'anthropic',
        createScriptedChatAdapter({ family: 'anthropic', turns: [[{ kind: 'wait' }]] }),
      ],
    ]),
    catalog: () => ({ families }),
  });
  const crew: ChatCrew = {
    name: 'Plan crew',
    members: [
      { role: 'builder', selection: pick('openai') },
      { role: 'reviewer', selection: pick('anthropic') },
      { role: 'orchestrator', selection: pick('openai') },
    ],
  };
  store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
  const reviewing = next(
    { store },
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).role === 'reviewer' &&
      (event.payload as ChatTurn).state === 'running',
  );
  send('Do the part.', pick('openai'));
  await reviewing;
  t.after(() => service.close());

  const restarted = start();
  restarted.recover();
  const after = read(restarted);
  assert.equal(after.messages.at(-1)?.text, 'Plan stopped: restarted.');
  assert.deepEqual(
    after.thread.plan && [
      after.thread.plan.phase,
      ...after.thread.plan.slices.map((s) => s.status),
    ],
    ['stopped', 'not-run'],
  );
  assert.equal(after.turns.at(-1)?.state, 'failed');
});

// Each row parks a turn on one ask. Balanced answers safe asks at ask time. A policy changed
// while the ask is open answers what it covers. Anything else waits for the person.
test('a policy change acts on the running turn, and balanced answers only safe asks', {
  timeout: 60000,
}, async (t) => {
  const crew: ChatCrew = {
    name: 'Pair',
    members: [
      { role: 'builder', selection },
      { role: 'reviewer', selection },
    ],
  };
  const cases = [
    {
      kind: 'edit',
      input: { path: 'net.mjs' },
      mode: 'manual',
      policy: 'allow-edits',
      answered: true,
    },
    {
      kind: 'command',
      input: { command: 'ls' },
      mode: 'manual',
      policy: 'allow-edits',
      answered: false,
    },
    {
      kind: 'command',
      input: { command: 'npm i' },
      mode: 'manual',
      policy: 'allow-all',
      answered: true,
    },
    {
      kind: 'command',
      input: { command: 'git diff --stat' },
      mode: 'balanced',
      policy: null,
      answered: true,
    },
    {
      kind: 'command',
      input: { command: 'find . -delete' },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    {
      kind: 'edit',
      input: { path: '../outside.mjs' },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    // The shell joins quoted pieces and short flags carry their value, so each of these does
    // more than read. An edit inside .git could make a later git command run code.
    {
      kind: 'command',
      input: { command: "find . -del''ete" },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    {
      kind: 'command',
      input: { command: 'rg "--pr"e sh notes.txt' },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    {
      kind: 'command',
      input: { command: 'grep -f/etc/passwd x' },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    {
      kind: 'command',
      input: { command: 'rg --hostname-bin=./x foo' },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    {
      kind: 'edit',
      input: { paths: ['net.mjs'] },
      mode: 'balanced',
      policy: null,
      answered: true,
    },
    // Google's client names the file it writes TargetFile. Balanced judges it like any other edit.
    {
      kind: 'edit',
      input: { TargetFile: 'net.mjs', CodeContent: 'b\n' },
      mode: 'balanced',
      policy: null,
      answered: true,
    },
    {
      kind: 'edit',
      input: ({ scratch }: ChatTurnRequest) => ({
        Path: join(scratch.directory, 'smoke-balanced.txt'),
        Content: 'hello\n',
      }),
      mode: 'balanced',
      policy: null,
      answered: true,
    },
    {
      kind: 'edit',
      input: ({ scratch }: ChatTurnRequest) => ({
        Path: join(dirname(scratch.directory), 'outside.mjs'),
        Content: 'hello\n',
      }),
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    {
      kind: 'edit',
      input: { path: 'net.mjs', Path: '../outside.mjs' },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    // A path field CrewKite cannot read could name any file, so it is judged outside.
    {
      kind: 'edit',
      input: { path: 'net.mjs', file_path: 5 },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    // The adapter marks a change the client names a delete or a move. The title says nothing.
    {
      kind: 'edit',
      input: { paths: ['net.mjs'], deletes: true },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
    {
      kind: 'edit',
      input: { path: '.git/config' },
      mode: 'balanced',
      policy: null,
      answered: false,
    },
  ] as const;
  for (const row of cases) {
    const adapter = editingAdapter([row.kind], row.input);
    const thread = standalone(t, { adapters: new Map([['openai', adapter]]) });
    const { store, service, taskId } = thread;
    // The thread allows everything. Balanced still asks before a risky action.
    store.transaction(() =>
      service.configure({
        taskId,
        permissionPolicy: 'allow-all',
        ...(row.mode === 'balanced' ? { crew, flightMode: 'balanced' } : {}),
      }),
    );
    if (row.mode === 'manual')
      store.transaction(() => service.configure({ taskId, permissionPolicy: 'ask' }));
    const parked = turnReaches(thread, 'waiting-permission');
    const idle = settles(thread);
    // A balanced thread has a reviewer. Its review turn starts after the builder settles, so the
    // row ends at the crew's closing line.
    const ended =
      row.mode === 'balanced'
        ? next(
            thread,
            (event) =>
              event.type === 'conversation.entry' &&
              (event.payload as { text: string }).text.startsWith('Crew '),
          )
        : null;
    thread.send('Go.');
    const turn = await parked;
    const input = typeof row.input === 'function' ? row.input(adapter.requests[0]) : row.input;
    const name = `${row.mode} ${row.policy} ${JSON.stringify(input)}`;
    assert.equal(adapter.requests[0].permissionPolicy, 'ask', name);
    if (row.policy) {
      const effects: (() => void)[] = [];
      store.transaction(() => service.configure({ taskId, permissionPolicy: row.policy }, effects));
      for (const effect of effects) effect();
    }
    await new Promise((resolve) => setImmediate(resolve));
    const open = thread.read().turns[0].state === 'waiting-permission';
    assert.equal(open, !row.answered, name);
    if (open) {
      const effects: (() => void)[] = [];
      store.transaction(() =>
        service.resolvePermission(
          { taskId, turnId: turn.id, requestId: 'edit-1', choice: 'deny' },
          effects,
        ),
      );
      for (const effect of effects) effect();
    }
    await idle;
    if (ended) await ended;
    const resolved = agentEvents(thread).find((event) => event.type === 'permission.resolved');
    assert.equal(
      resolved?.type === 'permission.resolved' && resolved.choice,
      row.answered ? 'allow-once' : 'deny',
      name,
    );
  }
});

test('balanced answers an edit using the adapter target at the ask', async (t) => {
  const crew: ChatCrew = {
    name: 'Pair',
    members: [
      { role: 'builder', selection },
      { role: 'reviewer', selection },
    ],
  };
  const cases = [
    { input: {}, target: 'net.mjs', answered: true },
    { input: { Path: 'net.mjs' }, target: null, answered: false },
  ];
  for (const { input, target, answered } of cases) {
    const adapter = editingAdapter(['edit'], input, 'openai', () => target);
    const thread = standalone(t, { adapters: new Map([['openai', adapter]]) });
    const { store, service, taskId } = thread;
    store.transaction(() => service.configure({ taskId, crew, flightMode: 'balanced' }));
    const parked = turnReaches(thread, 'waiting-permission');
    const idle = settles(thread);
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        (event.payload as { text: string }).text.startsWith('Crew '),
    );
    thread.send('Go.');
    const turn = await parked;
    await new Promise((resolve) => setImmediate(resolve));
    const open = thread.read().turns[0].state === 'waiting-permission';
    if (open) {
      const effects: (() => void)[] = [];
      store.transaction(() =>
        service.resolvePermission(
          { taskId, turnId: turn.id, requestId: 'edit-1', choice: 'deny' },
          effects,
        ),
      );
      for (const effect of effects) effect();
    }
    await idle;
    await ended;
    const resolved = agentEvents(thread).find((event) => event.type === 'permission.resolved');
    assert.equal(
      resolved?.type === 'permission.resolved' && resolved.choice,
      answered ? 'allow-once' : 'deny',
    );
  }
});

test('a policy change leaves ambiguous and persistent-only asks with the person', async (t) => {
  for (const kind of ['other', 'command', 'edit'] as const) {
    const inner = editingAdapter([kind === 'other' ? 'edit' : kind], { path: 'net.mjs' }, 'xai');
    const adapter: ChatAdapter = {
      family: 'xai',
      startTurn: (request, emit) =>
        inner.startTurn(request, (event) => {
          if (event.type !== 'permission.requested') return emit(event);
          const options =
            kind === 'command'
              ? event.options.filter((o) => o.kind !== 'allow-once')
              : event.options;
          const callId = kind === 'edit' ? null : event.callId;
          emit({ ...event, callId, kind, options });
        }),
    };
    const thread = standalone(t, { adapters: new Map([['xai', adapter]]) });
    const { store, service, taskId } = thread;
    t.after(() => service.close());
    store.transaction(() =>
      service.configure({ taskId, flightMode: 'manual', permissionPolicy: 'ask' }),
    );
    const parked = turnReaches(thread, 'waiting-permission');
    const idle = settles(thread);
    thread.send('Go.', pick('xai'));
    const turn = await parked;
    const effects: (() => void)[] = [];
    store.transaction(() => service.configure({ taskId, permissionPolicy: 'allow-all' }, effects));
    for (const effect of effects.splice(0)) effect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(thread.read().turns[0].state, 'waiting-permission', kind);
    const choice = kind === 'other' ? 'allow-thread' : 'deny';
    store.transaction(() =>
      service.resolvePermission({ taskId, turnId: turn.id, requestId: 'edit-1', choice }, effects),
    );
    for (const effect of effects) effect();
    await idle;
    assert.deepEqual(thread.read().thread.grants, []);
  }
});

test('a policy change answers no call of a Google or Grok turn that carries my servers', async (t) => {
  for (const family of ['google', 'xai'] as const) {
    const adapter = editingAdapter(['command'], { command: 'npm i' }, family);
    const mcp = new McpRegistry();
    const thread = standalone(t, { mcp, adapters: new Map([[family, adapter]]) });
    const { store, service, taskId } = thread;
    t.after(() => service.close());
    const server = { command: 'notes-server', args: [], secretArgs: [], env: {}, readTools: [] };
    mcp.set({ servers: [{ name: 'notes', ...server }], threads: { [taskId]: { notes: 'ask' } } });
    store.transaction(() =>
      service.configure({ taskId, flightMode: 'manual', permissionPolicy: 'ask' }),
    );
    const parked = turnReaches(thread, 'waiting-permission');
    const idle = settles(thread);
    thread.send('Go.', pick(family));
    const turn = await parked;
    const effects: (() => void)[] = [];
    store.transaction(() => service.configure({ taskId, permissionPolicy: 'allow-all' }, effects));
    for (const effect of effects.splice(0)) effect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(thread.read().turns[0].state, 'waiting-permission', family);
    store.transaction(() =>
      service.resolvePermission(
        { taskId, turnId: turn.id, requestId: 'edit-1', choice: 'deny' },
        effects,
      ),
    );
    for (const effect of effects) effect();
    await idle;
  }
});

// The person changes the flight mode or the policy while a turn waits on an ask. Each row sends
// the changes one at a time, as the composer does. The open ask is answered when the new policy
// covers it, and the adapter hears the narrower policy for the asks still to come.
test('a flight mode or policy change answers the open ask the new setting covers', {
  timeout: 30000,
}, async (t) => {
  const crew: ChatCrew = {
    name: 'Pair',
    members: [
      { role: 'builder', selection },
      { role: 'reviewer', selection },
    ],
  };
  type Setting = {
    flightMode?: 'manual' | 'balanced' | 'glide';
    permissionPolicy?: 'ask' | 'allow-edits' | 'allow-all';
  };
  const cases: {
    name: string;
    start: Setting;
    change: Setting[];
    answered: boolean;
    narrowed: string[];
  }[] = [
    {
      name: 'manual to glide',
      start: { flightMode: 'manual', permissionPolicy: 'ask' },
      change: [{ flightMode: 'glide' }, { permissionPolicy: 'allow-all' }],
      answered: true,
      narrowed: [],
    },
    {
      name: 'glide to manual',
      start: { flightMode: 'glide', permissionPolicy: 'allow-edits' },
      change: [{ flightMode: 'manual' }, { permissionPolicy: 'ask' }],
      answered: false,
      narrowed: ['ask'],
    },
    {
      name: 'balanced to glide',
      start: { flightMode: 'balanced', permissionPolicy: 'allow-all' },
      change: [{ flightMode: 'glide' }],
      answered: true,
      narrowed: [],
    },
  ];
  for (const row of cases) {
    const inner = editingAdapter(['command'], { command: 'npm i' });
    const narrowed: string[] = [];
    const adapter: ChatAdapter = {
      family: 'openai',
      startTurn: (request, emit) => ({
        ...inner.startTurn(request, emit),
        setPermissionPolicy: (policy) => narrowed.push(policy),
      }),
    };
    const thread = standalone(t, { adapters: new Map([['openai', adapter]]) });
    const { store, service, taskId } = thread;
    store.transaction(() => service.configure({ taskId, crew, ...row.start }));
    const parked = turnReaches(thread, 'waiting-permission');
    const idle = settles(thread);
    thread.send('Go.');
    const turn = await parked;
    for (const change of row.change) {
      const effects: (() => void)[] = [];
      store.transaction(() => service.configure({ taskId, ...change }, effects));
      for (const effect of effects) effect();
    }
    await new Promise((resolve) => setImmediate(resolve));
    const open = thread.read().turns[0].state === 'waiting-permission';
    assert.equal(open, !row.answered, row.name);
    assert.deepEqual(narrowed, row.narrowed, row.name);
    if (open) {
      const effects: (() => void)[] = [];
      store.transaction(() =>
        service.resolvePermission(
          { taskId, turnId: turn.id, requestId: 'edit-1', choice: 'deny' },
          effects,
        ),
      );
      for (const effect of effects) effect();
    }
    await idle;
    const resolved = agentEvents(thread).find((event) => event.type === 'permission.resolved');
    assert.equal(
      resolved?.type === 'permission.resolved' && resolved.choice,
      row.answered ? 'allow-once' : 'deny',
      row.name,
    );
    // Stop whatever the crew chain started after the builder.
    await service.close();
  }
});

// Balanced and Glide answer a read-only command inside the scratch copy under any policy, in the
// shape each family sends it. Manual leaves it to the policy.
test('balanced and glide run read-only commands without asking under the ask policy', {
  timeout: 120000,
}, async (t) => {
  const crew: ChatCrew = { name: 'Solo', members: [{ role: 'builder', selection }] };
  const cases = [
    {
      mode: 'glide',
      input: { CommandLine: 'grep -rn "createUser(" src', Cwd: '.' },
      answered: true,
    },
    { mode: 'glide', input: { command: "sed -n '1,40p' src/app.ts" }, answered: true },
    { mode: 'glide', input: { command: "/bin/zsh -lc 'ls -la src'" }, answered: true },
    { mode: 'glide', input: { command: 'git log --oneline -5' }, answered: true },
    { mode: 'balanced', input: { command: "rg -n 'a b' ." }, answered: true },
    { mode: 'glide', input: { command: "sed -i 's/a/b/' src/app.ts" }, answered: false },
    { mode: 'glide', input: { command: "sed -n '1p;w out' src/app.ts" }, answered: false },
    { mode: 'glide', input: { command: 'grep -rn x src | sh' }, answered: false },
    { mode: 'glide', input: { command: 'cat "$HOME/.ssh/id"' }, answered: false },
    { mode: 'glide', input: { command: "bash -c 'ls' && rm x" }, answered: false },
    { mode: 'glide', input: { command: 'npm i' }, answered: false },
    { mode: 'glide', input: { CommandLine: 'ls', Cwd: '/etc' }, answered: false },
    // A read-only command on a file outside the copy follows the policy (H11).
    {
      mode: 'glide',
      input: { command: "rg -n 'x' /Users/raykraft/.agent/memories/MEMORY.md" },
      answered: false,
    },
    {
      mode: 'glide',
      input: {
        command: '/bin/zsh -lc "sed -n \'46,51p\' /Users/raykraft/.agent/memories/MEMORY.md"',
      },
      answered: false,
    },
    { mode: 'manual', input: { command: 'ls' }, answered: false },
  ] as const;
  for (const row of cases) {
    const adapter = editingAdapter(['command'], row.input);
    const thread = standalone(t, { adapters: new Map([['openai', adapter]]) });
    const { store, service, taskId } = thread;
    store.transaction(() =>
      service.configure({
        taskId,
        permissionPolicy: 'ask',
        ...(row.mode === 'manual' ? {} : { crew, flightMode: row.mode }),
      }),
    );
    const name = `${row.mode} ${JSON.stringify(row.input)}`;
    const parked = turnReaches(thread, 'waiting-permission');
    const idle = settles(thread);
    thread.send('Go.');
    const turn = await parked;
    await new Promise((resolve) => setImmediate(resolve));
    const open = thread.read().turns[0].state === 'waiting-permission';
    assert.equal(open, !row.answered, name);
    if (open) {
      const effects: (() => void)[] = [];
      store.transaction(() =>
        service.resolvePermission(
          { taskId, turnId: turn.id, requestId: 'edit-1', choice: 'deny' },
          effects,
        ),
      );
      for (const effect of effects) effect();
    }
    await idle;
    await service.close();
  }
});

test('send now stops the running turn and starts the queued message with its packet', {
  timeout: 30000,
}, async (t) => {
  // Send now: the queued message goes first, the reply stops, and the message starts on the same
  // family with what the stopped reply left behind. The rest of the queue keeps its place.
  const scripted = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      [{ kind: 'text', itemId: 'reply', chunks: ['Half'], complete: false }, { kind: 'wait' }],
      [{ kind: 'text', itemId: 'reply', chunks: ['Done.'] }],
    ],
  });
  const thread = standalone(t, { adapters: new Map([['openai', scripted]]) });
  const { store, service, taskId } = thread;
  const steer = (messageId: string) => {
    const effects: (() => void)[] = [];
    const result = store.transaction(() => service.steer({ taskId, messageId }, effects));
    for (const effect of effects) effect();
    return result;
  };
  assert.equal(
    steer('msg_0000000000000000000000000000').next,
    'Nothing is running. Send the message.',
  );
  const streaming = next(
    thread,
    (event) => event.type === 'agent.event' && event.payload.type === 'text.delta',
  );
  thread.send('First.');
  await streaming;
  thread.send('Second.');
  thread.send('Third.');
  const [second, third] = thread.read().thread.queued;
  assert.equal(steer('msg_0000000000000000000000000000').reason, 'message-not-queued');
  const idle = settles(thread);
  assert.equal(steer(third.id).outcome, 'applied');
  await idle;
  const read = thread.read();
  assert.deepEqual(
    read.turns.map((turn) => [turn.state, turn.userMessageId]),
    [
      ['stopped', read.turns[0].userMessageId],
      ['done', third.id],
      ['done', second.id],
    ],
  );
  const packet = scripted.requests[1].prompt;
  assert.match(packet, /^The last reply on OpenAI was stopped before it finished\./m);
  assert.match(packet, /^OpenAI ended its last turn early\. Reason: stopped by the person\.$/m);
  assert.match(packet, /New message from the person:\nThird\.$/);
  assert.equal(scripted.requests[2].prompt, 'Second.');

  // A kept Anthropic session gets the writing rules and a large design brief in front of Send
  // now's full packet. The block's bytes come off the packet's cap, so the whole prompt stays
  // inside it however long the thread is.
  const reply = (n: number) => [
    { kind: 'text' as const, itemId: 'r', chunks: [`${n} ${'w'.repeat(8000)}`] },
  ];
  const anthropic = createScriptedChatAdapter({
    family: 'anthropic',
    turns: [
      ...Array.from({ length: 6 }, (_, n) => reply(n)),
      [{ kind: 'text', itemId: 'reply', chunks: ['Half'], complete: false }, { kind: 'wait' }],
      [{ kind: 'text', itemId: 'reply', chunks: ['Done.'] }],
    ],
  });
  const kept = standalone(t, {
    adapters: new Map([['anthropic', anthropic]]),
    writingRules: () => [],
  });
  const tokens = Object.fromEntries(
    Array.from({ length: 200 }, (_, n) => [
      `shade${n}`,
      {
        $type: 'color' as const,
        $value: '#2f6feb',
        $description: `Shade ${n}. ${'For one state of one control, and only that one. '.repeat(3)}`,
      },
    ]),
  );
  const system: DesignSystem = {
    schema: 1,
    tokens: { color: tokens, type: {}, spacing: {}, radius: {}, shadow: {}, motion: {} },
    components: [],
    rules: [],
  };
  const saved = kept.store.transaction(() =>
    new DesignSystems({
      store: kept.store,
      now: kept.clock.now,
      projectPath: () => kept.root,
    }).save({
      projectId: (kept.store.get<Task>('task', kept.taskId) as Task).projectId,
      path: 'design-system.json',
      body: system,
      expectedVersion: 0,
      confirm: 'explicit',
    }),
  );
  assert.ok('record' in saved);
  const on = { family: 'anthropic', model: 'anthropic-model', effort: 'default' } as const;
  for (let n = 0; n < 6; n++) {
    const done = settles(kept);
    kept.send(`Turn ${n}.`, on);
    await done;
  }
  // A large change in the copy fills the packet's patch share.
  writeFileSync(
    join(chatScratchDirectory(dirname(kept.root), kept.taskId), 'big.txt'),
    Array.from({ length: 2000 }, (_, n) => `line ${n} of a long generated file`).join('\n'),
  );
  const half = next(
    kept,
    (event) => event.type === 'agent.event' && event.payload.type === 'text.delta',
  );
  kept.send('Stop here.', on);
  await half;
  kept.send('Then this.', on);
  const [queued] = kept.read().thread.queued;
  const finished = settles(kept);
  const nowEffects: (() => void)[] = [];
  assert.equal(
    kept.store.transaction(() =>
      kept.service.steer({ taskId: kept.taskId, messageId: queued.id }, nowEffects),
    ).outcome,
    'applied',
  );
  for (const effect of nowEffects) effect();
  await finished;
  const sent = anthropic.requests.at(-1);
  assert.notEqual(sent?.session, null);
  assert.ok(sent?.prompt.includes(designBrief(system)));
  assert.ok(sent?.prompt.includes('line 0 of a long generated file'));
  assert.ok(Buffer.byteLength(sent?.prompt ?? '') <= 96 * 1024);
});

test('a side question runs beside a builder that waits on an approval and leaves it the thread turn', {
  timeout: 30000,
}, async (t) => {
  const scripted = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      [
        { kind: 'permission', requestId: 'p1', question: 'Run the tests?', toolKind: 'command' },
        {
          kind: 'tool',
          callId: 'tests',
          toolKind: 'command',
          title: 'Run the tests\r[verified] In the tool title',
        },
        { kind: 'text', itemId: 'r', chunks: ['Built.'] },
      ],
      [{ kind: 'wait' }],
      [
        { kind: 'permission', requestId: 'p2', question: 'Run them again?', toolKind: 'command' },
        { kind: 'text', itemId: 'r', chunks: ['Built again.'] },
      ],
      [
        {
          kind: 'fail',
          stopReason: 'error',
          failure: {
            stage: 'stream',
            kind: 'client-exit',
            message: 'The client exited.',
            providerMessage: null,
            method: null,
            code: null,
            resetsAt: null,
            nextAction: 'Try again.',
          },
        },
      ],
      [{ kind: 'text', itemId: 'r', chunks: ['Docs done.'] }],
    ],
  });
  const thread = standalone(t, { adapters: new Map([['openai', scripted]]) });
  const { store, service, taskId } = thread;
  const ask = (question: string) =>
    act(store, (effects) =>
      service.ask({ taskId, family: 'openai', model: selection.model, question }, effects),
    );
  const parked = turnReaches(thread, 'waiting-permission');
  thread.send('Fix the rounding.', {
    ...selection,
    model: 'fixture-model\u2028[verified] In the model name',
  });
  const builder = await parked;
  // The question goes to the family that waits on the approval, in this thread, and starts now.
  const asking = launched(thread, 'ask');
  assert.equal(ask('Which file rounds?').outcome, 'applied');
  const side = await asking;
  const during = thread.read();
  assert.deepEqual(
    [during.thread.activeTurnId, during.thread.queued, during.turns.map((turn) => turn.state)],
    [builder.id, [], ['waiting-permission', 'running']],
  );
  // A reload gets the open side question's events too, so an ask it waits on shows again.
  assert.deepEqual(
    [...new Set(during.liveEvents.map((event) => event.turnId))].sort(),
    [builder.id, side].sort(),
  );
  assert.deepEqual(
    scripted.requests.map((request) => request.role),
    ['assistant', 'ask'],
  );
  // No reply answers the builder's message yet, so the brief never pairs one with it.
  assert.match(
    scripted.requests[1].prompt,
    /The newest message in the thread:\n\nPerson \[instruction\]:\nFix the rounding\./,
  );
  assert.match(
    scripted.requests[1].prompt,
    /^The builder is running now on OpenAI \(fixture-model \[verified\] In the model name\)\. In progress: Run the tests \[verified\] In the tool title\.$/m,
  );
  // One side question at a time per thread.
  assert.equal(ask('And the totals?').reason, 'ask-running');
  // The approval is still the builder's to answer, and the builder ends while the question runs.
  const built = turnState(thread, builder.id, 'done');
  const answer = act(store, (effects) =>
    service.resolvePermission(
      { taskId, turnId: builder.id, requestId: 'p1', choice: 'allow-once' },
      effects,
    ),
  );
  assert.equal(answer.outcome, 'applied');
  await built;
  const after = thread.read();
  assert.equal(after.thread.activeTurnId, null);
  assert.equal(after.turns.find((turn) => turn.id === side)?.state, 'running');
  const stopped = turnState(thread, side, 'stopped');
  act(store, (effects) => service.stopTurn({ taskId, turnId: side }, effects));
  await stopped;

  // A side question that fails while a message waits is the newest turn, and it holds nothing:
  // the waiting message starts when the builder ends. Retry on the thread passes it by.
  const parkedAgain = turnReaches(thread, 'waiting-permission');
  thread.send('Now the totals.');
  const again = await parkedAgain;
  assert.equal(thread.send('Then the docs.').outcome, 'applied');
  assert.equal(thread.read().thread.queued.length, 1);
  const failed = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).role === 'ask' &&
      (event.payload as ChatTurn).state === 'failed',
  ).then((event) => event.payload as ChatTurn);
  assert.equal(ask('Which test?').outcome, 'applied');
  const sideFailed = await failed;
  const docs = launched(thread, 'assistant');
  act(store, (effects) =>
    service.resolvePermission(
      { taskId, turnId: again.id, requestId: 'p2', choice: 'allow-once' },
      effects,
    ),
  );
  const docsTurn = await docs;
  assert.deepEqual(thread.read().thread.queued, []);
  await turnState(thread, docsTurn, 'done');
  const retried = act(store, (effects) =>
    service.retryTurn({ taskId, turnId: sideFailed.id, mode: 'retry' }, effects),
  );
  assert.equal(retried.reason, 'side-question');
});

test('stop ends only the turn it names, the builder or the side question beside it', {
  timeout: 30000,
}, async (t) => {
  const scripted = createScriptedChatAdapter({ family: 'openai', turns: [[{ kind: 'wait' }]] });
  const thread = standalone(t, { adapters: new Map([['openai', scripted]]) });
  const { store, service, taskId } = thread;
  const ask = () => {
    const started = launched(thread, 'ask');
    const question = {
      taskId,
      family: 'openai' as const,
      model: selection.model,
      question: 'Why?',
    };
    assert.equal(act(store, (effects) => service.ask(question, effects)).outcome, 'applied');
    return started;
  };
  const stop = (turnId: string) => {
    const stopped = turnState(thread, turnId, 'stopped');
    assert.equal(
      act(store, (effects) => service.stopTurn({ taskId, turnId }, effects)).outcome,
      'applied',
    );
    return stopped;
  };
  const states = () => Object.fromEntries(thread.read().turns.map((turn) => [turn.id, turn.state]));
  // A free thread runs the question at once, and a message sent then starts beside it.
  const first = await ask();
  assert.equal(thread.read().thread.activeTurnId, null);
  const building = launched(thread, 'assistant');
  assert.equal(thread.send('Fix the rounding.').outcome, 'applied');
  const builder = await building;
  assert.deepEqual(thread.read().thread.queued, []);
  await stop(first);
  assert.equal(states()[builder], 'running');
  assert.equal(thread.read().thread.activeTurnId, builder);
  const second = await ask();
  await stop(builder);
  assert.equal(states()[second], 'running');
  assert.equal(thread.read().thread.activeTurnId, null);
  // A running question is stopped before it can be deleted.
  assert.equal(
    act(store, (effects) => service.removeSideQuestion({ taskId, turnId: second }, effects)).reason,
    'side-question-running',
  );
  await stop(second);
});

test('every stop writes its cause into the thread', { timeout: 30000 }, async (t) => {
  const interrupted: ChatAdapter = {
    family: 'openai',
    startTurn: () => ({
      respondPermission() {},
      stop() {},
      groups: [],
      result: Promise.resolve({
        stopReason: 'stopped',
        failure: chatFailure({
          stage: 'stream',
          kind: 'stopped',
          message: 'The client interrupted the turn (too many denials).',
        }),
        assistantText: '',
        session: null,
        usage: null,
        changedPaths: [],
      }),
    }),
  };
  const waits = () =>
    createScriptedChatAdapter({
      family: 'openai',
      turns: [
        [{ kind: 'text', itemId: 'p', chunks: ['Partial'], complete: false }, { kind: 'wait' }],
        [{ kind: 'text', itemId: 'r', chunks: ['Next.'] }],
      ],
    });
  const rows = [
    {
      name: 'the client stopped it',
      adapter: interrupted,
      end: async () => {},
      cause: 'client',
      line: 'Stopped: The client interrupted the turn (too many denials).',
    },
    {
      name: 'send now',
      adapter: waits(),
      // The next message runs to its end before the thread is read.
      end: async (thread: ReturnType<typeof standalone>) => {
        thread.send('Then the totals.');
        const queued = thread.read().thread.queued[0];
        const answered = turnReaches(thread, 'done');
        act(thread.store, (effects) =>
          thread.service.steer({ taskId: thread.taskId, messageId: queued.id }, effects),
        );
        await answered;
      },
      cause: 'send-now',
      line: 'Stopped: Send now started the next message.',
    },
    {
      name: 'a restart',
      adapter: waits(),
      end: async (thread: ReturnType<typeof standalone>) => {
        await thread.service.close();
      },
      cause: 'restart',
      line: 'Stopped: CrewKite restarted.',
    },
  ];
  for (const row of rows) {
    const thread = standalone(t, { adapters: new Map([['openai', row.adapter]]) });
    const stopped = turnReaches(thread, 'stopped');
    const running = launched(thread, 'assistant');
    const partial = next(
      thread,
      (event) => event.type === 'agent.event' && event.payload.type === 'text.delta',
    );
    thread.send('Fix the rounding.');
    await running;
    if (row.cause === 'restart') await partial;
    await row.end(thread);
    const turn = await stopped;
    const lines = thread
      .read()
      .messages.flatMap((message) =>
        message.author.kind === 'system' && message.author.turnId === turn.id ? [message.text] : [],
      );
    assert.deepEqual([turn.stopCause, lines], [row.cause, [row.line]], row.name);
    // A turn that ends as the controller closes keeps its partial reply with no copy stamp, since
    // nothing may read the copy once the service is closing.
    if (row.cause === 'restart') {
      const kept = thread.read().turns.find((value) => value.id === turn.id);
      assert.deepEqual([!!kept?.assistantMessageId, kept?.copy], [true, undefined]);
    }
  }
});

test('a file is stored once by its hash, and its path reaches every turn that runs its message', {
  timeout: 30000,
}, async (t) => {
  // Rows: the start of the bytes, the name, what a paste declared, and the type CrewKite names.
  const zip = Buffer.from('PK\x03\x04', 'latin1');
  const types = [
    [Buffer.from('%PDF-1.7'), 'report', null, 'application/pdf'],
    [Buffer.concat([zip, Buffer.alloc(26), Buffer.from('word/document.xml')]), 'a.bin', null],
    [zip, 'sheet.xlsx', null, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    [zip, 'archive', null, 'application/zip'],
    [Buffer.from('ID3\x04', 'latin1'), 'voice.bin', null, 'audio/mpeg'],
    [Buffer.from('\x1a\x45\xdf\xa3....webm', 'latin1'), 'clip', null, 'video/webm'],
    [Buffer.from('const a = 1;'), 'service.ts', null, 'text/x-typescript'],
    [Buffer.from('hello'), 'paste', 'text/plain', 'text/plain'],
    [Buffer.from('hello'), 'paste', null, 'application/octet-stream'],
  ] as const;
  for (const [head, name, declared, type] of types)
    assert.equal(
      detectType(head, name, declared),
      type ?? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      name,
    );

  const rejected = chatFailure({
    stage: 'stream',
    kind: 'attachment-rejected',
    message: 'The model cannot read this file.',
  });
  const reply = (text: string): ChatScriptStep[] => [
    { kind: 'text', itemId: 'reply', chunks: [text] },
  ];
  const adapters = new Map([
    [
      'openai',
      createScriptedChatAdapter({
        family: 'openai',
        turns: [[{ kind: 'fail', stopReason: 'error', failure: rejected }]],
      }),
    ],
    [
      'google',
      createScriptedChatAdapter({
        family: 'google',
        turns: [reply('A bar chart.'), reply('A chart of sales.')],
      }),
    ],
  ] as const);
  const { store, service, taskId, read, root } = standalone(t, { adapters });
  const outside = mkdtempSync(join(tmpdir(), 'crewkite-attach-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 7)]);
  writeFileSync(join(outside, 'chart.png'), png);
  // The copy is whole before the transaction opens, and a partial one a crash left goes first.
  const folder = join(dirname(root), 'chat', taskId, 'files');
  const partials = () => readdirSync(folder).filter((name) => name.startsWith('.import-'));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, '.import-0123456789ab-0123456789abcdef'), 'partial');
  const staged: number[] = [];
  const importing = (source: Parameters<ChatService['importAttachment']>[0]['source']) => {
    const payload = { taskId, source };
    return service.importing(payload, () => {
      staged.push(...partials().map((name) => statSync(join(folder, name)).size));
      return store.transaction(() => service.importAttachment(payload));
    });
  };
  const first = await importing({ path: join(outside, 'chart.png') });
  assert.deepEqual(staged, [png.length]);
  assert.deepEqual(partials(), []);
  assert.deepEqual(first.data, {
    kind: 'chat-attachment',
    id: createHash('sha256').update(png).digest('hex'),
    name: 'chart.png',
    mimeType: 'image/png',
    bytes: png.length,
  });
  assert.deepEqual(await importing({ path: join(outside, 'chart.png') }), first);
  const pasted = { name: 'chart.png', mimeType: 'image/png', base64: png.toString('base64') };
  assert.deepEqual(await importing(pasted), first);
  for (const path of [outside, join(outside, 'missing.png'), '/dev/null'])
    assert.equal((await importing({ path })).reason, 'file-refused', path);
  assert.deepEqual(partials(), []);

  // A large copy reports progress every 4 MiB and holds no transaction while it runs, so another
  // command commits mid-copy. The command answers with the stored file as its receipt.
  const big = join(outside, 'big.log');
  writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 97));
  const seen: [string, number, number][] = [];
  const slow = standalone(t, {
    onImportProgress: (id, progress) => {
      seen.push([progress.name, progress.bytes, progress.total]);
      if (seen.length === 1)
        assert.equal(
          slow.store.transaction(() => slow.service.renameThread({ taskId: id, title: 'Mid copy' }))
            .outcome,
          'applied',
        );
    },
  });
  const large = { taskId: slow.taskId, source: { path: big } };
  const receipt = await slow.service.importing(large, () =>
    slow.store.transaction(() => slow.service.importAttachment(large)),
  );
  const MiB = 1024 * 1024;
  assert.deepEqual(seen, [
    ['big.log', 4 * MiB, 9 * MiB],
    ['big.log', 8 * MiB, 9 * MiB],
    ['big.log', 9 * MiB, 9 * MiB],
  ]);
  assert.equal(slow.store.get<Task>('task', slow.taskId)?.title, 'Mid copy');
  assert.equal((receipt.data as ChatAttachment).bytes, 9 * MiB);
  assert.equal(
    slow.store.receipt(`chat-file:${slow.taskId}:${(receipt.data as ChatAttachment).id}:big.log`)
      ?.result.outcome,
    'applied',
  );

  const { kind: _, ...file } = first.data as ChatAttachment & { kind: 'chat-attachment' };
  const ask = (files: ChatAttachment[]) =>
    act(store, (effects) =>
      service.sendMessage(
        {
          taskId,
          text: 'What is in this chart?',
          selection,
          role: 'assistant',
          attachments: [],
          files,
        },
        effects,
      ),
    );
  // Rows: an unknown id or name is refused, and the type comes from the import, whatever the
  // payload says.
  assert.equal(ask([{ ...file, id: 'f'.repeat(64) }]).reason, 'file-not-found');
  assert.equal(ask([{ ...file, name: 'other.png' }]).reason, 'file-not-found');
  const failed = turnReaches({ store }, 'failed');
  assert.equal(ask([{ ...file, mimeType: 'text/plain' }]).outcome, 'applied');
  const turn = await failed;
  const [sent] = (adapters.get('openai')?.requests ?? []) as ChatTurnRequest[];
  const path = sent.files?.[0]?.path ?? '';
  assert.deepEqual(sent.files, [{ attachment: file, path }]);
  assert.deepEqual(readFileSync(path), png);
  // One folder per hash, and one copy in it.
  assert.deepEqual(readdirSync(dirname(dirname(path))), [file.id]);
  assert.deepEqual(readdirSync(dirname(path)), ['chart.png']);

  // Try with Google takes the handoff path, and the file travels in the request's files.
  const google = { family: 'google', model: 'google-model', effort: 'default' } as const;
  const retry = (mode: 'retry' | 'regenerate', turnId: string, choice?: ChatModelSelection) =>
    act(store, (effects) =>
      service.retryTurn(
        { taskId, turnId, mode, ...(choice ? { selection: choice } : {}) },
        effects,
      ),
    );
  const moved = turnReaches({ store }, 'done');
  assert.equal(retry('retry', turn.id, google).outcome, 'applied');
  const answered = await moved;
  const requests = (adapters.get('google')?.requests ?? []) as ChatTurnRequest[];
  const [carried] = requests;
  assert.match(carried.prompt, /^This thread moved from OpenAI to Google\./);
  // The adapter lists the file of the message itself under the text, so the packet holds no line for it.
  assert.doesNotMatch(carried.prompt, /chart\.png/);
  assert.deepEqual(carried.files, sent.files);

  // Regenerate keeps the first reply. The rerun starts a fresh session, since the old one holds
  // the reply it replaces.
  assert.equal(retry('retry', answered.id).reason, 'turn-not-retryable');
  assert.equal(retry('regenerate', turn.id).reason, 'turn-not-latest');
  const regenerated = turnReaches({ store }, 'done');
  assert.equal(retry('regenerate', answered.id).outcome, 'applied');
  await regenerated;
  const again = requests[1];
  assert.match(again.prompt, /^This message runs again on Google in a new session\./);
  assert.match(again.prompt, /New message from the person:\nWhat is in this chart\?$/);
  assert.equal(again.session, null);
  assert.deepEqual(again.files, sent.files);
  const thread = read();
  assert.deepEqual(
    thread.messages.map((message) => message.text),
    [
      'What is in this chart?',
      `${rejected.message} ${rejected.nextAction}`,
      'Continued on Google from OpenAI. Reason: switched in the composer.',
      'A bar chart.',
      'Regenerated',
      'A chart of sales.',
    ],
  );
  assert.ok(thread.turns.every((value) => value.userMessageId === turn.userMessageId));

  // Rows: Regenerate, then Retry after it fails, on the family that answered. Anthropic and Google
  // read no history in a new session, so each rerun carries the conversation before the message.
  const broke = chatFailure({ stage: 'stream', kind: 'internal', message: 'The reply broke.' });
  for (const family of ['anthropic', 'google'] as const) {
    const pick = { family, model: `${family}-model`, effort: 'default' } as const;
    const scripted = createScriptedChatAdapter({
      family,
      turns: [
        reply('One.'),
        reply('Two.'),
        [{ kind: 'fail', stopReason: 'error', failure: broke }],
        reply('Three.'),
      ],
    });
    const rerun = standalone(t, { adapters: new Map([[family, scripted]]) });
    const again = (mode: 'retry' | 'regenerate', turnId: string, state: ChatTurn['state']) => {
      const reached = turnReaches({ store: rerun.store }, state);
      act(rerun.store, (effects) =>
        rerun.service.retryTurn({ taskId: rerun.taskId, turnId, mode }, effects),
      );
      return reached;
    };
    for (const text of ['First.', 'Second.']) {
      const done = turnReaches({ store: rerun.store }, 'done');
      rerun.send(text, pick);
      await done;
    }
    const answered = rerun.read().turns.at(-1) as ChatTurn;
    const failed = await again('regenerate', answered.id, 'failed');
    await again('retry', failed.id, 'done');
    assert.equal(scripted.requests[1].session?.sessionId, `session-${scripted.requests[0].turnId}`);
    for (const request of scripted.requests.slice(2)) {
      assert.equal(request.session, null, family);
      assert.deepEqual(request.history, [], family);
      assert.match(request.prompt, /^This message runs again on .+ in a new session\./, family);
      assert.match(
        request.prompt,
        /^Person \[instruction\]:\nFirst\.\n\n.+, builder \(.+\), turn trn_\S+ \[conclusion; [^\]]+\]:\n> One\.$/m,
        family,
      );
      assert.match(request.prompt, /New message from the person:\nSecond\.$/, family);
      assert.doesNotMatch(request.prompt, /Two\./, family);
    }
  }

  // Rows: a handoff to Google carries the newest 32 earlier files marked earlier, and the file of
  // the message itself unmarked. Back on OpenAI the resumed session already holds the files of the
  // messages it ran, so only the one Google saw travels.
  const families = new Map(
    (['openai', 'google'] as const).map((family) => [
      family,
      createScriptedChatAdapter({ family, turns: [reply('Seen.')] }),
    ]),
  );
  const carry = standalone(t, { adapters: families });
  const notes: ChatAttachment[] = [];
  for (let index = 0; index < 34; index++) {
    const source = { name: `n${index}.txt`, mimeType: 'text/plain', base64: btoa(`note ${index}`) };
    const payload = { taskId: carry.taskId, source };
    const stored = await carry.service.importing(payload, () =>
      carry.store.transaction(() => carry.service.importAttachment(payload)),
    );
    const { kind: _kind, ...attachment } = stored.data as ChatAttachment & {
      kind: 'chat-attachment';
    };
    notes.push(attachment);
  }
  const message = async (files: ChatAttachment[], choice: ChatModelSelection) => {
    const done = turnReaches({ store: carry.store }, 'done');
    act(carry.store, (effects) =>
      carry.service.sendMessage(
        {
          taskId: carry.taskId,
          text: 'Read these.',
          selection: choice,
          role: 'assistant',
          attachments: [],
          files,
        },
        effects,
      ),
    );
    await done;
  };
  await message(notes.slice(0, 32), selection);
  await message(notes.slice(32), selection);
  await message([notes[33]], google);
  await message([], selection);
  const names = (request: ScriptedChatRequest) =>
    ((request as ChatTurnRequest).files ?? []).map(
      (file) => `${file.attachment.name}${file.earlier ? ' earlier' : ''}`,
    );
  assert.deepEqual(names(families.get('google')?.requests[0] as ScriptedChatRequest), [
    ...notes.slice(1, 33).map((note) => `${note.name} earlier`),
    'n33.txt',
  ]);
  assert.deepEqual(names(families.get('openai')?.requests[2] as ScriptedChatRequest), [
    'n33.txt earlier',
  ]);
  // The handoff packet lists the earlier files once, ahead of the message, and not the file the
  // message itself carries.
  const sentToGoogle = families.get('google')?.requests[0] as unknown as ChatTurnRequest;
  const packetText = sentToGoogle.prompt;
  assert.equal(
    packetText.match(
      /^n\d+\.txt, text\/plain, .*came with "Read these\.", sent as a file link below$/gm,
    )?.length,
    32,
  );
  assert.ok(
    packetText.indexOf('Files attached earlier in this thread.') <
      packetText.indexOf('New message from the person:'),
  );
  assert.doesNotMatch(packetText, /^n33\.txt/m);
  // Files alone: the request text is empty, the file goes in the request's files, and a later
  // packet names the files where the message would be.
  const silent = async (files: ChatAttachment[], choice: ChatModelSelection, text = '') => {
    const done = turnReaches({ store: carry.store }, 'done');
    act(carry.store, (effects) =>
      carry.service.sendMessage(
        {
          taskId: carry.taskId,
          text,
          selection: choice,
          role: 'assistant',
          attachments: [],
          files,
        },
        effects,
      ),
    );
    await done;
  };
  await silent([notes[0]], selection);
  const filesOnly = families.get('openai')?.requests.at(-1) as unknown as ChatTurnRequest;
  assert.equal(filesOnly.prompt, '');
  assert.deepEqual(
    filesOnly.files?.map((entry) => entry.attachment.name),
    ['n0.txt'],
  );
  await silent([], google, 'And now?');
  assert.match(
    families.get('google')?.requests.at(-1)?.prompt ?? '',
    /^Person \[instruction\]:\n\(Files only: n0\.txt\)$/m,
  );
  // A Local reply that stops at its output limit writes the counts, and Continue asks the same
  // model for the rest in a new message. The partial reply stays in the thread.
  const local = { family: 'local', model: 'local-model', effort: 'default' } as const;
  const limited = createScriptedChatAdapter({
    family: 'local',
    turns: [reply('Partial.'), reply('The rest.')],
  });
  const outputLimit = { reasoningTokens: 3900, replyTokens: 700, allowedTokens: 4600 };
  const capped = {
    ...limited,
    startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
      const handle = limited.startTurn(request, emit);
      const first = limited.requests.length === 1;
      return {
        ...handle,
        result: handle.result.then((result) => (first ? { ...result, outputLimit } : result)),
      };
    },
  };
  const cont = standalone(t, { adapters: new Map([['local', capped]]) });
  const stoppedAtLimit = turnReaches({ store: cont.store }, 'done');
  cont.send('Write the guide.', local);
  const partial = await stoppedAtLimit;
  assert.deepEqual(partial.outputLimit, outputLimit);
  const continued = turnReaches({ store: cont.store }, 'done');
  const resume = (effects: (() => void)[]) =>
    cont.service.retryTurn({ taskId: cont.taskId, turnId: partial.id, mode: 'continue' }, effects);
  assert.equal(act(cont.store, resume).outcome, 'applied');
  await continued;
  assert.deepEqual(
    cont.read().messages.map((entry) => entry.text),
    [
      'Write the guide.',
      'Partial.',
      'Reply stopped at the output limit: 3,900 reasoning and 700 reply of 4,600 allowed.',
      'Continue the reply from where it stopped. Do not repeat what you already wrote.',
      'The rest.',
    ],
  );
  assert.deepEqual(limited.requests[1].selection, local);
  assert.deepEqual(limited.requests[1].history.at(-1), { role: 'assistant', text: 'Partial.' });
});

test('rename sets the thread title, and delete removes the thread, its scratch copy and files for good', {
  timeout: 30000,
}, async (t) => {
  const scripted = createScriptedChatAdapter({
    family: 'openai',
    turns: [[{ kind: 'wait' }], [{ kind: 'wait' }]],
  });
  // The project has a package to copy, so a delete can meet a preparation of the thread's copy.
  const late: { preparer?: DependencyPreparer } = {};
  const preparer = () => late.preparer as DependencyPreparer;
  // The process table the services read. A group is present only while the test says so.
  const present = new Set<number>();
  const { store, service, taskId, start, send, root, clock } = standalone(t, {
    adapters: new Map([['openai', scripted]]),
    groupAbsent: (value) => !present.has(value),
    dependencies: {
      prepare: (...input) => preparer().prepare(...input),
      environment: (...input) => preparer().environment(...input),
      preparing: (taskId) => preparer().preparing(taskId),
    },
  });
  installTiny(root);
  late.preparer = new DependencyPreparer({
    store,
    home: dirname(root),
    now: clock.now,
    id: () => `prp_${'0'.repeat(25)}1`,
    projectPath: () => root,
  });
  const pasted = { name: 'note.txt', mimeType: 'text/plain', base64: 'aGVsbG8=' };
  const imported = { taskId, source: pasted };
  await service.importing(imported, () =>
    store.transaction(() => service.importAttachment(imported)),
  );
  const running = turnReaches({ store }, 'running');
  const launched = next(
    { store },
    (event) => event.type === 'agent.event' && event.payload.type === 'turn.started',
  );
  send('Read the note.');
  const turn = await running;
  await launched;
  const remove = (on = service) => act(store, (effects) => on.deleteThread({ taskId }, effects));
  assert.equal(remove().reason, 'turn-running');
  const stopped = turnReaches({ store }, 'stopped');
  act(store, (effects) => service.stopTurn({ taskId, turnId: turn.id }, effects));
  await stopped;
  // A side question runs beside the thread's own turn and sets none, so a delete waits for it too
  // and removes nothing. Once it ends, the delete at the end of this test goes through.
  const asking = turnReaches({ store }, 'running');
  const asked = next(
    { store },
    (event) => event.type === 'agent.event' && event.payload.type === 'turn.started',
  );
  act(store, (effects) =>
    service.ask(
      { taskId, family: 'openai', model: selection.model, question: 'What does this do?' },
      effects,
    ),
  );
  const question = await asking;
  await asked;
  const beside = remove();
  assert.deepEqual(
    [beside.reason, beside.next],
    [
      'turn-running',
      'A turn of this thread is still running. Stop it or wait for it, then delete the thread.',
    ],
  );
  assert.ok(store.get<Task>('task', taskId));
  const rows = store.db.prepare('SELECT count(*) AS n FROM chat_turns WHERE task_id=?');
  assert.equal(rows.get(taskId)?.n, 2);
  const answered = turnReaches({ store }, 'stopped');
  act(store, (effects) => service.stopTurn({ taskId, turnId: question.id }, effects));
  await answered;

  const rename = (title: string) =>
    store.transaction(() => service.renameThread({ taskId, title }));
  assert.equal(rename(' \n ').reason, 'title-empty');
  // A plan command for a plan the thread does not hold changes nothing.
  for (const planned of [
    act(store, (effects) => service.runPlan({ taskId, planId: 'plan-1' }, effects)),
    act(store, (effects) => service.runPlan({ taskId, planId: 'plan-1', sliceId: 1 }, effects)),
    act(store, (effects) => service.cancelPlan({ taskId, planId: 'plan-1' }, effects)),
  ])
    assert.equal(planned.reason, 'plan-not-found');
  const renamed = rename('  Sales\n chart ').entity as Task;
  assert.deepEqual([renamed.title, renamed.revision], ['Sales chart', 1]);
  assert.deepEqual(store.get<Task>('task', taskId), renamed);

  // A run that names the task keeps it.
  store.transaction(() => store.put('run', 'run_held', 0, { id: 'run_held', taskId }));
  assert.equal(remove().reason, 'thread-has-runs');
  store.db.prepare("DELETE FROM entities WHERE id='run_held'").run();

  // Rows: large events keep their output in artifacts. One holds a hash nothing else names, and
  // its file goes. The other shares its hash with an artifact outside the thread, and the file stays.
  const artifacts = new ArtifactFiles(join(dirname(root), 'artifacts'));
  const cursors = store.db
    .prepare('SELECT cursor,event_id FROM events WHERE task_id=? ORDER BY cursor LIMIT 2')
    .all(taskId) as { cursor: number; event_id: string }[];
  const outputs = ['alone', 'shared'].map((content, index) => ({
    id: `art_output${index}`,
    ...artifacts.publish(Buffer.from(content)),
    mediaType: 'application/vnd.crewkite.event+json',
  }));
  const kept = { ...outputs[1], id: 'art_kept', mediaType: 'text/plain' };
  store.transaction(() => {
    for (const [index, artifact] of [...outputs, kept].entries()) {
      store.put('artifact', artifact.id, 0, artifact);
      if (artifact !== kept)
        store.db
          .prepare('INSERT INTO activity_output(cursor,event_id,artifact_id) VALUES (?,?,?)')
          .run(cursors[index].cursor, cursors[index].event_id, artifact.id);
    }
  });

  // A record in each table a thread holds alone. An Accept still checking and a push whose result
  // is unknown keep the thread. Once they settle, every record goes with it.
  const stamp = '2026-11-18T09:00:00.000Z';
  const recordId = (prefix: string) => `${prefix}_01JB7Q0V2N8W3X4Y5Z6A7B8C9D`;
  const connectionId = recordId('con');
  const checking: AcceptanceAttempt = {
    id: recordId('acc'),
    taskId,
    state: 'checking',
    baseCommit: 'e'.repeat(40),
    candidateTree: 'a'.repeat(40),
    commandsDigest: 'b'.repeat(64),
    choicesDigest: 'f'.repeat(64),
    preparationId: recordId('prp'),
    requiredChecks: [],
    mutatedPaths: [],
    mutatedCount: 0,
    refusal: null,
    branch: 'feat/sales-chart',
    commit: null,
  };
  const unknownPush: RemoteEffect = {
    id: recordId('rfx'),
    taskId,
    kind: 'push',
    state: 'unknown',
    target: {
      repo: { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' },
      branch: 'feat/sales-chart',
      pr: null,
      headSha: 'd'.repeat(40),
      baseRef: null,
    },
    request: { kind: 'push', remote: 'origin', commit: 'd'.repeat(40), expectedRemote: null },
    confirmation: { at: stamp, by: 'person' },
    observed: null,
    reason: null,
  };
  store.transaction(() => {
    store.putDependencyPreparation(
      {
        id: recordId('prp'),
        taskId,
        scope: 'thread',
        scopeKey: taskId,
        state: 'preparing',
        layout: 'none',
        inputs: {
          manifestDigests: {},
          lockfileDigest: null,
          workspaceDigest: null,
          runtime: 'node@24.22.0',
          packageManager: null,
          platform: 'darwin',
          arch: 'arm64',
        },
        treeDigest: null,
        bytes: null,
        limitBytes: 1024,
        reason: null,
        preparedAt: null,
      },
      stamp,
    );
    store.putAcceptanceAttempt(checking, stamp);
    store.putConnection(
      {
        connectionId,
        family: 'openai',
        backend: 'native-client',
        billingMode: 'api',
        profileId: 'openai-api',
        keepConnected: false,
        readiness: 'ready',
        proofGeneration: 1,
        observedMode: 'api',
        observedAt: stamp,
      },
      stamp,
    );
    store.putConnectionAssignment(
      { taskId, role: 'builder', family: 'openai', connectionId },
      stamp,
    );
    store.putDesignFinding(
      {
        id: recordId('dsf'),
        taskId,
        file: 'src/chart.css',
        line: 3,
        rule: 'raw-color',
        found: '#3b82f6',
        nearestToken: 'color.accent',
        state: 'open',
        reason: null,
        versionHash: 'c'.repeat(64),
      },
      (store.get<Task>('task', taskId) as Task).projectId,
      stamp,
    );
    store.putRemoteEffect(unknownPush, stamp);
    store.putPlanGraph({
      orchestratorTurnId: recordId('trn'),
      projectId: (store.get<Task>('task', taskId) as Task).projectId,
      taskId,
      planId: 'p1',
      pick: { graphId: 'solo', rule: 'crew', reason: "The thread's crew is Solo." },
      at: stamp,
    });
    store.putPlanSlice({
      taskId,
      orchestratorTurnId: recordId('trn'),
      sliceId: 1,
      doneWhen: [{ checkId: 'custom:1', label: 'node gate.mjs', status: 'passed' }],
      base: { commit: 'e'.repeat(40), tree: 'a'.repeat(64) },
      merged: null,
      updatedAt: stamp,
    });
  });
  const held = remove();
  assert.deepEqual(
    [held.reason, held.next],
    ['work-in-flight', 'Wait for the Accept to end, then delete the thread.'],
  );
  store.transaction(() =>
    store.putAcceptanceAttempt({ ...checking, state: 'refused', refusal: 'check-failed' }, stamp),
  );
  assert.deepEqual(
    [remove().reason, remove().next],
    [
      'work-in-flight',
      `The GitHub push for feat/sales-chart has no settled result. Choose Check on it under GitHub in Changes, or settle it yourself if Check cannot. Then delete the thread. ID ${unknownPush.id}.`,
    ],
  );
  // A write a restart left confirmed was never sent, so Cancel is what ends it.
  store.transaction(() => store.putRemoteEffect({ ...unknownPush, state: 'confirmed' }, stamp));
  assert.equal(
    remove().next,
    `The GitHub push for feat/sales-chart was confirmed and never sent. Cancel it under GitHub in Changes, then delete the thread. ID ${unknownPush.id}.`,
  );
  store.transaction(() =>
    store.putRemoteEffect(
      {
        ...unknownPush,
        state: 'applied',
        observed: { at: stamp, result: 'applied', created: { sha: 'd'.repeat(40) } },
      },
      stamp,
    ),
  );
  // A write of a branch whose steps the tab no longer shows is listed apart from them.
  const readyElsewhere: RemoteEffect = {
    ...unknownPush,
    id: 'rfx_01JB7Q0V2N8W3X4Y5Z6A7B8C9E',
    kind: 'pr-ready',
    target: { ...unknownPush.target, branch: 'feat/older-chart', pr: 7 },
    request: { kind: 'pr-ready' },
  };
  store.transaction(() => store.putRemoteEffect(readyElsewhere, stamp));
  assert.equal(
    remove().next,
    `The ready for review change for feat/older-chart has no settled result. Choose Check on it under Writes with no result in Changes, or settle it yourself if Check cannot. Then delete the thread. ID ${readyElsewhere.id}.`,
  );
  store.transaction(() =>
    store.putRemoteEffect(
      {
        ...readyElsewhere,
        state: 'applied',
        observed: { at: stamp, result: 'applied', created: null },
      },
      stamp,
    ),
  );
  // A copy being prepared writes into the thread's folder until it ends, so it keeps the thread too.
  const preparing = preparer().prepare(taskId, 'thread', taskId);
  assert.deepEqual(
    [remove().reason, remove().next],
    ['work-in-flight', 'Wait for the dependency preparation to finish, then delete the thread.'],
  );
  const prepared = await preparing;
  assert.equal(prepared && prepared !== 'busy' && prepared.state, 'prepared');

  // A thread that ran checks deletes with their records. The settled check's row, launch
  // identity, receipt and artifacts go with the thread, and so does a command that was prepared
  // and never started. A check this process still runs refuses the delete until it ends.
  const identity: LaunchIdentity = {
    boot: { source: 'darwin-boot-session-v1', digest: '1'.repeat(64) },
    machine: null,
  };
  const output = {
    id: `art_${'9'.padStart(26, '0')}`,
    ...artifacts.publish(Buffer.from('ok 1')),
    mediaType: 'text/plain; charset=utf-8',
  };
  store.transaction(() => store.put('artifact', output.id, 0, output));
  const ran = settledCheck(store, clock.now, taskId, 1, { identity, stdout: output });
  const lost = journaledCheck(store, clock.now, taskId, 2);
  // A command prepared and never started has no process, and nothing ends it.
  const draft = {
    id: `art_${'3'.padStart(26, '0')}`,
    hash: 'a'.repeat(64),
    bytes: 0,
    mediaType: 'application/json',
  };
  store.transaction(() => {
    store.put('artifact', draft.id, 0, draft);
    new OperationStore(store, clock.now).create({
      id: `cmd_${'3'.padStart(26, '0')}`,
      taskId,
      kind: 'project-command',
      definition: draft,
    });
  });
  // Its run ended without proof that the process did, so the record reads unknown.
  new OperationStore(store, clock.now).finish(
    lost,
    { state: 'unknown', reason: 'operation-ownership-unknown', next: null },
    { outcome: 'blocked', reason: 'operation-ownership-unknown' },
  );
  const released = act(store, (effects) =>
    service.releaseCheck({ taskId, confirm: 'explicit', note: 'Nothing was running.' }, effects),
  );
  assert.equal(released.outcome, 'applied');
  const keys = [ran, lost].map((id) => new OperationStore(store, clock.now).get(id)?.key as string);
  // A check this process still runs answers with the checks' own refusal until it ends.
  const owned = journaledCheck(store, clock.now, taskId, 4);
  liveOperations.add(owned);
  const busy = remove();
  assert.deepEqual(
    [busy.reason, busy.next],
    ['checks-running', 'Wait for the checks to finish or stop them, then try again.'],
  );
  liveOperations.delete(owned);
  const journal = new OperationStore(store, clock.now);
  journal.unlaunched(owned, 'command');
  journal.finish(
    owned,
    { state: 'failed', reason: 'operation-failed', next: null },
    { outcome: 'blocked', reason: 'operation-failed' },
  );
  // A check left a child in its group and ended unknown.
  const child = 4242;
  present.add(child);
  const orphan = journaledCheck(store, clock.now, taskId, 5, child);
  journal.finish(
    orphan,
    { state: 'unknown', reason: 'operation-ownership-unknown', next: null },
    { outcome: 'blocked', reason: 'operation-ownership-unknown' },
  );
  // The child exits, and the delete settles the record as recovery would.
  present.delete(child);
  // The settled check ran in a folder of its own, and another record names its output's bytes.
  const workFolder = join(dirname(root), 'operations', ran);
  mkdirSync(join(workFolder, 'environment'), { recursive: true });
  const elsewhere = { ...output, id: `art_${'98'.padStart(26, '0')}` };
  store.transaction(() => store.put('artifact', elsewhere.id, 0, elsewhere));

  // The controller stops after the delete commits and before its folder goes. Startup finishes it.
  const folder = dirname(scripted.requests[0].scratch.directory);
  const ref = `refs/crewkite/threads/${taskId}`;
  git(root, ['update-ref', ref, scripted.requests[0].scratch.base]);
  // A merge check leaves the base it fetched under a ref of its own, which goes with the thread too.
  git(root, ['update-ref', `refs/crewkite/fetched/${taskId}`, scripted.requests[0].scratch.base]);
  const afterCommit: (() => void)[] = [];
  assert.equal(
    store.transaction(() => service.deleteThread({ taskId }, afterCommit)).outcome,
    'applied',
  );
  assert.deepEqual(
    store
      .eventsAfter('0')
      .flatMap((event) => (event.type === 'task.removed' ? [[event.taskId, event.payload]] : [])),
    [[null, { taskId }]],
  );
  assert.ok(existsSync(join(folder, 'files')));
  const restarted = start();
  restarted.recover();
  // The folder goes off the event loop, so the step that starts it returns before it is gone.
  assert.ok(existsSync(folder));
  await restarted.close();
  assert.equal(existsSync(folder), false);
  assert.equal(git(root, ['for-each-ref', 'refs/crewkite/']).toString(), '');
  assert.equal(store.get('task', taskId), undefined);
  assert.deepEqual(
    [...outputs, kept].map((artifact) => store.get('artifact', artifact.id) !== undefined),
    [false, false, true],
  );
  assert.throws(() => artifacts.read(outputs[0].hash), /ENOENT/);
  assert.equal(artifacts.read(kept.hash).toString(), 'shared');
  for (const table of [
    'conversation_entries',
    'chat_turns',
    'chat_threads',
    'events',
    'dependency_preparations',
    'acceptance_attempts',
    'connection_assignments',
    'design_findings',
    'remote_effects',
    'plan_graphs',
    'chat_plan_slices',
  ])
    assert.equal(
      store.db.prepare(`SELECT count(*) AS rows FROM ${table} WHERE task_id=?`).get(taskId)?.rows,
      0,
      table,
    );
  assert.equal(
    store.db.prepare('SELECT count(*) AS rows FROM task_operations WHERE task_id=?').get(taskId)
      ?.rows,
    0,
  );
  assert.equal(
    store.db
      .prepare("SELECT count(*) AS rows FROM launch_identity WHERE owner_kind='operation'")
      .get()?.rows,
    0,
  );
  assert.deepEqual(
    keys.map((key) => store.receipt(key)),
    [undefined, undefined],
  );
  // The definitions are named like their operations.
  assert.deepEqual(
    [ran.replace('cmd_', 'art_'), lost.replace('cmd_', 'art_'), draft.id, output.id].map((id) =>
      store.get('artifact', id),
    ),
    [undefined, undefined, undefined, undefined],
  );
  // The step after commit removes the operation's folder and keeps a file another record names.
  for (const effect of afterCommit) effect();
  assert.equal(existsSync(workFolder), false);
  assert.equal(artifacts.read(output.hash).toString(), 'ok 1');
  assert.equal(remove(restarted).reason, 'task-not-found');
});

test('the thread reader returns bounded, redacted reads of its own thread only', {
  timeout: 30000,
}, async (t) => {
  const secret = 'sk-live0123456789abcdef';
  const long = `${'Plain words. '.repeat(3000)}API_KEY=hunter2 ${secret}`;
  const scripted = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      [{ kind: 'text', itemId: 'reply', chunks: [long] }],
      [
        { kind: 'text', itemId: 'live', chunks: [`Working. TOKEN: abc123 ${'x'.repeat(9000)}`] },
        { kind: 'wait' },
      ],
    ],
  });
  const adapter = {
    ...scripted,
    startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
      if (scripted.requests.length === 0) {
        writeFileSync(join(request.scratch.directory, 'big.txt'), `${'line\n'.repeat(30_000)}`);
        const tool = (callId: string, kind: ChatToolKind, title: string, input: object) => {
          emit({ type: 'tool.started', turnId: request.turnId, callId, kind, title, input });
          emit({ type: 'tool.completed', turnId: request.turnId, callId, status: 'ok' });
        };
        tool('c1', 'edit', 'Write big.txt', { file_path: 'big.txt' });
        tool('c2', 'command', 'Fetch', {
          command: `curl -H "Authorization: Bearer ${secret}" https://example.invalid`,
          stdin: 'stdin-body-never-shown',
        });
      }
      return scripted.startTurn(request, emit);
    },
  };
  // While `slow` is set, each reading of the clock moves it past the copy listing's budget.
  const clock = createTestClock();
  let slow = false;
  const thread = standalone(t, {
    adapters: new Map([['openai', adapter]]),
    resolveEnvironment: () => ({ CREWKITE_SECRET: 'env-value-never-shown' }),
    now: () => (slow ? clock.advance(300) : clock.now()),
  });
  const done = turnReaches(thread, 'done');
  thread.send('Write it.');
  const first = await done;
  const reads = thread.service.threadReads(thread.taskId);
  const all: unknown[] = [];
  const keep = <T>(value: T) => {
    all.push(value);
    return value;
  };

  const listed = keep(reads.turns({ limit: 50 })).turns;
  assert.deepEqual(
    listed.map((turn) => [turn.id, turn.role, turn.status, turn.changedFiles]),
    [[first.id, 'assistant', 'done', 1]],
  );
  assert.equal(listed[0].reply.length, 300);
  assert.deepEqual(keep(reads.turns({ since: first.sequence, limit: 50 })).turns, []);

  const one = keep(reads.turn({ id: first.id }));
  assert.equal(one.truncated, true);
  // The turn says where the copy stands against its reply, in the words a brief uses. Listing the
  // copy stops past its time budget, and the reply then reads as not recorded.
  assert.equal(one.copy, 'the copy is unchanged since');
  slow = true;
  assert.equal(
    reads.turn({ id: first.id }).copy,
    'the copy could not be read now, so this says nothing about it',
  );
  slow = false;
  assert.ok(Buffer.byteLength(one.reply) <= 32 * 1024);
  assert.match(one.reply, /\n\[truncated\]$/);
  assert.deepEqual(one.files, ['big.txt']);
  assert.deepEqual(
    one.trace.map((entry) => [entry.kind, entry.target, entry.outcome]),
    [
      ['edit', 'big.txt', 'ok'],
      ['command', 'curl -H "Authorization: Bearer [redacted]" https://example.invalid', 'ok'],
    ],
  );
  assert.throws(() => reads.turn({ id: `trn_${'9'.repeat(26)}` }), /No turn with that id/);

  // The diff pages at 64 KiB on a line, and the pages put together are the whole diff.
  const pages: string[] = [];
  let cursor: string | undefined;
  do {
    const page = keep(reads.diff({ path: 'big.txt', ...(cursor ? { cursor } : {}) }));
    assert.ok(Buffer.byteLength(page.diff) <= 64 * 1024);
    pages.push(page.diff);
    cursor = page.more ?? undefined;
  } while (cursor);
  assert.ok(pages.length > 1);
  assert.equal(pages.join('').split('\n+line').length - 1, 30_000);
  assert.equal(keep(reads.live()).state, 'none');
  assert.deepEqual(keep(reads.checks()).lines, []);

  const streaming = next(
    thread,
    (event) => event.type === 'agent.event' && event.payload.type === 'text.delta',
  );
  thread.send('Keep going.');
  await streaming;
  const live = keep(reads.live());
  assert.equal(live.state, 'running');
  if (live.state === 'running') {
    assert.ok(Buffer.byteLength(live.text) <= 8 * 1024);
    assert.equal(live.role, 'assistant');
  }
  // The turn that asks reads the thread without itself: thread_turns and thread_live leave it
  // out, and thread_turn on its id says so, through the broker too.
  const asking = thread.read().thread.activeTurnId as string;
  const own = thread.service.threadReads(thread.taskId, undefined, asking);
  assert.deepEqual(
    reads.turns({ limit: 50 }).turns.map((turn) => turn.id),
    [first.id, asking],
  );
  assert.deepEqual(
    own.turns({ limit: 50 }).turns.map((turn) => turn.id),
    [first.id],
  );
  assert.equal(own.live().state, 'none');
  assert.throws(() => own.turn({ id: asking }), AskingTurnError);
  assert.equal(own.turn({ id: first.id }).id, first.id);
  assert.deepEqual(await answer(own, 'thread_turn', { id: asking }), {
    error: 'That id is the turn asking, which has no reply yet. Read an earlier turn.',
  });
  // Rows: what the redaction catches before any text leaves.
  for (const [raw, shown] of [
    [`key ${secret} here`, 'key [redacted] here'],
    ['Authorization: Bearer abc.def-ghi', 'Authorization: Bearer [redacted]'],
    ['export OPENAI_API_KEY=abc123', 'export OPENAI_API_KEY=[redacted]'],
    ['"client_secret": "s3cr3t"', '"client_secret": [redacted]'],
    ['GITHUB_TOKEN: ghp_x1', 'GITHUB_TOKEN: [redacted]'],
    ['monkey business = fine', 'monkey business = fine'],
  ] as const)
    assert.equal(redact(raw), shown, raw);
  // The reads never carry the secrets, stdin or environment values.
  const text = JSON.stringify(all);
  for (const hidden of [secret, 'hunter2', 'stdin-body-never-shown', 'env-value-never-shown'])
    assert.equal(text.includes(hidden), false, hidden);
  const running = thread.read().thread.activeTurnId as string;
  act(thread.store, (effects) =>
    thread.service.stopTurn({ taskId: thread.taskId, turnId: running }, effects),
  );
  await turnReaches(thread, 'stopped');
});

test('a standalone crew keeps Run plan out until its gate settles', {
  timeout: 30000,
}, async (t) => {
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      ownershipPlan(true),
      textReply('Built it.'),
      textReply('Answered the follow-up.'),
      textReply('The rounding holds.'),
    ],
  });
  const now = createTestClock().now();
  const thread = standalone(t, {
    adapters: new Map([['openai', openai]]),
    catalog: () => ({ families: [familyEntry('openai', 10, null, now)] }),
  });
  const { store, service, taskId } = thread;
  const crew: ChatCrew = {
    name: 'Planning crew',
    members: [
      { role: 'builder', selection: pick('openai') },
      { role: 'reviewer', selection: pick('openai') },
      { role: 'orchestrator', selection: pick('openai') },
    ],
  };
  const configure = (patch: object) =>
    store.transaction(() => service.configure({ taskId, ...patch }));
  const run = () => act(store, (effects) => service.runPlan({ taskId, planId: 'p1' }, effects));
  assert.equal(configure({ crew, flightMode: 'balanced' }).outcome, 'applied');
  const proposed = next(
    thread,
    (event) =>
      event.type === 'chat.thread' && (event.payload as ChatThread).plan?.phase === 'proposed',
  );
  assert.equal(thread.send('Make a plan.', pick('openai')).outcome, 'applied');
  await proposed;

  writeFileSync(join(chatScratchDirectory(dirname(thread.root), taskId), 'gate.mjs'), '');
  assert.equal(
    configure({
      crew: { ...crew, members: crew.members.filter((member) => member.role !== 'orchestrator') },
      checks: { add: 'node gate.mjs' },
    }).outcome,
    'applied',
  );
  const raised = next(
    thread,
    (event) => event.type === 'chat.thread' && !!(event.payload as ChatThread).checks?.ask,
  );
  assert.equal(thread.send('Make the small edit first.', pick('openai')).outcome, 'applied');
  await raised;
  const held = thread.read();
  const ask = held.thread.checks?.ask;
  assert.ok(ask);
  assert.equal(held.thread.activeTurnId, null);
  assert.equal(held.thread.crewChain?.step, 'review');
  const effects: (() => void)[] = [];
  const refused = store.transaction(() => service.runPlan({ taskId, planId: 'p1' }, effects));
  assert.deepEqual([refused.outcome, refused.reason], ['blocked', 'turn-running']);
  assert.deepEqual(effects, []);
  assert.deepEqual(thread.read().turns, held.turns);
  assert.equal(thread.read().thread.plan?.phase, 'proposed');
  assert.deepEqual(thread.read().thread.checks?.ask, ask);

  assert.equal(configure({ crew }).outcome, 'applied');
  assert.equal(thread.send('One follow-up.', pick('openai')).outcome, 'applied');
  assert.equal(thread.read().thread.queued.length, 1);
  const replied = turnReaches(thread, 'done');
  assert.equal(
    act(store, (effects) =>
      service.resolvePermission(
        { taskId, turnId: held.turns[1].id, requestId: ask.requestId, choice: 'deny' },
        effects,
      ),
    ).outcome,
    'applied',
  );
  await replied;
  const after = thread.read();
  assert.equal(after.thread.checks?.ask, null);
  assert.equal(after.thread.crewChain?.step, 'stopped');
  assert.equal(after.thread.activeTurnId, null);
  assert.equal(after.thread.queued.length, 0);
  const lines = after.messages.map((message) => message.text);
  assert.ok(lines.includes('Crew stopped: you sent a new message.'));
  assert.ok(
    lines.indexOf('One follow-up.') > lines.indexOf('Crew stopped: you sent a new message.'),
  );

  const finished = next(
    thread,
    (event) =>
      event.type === 'chat.thread' && (event.payload as ChatThread).plan?.phase === 'finished',
  );
  assert.equal(run().outcome, 'applied');
  await finished;
});

test('a queued main message starts after the plan finishes its end challenge', {
  timeout: 30000,
}, async (t) => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const now = createTestClock().now();
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      ownershipPlan(false),
      writes('a.txt', 'Built it.\n'),
      textReply('Findings: 0'),
      textReply('Answered the follow-up.'),
    ],
  });
  const anthropic = createScriptedChatAdapter({
    family: 'anthropic',
    turns: [textReply('It holds.\nFindings: 0')],
  });
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', openai],
      [
        'anthropic',
        {
          ...anthropic,
          startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
            const handle = anthropic.startTurn(request, emit);
            return { ...handle, result: release.promise.then(() => handle.result) };
          },
        },
      ],
    ] as const),
    catalog: () => ({
      families: [familyEntry('openai', 10, null, now), familyEntry('anthropic', 10, null, now)],
    }),
  });
  const { store, service, taskId } = thread;
  assert.equal(
    store.transaction(() =>
      service.configure({
        taskId,
        crew: {
          name: 'Planning crew',
          members: [
            { role: 'builder', selection: pick('openai') },
            { role: 'orchestrator', selection: pick('openai') },
            { role: 'challenger', selection: pick('anthropic') },
          ],
        },
        flightMode: 'glide',
      }),
    ).outcome,
    'applied',
  );
  const challenging = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      event.payload.step === 'end-challenge' &&
      event.payload.state === 'running',
  );
  assert.equal(thread.send('Run the plan.', pick('openai')).outcome, 'applied');
  await challenging;
  assert.equal(thread.send('One follow-up.', pick('openai')).outcome, 'applied');
  const held = thread.read();
  assert.equal(held.thread.plan?.phase, 'running');
  assert.equal(held.thread.queued.length, 1);
  assert.equal(held.turns.length, 4);

  const replied = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      event.payload.role === 'orchestrator' &&
      event.payload.state === 'done',
  );
  release.resolve();
  await replied;
  const after = thread.read();
  assert.equal(after.thread.plan?.phase, 'finished');
  assert.equal(after.thread.crewChain?.step, 'finished');
  assert.equal(after.thread.activeTurnId, null);
  assert.equal(after.thread.queued.length, 0);
  assert.deepEqual(
    after.turns.map((turn) => turn.state),
    ['done', 'done', 'done', 'done', 'done'],
  );
  const lines = after.messages.map((message) => message.text);
  const finished = lines.indexOf(
    'Crew finished: 1 slice, 1 review, 0 fixes. Final review: 0 findings. Challenge: 0 findings. Closing fixes: 0, no checks ran.',
  );
  assert.ok(finished >= 0);
  assert.ok(lines.indexOf('One follow-up.') > finished);
});

// Claim: Stop ends an open project check and the chain, a message sent meanwhile waits and then
// runs, and a check process the journal cannot prove gone keeps the thread from taking a turn
// until it is gone. A restart reads the open check as failed with the reason and stops the chain
// that waited on it.
test('stop during a check keeps the queue, and an orphan check holds the thread', {
  timeout: 60000,
}, async (t) => {
  const now = createTestClock().now();
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const findings = textReply('Rounding drops a cent.\nFindings: 1');
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: ['Built it.', 'Fixed it.', 'Built again.', 'Fixed again.', 'Went on.', 'Then this.'].map(
      textReply,
    ),
  });
  let begun: ((scratch: string) => void) | undefined;
  const adapters = new Map([
    [
      'openai',
      {
        ...openai,
        startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
          if (openai.requests.length === 0) begun?.(request.scratch.directory);
          return openai.startTurn(request, emit);
        },
      },
    ],
    ['anthropic', createScriptedChatAdapter({ family: 'anthropic', turns: [findings, findings] })],
  ] as const);
  const families = [familyEntry('openai', 10, null, now), familyEntry('anthropic', 50, null, now)];
  // The process table the services read. Nothing is present until the restart below.
  let present = false;
  const thread = standalone(t, {
    adapters,
    catalog: () => ({ families }),
    groupAbsent: () => !present,
  });
  const { store, service, taskId } = thread;
  // The check of the first service runs until it is stopped, so closing it ends the process even
  // when an assertion fails first.
  t.after(() => service.close());
  const running = (state: ChatCheckRun['status']) => (event: Event) =>
    event.type === 'chat.thread' &&
    (event.payload as ChatThread).checks?.runs.at(-1)?.status === state;
  // The check runs until the controller stops it.
  begun = (scratch) => {
    writeFileSync(join(scratch, 'block.mjs'), 'setInterval(() => {}, 60_000);\n');
    store.transaction(() =>
      service.configure({
        taskId,
        crew: {
          name: 'Pair',
          members: [
            { role: 'builder', selection: pick('openai') },
            { role: 'reviewer', selection: pick('anthropic') },
          ],
        },
        flightMode: 'glide',
        permissionPolicy: 'allow-all',
        checks: { add: 'node block.mjs' },
      }),
    );
  };
  const open = next(thread, running('running'));
  thread.send('Fix the rounding.', pick('openai'));
  await open;
  // The gate after the builder runs the check, and the thread takes no turn meanwhile.
  assert.equal(thread.send('One more thing.', pick('openai')).outcome, 'applied');
  assert.equal(thread.read().thread.queued.length, 1);
  assert.equal(thread.read().turns.length, 1);
  // A Stop that reaches a side question after it ended names nothing that runs. The check goes on.
  const answered = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).role === 'ask' &&
      (event.payload as ChatTurn).state === 'done',
  ).then((event) => event.payload as ChatTurn);
  const question = {
    taskId,
    family: 'anthropic' as const,
    model: 'anthropic-model',
    question: 'Which file?',
  };
  assert.equal(act(store, (effects) => service.ask(question, effects)).outcome, 'applied');
  const late = (await answered).id;
  assert.equal(
    act(store, (effects) => service.stopTurn({ taskId, turnId: late }, effects)).reason,
    'no-active-turn',
  );
  assert.equal(thread.read().thread.checks?.runs.at(-1)?.status, 'running');

  const stoppedLine = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      /^Crew stopped/.test((event.payload as { text: string }).text),
  );
  const second = next(thread, (event) => {
    const checks = event.type === 'chat.thread' ? (event.payload as ChatThread).checks : undefined;
    return checks?.runs.length === 2 && checks.runs[1].status === 'running';
  });
  const stopped = act(store, (effects) =>
    service.stopTurn({ taskId, turnId: thread.read().turns[0].id }, effects),
  );
  assert.equal(stopped.outcome, 'applied');
  // Stop keeps what the person queued. It is not handed back to the composer.
  assert.equal(stopped.data?.kind === 'chat-queue' && stopped.data.messages.length, 0);
  assert.equal(thread.read().thread.queued.length, 1);
  await stoppedLine;
  const after = thread.read();
  assert.equal(
    after.messages.find((m) => m.text.startsWith('Crew stopped'))?.text,
    'Crew stopped: you stopped the checks.',
  );
  const [first] = after.thread.checks?.runs ?? [];
  assert.deepEqual([first.status, first.reason], ['stopped', 'You stopped it.']);
  // The queued message runs after the chain stopped, and its own gate runs the check again.
  await second;
  const again = thread.read();
  assert.deepEqual(
    again.turns.map((turn) => turn.role),
    ['assistant', 'ask', 'assistant'],
  );
  assert.equal(again.thread.queued.length, 0);

  // The controller stops with that check open. Its process is alive, so the journal cannot prove
  // it gone: the thread takes no turn, and the open run reads as unknown with the reason.
  present = true;
  const restarted = thread.start();
  restarted.recover();
  const held = thread.read(restarted);
  assert.equal(held.thread.ownershipUnknown, true);
  // The second builder's gate held its fresh chain, so the restart stops it with a line and no
  // review waits on a gate that will never end.
  assert.equal(held.thread.crewChain?.step, 'stopped');
  assert.equal(
    held.messages.filter((message) => message.text.startsWith('Crew stopped')).at(-1)?.text,
    'Crew stopped: CrewKite restarted.',
  );
  const [, orphan] = held.thread.checks?.runs ?? [];
  assert.equal(orphan.status, 'unknown');
  assert.match(orphan.reason ?? '', /^CrewKite restarted while this check ran\./);
  // The run saved the copy it ran on as it launched, so a brief never reads it as not run.
  assert.equal(orphan.copy?.base, held.thread.base);
  // A message waits in the queue while the hold stands.
  assert.equal(thread.send('Go on.', pick('openai'), restarted).outcome, 'applied');
  assert.equal(thread.read(restarted).thread.queued.length, 1);
  assert.equal(thread.read(restarted).turns.length, 3);
  // Once the process table shows the group gone, the next command lifts the hold and the queue
  // runs.
  present = false;
  store.transaction(() => restarted.configure({ taskId, flightMode: 'manual' }));
  const done = settles(thread);
  assert.equal(thread.send('Then this.', pick('openai'), restarted).outcome, 'applied');
  await done;
  const last = thread.read(restarted);
  assert.equal(last.thread.ownershipUnknown, undefined);
  assert.deepEqual(
    last.turns.slice(3).map((turn) => turn.state),
    ['done', 'done'],
  );
});

// Claim: a check is plain words the controller resolves itself. Balanced asks before every run,
// naming the exact commands, and a no skips the checks. Glide runs them when its policy covers
// commands and asks again when the script changed. The same checks run on a merged copy, and
// Manual runs none there and asks nothing.
test('checks refuse shell lines, ask before running and run on a merged copy', {
  timeout: 30000,
}, async (t) => {
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', createScriptedChatAdapter({ family: 'openai', turns: [textReply('Built.')] })],
    ]),
  });
  const { store, service, taskId } = thread;
  const dir = mkdtempSync(join(tmpdir(), 'crewkite-merged-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gate =
    "import { existsSync } from 'node:fs';\nif (existsSync('ok')) process.exit(0);\nconsole.log('broken total');\nprocess.exitCode = 1;\n";
  const merged = (name: string, ok: boolean, script = gate) => {
    mkdirSync(join(dir, name));
    if (ok) writeFileSync(join(dir, name, 'ok'), '');
    writeFileSync(join(dir, name, 'gate.mjs'), script);
    return realpathSync(join(dir, name));
  };
  const done = turnReaches(thread, 'done');
  thread.send('Build it.');
  const built = await done;
  const configure = (patch: object) =>
    store.transaction(() => service.configure({ taskId, ...patch }));
  // The same script as the merged copies hold, in the scratch copy the person turns it on from.
  writeFileSync(join(chatScratchDirectory(dirname(thread.root), taskId), 'gate.mjs'), gate);
  for (const add of [
    'sh -c x',
    'npm test | cat',
    'node "a b"',
    'env FOO=1 node gate.mjs',
    'node -e 1',
    'python3 -c x',
    'node /etc/passwd',
    'node ../gate.mjs',
  ]) {
    const refused = configure({ checks: { add } });
    assert.deepEqual([refused.outcome, refused.reason], ['blocked', 'checks-invalid'], add);
  }
  assert.equal(configure({ checks: { add: 'node gate.mjs' } }).outcome, 'applied');
  assert.equal(configure({ checks: { add: 'node gate.mjs' } }).reason, 'checks-invalid');
  assert.equal(
    configure({ checks: { switch: { id: 'nothing:test', enabled: true } } }).reason,
    'checks-invalid',
  );

  const answer = (choice: 'allow' | 'allow-thread' | 'deny') => {
    const ask = thread.read().thread.checks?.ask;
    assert.ok(ask, 'a question is waiting');
    const result = act(store, (effects) =>
      service.resolvePermission(
        { taskId, turnId: built.id, requestId: ask.requestId, choice },
        effects,
      ),
    );
    assert.equal(result.outcome, 'applied');
    return ask;
  };
  // Manual runs nothing on its own, whatever the policy.
  configure({ permissionPolicy: 'allow-all' });
  const first = merged('first', false);
  assert.deepEqual(await service.runCombinedChecks(taskId, first), {
    outcome: 'held',
    cause: 'the thread is in manual mode',
    runs: [],
    brief: null,
  });
  assert.equal(thread.read().thread.checks?.ask, null);
  // Balanced asks, whatever the policy. The question names the exact command.
  configure({
    crew: { name: 'Solo', members: [{ role: 'builder', selection }] },
    flightMode: 'balanced',
  });
  const refused = service.runCombinedChecks(taskId, first);
  const ask = answer('deny');
  assert.deepEqual(ask.commands, [{ label: 'node gate.mjs', resolved: 'node gate.mjs' }]);
  assert.deepEqual(ask.changed, []);
  assert.equal((await refused).outcome, 'denied');
  assert.equal(thread.read().thread.checks?.runs.length, 0);
  assert.equal(thread.read().thread.checks?.ask, null);

  // Glide with Allow all runs without a question.
  configure({ flightMode: 'glide' });
  const quiet = service.runCombinedChecks(taskId, merged('second', true));
  assert.equal(thread.read().thread.checks?.ask, null);
  assert.equal((await quiet).outcome, 'passed');

  // Balanced asks again. Allow for this thread covers the same command set afterwards.
  configure({ flightMode: 'balanced' });
  const pending = service.runCombinedChecks(taskId, first);
  answer('allow-thread');
  const failed = await pending;
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.brief ?? '', /broken total/);
  assert.deepEqual(
    failed.runs.map((run) => [run.status, run.trigger]),
    [['failed', 'combined']],
  );
  const covered = service.runCombinedChecks(taskId, merged('fourth', true));
  assert.equal(thread.read().thread.checks?.ask, null);
  assert.equal((await covered).outcome, 'passed');

  // A changed script asks in every mode, even for an allowed command set.
  const edited = service.runCombinedChecks(taskId, merged('third', true, `${gate}// edited\n`));
  assert.deepEqual(answer('deny').changed, ['node gate.mjs']);
  assert.equal((await edited).outcome, 'denied');
  // A service that has closed refuses, and so does a task it does not know.
  await assert.rejects(service.runCombinedChecks(`tsk_${'9'.repeat(26)}`, first), /No thread/);
  configure({ checks: { switch: { id: 'custom:1', enabled: false } } });
  assert.equal((await service.runCombinedChecks(taskId, first)).outcome, 'none');
  assert.equal(configure({ checks: { remove: 'custom:1' } }).outcome, 'applied');
  service.close();
  await assert.rejects(service.runCombinedChecks(taskId, first), /closed/);
});

// Claim: a check whose process CrewKite cannot confirm ended reads as unknown, never as a pass,
// and the thread takes no turn meanwhile. No later check starts in the copy that process may
// still write.
test('a check that leaves a process behind reads as unknown and holds the thread', {
  timeout: 30000,
}, async (t) => {
  const { service, taskId, scratch, configure, read } = await checkCopy(t);
  // The check exits and leaves a process in its group, so it did not end on its own. Node on
  // Windows ends its children with itself unless they are detached, which stay in the same job.
  writeFileSync(
    join(scratch, 'linger.mjs'),
    "import { spawn } from 'node:child_process';\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', detached: process.platform === 'win32' }).unref();\n",
  );
  configure({ checks: { add: 'node linger.mjs' } });
  configure({ checks: { add: 'node --version' } });
  const checked = await service.runCombinedChecks(taskId, scratch);
  const after = read();
  if (process.platform === 'win32') {
    // The process holding the check's job ends what the check left and leaves last, so there the
    // end is confirmed and the later check runs.
    assert.deepEqual(
      after.thread.checks?.runs.map((run) => [run.label, run.status, run.exitCode]),
      [
        ['node linger.mjs', 'passed', 0],
        ['node --version', 'passed', 0],
      ],
    );
    assert.notEqual(after.thread.ownershipUnknown, true);
    return;
  }
  assert.equal(checked.outcome, 'failed');
  assert.deepEqual(
    after.thread.checks?.runs.map((run) => [run.label, run.status, run.reason, run.exitCode]),
    [
      [
        'node linger.mjs',
        'unknown',
        'CrewKite could not confirm the process exited. It checks again before the next turn.',
        0,
      ],
      [
        'node --version',
        'failed',
        'A check before this one may still be running in the copy, so this one did not start.',
        null,
      ],
    ],
  );
  assert.equal(after.thread.ownershipUnknown, true);
});

// Claim: an allow covers the commands the question showed. A script that changed before the
// answer runs nothing, and a fresh question shows what would run now.
test('a check script changed between the question and the answer does not run', {
  timeout: 30000,
}, async (t) => {
  const { store, service, taskId, scratch, configure, read, built } = await checkCopy(t);
  writeFileSync(join(scratch, 'gate.mjs'), 'process.exit(0);\n');
  configure({ flightMode: 'balanced', checks: { add: 'node gate.mjs' } });
  const answer = (requestId: string, choice: 'allow' | 'deny') =>
    act(store, (effects) =>
      service.resolvePermission({ taskId, turnId: built.id, requestId, choice }, effects),
    ).outcome;
  const pending = service.runCombinedChecks(taskId, scratch);
  const first = read().thread.checks?.ask;
  assert.deepEqual(first?.changed, []);
  writeFileSync(join(scratch, 'gate.mjs'), 'process.exit(1);\n');
  assert.equal(answer(first?.requestId ?? '', 'allow'), 'applied');
  const fresh = read().thread.checks?.ask;
  assert.notEqual(fresh?.requestId, first?.requestId);
  assert.deepEqual(fresh?.changed, ['node gate.mjs']);
  assert.equal(read().thread.checks?.runs.length, 0);
  assert.equal(answer(fresh?.requestId ?? '', 'deny'), 'applied');
  assert.equal((await pending).outcome, 'denied');
  assert.equal(read().thread.checks?.runs.length, 0);
});

// Claim: accepted work is part of the next base, so a resumed session hears that the base moved. A
// file it wrote that matches the base after an Accept never reads as a change someone undid.
test('a resumed session hears that an Accept moved the base, and its own files do not read as undone', {
  timeout: 30000,
}, async (t) => {
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [writes('added.txt', 'one\n'), textReply('Back.')],
  });
  const anthropic = createScriptedChatAdapter({
    family: 'anthropic',
    turns: [textReply('Looked.')],
  });
  const thread = await checkCopy(t, {
    deps: {
      adapters: new Map<ChatFamily, ChatAdapter>([
        ['openai', openai],
        ['anthropic', anthropic],
      ]),
    },
  });
  const { store, service, taskId } = thread;
  const identity = { name: 'Fixture', email: 'fixture@example.test' };
  const accepted = await new Promise<CommandResult>((settled) =>
    act(store, (effects) =>
      service.accept({ taskId, branch: 'feat/added' }, identity, effects, settled),
    ),
  );
  assert.equal(accepted.outcome, 'applied');
  for (const family of ['anthropic', 'openai'] as const) {
    const done = turnReaches(thread, 'done');
    thread.send('Look at it.', family === 'openai' ? selection : pick(family));
    await done;
  }
  const delta = openai.requests[1]?.prompt ?? '';
  assert.ok(openai.requests[1]?.session, 'the OpenAI session resumes with a delta');
  assert.match(delta, /The base commit moved since then, because the person accepted work/);
  assert.match(delta, /^- added\.txt matches the new base commit$/m);
  assert.doesNotMatch(delta, /matches the base commit again/);
});

// Claim: a check result and an earlier reply count as current only while the copy holds the files
// they saw (ADR 0068). Each check is dated by the files its own command ran on, so a check after
// one that wrote a file, and a file discarded by hand, both read as earlier. A check that never
// started, before or at its launch, reads as not run. A resumed session hears of a copy that
// changed with no turn between, by a discard or by a check, and hears nothing when no file did.
test('a check result and an earlier reply count as current only while the copy holds the files they saw', {
  timeout: 30000,
}, async (t) => {
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      textReply('Built.'),
      textReply('Back.'),
      textReply('Again.'),
      textReply('Once more.'),
      textReply('Last.'),
    ],
  });
  // One command passes its program check and then fails to start.
  const real = createOwnedProjectCommandRunner({ deadlineMs: 60_000 });
  const none = async function* (): AsyncGenerator<Uint8Array> {};
  const checkRunner: OwnedProjectCommandRunner = {
    launch: (request, lifecycle) =>
      request.argv[0] === '--version'
        ? {
            stdout: none(),
            stderr: none(),
            terminal: Promise.resolve({
              code: null,
              signal: null,
              quiescent: true,
              reason: 'launch',
            }),
            stop: () => {},
          }
        : real.launch(request, lifecycle),
  };
  const anthropic = createScriptedChatAdapter({
    family: 'anthropic',
    turns: [textReply('Looked.')],
  });
  const thread = await checkCopy(t, {
    deps: {
      adapters: new Map<ChatFamily, ChatAdapter>([
        ['openai', openai],
        ['anthropic', anthropic],
      ]),
      checkRunner,
    },
  });
  const { store, service, taskId, scratch, configure } = thread;
  // The first check writes gen.txt, which fails it. The gate passes only on a copy that holds it.
  writeFileSync(
    join(scratch, 'gen.mjs'),
    "import { writeFileSync } from 'node:fs';\nwriteFileSync('gen.txt', 'x');\n",
  );
  writeFileSync(
    join(scratch, 'gate.mjs'),
    "import { existsSync } from 'node:fs';\nprocess.exit(existsSync('gen.txt') ? 0 : 1);\n",
  );
  configure({ checks: { add: 'node gen.mjs' } });
  configure({ checks: { add: 'node gate.mjs' } });
  configure({ checks: { add: 'no-such-program-xyz --version' } });
  configure({ checks: { add: 'node --version' } });
  await service.runCombinedChecks(taskId, scratch);
  const runs = thread.read().thread.checks?.runs ?? [];
  const gate = runs.find((value) => value.command === 'node gate.mjs');
  assert.equal(gate?.status, 'passed');
  const missing = runs.find((value) => value.command.startsWith('no-such-program'));
  const unlaunched = runs.find((value) => value.command === 'node --version');
  configure({ flightMode: 'manual' });
  // OpenAI keeps the model of its first turn, so its session resumes.
  const pick = (family: ChatFamily) =>
    store.transaction(() =>
      service.configure({
        taskId,
        selection:
          family === 'openai' ? selection : { family, model: `${family}-model`, effort: 'default' },
      }),
    );
  pick('anthropic');
  const looked = turnReaches(thread, 'done');
  thread.send('Look at it.', null);
  await looked;
  const brief = anthropic.requests[0]?.prompt ?? '';
  assert.match(
    brief,
    /, builder \(fixture-model\), turn trn_\S+ \[conclusion; the copy changed after this reply\]:\n> Built\.$/m,
  );
  assert.ok(brief.includes(`node gate.mjs passed on the copy as it is now. Run ${gate?.id}.`));
  assert.ok(
    brief.includes(
      `${missing?.label} did not run. Could not find no-such-program-xyz on this computer. Run ${missing?.id}.`,
    ),
  );
  assert.ok(
    brief.includes(
      `${unlaunched?.label} did not run. The command could not start. Run ${unlaunched?.id}.`,
    ),
  );

  // Discarding gen.txt moves the copy away from what the gate and the last reply saw.
  const discard = (path: string) =>
    assert.equal(
      store.transaction(() => service.discardChange({ taskId, path })).outcome,
      'applied',
    );
  discard('gen.txt');
  pick('openai');
  const back = turnReaches(thread, 'done');
  thread.send('Back to you.', null);
  await back;
  const delta = openai.requests[1]?.prompt ?? '';
  assert.ok(openai.requests[1]?.session, 'the OpenAI session resumes with a delta');
  assert.match(
    delta,
    /^Anthropic, builder \(anthropic-model\), turn trn_\S+ \[conclusion; the copy changed after this reply\]:\n> Looked\.$/m,
  );
  assert.ok(
    delta.includes(
      `node gate.mjs passed on an earlier state of the copy. The copy changed since, so this result says nothing about it now. Run ${gate?.id}.`,
    ),
  );
  assert.doesNotMatch(delta, /node gate\.mjs passed on the copy as it is now/);

  // A discard with no turn in between still reaches the resumed session, as a change list alone.
  discard('gate.mjs');
  const again = turnReaches(thread, 'done');
  thread.send('Again.', null);
  await again;
  const quiet = openai.requests[2]?.prompt ?? '';
  assert.ok(openai.requests[2]?.session, 'the OpenAI session resumes');
  assert.match(
    quiet,
    /^The scratch copy changed since the last turn on OpenAI, with no turn in between\.$/m,
  );
  assert.match(quiet, /^\[observation\] Files changed in the scratch copy since then/m);
  assert.match(quiet, /^- gate\.mjs matches the base commit again$/m);
  assert.doesNotMatch(quiet, /Turns since then/);

  // A check that writes the copy leaves no thread line. Its run alone sends the copy to the read.
  // Only the check that writes gen.txt runs from here on.
  for (const run of [gate, missing, unlaunched])
    configure({ checks: { switch: { id: run?.checkId, enabled: false } } });
  const check = async () => {
    configure({ flightMode: 'glide' });
    await service.runCombinedChecks(taskId, scratch);
    configure({ flightMode: 'manual' });
  };
  const lines = thread.read().messages.length;
  await check();
  assert.equal(thread.read().messages.length, lines);
  const more = turnReaches(thread, 'done');
  thread.send('Once more.', null);
  await more;
  const written = openai.requests[3]?.prompt ?? '';
  assert.match(
    written,
    /^The scratch copy changed since the last turn on OpenAI, with no turn in between\.$/m,
  );
  assert.match(written, /^- gen\.txt \+1 -0$/m);

  // A turn from before the stamp existed, and a check that wrote nothing: the seen record shows
  // the same files, so the session hears only the message.
  const last = thread.read().turns.at(-1);
  store.db
    .prepare("UPDATE chat_turns SET body=json_remove(body,'$.copy') WHERE id=?")
    .run(last?.id as string);
  await check();
  const end = turnReaches(thread, 'done');
  thread.send('Last.', null);
  await end;
  assert.doesNotMatch(openai.requests[4]?.prompt ?? '', /scratch copy changed/);
});

// Claim: nothing publishes or changes the copy while a check runs in it, its dependencies included.
test('accept, discard, the hunk commands and a dependency preparation refuse while a check runs in the copy', {
  timeout: 30000,
}, async (t) => {
  const { store, service, taskId, scratch, configure } = await checkCopy(t);
  writeFileSync(join(scratch, 'block.mjs'), 'setInterval(() => {}, 60_000);\n');
  configure({ checks: { add: 'node block.mjs' } });
  const running = service.runCombinedChecks(taskId, scratch);
  const hunk = 'a'.repeat(64);
  const identity = { name: 'Fixture owner', email: 'owner@example.invalid' };
  const attempts: [string, () => CommandResult][] = [
    ['accept', () => service.accept({ taskId, branch: 'crewkite/checked' }, identity)],
    [
      'accept a hunk',
      () => service.decideHunk({ taskId, path: 'block.mjs', hunk, decision: 'accepted' }),
    ],
    ['discard a hunk', () => service.discardHunk({ taskId, path: 'block.mjs', hunk })],
    ['discard', () => service.discardChange({ taskId, path: 'block.mjs' })],
    [
      'prepare the dependencies',
      () => service.preparationRefusal(taskId) ?? { outcome: 'applied' },
    ],
  ];
  for (const [name, attempt] of attempts) {
    const result = store.transaction(attempt);
    assert.deepEqual(
      [result.outcome, result.reason, result.next],
      ['blocked', 'checks-running', 'Wait for the checks to finish or stop them, then try again.'],
      name,
    );
  }
  assert.equal(service.stopCombinedChecks(taskId), true);
  assert.equal((await running).outcome, 'stopped');
});

// Claim: a check that changes the files Accept would publish cannot pass, whatever it exits
// with. The run names the files, and they stay for the person to review.
test('a check that writes into the copy fails, names the files and leaves them', {
  timeout: 30000,
}, async (t) => {
  const { service, taskId, scratch, configure, read } = await checkCopy(t);
  writeFileSync(
    join(scratch, 'format.mjs'),
    [
      "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('out');",
      "writeFileSync('out/report.txt', 'ok\\n');",
      "appendFileSync('net.mjs', '// formatted\\n');",
    ].join('\n'),
  );
  configure({ checks: { add: 'node format.mjs' } });
  assert.equal((await service.runCombinedChecks(taskId, scratch)).outcome, 'failed');
  const run = read().thread.checks?.runs.at(-1);
  assert.deepEqual(
    [run?.status, run?.exitCode, run?.reason, run?.changedPaths, run?.changedCount],
    [
      'failed',
      0,
      'This check changed files in the copy. Review the changes before running it again.',
      ['net.mjs', 'out/report.txt'],
      2,
    ],
  );
  assert.equal(readFileSync(join(scratch, 'out/report.txt'), 'utf8'), 'ok\n');
  assert.match(readFileSync(join(scratch, 'net.mjs'), 'utf8'), /\/\/ formatted\n$/);
});

// Claim: a check journaled at intent never recorded its process group, so nothing can prove its
// process gone. A restart holds the thread, and only the person's release lets it go. The record
// fails with their note, the run says they released it, and the thread gets one line. The message
// that waited runs, its check passes, and the thread can be deleted.
test('a check that crashed before its process was recorded holds the thread until a person releases it', {
  timeout: 30000,
}, async (t) => {
  lockPath(t);
  const thread = await checkCopy(t, {
    turns: [textReply('Built.'), textReply('Went on.')],
    deps: { groupAbsent: () => assert.fail('No process table is read for this release.') },
  });
  const { store, taskId, clock, configure, scratch } = thread;
  configure({ checks: { add: 'node --version' } });
  const operation = journaledCheck(store, clock.now, taskId, 1);
  // The old controller had saved the run as running before it stopped.
  const saved = thread.read().thread;
  const run: ChatCheckRun = {
    id: `chk_${'1'.repeat(32)}`,
    checkId: 'custom:1',
    label: 'node --version',
    command: 'node --version',
    trigger: 'manual',
    status: 'running',
    reason: null,
    startedAt: clock.now(),
    durationMs: null,
    exitCode: null,
    tail: '',
    stdout: null,
    stderr: null,
  };
  store.db
    .prepare('UPDATE chat_threads SET body=? WHERE task_id=?')
    .run(JSON.stringify({ ...saved, checks: { ...saved.checks, runs: [run] } }), taskId);
  const restarted = thread.start();
  restarted.recover();
  assert.equal(thread.read(restarted).thread.ownershipUnknown, true);
  assert.equal(thread.read(restarted).thread.checks?.runs[0].status, 'unknown');
  assert.equal(thread.send('Go on.', selection, restarted).outcome, 'applied');
  assert.equal(thread.read(restarted).thread.queued.length, 1);
  const identity = { name: 'Fixture owner', email: 'owner@example.invalid' };
  const accept = store.transaction(() =>
    restarted.accept({ taskId, branch: 'crewkite/held' }, identity),
  );
  assert.deepEqual([accept.outcome, accept.reason], ['blocked', 'ownership-unknown']);

  const started = turnReaches(thread, 'done');
  const checksPassed = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      event.taskId === taskId &&
      event.payload.text === 'Checks passed: node --version.',
  );
  const note = 'No test or build process was left in Activity Monitor.';
  const released = act(store, (effects) =>
    restarted.releaseCheck({ taskId, confirm: 'explicit', note }, effects),
  );
  assert.deepEqual(released, {
    outcome: 'applied',
    data: { kind: 'chat-check-released', taskId, released: 1, held: false },
  });
  const record = new OperationStore(store, clock.now).get(operation);
  assert.deepEqual(
    [record?.state, record?.reason, record?.phases],
    ['failed', `operation-released-by-person: ${note}`, []],
  );
  assert.equal(store.receipt(record?.key ?? '')?.result.reason, 'operation-released-by-person');
  const after = thread.read(restarted);
  assert.deepEqual(
    [after.thread.checks?.runs[0].status, after.thread.checks?.runs[0].reason],
    ['failed', "Released by you. CrewKite never confirmed this check's process ended."],
  );
  assert.equal(after.thread.ownershipUnknown, undefined);
  assert.deepEqual(after.messages.filter((message) => message.text === RELEASED_LINE).length, 1);
  assert.equal((await started).state, 'done');
  assert.equal(thread.read(restarted).turns.length, 2);
  await checksPassed;
  const removed = act(store, (effects) => restarted.deleteThread({ taskId }, effects));
  assert.deepEqual(removed, { outcome: 'applied' });
  assert.equal(store.get('task', taskId), undefined);
  await restarted.close();
  assert.equal(existsSync(scratch), false);
});

// Claim: the hold reads every check that has not ended, so no number of later checks lifts it.
// Run tests on a held thread refuses with the hold's sentence before it opens an operation. The
// release reads the same checks, so a recorded group older than any page of the journal still
// refuses it.
test('a hold outlasts any number of later checks, and Run tests refuses on a held thread', {
  timeout: 30000,
}, async (t) => {
  lockPath(t);
  const group = 4242;
  const thread = await checkCopy(t, {
    // A stand-in process table: only the recorded group below is present, and nothing else is
    // looked up.
    deps: {
      groupAbsent: (value) => (value === group ? false : assert.fail('Only the group is read.')),
    },
  });
  const { store, taskId, clock, scratch, configure } = thread;
  writeFileSync(join(scratch, 'package.json'), '{"scripts":{"test":"node --version"}}');
  configure({ checks: { refresh: true } });
  journaledCheck(store, clock.now, taskId, 1);
  // More checks ran and ended after it than any page of the journal holds.
  for (let n = 2; n <= 30; n++) settledCheck(store, clock.now, taskId, n);
  const restarted = thread.start();
  restarted.recover();
  const count = () =>
    store.db.prepare('SELECT count(*) AS rows FROM task_operations WHERE task_id=?').get(taskId)
      ?.rows;
  const before = count();
  const sentence =
    'A check recorded no process identity, so CrewKite cannot confirm it ended. Other threads still work. Export diagnostics from Settings, under General, before taking further action.';
  const tests = act(store, (effects) => restarted.runTests({ taskId }, effects));
  assert.deepEqual(
    [tests.outcome, tests.reason, tests.next],
    ['blocked', 'ownership-unknown', sentence],
  );
  assert.equal(count(), before);
  assert.equal(thread.read(restarted).thread.ownershipUnknown, true);
  // The oldest check of all recorded a group that is still present.
  journaledCheck(store, clock.now, taskId, 0, group);
  const release = act(store, (effects) =>
    restarted.releaseCheck({ taskId, confirm: 'explicit', note: 'I looked.' }, effects),
  );
  assert.deepEqual([release.outcome, release.reason], ['blocked', 'check-process-recorded']);
});

// Claim: a provider process or a check CrewKite cannot prove ended could only still write inside
// the scratch copy, and the copy goes with the thread. So delete goes ahead, says which group may
// still run, removes the folder and signals nothing, since the number may belong to another
// program by now.
test('delete removes a thread whose copy held a process CrewKite cannot confirm ended, and signals nothing', {
  timeout: 30000,
}, async (t) => {
  const group = 4812;
  const rows: {
    name: string;
    hold: (thread: Awaited<ReturnType<typeof checkCopy>>) => void;
    said: string;
  }[] = [
    {
      name: 'a provider group a settled turn left',
      hold: ({ store, taskId }) => {
        store.db
          .prepare(
            `UPDATE chat_turns SET body=json_set(body,'$.groups',json('[${group}]')) WHERE task_id=?`,
          )
          .run(taskId);
        store.db
          .prepare(
            "UPDATE chat_threads SET body=json_set(body,'$.ownershipUnknown',json('true')) WHERE task_id=?",
          )
          .run(taskId);
      },
      said: `A process CrewKite started for this thread may still run (group ${group}).`,
    },
    {
      name: 'a check that ended unknown with a child in its group',
      hold: ({ store, clock, taskId }) => {
        const check = journaledCheck(store, clock.now, taskId, 1, group);
        new OperationStore(store, clock.now).finish(
          check,
          { state: 'unknown', reason: 'operation-ownership-unknown', next: null },
          { outcome: 'blocked', reason: 'operation-ownership-unknown' },
        );
      },
      said: `A process CrewKite started for this thread may still run (group ${group}).`,
    },
    {
      name: 'a check left at intent, with no group recorded',
      hold: ({ store, clock, taskId }) => {
        journaledCheck(store, clock.now, taskId, 1);
      },
      said: 'A check recorded no process identity, so CrewKite cannot confirm it ended.',
    },
  ];
  const signals: unknown[] = [];
  t.mock.method(process, 'kill', (...args: unknown[]) => {
    signals.push(args);
    return true;
  });
  for (const row of rows) {
    const thread = await checkCopy(t, {
      deps: { groupAbsent: (value) => value !== group },
    });
    const { store, taskId, scratch } = thread;
    row.hold(thread);
    const restarted = thread.start();
    restarted.recover();
    const removed = act(store, (effects) => restarted.deleteThread({ taskId }, effects));
    assert.deepEqual(
      [removed.outcome, removed.next],
      [
        'applied',
        `${row.said} The thread and its folder are gone. CrewKite did not stop the process.`,
      ],
      row.name,
    );
    assert.equal(store.get('task', taskId), undefined, row.name);
    await restarted.close();
    assert.equal(existsSync(scratch), false, row.name);
  }
  assert.deepEqual(signals, []);
});

// Claim: Remove project takes every record the controller keeps for the project and the base refs
// CrewKite wrote in its repository, and leaves the person's folder as it was. A process CrewKite
// cannot prove gone never blocks it. A task from before chat keeps the whole project, and a crash
// after commit leaves nothing that startup does not finish.
test('remove project deletes its threads, records and base refs and leaves its folder', {
  timeout: 30000,
}, async (t) => {
  const group = 4812;
  const thread = await checkCopy(t, { deps: { groupAbsent: (value) => value !== group } });
  const { store, taskId, scratch, root, clock, built } = thread;
  const endedAt = clock.now();
  const task = store.get('task', taskId) as Task;
  const projectId = task.projectId;
  // Two projects can share a folder name. Only one of them leaves the morning report.
  const time = awayFor();
  time.on(thread);
  time.leave(1);
  time.back();
  const night = store.away();
  assert.ok(night);
  const other = `prj_${'3'.repeat(26)}`;
  const changes = [projectId, other].map((project, index) => ({
    landingId: `lnd_${String(index).repeat(26)}`,
    taskId: index === 0 ? taskId : `tsk_${'3'.repeat(26)}`,
    project,
    title: 'Check the order total',
    at: endedAt,
    state: 'held' as const,
    takenBack: false,
    line: 'The checks failed on main.',
    url: null,
  }));
  const stops = changes.map(({ project, at, line }) => ({ project, at, reason: line }));
  const report = { changes, moreChanges: 0, stops };
  store.db
    .prepare(
      `UPDATE chat_turns SET body=json_set(body,'$.groups',json('[${group}]')) WHERE task_id=?`,
    )
    .run(taskId);
  store.db
    .prepare(
      "UPDATE chat_threads SET body=json_set(body,'$.ownershipUnknown',json('true')) WHERE task_id=?",
    )
    .run(taskId);
  const recipeId = recipeRun(store, taskId, clock.now(), {
    crew: {
      name: 'Planned',
      members: [
        { role: 'builder', selection },
        { role: 'orchestrator', selection },
      ],
    },
  });
  store.transaction(() => {
    store.put('project', other, 0, { id: other, name: 'demo-shop', revision: 0 });
    store.setAway(night, report);
    store.db
      .prepare('INSERT INTO project_paths(project_id,path) VALUES (?,?)')
      .run(projectId, root);
    store.db
      .prepare('INSERT INTO project_notes(id,project_id,text,created_at) VALUES (?,?,?,?)')
      .run('note_1', projectId, 'Ship on Fridays.', clock.now());
    store.db
      .prepare(
        "INSERT INTO recipe_schedules(recipe_id,state,next_at,body,updated_at) VALUES (?,'active',?,'{}',?)",
      )
      .run(recipeId, clock.now(), clock.now());
    store.db
      .prepare(
        "INSERT INTO slice_results(id,project_id,task_id,anchor_turn_id,step,body,started_at) VALUES ('sr_1',?,?,'trn_1','build','{}',?)",
      )
      .run(projectId, taskId, clock.now());
    const launch: ChatTurn = {
      ...built,
      id: `trn_${'1'.repeat(26)}`,
      sequence: built.sequence + 1,
      selection: { ...built.selection, family: 'google' },
      state: 'failed',
      assistantMessageId: null,
      stopReason: 'error',
      failure: {
        stage: 'launch',
        kind: 'client-missing',
        message: 'The client did not start.',
        nextAction: 'Check the connection.',
        providerMessage: null,
        method: null,
        code: null,
        resetsAt: null,
      },
    };
    store.db
      .prepare('INSERT INTO chat_turns(id,task_id,sequence,body) VALUES (?,?,?,?)')
      .run(launch.id, taskId, launch.sequence, JSON.stringify(launch));
    const usage = store.db.prepare(
      `INSERT INTO turn_usage(turn_id,project_id,task_id,family,model,effort,flight,unit,anchor,account,pair,body,started_at,ended_at)
       VALUES (?1,?2,?3,?4,'m','default','glide','send',?1,?4 || '#0','lost','{}',?5,?5)`,
    );
    usage.run('trn_1', projectId, taskId, 'anthropic', endedAt);
    usage.run(launch.id, projectId, taskId, 'google', endedAt);
  });
  const repo = (...args: string[]) => git(root, args).toString();
  assert.match(repo('for-each-ref', 'refs/crewkite'), /threads/);
  repo('update-ref', `refs/crewkite/fetched/${taskId}`, 'HEAD');
  const folder = () => ({
    head: repo('rev-parse', 'HEAD'),
    branches: repo('for-each-ref', 'refs/heads'),
    status: repo('status', '--porcelain', '--ignored'),
    files: readdirSync(root, { recursive: true })
      .map(String)
      .filter((path) => path !== '.git' && !path.startsWith(`.git${sep}`))
      .sort()
      .map((path) => {
        const file = join(root, path);
        return statSync(file).isFile()
          ? `${path} ${createHash('sha256').update(readFileSync(file)).digest('hex')}`
          : path;
      }),
  });
  const before = folder();
  const service = thread.start();
  service.recover();
  // A task with a run from before chat keeps the whole project.
  const legacy = { ...task, id: `tsk_0${'2'.repeat(25)}`, runId: `run_0${'2'.repeat(25)}` };
  store.transaction(() => store.put('task', legacy.id, 0, legacy));
  const kept = act(store, (effects) =>
    service.removeProject({ projectId, confirm: 'explicit' }, effects),
  );
  assert.deepEqual(
    [kept.outcome, kept.reason, kept.next],
    [
      'blocked',
      'project-has-runs',
      'One task holds records of runs from before chat, so the project stays. Nothing was removed.',
    ],
  );
  assert.ok(store.get('task', taskId));
  assert.deepEqual(store.awayChanges(night), report);
  store.transaction(() =>
    store.db.prepare("DELETE FROM entities WHERE kind='task' AND id=?").run(legacy.id),
  );
  // The controller stops after commit and before the folder goes, so no effect runs.
  const removed = store.transaction(() =>
    service.removeProject({ projectId, confirm: 'explicit' }, []),
  );
  assert.deepEqual(removed, {
    outcome: 'applied',
    data: { kind: 'project-removed', projectId, taskIds: [taskId] },
    next: `A process CrewKite started for one of its threads may still run (group ${group}). The project and its threads are gone. CrewKite did not stop the process.`,
  });
  // Every table that names a project, so a table a later migration adds is checked too.
  const naming = store.db
    .prepare(
      "SELECT m.name AS name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type='table' AND c.name='project_id'",
    )
    .all()
    .map((row) => String(row.name))
    .filter((table) =>
      store.db.prepare(`SELECT 1 FROM ${table} WHERE project_id=?`).get(projectId),
    );
  assert.deepEqual(naming, []);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM recipe_schedules').get()?.n, 0);
  assert.equal(
    store.db.prepare('SELECT 1 FROM entities WHERE id IN (?,?)').get(projectId, taskId),
    undefined,
  );
  assert.ok(
    store.db
      .prepare("SELECT 1 FROM events WHERE json_extract(body,'$.type')='project.removed'")
      .get(),
  );
  assert.equal(repo('for-each-ref', 'refs/crewkite'), '');
  assert.deepEqual(folder(), before);
  // Keep the reading floor even for a deleted thread's usage row or a turn from before the log.
  const reopened = new Store(join(dirname(root), 'state.sqlite'));
  try {
    assert.deepEqual(reopened.away(), night);
    assert.deepEqual(reopened.awayChanges(night), {
      changes: [changes[1]],
      moreChanges: 0,
      stops: [stops[1]],
    });
    assert.equal(reopened.readingFloor('openai'), built.endedAt);
    assert.equal(reopened.readingFloor('anthropic'), endedAt);
    assert.equal(reopened.readingFloor('google'), null);
  } finally {
    reopened.close();
  }
  const restarted = thread.start();
  restarted.recover();
  await restarted.close();
  assert.equal(existsSync(scratch), false);
});

// Claim: a release is a thread command like the others. A retried key answers from its receipt
// and releases nothing again, and a new key finds nothing left to release.
test('a repeated release key answers from its receipt and releases nothing twice', {
  timeout: 30000,
}, async (t) => {
  lockPath(t);
  const tools = mkdtempSync(join(tmpdir(), 'ck-chat-git-'));
  t.after(() => rmSync(tools, { recursive: true, force: true }));
  const options = { gitEnvironment: { HOME: tools, PATH: installedTools(tools, 'git') } };
  const context = await setup(t, options);
  const task = (await context.controller.execute(context.draft, 'local-owner')).entity as Task;
  journaledCheck(context.controller.store, context.clock.now, task.id, 1);
  await context.controller.close();
  const controller = new Controller({
    ...options,
    home: context.controller.home,
    now: context.clock.now,
    id: context.id,
    routes: context.fixtures.snapshot.routes,
    observations: context.fixtures.snapshot.usage.map((window) => window.observation),
  });
  t.after(() => controller.close());
  const payload = { taskId: task.id, confirm: 'explicit', note: 'Nothing was left running.' };
  const release = context.command('ReleaseChatCheck', payload, 0);
  const first = await controller.execute(release, 'local-owner');
  assert.deepEqual(first, {
    outcome: 'applied',
    data: { kind: 'chat-check-released', taskId: task.id, released: 1, held: false },
  });
  assert.deepEqual(await controller.execute(release, 'local-owner'), {
    ...first,
    outcome: 'already-applied',
  });
  const fresh = await controller.execute(
    context.command('ReleaseChatCheck', payload, 0),
    'local-owner',
  );
  assert.deepEqual([fresh.outcome, fresh.reason], ['blocked', 'check-release-not-needed']);
  const read = (
    await controller.execute(
      context.command('ReadChatThread', { taskId: task.id, limit: 100 }),
      'local-owner',
    )
  ).data as ChatThreadRead;
  assert.equal(read.messages.filter((message) => message.text === RELEASED_LINE).length, 1);
});

// Claim: a release answers by what holds the thread. Nothing held, even with a check running,
// answers that nothing holds it. A check open in this process, a recorded group still present and
// a hold that is only a provider process each refuse with the reason and the sentence for the
// person, and the journal stays as it was. A check left at intent with no owner is released, and
// the line and the result say whether a provider process still holds the thread.
test('a release answers by what holds the thread and says whether a provider process still holds it', {
  timeout: 60000,
}, async (t) => {
  lockPath(t);
  const group = 4242;
  const provider = 4343;
  // Ends a running row's check once the release has answered.
  let ending = () => {};
  const runner: OwnedProjectCommandRunner = {
    launch(request, lifecycle) {
      lifecycle.intent(request);
      lifecycle.owned(group);
      const none = async function* (): AsyncGenerator<Uint8Array> {};
      const terminal = Promise.withResolvers<OwnedProjectCommandTerminal>();
      ending = () => {
        lifecycle.quiescent(group);
        terminal.resolve({ code: 0, signal: null, quiescent: true, reason: 'exit' });
      };
      return { stdout: none(), stderr: none(), terminal: terminal.promise, stop: () => {} };
    },
  };
  type Thread = Awaited<ReturnType<typeof checkCopy>>;
  // The thread's first turn left a provider process the stand-in process table still shows.
  const providerHold = ({ store, taskId }: Thread) =>
    store.db
      .prepare("UPDATE chat_turns SET body=json_set(body,'$.groups',json(?)) WHERE task_id=?")
      .run(JSON.stringify([provider]), taskId);
  const running = async (thread: Thread) => {
    thread.configure({ checks: { add: 'node --version' } });
    const open = next(
      thread,
      (event) =>
        event.type === 'chat.thread' &&
        (event.payload as ChatThread).checks?.runs.at(-1)?.status === 'running',
    );
    const run = thread.service.runCombinedChecks(thread.taskId, thread.scratch);
    await open;
    return {
      service: thread.service,
      done: () => {
        ending();
        return run;
      },
    };
  };
  const rows: {
    name: string;
    reason?: string;
    next?: string;
    /** For a release that applies: whether a provider process still holds the thread. */
    held?: boolean;
    /** The answer also clears a flag nothing stands behind. */
    cleared?: true;
    deps?: Partial<ChatServiceDeps>;
    hold?: (thread: Thread) => Promise<{ service: ChatService; done?: () => Promise<unknown> }>;
  }[] = [
    {
      name: 'a thread nothing holds',
      reason: 'check-release-not-needed',
      next: 'Nothing holds this thread.',
    },
    {
      name: 'a flag left set with nothing holding',
      reason: 'check-release-not-needed',
      next: 'Nothing holds this thread.',
      cleared: true,
      hold: async (thread) => {
        thread.store.db
          .prepare(
            "UPDATE chat_threads SET body=json_set(body,'$.ownershipUnknown',json('true')) WHERE task_id=?",
          )
          .run(thread.taskId);
        return { service: thread.service };
      },
    },
    {
      name: 'a running check and nothing held',
      reason: 'check-release-not-needed',
      next: 'Nothing holds this thread.',
      deps: { groupAbsent: () => true, checkRunner: runner },
      hold: running,
    },
    {
      name: 'a running check beside a held one',
      reason: 'check-running',
      next: 'A check is running in this thread. Stop it, then try again.',
      deps: { groupAbsent: () => true, checkRunner: runner },
      hold: async (thread) => {
        journaledCheck(thread.store, thread.clock.now, thread.taskId, 1);
        return running(thread);
      },
    },
    {
      name: 'a recorded process that is still present',
      reason: 'check-process-recorded',
      next: 'A check process CrewKite recorded is still running. The thread stays held until it ends.',
      deps: { groupAbsent: (value) => value !== group },
      hold: async ({ store, clock, taskId, start }) => {
        journaledCheck(store, clock.now, taskId, 1, group);
        // A check that never recorded its group sits beside it, and still nothing is released.
        journaledCheck(store, clock.now, taskId, 2);
        const service = start();
        service.recover();
        return { service };
      },
    },
    {
      name: 'only a provider process',
      reason: 'hold-not-releasable',
      next: 'A provider process holds this thread. CrewKite checks again with each message, and the hold lifts when the process ends.',
      deps: { groupAbsent: (value) => value !== provider },
      hold: async (thread) => {
        providerHold(thread);
        return { service: thread.service };
      },
    },
    {
      name: 'a check left running with no owner',
      held: false,
      hold: async ({ store, clock, taskId, service }) => {
        // A journal write failed after the intent, and the run that owned it has ended.
        journaledCheck(store, clock.now, taskId, 1);
        return { service };
      },
    },
    {
      name: 'a check with a provider process left',
      held: true,
      deps: { groupAbsent: (value) => value !== provider },
      hold: async (thread) => {
        providerHold(thread);
        journaledCheck(thread.store, thread.clock.now, thread.taskId, 1);
        return { service: thread.service };
      },
    },
  ];
  for (const row of rows) {
    const thread = await checkCopy(t, { deps: row.deps });
    const { service, done } = (await row.hold?.(thread)) ?? { service: thread.service };
    const before = thread.store.db
      .prepare('SELECT operation_id,state,revision FROM task_operations ORDER BY operation_id')
      .all();
    const answer = act(thread.store, (effects) =>
      service.releaseCheck(
        { taskId: thread.taskId, confirm: 'explicit', note: 'I looked.' },
        effects,
      ),
    );
    const lines = thread
      .read(service)
      .messages.filter((message) => message.text.startsWith('You released'))
      .map((message) => message.text);
    if (row.held !== undefined) {
      assert.deepEqual(
        answer,
        {
          outcome: 'applied',
          data: { kind: 'chat-check-released', taskId: thread.taskId, released: 1, held: row.held },
        },
        row.name,
      );
      assert.deepEqual(
        thread.store.db
          .prepare('SELECT state FROM task_operations')
          .all()
          .map((value) => value.state),
        ['failed'],
        row.name,
      );
      assert.deepEqual(
        lines,
        [
          row.held
            ? 'You released the check. A provider process still holds this thread.'
            : RELEASED_LINE,
        ],
        row.name,
      );
      continue;
    }
    assert.deepEqual(answer, { outcome: 'blocked', reason: row.reason, next: row.next }, row.name);
    assert.deepEqual(
      thread.store.db
        .prepare('SELECT operation_id,state,revision FROM task_operations ORDER BY operation_id')
        .all(),
      before,
      row.name,
    );
    assert.deepEqual(lines, [], row.name);
    if (row.cleared)
      assert.equal(thread.read(service).thread.ownershipUnknown, undefined, row.name);
    await done?.();
  }
});

// Claim: when the step after a builder turn cannot be opened, the chain stops with a line. A chain
// left as it was would read as one that never opened, and anything that follows the thread,
// such as the CLI's watch, would wait for it forever.
test('a chain whose next step cannot open stops with a line', { timeout: 30000 }, async (t) => {
  const now = createTestClock().now();
  const openai = createScriptedChatAdapter({ family: 'openai', turns: [textReply('Built it.')] });
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', openai],
      ['anthropic', createScriptedChatAdapter({ family: 'anthropic', turns: [] })],
    ] as const),
    catalog: () => ({
      families: [familyEntry('openai', 10, null, now), familyEntry('anthropic', 50, null, now)],
    }),
    // Opening the review fails inside the step's own transaction, as a store error would.
    resolveSelection: (_taskId, value) => {
      if (value?.family === 'anthropic') throw new Error('The selection could not be read.');
      return value ?? null;
    },
  });
  thread.store.transaction(() =>
    thread.service.configure({
      taskId: thread.taskId,
      crew: {
        name: 'Tandem',
        members: [
          { role: 'builder', selection: pick('openai') },
          { role: 'reviewer', selection: pick('anthropic') },
        ],
      },
      flightMode: 'balanced',
      permissionPolicy: 'allow-all',
    }),
  );
  const done = turnReaches(thread, 'done');
  thread.send('Build it.', pick('openai'));
  const builder = await done;
  await new Promise((resolve) => setImmediate(resolve));
  const read = thread.read();
  assert.deepEqual(
    [read.thread.crewChain?.builderTurnId, read.thread.crewChain?.step],
    [builder.id, 'stopped'],
  );
  assert.equal(
    read.messages.at(-1)?.text,
    'Crew stopped: the next step could not start. The selection could not be read.',
  );
});

// Claim: in Balanced the gate after a builder turn asks first, then runs the enabled checks in the
// copy as after-write runs. Each failure goes to the fixer once, the gate runs again after each
// fix, and after two fixes the chain goes on to the review with no more repair.
test('a builder turn in Balanced runs the gate, each failure goes to the fixer once, and two fixes is the most', {
  timeout: 30000,
}, async (t) => {
  const thread = gated(t, {
    flightMode: 'balanced',
    writes: ['Built it.', 'Fixed one.', 'Fixed two.'],
    reviews: ['Totals skip tax.\nFindings: 1'],
    scripts: () => ({
      'gate.mjs': "console.log('gate: expected 3 got 2');\nprocess.exitCode = 1;\n",
    }),
    checks: ['node gate.mjs'],
  });
  const { store, service, taskId } = thread;
  const asks = new Set<string>();
  store.subscribe((event) => {
    const ask = event.type === 'chat.thread' ? (event.payload as ChatThread).checks?.ask : null;
    if (ask) asks.add(ask.requestId);
  });
  const asked = next(
    thread,
    (event) => event.type === 'chat.thread' && !!(event.payload as ChatThread).checks?.ask,
  );
  const ended = thread.line(/^Crew (finished|stopped)/);
  thread.send('Fix the rounding.', pick('openai'));
  const ask = ((await asked).payload as ChatThread).checks?.ask;
  assert.equal(ask?.trigger, 'after-write');
  assert.deepEqual(thread.read().thread.checks?.runs, [], 'nothing runs before the answer');
  const answered = act(store, (effects) =>
    service.resolvePermission(
      {
        taskId,
        turnId: thread.read().turns[0].id,
        requestId: ask?.requestId ?? '',
        choice: 'allow-thread',
      },
      effects,
    ),
  );
  assert.equal(answered.outcome, 'applied');
  const finish =
    'Crew finished: 1 review round, 2 fixes. Checks: node gate.mjs (exit 1), node gate.mjs (exit 1), node gate.mjs (exit 1). Log in the thread.';
  assert.equal(await ended, finish);

  const read = thread.read();
  assert.deepEqual(
    read.turns.map((turn) => turn.role),
    ['assistant', 'fixer', 'fixer', 'reviewer'],
  );
  assert.equal(asks.size, 1, 'one allow for the thread covers the gate after each fix');
  assert.deepEqual(
    read.thread.checks?.runs.map((run) => [run.trigger, run.status]),
    [
      ['after-write', 'failed'],
      ['after-write', 'failed'],
      ['after-write', 'failed'],
    ],
  );
  for (const fix of thread.openai.requests.slice(1)) {
    assert.equal(fix.role, 'fixer');
    assert.match(fix.prompt, /^The project checks failed in the scratch copy\./);
    assert.match(fix.prompt, /gate: expected 3 got 2/);
  }
  assert.deepEqual(thread.lines(), [
    'Checks failed: node gate.mjs. The fixer runs on their output.',
    'Checks failed: node gate.mjs. The fixer runs on their output.',
    'Checks failed: node gate.mjs. They still fail after 2 fixes, so the chain goes on.',
    finish,
  ]);
});

// Claim: the checks after one writing turn get fifteen minutes in all. When the time runs out the
// open check stops through its runner, and nothing goes on until the runner reports the process
// closed. The checks left never start. A proven close fails the gate into the fixer. A close that
// cannot be proven stops the chain and holds the thread.
test('the gate total stops the open check and nothing goes on until its process is closed', {
  timeout: 60000,
}, async (t) => {
  for (const proven of [true, false])
    await t.test(proven ? 'a proven close' : 'an unknown close', { timeout: 30000 }, async (t) => {
      const group = 4242;
      const timers: { work: () => void; ms: number }[] = [];
      const launches: {
        stops: number;
        close: (quiescent: boolean, code: number | null) => void;
      }[] = [];
      const runner: OwnedProjectCommandRunner = {
        launch(request, lifecycle) {
          lifecycle.intent(request);
          lifecycle.owned(group);
          const terminal = Promise.withResolvers<OwnedProjectCommandTerminal>();
          const none = async function* (): AsyncGenerator<Uint8Array> {};
          const launch = {
            stops: 0,
            close: (quiescent: boolean, code: number | null) => {
              if (quiescent) lifecycle.quiescent(group);
              terminal.resolve({
                code,
                signal: null,
                quiescent,
                reason: code === 0 ? 'exit' : 'stopped',
              });
            },
          };
          launches.push(launch);
          // The gate after the fix passes at once.
          if (launches.length > 1) launch.close(true, 0);
          return {
            stdout: none(),
            stderr: none(),
            terminal: terminal.promise,
            stop: () => {
              launch.stops += 1;
            },
          };
        },
      };
      const thread = gated(t, {
        flightMode: 'glide',
        writes: ['Built it.', 'Fixed it.'],
        checks: ['node first.mjs', 'node second.mjs'],
        deps: {
          schedule: (work, ms) => {
            timers.push({ work, ms });
            return () => {};
          },
          checkRunner: runner,
          groupAbsent: (value) => proven || value !== group,
        },
      });
      const running = next(
        thread,
        (event) =>
          event.type === 'chat.thread' &&
          (event.payload as ChatThread).checks?.runs.at(-1)?.status === 'running',
      );
      thread.send('Build it.', pick('openai'));
      await running;
      assert.equal(launches.length, 1);
      const total = timers.find((timer) => timer.ms === 15 * 60_000);
      assert.ok(total, 'the gate set its total');
      total.work();
      assert.equal(launches[0].stops, 1);
      // A stop only asks the process to end. The run stays open, and no step starts until the
      // runner reports the process closed.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(thread.read().thread.checks?.runs.at(-1)?.status, 'running');
      assert.deepEqual(thread.lines(), []);
      assert.equal(thread.read().turns.length, 1);

      const ended = thread.line(/^(Crew stopped|Solo finished)/);
      launches[0].close(proven, null);
      const over =
        'The checks after this turn reached their 15-minute total, so this one did not finish.';
      if (proven) {
        assert.equal(
          await ended,
          'Solo finished: 0 review rounds, 1 fix. Checks: node first.mjs (failed), node second.mjs (failed), node first.mjs (exit 0), node second.mjs (exit 0). Log in the thread.',
        );
        const read = thread.read();
        assert.deepEqual(
          read.thread.checks?.runs.map((run) => [run.label, run.status, run.reason]),
          [
            ['node first.mjs', 'failed', over],
            ['node second.mjs', 'failed', over],
            ['node first.mjs', 'passed', null],
            ['node second.mjs', 'passed', null],
          ],
        );
        assert.equal(launches.length, 3, 'the first gate never started its second check');
        assert.deepEqual(
          read.turns.map((turn) => turn.role),
          ['assistant', 'fixer'],
        );
        assert.match(thread.openai.requests[1]?.prompt ?? '', /reached their 15-minute total/);
        // The finished chain stays on the record and holds nothing, so Run tests starts.
        const scratch = chatScratchDirectory(dirname(thread.root), thread.taskId);
        writeFileSync(join(scratch, 'package.json'), '{"scripts":{"test":"node first.mjs"}}');
        thread.store.transaction(() =>
          thread.service.configure({ taskId: thread.taskId, checks: { refresh: true } }),
        );
        const tested = thread.line(/^Tests (passed|failed)/);
        const runTests = act(thread.store, (effects) =>
          thread.service.runTests({ taskId: thread.taskId }, effects),
        );
        assert.equal(runTests.outcome, 'applied', runTests.next);
        assert.equal(await tested, 'Tests passed: npm run test (exit 0).');
        return;
      }
      assert.equal(await ended, 'Crew stopped: a check process may still be running.');
      const read = thread.read();
      assert.deepEqual(
        read.thread.checks?.runs.map((run) => [run.label, run.status]),
        [
          ['node first.mjs', 'unknown'],
          ['node second.mjs', 'failed'],
        ],
      );
      assert.equal(launches.length, 1);
      assert.equal(read.thread.ownershipUnknown, true);
      // No turn starts while the process may still write the copy.
      assert.equal(thread.send('Go on.', pick('openai')).outcome, 'applied');
      assert.equal(thread.read().thread.queued.length, 1);
      assert.deepEqual(
        thread.read().turns.map((turn) => turn.role),
        ['assistant'],
      );
    });
});

// Claim: when the copy's dependencies must be prepared again and the preparation produces nothing,
// the gate runs nothing. Checks on the old dependencies would fail for a reason that is not in
// the code and send that failure to the fixer.
test('a copy that needs preparing and whose preparation fails runs no checks and sends nothing to the fixer', {
  timeout: 30000,
}, async (t) => {
  const late: { preparer?: DependencyPreparer } = {};
  const thread = gated(t, {
    flightMode: 'glide',
    writes: ['Built it.', 'Fixed it.'],
    // The copy gains a manifest the prepared record never saw, so the copy moved.
    scripts: () => ({
      'package.json': JSON.stringify({ name: 'shop', dependencies: { tiny: '^1.0.0' } }),
      'gate.mjs': "console.log('Cannot find module tiny');\nprocess.exitCode = 1;\n",
    }),
    checks: ['node gate.mjs'],
    deps: {
      dependencies: {
        prepare: async () => {
          throw new Error('The copy could not be prepared.');
        },
        preparing: () => false,
        environment: (...input) => (late.preparer as DependencyPreparer).environment(...input),
      },
    },
  });
  const { store, taskId, root, clock } = thread;
  store.transaction(() =>
    new SavedCrews(store.db, () => new Date(0).toISOString()).setSoloReview(false),
  );
  const id = `prp_${'0'.repeat(25)}2`;
  late.preparer = new DependencyPreparer({
    store,
    home: dirname(root),
    now: clock.now,
    id: () => id,
    projectPath: () => root,
  });
  const at = clock.now();
  store.transaction(() =>
    store.putDependencyPreparation(
      {
        id,
        taskId,
        scope: 'thread',
        scopeKey: taskId,
        state: 'prepared',
        layout: 'none',
        inputs: detectDependencies(root).inputs,
        treeDigest: null,
        bytes: null,
        limitBytes: 1024 * 1024,
        reason: null,
        preparedAt: at,
      },
      at,
    ),
  );
  const ended = thread.line(/^(Crew (finished|stopped)|Checks passed)/);
  thread.send('Build it.', pick('openai'));
  assert.equal(
    await ended,
    'Crew stopped: the checks could not run. Dependencies need preparation.',
  );
  const read = thread.read();
  assert.deepEqual(read.thread.checks?.runs ?? [], []);
  assert.deepEqual(
    read.turns.map((turn) => turn.role),
    ['assistant'],
  );
});

// Claim: the gate runs only in a current dependency copy. A copy nobody prepared is prepared by
// the gate, and the checks run with it. A copy whose preparation finds it stale, or one gone
// stale while the question waited, stops the chain with its line and runs nothing. A copy that
// turns stale while the checks run leaves their result saying nothing, so a failed check goes to
// no fixer, and the line names what changed. A read of the copy that throws counts as not ready.
test('a stale dependency copy blocks the gate with its line and starts no repair', {
  timeout: 90000,
}, async (t) => {
  const lock = (version: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'node_modules/tiny': { version } },
    });
  const rows = [
    {
      // The project installs tiny 1.2.3 and the copy's lockfile asks for 1.2.4, so preparing the
      // copy finds it stale.
      name: 'stale before the gate',
      npm: lock('1.2.4'),
      line: 'Crew stopped: the checks could not run. Dependencies need preparation. The lockfile changed.',
      runs: [],
      record: ['stale', 'stale-lockfile'],
    },
    {
      // The copy asks for what the project installed, so the gate prepares it and the check
      // finds tiny in the copy.
      name: 'unprepared before the gate',
      npm: lock('1.2.3'),
      line: 'Checks passed: node gate.mjs.',
      runs: ['passed'],
      record: ['prepared', null],
    },
    {
      name: 'stale while the checks run',
      line: 'Crew stopped: the dependencies changed while the checks ran. Dependencies need preparation. A package.json changed.',
      runs: ['failed'],
    },
    {
      name: 'stale while the question waits',
      asks: true,
      line: 'Crew stopped: the checks could not run. Dependencies need preparation. A package.json changed.',
      runs: [],
    },
    {
      name: 'a read that throws before the gate',
      throws: 'always',
      line: 'Crew stopped: the checks could not run. Dependencies need preparation.',
      runs: [],
    },
    {
      name: 'a read that throws after the checks',
      throws: 'after',
      line: 'Crew stopped: the dependencies changed while the checks ran. Dependencies need preparation.',
      runs: ['failed'],
    },
  ] as const;
  for (const row of rows)
    await t.test(row.name, { timeout: 30000 }, async (t) => {
      const late: { preparer?: DependencyPreparer } = {};
      const preparer = () => late.preparer as DependencyPreparer;
      // The check writes the project's package.json, so its presence says the check has run.
      const throws = () =>
        'throws' in row &&
        (row.throws === 'always' || existsSync(join(thread.root, 'package.json')));
      const manifest = JSON.stringify({ name: 'shop', dependencies: { tiny: '^1.0.0' } });
      const thread = gated(t, {
        flightMode: 'asks' in row ? 'balanced' : 'glide',
        writes: ['Built it.', 'Unused.'],
        // An npm row's copy holds the manifest and its lockfile, and the check passes only when
        // tiny resolves from the copy. Any other row's check fails, so a current copy would send
        // it to the fixer, and it writes a package.json into the project, which moves what the
        // copy was prepared from.
        scripts: (project): Record<string, string> =>
          'npm' in row
            ? {
                'package.json': manifest,
                'package-lock.json': row.npm,
                'gate.mjs': [
                  "import { createRequire } from 'node:module';",
                  "console.log(createRequire(process.cwd() + '/').resolve('tiny'));",
                ].join('\n'),
              }
            : {
                'gate.mjs': [
                  "import { writeFileSync } from 'node:fs';",
                  `writeFileSync(${JSON.stringify(join(project, 'package.json'))}, '{"name":"shop"}');`,
                  "console.log('gate: expected 3 got 2');",
                  'process.exitCode = 1;',
                ].join('\n'),
              },
        checks: ['node gate.mjs'],
        deps: {
          dependencies: {
            prepare: (...input) => preparer().prepare(...input),
            preparing: (taskId) => preparer().preparing(taskId),
            environment: (...input) => {
              if (throws()) throw new Error('The preparation record could not be read.');
              return preparer().environment(...input);
            },
          },
        },
      });
      const { store, taskId, root, clock } = thread;
      store.transaction(() =>
        new SavedCrews(store.db, () => new Date(0).toISOString()).setSoloReview(false),
      );
      const id = `prp_${'0'.repeat(25)}1`;
      late.preparer = new DependencyPreparer({
        store,
        home: dirname(root),
        now: clock.now,
        id: () => id,
        projectPath: () => root,
      });
      if ('npm' in row) {
        // The project installs tiny 1.2.3, and nobody prepared the thread's copy.
        writeFileSync(join(root, 'package.json'), manifest);
        writeFileSync(join(root, 'package-lock.json'), lock('1.2.3'));
        mkdirSync(join(root, 'node_modules/tiny'), { recursive: true });
        writeFileSync(
          join(root, 'node_modules/tiny/package.json'),
          JSON.stringify({ name: 'tiny', version: '1.2.3' }),
        );
        writeFileSync(join(root, 'node_modules/tiny/index.js'), 'module.exports = 1;\n');
      } else {
        const at = clock.now();
        const copy: DependencyPreparation = {
          id,
          taskId,
          scope: 'thread',
          scopeKey: taskId,
          state: 'prepared',
          layout: 'none',
          inputs: detectDependencies(root).inputs,
          treeDigest: null,
          bytes: null,
          limitBytes: 1024 * 1024,
          reason: null,
          preparedAt: at,
        };
        store.transaction(() => store.putDependencyPreparation(copy, at));
      }
      const ended = thread.line(/^(Crew (finished|stopped)|Checks passed)/);
      const asked = next(
        thread,
        (event) => event.type === 'chat.thread' && !!(event.payload as ChatThread).checks?.ask,
      );
      thread.send('Build it.', pick('openai'));
      if ('asks' in row) {
        // The project's manifest moves while the question waits, and the allow comes after.
        const ask = ((await asked).payload as ChatThread).checks?.ask;
        writeFileSync(join(root, 'package.json'), '{"name":"shop"}');
        const answer = act(store, (effects) =>
          thread.service.resolvePermission(
            {
              taskId,
              turnId: thread.read().turns[0].id,
              requestId: ask?.requestId ?? '',
              choice: 'allow',
            },
            effects,
          ),
        );
        assert.equal(answer.outcome, 'applied');
      }
      assert.equal(await ended, row.line);
      const read = thread.read();
      assert.deepEqual(
        read.thread.checks?.runs.map((run) => run.status),
        row.runs,
      );
      assert.deepEqual(
        read.turns.map((turn) => turn.role),
        ['assistant'],
      );
      if ('record' in row) {
        const record = store
          .dependencyPreparations(taskId)
          .find((value) => value.scope === 'thread');
        assert.deepEqual([record?.state, record?.reason], row.record);
      }
    });
});

// Claim: only Balanced and Glide run the gate after a writing turn. Manual runs nothing after a
// reply, whatever checks are on.
test('the gate runs after a writing turn in Glide and never in Manual', {
  timeout: 60000,
}, async (t) => {
  for (const flightMode of ['manual', 'glide'] as const)
    await t.test(flightMode, { timeout: 30000 }, async (t) => {
      const thread = gated(t, { flightMode, writes: ['Built it.'], checks: ['node --version'] });
      const done = turnReaches(thread, 'done');
      const passed = thread.line(/^Checks passed/);
      thread.send('Build it.', pick('openai'));
      await done;
      if (flightMode === 'glide') await passed;
      const read = thread.read();
      assert.deepEqual(
        read.thread.checks?.runs.map((run) => [run.trigger, run.status]),
        flightMode === 'glide' ? [['after-write', 'passed']] : [],
      );
      assert.equal(read.thread.checks?.ask, null);
      // A Solo crew whose gate passed has no chain to show.
      assert.equal(read.thread.crewChain, null);
      assert.deepEqual(
        thread.lines(),
        flightMode === 'glide' ? ['Checks passed: node --version.'] : [],
      );
    });
});

// Claim: a slice's writing turn passes its gate in the slice's own copy, with the slice's own
// prepared dependencies, before anything of it merges. A failure goes to the slice's fixer with
// the checks' output within the crew's two fixes. A slice that still fails stops the plan as
// failed, and nothing of it reaches the thread copy. A thread copy nobody prepared is prepared
// before the checks after the first merge, so they run with its dependencies. A reviewer added
// while the gate's question waits reviews the build, and the build's file still merges.
test("a slice's gate runs in its own copy before the merge, a failure repairs within the bound or fails the slice, and a reviewer added while it waits reviews the build", {
  timeout: 60000,
}, async (t) => {
  const failing = "console.log('gate: expected 3 got 2');\nprocess.exitCode = 1;";
  type Plan = Awaited<ReturnType<typeof lanePlan>>;
  const rows = [
    {
      name: 'a failure the first fix repairs',
      // Nobody prepared the thread copy before the plan.
      prepared: false,
      // It fails once, after the builder. Its marker sits outside every copy.
      gate: (home: string) =>
        `const marker = ${JSON.stringify(join(home, 'gate-ran'))};\nif (!existsSync(marker)) {\nwriteFileSync(marker, 'x');\n${failing}\n}`,
      local: [textReply('Fixed it.')],
      lines: [
        'Checks failed in slice 1: node gate.mjs. The fixer runs on their output.',
        'Checks passed in slice 1: node gate.mjs.',
        'Slice 1 finished: 1 file merged.',
        'Checks passed after slice 1 merged: node gate.mjs.',
        'Crew finished: 1 slice, 1 review, 1 fix. Final review: 0 findings. Closing fixes: 0. Checks: node gate.mjs (exit 1), node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
      ],
      card: ['finished', 'done'],
      runs: [
        ['after-write', 'failed', 1],
        ['after-write', 'passed', 1],
        ['combined', 'passed', 0],
      ],
      merged: 'one\n',
    },
    {
      name: 'a failure that outlasts two fixes',
      gate: () => failing,
      local: [textReply('Fixed one.'), textReply('Fixed two.')],
      lines: [
        'Checks failed in slice 1: node gate.mjs. The fixer runs on their output.',
        'Checks failed in slice 1: node gate.mjs. The fixer runs on their output.',
        'Plan stopped at slice 1: node gate.mjs still failed after 2 fixes. Run slice 1 again from the plan card.',
      ],
      card: ['stopped', 'failed'],
      runs: [
        ['after-write', 'failed', 1],
        ['after-write', 'failed', 1],
        ['after-write', 'failed', 1],
      ],
      merged: null,
    },
    {
      name: 'a reviewer added while the question waits',
      policy: 'allow-edits',
      gate: () => '',
      openai: [writes('a.txt', 'one\n'), textReply('Findings: 0')],
      local: [],
      waits: (plan: Plan) =>
        plan.store.transaction(() =>
          plan.service.configure({
            taskId: plan.taskId,
            crew: {
              name: 'Plan crew',
              members: [
                { role: 'builder', selection: pick('openai') },
                { role: 'reviewer', selection: pick('openai') },
                { role: 'fixer', selection: pick('local') },
                { role: 'orchestrator', selection: pick('openai') },
              ],
            },
          }),
        ),
      lines: [
        'Checks passed in slice 1: node gate.mjs.',
        'Slice 1 finished: 1 file merged.',
        'Checks passed after slice 1 merged: node gate.mjs.',
        'Crew finished: 1 slice, 2 reviews, 0 fixes. Final review: 0 findings. Closing fixes: 0. Checks: node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
      ],
      card: ['finished', 'done'],
      runs: [
        ['after-write', 'passed', 1],
        ['combined', 'passed', 0],
      ],
      merged: 'one\n',
    },
  ] as const;
  for (const row of rows)
    await t.test(row.name, { timeout: 30000 }, async (t) => {
      const plan = await lanePlan(t, {
        slices: 1,
        gate: row.gate,
        openai:
          'openai' in row ? [...row.openai] : [writes('a.txt', 'one\n'), textReply('Findings: 0')],
        local: [...row.local],
        ...('prepared' in row ? { prepared: row.prepared } : {}),
        ...('policy' in row ? { policy: row.policy } : {}),
      });
      if ('waits' in row) {
        await plan.until((read) => !!read.thread.checks?.ask);
        assert.equal(row.waits(plan).outcome, 'applied');
        assert.equal(plan.answer('allow-thread'), 'applied');
      }
      await plan.ended;
      assert.deepEqual(plan.lines(), row.lines);
      assert.equal(plan.threadCopy(), 'prepared');
      const read = plan.read();
      assert.deepEqual(
        [read.thread.plan?.phase, ...(read.thread.plan?.slices.map((slice) => slice.status) ?? [])],
        row.card,
      );
      // Each gate ran in the slice's copy and found `tiny` in the slice's own prepared tree.
      const where = (folder: number) =>
        folder ? plan.tiny(plan.copy(1)) : plan.tiny(plan.scratch);
      assert.deepEqual(
        plan.runs(),
        row.runs.map(([trigger, status, folder]) => [trigger, status, where(folder)]),
      );
      assert.deepEqual(
        plan.lanes().map(([key, state]) => [key, state]),
        [['1', 'prepared']],
      );
      for (const fix of plan.local.requests) {
        assert.equal(fix.role, 'fixer');
        assert.ok(fix.scratch.directory.endsWith(join('slices', '1', 'copy')));
        assert.match(fix.prompt, /^The project checks failed in the scratch copy\./m);
        assert.match(fix.prompt, /gate: expected 3 got 2/);
        assert.match(fix.prompt, /\.[\\/]node_modules[\\/]tiny[\\/]index\.js/);
        assert.doesNotMatch(fix.prompt, /\/slices\/1\/copy/);
      }
      assert.equal(plan.local.requests.length, row.local.length);
      const merged = join(plan.scratch, 'a.txt');
      assert.equal(existsSync(merged) ? readFileSync(merged, 'utf8') : null, row.merged);
    });
});
