// Frames this test assumes. A live run with the real client confirms them.
//
// CrewKite writes, one JSON-RPC line each:
//   initialize                 {protocolVersion:1, clientCapabilities:{fs:{readTextFile:false,
//                              writeTextFile:false}, terminal:false}, clientInfo:{name, version}}
//   session/new                {cwd:<scratch>, mcpServers:[]}, or with the thread tools
//                              [{name:"crewkite", command:<node>, args:[...], env:[]}]
//   session/load               {sessionId, cwd:<scratch>, mcpServers:<the same>}
//   session/set_config_option  {sessionId, configId, value}, once for the model, once for the mode
//   session/prompt             {sessionId, prompt:[{type:'text', text}, ...one block per file]},
//                              each file as {type:'image'|'audio', data, mimeType},
//                              {type:'resource', resource:{uri, mimeType, text|blob}} or
//                              {type:'resource_link', uri, name, mimeType, size}
//   session/cancel             notification {sessionId}
//   reply to a permission      {outcome:{outcome:'selected', optionId}} or {outcome:{outcome:'cancelled'}}
//
// The agent writes:
//   initialize result          {protocolVersion:1, agentCapabilities:{loadSession:true,
//                              promptCapabilities?:{image, audio, embeddedContext}}}
//   session/new result         {sessionId, configOptions:[...]}, then maybe an update on the same write
//   session/load result        null, after the old conversation came back as updates
//   session/update             {sessionId, update:{sessionUpdate, ...}} with sessionUpdate one of
//                              agent_message_chunk, agent_thought_chunk (content:{type:'text', text}),
//                              tool_call {toolCallId, title, kind, status, rawInput, locations},
//                              tool_call_update {toolCallId, status, content:[
//                                {type:'content', content:{type:'text', text}} |
//                                {type:'diff', path, oldText, newText}]},
//                              usage_update {used, size}
//   session/request_permission {sessionId, toolCall:{toolCallId}, options:[{optionId, name,
//                              kind:'allow_once'|'allow_always'|'reject_once'}]}
//   session/prompt result      {stopReason:'end_turn'|'cancelled'|'refusal'|'max_tokens'}
//   session/prompt error       {code:-32603, message}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type AgentEvent, AgentEventSchema } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { AcpChatPeerCase } from '../../../../../packages/testkit/src/providers/acp-peer.ts';
import type { ChatTurnHandle, ChatTurnRequest } from '../../chat/adapter.ts';
import { byteSize, turnNotesBlock } from '../../chat/prompt.ts';
import { ThreadToolsBroker } from '../../chat/thread-tools/broker.ts';
import { fixtureReader } from '../../chat/thread-tools/fixture.ts';
import { spawnCheckChild } from '../../host/check-ownership.ts';
import { groupAbsent } from '../../host/worker.ts';
import type { AcpLifecycle, AcpSpawn } from './acp/client.ts';
import type { AcpClient } from './acp/profile.ts';
import { type GooglePromptCapabilities, googleChatAdapter } from './chat.ts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const suffix = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const harness = '#!/bin/sh\nexit 99\n';
const clock = Date.parse('2026-10-23T12:00:00.000Z');
const environment = {
  PATH: process.env.PATH,
  USER: 'fixture',
  SECRET_TOKEN: 'must-not-escape',
};

// Passes each line the peer writes through `edit`, the source of a function from one line to
// the lines sent in its place, so a scenario can play framing the scripted agent does not. The
// peer splits each line across writes, so this joins them first.
const rewrite = (edit: string) =>
  `const out=process.stdout.write.bind(process.stdout);const edit=${edit};let held='';process.stdout.write=(chunk)=>{held+=chunk;const lines=held.split('\\n');held=lines.pop();for(const line of lines)for(const next of edit(line))out(next+'\\n');return true;};`;
// Renames the edit kind, so a scenario can announce a tool kind the adapter does not know.
const announce = (kind: string) =>
  rewrite(
    `(line)=>[line.replace('"kind":"edit"',${JSON.stringify(`"kind":${JSON.stringify(kind)}`)})]`,
  );

function rig(scenario: AcpChatPeerCase, prelude = '') {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = mkdtempSync(resolve('internal/acp-chat-'));
  const executable = join(home, programName('peer'));
  const peer = fileURLToPath(
    new URL('../../../../../packages/testkit/src/providers/acp-peer.ts', import.meta.url),
  );
  writeProgram(
    executable,
    `#!${process.execPath}\nimport {runAcpChatPeer} from ${JSON.stringify(pathToFileURL(peer).href)};${prelude}runAcpChatPeer(${JSON.stringify(scenario)});\n`,
    0o500,
  );
  writeFileSync(join(home, 'localharness_external'), harness, { mode: 0o500 });
  const scratch = join(home, 'scratch');
  mkdirSync(scratch, { mode: 0o700 });
  const groups: number[] = [];
  const lifecycle: AcpLifecycle = {
    beforePhase() {},
    owned: (group) => groups.push(group),
    quiescent: (group) => assert(groupAbsent(group)),
  };
  let turns = 0;
  return {
    home,
    scratch,
    lifecycle,
    client: {
      executable,
      version: '1.4.0' as const,
      sha256: sha(readFileSync(executable)),
      signerTeamId: 'TESTTEAM01',
      harnessSha256: sha(harness),
    },
    work() {
      const directory = join(home, `work-${++turns}`);
      mkdirSync(directory, { mode: 0o700 });
      return directory;
    },
    dispose() {
      for (const group of groups) assert(groupAbsent(group));
      rmSync(home, { recursive: true, force: true });
    },
  };
}
type Rig = ReturnType<typeof rig>;

function request(f: Rig, patch: Partial<ChatTurnRequest> = {}): ChatTurnRequest {
  return {
    turnId: `trn_${suffix}`,
    taskId: `tsk_${suffix}`,
    role: 'assistant',
    selection: { family: 'google', model: 'fixture-model', effort: 'default' },
    prompt: 'What does this project do?',
    systemContext: 'You are working in a scratch copy of demo.',
    history: [],
    session: null,
    scratch: { directory: f.scratch, base: 'a'.repeat(40), projectName: 'demo' },
    work: { directory: f.work(), home: f.home },
    permissionPolicy: 'ask',
    deadlineMs: 60_000,
    // The rules in the real home of whoever runs these tests stay out of them.
    environment: { ...environment, HOME: f.home },
    now: () => clock,
    ...patch,
  };
}

type Frame = { method?: string; id?: unknown; params?: Record<string, unknown>; result?: unknown };

/** Runs one turn against the scripted peer and records both directions. */
async function run(
  f: Omit<Rig, 'client'> & { client: AcpClient },
  req: ChatTurnRequest,
  react: (
    event: AgentEvent,
    handle: ChatTurnHandle,
    editTarget?: () => string | null,
  ) => void = () => {},
  threadTools?: Parameters<typeof googleChatAdapter>[0]['threadTools'],
  gated?: {
    earned: boolean;
    onGate: (executable: string, reason: string) => void;
    onBroke?: () => void;
  },
  takesRules = true,
) {
  const events: AgentEvent[] = [];
  const frames: Frame[] = [];
  let launched: { env: NodeJS.ProcessEnv; args: readonly string[]; settings: string | null } = {
    env: {},
    args: [],
    settings: null,
  };
  const spawn: AcpSpawn = (executable, args, options) => {
    assert.equal(options.env.SECRET_TOKEN, undefined);
    const rules = join(req.work.directory, 'rules', 'settings.json');
    launched = {
      env: options.env,
      args,
      settings: existsSync(rules) ? readFileSync(rules, 'utf8') : null,
    };
    // The agent keeps its log in the folder it reads its settings from.
    if (launched.settings && takesRules) mkdirSync(join(dirname(rules), 'log'));
    const child = spawnCheckChild(executable, args, options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      frames.push(JSON.parse(String(chunk)));
      return Reflect.apply(write, child.stdin, [chunk, ...rest]);
    }) as typeof child.stdin.write;
    return child;
  };
  const capabilities: GooglePromptCapabilities[] = [];
  const adapter = googleChatAdapter({
    threadTools,
    onPromptCapabilities: (value) => capabilities.push(value),
    ...(gated ? { onGate: gated.onGate, onBroke: gated.onBroke } : {}),
    launch: () => ({
      ...(gated ? { earned: gated.earned } : {}),
      client: f.client,
      configuration: {
        model: { optionId: 'model-slot', supported: ['fixture-model', 'fixture-other'] },
        thoughtLevel: null,
      },
      reviewMode: { configId: 'mode-slot', valueId: 'fixture-review' },
      lifecycle: f.lifecycle,
      spawn,
    }),
  });
  const handle: ChatTurnHandle = adapter.startTurn(req, (event, editTarget) => {
    AgentEventSchema.parse(event);
    events.push(event);
    react(event, handle, editTarget);
  });
  const result = await handle.result;
  assert(handle.groups.length > 0 && handle.groups.every(groupAbsent));
  const last = events.at(-1);
  assert.equal(last?.type, 'turn.completed');
  assert.equal(events[0]?.type, 'turn.started');
  return { events, frames, result, handle, capabilities, launched };
}

