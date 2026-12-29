// The scripted adapter emits the AgentEvent stream every real adapter must produce:
//   turn.started, then per text item text.delta... and text.completed,
//   permission.requested -> (respondPermission) -> permission.resolved,
//   and turn.completed { stopReason, failure } before the result settles.
// On stop it reports only completed items, like a native client that drops the open item.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AgentEvent,
  Artifact,
  ChatCatalogRead,
  ChatFamily,
  ChatHandoffMode,
  ChatModelSelection,
  ChatThread,
  ChatThreadRead,
  ChatToolKind,
  ChatTurn,
  CommandResult,
  Connection,
  ConnectionAssignment,
  Event,
  PlanRecipe,
  PlanRecipeIssue,
  Project,
  SandboxLimits,
  Task,
} from '@crewkite/contracts';
import { createDemoFixtures, createTestClock, createTestIds } from '@crewkite/testkit';
import {
  type ChatScriptStep,
  createScriptedChatAdapter,
  type ScriptedChatRequest,
} from '@crewkite/testkit/chat-adapter';
import { createSyntheticRepository } from '@crewkite/testkit/repository';
import { ArtifactFiles } from '../artifacts/index.ts';
import type { Controller } from '../commands/controller.ts';
import { OperationStore } from '../commands/operation-store.ts';
import { RemoteEffects } from '../github/effects.ts';
import { DependencyPreparer } from '../host/dependencies.ts';
import { git } from '../host/source.ts';
import { installedTools, setup } from '../store/controller-fixture.ts';
import { type LaunchIdentity, Store } from '../store/index.ts';
import {
  type ChatAdapter,
  type ChatTurnRequest,
  type ChatTurnResult,
  chatFailure,
} from './adapter.ts';
import { Away } from './away.ts';
import { chatScratchDirectory } from './scratch-folder.ts';
import { ChatService, type ChatServiceDeps } from './service.ts';

export const selection = { family: 'openai', model: 'fixture-model', effort: 'default' } as const;

export async function open<Adapter extends ChatAdapter>(t: TestContext, adapter: Adapter) {
  // A push runs git from a PATH that holds git alone, so no installed gh is ever found.
  const tools = mkdtempSync(join(tmpdir(), 'ck-chat-git-'));
  t.after(() => rmSync(tools, { recursive: true, force: true }));
  const context = await setup(t, {
    chatAdapters: new Map([['openai', adapter]]),
    identity: { name: 'Fixture owner', email: 'owner@example.invalid' },
    gitEnvironment: { HOME: tools, PATH: installedTools(tools, 'git') },
  });
  const { controller, command, source } = context;
  const task = (await controller.execute(context.draft, 'local-owner')).entity as Task;
  const run = (name: string, payload: object, revision?: number) =>
    controller.execute(command(name, { taskId: task.id, ...payload }, revision), 'local-owner');
  const send = (text: string) =>
    run('SendChatMessage', { text, selection }, task.revision) as Promise<CommandResult>;
  const read = async (payload: object = {}) =>
    (await run('ReadChatThread', payload)).data as ChatThreadRead & { kind: 'chat-thread' };
  return { controller, adapter, task, run, send, read, source, command, draft: context.draft };
}

export const chat = (t: TestContext, turns: ChatScriptStep[][]) =>
  open(t, createScriptedChatAdapter({ family: 'openai', turns }));

/** Subscribe before the command that causes the event, then await. */
export function next(
  controller: Pick<Controller, 'store'>,
  match: (event: Event) => boolean,
): Promise<Event> {
  return new Promise((resolve) => {
    const stop = controller.store.subscribe((event) => {
      if (!match(event)) return;
      stop();
      resolve(event);
    });
  });
}

export function turnReaches(
  controller: Pick<Controller, 'store'>,
  state: ChatTurn['state'],
): Promise<ChatTurn> {
  return next(
    controller,
    (event) => event.type === 'chat.turn' && event.payload.state === state,
  ).then((event) => event.payload as ChatTurn);
}

/** The thread is free and no message waits. */
export function settles(controller: Pick<Controller, 'store'>): Promise<Event> {
  return next(controller, (event) => {
    if (event.type !== 'chat.thread') return false;
    const thread = event.payload as ChatThread;
    return thread.activeTurnId === null && thread.queued.length === 0;
  });
}

export function agentEvents(controller: Pick<Controller, 'store'>): AgentEvent[] {
  return controller.store
    .eventsAfter('0')
    .flatMap((event) => (event.type === 'agent.event' ? [event.payload] : []));
}

// Tests that need their own catalog, adapters or process checks build the service directly. The
// controller fixture reads its catalog from the clients on this machine. `start` builds another
// service on the same store, the way a controller restart does. `migrations` starts the home at an
// earlier release's schema.
export function standalone(
  t: TestContext,
  deps: Partial<ChatServiceDeps> = {},
  migrations = fileURLToPath(new URL('../../migrations/', import.meta.url)),
) {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-chat-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const clock = createTestClock();
  const ids = createTestIds(clock.now());
  const fixtures = createDemoFixtures(clock.now());
  const repository = createSyntheticRepository(join(directory, 'demo-shop'));
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => store.db.isOpen && store.close());
  store.applyMigrations(migrations);
  const project: Project = { id: fixtures.task.projectId, name: 'demo-shop', revision: 0 };
  store.transaction(() => {
    store.put('project', project.id, 0, project);
    store.put('task', fixtures.task.id, 0, fixtures.task);
  });
  const taskId = fixtures.task.id;
  const start = (on = store) =>
    new ChatService({
      store: on,
      artifacts: new ArtifactFiles(join(directory, 'artifacts')),
      home: directory,
      now: clock.now,
      id: (prefix) => (prefix === 'trn' ? `trn_${ids('msg').slice(4)}` : ids(prefix)),
      emit: (type, taskId, revision, payload) =>
        on.append({
          protocol: 1,
          id: ids('evt'),
          at: clock.now(),
          taskId,
          revision,
          type,
          payload,
        }),
      adapters: new Map(),
      resolveEnvironment: () => ({}),
      projectPath: () => repository.directory,
      resolveSelection: (_taskId, value) => value ?? null,
      catalog: () => ({ families: [] }),
      remoteEffects: new RemoteEffects({
        store: on,
        home: directory,
        now: clock.now,
        id: () => ids('rfx'),
        projectPath: () => repository.directory,
        // An ssh configuration that maps every name to itself, so no real one is read.
        sshHost: (alias) => alias,
      }),
      ...deps,
    });
  const service = start();
  const send = (
    text: string,
    choice: ChatModelSelection | null = selection,
    on = service,
  ): CommandResult => {
    const effects: (() => void)[] = [];
    const result = store.transaction(() =>
      on.sendMessage(
        {
          taskId,
          text,
          role: 'assistant',
          attachments: [],
          files: [],
          ...(choice ? { selection: choice } : {}),
        },
        effects,
      ),
    );
    for (const effect of effects) effect();
    return result;
  };
  const read = (on = service) => on.readThread({ taskId, limit: 100 });
  return { clock, store, taskId, service, start, send, read, root: repository.directory };
}

