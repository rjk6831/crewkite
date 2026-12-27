// Frames assumed from the controller, one per event:
//   { type: 'agent.event', cursor: '12', taskId: <tsk>, payload: <AgentEvent> }
//   { type: 'conversation.entry', cursor: '10', taskId: <tsk>, payload: <ChatMessage> }
// A thread read carries the log cursor it reflects when the controller sends one. The live events
// inside a read carry no cursor of their own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AgentEvent,
  ChatCatalogRead,
  ChatFailure,
  ChatFamily,
  ChatFlightMode,
  ChatMessage,
  ChatPlanSliceStatus,
  ChatPlanState,
  ChatRole,
  ChatThread,
  ChatThreadRead,
  ChatTurn,
  ChatTurnStats,
} from '@crewkite/contracts';
import { configureThread, readThread, sendMessage, type ThreadSource } from './commands.ts';
import { adjacentThread, canSend, shortcutFor, unsentText } from './composer-rules.ts';
import { acceptsType, deliveryNote, deliveryOf, tryWithChoices } from './file-fit.ts';
import { limitOffer, nextProviders, offerChoices } from './handoff-offer.ts';
import { outputLimitLine, outputSplit, statsSplit } from './output-limit.ts';
import { planCard, planlessText, planOverrides, planRow } from './plan-card.ts';
import {
  announcements,
  changesQueueEnvironment,
  earlierCursor,
  FIRST_READ_BACKOFF,
  initialThreadState,
  type LiveSignals,
  lastFamily,
  lastReply,
  lastUserMessage,
  liveSignals,
  newestTurnId,
  reduceThread,
  refreshesQueue,
  retryRead,
  storedHistory,
  THREAD_PAGE_SIZE,
  type ThreadEvent,
  type ThreadItem,
  TRY_AGAIN_AFTER_MS,
  threadItems,
  triedFamilies,
} from './thread-state.ts';
import {
  answerNote,
  type Block,
  blankTurn,
  briefLabel,
  replySource,
  runLabel,
  type ToolBlock,
  viewBlocks,
} from './turn-fold.ts';

const id = (prefix: string, n: number) => `${prefix}_0${String(n).padStart(25, '0')}`;
const task = id('tsk', 1);
const turn = id('trn', 1);
const stamp = '2026-10-23T10:00:00.000Z';

type Body = AgentEvent extends infer E ? (E extends AgentEvent ? Omit<E, 'turnId'> : never) : never;
const on = (turnId: string, cursor: number, event: Body): ThreadEvent => ({
  type: 'agent.event',
  cursor: String(cursor),
  taskId: task,
  payload: { ...event, turnId },
});
const agent = (cursor: number, event: Body) => on(turn, cursor, event);
const begin = (turnId: string, cursor: number) =>
  on(turnId, cursor, {
    type: 'turn.started',
    family: 'openai',
    model: 'large-1',
    effort: 'default',
    role: 'assistant',
  });
const user = (cursor: number, text: string): ThreadEvent => {
  const message: ChatMessage = {
    id: id('msg', cursor),
    taskId: task,
    at: stamp,
    cursor: String(cursor),
    author: { kind: 'user' },
    text,
    attachments: [],
    files: [],
  };
  return { type: 'conversation.entry', cursor: String(cursor), taskId: task, payload: message };
};
const started = (cursor: number) => begin(turn, cursor);
const run = (events: ThreadEvent[]) =>
  threadItems(reduceThread(initialThreadState(task), { type: 'events', events }));
const turnOf = (items: ThreadItem[]) => {
  const found = items.find((item) => item.kind === 'turn');
  assert.ok(found && found.kind === 'turn');
  return found.turn;
};

