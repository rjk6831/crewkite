import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  type NativeProfileResolution,
  unavailableNativeProfile,
} from '../providers/openai/profile.ts';
import { fixture, fixtureModel } from '../providers/openai/replacement-fixture.ts';
import { fixtureClientHash, setup } from '../store/controller-fixture.ts';
import { SIGN_IN_ANSWER_MS } from './openai-connection.ts';

const profile = {
  ...unavailableNativeProfile(),
  facts: {
    ...unavailableNativeProfile().facts,
    available: true,
    reason: 'available',
    model: fixtureModel,
    clientVersion: process.version,
  },
  client: { executable: process.execPath, version: process.version, sha256: fixtureClientHash },
  environment: {},
  locationHash: '1'.repeat(64),
} satisfies NativeProfileResolution;

type Home = {
  account: unknown;
  loginError?: string;
  /** The client never answers account/login/start. */
  loginSilent?: boolean;
  limits?: unknown;
  persistent?: boolean;
};
const chatgpt = (email: string | null) => ({
  account: { type: 'chatgpt', planType: 'plus', ...(email ? { email } : {}) },
  requiresOpenaiAuth: true,
});
const limits = (used: number) => ({
  ordinaryUsageAllowed: true,
  rateLimits: {},
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 1792231983 },
      credits: { hasCredits: true, unlimited: false, balance: '4' },
    },
  },
});

// A scripted app-server that answers by the home it runs in, and logs every request with that
// home's folder name. The first sign-in's home is `codex-home`.
const peer = (homes: Record<string, Home>, log: string) =>
  fixture.replace(
    '  let result = replies[message.method];',
    `  const home = require('node:path').basename(process.env.CODEX_HOME || '');
  const homes = ${JSON.stringify(homes)};
  const own = homes[home] || {};
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ home, method: message.method }) + '\\n');
  const send = (body) => { process.stdout.write(JSON.stringify({ id: message.id, ...body }) + '\\n'); };
  if (message.method === 'model/list' && own.persistent) {
    const model = replies[message.method].data[0];
    send({ result: { data: [{ ...model, supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }], defaultReasoningEffort: 'persistent' }], nextCursor: null } });
    return;
  }
  if (message.method === 'account/login/cancel') process.exit(0);
  if (message.method === 'account/read' && own.account) { send({ result: own.account }); return; }
  if (message.method === 'account/rateLimits/read' && own.limits) { send({ result: own.limits }); return; }
  if (message.method === 'account/login/start') {
    if (own.loginSilent) return;
    if (own.loginError) send({ error: { code: -32000, message: own.loginError } });
    else send({ result: { loginId: 'login-1', authUrl: 'https://auth.example.test/' + home } });
    return;
  }
  let result = replies[message.method];`,
  );

async function withHomes(
  t: Parameters<typeof setup>[0],
  homes: (id: string) => Record<string, Home>,
  /** Delays the controller's schedule fires at once for, so a deadline passes with no wait. */
  fire: number[] = [],
) {
  mkdirSync(resolve('internal'), { recursive: true });
  const person = mkdtempSync(join(resolve('internal'), 'second-account-'));
  const home = join(person, 'home');
  const log = join(person, 'requests.log');
  const ownProfile = { ...profile, environment: { HOME: person, CREWKITE_HOME: home } };
  let script = peer({}, log);
  const children: ChildProcess[] = [];
  const context = await setup(t, {
    home,
    nativeProfiles: () => [ownProfile],
    nativeSpawn: (executable, args, options) => {
      const phase = args.at(-1) === 'list' ? 'features' : 'app-server';
      const child = spawn(executable, ['-e', script, 'success', phase], options);
      children.push(child);
      return child;
    },
    openAiUsageClient: () => ownProfile,
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    schedule: (work, milliseconds) => {
      if (!fire.includes(milliseconds)) return () => {};
      const timer = setImmediate(work);
      return () => clearImmediate(timer);
    },
    openAiUsageSpawn: (executable, args, options) => {
      const child = spawn(
        executable,
        ['-e', script, 'success', args.at(-1) === 'list' ? 'features' : 'prepare'],
        options,
      );
      children.push(child);
      return child;
    },
  });
  // After the controller has closed: Windows keeps a folder a running client is in.
  t.after(() => rmSync(person, { recursive: true, force: true }));
  const added = await context.controller.execute(
    context.command('AddConnection', { family: 'openai', billingMode: 'subscription' }, 0) as never,
    'local-owner',
  );
  const connectionId = (added.data as { connection: { connectionId: string; profileId: string } })
    .connection;
  script = peer(homes(connectionId.profileId), log);
  const run = (name: string, payload: object) =>
    context.controller.execute(
      context.command(name, payload, name === 'ReadChatCatalog' ? undefined : 0) as never,
      'local-owner',
    );
  const requests = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { home: string; method: string });
  return {
    ...context,
    children,
    id: connectionId.connectionId,
    profileId: connectionId.profileId,
    run,
    requests,
  };
}