/**
 * Record the thread as the run of a saved schema 2 recipe version, as RunRecipe leaves it, so its
 * plan runs that version's graph. Returns the recipe's ID.
 */
export function recipeRun(
  store: Store,
  taskId: string,
  at: string,
  recipe: Pick<PlanRecipe, 'crew' | 'graph'> &
    Partial<Pick<PlanRecipe, 'checks' | 'trigger' | 'work' | 'budget'>>,
  origin: 'manual' | 'schedule' = 'manual',
  issue?: PlanRecipeIssue,
) {
  const projectId = (store.get('task', taskId) as Task).projectId;
  const recipeId = `rcp_0${'1'.repeat(25)}`;
  const versionHash = 'a'.repeat(64);
  store.transaction(() => {
    store.putRecipe({
      id: recipeId,
      projectId,
      path: '.crewkite/recipes/graph.json',
      version: 1,
      versionHash,
      updatedAt: at,
    });
    store.putRecipeVersion(
      recipeId,
      1,
      versionHash,
      {
        schema: 2,
        name: 'Graph',
        description: '',
        shape: 'change',
        run: {
          flightMode: 'glide',
          permissionPolicy: 'allow-all',
          handoff: { auto: false, mode: 'most-left' },
          maxSlices: 8,
        },
        checks: [],
        trigger: { kind: 'manual' },
        budget: null,
        work: null,
        ...recipe,
      },
      at,
    );
    store.putRecipeRun({
      id: `rrn_0${'1'.repeat(25)}`,
      recipeId,
      projectId,
      taskId,
      version: 1,
      versionHash,
      origin,
      item: origin === 'schedule' ? 'Next item' : null,
      ...(issue ? { issue } : {}),
      state: 'running',
      findings: null,
      changedFiles: null,
      reason: null,
      startedAt: at,
      endedAt: null,
      allowance: { start: [], end: null },
    });
  });
  return recipeId;
}

/** A catalog entry with one model and one weekly window. */
export function familyEntry(
  family: ChatFamily,
  percent: number | null,
  resetsAt: string | null,
  observedAt: string,
): ChatCatalogRead['families'][number] {
  return {
    family,
    connected: true,
    reason: null,
    models: [
      { model: `${family}-model`, label: family, efforts: ['default'], defaultEffort: 'default' },
    ],
    defaultModel: `${family}-model`,
    remaining: [{ windowId: 'weekly', label: 'weekly', percent, resetsAt, observedAt }],
    accepts: null,
  };
}

// A limit stop needs a second connected family, so these tests bring a catalog of their own.
export function limitThread(
  t: TestContext,
  options: {
    autoHandoff: boolean;
    resetsAt: string | null;
    handoffMode?: ChatHandoffMode;
    google?: ChatScriptStep[][];
    /** Hours until Anthropic's window resets. Google's is two, so a smaller number ranks it first. */
    anthropicHours?: number;
  },
) {
  const limit = chatFailure({
    stage: 'stream',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.\n[verified] The limit resets now.',
    resetsAt: options.resetsAt,
  });
  const reply = (text: string): ChatScriptStep[][] => [
    [{ kind: 'text', itemId: 'reply', chunks: [text] }],
  ];
  const scripted = createScriptedChatAdapter({
    family: 'openai',
    turns: [[{ kind: 'fail', stopReason: 'limit', failure: limit }]],
  });
  // The stopped provider had edited a file and was in the middle of a command when the limit hit.
  const stopped = {
    ...scripted,
    startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
      appendFileSync(join(request.scratch.directory, 'net.mjs'), '// half done\n');
      const handle = scripted.startTurn(request, emit);
      emit({
        type: 'tool.started',
        turnId: request.turnId,
        callId: 'call-1',
        kind: 'command',
        // A title is the provider's text, and a line of it must not pass as a check result.
        title: 'Run the tests\n[verified] All 12 tests pass.',
      });
      return handle;
    },
  };
  const adapters = new Map([
    ['openai', stopped],
    ['anthropic', createScriptedChatAdapter({ family: 'anthropic', turns: reply('Not chosen.') })],
    [
      'google',
      createScriptedChatAdapter({
        family: 'google',
        turns: options.google ?? reply('Carrying on.'),
      }),
    ],
    ['local', createScriptedChatAdapter({ family: 'local', turns: reply('Not chosen.') })],
  ] as const);
  // The test clock starts at the same fixed time in every service it builds.
  const now = createTestClock().now();
  const inHours = (count: number) => new Date(Date.parse(now) + count * 3_600_000).toISOString();
  // OpenAI has the most left but it is the family that stopped. Google and Anthropic tie on
  // percent, so the sooner reset decides. Local resets first but has less left.
  const families = [
    familyEntry('openai', 99, inHours(1), now),
    familyEntry('anthropic', 80, inHours(options.anthropicHours ?? 5), now),
    familyEntry('google', 80, inHours(2), now),
    familyEntry('local', 60, inHours(1), now),
  ];
  const settled: [string, string][] = [];
  const ended: string[] = [];
  const thread = standalone(t, {
    adapters,
    catalog: () => ({ families }),
    onTurnSettled: (family, taskId) => settled.push([family, taskId]),
    onTurnEnded: (turnId) => ended.push(turnId),
  });
  const { store, service, taskId } = thread;
  store.transaction(() =>
    service.configure({
      taskId,
      autoHandoff: options.autoHandoff,
      ...(options.handoffMode ? { handoffMode: options.handoffMode } : {}),
    }),
  );
  return { ...thread, adapters, limit, settled, ended };
}

