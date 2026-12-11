import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { xaiChatAdapter } from './chat.ts';
import { connectXai } from './connect.ts';
import { xaiAuthMethod, xaiConnectFailure } from './profile.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./connect-fixture.json', import.meta.url), 'utf8'),
) as {
  signedOut: {
    initialize: { authMethods: { id: string }[] };
    sessionNewError: { code: number; message: string };
  };
  signedIn: {
    initialize: { authMethods: { id: string }[]; defaultAuthMethodId: string };
  };
};

test('grok 1.0.106 lists grok.com, and a session error keeps its message', () => {
  const signedOut = fixture.signedOut.initialize.authMethods.map((method) => method.id);
  assert.deepEqual(signedOut, ['grok.com']);
  assert.equal(xaiAuthMethod(signedOut), 'grok.com');
  assert.equal(xaiAuthMethod(['xai.api_key']), null);
  const error = fixture.signedOut.sessionNewError;
  assert.match(
    xaiConnectFailure({
      step: 'session/new',
      rpcCode: error.code,
      rpcMessage: error.message,
    }),
    /failed at session\/new: Authentication required \(-32000\)/,
  );
  const signedIn = fixture.signedIn.initialize.authMethods.map((method) => method.id);
  // Signed in, the client lists both. grok.com is the method it lists in either state.
  assert.deepEqual(signedIn, ['cached_token', 'grok.com']);
  assert.equal(xaiAuthMethod(signedIn), 'grok.com');
});

// A scripted grok 1.0.106 peer. It replays the frame order a signed-in Mac sent on 12 Dec 2026:
// `_x.ai/*` notifications before and after each reply, and a large session/update right after
// the session/new reply, in the same write.
const PEER = String.raw`
const out = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const note = (method, params = {}) => ({ jsonrpc: '2.0', method, params });
const models = { availableModels: [{ modelId: 'grok-4.7' }, { modelId: 'grok-4.6' }] };
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.method === 'initialize') {
      out(note('_x.ai/session/setup', { method: 'initialize', phase: 'start' }));
      out(note('_x.ai/mcp_initialized'));
      out({ jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [{ id: 'cached_token', name: 'cached_token' }, { id: 'grok.com', name: 'Grok' }],
        _meta: { agentVersion: '1.0.106', defaultAuthMethodId: 'cached_token', modelState: { currentModelId: 'grok-4.7', ...models } },
      } });
    } else if (message.method === 'authenticate') {
      process.stderr.write('method ' + message.params.methodId + '\n');
      out(note('_x.ai/settings/update', { gen: 1 }));
      out({ jsonrpc: '2.0', id: message.id, result: {} });
    } else if (message.method === 'session/new') {
      const sessionId = '01a25738-56fc-75d1-ac88-6fbbb30571f2';
      const commands = Array.from({ length: 200 }, (_, i) => ({ name: 'command-' + i, description: 'x'.repeat(100) }));
      process.stdout.write([
        JSON.stringify(note('_x.ai/models/update', models)),
        JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId, models } }),
        JSON.stringify(note('_x.ai/session/setup', { method: 'session/new', phase: 'response_ready', sessionId })),
        JSON.stringify(note('_x.ai/announcements/update', { gen: 2, announcements: [] })),
        JSON.stringify(note('session/update', { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: commands } })),
        JSON.stringify(note('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'not turn output' } } })),
      ].join('\n') + '\n');
    } else if (message.method === 'session/set_model') {
      out({ jsonrpc: '2.0', id: message.id, result: {} });
    } else if (message.method === 'session/prompt') {
      const sessionId = message.params.sessionId;
      out(note('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } }));
      out({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

function grok106() {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = realpathSync(mkdtempSync(resolve('internal/xai-connect-')));
  const executable = join(home, 'grok');
  writeFileSync(executable, `#!${process.execPath}\n${PEER}`, { mode: 0o755 });
  const scratch = join(home, 'scratch');
  const work = join(home, 'work');
  mkdirSync(scratch, { mode: 0o700 });
  mkdirSync(work, { mode: 0o700 });
  const client = {
    executable,
    version: '1.0.106',
    sha256: createHash('sha256').update(readFileSync(executable)).digest('hex'),
  };
  return {
    home,
    scratch,
    work,
    client,
    dispose: () => rmSync(home, { recursive: true, force: true }),
  };
}

test('connect reads the models through the notifications grok 1.0.106 streams', async () => {
  const peer = grok106();
  try {
    const { models } = await connectXai({
      client: peer.client,
      environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
    });
    assert.deepEqual(models, ['grok-4.7', 'grok-4.6']);
  } finally {
    peer.dispose();
  }
});

test('a turn runs on the grok 1.0.106 frame order and drops output outside session/update', async () => {
  const peer = grok106();
  try {
    const adapter = xaiChatAdapter({ resolve: () => peer.client });
    const handle = adapter.startTurn(
      {
        turnId: 'trn_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        taskId: 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        role: 'assistant',
        selection: { family: 'xai', model: 'grok-4.7', effort: 'default' },
        prompt: 'Read the project.',
        systemContext: 'Scratch copy.',
        history: [],
        session: null,
        readOnly: true,
        scratch: { directory: peer.scratch, base: 'a'.repeat(40), projectName: 'demo' },
        work: { directory: peer.work, home: peer.home },
        permissionPolicy: 'ask',
        deadlineMs: 60_000,
        environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
        now: () => Date.parse('2026-12-12T00:00:00.000Z'),
      },
      () => {},
    );
    const result = await handle.result;
    assert.equal(result.stopReason, 'done', result.failure?.message);
    assert.equal(result.assistantText, 'Done.');
  } finally {
    peer.dispose();
  }
});
