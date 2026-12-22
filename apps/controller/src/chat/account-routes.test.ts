import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AccountSet,
  ChatCatalogRead,
  ChatCredits,
  ChatFamily,
  ChatModelSelection,
  ChatTurn,
  CommandResult,
  Connection,
  ConnectionUsageWindow,
  Event,
  Project,
  Task,
} from '@crewkite/contracts';
import { threadCatalog } from '@crewkite/contracts';
import { createDemoFixtures, createTestClock, createTestIds } from '@crewkite/testkit';
import {
  type ChatScriptStep,
  createScriptedChatAdapter,
  type ScriptedChatRequest,
} from '@crewkite/testkit/chat-adapter';
import { createSyntheticRepository } from '@crewkite/testkit/repository';
import { ArtifactFiles } from '../artifacts/index.ts';
import { RemoteEffects } from '../github/effects.ts';
import { setup as controllerSetup, installedTools } from '../store/controller-fixture.ts';
import { Store } from '../store/index.ts';
import { accountsRan, reachesSibling } from './account-routes.ts';
import { type ChatAdapter, type ChatTurnRequest, chatFailure } from './adapter.ts';
import { ChatService } from './service.ts';

// The rules of ADR 0075 that live in the controller: one account per provider in a thread's view,
// one turn per route, no automatic move onto the sibling of an account the thread ran on, and
// the set pause with its two commands. Every thread here runs scripted clients on a real store.

const OPENAI_2 = 'con_01KA0000000000000000000001';
const ANTHROPIC_2 = 'con_01KA0000000000000000000002';
const API_ANTHROPIC = 'con_01KA0000000000000000000003';
const PATH = process.env.PATH;
const NOW = createTestClock().now();
const inHours = (count: number) => new Date(Date.parse(NOW) + count * 3_600_000).toISOString();
const utc = (iso: string) => iso.slice(0, 16).replace('T', ' ');

const on = (family: ChatFamily): ChatModelSelection => ({
  family,
  model: `${family}-model`,
  effort: 'default',
});
const reply = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
const limit = (resetsAt: string | null) =>
  chatFailure({ stage: 'stream', kind: 'usage-limit', message: 'The limit is reached.', resetsAt });

/** A catalog entry with one weekly window. A null percent is a family with no reading. */
function entry(
  family: ChatFamily,
  percent: number | null,
  resetsAt: string | null = null,
  creditSpending?: boolean,
): ChatCatalogRead['families'][number] {
  return {
    family,
    connected: true,
    reason: null,
    models: [
      { model: `${family}-model`, label: family, efforts: ['default'], defaultEffort: 'default' },
    ],
    defaultModel: `${family}-model`,
    remaining: [{ windowId: 'weekly', label: 'weekly', percent, resetsAt, observedAt: NOW }],
    accepts: null,
    ...(creditSpending === undefined ? {} : { creditSpending }),
  };
}

/** A weekly reading of a second account, observed at the test clock's start. */
const weekly = (
  percent: number | null,
  resetsAt: string | null = null,
): ConnectionUsageWindow[] => [
  {
    windowId: 'weekly',
    label: 'weekly',
    percent,
    resetsAt,
    observedAt: NOW,
  },
];

function connection(
  connectionId: string,
  family: 'openai' | 'anthropic',
  billingMode: 'subscription' | 'api',
  change: Partial<Connection> = {},
): Connection {
  return {
    connectionId,
    family,
    backend: 'native-client',
    billingMode,
    profileId: `${family}-${billingMode === 'api' ? 'api' : 'two'}`,
    keepConnected: billingMode === 'subscription',
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: billingMode,
    observedAt: NOW,
    ...change,
  };
}

/** A scripted client that keeps each full request and runs a connection's mode. */
function client(family: ChatFamily, turns: ChatScriptStep[][]) {
  const scripted = createScriptedChatAdapter({ family, turns });
  const seen: ChatTurnRequest[] = [];
  const adapter: ChatAdapter = {
    family,
    connectionModes: ['subscription', 'api'],
    startTurn: (request, emit) => {
      seen.push(request);
      return scripted.startTurn(request as unknown as ScriptedChatRequest, emit);
    },
  };
  return { adapter, seen };
}

type Setup = {
  families: ChatCatalogRead['families'];
  clients: Partial<Record<ChatFamily, ChatScriptStep[][]>>;
  autoHandoff?: boolean;
  /** Second accounts, each with its own reading. */
  accounts?: [Connection, ConnectionUsageWindow[]][];
  /** Waits the service starts, handed to the test to run. */
  timers?: { work: () => void; ms: number }[];
};

/**
 * One home with one project, one thread and a chat service over scripted clients. The catalog is
 * the one the test hands in, which a test edits to move a reading.
 */