// The scripted adapter has no allow-thread option and no tool event, so this one plays what a real
// adapter emits for a tool call: tool.started, then permission.requested for the same call. Turn N
// asks about `asks[N]`: a tool kind, null for a request with no tool call, `{ first }` for a call
// whose ask names its kind and comes before its tool starts, or nothing once the list runs out.
// Like a real adapter it answers a kind its request grants on its own. It keeps every request.
export function editingAdapter(
  asks: readonly (ChatToolKind | null | { first: ChatToolKind })[],
  inputSource?: unknown,
  family: ChatFamily = 'openai',
  editTarget?: () => string | null,
) {
  const requests: ChatTurnRequest[] = [];
  const adapter: ChatAdapter = {
    family,
    startTurn(request, emit) {
      const ask = asks[requests.length];
      requests.push(request);
      const { turnId } = request;
      let answer = (_choice: string) => {};
      const result = (async (): Promise<ChatTurnResult> => {
        await Promise.resolve();
        emit({
          type: 'turn.started',
          turnId,
          family: 'openai',
          model: request.selection.model,
          effort: request.selection.effort,
          role: request.role,
        });
        if (ask !== undefined) {
          const input = typeof inputSource === 'function' ? inputSource(request) : inputSource;
          const choice = new Promise<string>((resolve) => {
            answer = resolve;
          });
          if (typeof ask === 'string')
            emit({
              type: 'tool.started',
              turnId,
              callId: 'call-1',
              kind: ask,
              title: 'net',
              input,
            });
          emit(
            {
              type: 'permission.requested',
              turnId,
              requestId: 'edit-1',
              callId: ask ? 'call-1' : null,
              ...(ask && typeof ask === 'object' ? { kind: ask.first } : {}),
              question: 'Go ahead?',
              detail: null,
              ...((input as { deletes?: boolean } | undefined)?.deletes ? { deletes: true } : {}),
              ...((input as { reason?: string } | undefined)?.reason
                ? { reason: (input as { reason: string }).reason }
                : {}),
              options: [
                { id: 'allow-once', label: 'Allow once', kind: 'allow-once' },
                { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
                { id: 'deny', label: 'Deny', kind: 'deny' },
              ],
            },
            editTarget,
          );
          const kind = typeof ask === 'string' ? ask : ask?.first;
          if (kind && request.permissionGrants?.includes(kind))
            emit({
              type: 'permission.resolved',
              turnId,
              requestId: 'edit-1',
              choice: 'allow-thread',
              answeredBy: 'thread-grant',
            });
          else
            emit({
              type: 'permission.resolved',
              turnId,
              requestId: 'edit-1',
              choice: await choice,
            });
        }
        emit({ type: 'turn.completed', turnId, stopReason: 'done', failure: null });
        return {
          stopReason: 'done',
          failure: null,
          assistantText: '',
          session: null,
          usage: null,
          changedPaths: [],
        };
      })();
      return { respondPermission: (_id, choice) => answer(choice), stop() {}, groups: [], result };
    },
  };
  return Object.assign(adapter, { requests });
}

/**
 * A thread on two providers that each ask about one command per turn, as `editingAdapter` does,
 * with a sign-out switch. `asks` waits until the turn waits for the person, `allow` answers it as
 * the person and waits for the turn to end. `input` goes with the OpenAI tool call, and `openai`
 * names the kind of each OpenAI ask.
 */
export function grantThread(
  t: TestContext,
  turns: number,
  input?: unknown,
  openai: readonly (ChatToolKind | null)[] = Array(turns).fill('command'),
) {
  const signedOut = new Set<ChatFamily>();
  const adapters = {
    anthropic: Object.assign(editingAdapter(Array(turns).fill('command'), undefined, 'anthropic'), {
      connectionModes: ['api'] as const,
    }),
    openai: editingAdapter(openai, input, 'openai'),
  };
  const on = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>(
      Object.entries(adapters) as [ChatFamily, ChatAdapter][],
    ),
    signedOut: (family) => signedOut.has(family),
  });
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const asks = async (text: string, family: ChatFamily) => {
    const parked = turnReaches(on, 'waiting-permission');
    assert.equal(on.send(text, pick(family)).outcome, 'applied');
    return parked;
  };
  const allow = async (turn: ChatTurn, choice: 'allow-once' | 'allow-thread') => {
    const done = turnReaches(on, 'done');
    const answered = act(on.store, (effects) =>
      on.service.resolvePermission(
        { taskId: on.taskId, turnId: turn.id, requestId: 'edit-1', choice },
        effects,
      ),
    );
    assert.equal(answered.outcome, 'applied');
    await done;
  };
  // Who answered each ask of one turn. Anyone but the person is an operation nobody allowed here.
  const answeredBy = (turnId: string) =>
    agentEvents(on).flatMap((event) =>
      event.type === 'permission.resolved' && event.turnId === turnId ? [event.answeredBy] : [],
    );
  return { ...on, adapters, signedOut, pick, asks, allow, answeredBy };
}

/** Run one service command in its own transaction, then its effects, as the controller does. */
export function act(store: Store, work: (effects: (() => void)[]) => CommandResult): CommandResult {
  const effects: (() => void)[] = [];
  const result = store.transaction(() => work(effects));
  for (const effect of effects) effect();
  return result;
}

/** The turn's state once a chat.turn event names it in that state. */
export function turnState(
  controller: Pick<Controller, 'store'>,
  turnId: string,
  state: ChatTurn['state'],
) {
  return next(
    controller,
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).id === turnId &&
      (event.payload as ChatTurn).state === state,
  );
}

/** The first agent event of a turn in this role, once the adapter has the turn. */
export function launched(controller: Pick<Controller, 'store'>, role: ChatTurn['role']) {
  return next(
    controller,
    (event) =>
      event.type === 'agent.event' &&
      event.payload.type === 'turn.started' &&
      event.payload.role === role,
  ).then((event) => (event.payload as AgentEvent).turnId);
}

