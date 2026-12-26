import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AgentEvent,
  AllowanceReading,
  ChatCatalogRead,
  ChatCrew,
  ChatFamily,
  ChatTurn,
  Connection,
  Event,
} from '@crewkite/contracts';
import { createDemoFixtures, createTestClock, createTestIds } from '@crewkite/testkit';
import {
  type ChatScriptStep,
  createScriptedChatAdapter,
  type ScriptedChatRequest,
} from '@crewkite/testkit/chat-adapter';
import { createSyntheticRepository } from '@crewkite/testkit/repository';
import { ArtifactFiles } from '../artifacts/index.ts';
import { RemoteEffects } from '../github/effects.ts';
import { judgeLine } from '../recipes/start-rule.ts';
import { installedTools } from '../store/controller-fixture.ts';
import { Store } from '../store/index.ts';
import { TurnUsageLog, type UsageKey } from '../usage/turn-usage.ts';
import { chatFailure } from './adapter.ts';
import { ChatService, type ChatServiceDeps } from './service.ts';
import {
  pauseLine,
  STOP_READ_MS,
  STOP_TICK_MS,
  stopFor,
  stopVerdict,
  stopWhy,
} from './usage-stop.ts';

const at = '2026-12-05T10:00:00.000Z';
const ago = (minutes: number) => new Date(Date.parse(at) - minutes * 60_000).toISOString();
const reading = (used: number | null, observedAt: string | null): AllowanceReading => ({
  family: 'anthropic',
  used,
  window: 'five-hour',
  observedAt,
});
const stop = { kind: 'stop', left: 5, scope: 'this thread' } as const;

// Claim: a stop lets a turn through only on a current reading above its line. Reaching the line
// counts: at exactly 5% left the stop acts, and so does 5.5, which the rail shows as 5. A
// reading with no value, none at all, one from the future, one 15 minutes old or older, and one
// observed before the last turn on the provider ended are all unknown, and unknown is never ok.
// That last rule holds for every window that limits the model, each with its own observed time:
// one read before the turn ended may be the tightest by now.
// Claim: a stop on Grok with no reading pauses. CrewKite does not invent a percent.
test('a stop on Grok with no reading pauses', () => {
  const verdict = judgeLine(
    { family: 'xai', used: null, window: 'weekly', observedAt: null },
    { kind: 'stop', left: 20, scope: 'this thread' },
    at,
    null,
  );
  assert.equal(verdict.kind, 'unknown');
  assert.match(
    stopWhy(verdict, {
      stop: { family: 'xai', left: 20, action: 'pause' },
      scope: 'this thread',
    }),
    /Grok/,
  );
  assert.match(pauseLine('xai'), /Grok/);
});

test('an unknown reading never passes a stop, and reaching the line acts', () => {
  const ended = ago(1);
  const rows: [string, AllowanceReading, string | null, string][] = [
    ['well above', reading(50, ago(0)), ended, 'ok'],
    ['just above', reading(94, ago(0)), ended, 'ok'],
    ['shown at the line', reading(94.5, ago(0)), ended, 'over'],
    ['at the line', reading(95, ago(0)), ended, 'over'],
    ['below the line', reading(98.2, ago(0)), ended, 'over'],
    ['no value', reading(null, ago(0)), ended, 'unknown'],
    ['never observed', reading(50, null), ended, 'unknown'],
    [
      'from the future',
      reading(50, new Date(Date.parse(at) + 1000).toISOString()),
      null,
      'unknown',
    ],
    ['fifteen minutes old', reading(50, ago(15)), null, 'unknown'],
    ['before the last turn ended', reading(50, ago(2)), ended, 'unknown'],
    ['at the last turn end', reading(50, ended), ended, 'ok'],
  ];
  for (const [name, value, after, kind] of rows)
    assert.equal(judgeLine(value, stop, at, after).kind, kind, name);
  // The line names the percent left, rounded down, so it never reads above the stop it reached.
  const over = judgeLine(reading(95.5, ago(0)), stop, at, ended);
  assert.equal(over.kind === 'over' && over.left, 4);
  const windows = (weekly: string) =>
    [
      {
        family: 'anthropic',
        connected: true,
        reason: null,
        models: [],
        defaultModel: null,
        remaining: [
          {
            windowId: 'five-hour',
            label: 'five-hour',
            percent: 11,
            resetsAt: null,
            observedAt: at,
          },
          { windowId: 'weekly', label: 'weekly', percent: 12, resetsAt: null, observedAt: weekly },
        ],
        accepts: null,
      },
    ] as ChatCatalogRead['families'];
  const tighter = {
    stop: { family: 'anthropic', left: 10, action: 'pause' },
    scope: 'this thread',
  } as const;
  assert.deepEqual(
    [ago(0), ago(2)].map(
      (weekly) => stopVerdict(tighter, 'anthropic-model', windows(weekly), at, ended).kind,
    ),
    ['ok', 'unknown'],
  );
});

const PATH = process.env.PATH;
const reply = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
const built = (path: string): ChatScriptStep[] => [
  {
    kind: 'tool',
    callId: `w-${path}`,
    toolKind: 'edit',
    title: `Write ${path}`,
    write: { path, content: 'export const part = 1;\n' },
  },
  ...reply('Built.'),
];
const on = (family: ChatFamily) => ({ family, model: `${family}-model`, effort: 'default' });
/** A plan of one slice per difficulty. A hard slice goes to the crew's fixer when it has one. */
const planOf = (count: number, difficulties = Array<string>(count).fill('medium')) =>
  reply(
    `\`\`\`json plan\n${JSON.stringify({
      planId: 'p1',
      goal: 'Split it.',
      slices: difficulties.map((difficulty, index) => ({
        id: index + 1,
        title: `Part ${index + 1}`,
        brief: `Do part ${index + 1}.`,
        files: [],
        depends: [],
        difficulty,
        readOnly: false,
      })),
    })}\n\`\`\``,
  );
/** A build whose provider reaches its limit after it wrote a file. */
const cut = (path: string): ChatScriptStep[] => [
  ...built(path).slice(0, 1),
  {
    kind: 'fail',
    stopReason: 'limit',
    failure: chatFailure({
      stage: 'stream',
      kind: 'usage-limit',
      message: 'The weekly limit is reached.',
    }),
  },
];
/** Slice 1 builds on the crew's builder and slice 2, a hard one, on its fixer. */
const split = planOf(2, ['medium', 'hard']);
const planCrew: ChatCrew = {
  name: 'Plan crew',
  members: [
    { role: 'builder', selection: on('anthropic') },
    { role: 'orchestrator', selection: on('openai') },
  ],
};

type Metered = 'anthropic' | 'openai';
type Left = Record<Metered, [number, string]>;
type Configure = Omit<Parameters<ChatService['configure']>[0], 'taskId'>;
type Role = Parameters<ChatService['sendMessage']>[0]['role'];

/**
 * A thread on its own chat service with scripted Anthropic and OpenAI clients. Each provider's
 * reading is a row of `left`, percent left and when it was observed: Anthropic 50 and OpenAI 60,
 * both now, until a test moves them. A wait the service starts runs only when the test fires it,
 * so no stop ends its wait on the wall clock. `started` runs as each turn reaches its client.
 * PATH holds git alone.
 */