function home(t: TestContext, setup: Setup) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ck-account-routes-'));
  process.env.PATH = PATH;
  process.env.PATH = installedTools(directory, 'git');
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(directory, { recursive: true, force: true });
  });
  const clock = createTestClock();
  const ids = createTestIds(clock.now());
  const fixtures = createDemoFixtures(clock.now());
  const root = createSyntheticRepository(join(directory, 'demo-shop')).directory;
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => store.close());
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  const project: Project = { id: fixtures.task.projectId, name: 'demo-shop', revision: 0 };
  const taskId = fixtures.task.id;
  store.transaction(() => {
    store.put('project', project.id, 0, project);
    store.put('task', taskId, 0, fixtures.task);
    for (const [account, windows] of setup.accounts ?? []) {
      store.putConnection(account, clock.now());
      if (windows.length) store.putConnectionUsage(account.connectionId, windows, clock.now());
    }
  });
  const clients = new Map(
    (Object.entries(setup.clients) as [ChatFamily, ChatScriptStep[][]][]).map(([family, turns]) => [
      family,
      client(family, turns),
    ]),
  );
  const families = setup.families;
  const service = new ChatService({
    store,
    artifacts: new ArtifactFiles(join(directory, 'artifacts')),
    home: directory,
    now: clock.now,
    id: (prefix) => (prefix === 'trn' ? `trn_${ids('msg').slice(4)}` : ids(prefix)),
    emit: (type, id, revision, payload) =>
      store.append({
        protocol: 1,
        id: ids('evt'),
        at: clock.now(),
        taskId: id,
        revision,
        type,
        payload,
      }),
    adapters: new Map([...clients].map(([family, value]) => [family, value.adapter])),
    resolveEnvironment: () => ({}),
    projectPath: () => root,
    resolveSelection: (_taskId, value) => value ?? null,
    catalog: () => ({
      families,
      // The scripted second client lists the same model in its own home.
      openAiAccount2: setup.accounts?.some(([account]) => account.connectionId === OPENAI_2)
        ? {
            connectionId: OPENAI_2,
            models: entry('openai', null).models,
            defaultModel: 'openai-model',
            accepts: null,
          }
        : undefined,
    }),
    ...(setup.timers
      ? {
          schedule: (work: () => void, ms: number) => {
            const timer = { work, ms };
            setup.timers?.push(timer);
            return () => {};
          },
        }
      : {}),
    remoteEffects: new RemoteEffects({
      store,
      home: directory,
      now: clock.now,
      id: () => ids('rfx'),
      projectPath: () => root,
      sshHost: (alias) => alias,
    }),
  });
  t.after(() => service.close());
  const act = (work: (effects: (() => void)[]) => CommandResult) => {
    const effects: (() => void)[] = [];
    const result = store.transaction(() => work(effects));
    for (const effect of effects) effect();
    return result;
  };
  if (setup.autoHandoff !== undefined)
    act((effects) =>
      service.configure({ taskId, autoHandoff: setup.autoHandoff as boolean }, effects),
    );
  const read = () => service.readThread({ taskId, limit: 100 });
  const send = (text: string, selection: ChatModelSelection | null = null, id = taskId) =>
    act((effects) =>
      service.sendMessage(
        {
          taskId: id,
          text,
          role: 'assistant',
          attachments: [],
          files: [],
          ...(selection ? { selection } : {}),
        },
        effects,
      ),
    );
  const until = (check: () => boolean) =>
    new Promise<void>((resolve) => {
      if (check()) return resolve();
      const stop = store.subscribe((_event: Event) => {
        if (!check()) return;
        stop();
        resolve();
      });
    });
  /** Resolves once the thread holds `count` turns and none of them is open. */
  const settled = (count: number) =>
    until(() => {
      const rows = store.db
        .prepare("SELECT json_extract(body,'$.state') AS state FROM chat_turns WHERE task_id=?")
        .all(taskId);
      return (
        rows.length >= count &&
        rows.every(
          (row) => !['queued', 'running', 'waiting-permission'].includes(row.state as string),
        )
      );
    });
  const turns = () =>
    read().turns.map((turn) => [turn.state, turn.selection.family, turn.connectionId ?? null]);
  const assign = (set: AccountSet) =>
    act(() => service.assignSet({ taskId, set, consent: 'explicit' }));
  const assignment = (family: 'openai' | 'anthropic', connectionId: string) =>
    store.transaction(() =>
      store.putConnectionAssignment({ taskId, role: 'thread', family, connectionId }, clock.now()),
    );
  return {
    store,
    service,
    clock,
    taskId,
    families,
    clients,
    act,
    read,
    send,
    settled,
    turns,
    assign,
    assignment,
    until,
    ids,
    root,
    fixtures,
  };
}

// Claim: a thread's view holds one account per provider. A second account brings its own windows
// and credit switch and nothing from the first sign-in, an account with no reading reads as
// unknown and never as full, and an API connection never reaches an entry.
test('a thread sees one account per provider, and an API connection reaches no entry', () => {
  const now = Date.parse(NOW);
  const base: ChatCatalogRead = {
    families: [
      entry('openai', 90, null, true),
      entry('anthropic', 60, null, true),
      entry('google', 40),
    ],
  };
  const read = (route: Record<string, Connection | null>, usage: ConnectionUsageWindow[]) =>
    threadCatalog(
      base,
      (family) => route[family] ?? null,
      [
        { connectionId: OPENAI_2, windows: usage, readAt: NOW },
        { connectionId: ANTHROPIC_2, windows: [], readAt: null },
      ],
      now,
    );
  const two = connection(OPENAI_2, 'openai', 'subscription', { creditSpending: false });
  const other = connection(ANTHROPIC_2, 'anthropic', 'subscription');
  const api = connection(API_ANTHROPIC, 'anthropic', 'api', { creditSpending: true });

  const view = read({ openai: two, anthropic: other }, weekly(35));
  assert.deepEqual(
    view.families.map((value) => value.family),
    ['openai', 'anthropic', 'google'],
  );
  const [openai, anthropic] = view.families;
  assert.deepEqual(
    openai.remaining.map((window) => window.percent),
    [35],
  );
  // Account 2 keeps its own switch: the first sign-in's switch is on, this one is off.
  assert.equal(openai.creditSpending, false);
  assert.equal(openai.credits, null);
  // No reading is no windows, which reads as unknown.
  assert.deepEqual(anthropic.remaining, []);
  assert.equal(anthropic.creditSpending, false);
  // A reading from before its reset says nothing about now.
  const stale = read({ openai: two }, [{ ...weekly(35)[0], resetsAt: NOW }]);
  assert.equal(stale.families[0].remaining[0].percent, null);

  // The route's own readiness decides whether the family is connected for the thread. A signed-out
  // first sign-in does not hide a ready account 2, and an account that cannot run ranks nowhere.
  const signedOut: ChatCatalogRead = {
    families: [
      { ...entry('openai', 90), connected: false, reason: 'connect-required', defaultModel: null },
    ],
  };
  const unread = threadCatalog(signedOut, () => two, [], now).families[0];
  assert.deepEqual([unread.models, unread.defaultModel, unread.accepts], [[], null, null]);
  signedOut.openAiAccount2 = {
    connectionId: OPENAI_2,
    models: entry('openai', 25).models,
    defaultModel: 'openai-model',
    accepts: ['image/*'],
  };
  const readyTwo = threadCatalog(signedOut, () => two, [], now).families[0];
  assert.deepEqual(readyTwo.accepts, ['image/*']);
  assert.deepEqual(
    [readyTwo.connected, readyTwo.reason, readyTwo.defaultModel],
    [true, null, 'openai-model'],
  );
  const idle = connection(OPENAI_2, 'openai', 'subscription', { readiness: 'needs-attention' });
  const idleTwo = threadCatalog(base, () => idle, [], now).families[0];
  assert.deepEqual(
    [idleTwo.connected, idleTwo.reason, idleTwo.defaultModel],
    [false, 'account-not-ready', null],
  );

  // The first sign-in and an API connection leave the entries as the catalog had them.
  const primary = read({}, weekly(35));
  assert.deepEqual(primary, base);
  const withApi = read({ anthropic: api }, weekly(35));
  assert.deepEqual(withApi, base);
});