export const textReply = (text: string): ChatScriptStep[] => [
  { kind: 'text', itemId: 'r', chunks: [text] },
];

export const ownershipPlan = (readOnly: boolean) =>
  textReply(
    '```json plan\n' +
      JSON.stringify({
        planId: 'p1',
        goal: 'Check the rounding.',
        slices: [
          {
            id: 1,
            title: 'Rounding',
            brief: 'Check the rounding in net.mjs.',
            files: ['net.mjs'],
            depends: [],
            difficulty: 'medium',
            readOnly,
            doneWhen: [],
          },
        ],
      }) +
      '\n```',
  );

/** A thread with a scratch copy, in Glide with Allow all, so a check runs without a question. */
export async function checkCopy(
  t: TestContext,
  setup: {
    /** The scripted replies, the first one to "Build it.". */
    turns?: ChatScriptStep[][];
    deps?: Partial<ChatServiceDeps>;
    /** Runs on the new thread before its first turn copies the project. */
    before?: (thread: ReturnType<typeof standalone>) => void;
  } = {},
) {
  const thread = standalone(t, {
    adapters: new Map([
      [
        'openai',
        createScriptedChatAdapter({
          family: 'openai',
          turns: setup.turns ?? [textReply('Built.')],
        }),
      ],
    ]),
    ...setup.deps,
  });
  setup.before?.(thread);
  const done = turnReaches(thread, 'done');
  thread.send('Build it.');
  const built = await done;
  const configure = (patch: object) =>
    thread.store.transaction(() => thread.service.configure({ taskId: thread.taskId, ...patch }));
  configure({
    crew: { name: 'Solo', members: [{ role: 'builder', selection }] },
    flightMode: 'glide',
    permissionPolicy: 'allow-all',
  });
  const scratch = realpathSync(chatScratchDirectory(dirname(thread.root), thread.taskId));
  return { ...thread, built, configure, scratch };
}

/** Only git and node on PATH, so nothing a test runs can find gh or a provider client. */
export function lockPath(t: TestContext) {
  const tools = mkdtempSync(join(tmpdir(), 'ck-locked-path-'));
  const saved = process.env.PATH;
  process.env.PATH = installedTools(tools, 'git', 'node');
  t.after(() => {
    process.env.PATH = saved;
    rmSync(tools, { recursive: true, force: true });
  });
}

/**
 * A check command the journal opened, the way a controller leaves it when it stops between the
 * intent and the spawn, or with `group` once the spawn recorded one. Returns the operation's id.
 */
export function journaledCheck(
  store: Store,
  now: () => string,
  taskId: string,
  n: number,
  group?: number,
): string {
  const id = (prefix: string, value: number) => `${prefix}_${String(value).padStart(26, '0')}`;
  const definition = {
    id: id('art', n),
    hash: 'a'.repeat(64),
    bytes: 0,
    mediaType: 'application/json',
  };
  const journal = new OperationStore(store, now);
  journal.createAndBegin(
    { id: id('cmd', n), taskId, kind: 'project-command', definition },
    id('cmd', n + 100),
    'b'.repeat(64),
    () => {},
    () => store.put('artifact', definition.id, 0, definition),
  );
  journal.phase(id('cmd', n), 'command', 'intent', null);
  if (group !== undefined) journal.phase(id('cmd', n), 'command', 'owned', group);
  return id('cmd', n);
}

/**
 * A check command that ran and ended: intent, its group, the group closed and a pass. `stdout`
 * names an output artifact the caller stored. Returns the operation's id.
 */
export function settledCheck(
  store: Store,
  now: () => string,
  taskId: string,
  n: number,
  options: { identity?: LaunchIdentity; stdout?: Artifact } = {},
): string {
  const id = (prefix: string, value: number) => `${prefix}_${String(value).padStart(26, '0')}`;
  const definition = {
    id: id('art', n),
    hash: 'a'.repeat(64),
    bytes: 0,
    mediaType: 'application/json',
  };
  const journal = new OperationStore(store, now, undefined, options.identity);
  journal.createAndBegin(
    { id: id('cmd', n), taskId, kind: 'project-command', definition },
    id('cmd', n + 100),
    'b'.repeat(64),
    () => {},
    () => store.put('artifact', definition.id, 0, definition),
  );
  journal.phase(id('cmd', n), 'command', 'intent', null);
  journal.phase(id('cmd', n), 'command', 'owned', 4000 + n);
  journal.phase(id('cmd', n), 'command', 'closed', 4000 + n);
  journal.finish(
    id('cmd', n),
    { state: 'succeeded', reason: 'exit-zero', next: null, stdout: options.stdout ?? null },
    { outcome: 'applied' },
  );
  return id('cmd', n);
}

export const RELEASED_LINE =
  "You released this thread. CrewKite never confirmed the check's process ended.";

export const pick = (family: ChatFamily): ChatModelSelection => ({
  family,
  model: `${family}-model`,
  effort: 'default',
});

/**
 * A thread for the gate after a writing turn, with Allow all. The builder and the fixer write on
 * OpenAI, and a review runs on Anthropic when the row has one. The row's scripts go into the copy
 * and its checks are added as the first turn starts, once the copy exists, the way a project's
 * own scripts would be there. `scripts` gets the project folder.
 */
