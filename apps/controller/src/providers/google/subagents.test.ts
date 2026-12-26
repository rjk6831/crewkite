// Subagent frames these tests assume from the Google agent. A live run with the real client
// should confirm each one.
//
//   session/new and session/load carry _meta {antigravity:{disabledTools:["invoke_subagent"]}}
//     when the crew role turned subagents off, and no _meta otherwise.
//   A subagent call is a tool_call whose title, kind or name says subagent, such as
//     {toolCallId, title:"invoke_subagent", kind:"other", rawInput:{model}}.
//   A subagent's own work may arrive as session/update under another sessionId.
//   A tool_call without a readable toolCallId still names its title and kind.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type AgentEvent, AgentEventSchema } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import { spawnCheckChild } from '../../host/check-ownership.ts';
import { groupAbsent } from '../../host/worker.ts';
import type { AcpSpawn } from './acp/client.ts';
import { googleChatAdapter } from './chat.ts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const suffix = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const turnId = `trn_${suffix}`;
const harness = '#!/bin/sh\nexit 99\n';

// The scripted agent's first read becomes a subagent call, the subagent's own work under another
// session, and a call with no ID. The read's own result is dropped.
const edit = `(line) => {
  const frame = JSON.parse(line);
  const update = frame.params?.update;
  if (update?.toolCallId !== 'read-1') return [line];
  if (update.sessionUpdate === 'tool_call_update') return [];
  const at = (sessionId, value) =>
    JSON.stringify({ ...frame, params: { sessionId, update: value } });
  const own = frame.params.sessionId;
  return [
    at(own, { sessionUpdate: 'tool_call', toolCallId: 'sub-1', title: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { model: 'model-b', Prompt: 'Look around' } }),
    at('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'nested words' } }),
    at('child-1', { sessionUpdate: 'tool_call', toolCallId: 'c-1', title: 'Read app.ts', kind: 'read', status: 'in_progress' }),
    at(own, { sessionUpdate: 'tool_call', title: 'mystery_tool', kind: 'fetch', status: 'in_progress' }),
    at(own, { sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', status: 'completed' }),
  ];
}`;
const prelude = (source: string) =>
  `const out=process.stdout.write.bind(process.stdout);const edit=${source};let held='';process.stdout.write=(chunk)=>{held+=chunk;const lines=held.split('\\n');held=lines.pop();for(const line of lines)for(const next of edit(line))out(next+'\\n');return true;};`;

// The first read becomes, when `withSubagent`, a running subagent call; then a call from another
// session and that session's permission request. The prompt's own end is dropped, so the turn
// ends when the peer reads the answer. The peer's edit is dropped too: it comes with no question,
// which stops a turn that only reads.
const asking = (withSubagent: boolean) => `(line) => {
  const frame = JSON.parse(line);
  if (frame.result?.stopReason && !globalThis.endDropped) {
    globalThis.endDropped = true;
    return [];
  }
  const update = frame.params?.update;
  if (update?.toolCallId === 'edit-1') return [];
  if (update?.toolCallId !== 'read-1') return [line];
  if (update.sessionUpdate === 'tool_call_update') return [];
  const at = (sessionId, value) =>
    JSON.stringify({ ...frame, params: { sessionId, update: value } });
  const own = frame.params.sessionId;
  return [
    ...(${withSubagent} ? [at(own, { sessionUpdate: 'tool_call', toolCallId: 'sub-1', title: 'invoke_subagent', kind: 'other', status: 'in_progress' })] : []),
    at('child-1', { sessionUpdate: 'tool_call', toolCallId: 'c-1', title: 'Run ls?', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { sessionId: 'child-1', toolCall: { toolCallId: 'c-1' }, options: [
      { optionId: 'once', name: 'Once', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ] } }),
  ];
}`;

type Frame = { method?: string; params?: Record<string, unknown> };