function stopThread(
  t: TestContext,
  scripts: Partial<Record<Metered, ChatScriptStep[][]>>,
  options: {
    deps?: Partial<ChatServiceDeps>;
    started?: (request: ScriptedChatRequest, left: Left) => void;
  } = {},
) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ck-usage-stop-'));
  // Each thread links git from the real PATH, never from an earlier thread's folder.
  process.env.PATH = PATH;
  process.env.PATH = installedTools(directory, 'git');
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(directory, { recursive: true, force: true });
  });
  const clock = createTestClock();
  const now = clock.now();
  const ids = createTestIds(now);
  const task = createDemoFixtures(now).task;
  const root = createSyntheticRepository(join(directory, 'demo-shop')).directory;
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => store.close());
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  store.transaction(() => {
    store.put('project', task.projectId, 0, { id: task.projectId, name: 'demo-shop', revision: 0 });
    store.put('task', task.id, 0, task);
  });
  const left: Left = { anthropic: [50, now], openai: [60, now] };
  const adapters = new Map(
    (Object.keys(scripts) as Metered[]).map((family) => {
      const adapter = createScriptedChatAdapter({ family, turns: scripts[family] ?? [] });
      const startTurn = (request: ScriptedChatRequest, emit: (event: AgentEvent) => void) => {
        const handle = adapter.startTurn(request, emit);
        options.started?.(request, left);
        return handle;
      };
      // Each client takes an API connection too, for the turn that runs on one.
      return [family, { ...adapter, startTurn, connectionModes: ['api' as const] }] as const;
    }),
  );
  const catalog = (): ChatCatalogRead => ({
    families: [...adapters.keys()].map((family) => ({
      family,
      connected: true,
      reason: null,
      models: [
        { model: `${family}-model`, label: family, efforts: ['default'], defaultEffort: 'default' },
      ],
      defaultModel: `${family}-model`,
      remaining: [
        {
          windowId: 'weekly',
          label: 'weekly',
          percent: left[family][0],
          resetsAt: null,
          observedAt: left[family][1],
        },
      ],
      accepts: null,
    })),
  });
  const timers: { ms: number; work: () => void }[] = [];
  let scheduled = () => {};
  const remoteEffects = new RemoteEffects({
    store,
    home: directory,
    now: clock.now,
    id: () => ids('rfx'),
    projectPath: () => root,
  });
  const chat = new ChatService({
    store,
    artifacts: new ArtifactFiles(join(directory, 'artifacts')),
    home: directory,
    now: clock.now,
    id: (prefix) => (prefix === 'trn' ? `trn_${ids('msg').slice(4)}` : ids(prefix)),
    emit: (type, id, revision, payload) =>
      store.append({ protocol: 1, id: ids('evt'), at: now, taskId: id, revision, type, payload }),
    adapters,
    resolveEnvironment: () => ({}),
    projectPath: () => root,
    resolveSelection: (_taskId, value) => value ?? null,
    catalog,
    remoteEffects,
    schedule: (work, ms) => {
      const timer = { ms, work };
      timers.push(timer);
      scheduled();
      return () => {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
      };
    },
    ...options.deps,
  });
  t.after(() => chat.close());
  const act = (work: (effects: (() => void)[]) => { outcome: string }) => {
    const effects: (() => void)[] = [];
    const result = store.transaction(() => work(effects));
    for (const effect of effects) effect();
    return result.outcome;
  };
  const configure = (edit: Configure) =>
    act((effects) => chat.configure({ taskId: task.id, ...edit }, effects));
  const send = (text: string, role: Role = 'assistant', family: ChatFamily = 'anthropic') =>
    act((effects) =>
      chat.sendMessage(
        { taskId: task.id, text, role, attachments: [], files: [], selection: on(family) },
        effects,
      ),
    );
  /** A side question to `family`, beside whatever the thread runs. */
  const ask = (question: string, family: Metered = 'anthropic') =>
    act((effects) =>
      chat.ask({ taskId: task.id, family, model: `${family}-model`, question }, effects),
    );
  /** Stop the thread's turn at `index`, as the person's Stop does. */
  const stopTurn = (index: number) =>
    act((effects) => {
      const turnId = store.db
        .prepare('SELECT id FROM chat_turns WHERE task_id=? ORDER BY sequence LIMIT 1 OFFSET ?')
        .get(task.id, index)?.id as string;
      return chat.stopTurn({ taskId: task.id, turnId }, effects);
    });
  const turns = () =>
    store.db
      .prepare('SELECT body FROM chat_turns WHERE task_id=? ORDER BY sequence')
      .all(task.id)
      .map((row) => JSON.parse(row.body as string) as ChatTurn)
      .map((turn) => ({
        role: turn.role,
        family: turn.selection.family,
        state: turn.state,
        line: turn.failure && `${turn.failure.message} ${turn.failure.nextAction}`,
      }));
  const lines = () =>
    store.db
      .prepare(
        "SELECT json_extract(body,'$.text') AS text FROM conversation_entries WHERE task_id=? AND json_extract(body,'$.kind')='chat-system' ORDER BY sequence",
      )
      .all(task.id)
      .map((row) => String(row.text));
  const until = (check: () => boolean) =>
    new Promise<void>((resolve) => {
      if (check()) return resolve();
      const stop = store.subscribe((_event: Event) => {
        if (!check()) return;
        stop();
        resolve();
      });
    });
  const quiet = async () => {
    for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
  };
  /** Resolves once no turn of the thread is open and the plan, if any, has ended. */
  const settled = () =>
    until(
      () =>
        turns().every(
          (turn) => !['queued', 'running', 'waiting-permission'].includes(turn.state),
        ) && chat.readThread({ taskId: task.id, limit: 100 }).thread.plan?.phase !== 'running',
    );
  /** The next wait of `ms` the service starts, taken off the list, for the test to run. */
  const timer = async (ms: number) => {
    for (;;) {
      const index = timers.findIndex((value) => value.ms === ms);
      if (index >= 0) return timers.splice(index, 1)[0].work;
      await new Promise<void>((resolve) => (scheduled = resolve));
    }
  };
  /** A push the person confirmed whose result nobody has read: an unresolved ledger row. */
  const openPush = () =>
    store.transaction(() =>
      remoteEffects.ledger.record({
        id: remoteEffects.ledger.id(),
        kind: 'push',
        taskId: task.id,
        subject: 'origin feat/rounding',
        authority: {
          read: 'remote-ref',
          remote: 'origin',
          ref: 'refs/heads/feat/rounding',
          commit: 'd'.repeat(40),
          urls: ['https://github.com/crew-kite/demo-shop.git'],
        },
        state: 'unresolved',
      }),
    );
  return {
    store,
    ledger: remoteEffects.ledger,
    task,
    clock,
    now,
    left,
    configure,
    send,
    ask,
    stopTurn,
    requests: (family: Metered) => adapters.get(family)?.requests ?? [],
    turns,
    lines,
    thread: () => chat.readThread({ taskId: task.id, limit: 100 }).thread,
    forecast: (pick?: ChatTurn['selection']) => chat.readUsageForecast(task.id, false, pick),
    until,
    quiet,
    settled,
    timer,
    openPush,
  };
}