/** A file stored the way the controller stores one, under the rig's home. */
function stored(f: Rig, name: string, mimeType: string, body: string | Buffer) {
  const id = sha(body);
  const path = join(f.home, 'files', id, name);
  mkdirSync(join(f.home, 'files', id), { recursive: true });
  writeFileSync(path, body);
  return { attachment: { id, name, mimeType, bytes: Buffer.byteLength(body) }, path };
}
const types = (events: AgentEvent[]) => events.map((event) => event.type);
const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) =>
  events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);
const methods = (frames: Frame[]) => frames.map((frame) => frame.method).filter(Boolean);
const withMethod = (frames: Frame[], method: string) =>
  frames.filter((frame) => frame.method === method);
const promptText = (frames: Frame[]) => {
  const [frame] = withMethod(frames, 'session/prompt');
  assert(frame?.params);
  return (frame.params.prompt as { text: string }[])[0].text;
};

test('a turn streams thinking, tools and text in order, and the next turn resumes its session', async () => {
  const f = rig('chat-stream');
  const g = rig('chat-lost');
  try {
    const firstRequest = request(f);
    const first = await run(f, firstRequest);
    assert.deepEqual(types(first.events), [
      'turn.started',
      'usage.context',
      'thinking.delta',
      'thinking.delta',
      'thinking.completed',
      'text.delta',
      'text.delta',
      'text.completed',
      'tool.started',
      'tool.output',
      'tool.completed',
      'tool.started',
      'tool.completed',
      'text.delta',
      'text.completed',
      'turn.completed',
    ]);
    const thinking = of(first.events, 'thinking.delta');
    assert.deepEqual(
      thinking.map((event) => event.text),
      ['Looking at ', 'the files.'],
    );
    assert.equal(of(first.events, 'thinking.completed')[0].itemId, thinking[0].itemId);
    const deltas = of(first.events, 'text.delta');
    const completed = of(first.events, 'text.completed');
    assert.deepEqual(
      deltas.map((event) => event.text),
      ['I will read ', 'the file first.', 'Changed it.'],
    );
    assert.deepEqual(
      completed.map((event) => event.text),
      ['I will read the file first.', 'Changed it.'],
    );
    assert.equal(deltas[0].itemId, completed[0].itemId);
    assert.notEqual(completed[0].itemId, completed[1].itemId);
    assert.deepEqual(
      of(first.events, 'tool.started').map((event) => [event.callId, event.kind, event.title]),
      [
        ['read-1', 'read', 'Read net.mjs'],
        ['edit-1', 'edit', 'Edit net.mjs'],
      ],
    );
    assert.deepEqual(
      of(first.events, 'tool.output').map((event) => event.chunk),
      ['export const total = 0;'],
    );
    assert.deepEqual(
      of(first.events, 'tool.completed').map((event) => [event.callId, event.status, event.diff]),
      [
        ['read-1', 'ok', undefined],
        ['edit-1', 'ok', { path: 'net.mjs', additions: 2, deletions: 1, patch: null }],
      ],
    );
    assert.deepEqual(first.result, {
      stopReason: 'done',
      failure: null,
      assistantText: 'I will read the file first.\n\nChanged it.',
      session: {
        family: 'google',
        sessionId: 'chat-session-1',
        model: 'fixture-model',
        updatedAt: '2026-10-23T12:00:00.000Z',
      },
      usage: { usedTokens: 12, capacityTokens: 1024 },
      changedPaths: ['net.mjs'],
    });
    assert.deepEqual(methods(first.frames), [
      'initialize',
      'session/new',
      'session/set_config_option',
      'session/set_config_option',
      'session/prompt',
    ]);
    assert.deepEqual(withMethod(first.frames, 'session/new')[0].params, {
      cwd: f.scratch,
      mcpServers: [],
    });
    assert.deepEqual(
      withMethod(first.frames, 'session/set_config_option').map((frame) => frame.params),
      [
        { sessionId: 'chat-session-1', configId: 'model-slot', value: 'fixture-model' },
        { sessionId: 'chat-session-1', configId: 'mode-slot', value: 'fixture-review' },
      ],
    );
    assert.equal(
      promptText(first.frames),
      'You are working in a scratch copy of demo.\n\nWhat does this project do?',
    );
    // The frame trace names each frame and never carries file content, tool output or a title,
    // which for a command is the command line.
    const trace = readFileSync(join(firstRequest.work.directory, 'acp-trace.jsonl'), 'utf8');
    assert(!trace.includes('export const') && !trace.includes('Read net.mjs'));
    const { bytes, ...announced } = trace
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((line) => line.toolCallId === 'read-1');
    assert(bytes > 100);
    assert.deepEqual(announced, {
      ms: 0,
      update: 'tool_call',
      toolCallId: 'read-1',
      status: 'in_progress',
      kind: 'read',
      titleLength: 12,
      keys: ['sessionUpdate', 'toolCallId', 'title', 'kind', 'status', 'rawInput', 'locations'],
    });

    // The agent replays the old conversation while it loads. None of it reaches the thread, and
    // the prompt carries no framing because the session already has it.
    const second = await run(
      f,
      request(f, { session: first.result.session, prompt: 'Now explain it.' }),
    );
    assert.deepEqual(methods(second.frames), [
      'initialize',
      'session/load',
      'session/set_config_option',
      'session/set_config_option',
      'session/prompt',
    ]);
    assert.deepEqual(withMethod(second.frames, 'session/load')[0].params, {
      sessionId: 'chat-session-1',
      cwd: f.scratch,
      mcpServers: [],
    });
    assert.equal(promptText(second.frames), 'Now explain it.');
    assert.equal(second.result.assistantText, 'I will read the file first.\n\nChanged it.');
    assert.equal(of(second.events, 'provider.notice').length, 0);

    // A session the agent no longer has is replaced, said once, and the earlier exchange is
    // handed over in the prompt so the model keeps the thread.
    const lost = await run(
      g,
      request(g, {
        session: first.result.session,
        history: [
          { role: 'user', text: 'earlier question' },
          { role: 'assistant', text: 'earlier answer' },
        ],
      }),
    );
    assert.deepEqual(
      of(lost.events, 'provider.notice').map((event) => [event.level, event.message, event.trace]),
      [['warning', 'Previous session could not be resumed; started a new one.', true]],
    );
    assert.deepEqual(methods(lost.frames).slice(0, 3), [
      'initialize',
      'session/load',
      'session/new',
    ]);
    assert.equal(
      promptText(lost.frames),
      'You are working in a scratch copy of demo.\n\nEarlier in this conversation:\n\nUser: earlier question\n\nAssistant: earlier answer\n\nWhat does this project do?',
    );
    assert.equal(lost.result.stopReason, 'done');

    // The controller puts a notes block in front of a message for a resumed session. When the
    // session is lost, the new one reads the notes in its system context, so the block goes.
    const block = turnNotesBlock(['Use pnpm, not npm.'], undefined);
    const lostWithNotes = await run(
      g,
      request(g, {
        session: first.result.session,
        prompt: `${block}\n\nWhat does this project do?`,
      }),
    );
    assert.equal(
      promptText(lostWithNotes.frames).includes('CrewKite attaches'),
      false,
      'a lost session does not get the resumed block',
    );
    assert.ok(promptText(lostWithNotes.frames).endsWith('\n\nWhat does this project do?'));

    // With the thread tools, session/new and session/load each carry the one server, read-only
    // turns included, and each turn has its own token.
    const broker = new ThreadToolsBroker({ home: f.home });
    const threadTools = (turn: ChatTurnRequest) =>
      broker.mint({ ...turn, reader: fixtureReader() });
    const rows = [
      { method: 'session/new', patch: {} },
      { method: 'session/load', patch: { session: first.result.session, readOnly: true } },
    ];
    const tokens = [];
    for (const row of rows) {
      const turn = await run(f, request(f, row.patch), () => {}, threadTools);
      const [opened] = withMethod(turn.frames, row.method);
      const servers = opened.params?.mcpServers as Array<{ name: string; args: string[] }>;
      assert.equal(servers.length, 1);
      assert.deepEqual(servers[0], {
        name: 'crewkite',
        command: process.execPath,
        args: servers[0].args,
        env: [],
      });
      tokens.push(servers[0].args[servers[0].args.indexOf('--token') + 1]);
    }
    assert.equal(new Set(tokens).size, rows.length);
  } finally {
    f.dispose();
    g.dispose();
  }
});

