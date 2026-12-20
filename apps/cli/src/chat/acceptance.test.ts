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
  turns?: ReturnType<typeof turn>[];
  /** The account set chosen for each plan slice, by slice id. */
  lanes?: Record<number, 1 | 2 | undefined>;
  accountSet?: 1 | 2;
  accountSetAt?: string;
  running?: boolean;
  assigned?: 'builder' | 'thread';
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
      assignments: frame.assigned
        ? [
            {
              taskId,
              family: 'anthropic',
              role: frame.assigned,
              connectionId: secondAnthropic.connectionId,
            },
          ]
        : [],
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
        accountSet: frame.accountSet,
        accountSetAt: frame.accountSetAt,
        ...(frame.lanes
          ? {
              plan: {
                planId: 'plan-1',
                orchestratorTurnId: ulid('trn', 9),
                goal: 'Two lanes',
                phase: frame.running ? 'running' : 'finished',
                slices: Object.entries(frame.lanes).map(([id, accountSet]) => ({
                  id: Number(id),
                  title: `Lane ${id}`,
                  difficulty: 'easy',
                  depends: [],
                  readOnly: false,
                  status: 'done',
                  assignment: null,
                  candidates: [],
                  turnId: null,
                  ...(accountSet ? { accountSet } : {}),
                })),
              },
            }
          : {}),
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
  assert.deepEqual(
    [...new Set(sent)].sort(),
    ['ReadChatCatalog', 'ReadConnections'],
    'only status reads go out',
  );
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

// One rule, several scripted situations: what the reads suggest for a check. Each case is the
// frames the peer answers, one per snapshot, and the verdict the reads may suggest.
const budget = (reportedMicros: number) => ({
  connections: [apiConnection],
  budget: { connectionId: apiConnection.connectionId, usdMicros: 500000, reportedMicros },
});
const builder = turn(1);
const reviewer = turn(2, { role: 'reviewer', connectionId: secondAnthropic.connectionId });
const withTurns = (turns: ReturnType<typeof turn>[]): Frame[] => [
  { connections: [secondAnthropic, apiConnection], turns: [builder, reviewer] },
  { connections: [secondAnthropic, apiConnection], turns },
];
const openaiTwo: Connection = {
  ...secondAnthropic,
  family: 'openai',
  connectionId: ulid('con', 4),
};
/**
 * Slice turns of lanes 1, 2 and so on, one frame. `chosen` is the set picked for each lane and
 * `ran` the account each turn ran on.
 */