const PAUSED =
  'Paused. No new turn starts on Anthropic. Lower or clear the stop in Crew, switch provider, or run it when the window resets.';
const MOVED = 'Continued on OpenAI from Anthropic. Reason: the stop for Anthropic at 5% left.';
const NO_TAKER = 'Paused. No other provider can take this step.';
const keptAt = (left: number, scope = 'this thread') =>
  `The turn did not start. Anthropic is at ${left}% left. The stop for ${scope} is at 5% left.`;
const ended = (phase: string | undefined) => phase === 'finished' || phase === 'stopped';
const stopAt = (action: 'pause' | 'handoff' | 'stop'): Configure => ({
  selection: on('anthropic'),
  usageStop: { family: 'anthropic', stop: { left: 5, action } },
});

// Claim: once a provider reads at or below a stop, the next turn there never reaches its client,
// and its line names the step, where the provider stands and whose stop it is. Pause writes its
// line and pauses the queue. Stop does the same with its own line, and in a plan opens no new step
// on any provider. Handoff runs the message on the provider automatic handoff would pick, with
// automatic handoff off, and the message that waited follows it there. A side question the stop
// keeps back writes its own line and pauses nothing. A reviewer's own stop replaces the thread's
// on the reviewer's turns, a crew sent whole from an older copy keeps it, and a named builder's
// own stop comes first of all. In a plan a stop holds the provider only for the member whose stop
// it is, and each held slice says once whose stop holds it. A stop the person changes frees what
// it held, whether it is the thread's own or a member's in a new crew. A turn on an assigned connection spends that connection's own allowance, which no
// reading here shows, so no stop holds it.
test('a usage stop acts as set: pause holds, handoff moves, stop ends', {
  timeout: 60000,
}, async (t) => {
  const rows = [
    ['pause', PAUSED],
    [
      'stop',
      'Stopped. Anthropic is at 3% left, past the stop for this thread at 5% left. The turn that crossed it finished.',
    ],
    ['handoff', MOVED],
  ] as const;
  for (const [action, line] of rows) {
    const run = stopThread(t, { anthropic: [reply('Never sent.')], openai: [reply('Answered.')] });
    run.left.anthropic = [3, run.now];
    assert.equal(run.configure(stopAt(action)), 'applied');
    assert.equal(run.send('Fix the rounding.'), 'applied');
    assert.equal(run.send('Then the totals.'), 'applied');
    await run.until(() => run.lines().includes(line));
    // Under handoff the message that waited runs on OpenAI too.
    if (action === 'handoff') await run.until(() => run.turns()[2]?.state === 'done');
    await run.settled();
    await run.quiet();
    const thread = run.thread();
    assert.deepEqual(
      run.turns()[0],
      { role: 'assistant', family: 'anthropic', state: 'failed', line: keptAt(3) },
      action,
    );
    assert.deepEqual(
      [
        run.requests('anthropic').length,
        run.requests('openai').length,
        thread.queuePaused === true,
        thread.queued.map((message) => message.text),
        thread.autoHandoff,
      ],
      action === 'handoff' ? [0, 2, false, [], false] : [0, 0, true, ['Then the totals.'], false],
      action,
    );
  }

  // The builder runs under the thread's stop at 2% left, which 3% left passes. The
  // reviewer's own stop at 5% left keeps its turn back.
  const role = stopThread(t, { anthropic: [reply('Built.'), reply('Never sent.')] });
  role.left.anthropic = [3, role.now];
  const edits: Configure[] = [
    {
      selection: on('anthropic'),
      crew: {
        name: 'Pair',
        members: [
          { role: 'builder', selection: on('anthropic') },
          { role: 'reviewer', selection: on('anthropic') },
        ],
      },
    },
    { usageStop: { family: 'anthropic', stop: { left: 2, action: 'pause' } } },
    { usageStop: { family: 'anthropic', role: 'reviewer', stop: { left: 5, action: 'pause' } } },
  ];
  // The crew editor sends the crew it read before the reviewer's stop came back.
  edits.push({ crew: edits[0].crew });
  for (const edit of edits) assert.equal(role.configure(edit), 'applied');
  assert.equal(role.send('Fix the rounding.'), 'applied');
  await role.until(() => role.turns()[0]?.state === 'done');
  assert.equal(role.send('Review it.', 'reviewer'), 'applied');
  await role.until(() => role.turns()[1]?.state === 'failed');
  await role.quiet();
  assert.deepEqual(
    role.turns().map((turn) => [turn.role, turn.state, turn.line]),
    [
      ['assistant', 'done', null],
      ['reviewer', 'failed', keptAt(3, 'the reviewer')],
    ],
  );
  assert.equal(role.requests('anthropic').length, 1);
  const named: ChatCrew = {
    name: 'Two',
    members: [
      {
        role: 'builder',
        name: 'Ada',
        selection: on('anthropic'),
        usageStops: [{ family: 'anthropic', left: 10, action: 'pause' }],
      },
    ],
    builders: [
      {
        name: 'Bo',
        selection: on('anthropic'),
        usageStops: [{ family: 'anthropic', left: 20, action: 'handoff' }],
      },
    ],
  };
  const scope = (builder?: string) =>
    stopFor(
      { crew: named, usageStops: [{ family: 'anthropic', left: 5, action: 'stop' }] },
      { role: 'assistant', slice: 1, ...(builder ? { builder } : {}) },
      'anthropic',
    )?.scope;
  assert.deepEqual([scope('Bo'), scope('Ada'), scope()], ['Bo', 'the builder', 'the builder']);

  // Slice 1 builds on Anthropic, past the stop. Slice 2 is hard, so the crew's fixer would build
  // it on OpenAI. Neither opens.
  const drain = stopThread(t, {
    openai: [split, reply('Never sent.')],
    anthropic: [reply('Never sent.')],
  });
  drain.left.anthropic = [3, drain.now];
  assert.equal(
    drain.configure({
      ...stopAt('stop'),
      crew: {
        ...planCrew,
        members: [...planCrew.members, { role: 'fixer', selection: on('openai') }],
      },
      flightMode: 'glide',
      permissionPolicy: 'allow-all',
    }),
    'applied',
  );
  assert.equal(drain.send('Split the work.', 'assistant', 'openai'), 'applied');
  await drain.until(() => ended(drain.thread().plan?.phase));
  await drain.settled();
  assert.deepEqual(
    [drain.lines().at(-1), drain.requests('anthropic').length, drain.requests('openai').length],
    [
      'Plan stopped: Anthropic is at 3% left, past the stop for this thread at 5% left. 2 slices have not run. Run them from the plan card.',
      0,
      1,
    ],
  );

  // The reviewer's stop at 60% left trips on a 50% left reading. The builder has no stop, so both
  // builds run, and both reviews wait.
  const review = stopThread(t, {
    openai: [planOf(2), reply('Never sent.')],
    anthropic: [built('one.mjs'), built('two.mjs'), reply('Never sent.')],
  });
  for (const edit of [
    {
      selection: on('anthropic'),
      crew: {
        ...planCrew,
        members: [...planCrew.members, { role: 'reviewer', selection: on('anthropic') }],
      },
      flightMode: 'glide',
      permissionPolicy: 'allow-all',
    },
    { usageStop: { family: 'anthropic', role: 'reviewer', stop: { left: 60, action: 'pause' } } },
  ] as Configure[])
    assert.equal(review.configure(edit), 'applied');
  assert.equal(review.send('Split the work.', 'assistant', 'openai'), 'applied');
  await review.until(() => ended(review.thread().plan?.phase));
  await review.settled();
  const reviewer = 'Anthropic is at 50% left, past the stop for the reviewer at 60% left.';
  assert.deepEqual(
    [review.requests('anthropic').length, review.lines().filter((line) => line.includes(reviewer))],
    [
      2,
      [
        `Slice 1 is held. ${reviewer}`,
        `Slice 2 is held. ${reviewer}`,
        `Plan paused: ${reviewer} 2 slices have not run. Run them from the plan card.`,
      ],
    ],
  );

  // Slice 1 waits on Anthropic's stop while slice 2 builds on OpenAI. Lowering the stop under the
  // reading opens it, whether the thread's stop moves or a new crew carries the builder's own.
  // A regression fails within seconds, well before the test's own timeout.
  const within = async (work: Promise<void>, what: string) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error(`${what} did not happen within 10 s.`)), 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const fixed: ChatCrew = {
    ...planCrew,
    members: [...planCrew.members, { role: 'fixer', selection: on('openai') }],
  };
  for (const [way, scope] of [
    ['thread', 'this thread'],
    ['crew', 'the builder'],
  ] as const) {
    const freed = stopThread(t, {
      openai: [split, [{ kind: 'wait' }], reply('Report.')],
      anthropic: [built('two.mjs')],
    });
    freed.left.anthropic = [3, freed.now];
    for (const edit of [
      {
        selection: on('anthropic'),
        crew: fixed,
        flightMode: 'glide',
        permissionPolicy: 'allow-all',
      },
      {
        usageStop: {
          family: 'anthropic',
          ...(way === 'crew' ? { role: 'builder' } : {}),
          stop: { left: 5, action: 'pause' },
        },
      },
    ] as Configure[])
      assert.equal(freed.configure(edit), 'applied', way);
    assert.equal(freed.send('Split the work.', 'assistant', 'openai'), 'applied');
    const held = `Slice 1 is held. Anthropic is at 3% left, past the stop for ${scope} at 5% left.`;
    await within(
      freed.until(() => freed.lines().includes(held)),
      `${way}: ${held}`,
    );
    assert.equal(freed.requests('anthropic').length, 0, way);
    const lowered = { family: 'anthropic', left: 2, action: 'pause' } as const;
    const edit: Configure =
      way === 'thread'
        ? { usageStop: { family: 'anthropic', stop: { left: 2, action: 'pause' } } }
        : {
            crew: {
              ...fixed,
              members: fixed.members.map((member) =>
                member.role === 'builder' ? { ...member, usageStops: [lowered] } : member,
              ),
            },
          };
    assert.equal(freed.configure(edit), 'applied', way);
    await within(
      freed.until(() =>
        freed.turns().some((turn) => turn.family === 'anthropic' && turn.state === 'done'),
      ),
      `${way}: the held slice building`,
    );
    assert.equal(freed.requests('anthropic').length, 1, way);
    assert.equal(freed.stopTurn(1), 'applied');
    await freed.settled();
  }

  // The builder's own stop at 2% left lets its turn run. The side question takes the
  // thread's stop, and its line says the running turn is not in the reading it judged.
  const side = stopThread(t, { anthropic: [[{ kind: 'wait' }], reply('Never sent.')] });
  side.left.anthropic = [3, side.now];
  for (const edit of [
    stopAt('pause'),
    { crew: { name: 'Solo', members: [{ role: 'builder', selection: on('anthropic') }] } },
    { usageStop: { family: 'anthropic', role: 'builder', stop: { left: 2, action: 'pause' } } },
  ] as Configure[])
    assert.equal(side.configure(edit), 'applied');
  assert.equal(side.send('Fix the rounding.'), 'applied');
  await side.until(() => side.turns()[0]?.state === 'running');
  assert.equal(side.ask('What does it do?'), 'applied');
  await side.until(() => side.turns()[1]?.state === 'failed');
  assert.equal(side.stopTurn(0), 'applied');
  await side.settled();
  await side.quiet();
  assert.deepEqual(
    [side.turns()[1], side.lines().filter((line) => line.startsWith('Paused'))],
    [
      {
        role: 'ask',
        family: 'anthropic',
        state: 'failed',
        line: `${keptAt(3)} The side question judged the newest reading after the last finished turn, so the turns still running on Anthropic are not in it.`,
      },
      [],
    ],
  );

  const billed = stopThread(t, { anthropic: [reply('Billed.')] });
  billed.left.anthropic = [3, billed.now];
  const connection: Connection = {
    connectionId: 'con_01KA0000000000000000000001',
    family: 'anthropic',
    backend: 'native-client',
    billingMode: 'api',
    profileId: 'anthropic-api',
    keepConnected: false,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'api',
    observedAt: billed.now,
  };
  billed.store.transaction(() => {
    billed.store.putConnection(connection, billed.now);
    billed.store.putConnectionAssignment(
      {
        taskId: billed.task.id,
        role: 'thread',
        family: connection.family,
        connectionId: connection.connectionId,
      },
      billed.now,
    );
  });
  assert.equal(billed.configure(stopAt('pause')), 'applied');
  assert.equal(billed.send('Fix the rounding.'), 'applied');
  await billed.until(() => billed.turns()[0]?.state === 'done');
  assert.equal(billed.requests('anthropic').length, 1);
});