// Claim: a second account brings its own credit reading, read the way the first sign-in's is. The
// credits belong to the codex bucket, else the first bucket stored. A reached limit lifts at the
// latest reset among that bucket's windows at zero, and stands until the next reading when none of
// them names a reset. A window at zero in another bucket lifts nothing.
test('a second account reads its own credits, and a reached limit lifts at its bucket reset', () => {
  const credits = (limitReached: boolean): ChatCredits => ({
    state: 'none',
    balance: '0',
    limitReached,
    observedAt: NOW,
  });
  const window = (windowId: string, percent: number, resetsAt: string | null) => ({
    ...weekly(percent, resetsAt)[0],
    windowId,
  });
  const rows: [string, ChatCredits | undefined, ConnectionUsageWindow[], ChatCredits | null][] = [
    ['no credit reading', undefined, [window('codex:primary', 40, null)], null],
    ['not reached', credits(false), [window('codex:primary', 40, null)], credits(false)],
    ['reset ahead', credits(true), [window('codex:primary', 0, inHours(2))], credits(true)],
    ['reset passed', credits(true), [window('codex:primary', 0, inHours(-1))], credits(false)],
    [
      'latest reset ahead',
      credits(true),
      [window('codex:primary', 0, inHours(-1)), window('codex:secondary', 0, inHours(2))],
      credits(true),
    ],
    [
      'zero window names no reset',
      credits(true),
      [window('codex:primary', 0, null)],
      credits(true),
    ],
    [
      'zero window in another bucket',
      credits(true),
      [window('codex:primary', 40, inHours(-1)), window('spark:primary', 0, inHours(-1))],
      credits(true),
    ],
    [
      'no codex bucket, the first one counts',
      credits(true),
      [window('alpha:primary', 0, inHours(-1)), window('beta:primary', 0, inHours(2))],
      credits(false),
    ],
  ];
  const two = connection(OPENAI_2, 'openai', 'subscription');
  for (const [name, stored, windows, expected] of rows) {
    const view = threadCatalog(
      { families: [entry('openai', 90)] },
      () => two,
      [{ connectionId: OPENAI_2, windows, readAt: NOW, ...(stored ? { credits: stored } : {}) }],
      Date.parse(NOW),
    );
    assert.deepEqual(view.families[0].credits, expected, name);
  }
});

// Claim: the credit gate reads the account the thread resolves. Account 2's stored credit reading
// says its allowance is used up and its own switch is off. A thread on set 1 runs on the first
// sign-in as if account 2 had no reading, and the same thread on set 2 is moved off OpenAI by the
// gate, onto the provider the ranking picks next.
test('the credit gate reads account 2 credits for a thread on set 2 and not on set 1', {
  timeout: 30000,
}, async (t) => {
  const run = home(t, {
    families: [entry('openai', 99, null, false), entry('anthropic', 80, null, false)],
    clients: { openai: [reply('On account 1.')], anthropic: [reply('On Anthropic.')] },
    accounts: [[connection(OPENAI_2, 'openai', 'subscription', { creditSpending: false }), []]],
  });
  run.store.transaction(() =>
    run.store.putConnectionUsage(OPENAI_2, weekly(60), NOW, {
      state: 'none',
      balance: '0',
      limitReached: true,
      observedAt: NOW,
    }),
  );
  const first = run.settled(1);
  run.send('First.', on('openai'));
  await first;
  run.clock.advance(1000);
  assert.equal(run.assign(2).outcome, 'applied');
  run.clock.advance(1000);
  const second = run.settled(2);
  run.send('Second.', on('openai'));
  await second;
  assert.deepEqual(run.turns(), [
    ['done', 'openai', null],
    ['done', 'anthropic', null],
  ]);
  assert.ok(
    run
      .read()
      .messages.some((message) => message.text.startsWith('Continued on Anthropic from OpenAI.')),
  );
});

// Claim: the record of accounts a thread ran on holds each subscription account once, counts
// only turns since the person chose the set, and never counts an API connection. A move onto
// another subscription account of the same provider reaches a sibling, and nothing else does.
test('the sibling guard compares subscription accounts of one provider and nothing else', () => {
  const turn = (family: ChatFamily, startedAt: string, connectionId?: string, api = false) =>
    ({
      selection: { family },
      startedAt,
      ...(connectionId ? { connectionId } : {}),
      ...(api ? { spend: { reported: null, estimated: null, unreportedTurns: 1 } } : {}),
    }) as ChatTurn;
  const first = '2026-12-05T10:00:00.000Z';
  const later = '2026-12-05T11:00:00.000Z';
  const lookup = (id: string) =>
    id === API_ANTHROPIC
      ? ({ billingMode: 'api' } as const)
      : id === OPENAI_2
        ? ({ billingMode: 'subscription' } as const)
        : undefined;
  const turns = [
    turn('openai', first),
    turn('anthropic', first),
    turn('anthropic', later, API_ANTHROPIC, true),
    turn('google', first, 'con_gone'),
  ];
  const ran = accountsRan(turns, undefined, lookup);
  const rows: [string, Parameters<typeof reachesSibling>[1], boolean][] = [
    ['the same account', { family: 'openai', account: 'primary', subscription: true }, false],
    [
      'the second account of a provider it ran on',
      { family: 'openai', account: OPENAI_2, subscription: true },
      true,
    ],
    [
      'a provider it never ran on',
      { family: 'google', account: 'primary', subscription: true },
      false,
    ],
    [
      'an API connection is no account of a set',
      { family: 'openai', account: API_ANTHROPIC, subscription: false },
      false,
    ],
    [
      'the first sign-in after an API turn on the family',
      { family: 'anthropic', account: 'primary', subscription: true },
      false,
    ],
    [
      'the first sign-in after a turn on a connection that was forgotten',
      { family: 'google', account: 'primary', subscription: true },
      false,
    ],
  ];
  for (const [name, target, want] of rows) assert.equal(reachesSibling(ran, target), want, name);
  // Choosing the set at the later time forgets what ran before it.
  assert.deepEqual(accountsRan(turns, later, lookup), [
    { family: 'anthropic', account: API_ANTHROPIC, subscription: false },
  ]);
});

