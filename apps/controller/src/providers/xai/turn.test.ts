import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type AgentEvent, AgentEventSchema } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { Grok106Case } from '../../../../../packages/testkit/src/providers/grok-106-peer.ts';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import { turnNotesBlock } from '../../chat/prompt.ts';
import { spawnCheckChild } from '../../host/check-ownership.ts';
import { groupAbsent } from '../../host/worker.ts';
import type { AcpSpawn } from '../google/acp/client.ts';
import { promptCounts, type XaiMeteredTurn, type XaiPlanReading } from './billing.ts';
import { xaiChatAdapter } from './chat.ts';
import { connectXai } from './connect.ts';

// Grok turns on the scripted grok peer: builder turns and the Permissions policy, the plan
// reading and the tokens the client reports, and a failure that follows a recovered one.

type Frame = { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown };

function peer(scenario: Grok106Case, prelude = '') {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = realpathSync(mkdtempSync(resolve('internal/xai-turn-')));
  const executable = join(home, programName('grok'));
  const script = fileURLToPath(
    new URL('../../../../../packages/testkit/src/providers/grok-106-peer.ts', import.meta.url),
  );
  writeProgram(
    executable,
    `#!${process.execPath}\nimport {runGrok106Peer} from ${JSON.stringify(pathToFileURL(script).href)};${prelude}runGrok106Peer(${JSON.stringify(scenario)});\n`,
  );
  const scratch = join(home, 'scratch');
  const work = join(home, 'work');
  mkdirSync(scratch, { mode: 0o700 });
  mkdirSync(work, { mode: 0o700 });
  return {
    home,
    scratch,
    work,
    client: {
      executable,
      version: '1.0.112',
      sha256: createHash('sha256').update(readFileSync(executable)).digest('hex'),
    },
    dispose: () => rmSync(home, { recursive: true, force: true }),
  };
}

const recorder =
  (frames: Frame[]): AcpSpawn =>
  (executable, argv, options) => {
    const child = spawnCheckChild(executable, argv, options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) frames.push(JSON.parse(line));
      return Reflect.apply(write, child.stdin, [chunk, ...rest]);
    }) as typeof child.stdin.write;
    return child;
  };

async function turn(
  scenario: Grok106Case,
  patch: Partial<ChatTurnRequest> = {},
  options: {
    saved?: string[];
    planDue?: boolean;
    signedOutDuringPrompt?: boolean;
    planWaitMs?: number;
    /** The ask names this path where the script names net.mjs. */
    askPath?: string;
    answer?: (event: Extract<AgentEvent, { type: 'permission.requested' }>) => string | null;
    prepare?: (scratch: string) => void;
  } = {},
) {
  const rig = peer(
    scenario,
    options.askPath
      ? `const out=process.stdout.write.bind(process.stdout);process.stdout.write=(chunk)=>out(String(chunk).replace(/"path":"[^"]*net[.]mjs"/g,${JSON.stringify(`"path":${JSON.stringify(options.askPath)}`)}));`
      : '',
  );
  options.prepare?.(rig.scratch);
  const frames: Frame[] = [];
  const events: AgentEvent[] = [];
  const plans: (XaiPlanReading | null)[] = [];
  const metered: XaiMeteredTurn[] = [];
  let clock = Date.parse('2026-12-13T09:00:00.000Z');
  try {
    const adapter = xaiChatAdapter({
      resolve: () => rig.client,
      spawn: recorder(frames),
      models: () => options.saved ?? ['grok-4.7', 'grok-4.6'],
      ...(options.planWaitMs === undefined ? {} : { planWaitMs: options.planWaitMs }),
      usage: {
        signInEpoch: () => (options.signedOutDuringPrompt && metered.length ? 1 : 0),
        planWriter: () => (options.planDue === false ? null : (reading) => plans.push(reading)),
        metered: (value) => metered.push(value),
      },
    });
    const handle = adapter.startTurn(
      {
        turnId: 'trn_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        taskId: 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        role: 'assistant',
        selection: { family: 'xai', model: 'grok-4.7', effort: 'default' },
        prompt: 'What does this project do?',
        systemContext: 'Scratch copy.',
        history: [],
        session: null,
        readOnly: true,
        scratch: { directory: rig.scratch, base: 'a'.repeat(40), projectName: 'demo' },
        work: { directory: rig.work, home: rig.home },
        permissionPolicy: 'ask',
        deadlineMs: patch.deadlineMs ?? 60_000,
        environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
        now: () => {
          clock += 1000;
          return clock;
        },
        ...patch,
      },
      (event) => {
        const parsed = AgentEventSchema.parse(event);
        events.push(parsed);
        if (parsed.type === 'permission.requested' && options.answer) {
          const choice = options.answer(parsed);
          if (choice) setImmediate(() => handle.respondPermission(parsed.requestId, choice));
        }
      },
    );
    const result = await handle.result;
    if (handle.groups.length) assert(handle.groups.every(groupAbsent));
    return { result, frames, events, plans, metered };
  } finally {
    rig.dispose();
  }
}