// Claim: a stop is judged before a turn starts and never during one, so usage passes the line by
// one turn at most. The turn running when the reading drops below the line finishes as it would,
// and the next turn on that provider is kept back. In a plan the next slice's build does not
// open, and the plan ends paused once nothing else moves.
test('the turn that crosses the stop finishes, and no next turn starts on that provider', {
  timeout: 60000,
}, async (t) => {
  // The reading drops to 3% left once Anthropic has taken a turn.
  const drop = (request: ScriptedChatRequest, left: Left) => {
    if (request.selection.family === 'anthropic') left.anthropic = [3, left.anthropic[1]];
  };
  const run = stopThread(
    t,
    { anthropic: [reply('Done.'), reply('Never sent.')] },
    { started: drop },
  );
  assert.equal(run.configure(stopAt('pause')), 'applied');
  assert.equal(run.send('Fix the rounding.'), 'applied');
  assert.equal(run.send('Then the totals.'), 'applied');
  await run.until(() => run.lines().includes(PAUSED));
  await run.settled();
  assert.deepEqual(run.turns(), [
    { role: 'assistant', family: 'anthropic', state: 'done', line: null },
    { role: 'assistant', family: 'anthropic', state: 'failed', line: keptAt(3) },
  ]);
  assert.equal(run.requests('anthropic').length, 1);

  // Two slices build on Anthropic one after the other. The first crosses the line.
  const plan = stopThread(
    t,
    { openai: [planOf(2), reply('Report.')], anthropic: [built('one.mjs'), built('two.mjs')] },
    { started: drop },
  );
  assert.equal(
    plan.configure({
      ...stopAt('pause'),
      crew: planCrew,
      flightMode: 'glide',
      permissionPolicy: 'allow-all',
    }),
    'applied',
  );
  assert.equal(plan.send('Split the work.', 'assistant', 'openai'), 'applied');
  const paused =
    'Plan paused: Anthropic is at 3% left, past the stop for this thread at 5% left. 1 slice has not run. Run it from the plan card.';
  await plan.until(() => ended(plan.thread().plan?.phase));
  await plan.settled();
  assert.equal(plan.lines().at(-1), paused);
  assert.deepEqual(
    plan.turns().map((turn) => [turn.role, turn.family, turn.state]),
    [
      ['orchestrator', 'openai', 'done'],
      ['assistant', 'anthropic', 'done'],
    ],
  );
  assert.deepEqual([plan.requests('anthropic').length, plan.thread().plan?.phase], [1, 'stopped']);
});