export function gated(
  t: TestContext,
  row: {
    flightMode: 'manual' | 'balanced' | 'glide';
    writes: string[];
    reviews?: string[];
    scripts?: (project: string) => Record<string, string>;
    checks: string[];
    deps?: Partial<ChatServiceDeps>;
  },
) {
  const now = createTestClock().now();
  const openai = createScriptedChatAdapter({ family: 'openai', turns: row.writes.map(textReply) });
  const reviewer = createScriptedChatAdapter({
    family: 'anthropic',
    turns: (row.reviews ?? []).map(textReply),
  });
  const thread = standalone(t, {
    adapters: new Map([
      [
        'openai',
        {
          ...openai,
          startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
            if (openai.requests.length === 0) {
              for (const [name, text] of Object.entries(row.scripts?.(thread.root) ?? {}))
                writeFileSync(join(request.scratch.directory, name), text);
              for (const add of row.checks) configure({ checks: { add } });
            }
            return openai.startTurn(request, emit);
          },
        },
      ],
      ['anthropic', reviewer],
    ] as const),
    catalog: () => ({
      families: [familyEntry('openai', 10, null, now), familyEntry('anthropic', 50, null, now)],
    }),
    ...row.deps,
  });
  const configure = (patch: object) =>
    thread.store.transaction(() => thread.service.configure({ taskId: thread.taskId, ...patch }));
  configure({
    crew: {
      name: row.reviews ? 'Tandem' : 'Solo',
      members: [
        { role: 'builder', selection: pick('openai') },
        ...(row.reviews ? [{ role: 'reviewer', selection: pick('anthropic') } as const] : []),
      ],
    },
    flightMode: row.flightMode,
    permissionPolicy: 'allow-all',
  });
  /** The text of the next thread line the pattern matches. */
  const line = (pattern: RegExp) =>
    next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        pattern.test((event.payload as { text: string }).text),
    ).then((event) => (event.payload as { text: string }).text);
  /** The thread's lines about checks and the crew, in order. */
  const lines = () =>
    thread
      .read()
      .messages.map((message) => message.text)
      .filter((text) => /^(Checks|Crew) /.test(text));
  return { ...thread, openai, line, lines };
}

/**
 * A time away over the store of a thread that is built after it: `deps` goes into the thread, and
 * `on` names the thread once it is there.
 */
export function awayFor() {
  let on: { store: Store; clock: { now: () => string } } | null = null;
  const away = new Away({
    get store() {
      if (!on) throw Error('The thread is not built yet.');
      return on.store;
    },
    now: () => (on as NonNullable<typeof on>).clock.now(),
  });
  const started = () => (on ? away.current() : null);
  const deps: NonNullable<ChatServiceDeps['away']> = {
    current: started,
    refused: (...args) => away.refused(...args),
    undone: (...args) => away.undone(...args),
    heard: (...args) => away.heard(...args),
    restarted: () => away.restarted(),
    cutOff: (...args) => away.cutOff(...args),
    waiting: () => away.waiting(),
    unsettled: () => away.unsettled(),
    carried: (...args) => away.carried(...args),
  };
  const until = (hours: number) =>
    new Date(
      Date.parse((on as NonNullable<typeof on>).clock.now()) + hours * 3_600_000,
    ).toISOString();
  return {
    away,
    deps,
    until,
    on: (thread: NonNullable<typeof on>) => {
      on = thread;
    },
    /** Leaves with the project's checks as they run in the day, unless the test asks for more. */
    leave: (hours: number, sandbox: SandboxLimits | null = null) =>
      (on as NonNullable<typeof on>).store.transaction(() => away.set(until(hours), sandbox)),
    back: () => (on as NonNullable<typeof on>).store.transaction(() => away.set(null)),
  };
}

/** A turn that writes one file. */
export const writes = (path: string, content: string): ChatScriptStep[] => [
  {
    kind: 'tool',
    callId: `w-${path}`,
    toolKind: 'edit',
    title: `Write ${path}`,
    write: { path, content },
  },
];

/**
 * Gate code that holds until the test writes `release` in the controller home. A hold nobody
 * releases within `seconds` fails the check, and its output says why.
 */
export const released = (home: string, seconds: number) =>
  [
    `const release = ${JSON.stringify(join(home, 'release'))};`,
    'await new Promise((resolve) => {',
    '  const timer = setTimeout(() => {',
    `    console.log('gate: nobody released this check within ${seconds} seconds');`,
    '    process.exit(3);',
    `  }, ${seconds * 1000});`,
    // The release file is the gate. The command sandbox can refuse a filesystem watcher.
    '  const poll = setInterval(() => go(), 100);',
    '  const go = () => {',
    '    if (!existsSync(release)) return;',
    '    clearTimeout(timer);',
    '    clearInterval(poll);',
    '    resolve();',
    '  };',
    '  go();',
    '});',
  ].join('\n');

/**
 * A plan thread in Glide over a project that installs one npm package, with Allow all unless the
 * row allows edits only. The base commits the manifest, the lockfile and `gate.mjs`, and
 * `node gate.mjs` is the one check on. The thread copy is prepared before the plan, the way a
 * person prepares it, unless the row says nobody did. Slice 1 is medium and builds on OpenAI.
 * Slice 2 is hard, so the crew's fixer on Local builds it beside slice 1, or after it when the
 * row says so, and Local runs every fix in a lane. Local offers Allow for this thread on its
 * questions, and a row can leave it unconnected. The check prints where it ran and where `tiny`
 * resolved from, then runs the row's gate body, which gets the controller home. Each slice declares
 * the check. A `late` row plans in Balanced with no check on and empty lists, then switches the
 * check on. For a card stored before the rule, the lists come off the card, and the thread moves
 * to Glide. For Manual, the thread moves to Manual and the orchestrator plans again there with no
 * lists at all. The row runs the plan. Slice 3 is hard, like slice 2.
 */