/** What CrewKite answered to the client's permission ask. */
const answered = (frames: Frame[]) =>
  (frames.find((frame) => frame.id === 'ask-1')?.result as { outcome?: unknown } | undefined)
    ?.outcome;
const methods = (frames: Frame[]) => frames.map((frame) => frame.method);
const resolved = (events: AgentEvent[]) =>
  events.filter(
    (event): event is Extract<AgentEvent, { type: 'permission.resolved' }> =>
      event.type === 'permission.resolved',
  );

test('a builder turn under Allow all reaches the prompt and the policy answers its edit inside the scratch copy', async () => {
  const run = await turn('ask-edit', { readOnly: false, permissionPolicy: 'allow-all' });
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  assert.ok(methods(run.frames).includes('session/prompt'));
  assert.deepEqual(answered(run.frames), { outcome: 'selected', optionId: 'allow-once' });
  assert.deepEqual(
    resolved(run.events).map((event) => [event.choice, event.answeredBy]),
    [['allow-once', 'policy']],
  );
  const asked = run.events.find((event) => event.type === 'permission.requested');
  assert.equal(asked?.type === 'permission.requested' && asked.kind, 'edit');
});

test('a builder command ask under Allow edits goes to the person, and a denial reaches the client', async () => {
  const run = await turn(
    'ask-command',
    { readOnly: false, permissionPolicy: 'allow-edits' },
    { answer: () => 'reject-once' },
  );
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  const asked = run.events.find((event) => event.type === 'permission.requested');
  assert.equal(asked?.type === 'permission.requested' && asked.kind, 'command');
  assert.deepEqual(answered(run.frames), { outcome: 'selected', optionId: 'reject-once' });
  assert.deepEqual(
    resolved(run.events).map((event) => [event.choice, event.answeredBy]),
    [['reject-once', undefined]],
  );
});

test('a read-only turn declines an edit ask under Allow all, says so, and keeps running', async () => {
  const run = await turn('ask-edit', { readOnly: true, permissionPolicy: 'allow-all' });
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  assert.deepEqual(answered(run.frames), { outcome: 'selected', optionId: 'reject-once' });
  assert.deepEqual(
    resolved(run.events).map((event) => [event.choice, event.answeredBy]),
    [['reject-once', 'read-only']],
  );
});