// Claim: a turn under a stop judges only a reading observed after usage could have moved. It
// waits for the provider's first read since launch, then for the turns running there that were
// admitted before it, then for a reading observed after the last turn there ended, asking for a
// read on each tick. The thread says it waits once, as the first wait starts. What holds after the
// waits is what stands then: a stop the person raised or cleared meanwhile, and a sign-out, which
// ends the wait at once. A reading from before the last sign-out counts as none. A turn
// the stop kept back reached no provider, so its end moves nothing. With no such reading after
// every tick the turn is kept back and the thread pauses, whatever the stop's action: unknown
// never lets a turn through. A side question never waits for the turns running on its provider.
// A turn under a stop asks for a read while its permission card waits.
test('a turn under a stop waits for the first reading after launch and after the last turn', {
  timeout: 60000,
}, async (t) => {
  const launch = Promise.withResolvers<void>();
  const launched = stopThread(
    t,
    { anthropic: [reply('Done.')] },
    { deps: { launchRead: (family) => (family === 'anthropic' ? launch.promise : undefined) } },
  );
  assert.equal(launched.configure(stopAt('pause')), 'applied');
  assert.equal(launched.send('Fix the rounding.'), 'applied');
  // The turn waits on the read. Had it gone ahead, it would have finished first.
  const first = await Promise.race([
    launched.timer(STOP_READ_MS).then(() => 'waited'),
    launched.until(() => launched.turns()[0]?.state === 'done').then(() => 'ran'),
  ]);
  assert.deepEqual([first, launched.requests('anthropic').length], ['waited', 0]);
  launch.resolve();
  await launched.until(() => launched.turns()[0]?.state === 'done');
  assert.deepEqual(
    [launched.requests('anthropic').length, launched.lines()],
    [1, ["Waiting for Anthropic's usage reading before the next turn."]],
  );

  // While the turn waits for the launch read, the stop is raised above the 50% left reading,
  // cleared over a 3% left one, or the provider is signed out, which ends the wait at once. A
  // sign-out a second after the reading makes it a reading of the account before, so the turn
  // waits for a newer one.
  const changes = [
    ['raised', 50, { left: 60, action: 'pause' }],
    ['cleared', 3, null],
    ['signed out', 50, 'sign-out'],
    ['read before a sign-out', 50, 'floor'],
  ] as const;
  for (const [name, left, change] of changes) {
    const read = Promise.withResolvers<void>();
    let out = false;
    const run = stopThread(
      t,
      { anthropic: [reply('Done.')] },
      {
        deps: {
          launchRead: (family) => (family === 'anthropic' ? read.promise : undefined),
          signedOut: () => out,
        },
      },
    );
    run.left.anthropic = [left, run.now];
    const signOut = () => {
      run.clock.advance(1000);
      run.store.transaction(() => run.store.signedOutUsage('anthropic', run.clock.now()));
    };
    if (change === 'floor') signOut();
    assert.equal(run.configure(stopAt('pause')), 'applied');
    assert.equal(run.send('Fix the rounding.'), 'applied');
    await run.timer(STOP_READ_MS);
    if (change === 'sign-out') {
      signOut();
      out = true;
    } else if (change !== 'floor')
      assert.equal(run.configure({ usageStop: { family: 'anthropic', stop: change } }), 'applied');
    read.resolve();
    const next = await Promise.race([
      run.settled().then(() => 'ended'),
      run.timer(STOP_TICK_MS).then(() => 'waits'),
    ]);
    assert.equal(next, change === 'floor' ? 'waits' : 'ended', name);
    if (change === 'floor') {
      assert.equal(run.stopTurn(0), 'applied');
      await run.settled();
    }
    assert.deepEqual(
      [run.turns()[0]?.state, run.requests('anthropic').length],
      name === 'cleared' ? ['done', 1] : [change === 'floor' ? 'stopped' : 'failed', 0],
      name,
    );
    if (name === 'raised')
      assert.equal(
        run.turns()[0]?.line,
        'The turn did not start. Anthropic is at 50% left. The stop for this thread is at 60% left.',
      );
  }

  const asked: ChatFamily[] = [];
  const card = stopThread(
    t,
    { anthropic: [[{ kind: 'permission', requestId: 'p1', question: 'Write net.mjs?' }]] },
    {
      deps: {
        readUsage: (family) => {
          asked.push(family);
          return undefined;
        },
      },
    },
  );
  assert.equal(card.configure(stopAt('pause')), 'applied');
  assert.equal(card.send('Fix the rounding.'), 'applied');
  await card.until(() => card.turns()[0]?.state === 'waiting-permission');
  assert.deepEqual(asked, ['anthropic']);
  assert.equal(card.stopTurn(0), 'applied');
  await card.settled();

  // The reading was observed a minute before the first turn ended. The second turn says it waits,
  // asks for a read and starts once a newer reading lands.
  const reads: ChatFamily[] = [];
  const landed = Promise.withResolvers<void>();
  const after = stopThread(
    t,
    { anthropic: [reply('First.'), reply('Second.')] },
    {
      deps: {
        readUsage: (family) => {
          reads.push(family);
          return landed.promise;
        },
      },
    },
  );
  after.left.anthropic = [50, new Date(Date.parse(after.now) - 60_000).toISOString()];
  assert.equal(after.configure(stopAt('pause')), 'applied');
  assert.equal(after.send('Fix the rounding.'), 'applied');
  await after.until(() => after.turns()[0]?.state === 'done');
  assert.equal(after.send('Then the totals.'), 'applied');
  await after.timer(STOP_TICK_MS);
  assert.deepEqual([reads, after.requests('anthropic').length], [['anthropic'], 1]);
  after.left.anthropic = [48, after.clock.now()];
  landed.resolve();
  await after.until(() => after.turns()[1]?.state === 'done');
  assert.deepEqual([reads, after.requests('anthropic').length], [['anthropic'], 2]);
  assert.deepEqual(
    after.lines().filter((line) => line.startsWith('Waiting for')),
    ["Waiting for Anthropic's usage reading before the next turn."],
  );

  // A turn the stop kept back ended without reaching Anthropic. Once the stop is lowered, the
  // reading from a minute ago is current for the next turn, which starts with no wait.
  const kept = stopThread(t, { anthropic: [reply('Done.')] });
  kept.left.anthropic = [3, new Date(Date.parse(kept.now) - 60_000).toISOString()];
  assert.equal(kept.configure(stopAt('pause')), 'applied');
  assert.equal(kept.send('Fix the rounding.'), 'applied');
  await kept.until(() => kept.turns()[0]?.state === 'failed');
  await kept.settled();
  const lowered = {
    usageStop: { family: 'anthropic', stop: { left: 2, action: 'pause' } },
  } as const;
  assert.equal(kept.configure(lowered), 'applied');
  assert.equal(kept.send('Then the totals.'), 'applied');
  const next = await Promise.race([
    kept.timer(STOP_TICK_MS).then(() => 'waited'),
    kept.until(() => kept.turns()[1]?.state === 'done').then(() => 'ran'),
  ]);
  assert.deepEqual([next, kept.requests('anthropic').length], ['ran', 1]);

  // A side question goes at once beside the turn running on Anthropic and says nothing. A message
  // sent while a second question runs waits for it, says so, and starts once it ends.
  const side = stopThread(t, {
    anthropic: [[{ kind: 'wait' }], reply('Asked.'), [{ kind: 'wait' }], reply('Then.')],
  });
  assert.equal(side.configure(stopAt('pause')), 'applied');
  assert.equal(side.send('Fix the rounding.'), 'applied');
  await side.until(() => side.turns()[0]?.state === 'running');
  assert.equal(side.ask('What does it do?'), 'applied');
  await side.until(() => side.turns()[1]?.state === 'done');
  assert.deepEqual(side.lines(), []);
  assert.equal(side.stopTurn(0), 'applied');
  await side.until(() => side.turns()[0]?.state === 'stopped');
  assert.equal(side.ask('And the totals?'), 'applied');
  await side.until(() => side.turns()[2]?.state === 'running');
  assert.equal(side.send('Then the totals.'), 'applied');
  await side.until(() => side.lines().some((line) => line.startsWith('Waiting for')));
  await side.quiet();
  assert.deepEqual([side.requests('anthropic').length, side.turns()[3]?.state], [3, 'running']);
  assert.equal(side.stopTurn(2), 'applied');
  await side.until(() => side.turns()[3]?.state === 'done');
  assert.deepEqual(
    side.lines().filter((line) => line.startsWith('Waiting for')),
    ["Waiting for Anthropic's usage reading before the next turn."],
  );

  // The reading is twenty minutes old and no read brings a newer one: half of them do not run, and
  // half end at once with nothing, as a read inside its cooldown does. Each still takes its whole
  // tick. The stop's action is handoff and OpenAI could take the turn. The thread pauses all the same.
  const ticks: ChatFamily[] = [];
  const stale = stopThread(
    t,
    { anthropic: [reply('Never sent.')], openai: [reply('Never sent.')] },
    {
      deps: {
        readUsage: (family) => {
          ticks.push(family);
          return ticks.length % 2 ? Promise.resolve() : undefined;
        },
      },
    },
  );
  stale.left.anthropic = [50, new Date(Date.parse(stale.now) - 20 * 60_000).toISOString()];
  assert.equal(stale.configure(stopAt('handoff')), 'applied');
  assert.equal(stale.send('Fix the rounding.'), 'applied');
  assert.equal(stale.send('Then the totals.'), 'applied');
  for (let tick = 1; tick <= STOP_READ_MS / STOP_TICK_MS; tick++) {
    const over = await stale.timer(STOP_TICK_MS);
    await stale.quiet();
    assert.equal(ticks.length, tick);
    over();
  }
  await stale.until(() => stale.turns()[0]?.state === 'failed');
  await stale.settled();
  assert.deepEqual(stale.turns(), [
    {
      role: 'assistant',
      family: 'anthropic',
      state: 'failed',
      line: 'The turn did not start. CrewKite has no current usage reading for Anthropic, and the stop for this thread at 5% left waits for one.',
    },
  ]);
  assert.deepEqual(
    [
      ticks.length,
      stale.requests('anthropic').length,
      stale.requests('openai').length,
      stale.thread().queuePaused,
      stale.lines().filter((line) => line.startsWith('Waiting for') || line.startsWith('Paused')),
    ],
    [8, 0, 0, true, ["Waiting for Anthropic's usage reading before the next turn.", PAUSED]],
  );
});