async function run(
  subagents: boolean | undefined,
  options: {
    edit?: string;
    permissionPolicy?: ChatTurnRequest['permissionPolicy'];
    /** The person's answer to an ask the policy leaves to them. */
    choice?: string;
    /** Makes the turn one that only reads, with this project's packages open to it. */
    dependencyRoot?: string;
    readOnly?: boolean;
  } = {},
) {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = mkdtempSync(resolve('internal/acp-subagents-'));
  const executable = join(home, programName('peer'));
  const peer = fileURLToPath(
    new URL('../../../../../packages/testkit/src/providers/acp-peer.ts', import.meta.url),
  );
  writeProgram(
    executable,
    `#!${process.execPath}\nimport {runAcpChatPeer} from ${JSON.stringify(pathToFileURL(peer).href)};${prelude(options.edit ?? edit)}runAcpChatPeer('chat-stream');\n`,
    0o500,
  );
  writeFileSync(join(home, 'localharness_external'), harness, { mode: 0o500 });
  const scratch = join(home, 'scratch');
  const work = join(home, 'work');
  mkdirSync(scratch, { mode: 0o700 });
  mkdirSync(work, { mode: 0o700 });
  const events: AgentEvent[] = [];
  const frames: Frame[] = [];
  const spawn: AcpSpawn = (path, args, options) => {
    const child = spawnCheckChild(path, args, options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      frames.push(JSON.parse(String(chunk)));
      return Reflect.apply(write, child.stdin, [chunk, ...rest]);
    }) as typeof child.stdin.write;
    return child;
  };
  const request: ChatTurnRequest = {
    turnId,
    taskId: `tsk_${suffix}`,
    role: 'assistant',
    selection: { family: 'google', model: 'fixture-model', effort: 'default' },
    prompt: 'What does this project do?',
    systemContext: '',
    history: [],
    session: null,
    scratch: { directory: scratch, base: 'a'.repeat(40), projectName: 'demo' },
    work: { directory: work, home },
    permissionPolicy: options.permissionPolicy ?? 'ask',
    deadlineMs: 60_000,
    environment: { HOME: home, PATH: process.env.PATH },
    now: () => Date.parse('2026-10-31T12:00:00.000Z'),
    subagents,
    ...(options.readOnly ? { readOnly: true } : {}),
    ...(options.dependencyRoot
      ? { readOnly: true, dependencyRoot: () => options.dependencyRoot ?? null }
      : {}),
  };
  const adapter = googleChatAdapter({
    launch: () => ({
      client: {
        executable,
        version: '1.4.0' as const,
        sha256: sha(readFileSync(executable)),
        signerTeamId: 'TESTTEAM01',
        harnessSha256: sha(harness),
      },
      configuration: {
        model: { optionId: 'model-slot', supported: ['fixture-model'] },
        thoughtLevel: null,
      },
      reviewMode: { configId: 'mode-slot', valueId: 'fixture-review' },
      lifecycle: { beforePhase() {}, owned() {}, quiescent: (group) => assert(groupAbsent(group)) },
      spawn,
    }),
  });
  const handle = adapter.startTurn(request, (event) => {
    events.push(AgentEventSchema.parse(event));
    const choice = options.choice;
    if (event.type === 'permission.requested' && choice)
      queueMicrotask(() => handle.respondPermission(event.requestId, choice));
  });
  const result = await handle.result;
  rmSync(home, { recursive: true, force: true });
  return { events, frames, result };
}

test('a subagent call counts its subagent, its other session gives the latest action, and a call with no id still shows', async () => {
  const { events, result } = await run(undefined);
  assert.equal(result.stopReason, 'done');
  assert(!result.assistantText.includes('nested'));
  const started = events.flatMap((event) =>
    event.type === 'tool.started' ? [`${event.callId}|${event.kind}|${event.title}`] : [],
  );
  assert.deepEqual(started, [
    'sub-1|other|invoke_subagent',
    `${turnId}:call:1|other|mystery_tool`,
    'edit-1|edit|Edit net.mjs',
  ]);
  const last = events.findLast(
    (event): event is Extract<AgentEvent, { type: 'tool.subagents' }> =>
      event.type === 'tool.subagents',
  );
  assert.deepEqual(last && { ...last, turnId: undefined }, {
    type: 'tool.subagents',
    turnId: undefined,
    callId: 'sub-1',
    running: 0,
    finished: 1,
    agents: [{ id: 'sub-1', state: 'done', action: 'Read app.ts', model: 'model-b' }],
  });
});

test('a crew role with subagents off opens the session without the delegation tool', async () => {
  for (const [subagents, meta] of [
    [false, { antigravity: { disabledTools: ['invoke_subagent'] } }],
    [true, undefined],
  ] as const) {
    const { frames } = await run(subagents);
    const opened = frames.find((frame) => frame.method === 'session/new');
    assert.deepEqual(opened?.params?._meta, meta, String(subagents));
  }
});