test('a finished turn reports billed tokens, context and cost, and reads the plan when it is due', async () => {
  const run = await turn('billing');
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  // The client's totalTokens for the turn is 19966: the parts add up to it, cache included.
  assert.deepEqual(run.result.tokens, { input: 18759, output: 55, cacheRead: 1152, cacheWrite: 0 });
  // The top-level totalTokens is the context, 19973, and never counts as billed.
  assert.deepEqual(run.result.usage, { usedTokens: 19973, capacityTokens: null });
  assert.equal(run.metered.length, 1);
  assert.equal(run.metered[0]?.tokens, 19966);
  assert.equal(run.metered[0]?.costTicks, 384240000);
  assert.ok((run.metered[0]?.ms ?? 0) > 0);
  assert.deepEqual(run.plans, [
    {
      remainingPercent: 73,
      resetsAt: '2026-12-18T19:09:29.816Z',
      observedAt: run.plans[0]?.observedAt,
    },
  ]);
  assert.ok(
    methods(run.frames).indexOf('_x.ai/billing') > methods(run.frames).indexOf('session/prompt'),
  );
});

test('a prompt finishing after a new sign-in counts its tokens but cannot replace the new balance', async () => {
  const run = await turn('billing', {}, { signedOutDuringPrompt: true });
  assert.equal(run.result.stopReason, 'done');
  assert.equal(run.metered.length, 1);
  assert.equal(methods(run.frames).includes('_x.ai/billing'), false);
  assert.deepEqual(run.plans, []);
});

test('a missing or changed billing reply and a plan reading that is not due leave no reading and no error', async () => {
  for (const scenario of ['turn', 'billing-changed'] as const) {
    const run = await turn(scenario);
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert.deepEqual(run.plans, [null], scenario);
    assert.equal(run.result.failure, null);
    assert.equal(
      run.events.some((event) => event.type === 'provider.notice'),
      false,
    );
  }
  const off = await turn('billing', {}, { planDue: false });
  assert.equal(methods(off.frames).includes('_x.ai/billing'), false);
  assert.deepEqual(off.plans, []);
  assert.equal(off.metered.length, 1);
});

test('a limit after a recovered session/load failure ends as a usage limit in the prompt failure words', async () => {
  const run = await turn('lost-limit', {
    session: {
      family: 'xai',
      sessionId: 'gone',
      model: 'grok-4.7',
      updatedAt: '2026-12-13T00:00:00.000Z',
    },
  });
  assert.deepEqual(
    methods(run.frames).filter((method) => method?.startsWith('session/')),
    ['session/load', 'session/new', 'session/set_model', 'session/prompt'],
  );
  assert.equal(run.result.stopReason, 'limit');
  assert.equal(run.result.failure?.kind, 'usage-limit');
  assert.equal(run.result.failure?.providerMessage, 'rate limit exceeded');
  assert.doesNotMatch(JSON.stringify(run.result.failure), /Session not found/);
});

const saved: ChatTurnRequest['session'] = {
  family: 'xai',
  sessionId: 'saved',
  model: 'grok-4.7',
  updatedAt: '2026-12-13T00:00:00.000Z',
};
/** The text Grok got as its message. */
const prompted = (frames: Frame[]) => {
  const sent = frames.find((frame) => frame.method === 'session/prompt')?.params?.prompt;
  return ((sent ?? []) as { text: string }[]).map((block) => block.text).join('\n\n');
};