// Claim: a provider that reaches its limit in the middle of a slice's step is past any stop set on
// it, whatever its last reading says (ADR 0089). Pause holds the step and the plan pauses. Stop
// ends the plan. Hand off moves the step, with automatic handoff off, onto the copy as the limit
// left it, and a taker past its own stop is passed over, so the plan pauses there too. A step
// never moves while its slice's base moved outside the plan.
test('a limit in the middle of a step acts as the stop on its provider says', {
  timeout: 60000,
}, async (t) => {
  const past = 'Anthropic reached its usage limit, past the stop for this thread at 5% left.';
  const rest = '1 slice has not run. Run it from the plan card.';
  const none = 'No other provider can take this step.';
  const moved = 'The project moved since slice 1 was planned.';
  const rows: {
    name: string;
    stop?: 'pause' | 'handoff' | 'stop';
    auto: boolean;
    openai?: number;
    moved?: true;
    last: string | RegExp;
  }[] = [
    { name: 'pause', stop: 'pause', auto: true, last: `Plan paused: ${past} ${rest}` },
    { name: 'stop', stop: 'stop', auto: true, last: `Plan stopped: ${past} ${rest}` },
    { name: 'hand off', stop: 'handoff', auto: false, last: /^Crew finished: 1 slice/ },
    {
      name: 'hand off with no taker',
      stop: 'handoff',
      auto: false,
      openai: 70,
      last: `Plan paused: ${past} ${none} ${rest}`,
    },
    {
      name: 'no stop, and the base moved',
      auto: true,
      moved: true,
      last: `Plan stopped: slice 1 reached a usage limit. ${moved}`,
    },
  ];
  for (const row of rows)
    await t.test(row.name, async (t) => {
      const run = stopThread(
        t,
        {
          openai: [planOf(1), built('two.mjs'), reply('Findings: 0')],
          anthropic: [cut('one.mjs')],
        },
        row.moved ? { deps: { sliceBaseMoved: () => moved } } : {},
      );
      for (const edit of [
        {
          selection: on('anthropic'),
          crew: planCrew,
          flightMode: 'glide',
          permissionPolicy: 'allow-all',
        },
        { autoHandoff: row.auto },
        ...(row.stop
          ? [{ usageStop: { family: 'anthropic', stop: { left: 5, action: row.stop } } } as const]
          : []),
        ...(row.openai
          ? [
              {
                usageStop: { family: 'openai', stop: { left: row.openai, action: 'pause' } },
              } as const,
            ]
          : []),
      ] as Configure[])
        assert.equal(run.configure(edit), 'applied');
      // OpenAI plans on a reading above its stop and has fallen past it when the step would move.
      if (row.openai) run.left.openai = [80, run.now];
      assert.equal(run.send('Split the work.', 'assistant', 'openai'), 'applied');
      await run.until(() => run.turns()[1]?.state === 'running');
      if (row.openai) run.left.openai = [60, run.now];
      await run.until(() => ended(run.thread().plan?.phase));
      await run.settled();
      const lines = run.lines();
      if (typeof row.last === 'string') assert.equal(lines.at(-1), row.last);
      else assert.match(lines.at(-1) ?? '', row.last);
      const crossed = row.name === 'hand off';
      assert.deepEqual(
        lines.filter((line) => line.startsWith('Slice 1 continued')),
        crossed ? ['Slice 1 continued on OpenAI from Anthropic. Reason: usage limit reached.'] : [],
      );
      assert.equal(run.requests('anthropic').length, 1);
      assert.equal(run.requests('openai').length, crossed ? 3 : 1);
      if (crossed) assert(run.requests('openai')[1]?.prompt.includes('> one.mjs'));
    });
});