// Claim: the ranking reads the account the thread resolves. With Anthropic's first sign-in out of
// allowance and its second account holding 70%, a thread on set 1 passes Anthropic over and a
// thread on set 2 hands on to the second account.
test('a limit hands on to the account the thread resolves, so the ranking sees one per provider', {
  timeout: 30000,
}, async (t) => {
  for (const set of [1, 2] as const) {
    const run = home(t, {
      families: [entry('openai', 99), entry('anthropic', 0), entry('google', 40)],
      clients: {
        openai: [[{ kind: 'fail', stopReason: 'limit', failure: limit(null) }]],
        anthropic: [reply('On account 2.')],
        google: [reply('On Google.')],
      },
      autoHandoff: true,
      accounts: [[connection(ANTHROPIC_2, 'anthropic', 'subscription'), weekly(70)]],
    });
    if (set === 2) assert.equal(run.assign(2).outcome, 'applied');
    run.clock.advance(1000);
    const idle = run.settled(2);
    run.send('Fix the rounding.', on('openai'));
    await idle;
    assert.deepEqual(run.turns(), [
      ['failed', 'openai', null],
      set === 1 ? ['done', 'google', null] : ['done', 'anthropic', ANTHROPIC_2],
    ]);
  }
});

// Claim: a chain through another provider never ends on the sibling account with no click. A
// thread ran on OpenAI 1, moved to Anthropic 1, and then Anthropic 1 hits its cap. An OpenAI
// account 2 that the thread resolves with nobody choosing it is skipped, though it ranks first.
// After the person's AssignAccountSet the same chain is allowed, since the set was chosen after
// the turns on account 1.
test('OpenAI 1 to Anthropic 1 to OpenAI 2 is blocked with no click and allowed after one', {
  timeout: 30000,
}, async (t) => {
  for (const click of [false, true]) {
    const run = home(t, {
      families: [entry('openai', 99), entry('anthropic', 80), entry('google', 20)],
      clients: {
        openai: [
          [{ kind: 'fail', stopReason: 'limit', failure: limit(null) }],
          reply('On OpenAI account 2.'),
        ],
        anthropic: [
          reply('Carried on.'),
          [{ kind: 'fail', stopReason: 'limit', failure: limit(null) }],
        ],
        google: [reply('On Google.')],
      },
      autoHandoff: true,
      accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(90)]],
    });
    const first = run.settled(2);
    run.send('First.', on('openai'));
    await first;
    assert.deepEqual(run.turns(), [
      ['failed', 'openai', null],
      ['done', 'anthropic', null],
    ]);
    run.clock.advance(1000);
    // The thread now resolves OpenAI account 2. Without a click, only the store says so.
    if (click) assert.equal(run.assign(2).outcome, 'applied');
    else run.assignment('openai', OPENAI_2);
    run.clock.advance(1000);
    const second = run.settled(4);
    run.send('Second.');
    await second;
    assert.deepEqual(
      run.turns().slice(2),
      [
        ['failed', 'anthropic', null],
        click ? ['done', 'openai', OPENAI_2] : ['done', 'google', null],
      ],
      click ? 'after the click' : 'with no click',
    );
  }
});

// Claim: the credit gate never moves a turn onto the sibling account either. Anthropic is out of
// allowance with credit spending off, and the thread resolves OpenAI account 2 with nobody
// choosing it after it ran on OpenAI 1. The answer is a set pause that names the capped account,
// and no turn starts. The person's choice of set 2 lets the gate move the turn there.
test('the credit gate refuses the sibling, and the refusal is a set pause that names the capped account', {
  timeout: 30000,
}, async (t) => {
  const run = home(t, {
    families: [entry('openai', 99, null, false), entry('anthropic', 0, inHours(4), false)],
    clients: {
      openai: [reply('On account 1.'), reply('On account 2.')],
      anthropic: [reply('No.')],
    },
    accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(80)]],
  });
  const first = run.settled(1);
  run.send('First.', on('openai'));
  await first;
  run.clock.advance(1000);
  run.assignment('openai', OPENAI_2);
  const refused = run.send('Second.', on('anthropic'));
  assert.equal(refused.outcome === 'blocked' && refused.reason, 'set-capped');
  assert.deepEqual(run.turns(), [['done', 'openai', null]]);
  const paused = run.read();
  assert.deepEqual(paused.thread.setPause?.capped, [
    { family: 'anthropic', account: 1, resetsAt: inHours(4) },
  ]);
  assert.equal(paused.thread.setPause?.other, null);
  assert.equal(
    paused.messages.at(-1)?.text,
    `Every provider in set 1 is out of allowance: Anthropic account 1 (resets ${utc(inHours(4))} UTC). Wait for reset or choose a provider by hand.`,
  );

  run.clock.advance(1000);
  assert.equal(run.assign(2).outcome, 'applied');
  assert.equal(run.read().thread.setPause, undefined);
  run.clock.advance(1000);
  const moved = run.settled(2);
  run.send('Third.', on('anthropic'));
  await moved;
  assert.deepEqual(run.turns().slice(1), [['done', 'openai', OPENAI_2]]);
});

// Claim: two accounts of one provider answer side by side, and a second thread on one route waits
// for the first. A thread on OpenAI account 2 starts while another runs on OpenAI account 1.
test('turns on two routes of one provider run together and a second thread on one route waits', {
  timeout: 30000,
}, async (t) => {
  const run = home(t, {
    families: [entry('openai', 80)],
    clients: { openai: [[{ kind: 'wait' }], [{ kind: 'wait' }], reply('Late.')] },
    accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(80)]],
  });
  const another = () => {
    const task = { ...run.fixtures.task, id: run.ids('tsk') };
    run.store.transaction(() => run.store.put('task', task.id, 0, task));
    return task.id;
  };
  const [b, c] = [another(), another()];
  run.store.transaction(() =>
    run.store.putConnectionAssignment(
      { taskId: b, role: 'thread', family: 'openai', connectionId: OPENAI_2 },
      run.clock.now(),
    ),
  );
  const requests = () => run.clients.get('openai')?.seen ?? [];
  run.send('On account 1.', on('openai'));
  run.send('On account 2.', on('openai'), b);
  // The launch copies the project first, so the clients see their turns a moment later.
  for (let wait = 0; requests().length < 2 && wait < 2000; wait++)
    await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    requests().map((request) => request.connection?.connectionId ?? null),
    [null, OPENAI_2],
  );
  // A third thread on account 1 waits for the first.
  const queued = run.send('Waits.', on('openai'), c);
  assert.equal(queued.outcome, 'applied');
  assert.equal(requests().length, 2);
  assert.equal(run.service.readThread({ taskId: c, limit: 100 }).thread.queued.length, 1);
  // A running turn on account 1 would write its session back for account 2, so the set waits.
  const running = run.assign(2);
  assert.equal(running.outcome === 'blocked' && running.reason, 'turn-running');
  for (const id of [run.taskId, b]) {
    const turn = run.service.readThread({ taskId: id, limit: 100 }).turns[0];
    run.act((effects) => run.service.stopTurn({ taskId: id, turnId: turn.id }, effects));
  }
});