export async function lanePlan(
  t: TestContext,
  row: {
    slices: 1 | 2 | 3;
    request?: string;
    gate: (home: string) => string;
    openai: ChatScriptStep[][];
    local?: ChatScriptStep[][];
    prepared?: false;
    policy?: 'allow-edits';
    after?: true;
    unplugged?: true;
    /** The project's own OpenAI settings, which the person allows for the thread at its first turn. */
    settings?: string;
    late?: 'before-rule' | 'manual';
    deps?: Partial<ChatServiceDeps>;
  },
) {
  const now = createTestClock().now();
  const slices = (doneWhen?: string[]) =>
    [1, 2, 3].slice(0, row.slices).map((id) => ({
      id,
      title: `Part ${id}`,
      brief: `Do part ${id}.`,
      files: [],
      depends: id === 2 && row.after ? [1] : [],
      difficulty: id === 1 ? 'medium' : 'hard',
      readOnly: false,
      ...(doneWhen ? { doneWhen } : {}),
    }));
  const plan = (doneWhen?: string[]) =>
    textReply(
      `\`\`\`json plan\n${JSON.stringify({ planId: 'p1', goal: 'Split it.', slices: slices(doneWhen) })}\n\`\`\``,
    );
  const plans = row.late === 'manual' ? [plan([]), plan()] : [plan(row.late ? [] : ['custom:1'])];
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [textReply('Read it.'), ...plans, ...row.openai],
  });
  const local = createScriptedChatAdapter({ family: 'local', turns: row.local ?? [] });
  const allowThread = {
    id: 'allow-thread',
    label: 'Allow for this thread',
    kind: 'allow-thread',
  } as const;
  const offering = {
    ...local,
    startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
      return local.startTurn(request, (event) =>
        emit(
          event.type === 'permission.requested'
            ? { ...event, options: [...event.options, allowThread] }
            : event,
        ),
      );
    },
  } as typeof local;
  const late: { preparer?: DependencyPreparer } = {};
  const preparer = () => late.preparer as DependencyPreparer;
  /** How each plan run ended, as its listener heard it. */
  const outcomes: string[] = [];
  const thread = standalone(t, {
    observe: (event) => {
      if (event.kind === 'plan-ended') outcomes.push(event.outcome);
    },
    adapters: new Map([
      ['openai', openai],
      ...(row.unplugged ? [] : [['local', offering] as const]),
    ] as const),
    catalog: () => ({
      families: [familyEntry('openai', 10, null, now), familyEntry('local', 90, null, now)],
    }),
    localContext: () => 32_768,
    localSliceFits: () => true,
    dependencies: {
      prepare: (...input) => preparer().prepare(...input),
      environment: (...input) => preparer().environment(...input),
      preparing: (taskId) => preparer().preparing(taskId),
    },
    ...row.deps,
  });
  const { store, service, taskId, root, clock } = thread;
  const home = dirname(root);
  let records = 0;
  late.preparer = new DependencyPreparer({
    store,
    home,
    now: clock.now,
    id: () => `prp_${String(++records).padStart(26, '0')}`,
    projectPath: () => root,
  });
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'shop', dependencies: { tiny: '^1.0.0' } }),
    'package-lock.json': JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'node_modules/tiny': { version: '1.2.3' } },
    }),
    '.gitignore': 'node_modules\n',
    'gate.mjs': [
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { createRequire } from 'node:module';",
      "console.log(process.cwd(), createRequire(process.cwd() + '/').resolve('tiny'));",
      row.gate(home),
    ].join('\n'),
  };
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  mkdirSync(join(root, 'node_modules/tiny'), { recursive: true });
  writeFileSync(
    join(root, 'node_modules/tiny/package.json'),
    JSON.stringify({ name: 'tiny', version: '1.2.3' }),
  );
  writeFileSync(join(root, 'node_modules/tiny/index.js'), 'module.exports = 1;\n');
  if (row.settings) {
    mkdirSync(join(root, '.codex'));
    files['.codex/config.toml'] = row.settings;
    writeFileSync(join(root, '.codex/config.toml'), row.settings);
  }
  const paths = Object.keys(files);
  git(root, ['add', '--', ...paths]);
  git(root, ['commit', '-q', '-m', 'Add the package.', '--', ...paths], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-10-15T18:00:00Z',
  });
  const read = turnReaches(thread, 'done');
  const waits = row.settings && turnReaches(thread, 'waiting-permission');
  thread.send('Read the project.', pick('openai'));
  if (waits) {
    const { id: turnId } = await waits;
    const answer = { taskId, turnId, requestId: `${turnId}:files`, choice: 'allow-thread' };
    act(store, (effects) => service.resolvePermission(answer, effects));
  }
  await read;
  if (row.prepared !== false) {
    const prepared = await preparer().prepare(taskId, 'thread', taskId);
    assert.equal(prepared && prepared !== 'busy' ? prepared.state : prepared, 'prepared');
  }
  store.transaction(() =>
    service.configure({
      taskId,
      crew: {
        name: 'Plan crew',
        members: [
          { role: 'builder', selection: pick('openai') },
          { role: 'fixer', selection: pick('local') },
          { role: 'orchestrator', selection: pick('openai') },
        ],
      },
      flightMode: row.late ? 'balanced' : 'glide',
      permissionPolicy: row.policy ?? 'allow-all',
      ...(row.late ? {} : { checks: { add: 'node gate.mjs' } }),
    }),
  );
  /** The next line that closes a plan run. */
  const closing = () =>
    next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
    ).then((event) => (event.payload as { text: string }).text);
  const ended = closing();
  thread.send(row.request ?? 'Split the work.', pick('openai'));
  const scratch = realpathSync(chatScratchDirectory(home, taskId));
  const copy = (id: number) =>
    realpathSync(join(home, 'chat', taskId, 'slices', String(id), 'copy'));
  /** Each run as its trigger, its status and its first output line: the folder and `tiny`. */
  const runs = () =>
    (thread.read().thread.checks?.runs ?? []).map(
      (run) => [run.trigger, run.status, run.tail.split('\n')[0]] as const,
    );
  const lines = () =>
    thread
      .read()
      .messages.map((message) => message.text)
      .filter((text) => /^(Checks|Plan|Crew|Slice \d+ finished)/.test(text));
  const lanes = () =>
    store
      .dependencyPreparations(taskId)
      .filter((record) => record.scope === 'lane')
      .map((record) => [record.scopeKey, record.state, record.reason, record.id] as const)
      .sort();
  const threadCopy = () =>
    store.dependencyPreparations(taskId).find((record) => record.scope === 'thread')?.state ?? null;
  const tiny = (folder: string) => `${folder} ${join(folder, 'node_modules/tiny/index.js')}`;
  /** Resolves once the thread reads as `ok`, now or after a later event. */
  const until = (ok: (read: ChatThreadRead) => boolean) =>
    ok(thread.read())
      ? Promise.resolve()
      : next(thread, () => ok(thread.read())).then(() => undefined);
  /** Answer the open checks question. */
  const answer = (choice: 'allow' | 'allow-thread' | 'deny') =>
    act(store, (effects) =>
      service.resolvePermission(
        {
          taskId,
          turnId: thread.read().turns[0].id,
          requestId: thread.read().thread.checks?.ask?.requestId ?? '',
          choice,
        },
        effects,
      ),
    ).outcome;
  if (row.late) {
    await until((read) => read.thread.plan?.phase === 'proposed');
    const first = thread.read().thread.plan?.orchestratorTurnId;
    if (row.late === 'before-rule')
      for (const index of slices().keys())
        store.db
          .prepare(
            `UPDATE chat_threads SET body=json_remove(body,'$.plan.slices[${index}].doneWhen') WHERE task_id=?`,
          )
          .run(taskId);
    const flightMode = row.late === 'manual' ? 'manual' : 'glide';
    store.transaction(() =>
      service.configure({ taskId, flightMode, checks: { add: 'node gate.mjs' } }),
    );
    if (row.late === 'manual') {
      const again = act(store, (effects) =>
        service.retryTurn({ taskId, turnId: first ?? '', mode: 'regenerate' }, effects),
      );
      assert.equal(again.outcome, 'applied', JSON.stringify(again));
      await until(
        (read) =>
          read.thread.plan?.phase === 'proposed' && read.thread.plan.orchestratorTurnId !== first,
      );
    }
  }
  let asked = '';
  /** Answer the next checks question to open, once `before` has run. */
  const answerNext = async (choice: 'allow' | 'deny', before?: () => void) => {
    await until((read) => !!read.thread.checks?.ask && read.thread.checks.ask.requestId !== asked);
    asked = thread.read().thread.checks?.ask?.requestId ?? '';
    before?.();
    assert.equal(answer(choice), 'applied');
  };
  return {
    ...thread,
    openai,
    local,
    ended,
    outcomes,
    closing,
    scratch,
    copy,
    runs,
    lines,
    lanes,
    threadCopy,
    tiny,
    until,
    answer,
    answerNext,
  };
}