test('a card names its target, closes on a completion under an unknown id or when the agent moves on, and an edit waits for its status', async () => {
  const trail = (events: AgentEvent[]) =>
    events.flatMap((event) =>
      event.type === 'tool.started' || event.type === 'tool.output'
        ? [`${event.type.slice(5)} ${event.callId}`]
        : event.type === 'tool.completed'
          ? [
              `${event.status} ${event.callId}${event.diff ? ' with diff' : ''}${event.summary ? `: ${event.summary}` : ''}`,
            ]
          : [],
    );
  const rows: { edit: (line: string) => string[]; trail: string[]; titles?: string[] }[] = [
    {
      // The agent titles each call with its tool name. A card names the file, the pattern or
      // the command when the frame gives one, and keeps the agent's title when it does not.
      edit: (line) => {
        const frame = JSON.parse(line);
        const update = frame.params?.update;
        if (update?.toolCallId === 'read-1' && update.sessionUpdate === 'tool_call_update')
          return [];
        if (update?.toolCallId !== 'read-1') return [line];
        const file = update.locations[0].path;
        const cwd = file.slice(0, Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')));
        const call = (toolCallId: string, kind: string, rawInput: object, path?: string) =>
          JSON.stringify({
            ...frame,
            params: {
              ...frame.params,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId,
                title: `${kind}_tool`,
                kind,
                status: 'in_progress',
                rawInput,
                ...(path ? { locations: [{ path }] } : {}),
              },
            },
          });
        return [
          call('read-1', 'read', { AbsolutePath: file, StartLine: 3, EndLine: 9 }, file),
          call('read-2', 'read', {}, '/outside/notes.md'),
          call('read-3', 'read', {}),
          call('search-1', 'search', { Query: 'total' }, `${cwd}/src`),
          call('search-2', 'search', { Query: 'total' }, cwd),
          call('edit-2', 'edit', {}, file),
          call('run-1', 'execute', { CommandLine: `${'x'.repeat(130)}\nsecond line` }),
        ];
      },
      titles: [
        'Read net.mjs lines 3-9',
        'Read /outside/notes.md',
        'read_tool',
        'Search total in src',
        'Search total',
        'Edit net.mjs',
        `Run ${'x'.repeat(119)}…`,
        'Edit net.mjs',
      ],
      trail: [
        'started read-1',
        'started read-2',
        'started read-3',
        'started search-1',
        'started search-2',
        'started edit-2',
        'started run-1',
        'started edit-1',
        'ok edit-1 with diff',
        'ok read-1',
        'ok read-2',
        'ok read-3',
        'ok search-1',
        'ok search-2',
        'error edit-2: The turn ended before this tool reported a result.',
        'error run-1: The turn ended before this tool reported a result.',
      ],
    },
    {
      // A fetch arrives as other. The agent's reply closes it with no output and no words, so
      // the card stays one line.
      edit: (line) => {
        const frame = JSON.parse(line);
        const update = frame.params?.update;
        if (update?.toolCallId !== 'read-1') return [line];
        if (update.sessionUpdate === 'tool_call_update') return [];
        return [
          JSON.stringify({
            ...frame,
            params: {
              ...frame.params,
              update: { ...update, toolCallId: 'fetch-1', kind: 'fetch', locations: undefined },
            },
          }),
        ];
      },
      trail: ['started fetch-1', 'started edit-1', 'ok edit-1 with diff', 'ok fetch-1'],
    },
    {
      // The read's completion arrives under a frame id the agent never announced.
      edit: (line) => {
        const frame = JSON.parse(line);
        const update = frame.params?.update;
        if (update?.toolCallId === 'read-1' && update.status === 'completed')
          update.toolCallId = 'frame-9';
        return [JSON.stringify(frame)];
      },
      trail: [
        'started read-1',
        'output read-1',
        'ok read-1',
        'started edit-1',
        'ok edit-1 with diff',
      ],
    },
    {
      // An edit opens first, a read runs beside it, and a search starts while the read is still
      // running. The read then fails. A new call does not close the read, so its status stands.
      edit: (line) => {
        const frame = JSON.parse(line);
        const update = frame.params?.update;
        const swap = (next: object) =>
          JSON.stringify({ ...frame, params: { ...frame.params, update: next } });
        if (update?.sessionUpdate === 'tool_call' && update.toolCallId === 'read-1')
          return [
            swap({
              sessionUpdate: 'tool_call',
              toolCallId: 'edit-1',
              title: 'Edit net.mjs',
              kind: 'edit',
              status: 'pending',
            }),
            line,
          ];
        if (update?.sessionUpdate === 'tool_call' && update.toolCallId === 'edit-1')
          return [
            swap({
              sessionUpdate: 'tool_call',
              toolCallId: 'search-1',
              title: 'Search total',
              kind: 'search',
              status: 'in_progress',
            }),
            swap({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'failed' }),
          ];
        return update?.toolCallId === 'read-1' && update.status === 'completed' ? [] : [line];
      },
      trail: [
        'started edit-1',
        'started read-1',
        'started search-1',
        'error read-1',
        'ok edit-1 with diff',
        'ok search-1',
      ],
    },
    {
      // A usage update closes the read, the edit parks on a permission card, and the read's
      // completion arrives late under a frame id with no title. It must not close the edit.
      edit: (line) => {
        const frame = JSON.parse(line);
        const update = frame.params?.update;
        const swap = (next: object) =>
          JSON.stringify({ ...frame, params: { ...frame.params, update: next } });
        if (update?.sessionUpdate === 'tool_call' && update.toolCallId === 'read-1')
          return [line, swap({ sessionUpdate: 'usage_update', used: 20, size: 1024 })];
        if (update?.sessionUpdate === 'tool_call' && update.toolCallId === 'edit-1')
          return [
            swap({
              ...update,
              content: [{ type: 'diff', path: 'net.mjs', oldText: 'a\n', newText: 'b\n' }],
            }),
            JSON.stringify({
              jsonrpc: '2.0',
              id: 'perm-9',
              method: 'session/request_permission',
              params: {
                sessionId: frame.params.sessionId,
                toolCall: { toolCallId: 'edit-1' },
                options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
              },
            }),
            swap({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'frame-9',
              status: 'completed',
              content: [{ type: 'content', content: { type: 'text', text: 'export const' } }],
            }),
          ];
        return update?.sessionUpdate === 'tool_call_update' ? [] : [line];
      },
      trail: [
        'started read-1',
        'ok read-1',
        'started edit-1',
        'error edit-1: The turn ended before this tool reported a result.',
      ],
    },
  ];
  for (const row of rows) {
    const f = rig('chat-stream', rewrite(String(row.edit)));
    try {
      const turn = await run(f, request(f));
      assert.deepEqual(trail(turn.events), row.trail);
      if (row.titles)
        assert.deepEqual(
          of(turn.events, 'tool.started').map((event) => event.title),
          row.titles,
        );
      assert.equal(turn.result.stopReason, 'done');
    } finally {
      f.dispose();
    }
  }
});