test('a new Grok session reads the instructions once, and a resumed one gets the message alone', async () => {
  const notes = turnNotesBlock(['Use tabs.'], undefined);
  const patch: Partial<ChatTurnRequest> = {
    role: 'reviewer',
    prompt: `${notes}\n\nReview this.`,
    systemContext: 'You review the changes.',
    history: [
      { role: 'user', text: 'Add a total.' },
      { role: 'assistant', text: 'Added it.' },
    ],
  };
  const server = { command: 'notes-server', args: [], env: {}, policy: 'ask', readTools: [] };
  // Grok has no thread tools, and the servers the person turned on do not depend on them.
  const fresh = await turn('turn', {
    ...patch,
    threadTools: false,
    mcp: { servers: [{ name: 'notes', ...server }], notes: [], secrets: [] },
  } as Partial<ChatTurnRequest>);
  const opened = fresh.frames.find((frame) => frame.method === 'session/new')?.params;
  assert.deepEqual(opened?.mcpServers, [
    { name: 'notes', command: 'notes-server', args: [], env: [] },
  ]);
  assert.equal(prompted(fresh.frames), `You review the changes.\n\n${notes}\n\nReview this.`);

  const resumed = await turn('resumed', { ...patch, session: saved });
  assert.equal(methods(resumed.frames).includes('session/new'), false);
  assert.equal(prompted(resumed.frames), `${notes}\n\nReview this.`);

  // The saved session is gone, so the new one reads the conversation, and its instructions already
  // hold the notes the message carried for the old one.
  const lost = await turn('turn', { ...patch, session: saved });
  assert.equal(
    prompted(lost.frames),
    'You review the changes.\n\nEarlier in this conversation:\n\nUser: Add a total.\n\nAssistant: Added it.\n\nReview this.',
  );
  assert.ok(
    lost.events.some(
      (event) => event.type === 'provider.notice' && /could not be resumed/.test(event.message),
    ),
  );
});

test('Grok gets the path of each file attached to the message', async () => {
  const file = (id: string, name: string) => ({
    attachment: { id, name, mimeType: 'image/png', bytes: 2048 },
    path: `/home/files/${id}`,
  });
  const run = await turn('turn', {
    files: [file('art_1', 'screen.png'), { ...file('art_2', 'old.png'), earlier: true }],
  } as Partial<ChatTurnRequest>);
  const text = prompted(run.frames);
  assert.match(
    text,
    /Files attached to this message:\nscreen\.png, image\/png, [^\n]*Path: \/home\/files\/art_1$/,
  );
  // The packet from the controller lists the files of earlier messages.
  assert.doesNotMatch(text, /old\.png/);
});

test('with credit spending off and no listed model, neither set_model nor the prompt is sent', async () => {
  const run = await turn('no-models', {}, { saved: [] });
  assert.equal(run.result.failure?.kind, 'model-unavailable');
  assert.ok(methods(run.frames).includes('session/new'), 'a missing list is looked up live');
  assert.equal(methods(run.frames).includes('session/set_model'), false);
  assert.equal(methods(run.frames).includes('session/prompt'), false);
});

test('connect reads the plan when the client answers billing and reads none on -32601', async () => {
  for (const [scenario, percent] of [
    ['billing', 73],
    ['turn', null],
  ] as const) {
    const rig = peer(scenario);
    const misses: string[] = [];
    try {
      const connected = await connectXai({
        onPlanMiss: (cause) => misses.push(cause),
        client: rig.client,
        environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
        planDue: () => true,
        // The recorded period runs 11 to 18 December 2026. A fixed clock inside it keeps the
        // reading current whatever day the test runs.
        now: () => Date.parse('2026-12-14T00:00:00.000Z'),
      });
      assert.equal(connected.plan?.remainingPercent ?? null, percent, scenario);
      assert.deepEqual(misses, percent === null ? ['unsupported'] : []);
    } finally {
      rig.dispose();
    }
  }
});

// Claim: a read-only turn declines every ask that is not a known read, whatever kind the ask names.
test('a read-only turn under Allow all declines delete, move, other and missing kinds', async () => {
  for (const scenario of [
    'ask-edit',
    'ask-delete',
    'ask-move',
    'ask-other',
    'ask-none',
    'ask-none-after-edit',
    'ask-read-after-edit',
  ] as const) {
    const run = await turn(scenario, {
      readOnly: true,
      role: 'reviewer',
      permissionPolicy: 'allow-all',
    });
    assert.equal(run.result.stopReason, 'done', `${scenario}: ${run.result.failure?.message}`);
    assert.deepEqual(
      answered(run.frames),
      { outcome: 'selected', optionId: 'reject-once' },
      scenario,
    );
    assert.deepEqual(
      resolved(run.events).map((event) => [event.choice, event.answeredBy]),
      [['reject-once', 'read-only']],
      scenario,
    );
  }
});