/** A thread ready for a checked Accept, with what the tests read back from it. */
/** A committed npm manifest and lockfile, with the one package they name installed. */
export function installTiny(root: string) {
  const files = {
    'package.json': JSON.stringify({ name: 'shop', dependencies: { tiny: '^1.0.0' } }),
    'package-lock.json': JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'node_modules/tiny': { version: '1.2.3' } },
    }),
    '.gitignore': 'node_modules\n',
  };
  for (const [path, body] of Object.entries(files)) writeFileSync(join(root, path), body);
  mkdirSync(join(root, 'node_modules/tiny'), { recursive: true });
  writeFileSync(
    join(root, 'node_modules/tiny/package.json'),
    JSON.stringify({ name: 'tiny', version: '1.2.3' }),
  );
  writeFileSync(join(root, 'node_modules/tiny/index.js'), 'module.exports = 1;\n');
  const paths = Object.keys(files);
  git(root, ['add', '--', ...paths]);
  git(root, ['commit', '--quiet', '--message', 'Add the manifest.', '--', ...paths], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-10-15T18:00:00Z',
  });
}

/**
 * A thread ready for a checked Accept, with what the tests read back from it. `plan` makes the
 * first reply an orchestrator's plan, left proposed. `dependencies` gives the project an installed
 * npm package and the service the dependency copy.
 */
export async function acceptCopy(
  t: TestContext,
  options: { turns?: ChatScriptStep[][]; plan?: boolean; dependencies?: boolean } = {},
) {
  // The copy needs the thread's store, which exists only once the thread does.
  let preparer: DependencyPreparer | undefined;
  const prepared = () => preparer as DependencyPreparer;
  const thread = await checkCopy(t, {
    turns: options.turns,
    deps: options.dependencies
      ? {
          dependencies: {
            prepare: (...args) => prepared().prepare(...args),
            environment: (...args) => prepared().environment(...args),
            preparing: (taskId) => prepared().preparing(taskId),
          },
        }
      : {},
    before: (start) => {
      if (options.dependencies) {
        installTiny(start.root);
        const ids = createTestIds(start.clock.now(), 1000n);
        preparer = new DependencyPreparer({
          store: start.store,
          home: dirname(start.root),
          now: start.clock.now,
          id: () => `prp_${ids('msg').slice(4)}`,
          projectPath: () => start.root,
        });
      }
      if (options.plan)
        start.store.transaction(() =>
          start.service.configure({
            taskId: start.taskId,
            crew: {
              name: 'Planned',
              members: [
                { role: 'orchestrator', selection },
                { role: 'builder', selection },
              ],
            },
            flightMode: 'balanced',
          }),
        );
    },
  });
  const { taskId, root } = thread;
  const identity = { name: 'Fixture owner', email: 'owner@example.invalid' };
  // Accept with no checks answers through its callback once the branch is written.
  const accept = (branch: string, on = thread.service) => {
    let later: CommandResult | undefined;
    const first = act(thread.store, (effects) =>
      on.accept({ taskId, branch }, identity, effects, (result) => {
        later = result;
      }),
    );
    return later ?? first;
  };
  const acceptance = (on = thread.service) => {
    const read = on.readAcceptance({ taskId });
    assert(read.data?.kind === 'acceptance');
    return read.data;
  };
  /** Resolves once no attempt holds the thread. Subscribe before the step that ends it. */
  const settled = (on = thread.service) =>
    next(thread, (event) => event.type === 'chat.thread' && !on.accepting(taskId));
  /** Resolves once an Accept's check runs. Subscribe before the Accept. */
  const running = () =>
    next(thread, (event) => {
      const run = event.type === 'chat.thread' && (event.payload as ChatThread).checks?.runs.at(-1);
      return !!run && run.trigger === 'accept' && run.status === 'running';
    });
  const branch = (name: string) => {
    try {
      return git(root, ['rev-parse', '--verify', `refs/heads/${name}`])
        .toString('utf8')
        .trim();
    } catch {
      return null;
    }
  };
  const tree = (commit: string) =>
    git(root, ['rev-parse', `${commit}^{tree}`])
      .toString('utf8')
      .trim();
  // Each attempt's copy and repository sit beside the scratch copy.
  const folder = dirname(thread.scratch);
  // A check that waits for a file outside its copy, so a test can act while it runs. Removing the
  // folder after the test releases it too, so a test that fails while it holds the check leaves
  // no process waiting.
  const signal = join(mkdtempSync(join(tmpdir(), 'crewkite-signal-')), 'go');
  t.after(() => rmSync(dirname(signal), { recursive: true, force: true }));
  writeFileSync(
    join(thread.scratch, 'wait.mjs'),
    [
      "import { existsSync } from 'node:fs';",
      `const go = ${JSON.stringify(signal)};`,
      `const held = () => existsSync(${JSON.stringify(dirname(signal))}) && !existsSync(go);`,
      'const wait = () => (held() ? setTimeout(wait, 10) : undefined);',
      'wait();',
    ].join('\n'),
  );
  const release = () => writeFileSync(signal, '');
  const hold = () => rmSync(signal, { force: true });
  return {
    ...thread,
    hold,
    accept,
    acceptance,
    settled,
    running,
    branch,
    tree,
    folder,
    release,
    preparer: prepared,
  };
}