// Claim: a stop's handoff never settles or repeats a write that has no settled result. It names
// each such write in the thread and tells the next provider not to start it again. It never moves
// work onto a provider past the stop the moved turn would run under there, never a second time
// for one message, and never back onto a provider a plan's stop already holds: each of those
// pauses with the reason. A slice kept back as its turn starts already said why, so it writes no
// held line. A plan slice never moves onto a provider busy with another turn: it
// waits there in its lane. A plan slice moves only while the base it was planned on holds, and
// otherwise the plan pauses with the reason. The open writes come from the effect ledger (ADR
// 0064). The slice that moves runs the plan's own record check (ADR 0066); the one held back
// takes a stubbed answer, since moving a thread's base mid-plan needs a second writer.
test('a stop handoff names open writes, never moves work onto a provider past its stop, and moves a slice only while its base holds', {
  timeout: 60000,
}, async (t) => {
  const moved = stopThread(t, { anthropic: [reply('Never sent.')], openai: [reply('Answered.')] });
  moved.left.anthropic = [3, moved.now];
  moved.openPush();
  assert.equal(moved.configure(stopAt('handoff')), 'applied');
  assert.equal(moved.send('Fix the rounding.'), 'applied');
  await moved.until(() => moved.turns()[1]?.state === 'done');
  const lines = moved.lines();
  const handed = lines.indexOf(MOVED);
  assert.deepEqual(lines.slice(handed, handed + 2), [
    MOVED,
    'Writes with no settled result: push. Check them in Changes.',
  ]);
  const packet = moved.requests('openai')[0]?.prompt ?? '';
  assert(
    packet.startsWith(
      'This thread moved from Anthropic to OpenAI. Reason: the stop for Anthropic at 5% left.',
    ),
    packet,
  );
  assert(packet.includes('Do not start them again: push.'), packet);
  // The write stays as it was, for the person to check.
  assert.deepEqual(
    moved.ledger.openOf('push', moved.task.id).map((row) => row.state),
    ['unresolved'],
  );

  // OpenAI is past its own stop, so nothing takes the message.
  const past = stopThread(t, { anthropic: [reply('Never sent.')], openai: [reply('Never sent.')] });
  past.left.anthropic = [3, past.now];
  past.left.openai = [40, past.now];
  assert.equal(past.configure(stopAt('handoff')), 'applied');
  const openaiStop = (left: number, action: 'pause' | 'handoff') =>
    ({ usageStop: { family: 'openai', stop: { left, action } } }) as const;
  assert.equal(past.configure(openaiStop(50, 'pause')), 'applied');
  assert.equal(past.send('Fix the rounding.'), 'applied');
  await past.until(() => past.lines().includes(NO_TAKER));
  await past.settled();
  assert.equal(past.requests('openai').length, 0);

  // OpenAI reads above its stop when the move picks it and at its stop when its turn starts. The
  // message has moved once, so it stays.
  const twice = stopThread(
    t,
    { anthropic: [reply('Never sent.')], openai: [reply('Never sent.')] },
    {
      deps: {
        launchRead: (family) => {
          if (family === 'openai') twice.left.openai = [3, twice.now];
          return undefined;
        },
      },
    },
  );
  twice.left.anthropic = [3, twice.now];
  assert.equal(twice.configure(stopAt('handoff')), 'applied');
  assert.equal(twice.configure(openaiStop(5, 'handoff')), 'applied');
  assert.equal(twice.send('Fix the rounding.'), 'applied');
  const once = 'Paused. A stop already moved this message once. Pick a provider to continue.';
  await twice.until(() => twice.lines().includes(once));
  await twice.settled();
  assert.deepEqual(
    [twice.lines().filter((line) => line === MOVED).length, twice.requests('openai').length],
    [1, 0],
  );

  // A plan slice on Anthropic meets the same stop. The base check answers for slice 1: a stub
  // refuses it, and the plan's own record lets it move.
  const asked: number[] = [];
  const planned = (base?: string) => {
    const run = stopThread(
      t,
      {
        openai: [planOf(1), built('one.mjs'), reply('Findings: 0')],
        anthropic: [reply('Never sent.')],
      },
      base === undefined
        ? {}
        : {
            deps: {
              sliceBaseMoved: (_taskId, slice) => {
                asked.push(slice);
                return base;
              },
            },
          },
    );
    run.left.anthropic = [3, run.now];
    run.openPush();
    assert.equal(
      run.configure({
        ...stopAt('handoff'),
        crew: planCrew,
        flightMode: 'glide',
        permissionPolicy: 'allow-all',
      }),
      'applied',
    );
    assert.equal(run.send('Split the work.', 'assistant', 'openai'), 'applied');
    return run;
  };
  const held = planned('The project moved since slice 1 was planned.');
  await held.until(() => ended(held.thread().plan?.phase));
  await held.settled();
  assert.equal(
    held.lines().at(-1),
    'Plan paused: Anthropic is at 3% left, past the stop for this thread at 5% left. The project moved since slice 1 was planned. 1 slice has not run. Run it from the plan card.',
  );
  assert.deepEqual(
    [held.requests('anthropic').length, held.requests('openai').length, asked],
    [0, 1, [1]],
  );

  const going = planned();
  await going.until(() => ended(going.thread().plan?.phase));
  await going.settled();
  assert(
    going
      .lines()
      .includes(
        'Slice 1 continued on OpenAI from Anthropic. Reason: the stop for Anthropic at 5% left. Writes with no settled result: push. Check them in Changes.',
      ),
    going.lines().join('\n'),
  );
  assert.deepEqual(
    going.turns().map((turn) => [turn.role, turn.family, turn.state]),
    [
      ['orchestrator', 'openai', 'done'],
      ['assistant', 'openai', 'done'],
      ['reviewer', 'openai', 'done'],
    ],
  );
  assert.equal(going.thread().plan?.phase, 'finished');
  assert.equal(going.requests('anthropic').length, 0);

  // A slice moves to OpenAI, whose reading is older than the plan's last turn there, and no read
  // brings a newer one. Its turn is kept back, the plan holds OpenAI, and nothing takes the slice
  // back from Anthropic, so the plan pauses after one move.
  let orchestrated = false;
  const unread = stopThread(
    t,
    { openai: [planOf(1), reply('Never sent.')], anthropic: [reply('Never sent.')] },
    {
      started: (request, left) => {
        if (request.selection.family !== 'openai' || orchestrated) return;
        orchestrated = true;
        left.openai = [60, new Date(Date.parse(left.openai[1]) - 60_000).toISOString()];
      },
      deps: { readUsage: () => undefined },
    },
  );
  unread.left.anthropic = [3, unread.now];
  const glide = {
    ...stopAt('handoff'),
    crew: planCrew,
    flightMode: 'glide',
    permissionPolicy: 'allow-all',
  } as const;
  assert.equal(unread.configure(glide), 'applied');
  assert.equal(unread.configure(openaiStop(5, 'handoff')), 'applied');
  assert.equal(unread.send('Split the work.', 'assistant', 'openai'), 'applied');
  for (let tick = 0; tick < STOP_READ_MS / STOP_TICK_MS; tick++)
    (await unread.timer(STOP_TICK_MS))();
  await unread.until(() => ended(unread.thread().plan?.phase));
  await unread.settled();
  assert.deepEqual(
    [
      unread.lines().filter((line) => line.startsWith('Slice 1 continued')).length,
      unread.lines().filter((line) => line.startsWith('Slice 1 is held')).length,
      unread.lines().at(-1),
      unread.requests('anthropic').length,
      unread.requests('openai').length,
    ],
    [
      1,
      0,
      'Plan paused: CrewKite has no current usage reading for OpenAI, and the stop for this thread at 5% left waits for one. 1 slice has not run. Run it from the plan card.',
      0,
      1,
    ],
  );

  // A read-only slice runs as a side question, and it is the builder's turn all the same. The
  // builder's stop on OpenAI is already passed, so the move skips OpenAI and the plan pauses.
  const reading = stopThread(t, {
    openai: [
      reply(
        `\`\`\`json plan\n${JSON.stringify({
          planId: 'p1',
          goal: 'Read it.',
          slices: [
            {
              id: 1,
              title: 'Part 1',
              brief: 'Read part 1.',
              files: [],
              depends: [],
              difficulty: 'medium',
              readOnly: true,
            },
          ],
        })}\n\`\`\``,
      ),
      reply('Never sent.'),
    ],
    anthropic: [reply('Never sent.')],
  });
  reading.left.anthropic = [3, reading.now];
  reading.left.openai = [40, reading.now];
  const builderStop = (family: 'anthropic' | 'openai', left: number) =>
    ({ usageStop: { family, role: 'builder', stop: { left, action: 'handoff' } } }) as const;
  for (const edit of [
    { ...glide, usageStop: undefined },
    builderStop('anthropic', 5),
    builderStop('openai', 50),
  ])
    assert.equal(reading.configure(edit), 'applied');
  assert.equal(reading.send('Split the work.', 'assistant', 'openai'), 'applied');
  await reading.until(() => ended(reading.thread().plan?.phase));
  await reading.settled();
  assert.deepEqual(
    [reading.lines().at(-1), reading.requests('anthropic').length, reading.turns().length],
    [
      'Plan paused: Anthropic is at 3% left, past the stop for the builder at 5% left. No other provider can take this step. 1 slice has not run. Run it from the plan card.',
      0,
      1,
    ],
  );

  // Slice 2 would move to OpenAI while slice 1, a hard one, builds there. It waits and says
  // nothing yet.
  const busy = stopThread(t, {
    openai: [planOf(2, ['hard', 'medium']), [{ kind: 'wait' }]],
    anthropic: [reply('Never sent.')],
  });
  busy.left.anthropic = [3, busy.now];
  assert.equal(
    busy.configure({
      ...glide,
      crew: {
        ...planCrew,
        members: [...planCrew.members, { role: 'fixer', selection: on('openai') }],
      },
    }),
    'applied',
  );
  assert.equal(busy.send('Split the work.', 'assistant', 'openai'), 'applied');
  await busy.until(() => busy.turns()[1]?.state === 'running');
  await busy.quiet();
  assert.deepEqual(
    [busy.lines(), busy.requests('anthropic').length, busy.turns().length],
    [['Slice 1 started on OpenAI (openai-model).'], 0, 2],
  );
  assert.equal(busy.stopTurn(1), 'applied');
  await busy.settled();
});