test('a permission request parks the turn until answered, and the policy answers only what it allows', async () => {
  const options = [
    { id: 'once', label: 'Once', kind: 'allow-once' },
    { id: 'always', label: 'Always', kind: 'allow-thread' },
    { id: 'deny', label: 'Deny', kind: 'deny' },
  ];
  for (const row of [
    {
      policy: 'ask',
      scenario: 'chat-permission',
      answer: 'always',
      selected: 'always',
      status: 'ok',
      changed: ['net.mjs'],
    },
    {
      policy: 'allow-edits',
      scenario: 'chat-permission',
      answer: null,
      selected: 'once',
      status: 'ok',
      changed: ['net.mjs'],
    },
    {
      policy: 'allow-edits',
      scenario: 'chat-permission-execute',
      answer: 'deny',
      selected: 'deny',
      status: 'denied',
      changed: [],
    },
    {
      policy: 'allow-edits',
      scenario: 'chat-permission-outside',
      answer: 'deny',
      selected: 'deny',
      status: 'denied',
      changed: [],
    },
    {
      policy: 'allow-all',
      scenario: 'chat-permission-execute',
      answer: null,
      selected: 'once',
      status: 'ok',
      changed: [],
    },
    {
      policy: 'allow-all',
      scenario: 'chat-permission-outside',
      answer: 'deny',
      selected: 'deny',
      status: 'denied',
      changed: [],
    },
    {
      // The client announces a kind this app does not know, so the call counts as other. A
      // thread grant for other does not answer it.
      policy: 'ask',
      scenario: 'chat-permission',
      announced: 'think',
      grants: ['other'],
      answer: 'once',
      selected: 'once',
      status: 'ok',
      changed: [],
    },
    {
      // The protocol's own delete kind marks the request, whatever the title says.
      policy: 'ask',
      scenario: 'chat-permission',
      announced: 'delete',
      answer: 'once',
      selected: 'once',
      status: 'ok',
      changed: ['net.mjs'],
    },
  ] as const) {
    const f = rig(row.scenario, 'announced' in row && row.announced ? announce(row.announced) : '');
    try {
      let answered = false;
      const patch = {
        permissionPolicy: row.policy,
        ...('grants' in row ? { permissionGrants: row.grants } : {}),
      };
      const turn = await run(f, request(f, patch), (event, handle) => {
        if (event.type === 'permission.requested' && row.answer !== null)
          setImmediate(() => {
            answered = true;
            handle.respondPermission(event.requestId, row.answer);
          });
        // A parked request resolves only after the person answers. An automatic one never waits.
        if (event.type === 'permission.resolved') assert.equal(answered, row.answer !== null);
      });
      const label = `${row.policy} ${row.scenario}`;
      const requested = of(turn.events, 'permission.requested');
      assert.equal(requested.length, 1, label);
      assert.equal(requested[0].callId, 'tool-1', label);
      // The request names only the tool call id. The question comes from the earlier tool_call.
      assert.equal(
        requested[0].question,
        row.scenario === 'chat-permission-execute' ? 'Run ls?' : 'Run replace_file_content?',
        label,
      );
      assert.deepEqual(requested[0].options, options, label);
      assert.equal(
        requested[0].deletes,
        'announced' in row && row.announced === 'delete' ? true : undefined,
        label,
      );
      assert.deepEqual(
        of(turn.events, 'permission.resolved').map((event) => event.choice),
        [row.selected],
        label,
      );
      assert.deepEqual(
        turn.frames.find((frame) => frame.id === 'perm-1')?.result,
        { outcome: { outcome: 'selected', optionId: row.selected } },
        label,
      );
      assert.deepEqual(
        of(turn.events, 'tool.completed').map((event) => event.status),
        [row.status],
        label,
      );
      assert.equal(turn.result.stopReason, 'done', label);
      assert.deepEqual(turn.result.changedPaths, row.changed, label);
    } finally {
      f.dispose();
    }
  }
});