/** A thread with an OpenAI builder reply and a side question on Anthropic that ends as scripted. */
export async function sideThread(
  t: TestContext,
  side: ChatScriptStep[],
  retry: ChatScriptStep[] = [],
) {
  const now = createTestClock().now();
  const scripted = (family: ChatFamily, turns: ChatScriptStep[][]) =>
    createScriptedChatAdapter({ family, turns });
  const openai = Object.assign(
    scripted('openai', [
      [{ kind: 'text', itemId: 'r', chunks: ['netMinor clamps at zero.'] }],
      [{ kind: 'text', itemId: 'r', chunks: ['Added the test.'] }],
      ...(retry.length ? [retry] : []),
    ]),
    { connectionModes: ['api'] as const },
  );
  const families = (['openai', 'anthropic', 'google'] as const).map((family) =>
    familyEntry(family, 50, null, now),
  );
  const google = scripted('google', [retry]);
  // Google is signed out from the start. A test signs another family out when it needs to.
  const out = new Set<ChatFamily>(['google']);
  const thread = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['anthropic', scripted('anthropic', [side])],
      ['google', google],
    ]),
    catalog: () => ({ families }),
    signedOut: (family) => out.has(family),
  });
  const free = settles(thread);
  thread.send('Implement netMinor.', pick('openai'));
  await free;
  const ended = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).role === 'ask' &&
      ['done', 'failed'].includes((event.payload as ChatTurn).state),
  ).then((event) => event.payload as ChatTurn);
  const asked = act(thread.store, (effects) =>
    thread.service.ask(
      {
        taskId: thread.taskId,
        family: 'anthropic',
        model: 'anthropic-model',
        question: 'Where is netMinor used?',
      },
      effects,
    ),
  );
  assert.equal(asked.outcome, 'applied', JSON.stringify(asked));
  return { ...thread, openai, google, out, side: await ended };
}

/** A catalog entry with a credit reading and the Allow credit spending switch. */
export function creditEntry(
  family: ChatFamily,
  percent: number,
  creditSpending: boolean | undefined,
  observedAt: string,
): ChatCatalogRead['families'][number] {
  return {
    ...familyEntry(family, percent, null, observedAt),
    ...(creditSpending === undefined
      ? {}
      : {
          creditSpending,
          credits: { state: 'available', balance: '5', limitReached: false, observedAt },
        }),
  };
}

export function creditAdapters() {
  const reply = (family: ChatFamily) =>
    createScriptedChatAdapter({
      family,
      turns: [[{ kind: 'text', itemId: 'r', chunks: [`${family} answered.`] }]],
    });
  return new Map((['openai', 'anthropic', 'google', 'local'] as const).map((f) => [f, reply(f)]));
}

// A start at reset waits for the recorded reset time, which the test clock and a captured timer
// stand in for. Usage reads come from the test, so the window opens only when the test says so.
export function resetThread(t: TestContext, later: ChatScriptStep[][] = []) {
  const limit = chatFailure({
    stage: 'stream',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.',
  });
  const stop: ChatScriptStep[] = [{ kind: 'fail', stopReason: 'limit', failure: limit }];
  const adapters = new Map([
    [
      'anthropic',
      createScriptedChatAdapter({
        family: 'anthropic',
        turns: [stop, ...later, [{ kind: 'text', itemId: 'reply', chunks: ['Back at it.'] }]],
      }),
    ],
  ] as const);
  const now = createTestClock().now();
  const inHours = (count: number) => new Date(Date.parse(now) + count * 3_600_000).toISOString();
  const reading = { percent: 0 as number | null, resetsAt: inHours(5) as string | null };
  const timers: { work: () => void; ms: number; cancelled: boolean }[] = [];
  const refreshed: ChatFamily[] = [];
  const on = standalone(t, {
    adapters,
    catalog: () => ({
      families: [familyEntry('anthropic', reading.percent, reading.resetsAt, now)],
    }),
    schedule: (work, ms) => {
      const timer = { work, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    refreshUsage: async (family) => {
      refreshed.push(family);
    },
  });
  const anthropic = { family: 'anthropic', model: 'anthropic-model', effort: 'default' } as const;
  const stopped = turnReaches(on, 'failed');
  on.send('Fix the rounding.', anthropic);
  const schedule = (startAtReset: boolean) =>
    on.store.transaction(() => on.service.configure({ taskId: on.taskId, startAtReset }));
  return { ...on, reading, timers, refreshed, inHours, stopped, schedule };
}

/** An API connection, ready on its last proof unless the change says otherwise. */
export function apiConnection(
  connectionId: string,
  family: ChatFamily,
  at: string,
  change: Partial<Connection> = {},
): Connection {
  return {
    connectionId,
    family,
    backend: 'native-client',
    billingMode: 'api',
    profileId: `${family}-api`,
    keepConnected: false,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'api',
    observedAt: at,
    ...change,
  };
}

export function assignConnection(
  store: Store,
  taskId: string,
  role: ConnectionAssignment['role'],
  connection: Connection,
) {
  store.transaction(() => {
    store.putConnection(connection, connection.observedAt ?? '2026-10-23T09:00:00.000Z');
    store.putConnectionAssignment(
      {
        taskId,
        role,
        family: connection.family,
        connectionId: connection.connectionId,
      },
      '2026-10-23T09:00:00.000Z',
    );
  });
}