// Claim: a read-only turn still lets a known read proceed.
test('a read-only turn lets a read ask follow the policy', async () => {
  const run = await turn('ask-read', { readOnly: true, permissionPolicy: 'allow-all' });
  assert.deepEqual(answered(run.frames), { outcome: 'selected', optionId: 'allow-once' });
});

// Claim: a review under Allow all reads the project's installed packages without asking. The thread
// policy reaches it only as the folder it may read, so everything else about the turn still asks.
test('a read-only turn reads the installed packages without asking and asks for the rest', async () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = realpathSync(mkdtempSync(resolve('internal/xai-packages-')));
  const installed = join(home, 'node_modules/left/index.js');
  mkdirSync(join(home, 'node_modules/left'), { recursive: true });
  writeFileSync(installed, '');
  writeFileSync(join(home, '.env'), '');
  const on = () => home;
  const rows = [
    { name: 'a package file', scenario: 'ask-read', path: installed, root: on, by: 'policy' },
    { name: 'a project file', scenario: 'ask-read', path: join(home, '.env'), root: on, by: null },
    { name: 'another policy', scenario: 'ask-read', path: installed, root: () => null, by: null },
    { name: 'an edit', scenario: 'ask-edit', path: installed, root: on, by: 'read-only' },
    {
      name: 'a read first named an edit',
      scenario: 'ask-read-after-edit',
      path: installed,
      root: on,
      by: 'read-only',
    },
  ] as const;
  try {
    for (const row of rows) {
      const run = await turn(
        row.scenario,
        { dependencyRoot: row.root },
        { askPath: row.path, answer: () => (row.by === null ? 'reject-once' : null) },
      );
      const [answer] = resolved(run.events);
      assert.equal(answer.answeredBy ?? null, row.by, row.name);
      assert.equal(answer.choice, row.by === 'policy' ? 'allow-once' : 'reject-once', row.name);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Claim: a builder's unknown or ambiguous operation goes to the person, even under Allow all.
test('a builder ask with an unknown or missing kind goes to the person under Allow all', async () => {
  for (const scenario of [
    'ask-other',
    'ask-none',
    'ask-none-after-edit',
    'ask-read-after-edit',
  ] as const) {
    const run = await turn(
      scenario,
      { readOnly: false, permissionPolicy: 'allow-all' },
      { answer: () => 'reject-once' },
    );
    assert.equal(run.result.stopReason, 'done', `${scenario}: ${run.result.failure?.message}`);
    assert.equal(run.events.find((event) => event.type === 'permission.requested')?.kind, 'other');
    assert.deepEqual(
      answered(run.frames),
      { outcome: 'selected', optionId: 'reject-once' },
      scenario,
    );
    assert.deepEqual(
      resolved(run.events).map((event) => event.answeredBy),
      [undefined],
      scenario,
    );
  }
});

// Claim: the policy answers an edit on its one-time option and never promotes it to allow_always.
test('a builder edit under Allow all with no allow_once option goes to the person', async () => {
  const run = await turn(
    'ask-edit-always-only',
    { readOnly: false, permissionPolicy: 'allow-all' },
    { answer: () => 'reject-once' },
  );
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  assert.deepEqual(answered(run.frames), { outcome: 'selected', optionId: 'reject-once' });
  assert.deepEqual(
    resolved(run.events).map((event) => event.answeredBy),
    [undefined],
  );
});

test('an edit grant can answer only once on the client, even under Allow all', async () => {
  for (const [scenario, choice, by] of [
    ['ask-edit', 'allow-once', 'thread-grant'],
    ['ask-edit-always-only', 'reject-once', undefined],
  ] as const) {
    const run = await turn(
      scenario,
      { readOnly: false, permissionPolicy: 'allow-all', permissionGrants: ['edit'] },
      { answer: () => 'reject-once' },
    );
    assert.deepEqual(answered(run.frames), { outcome: 'selected', optionId: choice });
    assert.deepEqual(
      resolved(run.events).map((event) => event.answeredBy),
      [by],
    );
  }
});

// Claim: a builder delete or move inside the scratch copy is an edit, and a move checks both ends.
test('a builder delete or move inside the scratch copy follows the edit policy, and a move out of it asks', async () => {
  for (const scenario of ['ask-delete', 'ask-move'] as const) {
    const run = await turn(scenario, { readOnly: false, permissionPolicy: 'allow-edits' });
    assert.deepEqual(
      answered(run.frames),
      { outcome: 'selected', optionId: 'allow-once' },
      scenario,
    );
  }
  for (const scenario of ['ask-move-outside', 'ask-move-incomplete'] as const) {
    const out = await turn(
      scenario,
      { readOnly: false, permissionPolicy: 'allow-all' },
      { answer: () => 'reject-once' },
    );
    assert.deepEqual(answered(out.frames), { outcome: 'selected', optionId: 'reject-once' });
    assert.deepEqual(
      resolved(out.events).map((event) => event.answeredBy),
      [undefined],
    );
  }
});

test('a builder edit through a link that leads out of the scratch copy goes to the person', async () => {
  for (const [policy, grants] of [
    ['allow-edits', []],
    ['allow-all', []],
    ['ask', ['edit']],
  ] as const) {
    const run = await turn(
      'ask-edit',
      { readOnly: false, permissionPolicy: policy, permissionGrants: [...grants] },
      {
        answer: () => 'reject-once',
        // The peer asks to edit this name.
        prepare: (scratch) => symlinkSync(join(scratch, '..', 'work'), join(scratch, 'net.mjs')),
      },
    );
    assert.deepEqual(
      resolved(run.events).map((event) => [event.choice, event.answeredBy]),
      [['reject-once', undefined]],
      policy,
    );
  }
});

// Claim: the client trims a path before it opens the file, so a space cannot make one look inside.
test('a builder edit behind a space goes to the person under every policy', async () => {
  for (const [policy, grants] of [
    ['allow-edits', []],
    ['allow-all', []],
    ['ask', ['edit']],
  ] as const) {
    const run = await turn(
      'ask-edit-spaced',
      { readOnly: false, permissionPolicy: policy, permissionGrants: [...grants] },
      { answer: () => 'reject-once' },
    );
    assert.deepEqual(
      resolved(run.events).map((event) => [event.choice, event.answeredBy]),
      [['reject-once', undefined]],
      policy,
    );
  }
});

// Claim: an optional plan lookup that never answers cannot fail a turn that already finished.
test('a billing request the client never answers leaves the finished turn done, counted and without a reading', async () => {
  for (const scenario of ['billing-silent', 'billing-silent-late'] as const) {
    const run = await turn(scenario, { deadlineMs: 4500 }, { planWaitMs: 300 });
    assert.equal(run.result.stopReason, 'done', `${scenario}: ${run.result.failure?.kind}`);
    assert.equal(run.result.failure, null, scenario);
    assert.equal(run.result.assistantText, 'Done.', scenario);
    assert.equal(run.metered.length, 1, scenario);
    assert.equal(run.metered[0]?.tokens, 19966, scenario);
    assert.ok(methods(run.frames).includes('_x.ai/billing'), scenario);
    assert.deepEqual(run.plans, [null], scenario);
  }
});

test('connect succeeds with its models when the client never answers billing', async () => {
  const rig = peer('billing-silent');
  const misses: string[] = [];
  try {
    const connected = await connectXai({
      onPlanMiss: (cause) => misses.push(cause),
      client: rig.client,
      environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
      planDue: () => true,
      planWaitMs: 300,
    });
    assert.deepEqual(connected.models, ['grok-4.7', 'grok-4.6']);
    assert.equal(connected.plan, null);
    assert.deepEqual(misses, ['timeout']);
  } finally {
    rig.dispose();
  }
});

// Claim: only the weekly period in force is a plan reading.
test('a billing period that has not started or is not weekly leaves no reading', async () => {
  for (const scenario of [
    'billing-future-start',
    'billing-late-start',
    'billing-monthly',
  ] as const) {
    const run = await turn(scenario);
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert.deepEqual(run.plans, [null], scenario);
  }
});

// Claim: a missing cost does not erase the tokens the client reported.
test('a turn with a null cost keeps its tokens and reports no cost', async () => {
  const run = await turn('billing-nocost');
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  assert.deepEqual(run.result.tokens, { input: 18759, output: 55, cacheRead: 1152, cacheWrite: 0 });
  assert.equal(run.metered[0]?.tokens, 19966);
  assert.equal(run.metered[0]?.costTicks, null);
});

test('Connect keeps the model list when the remaining time cannot cover a plan lookup', async () => {
  const rig = peer('billing');
  const frames: Frame[] = [];
  let elapsed = 0;
  try {
    const connected = await connectXai({
      client: rig.client,
      environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
      spawn: recorder(frames),
      planDue: () => assert.fail('A skipped lookup must leave the next one due.'),
      monotonicNow: () => {
        const at = elapsed;
        elapsed = 28_400;
        return at;
      },
    });
    assert.deepEqual(connected.models, ['grok-4.7', 'grok-4.6']);
    assert.equal(methods(frames).includes('_x.ai/billing'), false);
    assert.equal(connected.planAsked, false);
    assert.equal(connected.plan, null);
  } finally {
    rig.dispose();
  }
});

test('an unreadable price keeps the reported turn and context counts', () => {
  for (const costUsdTicks of [-1, 'unknown']) {
    const counts = promptCounts({
      _meta: { totalTokens: 30000, usage: { totalTokens: 19966, outputTokens: 55, costUsdTicks } },
    });
    assert.deepEqual(
      [counts.total, counts.context, counts.tokens?.output, counts.costTicks],
      [19966, 30000, 55, null],
    );
  }
});

// Claim: a call is finished when the client says so, and its row keeps the start of a long title.
test('a call that only started is not reported as finished', async () => {
  const run = await turn('tool-steps', { readOnly: false, permissionPolicy: 'allow-all' });
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  const started = run.events.flatMap((event) => (event.type === 'tool.started' ? [event] : []));
  assert.deepEqual(
    started.map((event) => [event.callId, event.title.length]),
    [
      ['tool-1', 1024],
      ['tool-2', 5],
      ['tool-3', 8],
    ],
  );
  const ended = run.events.flatMap((event) => (event.type === 'tool.completed' ? [event] : []));
  assert.deepEqual(
    ended.map((event) => [event.callId, event.status, event.diff?.path, event.diff?.additions]),
    [
      ['tool-1', 'ok', undefined, undefined],
      ['tool-2', 'ok', 'new.mjs', 2],
    ],
  );
});

// Claim: a reply longer than one text event holds arrives whole.
test('a long reply goes out as more than one text item', async () => {
  const run = await turn('long-reply');
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  const parts = run.events.flatMap((event) =>
    event.type === 'text.completed' ? [event.text] : [],
  );
  assert.deepEqual(
    parts.map((part) => part.length),
    [60_000, 30_005],
  );
  assert.equal(parts.join(''), run.result.assistantText);
});

// Claim: every permission ask gets an answer, so an ask CrewKite cannot show never holds the turn.
test('an ask with no choices is declined and the turn goes on', async () => {
  const run = await turn('unreadable-ask', { readOnly: false, permissionPolicy: 'ask' });
  assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
  assert.deepEqual(answered(run.frames), { outcome: 'cancelled' });
  assert.ok(run.events.some((event) => event.type === 'provider.notice'));
});
