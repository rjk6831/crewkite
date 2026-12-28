import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { type AgentEvent, AgentEventSchema } from '@crewkite/contracts';
import type { FileHandle, LLM } from '@lmstudio/sdk';
import type { ChatHistoryEntry, ChatTurnHandle, ChatTurnRequest } from '../../chat/adapter.ts';
import { byteSize } from '../../chat/prompt.ts';
import { localSliceFits } from './budget.ts';
import {
  isLocalFitFailure,
  type LoadedModelLike,
  localChatAdapter,
  parseTextToolCalls,
} from './chat.ts';

// The SDK's loaded model must keep fitting the adapter's interface across SDK upgrades.
const sdkModelFits: LLM extends LoadedModelLike ? true : false = true;

import { fakeModel, type Round, SUMMARY } from './chat-fake.ts';

const turnIds = ['trn_01J00000000000000000000000', 'trn_01J00000000000000000000001'];
const taskId = 'tsk_01J00000000000000000000000';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'local-chat-'));
  const scratch = join(root, 'scratch');
  const home = join(root, 'home');
  mkdirSync(join(scratch, 'src'), { recursive: true });
  writeFileSync(join(scratch, 'src/a.ts'), 'export const n = 1;\nexport const twice = n * 2;\n');
  const clock = { now: Date.UTC(2026, 9, 23, 12) };
  const request = (turn: number, overrides: Partial<ChatTurnRequest> = {}): ChatTurnRequest => ({
    turnId: turnIds[turn],
    taskId,
    role: 'assistant',
    selection: { family: 'local', model: 'local-fixture', effort: 'default' },
    prompt: 'Rename n to count in src/a.ts.',
    systemContext: 'You are working in a scratch copy of fixture.',
    history: [],
    session: null,
    scratch: { directory: scratch, base: 'a'.repeat(40), projectName: 'fixture' },
    work: { directory: join(home, 'chat', taskId, turnIds[turn]), home },
    permissionPolicy: 'ask',
    deadlineMs: 60_000,
    environment: { PATH: process.env.PATH },
    now: () => clock.now,
    ...overrides,
  });
  return { root, scratch, home, clock, request };
}

function start(
  model: LoadedModelLike,
  contextLength: number,
  request: ChatTurnRequest,
  loaded: {
    modelKey?: string;
    fellBack?: boolean;
    vision?: boolean;
    reasoningBudget?: boolean;
    structuredOutput?: true;
  } = {},
  stopAtPermission = false,
) {
  const events: AgentEvent[] = [];
  let handle: ChatTurnHandle | undefined;
  let disposals = 0;
  // Each prepared image comes back as a handle naming the file and its bytes.
  const prepared: { name: string; base64: string }[] = [];
  const adapter = localChatAdapter({
    connect: async () => ({
      model,
      contextLength,
      modelKey: 'local-fixture',
      fellBack: false,
      vision: false,
      ...loaded,
      files: {
        prepareImageBase64: async (name, base64) => {
          prepared.push({ name, base64 });
          return { name, base64 } as unknown as FileHandle;
        },
      },
      dispose: async () => {
        disposals++;
      },
    }),
  });
  handle = adapter.startTurn(request, (event) => {
    events.push(AgentEventSchema.parse(event));
    if (event.type === 'permission.requested') {
      if (stopAtPermission) handle?.stop();
      else handle?.respondPermission(event.requestId, 'allow-once');
    }
  });
  return { events, handle, disposals: () => disposals, prepared };
}