test('a sign-in for the second account runs in its own home and never touches the first', async (t) => {
  const { run, id, profileId, requests, controller, command } = await withHomes(t, (own) => ({
    [own]: { account: chatgpt(null) },
  }));
  const list = await controller.execute(
    { ...command('ReadConnections', {}), actor: { kind: 'desktop', id: 'desktop' } },
    'local-owner',
  );
  assert(list.data?.kind === 'connections');
  const line = list.data.loginLines?.find((row) => row.connectionId === id)?.line;
  assert(line?.includes(profileId), 'the fallback uses the second account folder');
  const result = await run('SignInConnection', { connectionId: id, consent: 'explicit' });
  assert.equal(result.outcome, 'applied');
  assert.equal(result.next, `Open this page to sign in: https://auth.example.test/${profileId}`);
  const homes = new Set(requests().map((request) => request.home));
  assert.deepEqual([...homes], [profileId]);
});

test('a refusal such as the device limit shows in the provider words and is not retried', async (t) => {
  const { run, id, requests } = await withHomes(t, (own) => ({
    [own]: { account: chatgpt(null), loginError: 'Device limit reached' },
  }));
  const result = await run('SignInConnection', { connectionId: id, consent: 'explicit' });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.next, 'Device limit reached');
  assert.equal(requests().filter((request) => request.method === 'account/login/start').length, 1);
  assert.deepEqual([...new Set(requests().map((request) => request.home))].length, 1);
});

test('a second account whose home reports an API key is refused as a changed sign-in', async (t) => {
  const { run, id } = await withHomes(t, (own) => ({
    [own]: { account: { account: { type: 'apiKey' }, requiresOpenaiAuth: false } },
  }));
  const result = await run('ProveConnection', { connectionId: id });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'mode-mismatch');
});

test('the same identity in both homes is refused as a duplicate', async (t) => {
  const { run, id, controller } = await withHomes(t, (own) => ({
    'codex-home': { account: chatgpt('One@example.test') },
    [own]: { account: chatgpt('one@example.test') },
  }));
  const result = await run('ProveConnection', { connectionId: id });
  assert.equal(result.reason, 'duplicate-account');
  assert.notEqual(controller.store.connection(id)?.readiness, 'ready');
});

test('a different identity is accepted and kept on the connection', async (t) => {
  const { run, id, controller } = await withHomes(t, (own) => ({
    'codex-home': { account: chatgpt('one@example.test') },
    [own]: { account: chatgpt('two@example.test') },
  }));
  const result = await run('ProveConnection', { connectionId: id });
  assert.equal(result.outcome, 'applied');
  assert.equal(controller.store.connection(id)?.identity, 'two@example.test');
});

test('only the desktop account list shows the primary identity from the last comparison', async (t) => {
  const { controller, id, run, command, clock } = await withHomes(t, (own) => ({
    'codex-home': { account: chatgpt('one@example.test') },
    [own]: { account: chatgpt('two@example.test') },
  }));
  const read = async (kind: 'desktop' | 'cli') => {
    const answer = await controller.execute(
      {
        ...command('ReadConnections', {}),
        actor: { kind, id: kind },
      },
      'local-owner',
    );
    assert(answer.data?.kind === 'connections');
    return answer.data.primaryIdentities?.openai;
  };
  assert.equal(await read('desktop'), undefined);
  await run('ProveConnection', { connectionId: id });
  assert.equal(await read('desktop'), 'one@example.test');
  assert.equal(await read('cli'), undefined);
  controller.connectedNow('openai');
  assert.equal(await read('desktop'), undefined);
  await run('ProveConnection', { connectionId: id });
  assert.equal(await read('desktop'), 'one@example.test');
  controller.store.transaction(() => controller.store.markSignedOut('openai', clock.now()));
  assert.equal(await read('desktop'), undefined);
});

