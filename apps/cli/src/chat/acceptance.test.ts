import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCommandKey } from '@crewkite/client/node';
import {
  ChatThreadSchema,
  ChatTurnSchema,
  type Command,
  type CommandResult,
  type Connection,
} from '@crewkite/contracts';
import { CHECKS, runAcceptanceCommand } from './acceptance.ts';
import { type ChatTransport, chatClient } from './client.ts';
import { terminalActor } from './connect.ts';

const taskId = 'tsk_01KA0000000000000000000001';
const ulid = (prefix: string, n: number) => `${prefix}_01KA${String(n).padStart(22, '0')}`;
const secondAnthropic: Connection = {
  connectionId: ulid('con', 2),
  family: 'anthropic',
  backend: 'native-client',
  billingMode: 'subscription',
  profileId: 'account-two',
  keepConnected: true,
  readiness: 'ready',
  proofGeneration: 1,
  observedMode: 'subscription',
  observedAt: '2026-12-14T08:00:00.000Z',
  identity: 'second.person@example.invalid',
};
const apiConnection: Connection = {
  ...secondAnthropic,
  connectionId: ulid('con', 3),
  billingMode: 'api',
  profileId: 'api-key',
  observedMode: 'api',
};

type Frame = {
  connections?: Connection[];
  anthropicSignedIn?: boolean;
  windows?: string[];
  turns?: unknown[];
  budget?: { connectionId: string; usdMicros: number; reportedMicros: number };
};

const turn = (n: number, extra: Record<string, unknown> = {}) =>
  ChatTurnSchema.parse({
    id: ulid('trn', n),
    taskId,
    sequence: n,
    role: 'assistant',
    selection: { family: 'anthropic', model: 'model-a', effort: 'default' },
    userMessageId: ulid('msg', n),
    assistantMessageId: null,
    state: 'done',
    startedAt: '2026-12-14T08:00:00.000Z',
    endedAt: '2026-12-14T08:01:00.000Z',
    failure: null,
    ...extra,
  });

/** The answers of one frame, as the three reads return them. */
function frameReads(frame: Frame) {
  const connections = frame.connections ?? [];
  return {
    ReadConnections: {
      kind: 'connections',
      connections,
      assignments: [],
      spend: [],
      loginLines: [],
      usage: connections
        .filter((row) => row.billingMode === 'subscription')
        .map((row) => ({
          connectionId: row.connectionId,
          windows: (frame.windows ?? []).map((windowId) => ({
            windowId,
            label: windowId,
            percent: 40,
            resetsAt: null,
            observedAt: null,
          })),
          readAt: null,
        })),
      ...(frame.budget
        ? {
            budgets: {
              month: '2026-12',
              timeZone: 'Asia/Bangkok',
              connections: [
                {
                  connectionId: frame.budget.connectionId,
                  usdMicros: frame.budget.usdMicros,
                  spend: {
                    reported: { amountMicros: frame.budget.reportedMicros, currency: 'USD' },
                    estimated: null,
                    unreportedTurns: 0,
                  },
                },
              ],
              capUsdMicros: null,
              total: null,
            },
          }
        : {}),
    },
    ReadChatCatalog: {
      kind: 'chat-catalog',
      families: [
        {
          family: 'anthropic',
          connected: frame.anthropicSignedIn ?? true,
          models: [],
          remaining: (frame.windows ?? []).map((windowId) => ({
            windowId,
            label: windowId,
            percent: 50,
            resetsAt: null,
            observedAt: null,
          })),
        },
      ],
    },
    ReadChatThread: {
      kind: 'chat-thread',
      thread: ChatThreadSchema.parse({
        taskId,
        scratchReady: true,
        base: null,
        selection: { family: 'anthropic', model: 'model-a', effort: 'default' },
      }),
      turns: frame.turns ?? [],
      messages: [],
      liveEvents: [],
      cursor: '0',
    },
  } as Record<string, Record<string, unknown>>;
}

/**
 * A scripted controller. Each ReadConnections moves to the next frame, since a snapshot starts
 * with it, and the last frame answers every read after it. Every command it receives is kept.
 */