test('a turn that only reads stops when its subagent runs a command without asking', async () => {
  // The subagent's one call finishes with no question, and the parent's own edit never happens.
  const quiet = `(line) => {
    const frame = JSON.parse(line);
    const update = frame.params?.update;
    if (update?.toolCallId === 'edit-1') return [];
    if (update?.toolCallId !== 'read-1' || update.sessionUpdate === 'tool_call_update') return [line];
    const at = (sessionId, value) =>
      JSON.stringify({ ...frame, params: { sessionId, update: value } });
    return [
      at(frame.params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'sub-1', title: 'invoke_subagent', kind: 'other', status: 'in_progress' }),
      at('child-1', { sessionUpdate: 'tool_call', toolCallId: 'c-1', title: 'Run ls', kind: 'execute', status: 'in_progress' }),
      at('child-1', { sessionUpdate: 'tool_call_update', toolCallId: 'c-1', status: 'completed' }),
    ];
  }`;
  for (const readOnly of [true, false]) {
    const { result } = await run(undefined, { edit: quiet, readOnly });
    assert.equal(result.stopReason, readOnly ? 'error' : 'done');
    if (readOnly) assert.match(result.failure?.message ?? '', /ran a command in a turn that only/);
  }
});

test('a permission request from a subagent session takes the parent policy, and one from any other session is declined', async () => {
  const rows = [
    {
      name: 'the person answers',
      withSubagent: true,
      policy: 'ask',
      asked: 1,
      outcome: { outcome: 'selected', optionId: 'once' },
    },
    {
      name: 'allow all answers',
      withSubagent: true,
      policy: 'allow-all',
      asked: 1,
      outcome: { outcome: 'selected', optionId: 'once' },
    },
    {
      name: 'no subagent claims the session',
      withSubagent: false,
      policy: 'allow-all',
      asked: 0,
      outcome: { outcome: 'cancelled' },
    },
  ] as const;
  for (const row of rows) {
    const { events, frames } = await run(undefined, {
      edit: asking(row.withSubagent),
      permissionPolicy: row.policy,
      choice: 'once',
    });
    const asked = events.filter((event) => event.type === 'permission.requested');
    assert.equal(asked.length, row.asked, row.name);
    if (row.asked)
      assert.equal(asked[0].type === 'permission.requested' && asked[0].question, 'Run ls?');
    const reply = frames.find((frame) => (frame as { id?: unknown }).id === 'perm-1') as
      | { result?: { outcome?: unknown } }
      | undefined;
    assert.deepEqual(reply?.result?.outcome, row.outcome, row.name);
    if (row.withSubagent) {
      const last = events.findLast((event) => event.type === 'tool.subagents');
      assert.equal(last?.type === 'tool.subagents' && last.agents[0].action, 'Run ls?', row.name);
    }
  }
});

test('a subagent of a turn that only reads gets the installed packages, judged on every frame of its call', async () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = realpathSync(mkdtempSync(resolve('internal/acp-subagent-packages-')));
  const installed = join(home, 'node_modules/left/index.js');
  mkdirSync(join(home, 'node_modules/left'), { recursive: true });
  writeFileSync(installed, '');
  writeFileSync(join(home, '.env'), '');
  // The child names each path in a frame of its own, and the request then names only the call.
  const reading = (paths: string[]) => {
    const command = `at('child-1', { sessionUpdate: 'tool_call', toolCallId: 'c-1', title: 'Run ls?', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } }),`;
    const source = asking(true);
    assert(source.includes(command));
    return source.replace(
      command,
      paths
        .map(
          (path) =>
            `at('child-1', { sessionUpdate: 'tool_call', toolCallId: 'c-1', title: 'Read', kind: 'read', status: 'pending', locations: [{ path: ${JSON.stringify(path)} }] }),`,
        )
        .join(''),
    );
  };
  try {
    for (const [paths, by] of [
      [[installed], 'policy'],
      [[join(home, '.env'), installed], undefined],
    ] as const) {
      const { events } = await run(undefined, {
        edit: reading([...paths]),
        dependencyRoot: home,
        ...(by ? {} : { choice: 'deny' }),
      });
      const resolved = events.find((event) => event.type === 'permission.resolved');
      assert(resolved?.type === 'permission.resolved');
      assert.equal(resolved.answeredBy, by);
      assert.equal(resolved.choice, by ? 'once' : 'deny');
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