test('a turn that only reads takes a one-time yes for the installed packages under Allow all, and asks for the rest', async () => {
  // Every row sends the peer's one call as this kind, at this path.
  const recast = (kind: string, path: string) =>
    rewrite(
      `(line)=>{const frame=JSON.parse(line);const update=frame.params?.update;if(update?.toolCallId==='tool-1'&&update.sessionUpdate==='tool_call'){update.kind=${JSON.stringify(kind)};update.locations=[{path:${JSON.stringify(path)}}];update.rawInput={AbsolutePath:${JSON.stringify(path)}};}return [JSON.stringify(frame)];}`,
    );
  const home = realpathSync(mkdtempSync(resolve('internal/acp-packages-')));
  const installed = join(home, 'node_modules/left/index.js');
  mkdirSync(join(home, 'node_modules/left'), { recursive: true });
  writeFileSync(installed, '');
  writeFileSync(join(home, '.env'), '');
  const on = () => home;
  const rows = [
    { name: 'a package file', kind: 'read', path: installed, root: on, by: 'policy' },
    { name: 'a project file', kind: 'read', path: join(home, '.env'), root: on, by: null },
    { name: 'another policy', kind: 'read', path: installed, root: () => null, by: null },
    { name: 'no project named', kind: 'read', path: installed, root: undefined, by: null },
    { name: 'an edit', kind: 'edit', path: installed, root: on, by: 'read-only' },
    { name: 'a command', kind: 'execute', path: installed, root: on, by: 'read-only' },
    { name: 'a turn that writes', kind: 'read', path: installed, root: on, by: null, writes: true },
  ];
  try {
    for (const row of rows) {
      const f = rig('chat-permission', recast(row.kind, row.path));
      try {
        const patch = {
          readOnly: !row.writes,
          ...(row.root ? { dependencyRoot: row.root } : {}),
        };
        const turn = await run(f, request(f, patch), (event, handle) => {
          if (event.type === 'permission.requested' && row.by === null)
            setImmediate(() => handle.respondPermission(event.requestId, 'deny'));
        });
        const [resolved] = of(turn.events, 'permission.resolved');
        assert.equal(resolved.answeredBy ?? null, row.by, row.name);
        assert.equal(resolved.choice, row.by === 'policy' ? 'once' : 'deny', row.name);
      } finally {
        f.dispose();
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a turn that only reads stops when a command or an edit finishes without a question', async () => {
  const line = (what: string) =>
    `The Google client ${what} in a turn that only reads, without asking. CrewKite stopped the turn.`;
  // The peer's one edit finishes with no question, as an allow rule in the person's own settings
  // makes it.
  const rows = [
    { name: 'an edit', prelude: '', message: line('changed a file') },
    { name: 'a command', prelude: announce('execute'), message: line('ran a command') },
    { name: 'a tool of another kind', prelude: announce('other'), message: null },
    { name: 'a turn that writes', prelude: announce('execute'), writes: true, message: null },
    // The client asked and was declined, so nothing ran.
    { name: 'an ask', prelude: '', scenario: 'chat-permission' as const, message: null },
  ];
  for (const row of rows) {
    const f = rig(row.scenario ?? 'chat-stream', row.prelude);
    try {
      const turn = await run(f, request(f, { readOnly: !row.writes }));
      assert.equal(turn.result.stopReason, row.message ? 'error' : 'done', row.name);
      assert.equal(turn.result.failure?.message ?? null, row.message, row.name);
    } finally {
      f.dispose();
    }
  }
});

test("the client's own notes count neither as a change nor as an edit nobody was asked about", async () => {
  for (const [file, counts] of [
    ['.gemini/antigravity-cli/brain/one/plan.md', false],
    ['.gemini/antigravity-cli/brain/../settings.json', true],
    ['notes/brain/plan.md', true],
  ] as const) {
    // The peer's edit names this file in the person's home, and none in the copy.
    const f = rig(
      'chat-stream',
      rewrite(
        `(line)=>[line.replace(/"path":"[^"]*net.mjs"/g,'"path":'+JSON.stringify(process.env.HOME+${JSON.stringify(`/${file}`)}))]`,
      ),
    );
    try {
      for (const readOnly of [true, false]) {
        const gates: string[] = [];
        const turn = await run(f, request(f, { readOnly }), undefined, undefined, {
          earned: true,
          onGate: (_, reason) => gates.push(reason),
        });
        assert.equal(turn.result.stopReason, counts ? 'error' : 'done', file);
        assert.deepEqual(gates, counts ? ['edit'] : [], file);
      }
    } finally {
      f.dispose();
    }
  }
});

test("a turn that only reads starts on CrewKite's rules when the person's own would let something by", async () => {
  const f = rig('chat-stream', announce('other'));
  const { executable, sha256, signerTeamId } = f.client;
  const agent = { executable, sha256, signerTeamId, version: '1.6.4', args: ['acp'], helpers: [] };
  const own = join(f.home, '.gemini', 'antigravity-cli');
  mkdirSync(own, { recursive: true });
  writeFileSync(
    join(own, 'settings.json'),
    '{"gcp":{"project":"mine"},"permissions":{"allow":["command(git)"]}}',
  );
  try {
    const reads = request(f, { readOnly: true });
    const read = await run({ ...f, client: agent }, reads);
    assert.equal(read.result.stopReason, 'done');
    const [acp, option, folder, ...rest] = read.launched.args;
    assert.deepEqual([acp, option, rest], ['acp', '--cli_dir_name', []]);
    assert.equal(join(own, folder), join(reads.work.directory, 'rules'));
    const settings = JSON.parse(read.launched.settings ?? '');
    assert.deepEqual(settings.gcp, { project: 'mine' });
    assert(settings.permissions.deny.includes('command(*)'));
    // The copy of the person's settings goes when the turn ends.
    assert(!existsSync(join(reads.work.directory, 'rules')));
    // An agent that reads its settings somewhere else gets no prompt.
    const deaf = { ...f, client: agent };
    const other = await run(deaf, reads, undefined, undefined, undefined, false);
    assert.match(other.result.failure?.message ?? '', /^Google did not start\. /);
    assert(!other.frames.some((frame) => frame.method === 'session/prompt'));
    // A turn that writes runs on the person's rules, as they set them.
    const written = await run({ ...f, client: agent }, request(f));
    assert.deepEqual(written.launched.args, ['acp']);
    // The bundle takes no rules, so nothing starts.
    const events: AgentEvent[] = [];
    const held = googleChatAdapter({
      launch: () => ({
        client: f.client,
        configuration: null,
        reviewMode: { configId: 'mode', valueId: 'default' },
      }),
    }).startTurn(request(f, { readOnly: true }), (event) => events.push(event));
    assert.match((await held.result).failure?.message ?? '', /^Google did not start\. /);
    assert.deepEqual([held.groups, types(events)], [[], ['turn.started', 'turn.completed']]);
  } finally {
    f.dispose();
  }
});

test("an edit of a file that Google's client runs by itself is the person's call under every policy", async () => {
  for (const [file, asks] of [
    ['.agents/hooks.json', true],
    ['_Agent/plugins/one/plugin.json', true],
    ['.agents/skills/one/SKILL.md', false],
    ['docs/.agents/hooks.json', false],
  ] as const)
    for (const patch of [
      { permissionPolicy: 'allow-edits' },
      { permissionPolicy: 'allow-all' },
      { permissionGrants: ['edit'] },
    ] as const) {
      const f = rig('chat-permission', rewrite(`(line)=>[line.replaceAll('net.mjs','${file}')]`));
      try {
        let target: string | null | undefined;
        const turn = await run(f, request(f, patch), (event, handle, editTarget) => {
          if (event.type !== 'permission.requested') return;
          target = editTarget?.();
          if (asks) setImmediate(() => handle.respondPermission(event.requestId, 'deny'));
        });
        // Balanced and a later policy answer an edit whose target the adapter names.
        assert.equal(target, asks ? null : file);
        const [asked] = of(turn.events, 'permission.requested');
        const [resolved] = of(turn.events, 'permission.resolved');
        const label = `${file} ${JSON.stringify(patch)}`;
        assert.equal(resolved.answeredBy === undefined, asks, label);
        assert.equal(
          asked.reason,
          asks ? "Asked because Google's client runs a file in this place by itself." : undefined,
          label,
        );
      } finally {
        f.dispose();
      }
    }
});

test('an edit ask exposes one consistent scratch target', async () => {
  for (const row of [
    { name: 'same target', patch: {}, target: 'net.mjs' },
    { name: 'new path', patch: { rawInput: { Path: 'other.mjs' } }, target: null },
    {
      name: 'earlier conflicting update',
      patch: { rawInput: { Path: 'net.mjs' } },
      update: { rawInput: { Path: 'other.mjs' } },
      target: null,
    },
    { name: 'outside location', patch: { locations: [{ path: '../outside.md' }] }, target: null },
    {
      name: 'different diff path',
      patch: { content: [{ type: 'diff', path: 'other.mjs', newText: 'sample' }] },
      target: null,
    },
  ]) {
    const f = rig(
      'chat-permission',
      rewrite(`(line)=>{
        const frame=JSON.parse(line);
        if(frame.params?.update?.sessionUpdate==='tool_call') {
          const update=frame.params.update;
          update.rawInput={Path:update.rawInput.TargetFile,Content:'sample'};
        }
        if(frame.method==='session/request_permission') {
          Object.assign(frame.params.toolCall,${JSON.stringify(row.patch)});
          const update=${JSON.stringify('update' in row ? row.update : null)};
          if(update) return [JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{
            sessionId:frame.params.sessionId,update:{sessionUpdate:'tool_call_update',
              toolCallId:frame.params.toolCall.toolCallId,...update}}}),JSON.stringify(frame)];
        }
        return [JSON.stringify(frame)];
      }`),
    );
    try {
      const targets: (string | null | undefined)[] = [];
      await run(f, request(f), (event, handle, editTarget) => {
        if (event.type !== 'permission.requested') return;
        targets.push(editTarget?.());
        handle.respondPermission(event.requestId, 'deny');
      });
      assert.deepEqual(targets, [row.target], row.name);
    } finally {
      f.dispose();
    }
  }
});

test('stop sends a cancel, keeps the partial text, declines a parked permission and reports stopped', async () => {
  // The agent answers a cancel with a line of its own, here in two pieces. After the person's
  // stop it stays out of the thread. When the agent cancels on its own, it is the reply.
  const said = (text: string) =>
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'chat-session-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      },
    });
  const f = rig(
    'chat-cancel',
    rewrite(
      `(line)=>line.includes('"stopReason":"cancelled"')?[${JSON.stringify(said('\n\nThe request was '))},${JSON.stringify(said('cancelled by the client.'))},line]:[line]`,
    ),
  );
  const g = rig('chat-permission');
  const h = rig(
    'chat-max-tokens',
    rewrite(
      `(line)=>[line.replace('"max_tokens"','"cancelled"').replace('"cut off"','"The request was cancelled by the client."')]`,
    ),
  );
  try {
    const turn = await run(f, request(f), (event, handle) => {
      if (event.type === 'text.delta') setImmediate(() => handle.stop());
    });
    assert.deepEqual(
      withMethod(turn.frames, 'session/cancel').map((frame) => frame.params),
      [{ sessionId: 'chat-session-1' }],
    );
    assert.deepEqual(types(turn.events), [
      'turn.started',
      'text.delta',
      'text.completed',
      'turn.completed',
    ]);
    assert.equal(turn.result.stopReason, 'stopped');
    assert.equal(turn.result.failure, null);
    assert.equal(turn.result.assistantText, 'working');
    assert.equal(turn.result.session?.sessionId, 'chat-session-1');

    // The person presses Stop while the permission card is up. The agent is told no, and the
    // card closes.
    const parked = await run(g, request(g), (event, handle) => {
      if (event.type === 'permission.requested') setImmediate(() => handle.stop());
    });
    assert.deepEqual(
      of(parked.events, 'permission.resolved').map((event) => event.choice),
      ['cancelled'],
    );
    assert.deepEqual(parked.frames.find((frame) => frame.id === 'perm-1')?.result, {
      outcome: { outcome: 'cancelled' },
    });
    assert.deepEqual(
      of(parked.events, 'tool.completed').map((event) => event.status),
      ['error'],
    );
    assert.equal(parked.result.stopReason, 'stopped');
    assert.equal(parked.result.failure, null);

    const own = await run(h, request(h));
    assert.equal(own.result.stopReason, 'stopped');
    assert.equal(own.result.assistantText, 'The request was cancelled by the client.');
  } finally {
    f.dispose();
    g.dispose();
    h.dispose();
  }
});

test('the end of a prompt becomes a stop reason, a quota error carries its reset time, files go as the blocks the agent declared, and a model the client does not serve is one line', async () => {
  type Stored = ReturnType<typeof stored>;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]);
  const link = ({ attachment, path }: Stored) => ({
    type: 'resource_link',
    uri: pathToFileURL(path).href,
    name: attachment.name,
    mimeType: attachment.mimeType,
    size: attachment.bytes,
  });
  const declared = { image: true, audio: true, embeddedContext: true };
  const none = { image: false, audio: false, embeddedContext: false };
  // The max_tokens scenario, ending on another stop reason.
  const ending = (reason: string) =>
    rewrite(`(line)=>[line.replace('"max_tokens"',${JSON.stringify(reason)})]`);
  for (const row of [
    // Only end_turn is done. A known limit stopped the agent partway, and any other end leaves
    // CrewKite unable to say how far it got.
    {
      scenario: 'chat-max-tokens',
      stopReason: 'error',
      failure: { kind: 'incomplete', method: 'session/prompt', code: null, resetsAt: null },
      notice: 'The reply stopped at the model output limit.',
    },
    {
      scenario: 'chat-max-tokens',
      prelude: ending('"max_turn_requests"'),
      stopReason: 'error',
      failure: { kind: 'incomplete', method: 'session/prompt', code: null, resetsAt: null },
      notice: 'The agent stopped at its limit of steps for one turn.',
    },
    {
      scenario: 'chat-max-tokens',
      prelude: ending('"paused"'),
      stopReason: 'error',
      failure: {
        kind: 'completion-unknown',
        method: 'session/prompt',
        code: null,
        resetsAt: null,
      },
      notice: 'The Google client ended the turn with an unrecognized reason: paused.',
    },
    {
      scenario: 'chat-max-tokens',
      prelude: ending('7'),
      stopReason: 'error',
      failure: {
        kind: 'completion-unknown',
        method: 'session/prompt',
        code: null,
        resetsAt: null,
      },
      notice: 'The Google client ended the turn with an unrecognized reason: unreadable.',
    },
    {
      // Each file goes in the richest block the agent declared. Text files embed as text.
      scenario: 'chat-attach',
      stopReason: 'done',
      failure: null,
      files: (f: Rig) => [
        stored(f, 'shot.png', 'image/png', png),
        stored(f, 'memo.wav', 'audio/wav', 'RIFF fixture'),
        stored(f, 'notes.md', 'text/markdown', '# Notes\n'),
        stored(f, 'report.pdf', 'application/pdf', '%PDF-1.7 fixture'),
      ],
      blocks: (files: Stored[]) => [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        {
          type: 'audio',
          data: Buffer.from('RIFF fixture').toString('base64'),
          mimeType: 'audio/wav',
        },
        {
          type: 'resource',
          resource: {
            uri: pathToFileURL(files[2].path).href,
            mimeType: 'text/markdown',
            text: '# Notes\n',
          },
        },
        {
          type: 'resource',
          resource: {
            uri: pathToFileURL(files[3].path).href,
            mimeType: 'application/pdf',
            blob: Buffer.from('%PDF-1.7 fixture').toString('base64'),
          },
        },
      ],
      capabilities: declared,
      sent: [
        'sent as an image block below',
        'sent as an audio block below',
        'sent as an embedded resource below',
        'sent as an embedded resource below',
      ],
    },
    {
      // An inline form past the frame limit goes as a link, and the turn says so.
      scenario: 'chat-attach',
      stopReason: 'done',
      failure: null,
      files: (f: Rig) => [stored(f, 'large.png', 'image/png', Buffer.alloc(16 * 1024 * 1024, 1))],
      blocks: (files: Stored[]) => files.map(link),
      capabilities: declared,
      notice: 'Sent as a file link, too large to send inline: large.png.',
    },
    {
      // An earlier file goes as a link even where the agent declared its block, with no notice.
      scenario: 'chat-attach',
      stopReason: 'done',
      failure: null,
      files: (f: Rig) => [{ ...stored(f, 'shot.png', 'image/png', png), earlier: true }],
      blocks: (files: Stored[]) => files.map(link),
      capabilities: declared,
    },
    {
      // A prompt error over earlier files alone is not a refusal of them.
      scenario: 'chat-error',
      stopReason: 'error',
      failure: { kind: 'protocol', method: 'session/prompt', code: -32603, resetsAt: null },
      files: (f: Rig) => [{ ...stored(f, 'shot.png', 'image/png', png), earlier: true }],
      blocks: (files: Stored[]) => files.map(link),
      capabilities: none,
    },
    {
      // An agent that declares nothing gets a link, which every agent must accept.
      scenario: 'chat-stream',
      stopReason: 'done',
      failure: null,
      files: (f: Rig) => [stored(f, 'shot.png', 'image/png', png)],
      blocks: (files: Stored[]) => files.map(link),
      capabilities: none,
    },
    {
      scenario: 'chat-error',
      stopReason: 'error',
      failure: {
        kind: 'attachment-rejected',
        method: 'session/prompt',
        code: -32603,
        resetsAt: null,
        providerMessage: 'Internal error: boom',
      },
      files: (f: Rig) => [stored(f, 'shot.png', 'image/png', png)],
      blocks: (files: Stored[]) => files.map(link),
      capabilities: none,
    },
    {
      // A quota error stays a quota error when the prompt carried files.
      scenario: 'chat-quota',
      stopReason: 'limit',
      failure: {
        kind: 'usage-limit',
        method: 'session/prompt',
        code: -32603,
        resetsAt: '2026-10-23T14:30:00.000Z',
      },
      files: (f: Rig) => [stored(f, 'shot.png', 'image/png', png)],
      blocks: (files: Stored[]) => files.map(link),
      capabilities: none,
    },
    {
      scenario: 'chat-refusal',
      stopReason: 'error',
      failure: { kind: 'model-unavailable', method: 'session/prompt', code: null, resetsAt: null },
    },
    {
      // The backend's 404 on the first prompt, for a model on the client's list.
      scenario: 'chat-model-missing',
      stopReason: 'error',
      failure: {
        kind: 'model-unavailable',
        method: 'session/prompt',
        code: -32603,
        resetsAt: null,
      },
      line: 'Google does not serve the model fixture-model to this account.',
    },
    {
      // A typed ID outside the client's list is refused when the turn sets it, same line.
      scenario: 'chat-model-missing',
      model: 'fixture-typed',
      stopReason: 'error',
      failure: {
        kind: 'model-unavailable',
        method: 'session/set_config_option',
        code: null,
        resetsAt: null,
      },
      line: 'Google does not serve the model fixture-typed to this account.',
    },
    {
      scenario: 'chat-quota',
      stopReason: 'limit',
      failure: {
        kind: 'usage-limit',
        method: 'session/prompt',
        code: -32603,
        resetsAt: '2026-10-23T14:30:00.000Z',
      },
    },
    {
      scenario: 'chat-error',
      stopReason: 'error',
      failure: { kind: 'protocol', method: 'session/prompt', code: -32603, resetsAt: null },
    },
  ] as const) {
    const f = rig(row.scenario, 'prelude' in row ? row.prelude : '');
    try {
      const files = row.files?.(f) ?? [];
      const model = (row as { model?: string }).model ?? 'fixture-model';
      const turn = await run(
        f,
        request(f, { files, selection: { family: 'google', model, effort: 'default' } }),
      );
      if ('line' in row) assert.equal(turn.result.failure?.message, row.line, row.scenario);
      if (row.blocks) {
        const [prompt] = withMethod(turn.frames, 'session/prompt');
        assert(prompt?.params, row.scenario);
        const [text, ...rest] = prompt.params.prompt as unknown[];
        // The text lists the files of this message, one line each, and nothing for an earlier file.
        const own = files.filter((file) => !('earlier' in file));
        const tails: readonly string[] =
          (row as { sent?: readonly string[] }).sent ?? own.map(() => 'sent as a file link below');
        const lines = own.map(
          ({ attachment }, index) =>
            `${attachment.name}, ${attachment.mimeType}, ${byteSize(attachment.bytes)}, ${tails[index]}`,
        );
        assert.deepEqual(
          text,
          {
            type: 'text',
            text: `You are working in a scratch copy of demo.\n\nWhat does this project do?${lines.length ? `\n\nFiles attached to this message:\n${lines.join('\n')}` : ''}`,
          },
          row.scenario,
        );
        assert.deepEqual(rest, row.blocks(files), row.scenario);
        assert.deepEqual(turn.capabilities, [row.capabilities], row.scenario);
      }
      assert.equal(turn.result.stopReason, row.stopReason, row.scenario);
      const last = of(turn.events, 'turn.completed')[0];
      assert.equal(last.stopReason, row.stopReason, row.scenario);
      assert.deepEqual(last.failure, turn.result.failure, row.scenario);
      if (row.failure === null) assert.equal(turn.result.failure, null, row.scenario);
      else {
        const { failure } = turn.result;
        assert.deepEqual(
          {
            kind: failure?.kind,
            method: failure?.method,
            code: failure?.code,
            resetsAt: failure?.resetsAt,
            ...('providerMessage' in row.failure
              ? { providerMessage: failure?.providerMessage }
              : {}),
          },
          row.failure,
          row.scenario,
        );
        assert(failure?.message && failure.nextAction, row.scenario);
      }
      const notices = of(turn.events, 'provider.notice').map((event) => event.message);
      assert.deepEqual(notices, 'notice' in row ? [row.notice] : [], row.scenario);
    } finally {
      f.dispose();
    }
  }
});