// Claim: AssignAccountSet moves a thread's accounts in one command. Set 2 assigns each provider's
// second account to the thread and leaves a hand assignment to an API connection, set 1 removes
// the subscription assignments, and a provider whose account changed drops its saved session.
// Set 2 with no second account on the home is refused.
test('AssignAccountSet writes the thread slot per provider and keeps an API connection', {
  timeout: 30000,
}, async (t) => {
  const none = home(t, { families: [entry('openai', 80)], clients: { openai: [reply('x')] } });
  const refused = none.assign(2);
  assert.equal(refused.outcome === 'blocked' && refused.reason, 'no-second-account');

  const run = home(t, {
    families: [entry('openai', 80), entry('anthropic', 80)],
    clients: { openai: [reply('Done on 1.')] },
    accounts: [
      [connection(OPENAI_2, 'openai', 'subscription'), weekly(80)],
      [connection(ANTHROPIC_2, 'anthropic', 'subscription'), weekly(80)],
      [connection(API_ANTHROPIC, 'anthropic', 'api'), []],
    ],
  });
  const done = run.settled(1);
  run.send('First.', on('openai'));
  await done;
  assert.equal(run.read().thread.sessions.length, 1);
  run.assignment('anthropic', API_ANTHROPIC);
  const slots = () =>
    run.store.connectionAssignments(run.taskId).map((value) => [value.family, value.connectionId]);

  run.clock.advance(1000);
  assert.equal(run.assign(2).outcome, 'applied');
  const chosen = run.read();
  assert.deepEqual(slots(), [
    ['anthropic', API_ANTHROPIC],
    ['openai', OPENAI_2],
  ]);
  assert.equal(chosen.thread.accountSet, 2);
  assert.equal(chosen.thread.accountSetAt, run.clock.now());
  // OpenAI's saved session lives in account 1's home, so the new account starts from a brief.
  assert.deepEqual(chosen.thread.sessions, []);
  assert.equal(
    chosen.messages.at(-1)?.text,
    "Moved to set 2. Each provider's next turn starts a fresh session from a brief.",
  );

  assert.equal(run.assign(1).outcome, 'applied');
  assert.deepEqual(slots(), [['anthropic', API_ANTHROPIC]]);
  assert.equal(run.read().thread.accountSet, 1);
});

// Claim: only a subscription cap offers the other set. A cap with a reset time, or one the
// account's own reading backs, writes a set pause that names each capped account and offers the
// set whose account has room. Every other stop leaves the provider's own words and no pause: a
// bare rate-limit answer, a safety refusal, an organization restriction, a suspension, a sign-in
// error and "Device limit reached". A home with no second account keeps the 1.0.0 behavior.
test('only a subscription cap with evidence offers the other set', {
  timeout: 30000,
}, async (t) => {
  const reset = inHours(3);
  const error = (
    kind: 'protocol' | 'signed-out',
    providerMessage: string,
    code: number | null = null,
  ) =>
    [
      {
        kind: 'fail',
        stopReason: 'error',
        failure: chatFailure({
          stage: 'stream',
          kind,
          message: providerMessage,
          providerMessage,
          code,
        }),
      },
    ] as ChatScriptStep[];
  const rows: {
    name: string;
    script: ChatScriptStep[];
    /** The set pause the thread holds afterwards, or null for none. */
    want: { other: AccountSet | null } | null;
    second?: number | null | 'none';
    openai?: number;
  }[] = [
    {
      name: 'a cap with a reset time and room in set 2',
      script: [{ kind: 'fail', stopReason: 'limit', failure: limit(reset) }],
      want: { other: 2 },
    },
    {
      name: 'a cap while set 2 is used up too',
      script: [{ kind: 'fail', stopReason: 'limit', failure: limit(reset) }],
      second: 0,
      want: { other: null },
    },
    {
      name: 'a cap the account reading backs, with no reset time',
      script: [{ kind: 'fail', stopReason: 'limit', failure: limit(null) }],
      openai: 0,
      want: { other: 2 },
    },
    {
      name: 'a rate-limit answer with no reset time and a reading that shows room',
      script: [{ kind: 'fail', stopReason: 'limit', failure: limit(null) }],
      want: null,
    },
    {
      name: 'a 429 the adapter did not read as a limit',
      script: error('protocol', 'Too many requests.', 429),
      want: null,
    },
    {
      name: 'a safety refusal',
      script: error('protocol', 'The request was refused for safety reasons.'),
      want: null,
    },
    {
      name: 'an organization restriction',
      script: error('signed-out', 'Your organization does not allow this client.'),
      want: null,
    },
    {
      name: 'a suspension',
      script: error('signed-out', 'This account has been suspended.'),
      want: null,
    },
    { name: 'a sign-in error', script: error('signed-out', 'Sign in again.'), want: null },
    {
      name: 'Device limit reached',
      script: error('signed-out', 'Device limit reached'),
      want: null,
    },
    {
      name: 'a cap on a home with no second account',
      script: [{ kind: 'fail', stopReason: 'limit', failure: limit(reset) }],
      second: 'none',
      want: null,
    },
  ];
  for (const row of rows) {
    const run = home(t, {
      families: [entry('openai', row.openai ?? 99, reset), entry('anthropic', 0, inHours(5))],
      clients: { openai: [row.script], anthropic: [reply('No.')] },
      autoHandoff: true,
      accounts:
        row.second === 'none'
          ? []
          : [[connection(ANTHROPIC_2, 'anthropic', 'subscription'), weekly(row.second ?? 70)]],
    });
    const stopped = run.settled(1);
    run.send('Fix the rounding.', on('openai'));
    await stopped;
    const thread = run.read();
    assert.equal(thread.turns.length, 1, row.name);
    assert.equal(thread.turns[0].state, 'failed', row.name);
    if (!row.want) {
      assert.equal(thread.thread.setPause, undefined, row.name);
      continue;
    }
    assert.equal(thread.thread.setPause?.turnId, thread.turns[0].id, row.name);
    assert.equal(thread.thread.setPause?.other, row.want.other, row.name);
    assert.deepEqual(
      thread.thread.setPause?.capped.map((value) => [value.family, value.account]),
      [
        ['openai', 1],
        ['anthropic', 1],
      ],
      row.name,
    );
  }
});