test('events fold into one timeline in cursor order', () => {
  const items = run([
    agent(13, { type: 'text.completed', itemId: 'a', text: 'Done.' }),
    started(11),
    user(10, 'Add the guard'),
    agent(12, { type: 'tool.started', callId: 'c1', kind: 'read', title: 'Read net.mjs' }),
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ['user', 'turn'],
  );
  assert.deepEqual(
    turnOf(items).blocks.map((block) => block.kind),
    ['tool', 'text'],
  );
});

test('a turn sits right after the user message that started it', () => {
  // Messages count on the conversation, 13 and 15, and agent events on the event log, 616 and 657.
  // The message decides where the turn goes.
  const [first, second] = [id('trn', 2), id('trn', 3)];
  const thread: ChatThread = {
    taskId: task,
    scratchReady: true,
    base: null,
    selection: null,
    permissionPolicy: 'ask',
    sessions: [],
    activeTurnId: null,
    autoHandoff: false,
    handoffMode: 'most-left',
    crew: null,
    flightMode: 'manual',
    crewChain: null,
    queued: [],
  };
  const at = (minutes: number) => new Date(Date.parse(stamp) + minutes * 60_000).toISOString();
  const record = (turnId: string, sequence: number, asked: number, more: Partial<ChatTurn> = {}) =>
    ({
      id: turnId,
      taskId: task,
      sequence,
      role: 'assistant',
      selection: { family: 'openai', model: 'large-1', effort: 'default' },
      userMessageId: id('msg', asked),
      assistantMessageId: null,
      state: 'done',
      startedAt: stamp,
      endedAt: stamp,
      failure: null,
      handoffFrom: null,
      rules: null,
      designSystem: null,
      spend: null,
      ...more,
    }) satisfies ChatTurn;
  const meta = (turn: ChatTurn, cursor: number): ThreadEvent => ({
    type: 'chat.turn',
    cursor: String(cursor),
    taskId: task,
    payload: turn,
  });
  const line = (cursor: number, author: ChatMessage['author'], text: string, written = stamp) => ({
    ...(user(cursor, text).payload as ChatMessage),
    author,
    at: written,
  });
  const reply = (cursor: number, turnId: string, written = stamp) =>
    line(
      cursor,
      { kind: 'assistant', turnId, family: 'openai', model: 'large-1', role: 'assistant' },
      'Done.',
      written,
    );
  const asked = (cursor: number) => user(cursor, `Question ${cursor}`).payload as ChatMessage;
  const keys = (state: ReturnType<typeof initialThreadState>) =>
    threadItems(state).map((item) => item.key);
  const load = (turns: ChatTurn[], messages: ChatMessage[]) =>
    reduceThread(initialThreadState(task), {
      type: 'loaded',
      read: { thread, turns, messages, liveEvents: [], cursor: '700' },
    });
  const interleaved = [id('msg', 13), `turn:${first}`, id('msg', 15), `turn:${second}`];

  // Two finished turns restored from a read, with every message written in the same minute.
  assert.deepEqual(
    keys(
      load(
        [record(first, 0, 13), record(second, 1, 15)],
        [asked(13), reply(14, first), asked(15), reply(16, second)],
      ),
    ),
    interleaved,
  );

  // Both turns built from the stream. The second is still running when its record arrives.
  let live = reduceThread(initialThreadState(task), {
    type: 'events',
    events: [
      user(13, 'Question 13'),
      begin(first, 616),
      on(first, 617, { type: 'text.completed', itemId: 'a', text: 'Done.' }),
      on(first, 618, { type: 'turn.completed', stopReason: 'done', failure: null }),
      meta(record(first, 0, 13), 619),
      user(15, 'Question 15'),
      begin(second, 657),
      on(second, 658, { type: 'text.delta', itemId: 'a', text: 'Look' }),
    ],
  });
  assert.deepEqual(keys(live), interleaved);
  live = reduceThread(live, {
    type: 'events',
    events: [meta(record(second, 1, 15, { state: 'running', endedAt: null }), 659)],
  });
  assert.deepEqual(keys(live), interleaved);

  // A limit handoff runs the same message again. The rerun follows the handoff line, and the
  // first turn's failure stays above both.
  const limit: ChatFailure = {
    stage: 'stream',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.',
    providerMessage: null,
    method: null,
    code: null,
    resetsAt: null,
    nextAction: 'Continue on another provider.',
  };
  assert.deepEqual(
    keys(
      load(
        [
          record(first, 0, 10, { state: 'failed', failure: limit }),
          record(second, 1, 10, { startedAt: at(2) }),
        ],
        [
          asked(10),
          line(11, { kind: 'system', turnId: first }, 'OpenAI reached its usage limit.', at(1)),
          line(12, { kind: 'system', turnId: null }, 'Continued on Anthropic from OpenAI.', at(2)),
          reply(13, second, at(3)),
        ],
      ),
    ),
    [id('msg', 10), `failure:${first}`, id('msg', 12), `turn:${second}`],
  );
});

test('a side question stays where it was asked as the thread goes on', () => {
  // The builder still runs on message 10 when the question goes in at 12. A new main message at
  // 14 starts the next turn, and the question is then retried on another family.
  const [builder, next, refused, retried] = [
    id('trn', 2),
    id('trn', 3),
    id('trn', 4),
    id('trn', 5),
  ];
  const record = (turnId: string, sequence: number, asked: number, more: Partial<ChatTurn>) =>
    ({
      id: turnId,
      taskId: task,
      sequence,
      role: 'assistant',
      selection: { family: 'openai', model: 'large-1', effort: 'default' },
      userMessageId: id('msg', asked),
      assistantMessageId: null,
      state: 'done',
      startedAt: stamp,
      endedAt: stamp,
      failure: null,
      handoffFrom: null,
      rules: null,
      designSystem: null,
      spend: null,
      ...more,
    }) satisfies ChatTurn;
  const local = { family: 'local', model: 'local-27b', effort: 'default' } as const;
  const later = new Date(Date.parse(stamp) + 60_000).toISOString();
  const answer: ChatMessage = {
    ...(user(16, 'It clamps at zero.').payload as ChatMessage),
    at: later,
    author: { kind: 'assistant', turnId: retried, family: 'anthropic', model: 'm', role: 'ask' },
  };
  const state = reduceThread(initialThreadState(task), {
    type: 'loaded',
    read: {
      thread: {
        taskId: task,
        scratchReady: true,
        base: null,
        selection: null,
        permissionPolicy: 'ask',
        sessions: [],
        activeTurnId: next,
        autoHandoff: false,
        handoffMode: 'most-left',
        crew: null,
        flightMode: 'manual',
        crewChain: null,
        queued: [],
      },
      turns: [
        record(builder, 0, 10, {}),
        record(refused, 1, 12, {
          role: 'ask',
          selection: local,
          state: 'failed',
          failure: {
            stage: 'prompt',
            kind: 'protocol',
            message: 'This request takes 9,120 tokens.',
            providerMessage: null,
            method: null,
            code: null,
            resetsAt: null,
            nextAction: 'Shorten it.',
          },
        }),
        record(next, 2, 14, { state: 'running', endedAt: null }),
        record(retried, 3, 12, {
          role: 'ask',
          selection: { family: 'anthropic', model: 'm', effort: 'default' },
          assistantMessageId: answer.id,
          startedAt: later,
          endedAt: later,
        }),
      ],
      messages: [
        user(10, 'Implement netMinor').payload as ChatMessage,
        user(12, 'Where is netMinor used?').payload as ChatMessage,
        user(14, 'Add a test').payload as ChatMessage,
        answer,
      ],
      liveEvents: [],
      cursor: '700',
    },
  });
  const items = threadItems(state);
  assert.deepEqual(
    items.map((item) => item.key),
    [id('msg', 10), `turn:${builder}`, `side:${id('msg', 12)}`, id('msg', 14), `turn:${next}`],
  );
  const side = items[2];
  assert.ok(side.kind === 'side');
  assert.equal(side.question, 'Where is netMinor used?');
  assert.deepEqual(
    side.attempts.map((attempt) => attempt.id),
    [refused, retried],
  );
  // Retry and the queue read the main thread, so the newest turn is the builder's.
  assert.equal(newestTurnId(state), next);
  // Deleted, every attempt keeps its row for usage and the thread draws none of them, even while
  // the question's message is still loaded.
  const turnMeta = { ...state.turnMeta };
  for (const attempt of [refused, retried])
    turnMeta[attempt] = { ...turnMeta[attempt], removedAt: later };
  assert.deepEqual(
    threadItems({ ...state, turnMeta }).map((item) => item.key),
    [id('msg', 10), `turn:${builder}`, id('msg', 14), `turn:${next}`],
  );
  // The composer's meter stops counting its question and answer at once.
  assert.deepEqual(
    storedHistory({ ...state, turnMeta }).map((entry) => entry.text),
    ['Implement netMinor', 'Add a test'],
  );
  // Try with offers only the families this question has not run on.
  assert.deepEqual(triedFamilies(state, retried), ['local', 'anthropic']);
  // The live region says the answer this view watched run, and nothing for the older refusal.
  const watching: LiveSignals = {
    known: new Set([builder, refused, next, retried]),
    live: new Set([next, retried]),
    newest: next,
    finished: new Map(),
    requests: new Map(),
  };
  assert.deepEqual(announcements(watching, liveSignals(items)), ['Side question answered.']);
  // An ask the side question waits on is said once, like the builder's.
  const ask: Block = {
    kind: 'permission',
    id: 'permission:p9',
    requestId: 'p9',
    callId: null,
    question: 'Read package.json?',
    detail: null,
    options: [{ id: 'once', label: 'Allow once', kind: 'allow-once' }],
    choice: null,
  };
  const waiting: ThreadItem = {
    ...side,
    attempts: [
      { ...blankTurn(retried), ended: false, status: 'waiting-permission', blocks: [ask] },
    ],
  };
  assert.deepEqual(announcements(liveSignals(items), liveSignals([waiting])), [
    'Permission requested: Read package.json?',
  ]);
});

test('text deltas accumulate into one assistant message that the completed text replaces', () => {
  const deltas = ['The ', 'guard ', 'is in.'].map((text, index) =>
    agent(11 + index, { type: 'text.delta', itemId: 'a', text }),
  );
  const streaming = turnOf(run([started(10), ...deltas])).blocks;
  assert.equal(streaming.length, 1);
  assert.equal(streaming[0].kind === 'text' && streaming[0].text, 'The guard is in.');
  const completed = turnOf(
    run([
      started(10),
      ...deltas.slice(0, 2),
      agent(14, { type: 'text.completed', itemId: 'a', text: 'The guard is in.' }),
    ]),
  ).blocks;
  assert.equal(completed.length, 1);
  assert.equal(completed[0].kind === 'text' && completed[0].text, 'The guard is in.');
  // Copy reply takes the Markdown the model wrote, text blocks only, in order.
  const markdown = '| a |\n| - |\n| 1 |';
  assert.equal(
    replySource(
      turnOf(
        run([
          started(10),
          agent(11, { type: 'text.completed', itemId: 'a', text: 'First.' }),
          agent(12, { type: 'tool.started', callId: 'c1', kind: 'read', title: 'Read net.mjs' }),
          agent(13, { type: 'text.completed', itemId: 'b', text: markdown }),
        ]),
      ).blocks,
    ),
    `First.\n\n${markdown}`,
  );
});

test('a permission request holds the turn until its resolution arrives', () => {
  const request = agent(11, {
    type: 'permission.requested',
    requestId: 'p1',
    callId: null,
    question: 'Run the tests?',
    detail: null,
    options: [{ id: 'once', label: 'Allow once', kind: 'allow-once' }],
  });
  assert.equal(turnOf(run([started(10), request])).status, 'waiting-permission');
  const resolved = turnOf(
    run([
      started(10),
      request,
      agent(12, { type: 'permission.resolved', requestId: 'p1', choice: 'once' }),
    ]),
  );
  assert.equal(resolved.status, 'running');
  const card = resolved.blocks[0];
  assert.equal(card.kind === 'permission' && card.choice, 'once');

  // The live region says a request once, and a reply when this view watched it finish. The first
  // view of a thread says nothing, and neither does a turn that Load earlier brings in done.
  const signals = (events: ThreadEvent[]) => liveSignals(run(events));
  const done = agent(13, { type: 'turn.completed', stopReason: 'done', failure: null });
  const reply = agent(12, { type: 'text.completed', itemId: 'a', text: 'Done.' });
  const waiting = signals([started(10), request]);
  const answered = signals([
    started(10),
    request,
    agent(12, { type: 'permission.resolved', requestId: 'p1', choice: 'once' }),
  ]);
  const finished = signals([started(10), request, reply, done]);
  const older = signals([
    on(id('trn', 7), 5, {
      type: 'turn.started',
      family: 'openai',
      model: 'large-1',
      effort: 'default',
      role: 'reviewer',
    }),
    on(id('trn', 7), 6, { type: 'text.completed', itemId: 'a', text: 'Looks fine.' }),
    on(id('trn', 7), 7, { type: 'turn.completed', stopReason: 'done', failure: null }),
    started(10),
    reply,
    done,
  ]);
  const rows: [string, LiveSignals | null, LiveSignals, string[]][] = [
    ['a first view is the baseline', null, finished, []],
    [
      'a new request is said once',
      signals([started(10)]),
      waiting,
      ['Permission requested: Run the tests?'],
    ],
    ['the same request is not said again', waiting, waiting, []],
    ['an answered request says nothing', waiting, answered, []],
    ['a reply watched running says it finished', waiting, finished, ['Reply finished.']],
    ['a reply already announced stays quiet', finished, finished, []],
    ['an older turn paged in says nothing', finished, older, []],
  ];
  for (const [claim, before, after, want] of rows)
    assert.deepEqual(announcements(before, after), want, claim);
});

test('a failed turn adds a system line with the cause and the next action', () => {
  const failure: ChatFailure = {
    stage: 'prompt',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.',
    providerMessage: 'rate_limit_exceeded',
    method: 'turn/start',
    code: 429,
    resetsAt: null,
    nextAction: 'Continue on another provider.',
  };
  const items = run([
    started(10),
    agent(11, { type: 'turn.completed', stopReason: 'limit', failure }),
  ]);
  // The turn produced nothing to show, so the line stands alone.
  assert.deepEqual(
    items.map((item) => item.kind),
    ['failure'],
  );
  const line = items[0];
  assert.ok(line.kind === 'failure');
  assert.equal(line.failure.nextAction, 'Continue on another provider.');
});

test('a stopped turn shows its partial text and the line that says why, and no failure line', () => {
  const stop: ChatFailure = {
    stage: 'stream',
    kind: 'stopped',
    message: 'The turn was stopped.',
    providerMessage: null,
    method: null,
    code: null,
    resetsAt: null,
    nextAction: 'Send a new message to continue.',
  };
  const end = (cursor: number) =>
    agent(cursor, { type: 'turn.completed', stopReason: 'stopped', failure: stop });
  // The controller writes one line per stop, naming the turn it stopped.
  const why: ChatMessage = {
    id: id('msg', 13),
    taskId: task,
    at: stamp,
    cursor: '13',
    author: { kind: 'system', turnId: turn },
    text: 'Stopped: Send now started the next message.',
    attachments: [],
    files: [],
  };
  const line: ThreadEvent = {
    type: 'conversation.entry',
    cursor: '13',
    taskId: task,
    payload: why,
  };
  const items = run([
    started(10),
    agent(11, { type: 'text.delta', itemId: 'a', text: 'The guard ' }),
    end(12),
    line,
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ['turn'],
  );
  const view = turnOf(items);
  assert.equal(view.status, 'stopped');
  assert.equal(view.failure, null);
  assert.equal(view.stopNote, 'Stopped: Send now started the next message.');
  assert.equal(view.blocks[0].kind === 'text' && view.blocks[0].text, 'The guard ');
  // A stop before any output still leaves a row, so the person sees that it stopped.
  assert.equal(turnOf(run([started(10), end(11)])).status, 'stopped');
});

test('a tool keeps the exact request and the source of its answer, even when the client asks first', () => {
  const options = [
    { id: 'allow-once', label: 'Allow once', kind: 'allow-once' },
    { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
    { id: 'deny', label: 'Deny', kind: 'deny' },
  ] as const;
  const rows = [
    { by: 'thread-grant', choice: 'allow-thread', note: 'Allowed for this thread' },
    { by: 'policy', choice: 'allow-once', note: 'Allowed by the Permissions policy' },
    {
      by: 'flight-mode',
      choice: 'allow-once',
      note: 'Allowed: read-only command in the scratch copy',
    },
    { by: 'read-only', choice: 'deny', note: 'Declined: this turn only reads' },
    { by: 'person', choice: 'allow-thread', note: 'Allow for this thread' },
  ] as const;
  for (const row of rows) {
    // The client asks before the tool starts, so the line lands once the card exists.
    const view = turnOf(
      run([
        started(10),
        agent(11, {
          type: 'permission.requested',
          requestId: 'p1',
          callId: 'c1',
          kind: 'command',
          question: 'Run this command?',
          detail: 'ls',
          options: [...options],
        }),
        agent(12, {
          type: 'permission.resolved',
          requestId: 'p1',
          choice: row.choice,
          answeredBy: row.by,
        }),
        agent(13, { type: 'tool.started', callId: 'c1', kind: 'command', title: 'ls' }),
      ]),
    );
    const shown = viewBlocks(view.blocks, false);
    assert.equal(shown.length, 1);
    const call = shown[0];
    assert.ok(call.kind === 'tool');
    const decision = call.decisions?.[0];
    assert.ok(decision);
    assert.equal(decision.detail, 'ls');
    assert.equal(decision.answeredBy, row.by);
    assert.equal(answerNote(decision, call.toolKind), row.note);
    assert.equal(answerNote(decision), row.note);
  }
});

// The view only guesses whether a message will wait. When the controller queues one the view
// thought would start, the queued list shows it and the bubble goes.
test('a message the controller queued leaves no pending bubble', () => {
  const text = 'Then the totals.';
  const thread: ChatThread = {
    taskId: task,
    scratchReady: true,
    base: null,
    selection: null,
    permissionPolicy: 'ask',
    sessions: [],
    activeTurnId: turn,
    autoHandoff: false,
    handoffMode: 'most-left',
    crew: null,
    flightMode: 'manual',
    crewChain: null,
    queued: [{ id: id('msg', 9), at: stamp, text, role: 'assistant', attachments: [], files: [] }],
  };
  const pending = { localId: 'local-1', text, files: [], at: stamp };
  const sent = reduceThread(initialThreadState(task), { type: 'sending', pending });
  const event: ThreadEvent = { type: 'chat.thread', cursor: '20', taskId: task, payload: thread };
  const queued = reduceThread(sent, { type: 'events', events: [event] });
  assert.deepEqual(threadItems(queued), []);
  assert.deepEqual(
    queued.thread?.queued.map((message) => message.text),
    [text],
  );

  // The chips show on the pending message and stay when the stored entry replaces it. The entry
  // arrives in its stored shape, which names the files.
  const file = { id: 'a'.repeat(64), name: 'plan.pdf', mimeType: 'application/pdf', bytes: 9 };
  const sentFiles = reduceThread(initialThreadState(task), {
    type: 'sending',
    pending: { localId: 'local-2', text: 'See the plan', files: [file], at: stamp },
  });
  const userItem = (state: typeof sentFiles) => {
    const item = threadItems(state).find((row) => row.kind === 'user');
    return item?.kind === 'user' ? item : undefined;
  };
  assert.deepEqual(userItem(sentFiles)?.files, [file]);
  const stored = reduceThread(sentFiles, {
    type: 'events',
    events: [
      {
        type: 'conversation.entry',
        cursor: '30',
        taskId: task,
        payload: {
          kind: 'user-message',
          id: id('msg', 30),
          taskId: task,
          revision: 1,
          cursor: '30',
          at: stamp,
          author: { kind: 'user' },
          text: 'See the plan',
          files: [file],
        },
      },
    ],
  });
  assert.equal(userItem(stored)?.pending, false);
  assert.deepEqual(userItem(stored)?.files, [file]);

  // A message of files alone has empty text, and its stored entry replaces the pending one.
  const bare = reduceThread(initialThreadState(task), {
    type: 'sending',
    pending: { localId: 'local-3', text: '', files: [file], at: stamp },
  });
  assert.deepEqual([userItem(bare)?.text, userItem(bare)?.pending], ['', true]);
  const bareStored = reduceThread(bare, {
    type: 'events',
    events: [
      {
        type: 'conversation.entry',
        cursor: '31',
        taskId: task,
        payload: {
          kind: 'user-message',
          id: id('msg', 31),
          taskId: task,
          revision: 1,
          cursor: '31',
          at: stamp,
          author: { kind: 'user' },
          text: '',
          files: [file],
        },
      },
    ],
  });
  assert.equal(threadItems(bareStored).filter((row) => row.kind === 'user').length, 1);
  assert.deepEqual([userItem(bareStored)?.text, userItem(bareStored)?.pending], ['', false]);
  assert.deepEqual(userItem(bareStored)?.files, [file]);
  // Up in an empty composer loads this message back, files and all.
  assert.deepEqual(lastUserMessage(bareStored), { text: '', files: [file] });
  assert.equal(lastUserMessage(initialThreadState(task)), null);
});

test('a reopened thread shows its queue reason until a newer snapshot replaces the queue', async () => {
  const line =
    'Anthropic is answering in another thread. This message starts when that reply ends.';
  const message = {
    id: id('msg', 1),
    at: stamp,
    text: 'Clamp the discount.',
    role: 'assistant' as const,
    attachments: [],
    files: [],
  };
  const thread: ChatThread = {
    taskId: task,
    scratchReady: true,
    base: null,
    selection: null,
    permissionPolicy: 'ask',
    sessions: [],
    activeTurnId: null,
    autoHandoff: false,
    handoffMode: 'most-left',
    crew: null,
    flightMode: 'manual',
    crewChain: null,
    queued: [message],
  };
  const data = {
    kind: 'chat-thread' as const,
    thread,
    turns: [],
    messages: [],
    liveEvents: [],
    cursor: '30',
  };
  const read = (next?: string) => {
    const source = {
      command: async () => ({ outcome: 'applied', data, next }),
      subscribe: () => () => {},
    } satisfies ThreadSource;
    return readThread(source, task);
  };
  const reopened = reduceThread(initialThreadState(task), {
    type: 'loaded',
    read: await read(line),
  });
  assert.equal(reopened.queueWait, line);
  for (const type of ['chat.catalog', 'task.removed']) {
    const event = { type, cursor: '31', taskId: null, payload: null };
    assert.equal(changesQueueEnvironment(type), true, type);
    assert.equal(refreshesQueue(event, task, reopened.thread), true, type);
    // The read can be ready while React still renders no thread or the previous thread.
    assert.equal(refreshesQueue(event, task, null), true, type);
    assert.equal(
      refreshesQueue(event, task, { ...thread, taskId: id('tsk', 2), queued: [] }),
      true,
      type,
    );
  }
  const fromEarlierController = reduceThread(initialThreadState(task), {
    type: 'loaded',
    read: await read(),
  });
  assert.equal(fromEarlierController.queueWait, null);
  assert.deepEqual(fromEarlierController.thread?.queued, [message]);
  const replaced = reduceThread(reopened, {
    type: 'events',
    events: [
      {
        type: 'chat.thread',
        cursor: '31',
        taskId: task,
        payload: { ...thread, queued: [{ ...message, id: id('msg', 2) }] },
      },
    ],
  });
  const late = reduceThread(replaced, { type: 'loaded', read: await read(line) });
  assert.equal(late.queueWait, null);
  assert.equal(late.thread?.queued[0]?.id, id('msg', 2));
});

test('the limit offer shows only while the newest turn is the one that hit a limit', () => {
  const second = id('trn', 2);
  const failure = (kind: ChatFailure['kind']): ChatFailure => ({
    stage: 'stream',
    kind,
    message: 'The turn stopped.',
    providerMessage: null,
    method: null,
    code: null,
    resetsAt: null,
    nextAction: 'Continue on another provider.',
  });
  const end = (turnId: string, cursor: number, stopReason: 'limit' | 'held' | 'error' | 'done') =>
    on(turnId, cursor, {
      type: 'turn.completed',
      stopReason,
      failure:
        stopReason === 'done'
          ? null
          : failure(stopReason === 'limit' ? 'usage-limit' : 'client-exit'),
    });
  const offer = (events: ThreadEvent[], pending = false) => {
    let state = reduceThread(initialThreadState(task), { type: 'events', events });
    if (pending)
      state = reduceThread(state, {
        type: 'sending',
        pending: { localId: 'local-1', text: 'Add the guard', files: [], at: stamp },
      });
    return limitOffer(state);
  };
  const stopped = [user(10, 'Add the guard'), begin(turn, 11), end(turn, 12, 'limit')];

  assert.deepEqual(offer(stopped), {
    turnId: turn,
    family: 'openai',
    mode: 'most-left',
    held: false,
  });
  // A turn CrewKite held back can go on elsewhere too, and has no reset to wait for.
  assert.equal(offer([...stopped.slice(0, 2), end(turn, 12, 'held')])?.held, true);
  // The message is on its way to another provider, so the choice is made.
  assert.equal(offer(stopped, true), null);
  // A newer turn that finished, or stopped for another reason, leaves nothing to offer.
  const newer = (stopReason: 'limit' | 'error' | 'done') => [
    ...stopped,
    user(13, 'Try again'),
    begin(second, 14),
    end(second, 15, stopReason),
  ];
  assert.equal(offer(newer('done')), null);
  assert.equal(offer(newer('error')), null);
  // A newer turn that also hit a limit moves the offer to it.
  assert.equal(offer(newer('limit'))?.turnId, second);

  // A reopened thread has the stored turns and no stream. The stored failure carries the cause.
  const stored = (
    n: number,
    state: ChatTurn['state'],
    cause: ChatFailure['kind'],
    stopReason?: ChatTurn['stopReason'],
  ): ChatTurn => ({
    id: id('trn', n),
    taskId: task,
    sequence: n - 1,
    role: 'assistant',
    selection: { family: 'anthropic', model: 'large-2', effort: 'default' },
    userMessageId: id('msg', 10 * n),
    assistantMessageId: null,
    state,
    startedAt: stamp,
    endedAt: stamp,
    failure: state === 'failed' ? failure(cause) : null,
    handoffFrom: null,
    rules: null,
    designSystem: null,
    spend: null,
    ...(stopReason ? { stopReason } : {}),
  });
  const thread: ChatThread = {
    taskId: task,
    scratchReady: false,
    base: null,
    selection: null,
    permissionPolicy: 'ask',
    sessions: [],
    activeTurnId: null,
    autoHandoff: false,
    handoffMode: 'most-left',
    crew: null,
    flightMode: 'manual',
    crewChain: null,
    queued: [],
  };
  const reopened = (turns: ChatTurn[], plan: ChatPlanState | null = null) =>
    limitOffer(
      reduceThread(initialThreadState(task), {
        type: 'loaded',
        read: {
          thread: { ...thread, plan },
          turns,
          messages: [user(10, 'Add the guard'), user(20, 'Try again')].map(
            (event) => event.payload as ChatMessage,
          ),
          liveEvents: [],
          cursor: '20',
        },
      }),
    );
  const first = stored(1, 'failed', 'usage-limit');
  assert.equal(reopened([first])?.family, 'anthropic');
  assert.equal(reopened([first])?.held, false);
  assert.equal(reopened([stored(1, 'failed', 'held', 'held')])?.held, true);
  assert.equal(reopened([first, stored(2, 'done', 'usage-limit')]), null);
  assert.equal(reopened([first, stored(2, 'failed', 'client-exit')]), null);
  // A stored stop reason decides before the failure kind. Turns without one keep the fallback above.
  assert.equal(reopened([stored(1, 'failed', 'client-exit', 'limit')])?.family, 'anthropic');
  assert.equal(reopened([stored(1, 'failed', 'usage-limit', 'error')]), null);
  // A running plan passes the step on itself. Once it stops, the person chooses.
  const plan = (phase: ChatPlanState['phase']): ChatPlanState => ({
    planId: 'p1',
    orchestratorTurnId: id('trn', 9),
    goal: 'Add the guard.',
    phase,
    slices: [
      {
        id: 1,
        title: 'Guard',
        difficulty: 'easy',
        depends: [],
        readOnly: false,
        status: phase === 'running' ? 'running' : 'failed',
        assignment: null,
        candidates: [],
        turnId: first.id,
      },
    ],
  });
  const cut = { ...first, slice: 1 };
  assert.equal(reopened([cut], plan('running')), null);
  assert.equal(reopened([cut], plan('stopped'))?.family, 'anthropic');
  // A side question asked after the limit runs beside the thread and leaves the offer standing.
  const aside = { ...stored(2, 'done', 'usage-limit'), role: 'ask' as const };
  assert.equal(reopened([first, aside])?.turnId, first.id);
});

test('only an open request interrupts a group of approved tools', () => {
  const tool = (call: string, toolKind: ToolBlock['toolKind'], more: Partial<ToolBlock> = {}) =>
    ({
      kind: 'tool',
      id: `tool:${call}`,
      toolKind,
      title: call,
      input: undefined,
      output: '',
      truncated: false,
      status: 'ok',
      diff: null,
      summary: null,
      subagents: null,
      ...more,
    }) satisfies ToolBlock;
  const thought = (item: string, text: string, done = true): Block => ({
    kind: 'thinking',
    id: `thinking:${item}`,
    text,
    done,
  });
  const said: Block = { kind: 'text', id: 'text:a', text: 'Now the tests.', done: true };
  const asked: Block = {
    kind: 'permission',
    id: 'permission:p1',
    requestId: 'p1',
    callId: 'r3',
    question: 'Read the key file?',
    detail: null,
    options: [{ id: 'once', label: 'Allow once', kind: 'allow-once' }],
    choice: 'once',
  };
  const ask = (request: string, call: string, choice: string | null = null): Block => ({
    ...asked,
    id: `permission:${request}`,
    requestId: request,
    callId: call,
    question: 'Run this command?',
    choice,
  });
  // A run shows as its label and any other block as its id.
  const cases: { name: string; blocks: Block[]; ended?: boolean; want: string[] }[] = [
    {
      name: 'reads and searches fold',
      blocks: [tool('r1', 'read'), tool('r2', 'read'), tool('s1', 'search')],
      want: ['Read 2 files, searched once'],
    },
    { name: 'a single call keeps its own line', blocks: [tool('r1', 'read')], want: ['tool:r1'] },
    {
      name: 'a running read updates the same group',
      blocks: [tool('r1', 'read'), tool('r2', 'read'), tool('r3', 'read', { status: 'running' })],
      ended: false,
      want: ['3 tool calls, 1 running'],
    },
    {
      name: 'text separates runs and a failed call marks its group',
      blocks: [
        tool('s1', 'search'),
        tool('s2', 'search'),
        tool('e1', 'edit'),
        tool('r1', 'read'),
        said,
        tool('r2', 'read'),
        tool('c1', 'command'),
        tool('r3', 'read', { status: 'error' }),
      ],
      want: ['Read 1 file, searched 2 times, 1 edit', 'text:a', '3 tool calls, 1 failed'],
    },
    {
      name: 'a running group keeps the failed count',
      blocks: [tool('r1', 'read', { status: 'error' }), tool('r2', 'read', { status: 'running' })],
      ended: false,
      want: ['2 tool calls, 1 running, 1 failed'],
    },
    {
      name: 'folder listings, file reads and searches can arrive as unclassified calls',
      blocks: [tool('list_dir', 'other'), tool('read_file', 'other'), tool('search_tool', 'other')],
      want: ['Read 1 file, listed 1 folder, searched once'],
    },
    {
      name: 'an answered read stays in the run',
      blocks: [tool('r1', 'read'), tool('r2', 'read'), tool('r3', 'read'), asked],
      want: ['Read 3 files'],
    },
    {
      // One state per request: the command waits in its request card alone.
      name: 'a call waiting on its request shows only the request',
      blocks: [tool('c1', 'command', { status: 'running' }), ask('p2', 'c1')],
      ended: false,
      want: ['permission:p2'],
    },
    {
      name: 'a request the turn ended before an answer shows once, without a stopped card',
      blocks: [tool('c1', 'command', { status: 'stopped' }), ask('p2', 'c1'), ask('p3', 'c2')],
      want: ['permission:p2', 'permission:p3'],
    },
    {
      name: 'a cancelled request shows once with the reason it never ran',
      blocks: [tool('c1', 'command', { status: 'stopped' }), ask('p2', 'c1', 'cancelled')],
      want: ['permission:p2'],
    },
    {
      name: 'a request asked again for the same call shows the newest one',
      blocks: [tool('c1', 'command', { status: 'running' }), ask('p2', 'c1'), ask('p3', 'c1')],
      ended: false,
      want: ['permission:p3'],
    },
    {
      name: 'a single call keeps the answer in its details',
      blocks: [tool('c1', 'command'), ask('p2', 'c1', 'once')],
      want: ['tool:c1'],
    },
    {
      name: 'commands with either kind of answer stay together until the next paragraph',
      blocks: [
        tool('c1', 'command'),
        ask('p4', 'c1', 'once'),
        { ...said, text: '  ' },
        { ...asked, answeredBy: 'policy' },
        tool('r3', 'read'),
        said,
        tool('c2', 'command'),
        tool('c3', 'command'),
      ],
      want: ['Read 1 file, 1 command', 'text:a', 'Ran commands'],
    },
    {
      name: 'a linked denial stays visible even if the provider leaves the call running',
      blocks: [
        tool('r1', 'read'),
        { ...asked, choice: 'no', options: [{ id: 'no', kind: 'deny', label: 'Deny' }] },
        tool('r3', 'read', { status: 'running' }),
      ],
      want: ['2 tool calls, 1 running, 1 permission denied'],
    },
    {
      name: 'a refusal with no matching call keeps the group open',
      blocks: [
        tool('r1', 'read'),
        {
          ...asked,
          callId: null,
          choice: 'no',
          options: [{ id: 'no', kind: 'deny', label: 'Deny' }],
        },
        tool('r2', 'read'),
      ],
      want: ['2 tool calls, 1 permission denied'],
    },
    {
      name: 'a decision without a call id stays between calls without inflating the count',
      blocks: [tool('c1', 'command'), { ...asked, callId: null }, tool('r3', 'read')],
      want: ['Read 1 file, 1 command'],
    },
    {
      name: 'a thought that ended with no text draws nothing and keeps the run',
      blocks: [tool('r1', 'read'), thought('a', ''), tool('r2', 'read'), thought('b', 'Tests.')],
      want: ['Read 2 files', 'thinking:b'],
    },
    {
      name: 'a live thought with no text yet still shows',
      blocks: [thought('a', '', false)],
      ended: false,
      want: ['thinking:a'],
    },
  ];
  for (const { name, blocks, ended = true, want } of cases)
    assert.deepEqual(
      viewBlocks(blocks, ended).map((item) => (item.kind === 'run' ? runLabel(item) : item.id)),
      want,
      name,
    );

  const first = ask('p2', 'c1', 'once');
  const second = ask('p3', 'c1', 'once');
  const unlinked = { ...asked, callId: null };
  const [group] = viewBlocks(
    [tool('c1', 'command'), first, second, unlinked, tool('r3', 'read')],
    true,
  );
  assert.ok(group.kind === 'run');
  assert.deepEqual(group.tools[0].decisions, [first, second]);
  assert.equal(group.items[1], unlinked);
});

test('the thread moves away from the family of its newest assistant turn, even one with no text', () => {
  const second = id('trn', 2);
  const limit: ChatFailure = {
    stage: 'stream',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.',
    providerMessage: null,
    method: null,
    code: null,
    resetsAt: null,
    nextAction: 'Continue on another provider.',
  };
  const opened = (turnId: string, cursor: number, family: ChatFamily, role: ChatRole) =>
    on(turnId, cursor, { type: 'turn.started', family, model: 'large-1', effort: 'default', role });
  const done = (turnId: string, cursor: number) =>
    on(turnId, cursor, { type: 'turn.completed', stopReason: 'done', failure: null });
  const record = (
    turnId: string,
    sequence: number,
    family: ChatFamily,
    state: ChatTurn['state'],
  ): ThreadEvent => ({
    type: 'chat.turn',
    cursor: String(30 + sequence),
    taskId: task,
    payload: {
      id: turnId,
      taskId: task,
      sequence,
      role: 'assistant',
      selection: { family, model: 'large-1', effort: 'default' },
      userMessageId: id('msg', 10),
      assistantMessageId: null,
      state,
      startedAt: stamp,
      endedAt: stamp,
      failure: state === 'failed' ? limit : null,
      handoffFrom: null,
      rules: null,
      designSystem: null,
      spend: null,
    } satisfies ChatTurn,
  });
  const fold = (events: ThreadEvent[]) =>
    reduceThread(initialThreadState(task), { type: 'events', events });
  const family = (events: ThreadEvent[]) => {
    const state = fold(events);
    return lastFamily(state, threadItems(state));
  };
  // The controller reruns only the newest turn. Retry and Try with show on it alone, and
  // Regenerate shows when that turn finished, with a reply or with nothing written.
  const rerun = (events: ThreadEvent[]) => {
    const state = fold(events);
    return { newest: newestTurnId(state), regenerate: lastReply(state, threadItems(state)) };
  };

  // Anthropic answered, then OpenAI hit its limit before any text. That turn has no row, and the
  // controller still counts it as the family the thread is on.
  const limited = [
    user(10, 'Add the guard'),
    record(turn, 0, 'anthropic', 'done'),
    opened(turn, 11, 'anthropic', 'assistant'),
    agent(12, { type: 'text.completed', itemId: 'a', text: 'Done.' }),
    done(turn, 13),
    record(second, 1, 'openai', 'failed'),
    opened(second, 14, 'openai', 'assistant'),
    on(second, 15, { type: 'turn.completed', stopReason: 'limit', failure: limit }),
  ];
  assert.equal(family(limited), 'openai');
  assert.deepEqual(
    rerun(limited),
    { newest: second, regenerate: null },
    'a failed turn after a reply leaves the reply without Regenerate',
  );

  // Before any record arrives the rows decide. A second opinion borrows another family for one
  // turn, so it is never the family the thread moves away from.
  const opinion = [
    opened(turn, 11, 'openai', 'assistant'),
    agent(12, { type: 'text.completed', itemId: 'a', text: 'Done.' }),
    done(turn, 13),
    opened(second, 14, 'local', 'advisor'),
    on(second, 15, { type: 'text.completed', itemId: 'a', text: 'Looks right.' }),
    done(second, 16),
  ];
  assert.equal(family(opinion), 'openai');
  assert.deepEqual(
    rerun(opinion),
    { newest: second, regenerate: second },
    'Regenerate goes to the second opinion, the newest turn, and skips the reply before it',
  );
  assert.deepEqual(
    rerun(opinion.slice(0, 5)),
    { newest: second, regenerate: null },
    'a newest turn still running offers no Regenerate',
  );

  // A turn can end done with no text, as when the person denied a read. It has no block to draw,
  // and Regenerate still goes to it.
  const silent = [opened(turn, 11, 'anthropic', 'orchestrator'), done(turn, 12)];
  assert.deepEqual(
    rerun(silent),
    { newest: turn, regenerate: turn },
    'a done turn with no reply offers Regenerate',
  );
});

test('a reply restored from a thread read keeps the role, effort and stats of its turn', () => {
  const read = (role: 'reviewer' | 'advisor' | 'fixer', effort?: 'ultra'): ChatThreadRead => ({
    thread: {
      taskId: task,
      scratchReady: true,
      base: null,
      selection: null,
      permissionPolicy: 'ask',
      sessions: [],
      activeTurnId: null,
      autoHandoff: false,
      handoffMode: 'most-left',
      crew: null,
      flightMode: 'manual',
      crewChain: null,
      queued: [],
    },
    turns: [
      {
        id: turn,
        taskId: task,
        sequence: 0,
        role,
        selection: { family: 'google', model: 'large-2', effort: 'default' },
        userMessageId: id('msg', 10),
        assistantMessageId: id('msg', 11),
        state: 'done',
        startedAt: stamp,
        endedAt: stamp,
        failure: null,
        handoffFrom: null,
        rules: null,
        designSystem: null,
        spend: null,
        stats,
      },
    ],
    messages: [
      {
        id: id('msg', 11),
        taskId: task,
        at: stamp,
        cursor: '11',
        author: {
          kind: 'assistant',
          turnId: turn,
          family: 'google',
          model: 'large-2',
          role,
          ...(effort ? { effort } : {}),
        },
        text: 'Two findings.',
        attachments: [],
        files: [],
      },
    ],
    liveEvents: [],
    cursor: '11',
  });
  const stats = {
    tokensIn: 5800,
    tokensOut: 300,
    tokensPerSecond: 18,
    firstTokenMs: 900,
    turnMs: 21000,
    contextUsed: 6097,
    contextCapacity: 8192,
    summaries: 2,
  };
  for (const [role, effort] of [
    ['reviewer', undefined],
    ['advisor', undefined],
    ['fixer', 'ultra'],
  ] as const) {
    const state = reduceThread(initialThreadState(task), {
      type: 'loaded',
      read: read(role, effort),
    });
    assert.deepEqual(
      turnOf(threadItems(state)).identity,
      { family: 'google', model: 'large-2', effort: effort ?? 'default', role },
      role,
    );
    // The live events are gone after a reload; the turn row still carries the stats line.
    assert.deepEqual(turnOf(threadItems(state)).stats, stats, role);
  }
  // A done turn whose reply lies outside the loaded page of messages draws no empty row.
  const paged = reduceThread(initialThreadState(task), {
    type: 'loaded',
    read: { ...read('reviewer'), messages: [] },
  });
  assert.deepEqual(threadItems(paged), []);
  // A plan slice's turn keeps its slice, so its chip names the slice and its builder role.
  const plain = read('reviewer');
  const sliced: ChatThreadRead = {
    ...plain,
    turns: plain.turns.map((value) => ({ ...value, role: 'ask' as const, slice: 2 })),
  };
  const state = reduceThread(initialThreadState(task), { type: 'loaded', read: sliced });
  assert.equal(turnOf(threadItems(state)).identity?.slice, 2);
  // The brief the slice ran on folds under its chip and leaves no user bubble.
  const brief = 'Slice 2 of 4 in plan p1: Read the totals';
  const briefed: ChatThreadRead = {
    ...sliced,
    messages: [
      {
        id: id('msg', 10),
        taskId: task,
        at: stamp,
        cursor: '10',
        author: { kind: 'user' },
        text: brief,
        attachments: [],
        files: [],
      },
      ...sliced.messages,
    ],
  };
  const folded = threadItems(
    reduceThread(initialThreadState(task), { type: 'loaded', read: briefed }),
  );
  assert.deepEqual(
    folded.map((item) => item.kind),
    ['turn'],
  );
  assert.equal(turnOf(folded).brief, brief);
  assert.equal(briefLabel(turnOf(folded).identity), 'Slice 2 brief');
  // A message that started no slice turn stays a bubble.
  const plainItems = threadItems(
    reduceThread(initialThreadState(task), {
      type: 'loaded',
      read: { ...briefed, turns: plain.turns },
    }),
  );
  assert.deepEqual(
    plainItems.map((item) => item.kind),
    ['user', 'turn'],
  );
});

test('events that a thread read or a stored turn read already covers apply once', () => {
  const thread: ChatThread = {
    taskId: task,
    scratchReady: true,
    base: null,
    selection: null,
    permissionPolicy: 'ask',
    sessions: [],
    activeTurnId: turn,
    autoHandoff: false,
    handoffMode: 'most-left',
    crew: null,
    flightMode: 'manual',
    crewChain: null,
    queued: [],
  };
  const delta = (cursor: number, text: string) =>
    agent(cursor, { type: 'text.delta', itemId: 'a', text });
  const output = (cursor: number, chunk: string) =>
    agent(cursor, { type: 'tool.output', callId: 'c1', chunk });
  const done = (cursor: number) =>
    agent(cursor, { type: 'turn.completed', stopReason: 'done', failure: null });
  const shown = (state: ReturnType<typeof initialThreadState>) => {
    const { blocks } = turnOf(threadItems(state));
    const text = blocks.flatMap((block) => (block.kind === 'text' ? [block.text] : []));
    const tool = blocks.find((block) => block.kind === 'tool');
    return {
      text,
      output: tool?.kind === 'tool' ? tool.output : '',
    };
  };
  // Every case is a view that folded `before`, then reloaded while `after` was still queued.
  const fresh = [started(10), delta(11, 'Hello'), output(12, 'line\n')];
  const cases = [
    {
      name: 'view had folded nothing',
      before: [],
      live: fresh,
      cursor: '12',
      after: [...fresh, delta(13, ' there'), output(14, 'more\n')],
      want: { text: ['Hello', ' there'], output: 'line\nmore\n' },
    },
    {
      name: 'view had folded part of the read',
      before: [started(10), delta(11, 'Hel')],
      live: [started(10), delta(11, 'Hel'), delta(12, 'lo')],
      cursor: '12',
      after: [delta(12, 'lo'), delta(13, '!')],
      want: { text: ['Hello!'], output: '' },
    },
    {
      // The stream got past the read before the read returned. The snapshot must not erase what
      // the stream already delivered, because the stream will not send it again.
      name: 'view had folded an event past the read cursor',
      before: [started(10), delta(11, 'Hel'), delta(12, 'lo'), delta(13, '!')],
      live: [started(10), delta(11, 'Hel'), delta(12, 'lo')],
      cursor: '12',
      after: [delta(14, '?')],
      want: { text: ['Hello!?'], output: '' },
    },
    // A finished turn after a reopen. Its stored events come from ReadChatTurnEvents, which carry
    // no cursor of their own.
    {
      name: 'stored events rebuild a finished turn the view never streamed',
      before: [],
      live: [],
      cursor: '20',
      after: [],
      stored: [[...fresh, done(13)]],
      want: { text: ['Hello'], output: 'line\n' },
    },
    {
      name: 'stored events replace the tail the stream replayed before the read',
      before: [delta(11, 'Hello'), output(12, 'line\n')],
      live: [],
      cursor: '20',
      after: [],
      stored: [[...fresh, done(13)]],
      want: { text: ['Hello'], output: 'line\n' },
    },
    {
      name: 'a stored turn read that lands twice shows its events once',
      before: [],
      live: [],
      cursor: '20',
      after: [],
      stored: [
        [...fresh, done(13)],
        [...fresh, done(13)],
      ],
      want: { text: ['Hello'], output: 'line\n' },
    },
    {
      name: 'a stream event replayed after the stored events adds nothing',
      before: [],
      live: [],
      cursor: '10',
      after: [],
      stored: [[...fresh, done(13)]],
      late: [delta(11, 'Hello'), output(12, 'line\n')],
      want: { text: ['Hello'], output: 'line\n' },
    },
    {
      // A later page failed, or the page cap ended the read. The turn shows what was read.
      name: 'a stored turn read that stopped early shows what it read and says so',
      before: [],
      live: [],
      cursor: '20',
      after: [],
      stored: [[started(10), delta(11, 'Hello')]],
      partial: true,
      want: { text: ['Hello'], output: '' },
      note: "Part of this turn's history could not load.",
    },
  ];
  for (const {
    name,
    before,
    live,
    cursor,
    after,
    stored = [],
    late = [],
    partial = false,
    want,
    note,
  } of cases) {
    let state = reduceThread(initialThreadState(task), { type: 'events', events: before });
    state = reduceThread(state, {
      type: 'loaded',
      read: {
        thread,
        turns: [],
        messages: [],
        liveEvents: live.map((event) => event.payload as AgentEvent),
        cursor,
      },
    });
    state = reduceThread(state, { type: 'events', events: after });
    for (const events of stored)
      state = reduceThread(state, {
        type: 'history',
        turnId: turn,
        events: events.map((event) => event.payload as AgentEvent),
        partial,
      });
    state = reduceThread(state, { type: 'events', events: late });
    assert.deepEqual(shown(state), want, name);
    assert.equal(state.historyNotes[turn], note, `${name} (note)`);
  }
});

// A connected family on one model with one weekly window, or no window when the percent is null.
const connected = (name: ChatFamily, percent: number | null) => ({
  family: name,
  connected: true,
  reason: null,
  models: [{ model: 'm', label: 'M', efforts: [], defaultEffort: 'default' as const }],
  defaultModel: 'm',
  remaining:
    percent === null
      ? []
      : [{ windowId: 'weekly', label: 'Weekly', percent, resetsAt: null, observedAt: null }],
  accepts: null,
});

test('the offer ranks the other connected families by the thread mode and leaves out one at zero', () => {
  const catalog: ChatCatalogRead = {
    families: [
      connected('openai', 5),
      connected('anthropic', 60.9),
      connected('google', 0),
      connected('local', null),
    ],
  };
  // Anthropic leads on allowance, the local family has no figure and ranks last, and Google is
  // out because a turn there would end on the limit it already hit. OpenAI stopped.
  assert.deepEqual(
    offerChoices(catalog, 'openai').map(({ family, percent }) => [family, percent]),
    [
      ['anthropic', 60],
      ['local', null],
    ],
  );
  assert.deepEqual(
    offerChoices(catalog, 'anthropic').map(({ family }) => family),
    ['openai', 'local'],
  );
  // In resets-first mode the allowance that resets soonest goes first, while it lasts.
  const soon = {
    ...connected('google', 20),
    remaining: [
      { windowId: 'weekly', label: 'Weekly', percent: 20, resetsAt: stamp, observedAt: null },
    ],
  };
  const families = [connected('anthropic', 60.9), soon];
  assert.deepEqual(
    offerChoices({ families }, 'openai', 'resets-first').map(({ family }) => family),
    ['google', 'anthropic'],
  );
});

// Claim: the Crew and Thread tabs name the same next provider the controller would pick, so a
// provider at or below the stop the builder runs under is passed over.
test('the next providers follow the handoff order and pass over one at its stop', () => {
  const families = [
    connected('openai', 5),
    connected('anthropic', 60),
    connected('google', 40),
    connected('local', null),
  ];
  const next = (
    usageStops: Parameters<typeof nextProviders>[1]['usageStops'],
    own: Parameters<typeof nextProviders>[1]['usageStops'] = [],
  ) =>
    nextProviders(
      { families },
      {
        selection: { family: 'openai', model: 'm', effort: 'default' },
        handoffMode: 'most-left',
        usageStops,
        crew: {
          name: 'Solo',
          members: [
            {
              role: 'builder',
              selection: { family: 'openai', model: 'm', effort: 'default' },
              usageStops: own,
            },
          ],
        },
      },
    ).map(({ family }) => family);
  assert.deepEqual(next([]), ['anthropic', 'google', 'local']);
  const atSixty = { family: 'anthropic', left: 60, action: 'pause' } as const;
  assert.deepEqual(next([atSixty]), ['google', 'local']);
  assert.deepEqual(next([{ ...atSixty, left: 59 }]), ['anthropic', 'google', 'local']);
  // The builder's own stop replaces the thread's.
  assert.deepEqual(next([atSixty], [{ ...atSixty, left: 10 }]), ['anthropic', 'google', 'local']);
});

test("an empty pool for another model does not hold back the family's default model", () => {
  // Google reports a weekly pool for one model next to the family's own windows. The default
  // model still has 95% of the weekly window.
  const pooled = (percent: number, windowId: string) => ({
    windowId,
    label: windowId,
    percent,
    resetsAt: null,
    observedAt: null,
  });
  const google = {
    ...connected('google', null),
    models: [
      { model: 'acme-quick', label: 'Quick', efforts: [], defaultEffort: 'default' as const },
      { model: 'acme-deep', label: 'Deep', efforts: [], defaultEffort: 'default' as const },
    ],
    defaultModel: 'acme-quick',
    remaining: [pooled(95, 'acme-weekly'), pooled(100, 'acme-5h'), pooled(0, 'acme-deep-weekly')],
  };
  assert.deepEqual(
    offerChoices({ families: [connected('anthropic', 60.9), google] }, 'openai').map(
      ({ family, selection, percent }) => [family, selection.model, percent],
    ),
    [
      ['google', 'acme-quick', 95],
      ['anthropic', 'm', 60],
    ],
  );
});

test('reported file types decide the chip note and lead the Try with order', () => {
  // The chip note shows only on false. Null means the client reported nothing.
  const matches: [readonly string[] | null, string, boolean | null][] = [
    [null, 'image/png', null],
    [['image/*'], 'image/png', true],
    [['image/*'], 'application/pdf', false],
    [['application/pdf'], 'Application/PDF; version=1.7', true],
    [['*/*'], 'application/zip', true],
    [[], 'text/plain', false],
  ];
  for (const [accepts, mimeType, want] of matches)
    assert.equal(acceptsType(accepts, mimeType), want, `${accepts} ${mimeType}`);
  // The state a file gets: listed is native, unlisted is what the catalog says, nothing reported
  // says nothing. Only a file the family cannot receive at all warns on the chip.
  const delivery: [string[] | null, 'path' | 'none' | undefined, string, string | null, boolean][] =
    [
      [['image/*'], 'path', 'image/png', 'Anthropic takes this file as an image.', false],
      [
        ['image/*'],
        'path',
        'application/zip',
        'Sent as a file path. Anthropic can open it with its tools.',
        false,
      ],
      [
        ['image/*'],
        'none',
        'application/zip',
        'Anthropic cannot take this file. The turn will stop and offer another provider.',
        true,
      ],
      [null, 'none', 'application/zip', null, false],
      [['image/*'], undefined, 'application/zip', null, false],
    ];
  for (const [accepts, unlisted, mimeType, title, warn] of delivery) {
    const how = deliveryOf({ accepts, unlisted }, mimeType);
    const note = how && deliveryNote('Anthropic', how, mimeType);
    assert.equal(note?.title ?? null, title, `${accepts} ${unlisted} ${mimeType}`);
    assert.equal(note?.warn ?? false, warn, `${accepts} ${unlisted} ${mimeType}`);
  }
  const family = (name: ChatFamily, percent: number, accepts: string[] | null) => ({
    ...connected(name, percent),
    accepts,
  });
  const catalog: ChatCatalogRead = {
    families: [
      family('openai', 90, ['image/*']),
      family('anthropic', 60, ['image/*', 'application/pdf']),
      family('google', 80, null),
      family('local', 70, ['text/*']),
    ],
  };
  const order = (tried: ChatFamily[], types: string[], mode?: 'most-left' | 'local-first') =>
    tryWithChoices(catalog, tried, types, mode, (entry) => entry.defaultModel, 0).map(
      ({ family }) => family,
    );
  const rows: [string, ChatFamily[], string[], ChatFamily[], ('most-left' | 'local-first')?][] = [
    // Anthropic reports both types, so it leads although it has the least left.
    [
      'a family that takes every file leads',
      ['openai'],
      ['image/png', 'application/pdf'],
      ['anthropic', 'google', 'local'],
    ],
    [
      'the rest keep the allowance order',
      ['anthropic'],
      ['application/zip'],
      ['openai', 'google', 'local'],
    ],
    [
      'two that take the file keep their own order',
      ['google'],
      ['image/png'],
      ['openai', 'anthropic', 'local'],
    ],
    [
      'the handoff mode orders the rest',
      ['openai'],
      ['application/zip'],
      ['local', 'google', 'anthropic'],
      'local-first',
    ],
    [
      'every family tried leaves nothing',
      ['openai', 'anthropic', 'google', 'local'],
      ['image/png'],
      [],
    ],
  ];
  for (const [name, tried, types, want, mode] of rows)
    assert.deepEqual(order(tried, types, mode), want, name);
  // Each choice runs the family's default model.
  assert.deepEqual(
    tryWithChoices(
      catalog,
      ['openai', 'anthropic', 'google'],
      [],
      'most-left',
      (entry) => entry.defaultModel,
      0,
    ),
    [
      {
        family: 'local',
        selection: { family: 'local', model: 'm', effort: 'default' },
        label: 'M',
      },
    ],
  );
});

test('Load earlier pages older messages in by the oldest cursor until a page says there are none', () => {
  const message = (cursor: number): ChatMessage => ({
    id: id('msg', cursor),
    taskId: task,
    at: stamp,
    cursor: String(cursor),
    author: { kind: 'user' },
    text: `m${cursor}`,
    attachments: [],
    files: [],
  });
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => message(from + index));
  const thread: ChatThread = {
    taskId: task,
    scratchReady: true,
    base: null,
    selection: null,
    permissionPolicy: 'ask',
    sessions: [],
    activeTurnId: null,
    autoHandoff: false,
    handoffMode: 'most-left',
    crew: null,
    flightMode: 'manual',
    crewChain: null,
    queued: [],
  };
  const asking = (turnId: string, cursor: number): ChatTurn => ({
    id: turnId,
    taskId: task,
    sequence: 0,
    role: 'assistant',
    selection: { family: 'openai', model: 'large-1', effort: 'default' },
    userMessageId: id('msg', cursor),
    assistantMessageId: null,
    state: 'done',
    startedAt: stamp,
    endedAt: stamp,
    failure: null,
    handoffFrom: null,
    rules: null,
    designSystem: null,
    spend: null,
  });
  const read = (
    messages: ChatMessage[],
    turns: ChatTurn[] = [],
    more?: boolean,
  ): ChatThreadRead => ({
    thread,
    turns,
    messages,
    liveEvents: [],
    cursor: '9000',
    ...(more === undefined ? {} : { more }),
  });
  const cursors = (state: ReturnType<typeof initialThreadState>) =>
    state.messages.map((item) => Number(item.cursor));
  const rows: {
    name: string;
    first: ChatThreadRead;
    pages: ChatMessage[][];
    want: string | null;
    count: number;
    /** The `more` the older pages carry. */
    pageMore?: boolean;
  }[] = [
    {
      name: 'the controller says there is nothing older, so a full page shows no button',
      first: read(page(500, THREAD_PAGE_SIZE), [], false),
      pages: [],
      want: null,
      count: THREAD_PAGE_SIZE,
    },
    {
      name: 'the controller says there is more, so a short page shows the button',
      first: read(page(500, 3), [], true),
      pages: [],
      want: '500',
      count: 3,
    },
    {
      name: 'an older page that says no more ends the paging although it is full',
      first: read(page(500, THREAD_PAGE_SIZE), [], true),
      pages: [page(100, THREAD_PAGE_SIZE)],
      pageMore: false,
      want: null,
      count: 2 * THREAD_PAGE_SIZE,
    },
    {
      name: 'a short thread has nothing older',
      first: read(page(1, 3)),
      pages: [],
      want: null,
      count: 3,
    },
    {
      name: 'a full page may have more behind it',
      first: read(page(500, THREAD_PAGE_SIZE)),
      pages: [],
      want: '500',
      count: THREAD_PAGE_SIZE,
    },
    {
      name: 'a turn whose message is not loaded says there is more',
      first: read(page(500, 3), [asking(turn, 7)]),
      pages: [],
      want: '500',
      count: 3,
    },
    {
      name: 'a short older page ends the paging and merges in order',
      first: read(page(500, THREAD_PAGE_SIZE)),
      pages: [page(400, 5)],
      want: null,
      count: THREAD_PAGE_SIZE + 5,
    },
    {
      name: 'a full older page asks from its own oldest cursor',
      first: read(page(500, THREAD_PAGE_SIZE)),
      pages: [page(100, THREAD_PAGE_SIZE)],
      want: '100',
      count: 2 * THREAD_PAGE_SIZE,
    },
    {
      name: 'an empty older page ends the paging',
      first: read(page(500, 3), [asking(turn, 7)]),
      pages: [[]],
      want: null,
      count: 3,
    },
  ];
  for (const { name, first, pages, want, count, pageMore } of rows) {
    let state = reduceThread(initialThreadState(task), { type: 'loaded', read: first });
    for (const messages of pages)
      state = reduceThread(state, {
        type: 'earlier',
        read: read(messages, first.turns, pageMore),
      });
    assert.equal(earlierCursor(state), want, name);
    assert.equal(state.messages.length, count, name);
    assert.deepEqual(
      cursors(state),
      cursors(state).toSorted((a, b) => a - b),
      name,
    );
    // The reload after a turn ends reads the newest page again and keeps the older pages.
    const reloaded = reduceThread(state, { type: 'loaded', read: first });
    assert.equal(reloaded.messages.length, count, `${name}, after a reload`);
    assert.equal(earlierCursor(reloaded), want, `${name}, after a reload`);
  }
});

test('the first read retries on the backoff and offers Try again only after ten seconds', async () => {
  let now = 0;
  const waits: number[] = [];
  const clock = {
    now: () => now,
    wait: async (ms: number) => {
      waits.push(ms);
      now += ms;
    },
  };
  const options = { delays: FIRST_READ_BACKOFF, giveUpAfter: TRY_AGAIN_AFTER_MS };
  // A controller busy for a second and a half answers on the fourth try, with no failure shown.
  let calls = 0;
  const slow = () => (++calls < 4 ? Promise.reject(new Error('busy')) : Promise.resolve('read'));
  assert.equal(await retryRead(slow, clock, options), 'read');
  assert.deepEqual(waits, [250, 500, 1000]);
  // One that never answers fails once ten seconds have passed, the last delay repeating.
  now = 0;
  waits.length = 0;
  await assert.rejects(
    retryRead(() => Promise.reject(new Error('down')), clock, options),
    /down/,
  );
  assert.deepEqual(waits, [250, 500, 1000, 2000, 2000, 2000, 2000, 2000]);
  assert.ok(now >= TRY_AGAIN_AFTER_MS && now - 2000 < TRY_AGAIN_AFTER_MS);
});

test('an output limit and a model change reach the view with the numbers and the line the controller stored', () => {
  const limit = { reasoningTokens: 3900, replyTokens: 700, allowedTokens: 4600 };
  assert.equal(
    outputLimitLine(limit),
    'Reply stopped at the output limit: 3,900 reasoning and 700 reply of 4,600 allowed.',
  );
  assert.equal(outputSplit(limit), 'reasoning 3,900 · reply 700');
  // Every Local turn shows its split from the stats. The limit stands in for a turn without one.
  const stats: ChatTurnStats = {
    tokensIn: 5000,
    tokensOut: 1950,
    tokensPerSecond: null,
    firstTokenMs: null,
    turnMs: 1000,
    contextUsed: 6950,
    contextCapacity: 8192,
    summaries: 0,
  };
  const splits: [ChatTurnStats, typeof limit | null, string | null][] = [
    [{ ...stats, reasoningTokens: 1310, replyTokens: 640 }, null, 'reasoning 1,310 · reply 640'],
    [{ ...stats, reasoningTokens: 0, replyTokens: 1950 }, limit, 'reasoning 0 · reply 1,950'],
    [stats, limit, 'reasoning 3,900 · reply 700'],
    [stats, null, null],
  ];
  for (const [given, stopped, want] of splits) assert.equal(statsSplit(given, stopped), want);
  const meta = (
    n: number,
    model: string,
    startedAt: string,
    outputLimit?: typeof limit,
  ): ChatTurn => ({
    id: id('trn', n),
    taskId: task,
    sequence: n - 1,
    role: 'assistant',
    selection: { family: 'openai', model, effort: 'default' },
    userMessageId: id('msg', 10),
    assistantMessageId: null,
    state: 'done',
    startedAt,
    endedAt: startedAt,
    failure: null,
    handoffFrom: null,
    rules: null,
    designSystem: null,
    spend: null,
    ...(outputLimit ? { outputLimit } : {}),
  });
  const note: ChatMessage = {
    id: id('msg', 20),
    taskId: task,
    at: '2026-10-23T10:05:00.000Z',
    cursor: '20',
    author: { kind: 'system', turnId: null },
    text: 'Continued on OpenAI (large-2) from OpenAI (large-1). Reason: model changed in the composer.',
    attachments: [],
    files: [],
  };
  const state = reduceThread(initialThreadState(task), {
    type: 'loaded',
    read: {
      thread: {
        taskId: task,
        scratchReady: true,
        base: null,
        selection: null,
        permissionPolicy: 'ask',
        sessions: [],
        activeTurnId: null,
        autoHandoff: false,
        handoffMode: 'most-left',
        crew: null,
        flightMode: 'manual',
        crewChain: null,
        queued: [],
      },
      turns: [
        meta(1, 'large-1', '2026-10-23T10:00:00.000Z', limit),
        meta(2, 'large-2', '2026-10-23T10:06:00.000Z'),
      ],
      messages: [
        user(10, 'Go').payload as ChatMessage,
        {
          ...note,
          id: id('msg', 11),
          cursor: '11',
          at: '2026-10-23T10:01:00.000Z',
          author: {
            kind: 'assistant',
            turnId: id('trn', 1),
            family: 'openai',
            model: 'large-1',
            role: 'assistant',
          },
          text: 'Partial reply',
        },
        note,
      ],
      liveEvents: [],
      cursor: '20',
    } as ChatThreadRead,
  });
  const items = threadItems(state);
  const first = items.find((row) => row.kind === 'turn' && row.turn.id === id('trn', 1));
  assert.deepEqual(first?.kind === 'turn' && first.turn.outputLimit, limit);
  // The view shows the line the controller stored, which already names both models.
  const line = items.find((row) => row.kind === 'system');
  assert.equal(line?.kind === 'system' && line.text, note.text);
});

test('each shortcut asks for its action only where it applies, and Send needs text or a file', () => {
  const key = (
    name: string,
    held: Partial<Record<'meta' | 'ctrl' | 'alt' | 'shift', true>> = {},
  ) => ({
    key: name,
    metaKey: !!held.meta,
    ctrlKey: !!held.ctrl,
    altKey: !!held.alt,
    shiftKey: !!held.shift,
  });
  const typing = {
    mac: true,
    composerFocused: true,
    composerEmpty: false,
    running: true,
    selecting: false,
    dialogOpen: false,
  };
  const rows: [string, ReturnType<typeof key>, Partial<typeof typing>, string | null][] = [
    ['Escape stops a running turn from the composer', key('Escape'), {}, 'stop-turn'],
    ['Escape does nothing when no turn runs', key('Escape'), { running: false }, null],
    [
      'Escape keeps a selection from being lost to a stop',
      key('Escape'),
      { selecting: true },
      null,
    ],
    ['Escape outside the composer does nothing', key('Escape'), { composerFocused: false }, null],
    [
      'Command N starts a thread',
      key('n', { meta: true }),
      { composerFocused: false },
      'new-thread',
    ],
    ['Command comma opens Settings', key(',', { meta: true }), {}, 'open-settings'],
    [
      'Up in an empty composer loads the last message',
      key('ArrowUp'),
      { composerEmpty: true },
      'edit-last',
    ],
    ['Up in a composer with text moves the caret', key('ArrowUp'), {}, null],
    [
      'Command Option Up goes to the thread above',
      key('ArrowUp', { meta: true, alt: true }),
      {},
      'previous-thread',
    ],
    [
      'Command Option Down goes to the thread below',
      key('ArrowDown', { meta: true, alt: true }),
      {},
      'next-thread',
    ],
    ['Control N is the caret on a Mac', key('n', { ctrl: true }), {}, null],
    ['Control N starts a thread elsewhere', key('n', { ctrl: true }), { mac: false }, 'new-thread'],
    ['a dialog holds the window shortcuts', key('n', { meta: true }), { dialogOpen: true }, null],
    ['Command Shift N is not ours', key('n', { meta: true, shift: true }), {}, null],
  ];
  for (const [claim, event, change, want] of rows)
    assert.equal(shortcutFor(event, { ...typing, ...change }), want, claim);
  assert.equal(shortcutFor({ ...key('Escape'), isComposing: true }, typing), null);

  const order = ['a', 'b', 'c'];
  assert.deepEqual(
    [adjacentThread(order, 'b', -1), adjacentThread(order, 'b', 1), adjacentThread(order, 'a', -1)],
    ['a', 'c', 'a'],
  );
  assert.deepEqual(
    [adjacentThread(order, 'c', 1), adjacentThread(order, null, 1), adjacentThread([], 'a', 1)],
    ['c', 'a', null],
  );

  const send = { text: '', files: 0, blocked: null, adding: false };
  assert.deepEqual(
    [
      canSend(send),
      canSend({ ...send, text: '  ' }),
      canSend({ ...send, files: 1 }),
      canSend({ ...send, text: 'Go' }),
      canSend({ ...send, files: 1, adding: true }),
      canSend({ ...send, files: 1, blocked: 'Reconnect to the controller to send.' }),
    ],
    [false, false, true, true, false, false],
  );
});

test('a message that was not sent comes back ahead of what the person typed since', () => {
  assert.equal(unsentText('Fix the total', ''), 'Fix the total');
  assert.equal(unsentText('Fix the total', 'And add a test'), 'Fix the total\n\nAnd add a test');
  // A message of files alone has no text to bring back.
  assert.equal(unsentText('', 'And add a test'), 'And add a test');
});

test('the plan card offers what the flight mode allows and sends only the picks that differ', () => {
  const where = (family: 'anthropic' | 'local' | 'google', reason: string) => ({
    family,
    model: `${family}-model`,
    reason,
  });
  const slice = (
    id: number,
    status: ChatPlanSliceStatus,
    depends: number[] = [],
  ): ChatPlanState['slices'][number] => ({
    id,
    title: `Slice ${id}`,
    difficulty: 'easy',
    depends,
    readOnly: false,
    status,
    assignment: where('local', 'Local first.'),
    candidates: [where('local', 'Local first.'), where('google', 'Next ranked.')],
    turnId: null,
  });
  const plan = (phase: ChatPlanState['phase'], slices: ChatPlanState['slices']): ChatPlanState => ({
    planId: 'p1',
    orchestratorTurnId: 't1',
    goal: 'Split the work',
    phase,
    slices,
  });
  const queued = [slice(1, 'queued'), slice(2, 'queued', [1])];
  const shape = (card: ReturnType<typeof planCard>) => ({
    runPlan: card.runPlan,
    cancel: card.cancel,
    stop: card.stop,
    run: card.rows.map((row) => row.canRun),
    picker: card.rows.map((row) => row.picker !== null),
  });
  const rows: [string, ChatPlanState, ChatFlightMode, ReturnType<typeof shape>][] = [
    [
      'Manual runs a slice whose dependencies are done and offers Run plan',
      plan('proposed', [slice(1, 'done'), slice(2, 'queued', [1]), slice(3, 'queued', [2])]),
      'manual',
      {
        runPlan: true,
        cancel: false,
        stop: false,
        run: [false, true, false],
        picker: [false, false, false],
      },
    ],
    [
      'Balanced shows a picker per waiting slice, Run plan and Cancel, and no per-slice Run',
      plan('proposed', queued),
      'balanced',
      { runPlan: true, cancel: true, stop: false, run: [false, false], picker: [true, true] },
    ],
    [
      'Glide shows status and Stop only',
      plan('proposed', queued),
      'glide',
      { runPlan: false, cancel: false, stop: true, run: [false, false], picker: [false, false] },
    ],
    [
      'a running plan offers Stop and no Run',
      plan('running', [slice(1, 'running'), slice(2, 'queued', [1])]),
      'manual',
      { runPlan: false, cancel: false, stop: true, run: [false, false], picker: [false, false] },
    ],
    [
      'a stopped plan lets a failed slice run again in any mode',
      plan('stopped', [slice(1, 'failed'), slice(2, 'not-run', [1])]),
      'glide',
      { runPlan: true, cancel: false, stop: false, run: [true, false], picker: [false, false] },
    ],
    [
      'a blocked slice of a stopped plan can run again from a fresh copy',
      plan('stopped', [slice(1, 'done'), slice(2, 'blocked', [1])]),
      'glide',
      { runPlan: true, cancel: false, stop: false, run: [false, true], picker: [false, false] },
    ],
    [
      'a finished plan offers nothing',
      plan('finished', [slice(1, 'done'), slice(2, 'done', [1])]),
      'manual',
      { runPlan: false, cancel: false, stop: false, run: [false, false], picker: [false, false] },
    ],
  ];
  for (const [claim, state, flight, want] of rows)
    assert.deepEqual(shape(planCard(state, flight)), want, claim);

  const waits = planCard(plan('proposed', queued), 'manual').rows[1];
  assert.equal(waits?.waitsOn, 'Runs after slice 1');
  // Each row names what it waits on, met or not, and a blocked row names its conflicts.
  const merged = planCard(
    plan('running', [
      slice(1, 'done'),
      { ...slice(2, 'blocked', [1]), conflicts: ['src/net.mjs', 'README.md'] },
    ]),
    'glide',
  ).rows[1];
  assert.equal(merged?.waitsOn, 'Runs after slice 1, done');
  assert.equal(merged?.statusLabel, 'Blocked');
  assert.equal(merged?.conflicts, 'Conflicts in the thread copy: src/net.mjs, README.md');
  assert.equal(
    planCard(plan('running', [slice(1, 'running')]), 'glide').summary,
    'Running: 0 of 1 slices done.',
  );

  // Older feature plans can finish with a pending check still on the card.
  for (const [status, phase, outcome, label] of [
    ['pending', 'finished', 'done', 'no result recorded'],
    ['pending', 'stopped', 'failed', 'no result recorded'],
    ['not-run', 'stopped', 'failed', 'unverified'],
  ] as const) {
    const doneWhen = [{ checkId: 'check', label: 'Build', status }];
    const saved = plan(phase, [{ ...slice(1, outcome), doneWhen }]);
    saved.graph = { graphId: 'long-run', rule: 'feature-loop', reason: 'Verify the feature.' };
    assert.equal(planCard(saved, 'glide').rows[0]?.doneWhen, `Done when: Build ${label}`);
  }

  const balanced = plan('proposed', queued);
  assert.deepEqual(planOverrides(balanced, {}), [], 'no pick sends no override');
  assert.deepEqual(planOverrides(balanced, { 1: 0 }), [], 'the assigned pick is not an override');
  assert.deepEqual(planOverrides(balanced, { 2: 1 }), [
    { sliceId: 2, family: 'google', model: 'google-model' },
  ]);
});

test('an orchestrator reply shows its summary without the plan block, also while it streams', () => {
  const summary = 'Two slices run side by side.';
  const block = '```json plan\n{"planId": "p1"}\n```';
  assert.equal(planlessText(`${summary}\n\n${block}\n`), summary);
  assert.equal(planlessText(`${summary}\n\n\`\`\`json plan\n{"planId": `), summary);
  assert.equal(
    planlessText(`${summary}\n\n${block}\n\nAfter the plan.`),
    `${summary}\n\nAfter the plan.`,
  );
  const other = '```json\n{"a": 1}\n```';
  assert.equal(planlessText(`${summary}\n\n${other}`), `${summary}\n\n${other}`);
  assert.equal(planlessText(block), '');
});

test('the plan card follows the orchestrator turn while that turn is loaded, and waits at the end otherwise', () => {
  const orchestrator = id('trn', 7);
  const row = (turnId: string): ThreadItem => ({
    kind: 'turn',
    key: `turn:${turnId}`,
    turn: blankTurn(turnId),
  });
  const items = [row(id('trn', 6)), row(orchestrator), row(id('trn', 8))];
  assert.equal(planRow(items, { orchestratorTurnId: orchestrator }), orchestrator);
  assert.equal(planRow(items.slice(2), { orchestratorTurnId: orchestrator }), null);
  assert.equal(planRow(items, null), null);
});

test('a quick flight change and send wait for the crew save and stop on a refusal', async () => {
  for (const refused of [false, true]) {
    const first = Promise.withResolvers<void>();
    const calls: string[] = [];
    const source: ThreadSource = {
      command: async ({ command }) => {
        calls.push(command);
        if (calls.length === 1) {
          await first.promise;
          if (refused) return { outcome: 'blocked', next: 'Crew unavailable.' };
        }
        return { outcome: 'applied' };
      },
      subscribe: () => () => {},
    };
    const edits = [
      configureThread(source, {
        taskId: task,
        crew: {
          name: 'Solo',
          members: [
            {
              role: 'builder',
              selection: { family: 'anthropic', model: 'fixture', effort: 'low' },
            },
          ],
        },
      }),
      configureThread(source, { taskId: task, flightMode: 'glide' }),
      sendMessage(source, { taskId: task, text: 'Read the cart.', files: [] }),
    ];
    assert.deepEqual(calls, ['ConfigureChatThread']);
    first.resolve();
    const results = await Promise.allSettled(edits);
    assert(results.every((result) => result.status === (refused ? 'rejected' : 'fulfilled')));
    assert.deepEqual(
      calls,
      refused
        ? ['ConfigureChatThread']
        : ['ConfigureChatThread', 'ConfigureChatThread', 'SendChatMessage'],
    );
    await configureThread(source, { taskId: task, flightMode: 'manual' });
    assert.equal(calls.length, refused ? 2 : 4);
  }
});

test('a refused crew edit leaves permission changes and other threads independent', async () => {
  const calls: string[] = [];
  const source: ThreadSource = {
    command: async ({ command }) => {
      calls.push(command);
      return calls.length === 1
        ? { outcome: 'blocked', next: 'Crew unavailable.' }
        : { outcome: 'applied' };
    },
    subscribe: () => () => {},
  };
  const results = await Promise.allSettled([
    configureThread(source, { taskId: task, flightMode: 'glide' }),
    configureThread(source, { taskId: task, permissionPolicy: 'ask' }),
    sendMessage(source, { taskId: id('tsk', 2), text: 'Other thread.' }),
    sendMessage(source, { taskId: task, text: 'Depends on Glide.' }),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['rejected', 'fulfilled', 'fulfilled', 'rejected'],
  );
  assert.deepEqual(calls, ['ConfigureChatThread', 'ConfigureChatThread', 'SendChatMessage']);
});

test('a send behind a model change keeps an explicit pick and leaves role picks alone', async () => {
  const selections: unknown[] = [];
  const source: ThreadSource = {
    command: async ({ command, payload }) => {
      if (command === 'SendChatMessage') selections.push(payload.selection);
      return { outcome: 'applied' };
    },
    subscribe: () => () => {},
  };
  const prior = { family: 'anthropic' as const, model: 'prior', effort: 'low' as const };
  const local = { family: 'local' as const, model: 'selected', effort: 'default' as const };
  const msg = { taskId: task, text: 'Read the cart.', selection: prior };
  await Promise.all([
    configureThread(source, { taskId: task, selection: local }),
    sendMessage(source, msg),
    sendMessage(source, { ...msg, role: 'reviewer' }),
    sendMessage(source, { ...msg, taskId: id('tsk', 2) }),
  ]);
  await sendMessage(source, { ...msg, selection: local });
  assert.deepEqual(selections, [local, prior, prior, local]);
});
