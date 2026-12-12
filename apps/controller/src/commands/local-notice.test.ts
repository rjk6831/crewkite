import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LOCAL_SERVER_WANTS_TOKEN,
  LOCAL_TOKEN_NEEDS_INPUT,
  LOCAL_TOKEN_NEEDS_MACOS,
  LOCAL_TOKEN_SETUP_NOTICE,
} from '../providers/platform.ts';
import { setup } from '../store/controller-fixture.ts';

// Claim: the setup carries the controller's own line, so the card shows what to do in place of
// the generic reason, and the line follows what the runtime answered, never the platform alone.
test('on Linux, the setup names a runtime that asks for a token and clears when it answers open', async (t) => {
  let answer: 'token-required' | 'open' | 'unavailable' = 'token-required';
  const { controller, command } = await setup(t, {
    localInput: { platform: 'linux', arch: 'x64' },
    localProbe: async () => answer,
  });
  const state = () => controller.snapshot().localSetup;
  const local = (name: string, payload: object = {}) =>
    controller.execute(command(name, payload, state()?.revision ?? 0), 'local-owner');
  const settle = () =>
    (controller as unknown as { localOperation?: { done: Promise<void> } }).localOperation?.done;
  const connect = async () => {
    assert.equal(
      (await local('BeginLocalConnectionInput', { consent: 'explicit' })).outcome,
      'applied',
    );
    await settle();
  };
  const endpoint = 'ws://127.0.0.1:12345';
  await local('ConfigureLocal', { endpoint, authMode: 'none' });
  assert.equal(state()?.notice, undefined, 'nothing is said before a connect asks');

  await connect();
  assert.equal(state()?.operation, null, 'no token window opens and the operation ends');
  assert.equal(state()?.connected, false);
  assert.equal(state()?.notice, LOCAL_SERVER_WANTS_TOKEN);

  // A runtime that is merely down gets no token line.
  answer = 'unavailable';
  await connect();
  assert.equal(state()?.notice, undefined);

  answer = 'token-required';
  await connect();
  assert.equal(state()?.notice, LOCAL_SERVER_WANTS_TOKEN);
  answer = 'open';
  await connect();
  assert.equal(state()?.connected, true);
  assert.equal(state()?.notice, undefined);

  // A new connection revision drops the line with the connection it described.
  answer = 'token-required';
  await local('DisconnectLocal');
  await connect();
  assert.equal(state()?.notice, LOCAL_SERVER_WANTS_TOKEN);
  await local('ConfigureLocal', { endpoint: 'ws://127.0.0.1:12346', authMode: 'none' });
  assert.equal(state()?.notice, undefined);
});

test('a saved token mode on Linux shows the loopback and keychain line in place of the generic reason', async (t) => {
  const { controller, command } = await setup(t, {
    localInput: { platform: 'darwin', arch: 'arm64' },
  });
  const state = () => controller.snapshot().localSetup;
  await controller.execute(
    command('ConfigureLocal', { endpoint: 'ws://127.0.0.1:12345' }, state()?.revision ?? 0),
    'local-owner',
  );
  assert.equal(state()?.authMode, 'token');
  assert.equal(state()?.notice, undefined, 'a Mac has no such line');
  // The same saved setup read on a Linux host.
  (controller as unknown as { options: { localInput: object } }).options.localInput = {
    platform: 'linux',
    arch: 'x64',
  };
  assert.equal(state()?.reason, 'capability-unavailable');
  assert.equal(state()?.notice, LOCAL_TOKEN_SETUP_NOTICE);
});

// Claim: a configured input helper does not lift the refusal, so a saved token mode on a computer
// without the keychain never reaches the token window or a model read.
test('a configured input helper does not let token mode connect on Linux', async (t) => {
  const { controller, command } = await setup(t, {
    localInput: { platform: 'darwin', arch: 'arm64' },
    localProbe: async () => false,
  });
  const state = () => controller.snapshot().localSetup;
  const local = (name: string, payload: object = {}) =>
    controller.execute(command(name, payload, state()?.revision ?? 0), 'local-owner');
  await local('ConfigureLocal', { endpoint: 'ws://127.0.0.1:12345' });
  const options = (controller as unknown as { options: Record<string, unknown> }).options;
  options.localInput = { platform: 'linux', arch: 'x64' };
  options.localInputHelper = {
    root: process.cwd(),
    sha256: 'a'.repeat(64),
    sourceHash: 'b'.repeat(64),
    target: 'darwin-arm64',
  };
  for (const name of ['BeginLocalConnectionInput', 'RefreshLocalModels']) {
    const refused = await local(name, { consent: 'explicit' });
    assert.equal(refused.outcome, 'blocked', name);
    assert.equal(refused.reason, 'local-token-needs-macos', name);
    assert.equal(refused.next, LOCAL_TOKEN_NEEDS_MACOS, name);
  }
  assert.equal(state()?.operation, null, 'no window opened');
  assert.equal(state()?.reason, 'capability-unavailable');
});

// Claim: a build with no token input helper, such as a run from source, still probes on Connect.
// A runtime with auth off connects with no token whatever mode was saved. Only a runtime that asks
// for a token is refused, and the setup names the next step. No token window opens.
test('with no input helper, a saved token mode connects to a runtime with auth off and names the next step when it asks for a token', async (t) => {
  let answer: 'token-required' | 'open' = 'open';
  const { controller, command } = await setup(t, {
    localInput: { platform: 'darwin', arch: 'arm64' },
    localProbe: async () => answer,
  });
  const state = () => controller.snapshot().localSetup;
  const local = (name: string, payload: object = {}) =>
    controller.execute(command(name, payload, state()?.revision ?? 0), 'local-owner');
  const settle = () =>
    (controller as unknown as { localOperation?: { done: Promise<void> } }).localOperation?.done;
  await local('ConfigureLocal', { endpoint: 'ws://127.0.0.1:12345' });
  assert.equal(state()?.authMode, 'token');
  assert.equal(state()?.reason, 'connection-required', 'nothing is refused before the probe');

  answer = 'token-required';
  assert.equal(
    (await local('BeginLocalConnectionInput', { consent: 'explicit' })).outcome,
    'applied',
  );
  await settle();
  assert.equal(state()?.operation, null, 'no token window opens');
  assert.equal(state()?.connected, false);
  assert.equal(state()?.reason, 'capability-unavailable');
  assert.equal(state()?.notice, LOCAL_TOKEN_NEEDS_INPUT);

  answer = 'open';
  assert.equal(
    (await local('BeginLocalConnectionInput', { consent: 'explicit' })).outcome,
    'applied',
  );
  await settle();
  assert.equal(state()?.connected, true);
  assert.equal(state()?.connectedWithoutToken, true);
  assert.equal(state()?.secretConfigured, false);
  assert.equal(state()?.notice, undefined);
});