function lanes(chosen: (1 | 2 | undefined)[], ran: (1 | 2)[], options: Frame = {}): Frame[] {
  const frame: Frame = {
    ...options,
    connections: [secondAnthropic],
    lanes: Object.fromEntries(chosen.map((set, at) => [at + 1, set])),
    turns: [
      turn(9, { role: 'orchestrator' }),
      ...ran.map((account, at) =>
        turn(10 + at, {
          slice: at + 1,
          ...(account === 2 ? { connectionId: secondAnthropic.connectionId } : {}),
        }),
      ),
      ...(options.turns ?? []),
    ].sort((a, b) => a.sequence - b.sequence),
  };
  return [frame];
}
const suggestions: [string, string, Frame[], 'pass' | 'fail' | null][] = [
  [
    'console sign-out: first sign-in signs out',
    'console-sign-out',
    [{}, {}, { anthropicSignedIn: false }],
    'fail',
  ],
  [
    'console sign-out: first sign-in held, the menu is mine to judge',
    'console-sign-out',
    [{}, {}, {}],
    null,
  ],
  [
    'account 2 comes and goes, account 1 holds',
    'anthropic-folder-sign-in',
    [{}, { connections: [secondAnthropic] }, {}, { connections: [secondAnthropic] }],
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
    'fail',
  ],
  [
    'a ready second account reports an identity',
    'identity-fields',
    [{ connections: [secondAnthropic] }],
    'pass',
  ],
  [
    'a second account that is not ready is not judged',
    'identity-fields',
    [{ connections: [{ ...secondAnthropic, readiness: 'needs-attention', identity: undefined }] }],
    null,
  ],
  [
    'the same windows',
    'anthropic-window-sets',
    [{ connections: [secondAnthropic], windows: ['a', 'b'] }],
    'pass',
  ],
  ['no usage reading yet', 'anthropic-window-sets', [{ connections: [secondAnthropic] }], null],
  [
    'builder on account 1, reviewer on account 2, kept',
    'roles-across-restart',
    withTurns([builder, reviewer]),
    'pass',
  ],
  [
    'a builder turn on account 2 beside the right ones',
    'roles-across-restart',
    withTurns([builder, reviewer, turn(3, { connectionId: secondAnthropic.connectionId })]),
    'fail',
  ],
  [
    'a reviewer turn on account 1',
    'roles-across-restart',
    withTurns([builder, reviewer, turn(3, { role: 'reviewer' })]),
    'fail',
  ],
  [
    'a turn on an API key',
    'roles-across-restart',
    withTurns([builder, reviewer, turn(3, { connectionId: apiConnection.connectionId })]),
    'fail',
  ],
  [
    'no reviewer turn yet',
    'roles-across-restart',
    [
      { connections: [secondAnthropic], turns: [builder] },
      { connections: [secondAnthropic], turns: [builder] },
    ],
    null,
  ],
  [
    'lanes ran on the sets chosen for them',
    'plan-lanes-both-accounts',
    lanes([1, 2], [1, 2]),
    'pass',
  ],
  [
    'the first lane inherits set 1',
    'plan-lanes-both-accounts',
    lanes([undefined, 2], [1, 2]),
    'pass',
  ],
  [
    'the earlier plan cannot supply the other account',
    'plan-lanes-both-accounts',
    lanes([1, 2], [1], {
      turns: [turn(1, { slice: 2, connectionId: secondAnthropic.connectionId })],
    }),
    null,
  ],
  [
    'a builder assignment obscures the inherited route',
    'plan-lanes-both-accounts',
    lanes([undefined, 2], [1, 2], { assigned: 'builder' }),
    null,
  ],
  [
    'a role assignment can override an explicit lane',
    'plan-lanes-both-accounts',
    lanes([1, 2], [2, 2], { assigned: 'builder' }),
    null,
  ],
  [
    'a hand assignment overrides the default thread set',
    'plan-lanes-both-accounts',
    lanes([1, undefined], [1, 2], { assigned: 'thread' }),
    null,
  ],
  [
    'set 2 borrows the only account for the reviewer family',
    'plan-lanes-both-accounts',
    lanes([1, 2], [1, 2], {
      turns: [
        turn(12, {
          role: 'reviewer',
          slice: 2,
          selection: { family: 'openai', model: 'model-b', effort: 'default' },
        }),
      ],
    }),
    'pass',
  ],
  ['missing slice', 'plan-lanes-both-accounts', lanes([1], [1, 2]), null],
  ['swapped lanes', 'plan-lanes-both-accounts', lanes([1, 2], [2, 1]), 'fail'],
  [
    'one wrong turn beside right ones',
    'plan-lanes-both-accounts',
    lanes([1, 2, 1], [1, 2, 2]),
    'fail',
  ],
  [
    'a lane ran outside its inherited set',
    'plan-lanes-both-accounts',
    lanes([1, undefined], [1, 2]),
    'fail',
  ],
  [
    'a later set change hides the inherited set',
    'plan-lanes-both-accounts',
    lanes([undefined, 2], [1, 2], { accountSetAt: '2026-12-14T08:02:00.000Z' }),
    null,
  ],
  [
    'an unfinished plan',
    'plan-lanes-both-accounts',
    lanes([1, 2], [1, 2], { running: true }),
    null,
  ],
  [
    'the second lane inherits set 2',
    'plan-lanes-both-accounts',
    lanes([1, undefined], [1, 2], { accountSet: 2, assigned: 'thread' }),
    'pass',
  ],
  [
    'a turn on a connection the read no longer lists',
    'roles-across-restart',
    withTurns([builder, reviewer, turn(3, { connectionId: ulid('con', 77) })]),
    null,
  ],
  [
    'an OpenAI account 2 that was already ready and has not moved',
    'openai-second-account',
    [{ connections: [openaiTwo] }, { connections: [openaiTwo] }],
    null,
  ],
  [
    'an OpenAI account 2 that was not there and is ready now',
    'openai-second-account',
    [{}, { connections: [openaiTwo] }],
    'pass',
  ],
  [
    'the first account works after both second accounts are removed',
    'sign-out-then-run',
    [{ connections: [secondAnthropic, openaiTwo] }, {}, { turns: [builder] }],
    'pass',
  ],
  [
    'a successful turn cannot prove removal when no second account was present',
    'sign-out-then-run',
    [{}, {}, { turns: [builder] }],
    null,
  ],
  [
    'one second account still exists when the first account sends',
    'sign-out-then-run',
    [
      { connections: [secondAnthropic, openaiTwo] },
      { connections: [openaiTwo] },
      { turns: [builder] },
    ],
    'fail',
  ],
  [
    'the second account returns before the final read',
    'sign-out-then-run',
    [{ connections: [secondAnthropic] }, {}, { connections: [secondAnthropic], turns: [builder] }],
    'fail',
  ],
  [
    'an unrelated first account cannot prove recovery',
    'sign-out-then-run',
    [{ connections: [openaiTwo] }, {}, { turns: [builder] }],
    null,
  ],
  // The reads show spend and never the refusal, so the verdict stays mine either way.
  ['spend reached the budget', 'api-budget-stop', [budget(520000)], null],
  ['spend short of the budget', 'api-budget-stop', [budget(100000)], null],
];

