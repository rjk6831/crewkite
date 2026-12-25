import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { Grok106Case } from '../../../../../packages/testkit/src/providers/grok-106-peer.ts';
import { spawnCheckChild } from '../../host/check-ownership.ts';
import { groupAbsent } from '../../host/worker.ts';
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

function grok106(scenario: Grok106Case = 'turn') {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = realpathSync(mkdtempSync(resolve('internal/xai-connect-')));
  const executable = join(home, programName('grok'));
  const peer = fileURLToPath(
    new URL('../../../../../packages/testkit/src/providers/grok-106-peer.ts', import.meta.url),
  );
  writeProgram(
    executable,
    `#!${process.execPath}\nimport {runGrok106Peer} from ${JSON.stringify(pathToFileURL(peer).href)};runGrok106Peer(${JSON.stringify(scenario)});\n`,
  );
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

test('connect reads the models, capabilities and sign-in method through the notifications grok 1.0.106 streams', async () => {
  const peer = grok106();
  try {
    const { models, capabilities, method } = await connectXai({
      client: peer.client,
      environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
    });
    assert.deepEqual(models, ['grok-4.7', 'grok-4.6']);
    assert.deepEqual(capabilities, ['loadSession']);
    assert.equal(method, 'grok.com');
  } finally {
    peer.dispose();
  }
});

async function turn(scenario: Grok106Case, model = 'grok-4.7') {
  const peer = grok106(scenario);
  let spawned = 0;
  try {
    const adapter = xaiChatAdapter({
      resolve: () => peer.client,
      models: () => ['grok-4.7', 'grok-4.6'],
      spawn: (executable, args, options) => {
        spawned += 1;
        return spawnCheckChild(executable, args, options);
      },
    });
    const handle = adapter.startTurn(
      {
        turnId: 'trn_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        taskId: 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        role: 'assistant',
        selection: { family: 'xai', model, effort: 'default' },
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
    if (handle.groups.length) assert(handle.groups.every(groupAbsent));
    return { result, spawned };
  } finally {
    peer.dispose();
  }
}

test('on the grok 1.0.106 peer a turn runs, and a refused model, a failed sign-in and a limit each end it with a next step', async () => {
  const ran = await turn('turn');
  assert.equal(ran.result.stopReason, 'done', ran.result.failure?.message);
  assert.equal(ran.result.assistantText, 'Done.');

  const refused = await turn('turn', 'grok-9-unlisted');
  assert.equal(refused.spawned, 0);
  assert.equal(refused.result.failure?.kind, 'model-unavailable');
  assert.match(refused.result.failure?.message ?? '', /Allow credit spending/);

  const signedOut = await turn('signed-out');
  assert.equal(signedOut.result.stopReason, 'error');
  assert.equal(signedOut.result.failure?.kind, 'signed-out');
  assert.equal(signedOut.result.failure?.providerMessage, 'Authentication required');
  assert.match(signedOut.result.failure?.nextAction ?? '', /grok login/);

  const limit = await turn('limit');
  assert.equal(limit.result.stopReason, 'limit', JSON.stringify(limit.result.failure));
  assert.equal(limit.result.failure?.kind, 'usage-limit');
  assert.equal(limit.result.failure?.providerMessage, 'rate limit exceeded');
  assert.ok(limit.result.failure?.nextAction);
});

test('a signed-out connect names the step and the client words', async () => {
  const peer = grok106('signed-out');
  try {
    await assert.rejects(
      connectXai({
        client: peer.client,
        environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
      }),
      /failed at authenticate: Authentication required \(-32000\)/,
    );
  } finally {
    peer.dispose();
  }
});