test('an unknown update or method goes to the frame trace and never the thread, and the turn goes on', async () => {
  const f = rig('chat-unknown');
  try {
    // The launch offers no thought-level choice, so a high selection runs at the client default
    // and the badge says so.
    const req = request(f, {
      selection: { family: 'google', model: 'fixture-model', effort: 'high' },
    });
    const turn = await run(f, req);
    assert.equal(of(turn.events, 'turn.started')[0]?.effort, 'default');
    assert.deepEqual(types(turn.events), [
      'turn.started',
      'text.delta',
      'text.completed',
      'turn.completed',
    ]);
    const trace = readFileSync(join(req.work.directory, 'acp-trace.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(trace.flatMap((line) => line.update ?? line.method ?? []).slice(-4), [
      'fancy_new_update',
      '$/progress',
      'fancy_new_update',
      'agent_message_chunk',
    ]);
    assert.equal(turn.result.stopReason, 'done');
    assert.equal(turn.result.assistantText, 'still here');
  } finally {
    f.dispose();
  }
});

test('the client starts with Git held to the scratch copy', async () => {
  const f = rig('chat-stream');
  try {
    const turn = await run(f, request(f));
    assert.equal(turn.launched.env.GIT_CEILING_DIRECTORIES, realpathSync.native(f.home));
    assert.equal(turn.launched.env.GIT_DIR, undefined);
    const night = await run(f, request(f, { noRepository: '/none/here' }));
    assert.equal(night.launched.env.GIT_DIR, '/none/here');
  } finally {
    f.dispose();
  }
});

type Call = { name: string; kind: string; rawInput?: object; [field: string]: unknown };
/**
 * A rig whose client takes rules from CrewKite and makes these calls. `@` at the start of a path
 * stands for the rig's home.
 */