test('the reads suggest a verdict only where they can settle one', async () => {
  for (const [name, id, frames, expected] of suggestions) {
    const client = await peer(frames).connect();
    const snapshots = [];
    for (const _ of frames)
      snapshots.push({
        connections: await client.readConnections(),
        catalog: await client.readCatalog(),
        thread: await client.readThread(taskId),
      });
    assert.equal(CHECKS.find((check) => check.id === id)?.judge(snapshots).suggest, expected, name);
  }
});

test('an early lane read can be refreshed after the plan ends without running it again', async (t) => {
  const run = session(['', taskId, '', 'r', 'p', '']);
  t.after(run.cleanup);
  const { connect, sent } = peer([
    {},
    ...lanes([undefined, 2], [], { running: true }),
    ...lanes([undefined, 2], [1, 2]),
  ]);
  assert.equal(
    await runAcceptanceCommand(
      ['run', '--only', 'plan-lanes-both-accounts', '--home', run.home],
      run.output,
      connect,
      run.deps,
    ),
    0,
  );
  assert.equal(sent.filter((name) => name === 'ReadChatThread').length, 3);
  assert.equal(recorded(run.home)[0].suggested, 'pass');
});

test('a thread check reads the typed thread and nothing else that changes state', async (t) => {
  const run = session(['', 'tsk_01KA0000000000000000000001', '', '', 'f', '']);
  t.after(run.cleanup);
  const { connect, sent } = peer([{ connections: [secondAnthropic], turns: [builder] }]);
  assert.equal(
    await runAcceptanceCommand(
      ['run', '--only', 'sign-out-then-run', '--home', run.home],
      run.output,
      connect,
      run.deps,
    ),
    0,
  );
  assert.ok(sent.includes('ReadChatThread'), 'the typed thread was read');
  assert.deepEqual([...new Set(sent)].sort(), [
    'ReadChatCatalog',
    'ReadChatThread',
    'ReadConnections',
  ]);
  assert.equal(recorded(run.home)[0].verdict, 'fail', 'the verdict is the one I typed');
});

test('a failed read asks to read again and the walk goes on', async (t) => {
  const run = session(['', 'retry', '', 'f', 'noted']);
  t.after(run.cleanup);
  const good = peer([{ connections: [secondAnthropic] }]);
  let tries = 0;
  const connect = async () => {
    if (++tries === 1) throw new Error('The controller is not running.');
    return good.connect();
  };
  assert.equal(
    await runAcceptanceCommand(
      ['run', '--only', 'identity-fields', '--home', run.home],
      run.output,
      connect,
      run.deps,
    ),
    0,
  );
  assert.match(run.io.out, /The read failed: The controller is not running\./);
  assert.match(run.io.out, /Enter to read again, s to skip this check, q to stop/);
  assert.equal(recorded(run.home)[0].verdict, 'fail');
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