function peer(frames: Frame[]) {
  const sent: string[] = [];
  let at = -1;
  const transport = {
    command: async (command: Command): Promise<CommandResult> => {
      sent.push(command.command);
      if (command.command === 'ReadConnections') at = Math.min(at + 1, frames.length - 1);
      const data = frameReads(frames[Math.max(at, 0)] as Frame)[
        command.command as 'ReadConnections' | 'ReadChatCatalog' | 'ReadChatThread'
      ];
      assert.ok(data, `unexpected command ${command.command}`);
      return { outcome: 'applied', data } as CommandResult;
    },
    close: () => {},
  } as unknown as ChatTransport;
  return {
    sent,
    connect: async () => chatClient(transport, { key: createCommandKey, actor: terminalActor }),
  };
}

function session(lines: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'crewkite-acceptance-'));
  const io = { out: '', err: '' };
  const output = {
    out: (text: string) => {
      io.out += text;
    },
    err: (text: string) => {
      io.err += text;
    },
  };
  const deps = {
    lines: lines[Symbol.iterator](),
    // Local time, so the dated file name does not depend on the zone the test runs in.
    now: () => new Date(2026, 11, 14, 9, 30),
    platform: 'darwin',
  };
  return { home, io, output, deps, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const recorded = (home: string) =>
  JSON.parse(readFileSync(join(home, 'acceptance', '2026-12-14.json'), 'utf8')).results;

test('the console sign-out check comes first, warns before any step and starts only on yes', async (t) => {
  const run = session(['no']);
  t.after(run.cleanup);
  const { connect, sent } = peer([{}]);
  assert.equal(CHECKS[0]?.id, 'console-sign-out');
  assert.equal(
    await runAcceptanceCommand(
      ['run', '--only', 'console-sign-out', '--home', run.home],
      run.output,
      connect,
      run.deps,
    ),
    0,
  );
  const warning = run.io.out.indexOf('WARNING. This check can sign out every Anthropic');
  assert.ok(
    warning >= 0 && !run.io.out.includes('Step 1 of'),
    'the warning is not followed by a step',
  );
  assert.match(run.io.out, /throwaway user profile/);
  assert.equal(recorded(run.home)[0].verdict, 'skipped', 'anything but yes skips the check');
  assert.deepEqual(sent, [], 'a skipped check reads nothing');
});

test('a walk only reads status and records the verdict, the evidence and the note in a dated file', async (t) => {
  const run = session(['', '', '', 'checked on the real accounts']);
  t.after(run.cleanup);
  const { connect, sent } = peer([{ connections: [secondAnthropic] }]);
  assert.equal(
    await runAcceptanceCommand(
      ['run', '--only', 'identity-fields', '--home', run.home],
      run.output,
      connect,
      run.deps,
    ),
    0,
  );
  assert.ok(sent.length > 0 && sent.every((command) => command.startsWith('Read')));
  assert.match(run.io.out, /Enter takes pass/);
  const [row] = recorded(run.home);
  assert.deepEqual(
    {
      id: row.id,
      verdict: row.verdict,
      suggested: row.suggested,
      platform: row.platform,
      note: row.note,
    },
    {
      id: 'identity-fields',
      verdict: 'pass',
      suggested: 'pass',
      platform: 'darwin',
      note: 'checked on the real accounts',
    },
  );
  assert.ok(row.evidence.includes('Anthropic: identity reported, an email address.'));
  assert.equal(
    readFileSync(join(run.home, 'acceptance', '2026-12-14.json'), 'utf8').includes(
      'example.invalid',
    ),
    false,
    'the identity itself is never recorded',
  );
});

test('a run that loses its input keeps what it recorded and the next run starts after it', async (t) => {
  const first = session(['', '', '', '']);
  t.after(first.cleanup);
  const { connect } = peer([{ connections: [secondAnthropic] }]);
  await runAcceptanceCommand(
    ['run', '--only', 'identity-fields', '--home', first.home],
    first.output,
    connect,
    first.deps,
  );

  const next = { ...session([]), home: first.home };
  const code = await runAcceptanceCommand(
    ['run', '--home', first.home],
    next.output,
    connect,
    next.deps,
  );
  assert.equal(code, 2, 'input that ends stops the walk');
  assert.match(next.io.out, /Already recorded today and left alone: identity-fields \(pass\)/);
  assert.match(next.io.out, /Check 1 of 10: /, 'it carries on at the first check not recorded');
  assert.deepEqual(
    recorded(first.home).map((row: { id: string }) => row.id),
    ['identity-fields'],
  );
});

// One rule, several scripted situations: what the reads suggest for a check.
const suggestions: [string, string, Frame[], string[] | null, 'pass' | 'fail' | null][] = [
  ['console sign-out', 'console-sign-out', [{}, {}, { anthropicSignedIn: false }], null, 'fail'],
  ['console sign-out, first sign-in held', 'console-sign-out', [{}, {}, {}], null, null],
  [
    'account 2 comes and goes, account 1 holds',
    'anthropic-folder-sign-in',
    [{}, { connections: [secondAnthropic] }, {}, { connections: [secondAnthropic] }],
    null,
    'pass',
  ],
  [
    'account 1 signs out under account 2',
    'anthropic-folder-sign-in',
    [
      {},
      { connections: [secondAnthropic] },
      { anthropicSignedIn: false },
      { connections: [secondAnthropic] },
    ],
    null,
    'fail',
  ],
  [
    'the same windows',
    'anthropic-window-sets',
    [{ connections: [secondAnthropic], windows: ['a', 'b'] }],
    null,
    'pass',
  ],
  ['no reading yet', 'anthropic-window-sets', [{ connections: [secondAnthropic] }], null, null],
  [
    'spend reached the budget',
    'api-budget-stop',
    [
      {
        connections: [apiConnection],
        budget: {
          connectionId: apiConnection.connectionId,
          usdMicros: 500000,
          reportedMicros: 520000,
        },
      },
    ],
    null,
    'pass',
  ],
  [
    'spend short of the budget',
    'api-budget-stop',
    [
      {
        connections: [apiConnection],
        budget: {
          connectionId: apiConnection.connectionId,
          usdMicros: 500000,
          reportedMicros: 100000,
        },
      },
    ],
    null,
    null,
  ],
];

for (const [name, id, frames, , expected] of suggestions)
  test(`the reads suggest ${expected ?? 'nothing'} for ${name}`, async () => {
    const { connect } = peer(frames);
    const client = await connect();
    const snapshots = [];
    for (const _ of frames)
      snapshots.push({
        connections: await client.readConnections(),
        catalog: await client.readCatalog(),
        thread: null,
      });
    assert.equal(CHECKS.find((check) => check.id === id)?.judge(snapshots).suggest, expected);
  });

test('builder turns on account 1 and reviewer turns on account 2 pass, and a turn on an API key fails', async () => {
  const turns = [
    turn(1),
    turn(2, { role: 'reviewer', connectionId: secondAnthropic.connectionId }),
  ];
  const frames = (extra: unknown[]): Frame[] => [
    { connections: [secondAnthropic, apiConnection], turns },
    { connections: [secondAnthropic, apiConnection], turns: [...turns, ...extra] },
  ];
  const judge = async (list: Frame[]) => {
    const client = await peer(list).connect();
    const snapshots = [];
    for (const _ of list)
      snapshots.push({
        connections: await client.readConnections(),
        catalog: await client.readCatalog(),
        thread: await client.readThread(taskId),
      });
    return CHECKS.find((check) => check.id === 'roles-across-restart')?.judge(snapshots);
  };
  assert.equal((await judge(frames([])))?.suggest, 'pass');
  const fallback = await judge(frames([turn(3, { connectionId: apiConnection.connectionId })]));
  assert.equal(fallback?.suggest, 'fail');
});

test('docs/live-acceptance.md holds every check, in the order the command walks them', () => {
  const page = readFileSync(
    new URL('../../../../docs/live-acceptance.md', import.meta.url),
    'utf8',
  );
  let from = 0;
  for (const [at, check] of CHECKS.entries()) {
    const heading = `### ${at + 1}. ${check.title}`;
    const found = page.indexOf(heading, from);
    assert.ok(found >= from, `${check.id} is missing or out of order in the page`);
    from = found;
  }
});