function nightRig(calls: Call[]) {
  const f = rig(
    'chat-tool-ask',
    `import{dirname}from'node:path';process.env.FIXTURE_CALLS=${JSON.stringify(JSON.stringify(calls))}.replaceAll('@/',dirname(process.argv[1])+'/');`,
  );
  const { executable, sha256, signerTeamId } = f.client;
  const person = join(f.home, 'person');
  mkdirSync(join(person, '.gemini/antigravity-cli'), { recursive: true });
  return {
    ...f,
    person,
    client: { executable, sha256, signerTeamId, version: '1.6.4', args: ['acp'], helpers: [] },
    turn: (patch: Partial<ChatTurnRequest> = {}) =>
      request(f, {
        nightRules: true,
        permissionPolicy: 'allow-edits',
        environment: { ...environment, HOME: person },
        ...patch,
      }),
  };
}
const refuseAll = (event: AgentEvent, handle: ChatTurnHandle) => {
  if (event.type !== 'permission.requested') return;
  // A lasting yes would keep the client from asking.
  assert(!event.options.some((option) => option.kind === 'allow-thread'));
  handle.respondPermission(event.requestId, 'deny');
};
const outcomes = (frames: Frame[]) =>
  frames
    .filter((frame) => String(frame.id).startsWith('perm-'))
    .map((frame) => (frame.result as { outcome: { optionId?: string } }).outcome.optionId);

test('at night CrewKite answers for its own tools by the exact name, and for no other', async () => {
  const broker = new ThreadToolsBroker({
    home: tmpdir(),
    random: (size) => Buffer.alloc(size, 7),
  });
  const server = 'crewkite-0707070707070707';
  const own = (ServerName: unknown, ToolName: unknown): Call => ({
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: { ServerName, ToolName, Arguments: {} },
  });
  const plain = (name: string): Call => ({ name, kind: 'other', rawInput: {} });
  const rows: [call: Call, yes: boolean][] = [
    [own(server, 'thread_diff'), true],
    [own('crewkite', 'thread_diff'), false],
    [own([server], 'thread_diff'), false],
    [own(server, 'thread_diff_2'), false],
    [own(server, 'toString'), false],
    [{ ...own(server, 'thread_diff'), name: 'thread_diff' }, false],
    [plain(`mcp_${server}_thread_diff`), true],
    [plain('mcp_crewkite_thread_diff'), false],
    [plain(`mcp_${server}_x_thread_diff`), false],
    [plain('thread_diff'), false],
  ];
  try {
    for (const [call, yes] of rows) {
      const f = nightRig([call]);
      try {
        const turn = await run(f, f.turn(), refuseAll, ({ taskId, turnId }) =>
          broker.mint({ taskId, turnId, reader: fixtureReader(), ownName: true }),
        );
        const name = JSON.stringify(call);
        assert.equal(turn.result.stopReason, 'done', name);
        assert.deepEqual(outcomes(turn.frames), [yes ? 'allow' : 'deny'], name);
        assert.equal(of(turn.events, 'permission.requested').length, yes ? 0 : 1, name);
        assert.equal(of(turn.events, 'tool.completed')[0].status, yes ? 'ok' : 'denied', name);
        if (yes) assert.equal(of(turn.events, 'tool.started')[0].kind, 'other', name);
      } finally {
        f.dispose();
      }
    }
  } finally {
    await broker.close();
  }
});

test('at night the command tool runs by its exact name, and only on a turn with the sandbox', async () => {
  const broker = new ThreadToolsBroker({
    home: tmpdir(),
    random: (size) => Buffer.alloc(size, 7),
  });
  const server = 'crewkite-0707070707070707';
  const own = (ServerName: unknown, ToolName: unknown): Call => ({
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: { ServerName, ToolName, Arguments: { command: 'ls' } },
  });
  const plain = (name: string): Call => ({ name, kind: 'other', rawInput: { command: 'ls' } });
  const sandboxed = async () => ({ ok: true, text: 'exit 0' });
  const rows: [call: Call, patch: Partial<ChatTurnRequest>, yes: string | null][] = [
    [own(server, 'run_command'), { sandboxed }, 'command'],
    [own(server, 'thread_diff'), { sandboxed }, 'other'],
    [own(server, 'thread_diff'), {}, 'other'],
    // The turn has no sandbox, so the tool is not CrewKite's.
    [own(server, 'run_command'), {}, null],
    [own('crewkite', 'run_command'), { sandboxed }, null],
    [own([server], 'run_command'), { sandboxed }, null],
    [own(server, 'run_command_2'), { sandboxed }, null],
    [own(server, 'toString'), { sandboxed }, null],
    [{ ...own(server, 'run_command'), name: 'run_command' }, { sandboxed }, null],
    [plain(`mcp_${server}_run_command`), { sandboxed }, 'command'],
    [plain('mcp_crewkite_run_command'), { sandboxed }, null],
    [plain(`mcp_${server}_x_run_command`), { sandboxed }, null],
    [plain('run_command'), { sandboxed }, null],
  ];
  try {
    for (const [call, patch, yes] of rows) {
      const f = nightRig([call]);
      try {
        const turn = await run(
          f,
          f.turn(patch),
          refuseAll,
          (req) =>
            broker.mint({
              taskId: req.taskId,
              turnId: req.turnId,
              reader: fixtureReader(),
              run: req.sandboxed,
              ownName: true,
            }),
          {
            earned: true,
            onGate: (_executable, reason) => assert.fail(reason),
            onBroke: () => assert.fail('broke'),
          },
        );
        const name = `${JSON.stringify(call)} ${Object.keys(patch)}`;
        assert.equal(turn.result.stopReason, 'done', name);
        assert.deepEqual(outcomes(turn.frames), [yes ? 'allow' : 'deny'], name);
        assert.equal(of(turn.events, 'permission.requested').length, yes ? 0 : 1, name);
        assert.equal(of(turn.events, 'tool.completed')[0].status, yes ? 'ok' : 'denied', name);
        if (yes) assert.equal(of(turn.events, 'tool.started')[0].kind, yes, name);
      } finally {
        f.dispose();
      }
    }
  } finally {
    await broker.close();
  }
});

test('at night the client starts under rules of CrewKite, and its reads stay in the copy', async () => {
  const read = (path: string, rawInput: object = { Path: path }): Call => ({
    name: 'read_file',
    kind: 'read',
    rawInput,
    locations: [{ path }],
  });
  const own = '@/person/.gemini/antigravity-cli';
  const notes = {
    name: 'notes',
    command: 'notes',
    args: [],
    env: {},
    policy: 'ask',
    readTools: [],
  };
  const mcp = { servers: [notes], notes: [], secrets: [] } as unknown as ChatTurnRequest['mcp'];
  const rows: [Call, boolean][] = [
    [read('@/scratch/net.mjs'), true],
    [read('@/scratch'), true],
    [read('@/person/key'), false],
    [read('@/scratch/../person/key'), false],
    // A link in the copy that leads out of it.
    [read('@/scratch/way/key'), false],
    [read('@/scratch/net.mjs', { Path: '@/person/key' }), false],
    [read('@/scratch/net.mjs', {}), false],
    [{ name: 'read_resource', kind: 'read', rawInput: { ServerName: 'x' } }, false],
    // What the client put aside of this conversation, and not of another one.
    [read(`${own}/brain/chat-session-1/out.txt`), true],
    [read(`${own}/brain/chat-session-2/out.txt`), false],
    [read(`${own}/brain/chat-session-1/way`), false],
    [read(`${own}/settings.json`), false],
  ];
  for (const [call, yes] of rows) {
    const f = nightRig([call]);
    try {
      writeFileSync(join(f.scratch, 'net.mjs'), '');
      writeFileSync(join(f.person, 'key'), '');
      symlinkSync(f.person, join(f.scratch, 'way'));
      const mine = join(f.person, '.gemini/antigravity-cli');
      writeFileSync(join(mine, 'settings.json'), '{"permissions":{"allow":["command(*)"]}}');
      for (const session of ['chat-session-1', 'chat-session-2']) {
        mkdirSync(join(mine, 'brain', session), { recursive: true });
        writeFileSync(join(mine, 'brain', session, 'out.txt'), '');
        symlinkSync(join(f.person, 'key'), join(mine, 'brain', session, 'way'));
      }
      const turn = await run(f, f.turn({ readOnly: true, mcp }), refuseAll);
      const name = JSON.stringify(call);
      assert.equal(turn.result.stopReason, 'done', name);
      assert.deepEqual(outcomes(turn.frames), [yes ? 'allow' : 'deny'], name);
      assert.equal(of(turn.events, 'permission.requested').length, yes ? 0 : 1, name);
      const { permissions } = JSON.parse(turn.launched.settings ?? '');
      assert.equal(permissions.allow, undefined);
      assert.deepEqual(withMethod(turn.frames, 'session/new')[0]?.params?.mcpServers, []);
      assert(permissions.deny.includes('command(*)'));
      assert(permissions.ask.includes('read_file(*)'));
    } finally {
      f.dispose();
    }
  }
});