// Claim: Continue on set 2 needs a pause that offers it, then moves the thread to the set, drops
// the saved sessions and runs the stopped message again as a new session on the second account,
// from the tagged brief. The capped account's session is never resumed, the pause ends when the
// turn starts, and the thread says what the person chose.
test('ContinueOnAccount starts a fresh session on the other set from the tagged brief', {
  timeout: 30000,
}, async (t) => {
  const reset = inHours(3);
  const run = home(t, {
    families: [entry('openai', 99, reset), entry('anthropic', 0, reset)],
    clients: {
      openai: [
        reply('Built on account 1.'),
        [{ kind: 'fail', stopReason: 'limit', failure: limit(reset) }],
        reply('Carried on at account 2.'),
      ],
    },
    autoHandoff: true,
    accounts: [
      [connection(OPENAI_2, 'openai', 'subscription'), weekly(80)],
      [connection(ANTHROPIC_2, 'anthropic', 'subscription'), weekly(80)],
    ],
  });
  const continueOn = (set: AccountSet) =>
    run.act((effects) =>
      run.service.continueOnAccount({ taskId: run.taskId, set, consent: 'explicit' }, effects),
    );
  // No pause yet, so nothing offers a set.
  assert.equal((continueOn(2) as { reason?: string }).reason, 'set-not-offered');

  const first = run.settled(1);
  run.send('Build it.', on('openai'));
  await first;
  run.clock.advance(1000);
  const second = run.settled(2);
  run.send('Now the totals.');
  await second;
  const paused = run.read();
  assert.equal(paused.thread.setPause?.other, 2);
  assert.equal(paused.thread.sessions.length, 1);
  // Only the set the card offers can be chosen.
  assert.equal((continueOn(1) as { reason?: string }).reason, 'set-not-offered');

  run.clock.advance(1000);
  const resumed = run.settled(3);
  assert.equal(continueOn(2).outcome, 'applied');
  await resumed;
  const after = run.read();
  assert.equal(after.thread.accountSet, 2);
  assert.equal(after.thread.setPause, undefined);
  assert.deepEqual(
    after.thread.sessions.map((value) => value.family),
    ['openai'],
  );
  assert.ok(
    after.messages.some(
      (message) => message.text === 'You chose set 2 after set 1 reached its limits.',
    ),
  );
  // The same message ran again on account 2, once, in the thread.
  assert.deepEqual(run.turns().slice(1), [
    ['failed', 'openai', null],
    ['done', 'openai', OPENAI_2],
  ]);
  assert.equal(after.messages.filter((message) => message.text === 'Now the totals.').length, 1);
  const [, , rerun] = run.clients.get('openai')?.seen ?? [];
  assert.equal(rerun.connection?.connectionId, OPENAI_2);
  assert.equal(rerun.connection?.billingMode, 'subscription');
  assert.equal(rerun.session, null);
  assert.match(
    rerun.prompt,
    /This thread continues on OpenAI in a new session\. Reason: the person moved the thread to the other account set after a limit\./,
  );
  assert.match(rerun.prompt, /Tags say where each earlier claim/);
  assert.match(rerun.prompt, /\[instruction\]/);
  assert.equal(rerun.history.length, 0);
});

// Claim: a usage stop's handoff never moves a step onto the sibling account either. Anthropic
// reads at its stop, and the thread resolves OpenAI account 2 after it ran on OpenAI 1 with
// nobody choosing the change, so the step pauses with no taker. With the thread on OpenAI 1 the
// same stop hands the step on.
test('a usage stop moves a step to the account the thread ran on and never to its sibling', {
  timeout: 30000,
}, async (t) => {
  for (const sibling of [false, true]) {
    const run = home(t, {
      families: [entry('openai', 80), entry('anthropic', 3)],
      clients: { openai: [reply('One.'), reply('Moved.')], anthropic: [reply('Not sent.')] },
      accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(80)]],
    });
    const first = run.settled(1);
    run.send('First.', on('openai'));
    await first;
    run.clock.advance(1000);
    if (sibling) run.assignment('openai', OPENAI_2);
    run.act((effects) =>
      run.service.configure(
        {
          taskId: run.taskId,
          selection: on('anthropic'),
          usageStop: { family: 'anthropic', stop: { left: 5, action: 'handoff' } },
        },
        effects,
      ),
    );
    const second = run.settled(sibling ? 2 : 3);
    run.send('Second.', on('anthropic'));
    await second;
    assert.equal(run.clients.get('anthropic')?.seen.length, 0);
    assert.deepEqual(
      run.turns().map(([, family, connectionId]) => [family, connectionId]),
      sibling
        ? [
            ['openai', null],
            ['anthropic', null],
          ]
        : [
            ['openai', null],
            ['anthropic', null],
            ['openai', null],
          ],
      sibling ? 'a sibling account' : 'the same account',
    );
    assert.equal(
      run
        .read()
        .messages.some(
          (message) => message.text === 'Paused. No other provider can take this step.',
        ),
      sibling,
    );
  }
});

// Claim: Start at reset reads the account the message stopped on. The reset time comes from the
// second account's own windows, and the wait ends when the thread no longer resolves that account:
// a start never runs the message on another account of the provider.
test('a start at reset waits on the stopped account and ends when the thread moves off it', {
  timeout: 30000,
}, async (t) => {
  const timers: { work: () => void; ms: number }[] = [];
  const run = home(t, {
    families: [entry('openai', 99)],
    clients: {
      openai: [[{ kind: 'fail', stopReason: 'limit', failure: limit(null) }], reply('Back.')],
    },
    accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(50, inHours(5))]],
    timers,
  });
  assert.equal(run.assign(2).outcome, 'applied');
  run.clock.advance(1000);
  const stopped = run.settled(1);
  run.send('Fix the rounding.', on('openai'));
  await stopped;
  const configure = (startAtReset: boolean) =>
    run.act((effects) => run.service.configure({ taskId: run.taskId, startAtReset }, effects));
  assert.equal(configure(true).outcome, 'applied');
  // The first sign-in reads 99% and has no reset. The wait is for account 2's.
  const waiting = run.read().thread.startAt;
  assert.equal(waiting?.at, inHours(5));
  assert.equal(waiting?.family, 'openai');

  // The person is not asked: the store now says the thread runs on the first sign-in.
  run.store.transaction(() => run.store.deleteConnectionAssignments(run.taskId, 'thread'));
  run.clock.advance(5 * 3_600_000);
  timers.at(-1)?.work();
  for (let wait = 0; run.read().thread.startAt && wait < 200; wait++)
    await new Promise((resolve) => setImmediate(resolve));
  const ended = run.read();
  assert.equal(ended.thread.startAt, undefined);
  assert.equal(ended.turns.length, 1);
  assert.equal(
    ended.messages.at(-1)?.text,
    'OpenAI start cancelled. This message no longer runs on the account it stopped on. Send it again to run it there.',
  );
});