// Claim: the turns of a send are recorded under the key the send's forecast asks for, so a
// forecast reads its own history. A thread with no crew runs one turn, and its flight mode is in
// the key.
test('a send is recorded under the key its forecast asks for', { timeout: 60000 }, async (t) => {
  const asked: UsageKey[] = [];
  let log: TurnUsageLog | undefined;
  const run = stopThread(
    t,
    { anthropic: [reply('Done.')], openai: [reply('The shop handles discounts.')] },
    {
      deps: {
        turnUsage: {
          opened: (...args) => log?.opened(...args),
          settled: (turnId) => log?.settled(turnId),
          samples: (key) => {
            asked.push(key);
            return log?.samples(key) ?? { samples: [], window: null };
          },
          rate: (family, model) => log?.rate(family, model) ?? { rate: null, window: null },
        },
      },
    },
  );
  log = new TurnUsageLog({ store: run.store, now: run.clock.now });
  assert.equal(run.configure({ selection: on('anthropic') }), 'applied');
  assert.equal(run.send('Fix the rounding.'), 'applied');
  await run.until(() => run.turns()[0]?.state === 'done');
  await run.settled();
  run.forecast();
  const records = () =>
    run.store.db
      .prepare(
        'SELECT family, model, effort, graph_kind AS graph, flight, unit FROM turn_usage ORDER BY rowid',
      )
      .all()
      .map((row) => ({ ...row }));
  const recorded = records();
  assert.deepEqual(recorded, [
    {
      family: 'anthropic',
      model: 'anthropic-model',
      effort: 'default',
      graph: 'turn',
      flight: 'manual',
      unit: 'send',
    },
  ]);
  assert.deepEqual(asked, recorded);

  const stop = { left: 8, action: 'pause' } as const;
  assert.equal(
    run.configure({
      crew: planCrew,
      flightMode: 'glide',
      usageStop: { family: 'openai', role: 'orchestrator', stop },
    }),
    'applied',
  );
  const forecast = run.forecast(on('anthropic'));
  assert.equal(run.send('What does this project do?'), 'applied');
  await run.until(() => run.turns()[1]?.state === 'done');
  await run.settled();
  assert.deepEqual(
    run.turns().map((turn) => turn.family),
    ['anthropic', 'openai'],
  );
  assert.deepEqual(
    forecast?.entries.map((entry) => [entry.family, entry.stop]),
    [['openai', { family: 'openai', ...stop }]],
  );
  const turns = records();
  assert.equal(turns[1].unit, 'send');
  assert.deepEqual(asked, turns);
});