test('at night the work goes on after a refusal, and no edit reaches what a client runs', async () => {
  const edit = (path: string): Call => ({
    name: 'write_file',
    kind: 'edit',
    rawInput: { Path: `@/scratch/${path}`, Content: '' },
    locations: [{ path: `@/scratch/${path}` }],
  });
  const names = ['.agents/hooks.json', 'app/.claude/settings.json', 'way/a.md', '.Codex/a', 'a.md'];
  // By day only what Google's own client runs is the person's call under Allow edits.
  for (const [nightRules, answers] of [
    [true, ['deny', 'deny', 'deny', 'deny', 'allow']],
    [undefined, ['deny', 'allow', 'allow', 'allow', 'allow']],
  ] as const) {
    const f = nightRig(names.map(edit));
    try {
      mkdirSync(join(f.scratch, '.agents'));
      symlinkSync('.agents', join(f.scratch, 'way'));
      const turn = await run(f, f.turn({ nightRules }), (event, handle) => {
        if (event.type !== 'permission.requested') return;
        const yes = answers[Number(event.requestId.split(':').at(-1)) - 1] === 'allow';
        if (!yes) handle.respondPermission(event.requestId, 'deny');
      });
      const prompts = withMethod(turn.frames, 'session/prompt').map((frame) =>
        JSON.stringify(frame.params?.prompt),
      );
      assert.equal(turn.result.stopReason, 'done');
      if (nightRules) {
        assert.deepEqual(outcomes(turn.frames), answers);
        assert.equal(prompts.length, 5);
        assert.match(prompts[4], /CrewKite refused that step, /);
      } else {
        // The reply ends at the person's no.
        assert.deepEqual(outcomes(turn.frames), ['deny']);
        assert.equal(prompts.length, 1);
      }
    } finally {
      f.dispose();
    }
  }
  // An agent that asks again and again is not sent on for ever. CrewKite refuses a command by itself
  // in a turn that only reads, so that one goes on by day too.
  const command = { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'make' } };
  for (const [patch, prompts] of [
    [{}, 6],
    [{ nightRules: undefined }, 1],
    [{ nightRules: undefined, readOnly: true }, 6],
  ] as const) {
    const g = nightRig(Array.from({ length: 9 }, () => command));
    try {
      const turn = await run(g, g.turn({ ...patch, permissionPolicy: 'ask' }), (event, handle) => {
        if (event.type === 'permission.requested')
          handle.respondPermission(event.requestId, 'deny');
      });
      assert.equal(withMethod(turn.frames, 'session/prompt').length, prompts);
    } finally {
      g.dispose();
    }
  }
});

test('a client that does not keep to the rules of a night stops, and a day has none', async () => {
  const unasked = { unasked: true, rawInput: { Path: 'a.md' }, locations: [{ path: 'a.md' }] };
  const command = { ...unasked, name: 'run_command', kind: 'execute' };
  const read = { ...unasked, name: 'read_file', kind: 'read' };
  const edit = { ...unasked, name: 'write_file', kind: 'edit' };
  const list = { unasked: true, name: 'list_resources', kind: 'read' };
  const rows: [Call[], takes: boolean, Partial<ChatTurnRequest>, stop: string, RegExp?][] = [
    ...[command, read, edit].map((call): (typeof rows)[number] => [
      [call],
      true,
      { permissionGrants: ['edit'] },
      'error',
      /did something without the question CrewKite asks for at night/,
    ]),
    [[list], true, {}, 'done'],
    [[command, read], true, { nightRules: undefined }, 'done'],
    // It reads its settings somewhere else, so nothing is sent and the next provider takes the work.
    [[], false, {}, 'held', /^Google takes no turns .+ did not keep to the rules/],
  ];
  for (const earned of [true, false])
    for (const [calls, takes, patch, stop, line] of rows) {
      const f = nightRig(calls);
      let broke = 0;
      try {
        const turn = await run(
          f,
          f.turn(patch),
          refuseAll,
          undefined,
          { earned, onGate: (_executable, reason) => assert.fail(reason), onBroke: () => broke++ },
          takes,
        );
        const name = `${JSON.stringify(calls)} takes=${takes} earned=${earned}`;
        assert.equal(turn.result.stopReason, stop, name);
        assert.equal(broke, line ? 1 : 0, name);
        if (line) assert.match(turn.result.failure?.message ?? '', line);
        if (!takes) assert.equal(withMethod(turn.frames, 'session/prompt').length, 0);
      } finally {
        f.dispose();
      }
    }
});

test('a client that cannot be held to the rules of a night is not started', async () => {
  const f = nightRig([]);
  try {
    const hooks = join(f.person, '.gemini/config');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'hooks.json'), '{}');
    const events: AgentEvent[] = [];
    const held = googleChatAdapter({
      launch: () => ({
        client: f.client,
        configuration: null,
        reviewMode: { configId: 'mode', valueId: 'default' },
      }),
    }).startTurn(f.turn(), (event) => events.push(event));
    const { stopReason, failure } = await held.result;
    assert.deepEqual([stopReason, failure?.kind, held.groups], ['held', 'held', []]);
    assert.match(failure?.message ?? '', /^Google takes no turns while you are away\. /);
  } finally {
    f.dispose();
  }
});

// An agent build that earned its review mode from its own replies is held to it during the turn.
// The 1.4.0 bundle's mode rests on recorded evidence, and the same frames from it end done.
test('a turn on an agent that earned its review mode stops when an edit lands unasked, the mode is not confirmed, a file or terminal service is asked for, or a subagent starts with subagents off', async () => {
  const stopped = (what: string) =>
    `The Google agent ${what}. CrewKite stopped the turn and no longer runs this build.`;
  const rows: {
    scenario: AcpChatPeerCase;
    patch?: Partial<ChatTurnRequest>;
    /** The option the person picks for each permission request. */
    answer?: 'deny' | 'always';
    gate: string | null;
    message?: string;
  }[] = [
    { scenario: 'chat-stream', gate: 'edit', message: stopped('edited a file without asking') },
    // A thread grant for edits told the agent to stop asking.
    { scenario: 'chat-stream', patch: { permissionGrants: ['edit'] }, gate: null },
    { scenario: 'chat-permission', patch: { permissionPolicy: 'allow-edits' }, gate: null },
    // A request the person denied asked for nothing that landed.
    {
      scenario: 'chat-gate-denied',
      answer: 'deny',
      gate: 'edit',
      message: stopped('edited a file without asking'),
    },
    // Allow for this thread told the agent to stop asking for edits in this session.
    { scenario: 'chat-gate-denied', answer: 'always', gate: null },
    // A policy answer on an agent that offers only allow-always is not the person's grant.
    {
      scenario: 'chat-gate-always-only',
      patch: { permissionPolicy: 'allow-edits' },
      gate: 'edit',
      message: stopped('edited a file without asking'),
    },
    {
      scenario: 'chat-gate-mode',
      gate: 'mode',
      message: stopped('did not confirm the mode that asks before edits'),
    },
    {
      scenario: 'chat-gate-drift',
      gate: 'mode',
      message: stopped('left the mode that asks before edits'),
    },
    {
      scenario: 'chat-gate-fs',
      gate: 'service',
      message: stopped('asked for a file or terminal service CrewKite keeps off'),
    },
    {
      scenario: 'chat-gate-terminal',
      gate: 'service',
      message: stopped('asked for a file or terminal service CrewKite keeps off'),
    },
    {
      scenario: 'chat-gate-subagent',
      patch: { subagents: false },
      gate: 'subagent',
      message: stopped('started a subagent in a turn that runs without them'),
    },
  ];
  for (const earned of [true, false])
    for (const row of rows) {
      const f = rig(row.scenario);
      try {
        const gates: [string, string][] = [];
        const answer = (event: AgentEvent, handle: ChatTurnHandle) => {
          if (row.answer && event.type === 'permission.requested')
            handle.respondPermission(event.requestId, row.answer);
        };
        const turn = await run(f, request(f, row.patch), answer, undefined, {
          earned,
          onGate: (executable, reason) => gates.push([executable, reason]),
        });
        const name = `${row.scenario} ${row.answer ?? ''} ${JSON.stringify(row.patch ?? {})} earned=${earned}`;
        if (earned && row.gate) {
          assert.equal(turn.result.stopReason, 'error', name);
          assert.equal(turn.result.failure?.kind, 'protocol', name);
          assert.equal(turn.result.failure?.message, row.message, name);
          assert.deepEqual(gates, [[f.client.executable, row.gate]], name);
        } else {
          assert.equal(turn.result.stopReason, 'done', name);
          assert.deepEqual(gates, [], name);
        }
      } finally {
        f.dispose();
      }
    }
});
