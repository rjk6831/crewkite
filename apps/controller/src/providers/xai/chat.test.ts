import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentEventSchema } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { AcpChatPeerCase } from '../../../../../packages/testkit/src/providers/acp-peer.ts';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import { spawnCheckChild } from '../../host/check-ownership.ts';
import { groupAbsent } from '../../host/worker.ts';
import type { AcpSpawn } from '../google/acp/client.ts';
import { xaiChatAdapter } from './chat.ts';

const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const suffix = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const keys = [
  'XAI_API_KEY',
  'GROK_API_KEY',
  'GROK_DEPLOYMENT_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
];

function rig(scenario: AcpChatPeerCase) {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = realpathSync(mkdtempSync(resolve('internal/xai-chat-')));
  const executable = join(home, programName('grok'));
  const peer = fileURLToPath(
    new URL('../../../../../packages/testkit/src/providers/acp-peer.ts', import.meta.url),
  );
  writeProgram(
    executable,
    `#!${process.execPath}\nimport {runAcpChatPeer} from ${JSON.stringify(pathToFileURL(peer).href)};runAcpChatPeer(${JSON.stringify(scenario)});\n`,
  );
  const scratch = join(home, 'scratch');
  const work = join(home, 'work');
  mkdirSync(scratch, { mode: 0o700 });
  mkdirSync(work, { mode: 0o700 });
  return {
    home,
    scratch,
    work,
    client: { executable, version: '1.2.3', sha256: sha(readFileSync(executable)) },
    dispose() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function request(f: ReturnType<typeof rig>, patch: Partial<ChatTurnRequest> = {}): ChatTurnRequest {
  return {
    turnId: `trn_${suffix}`,
    taskId: `tsk_${suffix}`,
    role: 'assistant',
    selection: { family: 'xai', model: 'grok-4.7', effort: 'default' },
    prompt: 'Read the project.',
    systemContext: 'Scratch copy.',
    history: [],
    session: null,
    readOnly: true,
    scratch: { directory: f.scratch, base: 'a'.repeat(40), projectName: 'demo' },
    work: { directory: f.work, home: f.home },
    permissionPolicy: 'ask',
    deadlineMs: 60_000,
    environment: {
      HOME: userInfo().homedir,
      PATH: process.env.PATH,
      ...Object.fromEntries(keys.map((key) => [key, 'secret'])),
    },
    now: () => Date.parse('2026-12-07T00:00:00.000Z'),
    ...patch,
  };
}

async function run(
  scenario: AcpChatPeerCase,
  patch: Partial<ChatTurnRequest> = {},
  saved = ['grok-4.7'],
) {
  const f = rig(scenario);
  const frames: { method?: string; params?: Record<string, unknown> }[] = [];
  let launched: NodeJS.ProcessEnv = {};
  let args: string[] = [];
  const spawn: AcpSpawn = (executable, argv, options) => {
    args = argv;
    launched = options.env;
    const child = spawnCheckChild(executable, argv, options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = String(chunk);
      for (const line of text.split('\n').filter(Boolean)) frames.push(JSON.parse(line));
      return Reflect.apply(write, child.stdin, [chunk, ...rest]);
    }) as typeof child.stdin.write;
    return child;
  };
  const events: ReturnType<typeof AgentEventSchema.parse>[] = [];
  const adapter = xaiChatAdapter({
    resolve: () => f.client,
    spawn,
    models: () => saved,
  });
  const handle = adapter.startTurn(request(f, patch), (event) => {
    events.push(AgentEventSchema.parse(event));
  });
  const result = await handle.result;
  if (handle.groups.length) assert(handle.groups.every(groupAbsent));
  f.dispose();
  return { events, frames, result, args, launched };
}

const methods = (frames: { method?: string }[]) => frames.map((frame) => frame.method);

test('the client starts with its questions and its folder trust on, whatever its own settings say', async () => {
  const { args, launched, result } = await run('xai-turn');
  assert.deepEqual(args, ['--permission-mode', 'default', 'agent', '--no-leader', 'stdio']);
  assert.equal(launched.GROK_FOLDER_TRUST, '1');
  assert.equal(result.stopReason, 'done');
});

test('a read-only turn authenticates with the listed cached_token and keeps provider keys out of the child', async () => {
  for (const key of keys) process.env[key] = 'secret';
  try {
    const { events, frames, result, launched } = await run('xai-turn');
    for (const key of keys) assert.equal(launched[key], undefined, key);
    assert.equal(launched.HOME, userInfo().homedir);
    const initialize = frames.find((frame) => frame.method === 'initialize');
    assert.deepEqual(initialize?.params?.clientCapabilities, {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    });
    const auth = frames.find((frame) => frame.method === 'authenticate');
    assert.equal((auth?.params as { methodId?: string } | undefined)?.methodId, 'cached_token');
    assert.equal(methods(frames).includes('session/prompt'), true);
    assert.equal(result.stopReason, 'done');
    assert.match(result.assistantText, /Done/);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    for (const key of keys) delete process.env[key];
  }
});

test('a later turn loads the saved session and does not open a new one', async () => {
  const { frames, result } = await run('xai-turn', {
    session: {
      family: 'xai',
      sessionId: 'chat-session-1',
      model: 'grok-4.7',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
  });
  assert.equal(methods(frames).includes('session/load'), true);
  assert.equal(methods(frames).includes('session/new'), false);
  assert.equal(result.stopReason, 'done');
  assert.equal(result.assistantText.includes('old answer'), false);
});

test('cached_token is chosen when the agent also offers an API key, and an API key alone never authenticates', async () => {
  const both = await run('xai-turn');
  const auth = both.frames.find((frame) => frame.method === 'authenticate');
  assert.equal((auth?.params as { methodId?: string } | undefined)?.methodId, 'cached_token');
  const only = await run('xai-api-only');
  assert.equal(methods(only.frames).includes('authenticate'), false);
  assert.equal(only.result.stopReason, 'error');
  assert.match(only.result.failure?.message ?? '', /failed at initialize/);
});

test('a file service request fails the turn and a read-only turn picks the reject option', async () => {
  const fs = await run('xai-fs');
  assert.equal(fs.result.stopReason, 'error');
  assert.match(fs.result.failure?.message ?? '', /file or terminal/);
  const permission = await run('xai-permission');
  assert.equal(
    permission.frames.some(
      (frame) =>
        (frame as { result?: { outcome?: { optionId?: string } } }).result?.outcome?.optionId ===
        'deny',
    ),
    true,
  );
});

test('stop sends session/cancel and settles stopped', async () => {
  const f = rig('xai-cancel');
  const frames: { method?: string }[] = [];
  const spawn: AcpSpawn = (executable, argv, options) => {
    const child = spawnCheckChild(executable, argv, options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) frames.push(JSON.parse(line));
      return Reflect.apply(write, child.stdin, [chunk, ...rest]);
    }) as typeof child.stdin.write;
    return child;
  };
  const adapter = xaiChatAdapter({
    resolve: () => f.client,
    spawn,
    models: () => ['grok-4.7'],
  });
  const handle = adapter.startTurn(request(f), () => {});
  const started = Date.now();
  while (!frames.some((frame) => frame.method === 'session/prompt')) {
    if (Date.now() - started > 5000) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  handle.stop();
  const result = await handle.result;
  assert.equal(result.stopReason, 'stopped');
  assert.equal(
    frames.some((frame) => frame.method === 'session/cancel'),
    true,
  );
  assert(handle.groups.every(groupAbsent));
  f.dispose();
});

test('authentication, quota and rate-limit signals map to sign-in and usage stops', async () => {
  const auth = await run('xai-auth');
  assert.equal(auth.result.stopReason, 'error');
  assert.match(auth.result.failure?.message ?? '', /Tokens last 7 days/);
  const quota = await run('xai-quota');
  assert.equal(quota.result.stopReason, 'limit');
  assert.equal(quota.result.failure?.kind, 'usage-limit');
  const rate = await run('xai-rate');
  assert.equal(rate.result.stopReason, 'limit');
  assert.equal(rate.result.failure?.kind, 'usage-limit');
});

test('a builder turn reaches the prompt, and a refused model never launches', async () => {
  const builder = await run('xai-turn', { readOnly: false });
  assert.equal(methods(builder.frames).includes('session/prompt'), true);
  assert.equal(builder.result.stopReason, 'done', builder.result.failure?.message);
  const refused = await run('xai-turn', {
    selection: { family: 'xai', model: 'other-model', effort: 'default' },
  });
  assert.equal(refused.frames.length, 0);
  assert.match(refused.result.failure?.message ?? '', /Allow credit spending/);
  const stale = await run(
    'xai-turn',
    {
      selection: { family: 'xai', model: 'old-model', effort: 'default' },
    },
    ['old-model'],
  );
  assert.equal(stale.result.failure?.kind, 'model-unavailable');
  assert.equal(methods(stale.frames).includes('session/prompt'), false);
  const billed = await run('xai-turn', {
    creditSpending: true,
    selection: { family: 'xai', model: 'other-model', effort: 'default' },
  });
  assert.equal(
    billed.frames.find((frame) => frame.method === 'session/set_model')?.params?.modelId,
    'other-model',
  );
  assert.equal(methods(billed.frames).includes('session/prompt'), true);
  assert.equal(
    billed.events.some(
      (event) => event.type === 'provider.notice' && /prepaid credit/.test(event.message),
    ),
    true,
  );
});

test('the client starts with Git held to the scratch copy, and at night away from any .git in it', async () => {
  const day = await run('xai-turn');
  assert.ok(day.launched.GIT_CEILING_DIRECTORIES);
  assert.equal(day.launched.GIT_DIR, undefined);
  const night = await run('xai-turn', { noRepository: '/none/here' });
  assert.equal(night.launched.GIT_DIR, '/none/here');
});