test('a second account reads its own usage and credits, and a connection with no reading has no row', async (t) => {
  const { controller, id, run } = await withHomes(t, (own) => ({
    [own]: { account: chatgpt('two@example.test'), limits: limits(25) },
  }));
  assert.deepEqual(controller.store.connectionUsage(), []);
  const updated: string[] = [];
  controller.subscribe((event) => {
    if (event.type === 'chat.catalog') updated.push(event.payload.family);
  });
  await run('ProveConnection', { connectionId: id });
  await controller.refreshOpenAiConnectionUsage('connect');
  assert.deepEqual(updated, ['openai']);
  const catalog = await run('ReadChatCatalog', {});
  assert(catalog.data?.kind === 'chat-catalog');
  assert.equal(catalog.data.openAiAccount2?.connectionId, id);
  assert.deepEqual(
    catalog.data.openAiAccount2.models.map((model) => [model.model, model.efforts]),
    [[fixtureModel, ['low']]],
  );
  assert.deepEqual(catalog.data.families.find((entry) => entry.family === 'openai')?.models, []);
  const [row] = controller.store.connectionUsage();
  assert.equal(row?.connectionId, id);
  assert.deepEqual(
    row?.windows.map(({ label, percent }) => ({ label, percent })),
    [{ label: 'five-hour', percent: 75 }],
  );
  // The credit reading lands with the windows it came with, for the gate to read.
  assert.deepEqual(row?.credits, {
    state: 'available',
    balance: '4',
    limitReached: false,
    observedAt: row?.readAt,
  });
});

test('the same model follows the selected subscription for its default and allowed effort', async (t) => {
  const { controller, id, run, draft, command } = await withHomes(t, (own) => ({
    'codex-home': { account: chatgpt('one@example.test'), limits: limits(10) },
    [own]: { account: chatgpt('two@example.test'), limits: limits(25), persistent: true },
  }));
  controller.store.transaction(() => controller.store.markConnectedOnce('openai'));
  assert.equal((await run('RefreshChatModels', { family: 'openai' })).outcome, 'applied');
  assert.equal((await run('ProveConnection', { connectionId: id })).outcome, 'applied');
  await controller.refreshOpenAiConnectionUsage('connect');
  const { id: taskId } = (await controller.execute(draft as never, 'local-owner')).entity as {
    id: string;
  };
  const change = (name: string, payload: object) =>
    controller.execute(
      command(
        name,
        { taskId, ...payload },
        controller.store.get<{ revision: number }>('task', taskId)?.revision,
      ) as never,
      'local-owner',
    );
  const pick = (effort: string) =>
    change('ConfigureChatThread', { selection: { family: 'openai', model: fixtureModel, effort } });
  assert.equal((await pick('persistent')).reason, 'selection-unavailable');
  const bind = { role: 'builder', connectionId: id, consent: 'explicit' };
  assert.equal((await change('AssignConnection', bind)).outcome, 'applied');
  const plain = await run('ReadChatCatalog', { taskId });
  assert(plain.data?.kind === 'chat-catalog');
  assert.deepEqual(
    plain.data.families.find((entry) => entry.family === 'openai')?.models[0].efforts,
    ['low'],
  );
  const view = await run('ReadChatCatalog', { taskId, role: 'builder' });
  assert(view.data?.kind === 'chat-catalog');
  const builder = view.data.families.find((entry) => entry.family === 'openai');
  assert.deepEqual(builder?.models[0].efforts, ['persistent']);
  assert.equal(
    (await change('UnassignConnection', { role: 'builder', family: 'openai' })).outcome,
    'applied',
  );
  assert.equal(
    (await change('AssignAccountSet', { set: 2, consent: 'explicit' })).outcome,
    'applied',
  );
  assert.equal((await pick('low')).reason, 'selection-unavailable');
  assert.equal((await pick('persistent')).outcome, 'applied');
  assert.equal((await pick('default')).outcome, 'applied');
  const saved = await controller.execute(
    command('ReadChatThread', { taskId }) as never,
    'local-owner',
  );
  assert(saved.data?.kind === 'chat-thread');
  assert.equal(saved.data.thread.selection?.effort, 'persistent');
  assert.equal(
    (await change('AssignAccountSet', { set: 1, consent: 'explicit' })).outcome,
    'applied',
  );
  const held = await change('SendChatMessage', { text: 'Keep this draft.' });
  assert.equal(held.reason, 'selection-unavailable');
  assert.equal((await pick('low')).outcome, 'applied');
});

test('a subscription that no longer reports an identity drops the old email', async (t) => {
  const { controller, id, run, clock } = await withHomes(t, (own) => ({
    [own]: { account: chatgpt(null) },
  }));
  const connection = controller.store.connection(id);
  assert(connection);
  controller.store.transaction(() =>
    controller.store.putConnection(
      { ...connection, identity: 'previous@example.test' },
      clock.now(),
    ),
  );
  assert.equal((await run('ProveConnection', { connectionId: id })).outcome, 'applied');
  assert.equal(controller.store.connection(id)?.identity, undefined);
});