// Claim: a recipe that names set 2 starts its thread only when the home holds a second account. A
// run with none is refused with the reason AssignAccountSet gives, and nothing is written.
test('a recipe on set 2 is refused when the home has no second account, and applies it when it has one', {
  timeout: 30000,
}, (t) => {
  const start = (run: ReturnType<typeof home>) =>
    run.act((effects) =>
      run.service.startRecipeThread(
        run.fixtures.task,
        {
          crew: {
            name: 'Crew',
            members: [
              { role: 'builder', selection: on('openai') },
              { role: 'orchestrator', selection: on('openai') },
            ],
          },
          flightMode: 'balanced',
          permissionPolicy: 'ask',
          handoff: { auto: false, mode: 'most-left' },
          checks: [],
          line: 'Run of a loop.',
          request: 'Fix it.',
          accountSet: 2,
        },
        effects,
      ),
    );
  const none = home(t, { families: [entry('openai', 80)], clients: { openai: [reply('x')] } });
  const refused = start(none);
  assert.equal(refused.outcome === 'blocked' && refused.reason, 'no-second-account');
  assert.equal(none.read().thread.accountSet, undefined);
  assert.deepEqual(none.store.connectionAssignments(none.taskId), []);

  const two = home(t, {
    families: [entry('openai', 80)],
    clients: { openai: [reply('x')] },
    accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(80)]],
  });
  const started = start(two);
  assert.equal(started.outcome, 'applied', JSON.stringify(started));
  assert.equal(two.read().thread.accountSet, 2);
  assert.deepEqual(
    two.store.connectionAssignments(two.taskId).map((value) => value.connectionId),
    [OPENAI_2],
  );
});

// Claim: a second account keeps its own credit switch. Turning it on leaves the family's switch
// off, a thread on set 2 reads it, and a connection that is not a second account on that provider
// has no switch to turn.
test('a second account has its own credit switch, which a set 2 thread reads', {
  timeout: 30000,
}, async (t) => {
  const context = await controllerSetup(t);
  const { controller, command } = context;
  const task = (await controller.execute(context.draft, 'local-owner')).entity as Task;
  controller.store.transaction(() => {
    controller.store.putConnection(connection(OPENAI_2, 'openai', 'subscription'), NOW);
    controller.store.putConnection(connection(API_ANTHROPIC, 'anthropic', 'api'), NOW);
  });
  const set = (payload: object) =>
    controller.execute(command('SetCreditSpending', payload, 0), 'local-owner');
  const switchOf = async (taskId?: string) => {
    const read = await controller.execute(
      command('ReadChatCatalog', taskId ? { taskId } : {}),
      'local-owner',
    );
    return (read.data as ChatCatalogRead).families.find((value) => value.family === 'openai')
      ?.creditSpending;
  };
  assert.equal(
    (await set({ family: 'openai', allowed: true, connectionId: OPENAI_2 })).outcome,
    'applied',
  );
  assert.equal(controller.store.connection(OPENAI_2)?.creditSpending, true);
  assert.equal(controller.store.creditSpending('openai'), false);
  assert.equal(await switchOf(), false);
  const assigned = await controller.execute(
    command('AssignAccountSet', { taskId: task.id, set: 2, consent: 'explicit' }, task.revision),
    'local-owner',
  );
  assert.equal(assigned.outcome, 'applied', assigned.reason);
  assert.equal(await switchOf(task.id), true);
  // The family's own switch still answers for the first sign-in.
  assert.equal((await set({ family: 'openai', allowed: true })).outcome, 'applied');
  assert.equal(
    (await set({ family: 'openai', allowed: false, connectionId: OPENAI_2 })).outcome,
    'applied',
  );
  assert.equal(controller.store.creditSpending('openai'), true);
  assert.equal(await switchOf(task.id), false);
  // An API connection and another provider's account have no switch of their own.
  for (const payload of [
    { family: 'anthropic', allowed: true, connectionId: API_ANTHROPIC },
    { family: 'anthropic', allowed: true, connectionId: OPENAI_2 },
  ])
    assert.equal((await set(payload)).reason, 'connection-family');
});

// Plan lanes on their own set (ADR 0077). Each plan here has read-only slices on the crew's
// OpenAI builder, so a slice's turn shows the account it ran on and nothing merges.
const readSlice = (id: number) => ({
  id,
  title: `Read part ${id}`,
  brief: `Read part ${id} of net.mjs.`,
  files: ['net.mjs'],
  depends: [],
  difficulty: 'medium',
  readOnly: true,
  doneWhen: [],
});
const planReply = (count: number) =>
  reply(
    '```json plan\n' +
      JSON.stringify({
        planId: 'p1',
        goal: 'Read net.mjs.',
        slices: Array.from({ length: count }, (_, index) => readSlice(index + 1)),
      }) +
      '\n```',
  );

/** Puts a builder and an orchestrator on the thread in Balanced and waits for the proposed card. */
async function proposed(run: ReturnType<typeof home>, orchestrator: ChatFamily = 'openai') {
  run.act((effects) =>
    run.service.configure(
      {
        taskId: run.taskId,
        crew: {
          name: 'Crew',
          members: [
            { role: 'builder', selection: on('openai') },
            { role: 'orchestrator', selection: on(orchestrator) },
          ],
        },
        flightMode: 'balanced',
      },
      effects,
    ),
  );
  const card = run.until(() => run.read().thread.plan?.phase === 'proposed');
  run.send('Make a plan.', on(orchestrator));
  await card;
  const plan = run.read().thread.plan;
  assert.ok(plan);
  return plan;
}

const setSlice = (
  run: ReturnType<typeof home>,
  plan: { planId: string; orchestratorTurnId: string },
  sliceId: number,
  accountSet: AccountSet | null,
) =>
  run.act(() =>
    run.service.setPlanSliceSet({
      taskId: run.taskId,
      planId: plan.planId,
      orchestratorTurnId: plan.orchestratorTurnId,
      sliceId,
      accountSet,
      consent: 'explicit',
    }),
  );

const runPlan = async (run: ReturnType<typeof home>) => {
  const ended = run.until(() =>
    ['finished', 'stopped'].includes(run.read().thread.plan?.phase ?? ''),
  );
  assert.equal(
    run.act((effects) => run.service.runPlan({ taskId: run.taskId, planId: 'p1' }, effects))
      .outcome,
    'applied',
  );
  await ended;
};