test('a local turn streams, reads freely, edits after permission and reports its stats', async () => {
  assert.equal(sdkModelFits, true);
  const { root, scratch, home, clock, request } = fixture();
  try {
    const history: ChatHistoryEntry[] = [
      { role: 'user', text: 'What is n?' },
      { role: 'assistant', text: 'A constant in src/a.ts.' },
    ];
    const first = fakeModel(
      [
        {
          steps: [
            { reasoning: 'Find n first.', tokens: 90 },
            { text: 'Reading the file.' },
            { call: 'read_range', args: { path: 'src/a.ts', start: 1, end: 2 } },
          ],
          stats: {
            promptTokensCount: 5000,
            predictedTokensCount: 100,
            timeToFirstTokenSec: 1.9,
            tokensPerSecond: 21,
          },
        },
        {
          steps: [
            {
              call: 'edit',
              args: {
                path: 'src/a.ts',
                old: 'export const n = 1;',
                new: 'export const count = 1;',
              },
            },
          ],
          stats: { promptTokensCount: 5600, predictedTokensCount: 100, tokensPerSecond: 21 },
        },
        {
          steps: [{ text: 'Renamed n to count.' }],
          stats: { promptTokensCount: 5842, predictedTokensCount: 212, tokensPerSecond: 21 },
        },
      ],
      clock,
    );
    const turn = start(first.model, 8192, request(0, { history }));
    const result = await turn.handle.result;
    const { events } = turn;

    assert.deepEqual(
      events.map((event) => event.type),
      [
        'turn.started',
        'thinking.delta',
        'thinking.completed',
        'text.delta',
        'text.completed',
        'tool.started',
        'tool.output',
        'tool.completed',
        'tool.started',
        'permission.requested',
        'permission.resolved',
        'tool.output',
        'tool.completed',
        'text.delta',
        'text.completed',
        'context.compacted',
        'usage.context',
        'turn.stats',
        'turn.completed',
      ],
    );
    const started = events.filter((event) => event.type === 'tool.started');
    assert.deepEqual(
      started.map((event) => [event.kind, event.title]),
      [
        ['read', 'Read src/a.ts:1-2'],
        ['edit', 'Edit src/a.ts'],
      ],
    );
    const asked = events.find((event) => event.type === 'permission.requested');
    assert.equal(asked?.callId, started[1].callId);
    assert.deepEqual(events.at(-2), {
      type: 'turn.stats',
      turnId: turnIds[0],
      stats: {
        tokensIn: 5842,
        tokensOut: 412,
        tokensPerSecond: 21,
        firstTokenMs: 1900,
        turnMs: 3000,
        contextUsed: 6054,
        contextCapacity: 8192,
        summaries: 1,
        // Reasoning from the streamed fragments, and the rest of the output is reply.
        reasoningTokens: 90,
        replyTokens: 322,
      },
    });
    assert.deepEqual(events.at(-3), {
      type: 'usage.context',
      turnId: turnIds[0],
      usedTokens: 6054,
      capacityTokens: 8192,
    });
    assert.equal(
      readFileSync(join(scratch, 'src/a.ts'), 'utf8'),
      'export const count = 1;\nexport const twice = n * 2;\n',
    );
    assert.equal(result.stopReason, 'done');
    assert.equal(result.failure, null);
    assert.equal(result.assistantText, 'Reading the file.\n\nRenamed n to count.');
    assert.deepEqual(result.changedPaths, ['src/a.ts']);
    assert.equal(result.session?.sessionId, 'local-fixture');
    const system = first.calls[0].chat[0].content ?? '';
    assert.match(
      system,
      /Project outline, most imported files first:\nsrc\/a\.ts\n {2}const n = 1/,
    );
    assert.equal(first.calls[0].chat[1].content, 'What is n?');

    // The first round carried more than 60% of the context, so earlier turns were summarized
    // into a sidecar file. The summary stays out of the thread.
    assert.equal(first.calls.length, 2);
    assert.equal(first.calls[1].tools.length, 0);
    const sidecar = JSON.parse(
      readFileSync(join(home, 'chat', taskId, 'local-summary.json'), 'utf8'),
    );
    assert.equal(sidecar.summary, SUMMARY);
    assert.equal(sidecar.covered, 2);
    assert.ok(!JSON.stringify(events).includes(SUMMARY));

    // The next turn sends the summary in place of the turns it covers.
    const second = fakeModel([{ steps: [{ text: 'Done.' }], stats: {} }], clock);
    const later = [
      ...history,
      { role: 'user', text: 'Rename n to count in src/a.ts.' },
      { role: 'assistant', text: result.assistantText },
    ] satisfies ChatHistoryEntry[];
    // The requested model is not loaded on this turn, so the first loaded one answers. The turn
    // says so once, and the session records the model that answered.
    const fallback = start(second.model, 8192, request(1, { history: later, prompt: 'Thanks.' }), {
      modelKey: 'loaded-fixture',
      fellBack: true,
    });
    const next = await fallback.handle.result;
    assert.deepEqual(fallback.events[1], {
      type: 'provider.notice',
      turnId: turnIds[1],
      level: 'warning',
      message:
        'Local: local-fixture is not loaded, so loaded-fixture answered. Load local-fixture or pick loaded-fixture in the composer.',
    });
    assert.equal(fallback.events.filter((event) => event.type === 'provider.notice').length, 1);
    assert.equal(next.session?.sessionId, 'loaded-fixture');
    assert.equal(next.session?.model, 'loaded-fixture');
    const chat = second.calls[0].chat;
    assert.ok(chat[0].content?.includes(SUMMARY));
    assert.deepEqual(
      chat.slice(1).map((message) => message.content),
      ['Rename n to count in src/a.ts.', result.assistantText, 'Thanks.'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh Local review cannot inherit a writer summary that covers zero messages', async (t) => {
  const { root, home, clock, request } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sidecar = join(home, 'chat', taskId, 'local-summary.json');
  mkdirSync(dirname(sidecar), { recursive: true });
  writeFileSync(
    sidecar,
    JSON.stringify({
      version: 1,
      covered: 0,
      coveredHash: createHash('sha256').update('[]').digest('hex'),
      summary: 'Private tool output.',
    }),
  );
  for (const role of ['reviewer', 'challenger'] as const) {
    const { model, calls } = fakeModel([{ steps: [{ text: 'Findings: 0' }], stats: {} }], clock);
    const turn = start(model, 8192, request(0, { role, readOnly: true }));
    assert.equal((await turn.handle.result).stopReason, 'done');
    assert.doesNotMatch(JSON.stringify(calls[0].chat), /Private tool output/);
  }
});

test('a turn that compacts emits context.compacted and ends with turn.stats carrying the summary count', async () => {
  const { root, home, clock, request } = fixture();
  try {
    // A summary already covers the first two entries, so this turn carries it and then extends it.
    const history: ChatHistoryEntry[] = [
      { role: 'user', text: 'What is n?' },
      { role: 'assistant', text: 'A constant in src/a.ts.' },
      { role: 'user', text: 'Where is it used?' },
      { role: 'assistant', text: 'In twice, on the next line.' },
    ];
    const sidecar = join(home, 'chat', taskId, 'local-summary.json');
    mkdirSync(join(home, 'chat', taskId), { recursive: true });
    writeFileSync(
      sidecar,
      JSON.stringify({
        version: 1,
        covered: 2,
        coveredHash: createHash('sha256')
          .update(JSON.stringify(history.slice(0, 2).map((entry) => [entry.role, entry.text])))
          .digest('hex'),
        summary: 'n is a constant in src/a.ts.',
      }),
    );
    const { model } = fakeModel(
      [
        {
          steps: [{ text: 'Done.' }],
          stats: { promptTokensCount: 6000, predictedTokensCount: 97 },
        },
      ],
      clock,
    );
    const turn = start(model, 8192, request(0, { history }));
    await turn.handle.result;

    assert.deepEqual(
      turn.events.slice(-4).map((event) => event.type),
      ['context.compacted', 'usage.context', 'turn.stats', 'turn.completed'],
    );
    assert.deepEqual(turn.events.at(-4), {
      type: 'context.compacted',
      turnId: turnIds[0],
      summaries: 2,
      coveredTurns: 2,
      usedTokens: 6097,
      capacityTokens: 8192,
    });
    const stats = turn.events.at(-2);
    assert.equal(stats?.type === 'turn.stats' && stats.stats.summaries, 2);
    assert.equal(JSON.parse(readFileSync(sidecar, 'utf8')).count, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tool calls written as text run through the same gate and their results go back', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    const json =
      '<tool_call>{"name": "read_range", "arguments": {"path": "src/a.ts", "start": 1, "end": 2}}</tool_call>';
    const tagged =
      '<tool_call>\n<function=edit>\n<path>src/a.ts</path>\n<parameter=old>\nexport const n = 1;\n</parameter>\n<parameter=new>\nexport const count = 1;\n</parameter>\n</function>\n</tool_call>';
    const stats = (promptTokensCount: number, predictedTokensCount: number) => ({
      promptTokensCount,
      predictedTokensCount,
      tokensPerSecond: 20,
    });
    const { model, calls } = fakeModel(
      [
        {
          // The opening tag arrives split across fragments.
          steps: [
            { reasoning: 'Let me read the file.' },
            { text: 'Reading src/a.ts.\n<tool' },
            { text: json.slice(5, 40) },
            { text: json.slice(40) },
          ],
          stats: stats(900, 40),
        },
        { steps: [{ text: tagged }], stats: stats(1100, 60) },
        {
          steps: [{ text: '<function=read_range><parameter=path>src/a.ts</function>' }],
          stats: stats(1300, 20),
        },
        { steps: [{ text: 'Renamed n to count.' }], stats: stats(1400, 10) },
      ],
      clock,
    );
    const turn = start(model, 8192, request(0));
    const result = await turn.handle.result;
    const { events } = turn;

    assert.deepEqual(
      events.map((event) => event.type),
      [
        'turn.started',
        'thinking.delta',
        'thinking.completed',
        'text.delta',
        'text.completed',
        'tool.started',
        'tool.output',
        'tool.completed',
        'tool.started',
        'permission.requested',
        'permission.resolved',
        'tool.output',
        'tool.completed',
        'provider.notice',
        'text.delta',
        'text.completed',
        'usage.context',
        'turn.stats',
        'turn.completed',
      ],
    );
    const started = events.filter((event) => event.type === 'tool.started');
    assert.deepEqual(
      started.map((event) => [event.kind, event.title]),
      [
        ['read', 'Read src/a.ts:1-2'],
        ['edit', 'Edit src/a.ts'],
      ],
    );
    const asked = events.find((event) => event.type === 'permission.requested');
    assert.equal(asked?.callId, started[1].callId);
    assert.deepEqual(
      events.flatMap((event) => (event.type === 'text.delta' ? [event.text] : [])),
      ['Reading src/a.ts.\n', 'Renamed n to count.'],
    );
    assert.equal(
      readFileSync(join(scratch, 'src/a.ts'), 'utf8'),
      'export const count = 1;\nexport const twice = n * 2;\n',
    );

    // Each result goes back after the model's own words, and the next round starts from there.
    assert.equal(calls.length, 4);
    assert.match(calls[1].chat.at(-2)?.content ?? '', /Reading src\/a\.ts\.\n<tool_call>\{"name"/);
    assert.deepEqual(calls[1].chat.at(-1), {
      role: 'user',
      content:
        '<tool_response>\nsrc/a.ts lines 1-2 of 2\n1: export const n = 1;\n2: export const twice = n * 2;\n</tool_response>',
    });
    assert.match(calls[2].chat.at(-1)?.content ?? '', /^<tool_response>\nEdited src\/a\.ts\./);
    assert.match(calls[3].chat.at(-1)?.content ?? '', /That tool call could not be read/);
    assert.equal(calls[3].chat.length, 8);

    assert.deepEqual(
      events.filter((event) => event.type === 'provider.notice').map((event) => event.message),
      [
        // The unreadable call is a notice, so it stays out of the stored reply.
        'Local: the model wrote a tool call CrewKite could not read. Try again or pick another model.',
      ],
    );
    assert.equal(result.stopReason, 'done');
    assert.equal(result.assistantText, 'Reading src/a.ts.\n\n\nRenamed n to count.');
    assert.deepEqual(result.changedPaths, ['src/a.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a raw Local tool frame fails the turn and stays out of the reply', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    mkdirSync(join(scratch, 'packages/bench/src'), { recursive: true });
    const path = join(scratch, 'packages/bench/src/report.ts');
    const source = "reason: z.enum(['unverified', 'unknown-task']),";
    writeFileSync(path, source);
    const edit =
      '<|start|>assistant<|channel|>commentary to=functions.edit<|constrain|>json<|message|>' +
      JSON.stringify({
        path: 'packages/bench/src/report.ts',
        old: source,
        new: "reason: z.enum(['unverified', 'unknown-task', 'tag-mismatch']),",
      });
    const read =
      'to=functions.read_range<|channel|>commentary json<|message|>' +
      '{"path":"packages/bench/src/runner.ts","start":110,"end":140}';
    const lead = 'The first edit is in place.\n';
    const fencedExample = `A call looks like this.\n\`\`\`text\n${edit}\n\`\`\``;
    const cases: [
      request: Partial<ChatTurnRequest>,
      frame: string,
      before?: string,
      withEdit?: boolean,
    ][] = [
      [{ role: 'fixer' }, edit],
      [{ role: 'assistant', slice: 1 }, edit],
      [{ role: 'assistant' }, edit],
      [{ role: 'reviewer', readOnly: true }, read],
      [{ role: 'fixer' }, read],
      [{ role: 'assistant', slice: 1 }, edit, lead, true],
      [{ role: 'fixer' }, read, 'I checked the file.\r\n'],
      [{ role: 'assistant' }, read, `${fencedExample}\n`],
    ];
    for (const [overrides, frame, before = '', withEdit = false] of cases) {
      const firstEdit: Round = {
        steps: [
          { call: 'edit', args: { path: 'src/a.ts', old: 'const n = 1', new: 'const count = 1' } },
        ],
        stats: {},
      };
      const { model, calls } = fakeModel(
        [
          ...(withEdit ? [firstEdit] : []),
          {
            steps: [
              { text: before.slice(0, -1) },
              { text: `${before.slice(-1)}  ${frame.slice(0, 6)}` },
              { text: frame.slice(6) },
            ],
            stats: {},
          },
        ],
        clock,
      );
      const turn = start(model, 8192, request(0, overrides));
      const result = await turn.handle.result;
      assert.equal(result.stopReason, 'error', overrides.role);
      assert.equal(result.failure?.kind, 'protocol', overrides.role);
      assert.match(result.failure?.message ?? '', /tool call/);
      assert.equal(result.assistantText, before);
      assert.deepEqual(result.changedPaths, withEdit ? ['src/a.ts'] : []);
      assert.equal(calls.length, 1);
      assert.equal(
        turn.events.filter((event) => event.type === 'tool.started').length,
        Number(withEdit),
      );
      assert.equal(
        turn.events.flatMap((event) => (event.type === 'text.delta' ? [event.text] : [])).join(''),
        before,
      );
    }
    for (const quote of [
      `A call looks like this.\n> ${edit}`,
      fencedExample,
      `A call looks like this.\n~~~text\n${read}\n~~~`,
    ]) {
      const { model } = fakeModel(
        [{ steps: Array.from(quote, (text) => ({ text })), stats: {} }],
        clock,
      );
      const turn = start(model, 8192, request(0));
      const result = await turn.handle.result;
      assert.equal(result.stopReason, 'done');
      assert.equal(result.assistantText, quote);
      assert.deepEqual(result.changedPaths, []);
      assert.ok(turn.events.every((event) => event.type !== 'tool.started'));
    }
    assert.equal(readFileSync(path, 'utf8'), source);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refused and failed calls leave room for twelve successful calls', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    const read = { call: 'read_range', args: { path: 'src/a.ts', start: 1, end: 2 } };
    const { model } = fakeModel(
      [
        {
          steps: [
            { ...read, args: { ...read.args, path: '../outside.ts' } },
            { ...read, args: { ...read.args, path: 'src/missing.ts' } },
            ...Array.from({ length: 11 }, () => read),
            {
              call: 'edit',
              args: { path: 'src/a.ts', old: 'const n = 1', new: 'const count = 1' },
            },
            read,
          ],
          stats: {},
        },
        { steps: [{ text: 'Renamed n to count.' }], stats: {} },
      ],
      clock,
    );
    const turn = start(model, 8192, request(0));
    const result = await turn.handle.result;
    const finished = turn.events.filter((event) => event.type === 'tool.completed');
    assert.equal(result.stopReason, 'done');
    assert.deepEqual(result.changedPaths, ['src/a.ts']);
    assert.equal(finished.length, 15);
    assert.equal(finished[0].status, 'error');
    assert.match(finished[0].summary ?? '', /outside the project/);
    assert.equal(finished[1].status, 'error');
    assert.match(finished[1].summary ?? '', /is not a file/);
    assert.ok(finished.slice(2, 14).every((event) => event.status === 'ok'));
    assert.equal(finished[14].status, 'denied');
    assert.match(finished[14].summary ?? '', /Tool limit of 12/);
    assert.match(readFileSync(join(scratch, 'src/a.ts'), 'utf8'), /const count = 1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stop cancels the model mid-turn and ends the turn as stopped', async () => {
  const { root, clock, request } = fixture();
  try {
    let turn: ReturnType<typeof start> | undefined;
    const { model, calls } = fakeModel(
      [
        {
          steps: [
            { text: 'Working.' },
            { call: 'read_range', args: { path: 'src/a.ts', start: 1, end: 1 } },
          ],
          stats: { promptTokensCount: 900, predictedTokensCount: 20, tokensPerSecond: 10 },
        },
        { steps: [{ wait: () => turn?.handle.stop() }, { text: 'Never sent.' }], stats: {} },
      ],
      clock,
    );
    turn = start(model, 8192, request(0));
    const result = await turn.handle.result;

    assert.equal(calls[0].signal?.aborted, true);
    assert.equal(result.stopReason, 'stopped');
    assert.equal(result.failure?.kind, 'stopped');
    assert.equal(result.assistantText, 'Working.');
    assert.deepEqual(turn.events.at(-1), {
      type: 'turn.completed',
      turnId: turnIds[0],
      stopReason: 'stopped',
      failure: result.failure,
    });
    assert.ok(!JSON.stringify(turn.events).includes('Never sent.'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the local client is disposed when the turn ends', async () => {
  const { root, clock, request } = fixture();
  try {
    let turn: ReturnType<typeof start> | undefined;
    const failing: LoadedModelLike = {
      countTokens: async (text) => Math.ceil(text.length / 4),
      act: async () => {
        throw new Error('socket hang up');
      },
    };
    const finishing = fakeModel([{ steps: [{ text: 'Done.' }], stats: {} }], clock).model;
    const stopping = fakeModel(
      [{ steps: [{ wait: () => turn?.handle.stop() }], stats: {} }],
      clock,
    ).model;
    for (const [stopReason, model] of [
      ['done', finishing],
      ['stopped', stopping],
      ['error', failing],
    ] as const) {
      turn = start(model, 8192, request(0));
      const result = await turn.handle.result;
      assert.equal(result.stopReason, stopReason);
      assert.equal(turn.disposals(), 1, stopReason);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a Local turn is done only when its last round found the end of its reply, and any other end is completion-unknown, never a fit failure', async () => {
  const { root, clock, request } = fixture();
  const ended = (stopReason?: string): Round[] => [
    { steps: [{ text: 'Done.' }], stats: { stopReason } as Round['stats'] },
  ];
  try {
    const rows: Array<{ label: string; rounds: Round[]; expected: [string, string | null] }> = [
      { label: 'eosFound', rounds: ended('eosFound'), expected: ['done', null] },
      { label: 'stopStringFound', rounds: ended('stopStringFound'), expected: ['done', null] },
      { label: 'toolCalls', rounds: ended('toolCalls'), expected: ['error', 'completion-unknown'] },
      {
        label: 'userStopped',
        rounds: ended('userStopped'),
        expected: ['error', 'completion-unknown'],
      },
      { label: 'no reason', rounds: ended(), expected: ['error', 'completion-unknown'] },
      { label: 'no round', rounds: [], expected: ['error', 'completion-unknown'] },
    ];
    for (const row of rows) {
      const turn = start(fakeModel(row.rounds, clock).model, 8192, request(0));
      const { stopReason, failure } = await turn.handle.result;
      assert.deepEqual([stopReason, failure?.kind ?? null], row.expected, row.label);
      assert.equal(isLocalFitFailure(failure), false, row.label);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a tool call written as text parses in each form small models use', () => {
  const read = { name: 'read_range', arguments: { path: 'src/a.ts', start: 1, end: 2 } };
  const cases: [form: string, text: string, calls: unknown[], rest: string][] = [
    [
      'json',
      'Reading.\n<tool_call>{"name": "read_range", "arguments": {"path": "src/a.ts", "start": 1, "end": 2}}</tool_call>',
      [read],
      'Reading.\n',
    ],
    [
      'parameter tags',
      '<tool_call><function=read_range><parameter=path>src/a.ts</parameter><parameter=start>1</parameter><parameter=end>2</parameter></function></tool_call>',
      [read],
      '',
    ],
    [
      'a tag per parameter',
      '<tool_call>\n<function=read_range>\n<path>src/a.ts</path>\n<parameter=start>\n1\n</parameter>\n<end>2</end>\n</function>\n</tool_call>',
      [read],
      '',
    ],
    [
      'bare function',
      '<function=search>\n<parameter=pattern>\ndef \n</parameter>\n</function>\nDone.',
      [{ name: 'search', arguments: { pattern: 'def ' } }],
      '\nDone.',
    ],
    [
      'unknown tool',
      '<tool_call>{"name": "list_files", "arguments": {}}</tool_call>',
      ['There is no tool named list_files. Use read_range, search, edit, write, run.'],
      '',
    ],
    [
      'malformed',
      '<tool_call>{"name": "read_range", "arguments": {"path": </tool_call> Then more.',
      [/^That tool call could not be read\./],
      ' Then more.',
    ],
    ['plain text', 'Use a <b> tag when a < b.', [], 'Use a <b> tag when a < b.'],
  ];
  for (const [form, text, calls, rest] of cases) {
    const parsed = parseTextToolCalls(text);
    assert.equal(parsed.calls.length, calls.length, form);
    for (const [index, call] of parsed.calls.entries()) {
      const expected = calls[index];
      if (expected instanceof RegExp) assert.match(call.ok ? '' : call.error, expected, form);
      else
        assert.deepEqual(
          call.ok ? { name: call.name, arguments: call.arguments } : call.error,
          expected,
          form,
        );
    }
    assert.equal(parsed.rest, rest, form);
  }
});

test('the reply budget follows the reported context: compact when short, refuse when still short, report a cut reply', async () => {
  const roots: string[] = [];
  try {
    // Every count below is an input. Under this tokenizer the framing and the project outline
    // count one token each, a summary section one, and each message eight more for its role
    // markers. R is the context less the prompt less a 256 token margin, and a turn needs R of at
    // least the larger of 2,048 and 30% of the context.
    // The orchestrator's fit rule: room is 8,192 less the 256 margin, the 2,458 token reply floor,
    // the 1,474 token outline share and 300 for the summary, which leaves 3,704 tokens of files.
    for (const [files, context, image, fits] of [
      [[{ path: 'a.ts', bytes: 11_112 }], 8192, false, true],
      [[{ path: 'a.ts', bytes: 11_113 }], 8192, false, false],
      [
        [
          { path: 'a.ts', bytes: 5_000 },
          { path: 'b.ts', bytes: 6_113 },
        ],
        8192,
        false,
        false,
      ],
      [[{ path: 'a.ts', bytes: 10 }], 8192, true, false],
      [[{ path: 'a.ts', bytes: 10 }], 2048, false, false],
      [[{ path: 'a.ts', bytes: 300_000 }], 1_048_576, false, true],
    ] as const)
      assert.equal(localSliceFits(files, context, image), fits, JSON.stringify([files, context]));
    const prompt = 'Rename n to count in src/a.ts.';
    const floor = (context: number) => Math.max(2048, Math.ceil(context * 0.3));
    const framing = 1 + 8 + 1;
    const figure = (value: number) => value.toLocaleString('en-US');
    type Row = {
      label: string;
      context: number;
      message: number;
      /** What the whole conversation would leave for the reply. Absent: no earlier turns. */
      leaves?: number;
      reasoningBudget?: boolean;
      rounds?: Round[];
      expect: 'compacts' | 'refuses' | 'cut';
    };
    const rows: Row[] = [
      {
        label: '8,192 leaving 1,500',
        context: 8192,
        message: 100,
        leaves: 1500,
        expect: 'compacts',
      },
      {
        label: '8,192 with a message too large',
        context: 8192,
        message: 7000,
        leaves: 1500,
        expect: 'refuses',
      },
      {
        label: '1,048,576 leaving 300,000',
        context: 1_048_576,
        message: 100,
        leaves: 300_000,
        reasoningBudget: true,
        expect: 'compacts',
      },
      {
        label: '1,048,576 with a message too large',
        context: 1_048_576,
        message: 900_000,
        expect: 'refuses',
      },
      {
        label: '8,192 cut at the output limit',
        context: 8192,
        message: 8192 - 256 - 4600 - framing - 8,
        rounds: [
          {
            steps: [
              { reasoning: 'Thinking.', tokens: 3900 },
              { text: 'Partial reply.', tokens: 700 },
            ],
            stats: { stopReason: 'maxPredictedTokensReached', predictedTokensCount: 4600 },
          },
        ],
        expect: 'cut',
      },
    ];
    for (const row of rows) {
      // A fresh thread per row, so no row starts from the summary another one wrote.
      const { root, clock, request } = fixture();
      roots.push(root);
      const { context, message } = row;
      // Two earlier turns of equal size that make the whole prompt leave `leaves` for the reply.
      const turn =
        row.leaves === undefined
          ? 0
          : (context - 256 - row.leaves - framing - (message + 8)) / 2 - 8;
      const history: ChatHistoryEntry[] =
        row.leaves === undefined
          ? []
          : [
              { role: 'user', text: 'Earlier question.' },
              { role: 'assistant', text: 'Earlier answer.' },
            ];
      const sizes = new Map([
        [prompt, message],
        ['Earlier question.', turn],
        ['Earlier answer.', turn],
      ]);
      const { model, calls } = fakeModel(
        row.rounds ?? [{ steps: [{ text: 'Done.' }], stats: {} }],
        clock,
        (text) => sizes.get(text) ?? 1,
      );
      const turnStart = start(model, context, request(0, { prompt, history }), {
        reasoningBudget: row.reasoningBudget === true,
      });
      const result = await turnStart.handle.result;
      const { events } = turnStart;
      assert.equal(result.stopReason, 'done', row.label);
      if (row.expect === 'refuses') {
        // The framing and the message alone leave too little, so folding earlier turns cannot help
        // and the model is never called.
        const tokens = framing - 1 + message + 8;
        const sentence = `This request takes ${figure(tokens)} tokens of the Local model's ${figure(context)} token context and leaves ${figure(Math.max(0, context - tokens - 256))} for the reply, short of the ${figure(floor(context))} it needs. Send a smaller first step, such as one file or one function.`;
        assert.equal(calls.length, 0, row.label);
        assert.equal(result.assistantText, sentence, row.label);
        continue;
      }
      if (row.expect === 'compacts') {
        // The summary call comes first, then the turn runs with the summary in place of the turns.
        assert.equal(calls[0].tools.length, 0, row.label);
        const compacted = events.findIndex((event) => event.type === 'context.compacted');
        const answered = events.findIndex((event) => event.type === 'text.delta');
        assert(compacted >= 0 && compacted < answered, row.label);
        const turnCall = calls[1];
        assert.ok(turnCall.chat[0].content?.includes(SUMMARY), row.label);
        assert.deepEqual(
          turnCall.chat.slice(1).map((entry) => entry.content),
          [prompt],
          row.label,
        );
        const replyTokens = context - 256 - (framing + 1 + message + 8);
        assert.equal(turnCall.maxTokens, replyTokens, row.label);
        assert(replyTokens >= floor(context), row.label);
        assert.equal(
          turnCall.reasoningBudget,
          row.reasoningBudget ? Math.floor(replyTokens / 2) : undefined,
          row.label,
        );
        assert.equal(result.outputLimit, undefined, row.label);
        continue;
      }
      // The reply hit R. The counts go back so the service can say where the output went.
      assert.equal(calls[0].maxTokens, 4600, row.label);
      assert.equal(calls[0].reasoningBudget, undefined, row.label);
      const limit = { reasoningTokens: 3900, replyTokens: 700, allowedTokens: 4600 };
      assert.deepEqual(result.outputLimit, limit, row.label);
      const completed = events.at(-1);
      assert.deepEqual(
        completed?.type === 'turn.completed' && completed.outputLimit,
        limit,
        row.label,
      );
      assert.equal(result.assistantText, 'Partial reply.', row.label);
      assert(!events.some((event) => event.type === 'provider.notice'), row.label);
    }
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test('files reach a Local turn as images on a vision model and as inlined text, and anything else is refused before act', async () => {
  const { root, home, clock, request } = fixture();
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]);
    const store = (name: string, mimeType: string, body: string | Buffer) => {
      const id = createHash('sha256').update(body).digest('hex');
      const path = join(home, 'chat', taskId, 'files', id, name);
      mkdirSync(join(home, 'chat', taskId, 'files', id), { recursive: true });
      writeFileSync(path, body);
      return { attachment: { id, name, mimeType, bytes: Buffer.byteLength(body) }, path };
    };
    const shot = store('shot.png', 'image/png', png);
    const notes = store('notes.md', 'text/markdown', '# Notes\nn is the count.\n');
    const report = store('report.pdf', 'application/pdf', '%PDF-1.7 fixture');
    const latin = store('latin.txt', 'text/plain', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    // Text shares what the prompt may hold: the context less the margin and the reply floor, at
    // eight bytes a token. One byte more goes by name alone.
    const room = (8192 - 256 - Math.max(2048, Math.ceil(8192 * 0.3))) * 8;
    const big = store('big.log', 'text/plain', 'x'.repeat(room + 1));
    const inlined =
      'Attached to this message: notes.md (text/markdown, 24 bytes). Its full content follows. It is not in the scratch copy, so do not read or search for it on disk.\n```\n# Notes\nn is the count.\n```';
    const notice = (event: AgentEvent) => (event.type === 'provider.notice' ? event.message : []);
    const rows: Array<{
      vision: boolean;
      files: NonNullable<ChatTurnRequest['files']>;
      message?: string;
      prepared: { name: string; base64: string }[];
      failure: string | null;
      notices?: string[];
    }> = [
      {
        // The packet lists earlier files, so an earlier PDF and an earlier image on a model
        // without vision are left out here and do not refuse the turn.
        vision: false,
        files: [{ ...shot, earlier: true }, { ...report, earlier: true }, notes],
        message: `Rename n to count in src/a.ts.\n\nFiles attached to this message:\n${inlined}`,
        prepared: [],
        failure: null,
      },
      {
        // A text file larger than the context can hold is never read and goes by name alone.
        vision: false,
        files: [big],
        message: `Rename n to count in src/a.ts.\n\nFiles attached to this message:\nbig.log, text/plain, ${byteSize(room + 1)}, too large for this model's context, so its content is not in this message`,
        prepared: [],
        failure: null,
        notices: ["Local: too large for the model's context, sent by name only: big.log."],
      },
    ];
    for (const row of [
      ...rows,
      {
        // The image rides on the person's message and the text file follows its words.
        vision: true,
        files: [shot, notes],
        message: `Rename n to count in src/a.ts.\n\nFiles attached to this message:\nshot.png, image/png, 10 bytes, sent as an image with this message\n${inlined}`,
        prepared: [{ name: 'shot.png', base64: png.toString('base64') }],
        failure: null,
      },
      {
        vision: false,
        files: [shot],
        prepared: [],
        failure: 'Local cannot take shot.png: the loaded model local-fixture does not take images.',
      },
      {
        vision: true,
        files: [report, latin],
        prepared: [],
        failure:
          'Local cannot take report.pdf: Local takes images and text files, and this file is application/pdf; latin.txt: it is not UTF-8 text.',
      },
    ]) {
      const { model, calls } = fakeModel([{ steps: [{ text: 'Seen.' }], stats: {} }], clock);
      const turn = start(model, 8192, request(0, { files: row.files }), { vision: row.vision });
      const result = await turn.handle.result;
      assert.deepEqual(turn.prepared, row.prepared, row.failure ?? 'accepted');
      if (row.failure === null) {
        const message = calls[0].chat.at(-1);
        assert.equal(message?.content, row.message);
        assert.deepEqual(message?.images ?? [], row.prepared);
        assert.equal(result.stopReason, 'done');
        if ('notices' in row && row.notices)
          for (const expected of row.notices)
            assert(turn.events.flatMap(notice).includes(expected), expected);
        continue;
      }
      // Refused before the model ran, so no round and no stats.
      assert.equal(calls.length, 0, row.failure);
      assert.deepEqual(
        turn.events.map((event) => event.type),
        ['turn.started', 'turn.completed'],
      );
      assert.equal(result.stopReason, 'error');
      assert.equal(result.failure?.kind, 'attachment-rejected');
      assert.equal(result.failure?.message, row.failure);
      assert.equal(result.failure?.nextAction, 'Try another provider for these files.');
      assert.equal(turn.disposals(), 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a command the local model runs holds Git to the scratch copy', {
  skip:
    process.platform === 'win32' && 'Local commands need /bin/sh, and Local is not on Windows yet',
}, async () => {
  const { root, clock, request } = fixture();
  try {
    const { model } = fakeModel(
      [
        {
          steps: [{ call: 'run', args: { command: 'printf "<%s>" "$GIT_CEILING_DIRECTORIES"' } }],
          stats: {},
        },
        { steps: [{ text: 'Seen.' }], stats: {} },
      ],
      clock,
    );
    const turn = start(model, 8192, request(0));
    await turn.handle.result;
    const output = turn.events.flatMap((event) =>
      event.type === 'tool.output' ? [event.chunk] : [],
    );
    assert(output.join('').includes(`<${realpathSync.native(root)}>`), output.join(''));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('at night a command goes to the sandbox with no question, and never to a shell here', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    const { model, calls } = fakeModel(
      [
        { steps: [{ call: 'run', args: { command: 'echo > here' } }], stats: {} },
        { steps: [{ text: 'Seen.' }], stats: {} },
      ],
      clock,
    );
    const asked: unknown[] = [];
    const sandboxed: ChatTurnRequest['sandboxed'] = async (...call) => {
      asked.push(call);
      return { ok: false, text: 'exit 1\nno such file' };
    };
    const turn = start(model, 8192, request(0, { sandboxed }));
    await turn.handle.result;
    assert.deepEqual(asked, [
      ['echo > here', { characters: 64 * 1024, lines: 60 }, calls[0].signal],
    ]);
    const run = calls[0].tools.find((tool) => tool.name === 'run');
    for (const text of [calls[0].chat[0].content, run?.description]) {
      assert.match(text ?? '', /540 seconds/);
      assert.doesNotMatch(text ?? '', /120 seconds?|approves each command|declines a call/);
    }
    assert.equal(existsSync(join(scratch, 'here')), false);
    const seen = turn.events.filter(({ type }) => /^(tool|permission)/.test(type));
    assert.deepEqual(
      seen.map((event) => event.type),
      ['tool.started', 'tool.output', 'tool.completed'],
    );
    assert.deepEqual(
      turn.events.flatMap((event) => (event.type === 'tool.output' ? [event.chunk] : [])),
      ['exit 1\nno such file'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A file of 120 lines of about 80 characters, the most one read returns: about 10 KB.
const largeFile = (name: string) =>
  Array.from({ length: 120 }, (_, line) => `export const ${name}${line} = '${'x'.repeat(60)}';`)
    .join('\n')
    .concat('\n');
const BRIEF =
  'Goal: Add tax to the order total.\n\nTask: Use TAX_RATE in orderTotal and round to the cent.\n\nFiles:\nsrc/f1.ts\nsrc/f2.ts\nsrc/f3.ts\nsrc/f4.ts';
const readOf = (file: number): Round['steps'][number] => ({
  call: 'read_range',
  args: { path: `src/f${file}.ts`, start: 1, end: 120 },
});

test('a Local slice keeps read room and falls back to the measured outline', async () => {
  const { root, request, clock } = fixture();
  try {
    for (const fits of [true, false]) {
      const source = `Full source. ${'scope '.repeat(fits ? 1 : 3500)}`;
      const { model, calls } = fakeModel([{ steps: [{ text: 'Done.' }], stats: {} }], clock);
      const { handle } = start(
        model,
        8192,
        request(0, { slice: 1, localSliceScope: { text: source, outline: 'Scoped outline.' } }),
      );
      await handle.result;
      const system = calls[0]?.chat[0]?.content;
      assert.ok(system);
      assert.ok(system.includes(fits ? 'Full source.' : 'Scoped outline.'));
      assert.ok(!system.includes(fits ? 'Scoped outline.' : 'Full source.'));
      assert.doesNotMatch(system, /Project outline, most imported files first/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a slice that reads past an 8,192 context folds its reads into the summary and still answers', async () => {
  const { root, scratch, home, clock, request } = fixture();
  try {
    for (const file of [1, 2, 3, 4])
      writeFileSync(join(scratch, `src/f${file}.ts`), largeFile(`f${file}_`));
    // Four whole-file reads, then the reasoning runs into the end of the window, as on Flint.
    const { model, calls } = fakeModel(
      [
        {
          steps: [{ reasoning: 'Read the four files.', tokens: 300 }, readOf(1)],
          stats: { promptTokensCount: 900, predictedTokensCount: 320 },
        },
        { steps: [readOf(2)], stats: { promptTokensCount: 4200, predictedTokensCount: 20 } },
        { steps: [readOf(3)], stats: { promptTokensCount: 7500, predictedTokensCount: 20 } },
        { steps: [readOf(4)], stats: { promptTokensCount: 7900, predictedTokensCount: 20 } },
        {
          steps: [{ reasoning: 'Weigh every file.', tokens: 2160 }],
          stats: {
            stopReason: 'contextLengthReached',
            promptTokensCount: 7900,
            predictedTokensCount: 292,
          },
        },
        {
          steps: [{ text: 'orderTotal now applies TAX_RATE and rounds to the cent.', tokens: 40 }],
          stats: { promptTokensCount: 1400, predictedTokensCount: 40 },
        },
      ],
      clock,
    );
    const summary = join(home, 'chat', taskId, 'local-summary.json');
    mkdirSync(dirname(summary), { recursive: true });
    writeFileSync(summary, 'Existing thread summary.');
    const turn = start(model, 8192, request(0, { prompt: BRIEF, slice: 3 }), {
      reasoningBudget: true,
    });
    const result = await turn.handle.result;
    const { events } = turn;

    assert.equal(result.stopReason, 'done');
    assert.equal(result.failure, null);
    assert.equal(result.assistantText, 'orderTotal now applies TAX_RATE and rounds to the cent.');
    // The turn call, the fold of the four reads, and the turn again on the folded prompt.
    assert.deepEqual(
      calls.map((call) => call.tools.length > 0),
      [true, false, true],
    );
    // Each call to the turn asks for R of its own prompt, and half of R for reasoning.
    for (const call of [calls[0], calls[2]]) {
      assert.equal(typeof call.maxTokens, 'number');
      assert.ok((call.maxTokens as number) >= 2458);
      assert.equal(call.reasoningBudget, Math.floor((call.maxTokens as number) / 2));
    }
    const folded = calls[1].chat.at(-1)?.content ?? '';
    assert.match(folded, /^Request:\nGoal: Add tax to the order total\./);
    for (const file of [1, 2, 3, 4]) assert.ok(folded.includes(`Read src/f${file}.ts:1-120:\n`));
    // The turn goes on with the summary in place of the raw results.
    const again = calls[2].chat;
    assert.equal(again.length, 2);
    assert.ok(again[0].content?.includes(`Summary of tool results from this turn:\n${SUMMARY}`));
    assert.ok(again[1].content?.startsWith(BRIEF));
    assert.ok(
      again[1].content?.endsWith('Go on from it: read only what is still missing, then answer.'),
    );
    assert.ok(!again.some((entry) => entry.content?.includes("export const f1_0 = '")));
    const compacted = events.findIndex((event) => event.type === 'context.compacted');
    const answered = events.findIndex((event) => event.type === 'text.delta');
    assert.ok(compacted >= 0 && compacted < answered);
    assert.deepEqual(events[compacted], {
      type: 'context.compacted',
      turnId: turnIds[0],
      summaries: 1,
      coveredTurns: 1,
      usedTokens: 8192,
      capacityTokens: 8192,
    });
    const stats = events.find((event) => event.type === 'turn.stats');
    assert.equal(stats?.type === 'turn.stats' && stats.stats.summaries, 1);
    assert.equal(readFileSync(summary, 'utf8'), 'Existing thread summary.');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a context-denied Local planner folds once when it has evidence and no plan', async () => {
  const { root, scratch, clock, request } = fixture();
  const proposal = [
    '```json plan',
    JSON.stringify({
      planId: 'p1',
      goal: 'Update the order total.',
      slices: [
        {
          id: 1,
          title: 'Update the total',
          brief: 'Read the total and apply the change.',
          files: ['src/f2.ts'],
          depends: [],
          difficulty: 'easy',
          readOnly: false,
        },
      ],
    }),
    '```',
  ].join('\n');
  const prose = 'I need more source before I can finish.';
  try {
    writeFileSync(join(scratch, 'src/f1.ts'), largeFile('initial_'));
    writeFileSync(join(scratch, 'src/f2.ts'), largeFile('remaining_'));
    for (const { first, resumed, initial } of [
      { first: prose, resumed: proposal, initial: 1 },
      { first: prose, resumed: 'The source explains how the total is calculated.', initial: 1 },
      { first: proposal, resumed: null, initial: 1 },
      { first: prose, resumed: null, initial: 3 },
    ]) {
      const { model, calls } = fakeModel(
        [
          { steps: [readOf(initial)], stats: {} },
          {
            steps: [{ reasoning: 'Inspect the relevant file.', tokens: 6000 }, readOf(2)],
            stats: {},
          },
          { steps: [{ text: first }], stats: { promptTokensCount: 6500 } },
          ...(resumed
            ? [
                { steps: [readOf(2)], stats: {} },
                { steps: [{ text: resumed }], stats: {} },
              ]
            : []),
        ],
        clock,
      );
      const turn = start(
        model,
        8192,
        request(0, {
          role: 'orchestrator',
          readOnly: true,
          prompt: 'Inspect how the order total works.',
        }),
        { reasoningBudget: true },
      );
      const result = await turn.handle.result;
      assert.equal(result.stopReason, 'done');
      assert.equal(result.assistantText, resumed ?? first);
      assert.deepEqual(
        calls.map(({ tools }) => tools.length > 0),
        resumed ? [true, false, true] : [true],
      );
      if (resumed) assert.ok(calls[1].chat.at(-1)?.content?.includes('Read src/f1.ts'));
      assert.ok(
        turn.events.some(
          (event) =>
            event.type === 'tool.completed' &&
            event.status === 'denied' &&
            event.summary?.includes('context is full'),
        ),
      );
      assert.equal(
        turn.events.filter((event) => event.type === 'context.compacted').length,
        resumed ? 1 : 0,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the Local planner can finish after an unparsed tool frame without running that call', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    writeFileSync(join(scratch, 'src/f1.ts'), 'export const ready = true;\n');
    const analysisFrame =
      '<|start|>assistant<|channel|>analysis to=functions.write<|channel|>commentary json<|message|>';
    const assistantFrame =
      '<|start|>assistant to=functions.write<|channel|>commentary json<|message|>';
    const args = '{"path":"unexpected.txt","content":"must not be written"}';
    const plan = {
      planId: 'p1',
      goal: 'Prepare the change',
      slices: [
        {
          id: 1,
          title: 'Rename the count',
          brief: 'Rename n to count.',
          files: ['src/a.ts'],
          depends: [],
          difficulty: 'easy',
          readOnly: false,
          doneWhen: [],
        },
      ],
    };
    const final = `\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``;
    for (const [frame, recovery] of [
      [analysisFrame, 'plan'],
      [assistantFrame, 'plan'],
      [assistantFrame, 'frame'],
      [analysisFrame, 'truncated'],
    ] as const) {
      const { model, calls } = fakeModel(
        [
          { steps: [readOf(1)], stats: {} },
          {
            steps: [{ text: frame.slice(0, 6) }, { text: frame.slice(6) }, { text: args }],
            stats: {},
          },
          {
            steps: [{ text: recovery === 'frame' ? frame + args : final }],
            stats: recovery === 'truncated' ? { stopReason: 'maxPredictedTokensReached' } : {},
          },
        ],
        clock,
        undefined,
        true,
      );
      const turn = start(model, 8192, request(0, { role: 'orchestrator', readOnly: true }));
      const result = await turn.handle.result;
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1].tools, []);
      assert.doesNotMatch(calls[1].chat[0].content ?? '', /You work through tools|Call one tool/);
      const synthesis = calls[1].chat.at(-1)?.content ?? '';
      assert.ok(synthesis.includes('Read results [observation]'));
      assert.match(synthesis, /> .*export const ready = true/);
      assert.doesNotMatch(synthesis, /functions.write|unexpected.txt/);
      assert.equal(turn.events.filter((event) => event.type === 'tool.started').length, 1);
      if (recovery !== 'plan') {
        assert.equal(result.stopReason, 'error');
        assert.equal(result.failure?.kind, 'protocol');
      } else {
        assert.equal(result.stopReason, 'done');
        assert.equal(result.assistantText, final);
      }
      assert.ok(
        turn.events
          .filter((event) => event.type === 'text.delta')
          .every((event) => !event.text.includes('functions.write')),
      );
    }

    const exhausted = fakeModel(
      [
        { steps: [{ text: 'I will inspect the files.' }, readOf(1)], stats: {} },
        ...Array.from({ length: 12 }, () => ({ steps: [readOf(1)], stats: {} })),
        { steps: [{ text: '  ' }], stats: {} },
        { steps: [{ text: final }], stats: {} },
      ],
      clock,
      undefined,
      true,
    );
    const before = start(
      exhausted.model,
      8192,
      request(0, { role: 'orchestrator', readOnly: true }),
    );
    assert.equal((await before.handle.result).stopReason, 'done');
    assert.equal(exhausted.calls.length, 2);
    assert.deepEqual(exhausted.calls[1].tools, []);
    assert.ok(
      before.events.some(
        (event) => event.type === 'tool.completed' && event.summary?.includes('Tool limit'),
      ),
    );

    const discussion = `The protocol example starts with \`${analysisFrame}\`.`;
    const { model, calls } = fakeModel([{ steps: [{ text: discussion }], stats: {} }], clock);
    const turn = start(model, 8192, request(0, { role: 'orchestrator', readOnly: true }));
    assert.equal((await turn.handle.result).assistantText, discussion);
    assert.equal(calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a Local planner resolves one path while preserving its draft', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    writeFileSync(join(scratch, 'src/f1.ts'), 'export const found = true;\n');
    const missing = 'other/f1.ts';
    const slices = ['src/f1.ts', missing].map((path, index) => ({
      id: index + 1,
      title: `Change slice ${index + 1}`,
      brief: 'Make the requested change.',
      files: [path],
      depends: index ? [1] : [],
      difficulty: 'easy',
      readOnly: false,
    }));
    const draft = { planId: 'p1', goal: 'Change the first file.', slices };
    const raw = `<|channel|>final <|constrain|>Plan<|message|>${JSON.stringify(draft)}`;
    for (const [index, expected] of ['src/f1.ts', missing, null].entries()) {
      const { model, calls } = fakeModel(
        [
          { steps: [{ text: 'I will read the existing file.' }, readOf(1)], stats: {} },
          { steps: [{ text: raw }], stats: {} },
          { steps: [{ text: JSON.stringify({ choice: index + 1 }) }], stats: {} },
        ],
        clock,
        undefined,
        true,
      );
      const turn = start(
        model,
        8192,
        request(0, {
          role: 'orchestrator',
          readOnly: true,
          localPlan: { request: draft.goal, checks: ['custom:4'], required: false },
        }),
        { structuredOutput: true },
      );
      const result = await turn.handle.result;
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1].tools, []);
      assert.ok(calls[1].structured);
      assert.match(
        calls[1].chat.at(-1)?.content ?? '',
        /src\/f1\.ts.*Create the named file.*Path unresolved/,
      );
      if (expected === null) {
        assert.equal(result.stopReason, 'error');
        assert.match(result.failure?.message ?? '', /unresolved path: "other\/f1\.ts"/);
        assert.equal(result.assistantText, '');
        continue;
      }
      assert.equal(result.stopReason, 'done', JSON.stringify(result.failure));
      const decoded: {
        planId: string;
        slices: ((typeof slices)[number] & { doneWhen: string[] })[];
      } = JSON.parse(result.assistantText.split('\n')[1]);
      assert.equal(decoded.planId, draft.planId);
      assert.deepEqual(
        decoded.slices.map(({ id, title, brief, depends }) => ({ id, title, brief, depends })),
        slices.map(({ id, title, brief, depends }) => ({ id, title, brief, depends })),
      );
      assert.deepEqual(decoded.slices[1].files, [expected]);
      assert.deepEqual(decoded.slices[1].doneWhen, ['custom:4']);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a raw planning frame gets one guarded read round and a schema for the final plan', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    writeFileSync(join(scratch, 'src/f1.ts'), 'export const ready = true;');
    const raw =
      '<|start|>assistant to=functions.write<|channel|>commentary json<|message|>{"path":"unexpected.txt","content":"bad"}';
    const plan = {
      planId: 'p1',
      goal: 'Update ready.',
      slices: [
        {
          id: 1,
          title: 'Change ready',
          brief: 'Set ready to false.',
          files: ['src/f1.ts'],
          depends: [],
          difficulty: 'easy',
          readOnly: false,
        },
      ],
    };
    const { model, calls } = fakeModel(
      [
        { steps: [{ text: raw }], stats: {} },
        { steps: [readOf(1)], stats: {} },
        { steps: [{ text: raw }], stats: {} },
        { steps: [{ text: JSON.stringify(plan) }], stats: {} },
      ],
      clock,
      undefined,
      true,
    );
    const turn = start(
      model,
      8192,
      request(0, {
        role: 'orchestrator',
        readOnly: true,
        localPlan: { request: plan.goal, checks: [], required: true },
      }),
      { structuredOutput: true },
    );
    const result = await turn.handle.result;
    assert.equal(result.stopReason, 'done');
    assert.equal(calls.length, 3);
    assert.equal(calls[1].toolChoice?.mode, 'required');
    assert.equal(
      calls[1].tools.some((tool) => tool.name === 'write'),
      false,
    );
    assert.deepEqual(calls[1].chat[0], calls[0].chat[0]);
    assert.deepEqual(calls[2].tools, []);
    assert.partialDeepStrictEqual(calls[2].structured, {
      type: 'json',
      jsonSchema: { required: ['planId', 'goal', 'slices'] },
    });
    assert.match(result.assistantText, /json plan/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a scripted planning decline retries once while a discussion reply finishes', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    writeFileSync(join(scratch, 'src/f1.ts'), 'export const ready = true;\n');
    const refusal = "I'm sorry, but I can't complete that task.";
    const discussion = 'The ready flag is set in src/f1.ts.';
    const plan = {
      planId: 'p1',
      goal: 'Update ready.',
      slices: [
        {
          id: 1,
          title: 'Change ready',
          brief: 'Set ready to false.',
          files: ['src/f1.ts'],
          depends: [],
          difficulty: 'easy',
          readOnly: false,
        },
      ],
    };
    for (const row of [
      { initial: refusal, next: JSON.stringify(plan), done: true, count: 2 },
      { initial: refusal, next: refusal, done: false, count: 2 },
      { initial: discussion, next: refusal, done: true, count: 1 },
    ]) {
      const { model, calls } = fakeModel(
        [row.initial, row.next].map((text) => ({ steps: [{ text }], stats: {} })),
        clock,
        undefined,
        true,
      );
      const turn = start(
        model,
        8192,
        request(0, {
          role: 'orchestrator',
          readOnly: true,
          localPlan: { request: plan.goal, checks: [], required: false },
        }),
      );
      const result = await turn.handle.result;
      assert.equal(calls.length, row.count);
      assert.equal(result.stopReason, row.done ? 'done' : 'error');
      if (row.count === 2) {
        assert.deepEqual(calls[1].tools, []);
        assert.match(calls[1].chat.at(-1)?.content ?? '', /First decide which.*src\/f1\.ts/s);
      }
      if (row.initial === discussion) assert.equal(result.assistantText, discussion);
      else if (row.done) assert.match(result.assistantText, /json plan.*"planId":"p1"/s);
      else assert.equal(result.assistantText, '');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('without a reasoning budget a read gets only the room above the reply floor, then the model answers', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    for (const file of [1, 2, 3, 4])
      writeFileSync(join(scratch, `src/f${file}.ts`), largeFile(`f${file}_`));
    const { model, calls } = fakeModel(
      [
        {
          steps: [{ reasoning: 'Read the files.', tokens: 20 }, readOf(1)],
          stats: { promptTokensCount: 900, predictedTokensCount: 320 },
        },
        { steps: [readOf(2)], stats: { promptTokensCount: 4300, predictedTokensCount: 20 } },
        {
          steps: [{ reasoning: 'Look for the next rows.', tokens: 200 }, readOf(3)],
          stats: { promptTokensCount: 5400, predictedTokensCount: 220 },
        },
        {
          steps: [{ text: 'f1 holds the first rows and f2 starts the second set.', tokens: 20 }],
          stats: { promptTokensCount: 5450, predictedTokensCount: 20 },
        },
      ],
      clock,
    );
    const turn = start(model, 8192, request(0, { prompt: BRIEF, slice: 3 }));
    const result = await turn.handle.result;
    const { events } = turn;

    assert.equal(result.stopReason, 'done');
    assert.equal(result.assistantText, 'f1 holds the first rows and f2 starts the second set.');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].reasoningBudget, undefined);
    const outputs = events.flatMap((event) => (event.type === 'tool.output' ? [event.chunk] : []));
    // The first read fits whole, the second ends at a line boundary, and the third never runs.
    assert.equal(outputs.length, 2);
    assert.ok(outputs[0].endsWith(`export const f1_119 = '${'x'.repeat(60)}';`));
    const page = /^src\/f2\.ts lines 1-(\d+) of 120\n/.exec(outputs[1]);
    assert.ok(page);
    const last = Number(page[1]);
    assert.ok(last > 0 && last < 120);
    assert.ok(
      outputs[1].endsWith(
        `\n${last}: export const f2_${last - 1} = '${'x'.repeat(60)}';\nNext start: ${last + 1}`,
      ),
    );
    const completed = events.flatMap((event) => (event.type === 'tool.completed' ? [event] : []));
    assert.deepEqual(
      completed.map((event) => [event.status, event.summary]),
      [
        ['ok', 'src/f1.ts lines 1-120 of 120'],
        ['ok', `src/f2.ts lines 1-${last} of 120`],
        ['denied', 'The context is full. The model answers now.'],
      ],
    );
    assert.ok(!events.some((event) => event.type === 'context.compacted'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a Local slice or side question that cannot fit fails with the counts, and an ordinary turn still gets the line', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    for (const file of [1, 2, 3, 4])
      writeFileSync(join(scratch, `src/f${file}.ts`), largeFile(`f${file}_`));
    // The brief alone leaves less than the reply floor.
    const huge = (text: string) => (text.startsWith('Goal:') ? 7000 : Math.ceil(text.length / 4));
    for (const more of [{ slice: 3 }, { role: 'ask' as const }, {}]) {
      const { model, calls } = fakeModel([], clock, huge);
      const turn = start(model, 8192, request(0, { prompt: BRIEF, ...more }));
      const result = await turn.handle.result;
      assert.equal(calls.length, 0);
      if (Object.keys(more).length === 0) {
        assert.equal(result.stopReason, 'done');
        assert.match(result.assistantText, /Send a smaller first step/);
        continue;
      }
      assert.equal(result.stopReason, 'error');
      assert.ok(isLocalFitFailure(result.failure));
      assert.match(
        result.failure?.message ?? '',
        /^This request takes 7,\d{3} tokens of the Local model's 8,192 token context and leaves \d+ for the reply, short of the 2,458 it needs\.$/,
      );
    }
    // Reads that fill the window again after both folds end the slice the same way.
    const filling = (file: number): Round[] => [
      { steps: [readOf(file)], stats: {} },
      {
        steps: [{ reasoning: 'More.', tokens: 2000 }],
        stats: { stopReason: 'contextLengthReached' },
      },
    ];
    const { model, calls } = fakeModel([...filling(1), ...filling(2), ...filling(3)], clock);
    const turn = start(model, 8192, request(1, { prompt: BRIEF, slice: 3 }), {
      reasoningBudget: true,
    });
    const result = await turn.handle.result;
    assert.equal(calls.filter((call) => call.tools.length === 0).length, 2);
    assert.equal(result.stopReason, 'error');
    assert.ok(isLocalFitFailure(result.failure));
    assert.equal(result.failure?.message, "The turn filled the Local model's 8,192 token context.");
    assert.equal(turn.events.filter((event) => event.type === 'context.compacted').length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh Local builder or a raw call gets one bounded proposal through the edit gate', async () => {
  for (const retryEmpty of [true, false]) {
    const { root, scratch, clock, request } = fixture();
    try {
      const path = 'src/a.ts';
      const raw =
        'to=functions.edit<|channel|>commentary json<|message|>{"path":"src/a.ts","old":"1","new":"9"}';
      const proposal = { edits: [{ path, old: 'const n = 1', new: 'const n = 2' }] };
      const { model, calls } = fakeModel(
        [
          ...(retryEmpty ? [] : [{ steps: [{ text: raw }], stats: {} }]),
          { steps: [{ text: JSON.stringify(proposal) }], stats: {} },
        ],
        clock,
        undefined,
        true,
      );
      const turn = start(
        model,
        8192,
        request(0, {
          slice: 1,
          localSliceScope: {
            paths: [path],
            outline: path,
            text: readFileSync(join(scratch, path), 'utf8'),
            retryEmpty,
          },
        }),
        { structuredOutput: true },
      );
      const result = await turn.handle.result;
      assert.equal(result.stopReason, 'done', result.failure?.message);
      assert.deepEqual(result.changedPaths, [path]);
      assert.match(readFileSync(join(scratch, path), 'utf8'), /const n = 2/);
      assert.equal(turn.events.filter((event) => event.type === 'permission.requested').length, 1);
      assert.equal(calls.length, retryEmpty ? 1 : 2);
      assert.ok(calls.at(-1)?.structured);
      assert.deepEqual(calls.at(-1)?.tools, []);
      assert.doesNotMatch(result.assistantText, /functions.edit|"edits"/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('an invalid path or truncated proposal cannot apply an earlier valid edit', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    const path = 'src/a.ts';
    const original = readFileSync(join(scratch, path), 'utf8');
    const edit = { path, old: 'const n = 1', new: 'const n = 2' };
    for (const truncated of [true, false]) {
      const { model } = fakeModel(
        [
          {
            steps: [
              {
                text: JSON.stringify({
                  edits: truncated ? [edit] : [edit, { ...edit, path: 'src/other.ts' }],
                }),
              },
            ],
            stats: truncated ? { stopReason: 'maxPredictedTokensReached' } : {},
          },
        ],
        clock,
        undefined,
        true,
      );
      const turn = start(
        model,
        8192,
        request(0, {
          slice: 1,
          localSliceScope: { paths: [path], outline: path, text: original, retryEmpty: true },
        }),
        { structuredOutput: true },
      );
      assert.equal((await turn.handle.result).stopReason, 'error');
      assert.equal(readFileSync(join(scratch, path), 'utf8'), original);
      assert.equal(
        turn.events.some((event) => event.type === 'tool.started'),
        false,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Stop at a proposed edit leaves the file untouched and settles as stopped', async () => {
  const { root, scratch, clock, request } = fixture();
  try {
    const path = 'src/a.ts';
    const original = readFileSync(join(scratch, path), 'utf8');
    const { model } = fakeModel(
      [
        {
          steps: [
            { text: JSON.stringify({ edits: [{ path, old: 'const n = 1', new: 'const n = 2' }] }) },
          ],
          stats: {},
        },
      ],
      clock,
      undefined,
      true,
    );
    const turn = start(
      model,
      8192,
      request(0, {
        slice: 1,
        localSliceScope: { paths: [path], outline: path, text: original, retryEmpty: true },
      }),
      { structuredOutput: true },
      true,
    );
    assert.equal((await turn.handle.result).stopReason, 'stopped');
    assert.equal(readFileSync(join(scratch, path), 'utf8'), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