test('without a reported identity a new proof drops both saved and pending usage', async (t) => {
  const { controller, id, run, clock } = await withHomes(t, (own) => ({
    [own]: { account: chatgpt(null), limits: limits(25) },
  }));
  await run('ProveConnection', { connectionId: id });
  await controller.refreshOpenAiConnectionUsage('connect');
  assert.equal(controller.store.connectionUsage().length, 1);
  const pending = controller.refreshOpenAiConnectionUsage('connect');
  const connection = controller.store.connection(id);
  assert(connection);
  controller.store.transaction(() =>
    controller.store.putConnection(
      { ...connection, proofGeneration: connection.proofGeneration + 1 },
      clock.now(),
    ),
  );
  const saved = controller.store.connectionUsage().length;
  await pending;
  assert.deepEqual([saved, controller.store.connectionUsage().length], [0, 0]);
  const catalog = await run('ReadChatCatalog', {});
  assert(catalog.data?.kind === 'chat-catalog');
  assert.equal(catalog.data.openAiAccount2, undefined);
});

test('an in-flight usage read cannot update another sign-in in the same home', async (t) => {
  const { controller, id, run, clock } = await withHomes(t, (own) => ({
    [own]: { account: chatgpt('two@example.test'), limits: limits(25) },
  }));
  await run('ProveConnection', { connectionId: id });
  const pending = controller.refreshOpenAiConnectionUsage('connect');
  const connection = controller.store.connection(id);
  assert(connection);
  controller.store.transaction(() =>
    controller.store.putConnection({ ...connection, identity: 'three@example.test' }, clock.now()),
  );
  await pending;
  assert.deepEqual(controller.store.connectionUsage(), []);
});

// Claim: after a turn on account 2, while the first sign-in's reading is fresh, the read after the
// turn reads account 2 and leaves the first sign-in alone. Account 2's turn spends none of the first
// sign-in's window, so it moves no floor there and that reading stays fresh.
test('a read after a set 2 turn reads account 2 and leaves the first sign-in fresh', async (t) => {
  const { controller, id, run, requests, draft, profileId, clock } = await withHomes(t, (own) => ({
    'codex-home': { account: chatgpt('one@example.test'), limits: limits(10) },
    [own]: { account: chatgpt('two@example.test'), limits: limits(25) },
  }));
  await run('ProveConnection', { connectionId: id });
  const { id: taskId } = (await controller.execute(draft as never, 'local-owner')).entity as {
    id: string;
  };
  const internals = controller as unknown as {
    readingFresh(family: string): boolean;
    readAndSweep(family: string, taskId: string): Promise<unknown> | undefined;
  };
  assert.equal(internals.readingFresh('openai'), true);
  const floor = controller.store.readingFloor('openai');
  clock.advance(1000);
  controller.store.transaction(() =>
    controller.store.putConnectionAssignment(
      { taskId, role: 'thread', family: 'openai', connectionId: id },
      clock.now(),
    ),
  );
  // Account 2's turn as the usage log records it, ended after the first sign-in's reading.
  controller.store.db
    .prepare(
      `INSERT INTO turn_usage (turn_id, project_id, task_id, family, model, effort, graph_kind,
         flight, unit, anchor, account, pair, body, started_at, ended_at)
       SELECT 'trn_two', json_extract(body,'$.projectId'), id, 'openai', 'm', 'default', NULL,
         'glide', 'send', 'trn_two', ?2 || '#0', 'open', '{}', ?3, ?3
       FROM entities WHERE id=?1`,
    )
    .run(taskId, id, clock.now());
  const before = requests().length;

  await internals.readAndSweep('openai', taskId);
  assert.deepEqual(
    requests()
      .slice(before)
      .filter((request) => request.method === 'account/rateLimits/read')
      .map((request) => request.home),
    [profileId],
  );
  assert.equal(controller.store.readingFloor('openai'), floor);
  assert.equal(internals.readingFresh('openai'), true);
});

test('a client that never answers the sign-in is stopped and the command settles', async (t) => {
  const { run, id, children } = await withHomes(
    t,
    (own) => ({ [own]: { account: chatgpt(null), loginSilent: true } }),
    [SIGN_IN_ANSWER_MS],
  );
  const result = await run('SignInConnection', { connectionId: id, consent: 'explicit' });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.next, 'The OpenAI client did not answer the sign-in.');
  const child = children.at(-1) as ChildProcess;
  if (child.exitCode === null && child.signalCode === null) await once(child, 'close');
});