const sliceTurns = (run: ReturnType<typeof home>) =>
  run
    .read()
    .turns.filter((turn) => turn.slice !== undefined)
    .map((turn) => [turn.slice, turn.selection.family, turn.connectionId ?? null])
    .sort(([a], [b]) => Number(a) - Number(b));

// Claim: a slice's set changes only on the thread's current card before Run. The model picks the
// plan ID and can repeat it, so another orchestrator turn is refused. Set 2 needs a second account
// on the home, as AssignAccountSet does, and a plan that started keeps every set.
test('a slice set change is refused for another plan, with no second account, and after start', {
  timeout: 30000,
}, async (t) => {
  const run = home(t, {
    families: [entry('openai', 80)],
    clients: { openai: [planReply(1), reply('Read it.')] },
  });
  const plan = await proposed(run);
  const other = { ...plan, orchestratorTurnId: `trn_${'9'.repeat(26)}` };
  const refusals = [
    [setSlice(run, other, 1, 1), 'plan-not-found'],
    [setSlice(run, plan, 1, 2), 'no-second-account'],
  ] as const;
  for (const [result, reason] of refusals)
    assert.deepEqual([result.outcome, result.reason], ['blocked', reason]);
  assert.equal(setSlice(run, plan, 1, 1).outcome, 'applied');
  assert.equal(run.read().thread.plan?.slices[0]?.accountSet, 1);
  await runPlan(run);
  const late = setSlice(run, plan, 1, null);
  assert.deepEqual([late.outcome, late.reason], ['blocked', 'plan-started']);
  assert.equal(run.read().thread.plan?.slices[0]?.accountSet, 1);
});

// Claim: each slice routes by its own set. With the thread on set 1, the slice the person put on
// set 2 runs on OpenAI account 2 and the slice with no set on the thread's first sign-in. They are
// two routes, so Run opens both at once, and the thread's own set and assignments stay as they were.
test('a slice on set 2 runs on the second account beside a slice on set 1', {
  timeout: 30000,
}, async (t) => {
  const run = home(t, {
    families: [entry('openai', 80)],
    clients: { openai: [planReply(2), reply('Part one.'), reply('Part two.')] },
    accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(80)]],
  });
  const plan = await proposed(run);
  assert.equal(setSlice(run, plan, 1, 2).outcome, 'applied');
  const ended = run.until(() => run.read().thread.plan?.phase === 'finished');
  run.act((effects) => run.service.runPlan({ taskId: run.taskId, planId: 'p1' }, effects));
  // Both lanes opened in the Run command's own transaction, before either client answered.
  assert.deepEqual(
    run
      .read()
      .turns.filter((turn) => turn.slice !== undefined)
      .map((turn) => [turn.slice, turn.state])
      .sort(([a], [b]) => Number(a) - Number(b)),
    [
      [1, 'running'],
      [2, 'running'],
    ],
  );
  await ended;
  assert.deepEqual(sliceTurns(run), [
    [1, 'openai', OPENAI_2],
    [2, 'openai', null],
  ]);
  assert.equal(run.read().thread.accountSet, undefined);
  assert.deepEqual(run.store.connectionAssignments(run.taskId), []);
});

// Claim: the sibling guard holds per slice. A slice on set 2 finds OpenAI account 2 used up with
// credit spending off, and its set's Anthropic account is the sibling of the Anthropic first
// sign-in the thread's orchestrator ran on, so the plan pauses and nothing runs there. When the
// thread never ran on Anthropic, the same slice moves to Anthropic account 2.
test('a capped slice never lands on the sibling of an account the thread ran on', {
  timeout: 30000,
}, async (t) => {
  for (const ranOnAnthropic of [true, false]) {
    const orchestrator: ChatFamily = ranOnAnthropic ? 'anthropic' : 'openai';
    const run = home(t, {
      families: [entry('openai', 80), entry('anthropic', 80)],
      clients: {
        openai: ranOnAnthropic ? [] : [planReply(1)],
        anthropic: ranOnAnthropic ? [planReply(1)] : [reply('Read it.')],
      },
      accounts: [
        [connection(OPENAI_2, 'openai', 'subscription', { creditSpending: false }), weekly(0)],
        [connection(ANTHROPIC_2, 'anthropic', 'subscription'), weekly(80)],
      ],
    });
    const plan = await proposed(run, orchestrator);
    assert.equal(setSlice(run, plan, 1, 2).outcome, 'applied');
    await runPlan(run);
    const label = ranOnAnthropic ? 'after the thread ran on Anthropic 1' : 'on a fresh thread';
    assert.deepEqual(sliceTurns(run), ranOnAnthropic ? [] : [[1, 'anthropic', ANTHROPIC_2]], label);
    assert.equal(run.read().thread.plan?.phase, ranOnAnthropic ? 'stopped' : 'finished', label);
  }
});

// Claim: a recipe's thread starts on the recipe's set and its lanes follow the thread. A run on
// set 2 proposes lanes with no set of their own, and each runs on OpenAI account 2.
test("a recipe's lanes follow the thread onto the recipe's set", {
  timeout: 30000,
}, async (t) => {
  const run = home(t, {
    families: [entry('openai', 80)],
    clients: { openai: [planReply(2), reply('Part one.'), reply('Part two.')] },
    accounts: [[connection(OPENAI_2, 'openai', 'subscription'), weekly(80)]],
  });
  const card = run.until(() => run.read().thread.plan?.phase === 'proposed');
  const started = run.act((effects) =>
    run.service.startRecipeThread(
      run.fixtures.task,
      {
        crew: {
          name: 'Crew',
          members: [
            { role: 'builder', selection: on('openai') },
            { role: 'orchestrator', selection: on('openai') },
          ],
        },
        flightMode: 'balanced',
        permissionPolicy: 'ask',
        handoff: { auto: false, mode: 'most-left' },
        checks: [],
        line: 'Run of a recipe.',
        request: 'Read net.mjs.',
        accountSet: 2,
      },
      effects,
    ),
  );
  assert.equal(started.outcome, 'applied', JSON.stringify(started));
  await card;
  assert.deepEqual(
    run.read().thread.plan?.slices.map((slice) => slice.accountSet),
    [undefined, undefined],
  );
  await runPlan(run);
  assert.deepEqual(sliceTurns(run), [
    [1, 'openai', OPENAI_2],
    [2, 'openai', OPENAI_2],
  ]);
});
