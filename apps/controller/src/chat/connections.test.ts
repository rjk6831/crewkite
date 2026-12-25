import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type BillingMode,
  type ChatFamily,
  type ChatRole,
  type ChatTurn,
  CONNECTION_COPY,
  type Connection,
  MAX_CONNECTIONS,
  type Project,
} from '@crewkite/contracts';
import { createDemoFixtures, createTestClock, createTestIds } from '@crewkite/testkit';
import { Controller } from '../commands/controller.ts';
import { Store } from '../store/index.ts';
import {
  budgetMonth,
  budgetRefusal,
  Connections,
  type ConnectionsCommand,
  connectionRefusal,
  connectionsCommand,
} from './connections.ts';

const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
const OPENAI_API = 'con_01KA0000000000000000000001';
const ANTHROPIC_API = 'con_01KA0000000000000000000002';
const OPENAI_KEPT = 'con_01KA0000000000000000000003';

function home(
  t: TestContext,
  second: { families?: readonly string[]; sameAsPrimary?: boolean; timeZone?: string } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-connections-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const clock = createTestClock();
  const fixtures = createDemoFixtures(clock.now());
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => store.close());
  store.applyMigrations(migrations);
  const project: Project = { id: fixtures.task.projectId, name: 'demo-shop', revision: 0 };
  store.transaction(() => {
    store.put('project', project.id, 0, project);
    store.put('task', fixtures.task.id, 0, fixtures.task);
  });
  // A fake client per connection. `modes` is what its read answers; a missing entry names
  // nothing the controller can place.
  const modes = new Map<string, BillingMode | null>();
  const calls = { prepared: [] as string[], read: [] as string[], signedOut: [] as string[] };
  const stopped: string[] = [];
  const dropped: string[] = [];
  const ids = createTestIds(clock.now());
  const connections = new Connections({
    store,
    now: clock.now,
    timeZone: second.timeZone ?? 'UTC',
    // The controller lends a message ID's time-ordered suffix the same way.
    id: () => `con_${ids('msg').slice(4)}`,
    client: {
      prepare: (connection) => {
        calls.prepared.push(connection.profileId);
      },
      loginLine: (connection) => `sign in ${connection.profileId}`,
      readMode: async (connection) => {
        calls.read.push(connection.connectionId);
        return modes.get(connection.connectionId);
      },
      signOut: async (connection) => {
        calls.signedOut.push(connection.connectionId);
      },
      secondAccount: (family) => second.families?.includes(family) ?? false,
      sameAsPrimary: async () => second.sameAsPrimary ?? false,
    },
    stopTurns: (connectionId) => stopped.push(connectionId),
    dropGrants: (connectionId) => dropped.push(connectionId),
  });
  const put = (connectionId: string, family: ChatFamily, keepConnected = false) =>
    store.transaction(() =>
      store.putConnection(
        {
          connectionId,
          family,
          backend: 'native-client',
          billingMode: 'api',
          profileId: `${family}-api`,
          keepConnected,
          readiness: 'ready',
          proofGeneration: 1,
          observedMode: 'api',
          observedAt: clock.now(),
        },
        clock.now(),
      ),
    );
  // Every change goes through the command, the path the desktop and the CLI take.
  const run = (command: string, payload: object) => {
    const effects: (() => void)[] = [];
    const result = store.transaction(() =>
      connectionsCommand(
        connections,
        { command, payload } as unknown as ConnectionsCommand,
        effects,
      ),
    );
    for (const effect of effects) effect();
    return result;
  };
  return {
    store,
    connections,
    put,
    run,
    modes,
    calls,
    stopped,
    dropped,
    taskId: fixtures.task.id,
    second,
  };
}

// Claim: an API connection reaches a turn only through the person's assignment, for that thread or
// that one role, on its own family. Every automatic path routes through this one function.
test('an API connection routes only the thread or the role it was assigned to', (t) => {
  const { connections, put, run, taskId } = home(t);
  put(OPENAI_API, 'openai');
  put(ANTHROPIC_API, 'anthropic');
  const roles: ChatRole[] = ['assistant', 'reviewer', 'fixer', 'challenger', 'orchestrator', 'ask'];
  const routes = (family: ChatFamily) =>
    roles.map((role) => connections.route(taskId, role, family)?.connectionId ?? null);

  // Connected and ready, but assigned to nothing: every role runs on the family's own route.
  assert.deepEqual(
    routes('openai'),
    roles.map(() => null),
  );

  assert.equal(
    run('AssignConnection', {
      taskId,
      role: 'builder',
      connectionId: OPENAI_API,
      consent: 'explicit',
    }).outcome,
    'applied',
  );
  // The builder's assignment reaches the builder turn on OpenAI and no sibling role.
  assert.deepEqual(routes('openai'), [OPENAI_API, null, null, null, null, null]);
  assert.deepEqual(
    routes('anthropic'),
    roles.map(() => null),
  );

  run('AssignConnection', {
    taskId,
    role: 'thread',
    connectionId: ANTHROPIC_API,
    consent: 'explicit',
  });
  // The thread's assignment reaches every role on its own family, the builder's own included,
  // and never another family.
  assert.deepEqual(
    routes('anthropic'),
    roles.map(() => ANTHROPIC_API),
  );
  assert.deepEqual(routes('openai'), [OPENAI_API, null, null, null, null, null]);
  assert.deepEqual(
    connections.read(taskId).assignments.map(({ role, connectionId }) => [role, connectionId]),
    [
      ['builder', OPENAI_API],
      ['thread', ANTHROPIC_API],
    ],
  );

  run('UnassignConnection', { taskId, role: 'builder' });
  assert.deepEqual(
    routes('openai'),
    roles.map(() => null),
  );
  // An assignment names a connection that exists. A refusal changes nothing.
  assert.deepEqual(
    run('AssignConnection', {
      taskId,
      role: 'reviewer',
      connectionId: 'con_01KA0000000000000000000009',
      consent: 'explicit',
    }),
    {
      outcome: 'blocked',
      reason: 'connection-not-found',
      next: 'This connection is gone. Read the connections again.',
    },
  );
  assert.equal(connections.route(taskId, 'reviewer', 'openai'), null);
});

// Claim: keeping a connection, assigning it and permission to run are separate. A restart keeps
// the first two, and a kept connection admits again only after its client proves the mode anew. A
// proof from a turn or a restart never brings back what the person disconnected. Disconnect and
// Forget stop a turn running on the connection, and Forget removes the record and its assignments
// and signs out only the owned profile.
test('a restart, Disconnect and Forget each keep only what they promise', async (t) => {
  const { store, connections, put, run, modes, calls, stopped, dropped, taskId } = home(t);
  put(OPENAI_API, 'openai');
  put(OPENAI_KEPT, 'openai', true);
  run('AssignConnection', {
    taskId,
    role: 'thread',
    connectionId: OPENAI_KEPT,
    consent: 'explicit',
  });
  const state = (connectionId: string) => {
    const { readiness, observedMode, keepConnected, proofGeneration } = store.connection(
      connectionId,
    ) as Connection;
    return { readiness, observedMode, keepConnected, proofGeneration };
  };

  modes.set(OPENAI_KEPT, 'api');
  modes.set(OPENAI_API, 'api');
  const restoring = connections.restore();
  // No earlier proof counts. The kept one waits for its client; the other stays disconnected.
  assert.deepEqual(state(OPENAI_KEPT), {
    readiness: 'needs-attention',
    observedMode: null,
    keepConnected: true,
    proofGeneration: 1,
  });
  assert.equal(state(OPENAI_API).readiness, 'disconnected');
  await restoring;
  // The kept one asked its own client and came back. The one not kept was never read.
  assert.deepEqual(calls.read, [OPENAI_KEPT]);
  assert.deepEqual(state(OPENAI_KEPT), {
    readiness: 'ready',
    observedMode: 'api',
    keepConnected: true,
    proofGeneration: 2,
  });
  assert.equal(connections.route(taskId, 'reviewer', 'openai')?.connectionId, OPENAI_KEPT);
  // A restart keeps what threads allowed on it.
  assert.deepEqual(dropped, []);

  // A turn's proof of another mode leaves it needing attention and drops what threads allowed,
  // since the sign-in may now be another account.
  store.transaction(() => connections.observe(OPENAI_KEPT, 'subscription'));
  assert.deepEqual(dropped, [OPENAI_KEPT]);
  assert.deepEqual(state(OPENAI_KEPT), {
    readiness: 'needs-attention',
    observedMode: 'subscription',
    keepConnected: true,
    proofGeneration: 3,
  });
  store.transaction(() => connections.observe(OPENAI_KEPT, 'api'));
  assert.equal(state(OPENAI_KEPT).readiness, 'ready');

  // Disconnect and Forget drop it too, since the next sign-in may be another account.
  run('DisconnectConnection', { connectionId: OPENAI_KEPT });
  assert.deepEqual(stopped, [OPENAI_KEPT]);
  assert.deepEqual(dropped, [OPENAI_KEPT, OPENAI_KEPT]);
  // A turn still running on it reads its client again. That proof leaves it disconnected.
  store.transaction(() => connections.observe(OPENAI_KEPT, 'api'));
  assert.deepEqual(state(OPENAI_KEPT), {
    readiness: 'disconnected',
    observedMode: null,
    keepConnected: true,
    proofGeneration: 4,
  });
  // A disconnected connection stays assigned, so its turns are refused and never move elsewhere.
  assert.equal(connections.route(taskId, 'reviewer', 'openai')?.connectionId, OPENAI_KEPT);
  // A restart does not bring back what the person disconnected, and does not read its client.
  await connections.restore();
  assert.equal(state(OPENAI_KEPT).readiness, 'disconnected');
  assert.deepEqual(calls.read, [OPENAI_KEPT]);

  const before = store.connection(OPENAI_API);
  for (const showOnRail of [false, true, null]) {
    assert.equal(run('SetShowOnRail', { connectionId: OPENAI_API, showOnRail }).outcome, 'applied');
    assert.deepEqual(
      store.connection(OPENAI_API),
      showOnRail === null ? before : { ...before, showOnRail },
    );
  }
  run('SetKeepConnected', { connectionId: OPENAI_API, keepConnected: true });
  assert.equal(state(OPENAI_API).keepConnected, true);
  assert.deepEqual(calls.signedOut, []);
  run('ForgetConnection', { connectionId: OPENAI_KEPT });
  assert.equal(store.connection(OPENAI_KEPT), undefined);
  assert.deepEqual(connections.read(taskId).assignments, []);
  assert.equal(connections.route(taskId, 'reviewer', 'openai'), null);
  assert.deepEqual(stopped, [OPENAI_KEPT, OPENAI_KEPT]);
  assert.deepEqual(dropped, [OPENAI_KEPT, OPENAI_KEPT, OPENAI_KEPT]);
  assert.deepEqual(calls.signedOut, [OPENAI_KEPT]);
  assert.deepEqual(
    connections.read().connections.map((connection) => connection.connectionId),
    [OPENAI_API],
  );
});

// Claim: a new API connection admits nothing until the person's check reads its own profile and
// finds the chosen mode. Another mode, a signed-out client or an answer CrewKite cannot place each
// leave it refusing, and the person's check is the one proof that brings back a disconnect.
test('an added connection admits a turn only after a check proves its mode', async (t) => {
  const { store, connections, put, run, modes, calls, stopped, dropped } = home(t);
  const added = run('AddConnection', { family: 'anthropic', label: 'Team key' });
  assert.equal(added.outcome, 'applied');
  assert(added.data?.kind === 'connection-added');
  const { connection, loginLine } = added.data;
  const { connectionId, profileId } = connection;
  assert.deepEqual(connection, {
    connectionId,
    family: 'anthropic',
    backend: 'native-client',
    billingMode: 'api',
    profileId,
    label: 'Team key',
    keepConnected: false,
    readiness: 'needs-attention',
    proofGeneration: 0,
    observedMode: null,
    observedAt: null,
  });
  assert.equal(profileId, `api-${connectionId.slice(4).toLowerCase()}`);
  assert.equal(loginLine, `sign in ${profileId}`);
  assert.deepEqual(calls.prepared, [profileId]);
  assert.deepEqual(connections.read().loginLines, [{ connectionId, line: loginLine }]);
  const admits = () => connectionRefusal(store.connection(connectionId) as Connection, ['api']);
  assert.equal(admits()?.message, 'Team key has not confirmed its billing mode.');

  const rows: [string, BillingMode | null | undefined, object, string | null][] = [
    [
      'the profile is signed in to a subscription',
      'subscription',
      { outcome: 'blocked', reason: 'mode-mismatch', next: CONNECTION_COPY.signInChanged },
      CONNECTION_COPY.signInChanged,
    ],
    ['the profile is signed in with an API key', 'api', { outcome: 'applied' }, null],
    [
      'the client names nothing CrewKite can place, which changes nothing',
      undefined,
      {
        outcome: 'blocked',
        reason: 'proof-unavailable',
        next: 'The client did not say which mode it is signed in with. Check that it is installed, then check again.',
      },
      null,
    ],
    [
      'the profile is signed out',
      null,
      {
        outcome: 'blocked',
        reason: 'signed-out',
        next: 'Run the sign-in line in your terminal, then check again.',
      },
      'Team key is disconnected.',
    ],
    ["the person's check after a disconnect", 'api', { outcome: 'applied' }, null],
  ];
  // Another mode and a signed-out profile each drop what threads allowed on the connection,
  // since the sign-in may now be another account. A matching proof or no answer keeps it.
  const drops = [1, 1, 1, 2, 2];
  for (const [index, [claim, mode, answer, refusal]] of rows.entries()) {
    if (mode === undefined) modes.delete(connectionId);
    else modes.set(connectionId, mode);
    const { data: _data, ...result } = await connections.prove(connectionId, true);
    assert.deepEqual(result, answer, claim);
    assert.equal(admits()?.message ?? null, refusal, claim);
    assert.equal(dropped.length, drops[index], claim);
  }
  // A signed-out profile also stops a turn still running on it. A turn's own read that finds it
  // signed out records the same way.
  assert.deepEqual(stopped, [connectionId]);
  assert.equal(connections.record(connectionId, null)?.readiness, 'disconnected');
  assert.deepEqual(stopped, [connectionId, connectionId]);
  assert.deepEqual(dropped, [connectionId, connectionId, connectionId]);

  // One home keeps at most 64 connections.
  for (let index = 1; index < MAX_CONNECTIONS; index += 1)
    put(`con_01KB${String(index).padStart(22, '0')}`, 'openai');
  assert.deepEqual(run('AddConnection', { family: 'openai' }), {
    outcome: 'blocked',
    reason: 'connections-full',
    next: 'CrewKite keeps at most 64 connections. Forget one first.',
  });
  assert.equal(store.connections().length, MAX_CONNECTIONS);
});

// Claim: a check reads the client for up to 30 seconds, and a Disconnect pressed meanwhile stands.
test('a Disconnect during a check is not undone by the answer', async (t) => {
  const { store, connections, put, run, modes } = home(t);
  const connectionId = `con_${'1'.repeat(26)}`;
  put(connectionId, 'openai');
  modes.set(connectionId, 'api');
  const checking = connections.prove(connectionId, true);
  run('DisconnectConnection', { connectionId });
  assert.equal((await checking).outcome, 'applied');
  assert.equal(store.connection(connectionId)?.readiness, 'disconnected');
  await connections.prove(connectionId, true);
  assert.equal(store.connection(connectionId)?.readiness, 'ready');
});

// Claim: a repeated AddConnection key answers from its receipt with the first connection and adds
// none. The desktop's exact retry relies on it.
test('a repeated AddConnection key answers the first connection and adds none', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-add-retry-')));
  // The profile folder lands under HOME, and no client on PATH can be found or run.
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const empty = join(directory, 'empty-bin');
  mkdirSync(empty);
  process.env.HOME = join(directory, 'home');
  mkdirSync(process.env.HOME);
  process.env.PATH = empty;
  const clock = createTestClock();
  const controller = new Controller({
    home: join(directory, 'controller'),
    now: clock.now,
    id: createTestIds(clock.now()),
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
  });
  t.after(async () => {
    await controller.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const add = {
    protocol: 1,
    key: 'cmd_01KA0000000000000000000009',
    actor: { id: 'desktop', kind: 'desktop' },
    expectedRevision: 0,
    command: 'AddConnection',
    payload: { family: 'openai', label: 'Team key' },
  };
  const first = await controller.execute(add, 'local-owner');
  assert.equal(first.outcome, 'applied');
  assert(first.data?.kind === 'connection-added');
  const again = await controller.execute(add, 'local-owner');
  assert.equal(again.outcome, 'already-applied');
  assert.deepEqual(again.data, first.data);
  assert.deepEqual(
    controller.store.connections().map((connection) => connection.connectionId),
    [first.data.connection.connectionId],
  );
});

// Claim: an API connection whose profile folder cannot be made refuses with a sentence and writes
// no row, and the same key answers the same refusal from its receipt.
test('an api connection whose folder cannot be made refuses and writes nothing', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-add-link-')));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const empty = join(directory, 'empty-bin');
  mkdirSync(empty);
  mkdirSync(join(directory, 'real-home'));
  // HOME is reached through a link, so the folder under it is refused.
  symlinkSync(join(directory, 'real-home'), join(directory, 'home'));
  process.env.HOME = join(directory, 'home');
  process.env.PATH = empty;
  const clock = createTestClock();
  const controller = new Controller({
    home: join(directory, 'controller'),
    now: clock.now,
    id: createTestIds(clock.now()),
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
  });
  t.after(async () => {
    await controller.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const add = {
    protocol: 1,
    key: 'cmd_01KA0000000000000000000010',
    actor: { id: 'desktop', kind: 'desktop' },
    expectedRevision: 0,
    command: 'AddConnection',
    payload: { family: 'openai', label: 'Team key' },
  };
  const refusal = {
    outcome: 'blocked',
    reason: 'profile-unavailable',
    next: "CrewKite could not make this connection's folder. Its path must be real folders that only you can read. Fix the folder, then add the connection again.",
  };
  assert.deepEqual(await controller.execute(add, 'local-owner'), refusal);
  assert.deepEqual(controller.store.connections(), []);
  // The link becomes a real folder, so a fresh attempt would now work. The same key can only
  // answer the refusal from its receipt.
  rmSync(join(directory, 'home'));
  mkdirSync(join(directory, 'home'), { mode: 0o700 });
  assert.deepEqual(await controller.execute(add, 'local-owner'), refusal);
  assert.deepEqual(controller.store.connections(), []);
});

// Claim: a turn that started before the last proof cannot make the connection ready again. A
// check the person ran since may have found a mismatch. The same turn's sign-out still counts,
// since it only stops work.
test('a turn proof older than the last check never makes the connection ready again', async (t) => {
  const { store, connections, put, modes } = home(t);
  put(OPENAI_API, 'openai');
  const started = store.connection(OPENAI_API)?.proofGeneration as number;
  // The person's check finds the profile signed in to a subscription.
  modes.set(OPENAI_API, 'subscription');
  await connections.prove(OPENAI_API, true);
  const checked = store.connection(OPENAI_API) as Connection;
  assert.equal(checked.readiness, 'needs-attention');
  // A turn that started before the check reports the mode it saw then, which changes nothing.
  connections.record(OPENAI_API, 'api', false, started);
  assert.deepEqual(store.connection(OPENAI_API), checked);
  // A turn that started after the check counts.
  assert.equal(
    connections.record(OPENAI_API, 'api', false, checked.proofGeneration)?.readiness,
    'ready',
  );
  // An old turn that finds the profile signed out still disconnects it.
  assert.equal(connections.record(OPENAI_API, null, false, started)?.readiness, 'disconnected');
});

// Claim: a second account is added only where the build can sign one in, one per provider, keeps
// itself connected like a first sign-in, and is refused when it reports the first sign-in's own
// identity (ADR 0075).
test('a second account is one per provider and never the first sign-in again', async (t) => {
  const refused = home(t).run('AddConnection', { family: 'openai', billingMode: 'subscription' });
  assert.equal(refused.outcome, 'blocked');
  assert.equal(refused.reason, 'second-account-unavailable');

  const { store, connections, run, modes } = home(t, {
    families: ['openai'],
    sameAsPrimary: true,
  });
  const added = run('AddConnection', { family: 'openai', billingMode: 'subscription' });
  assert(added.data?.kind === 'connection-added');
  const { connectionId, profileId, keepConnected, billingMode } = added.data.connection;
  assert.deepEqual([billingMode, keepConnected], ['subscription', true]);
  assert.equal(profileId, `account-${connectionId.slice(4).toLowerCase()}`);
  assert.deepEqual(run('AddConnection', { family: 'openai', billingMode: 'subscription' }), {
    outcome: 'blocked',
    reason: 'second-account-taken',
    next: CONNECTION_COPY.secondAccountTaken,
  });
  // An API connection on the same provider is still allowed beside it.
  assert.equal(run('AddConnection', { family: 'openai' }).outcome, 'applied');

  modes.set(connectionId, 'subscription');
  const proof = await connections.prove(connectionId, true);
  assert.equal(proof.outcome, 'blocked');
  assert.equal(proof.reason, 'duplicate-account');
  assert.equal(store.connection(connectionId)?.readiness, 'needs-attention');

  // A ready second account later signed in to the first account stops admitting turns.
  const other = home(t, { families: ['anthropic'] });
  const second = other.run('AddConnection', { family: 'anthropic', billingMode: 'subscription' });
  assert(second.data?.kind === 'connection-added');
  const id = second.data.connection.connectionId;
  other.modes.set(id, 'subscription');
  assert.equal((await other.connections.prove(id, true)).outcome, 'applied');
  assert.equal(other.store.connection(id)?.readiness, 'ready');
  other.second.sameAsPrimary = true;
  assert.equal((await other.connections.prove(id, true)).reason, 'duplicate-account');
  assert.equal(other.store.connection(id)?.readiness, 'needs-attention');
});

// Claim: once a thread has used a provider, no hand assignment moves it to that provider's other
// account (ADR 0084). An assignment and a removal are refused, an API connection still comes and
// goes, and its removal or Forget returns to the account the thread used. A provider the thread has
// not used stays free.
test('a hand assignment never moves a used provider to its other account', (t) => {
  const { store, connections, put, run, taskId } = home(t, { families: ['openai', 'anthropic'] });
  put(OPENAI_API, 'openai');
  const second = (family: ChatFamily) => {
    const added = run('AddConnection', { family, billingMode: 'subscription' });
    assert(added.data?.kind === 'connection-added');
    return added.data.connection.connectionId;
  };
  const [openai2, anthropic2] = [second('openai'), second('anthropic')];
  let count = 0;
  const used = (family: ChatFamily, connectionId?: string) => {
    const digits = String(++count).padStart(22, '0');
    const turn: ChatTurn = {
      id: `trn_01KA${digits}`,
      taskId,
      sequence: count,
      role: 'assistant',
      selection: { family, model: 'm', effort: 'default' },
      userMessageId: `msg_01KA${digits}`,
      assistantMessageId: null,
      state: 'done',
      startedAt: '2026-12-23T09:00:00.000Z',
      endedAt: null,
      failure: null,
      handoffFrom: null,
      rules: null,
      designSystem: null,
      spend: null,
      ...(connectionId ? { connectionId } : {}),
    };
    store.db
      .prepare('INSERT INTO chat_turns(id,task_id,sequence,body) VALUES (?,?,?,?)')
      .run(turn.id, taskId, count, JSON.stringify(turn));
  };
  const assign = (role: string, connectionId: string) =>
    run('AssignConnection', { taskId, role, connectionId, consent: 'explicit' }).reason ?? null;
  const unassign = (role: string) =>
    run('UnassignConnection', { taskId, role, family: 'openai' }).reason ?? null;
  const builder = (family: ChatFamily) =>
    connections.route(taskId, 'assistant', family)?.connectionId ?? null;

  // The thread ran on OpenAI account 1. Neither the whole thread nor one role moves to account 2.
  used('openai');
  assert.deepEqual(
    [assign('thread', openai2), assign('reviewer', openai2)],
    ['account-kept', 'account-kept'],
  );
  assert.equal(assign('thread', OPENAI_API), null);
  used('openai', OPENAI_API);
  assert.equal(assign('thread', openai2), 'account-kept');
  assert.equal(unassign('thread'), null);
  assert.equal(builder('openai'), null);

  // Anthropic was not used, so it takes account 2 and then keeps it.
  assert.equal(assign('thread', anthropic2), null);
  used('anthropic', anthropic2);
  const off = run('UnassignConnection', { taskId, role: 'thread', family: 'anthropic' });
  assert.deepEqual([off.reason, off.next], ['account-kept', CONNECTION_COPY.accountKept]);
  put(ANTHROPIC_API, 'anthropic');
  for (const end of ['UnassignConnection', 'ForgetConnection']) {
    assert.equal(assign('thread', ANTHROPIC_API), null);
    assert.equal(builder('anthropic'), ANTHROPIC_API);
    const payload =
      end === 'ForgetConnection'
        ? { connectionId: ANTHROPIC_API }
        : { taskId, role: 'thread', family: 'anthropic' };
    assert.equal(run(end, payload).outcome, 'applied');
    assert.equal(builder('anthropic'), anthropic2, end);
  }
});

// Claim: a budget month is the calendar month in the controller's own zone, from local midnight on
// the first, across a clock change. A turn that ended late on 30 November in UTC counts toward
// December in Bangkok.
test('the budget month starts at local midnight in the controller zone', (t) => {
  const rows: [string, string, string, ReturnType<typeof budgetMonth>][] = [
    [
      'Bangkok is already in December',
      '2026-11-30T17:30:00.000Z',
      'Asia/Bangkok',
      { month: '2026-12', from: '2026-11-30T17:00:00.000Z', to: '2026-12-31T17:00:00.000Z' },
    ],
    [
      'UTC is still in November',
      '2026-11-30T17:30:00.000Z',
      'UTC',
      { month: '2026-11', from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
    ],
    [
      'New York leaves summer time inside the month',
      '2026-11-15T12:00:00.000Z',
      'America/New_York',
      { month: '2026-11', from: '2026-11-01T04:00:00.000Z', to: '2026-12-01T05:00:00.000Z' },
    ],
    [
      'December ends at the new year',
      '2026-12-31T23:59:00.000Z',
      'UTC',
      { month: '2026-12', from: '2026-12-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' },
    ],
  ];
  for (const [claim, at, zone, expected] of rows)
    assert.deepEqual(budgetMonth(at, zone), expected, claim);

  // The same ledger row falls in a different month by zone.
  for (const [timeZone, counted] of [
    ['Asia/Bangkok', true],
    ['UTC', false],
  ] as const) {
    const { store, put } = home(t, { timeZone });
    put(OPENAI_API, 'openai');
    store.transaction(() =>
      store.putApiSpend('trn_01KA0000000000000000000001', OPENAI_API, '2026-11-30T17:30:00.000Z', {
        reported: { amountMicros: 2_000_000, currency: 'USD' },
        estimated: null,
        unreportedTurns: 0,
      }),
    );
    const { budgets } = new Connections({
      store,
      now: () => '2026-12-05T00:00:00.000Z',
      timeZone,
      id: () => OPENAI_KEPT,
      client: {
        prepare: () => {},
        loginLine: () => 'sign in',
        readMode: async () => undefined,
        signOut: async () => {},
      },
    }).read();
    assert.equal(budgets?.month, '2026-12', timeZone);
    assert.equal(budgets?.total !== null, counted, timeZone);
  }
});

// Claim: the cap counts every API turn of the month together, on every connection and on ones
// since forgotten, with estimates in full and unpriced turns as nothing. A connection's own budget
// is the reason when both are used up, and only an API connection takes a budget.
test("the cap counts every API turn this month, and a connection's own budget is named first", (t) => {
  const { store, put, run } = home(t);
  put(OPENAI_API, 'openai');
  put(ANTHROPIC_API, 'anthropic');
  const at = '2026-10-15T12:00:00.000Z';
  const usd = (dollars: number) => ({ amountMicros: dollars * 1_000_000, currency: 'USD' });
  let n = 0;
  const spent = (connectionId: string, spend: Parameters<Store['putApiSpend']>[3]) =>
    store.transaction(() =>
      store.putApiSpend(
        `trn_01KA00000000000000000000${String(++n).padStart(2, '0')}`,
        connectionId,
        at,
        spend,
      ),
    );
  assert.equal(
    run('SetApiBudget', { connectionId: OPENAI_API, usdMicros: usd(30).amountMicros }).outcome,
    'applied',
  );
  assert.equal(run('SetApiBudgetCap', { usdMicros: usd(100).amountMicros }).outcome, 'applied');
  spent(OPENAI_API, { reported: usd(20), estimated: null, unreportedTurns: 0 });
  spent(ANTHROPIC_API, {
    reported: null,
    estimated: { ...usd(50), basis: 'price-table', at },
    unreportedTurns: 0,
  });
  spent(ANTHROPIC_API, { reported: null, estimated: null, unreportedTurns: 1 });
  // A connection forgotten earlier this month still counts.
  spent(OPENAI_KEPT, { reported: usd(29), estimated: null, unreportedTurns: 0 });
  const refusal = (connectionId: string) => {
    const connection = store.connection(connectionId);
    assert(connection);
    return budgetRefusal(store, connection, at, 'UTC')?.reason ?? null;
  };
  assert.deepEqual([refusal(OPENAI_API), refusal(ANTHROPIC_API)], [null, null]);

  spent(ANTHROPIC_API, { reported: usd(1), estimated: null, unreportedTurns: 0 });
  assert.deepEqual(
    [refusal(OPENAI_API), refusal(ANTHROPIC_API)],
    ['budget-cap-reached', 'budget-cap-reached'],
  );
  spent(OPENAI_API, { reported: usd(10), estimated: null, unreportedTurns: 0 });
  assert.equal(refusal(OPENAI_API), 'budget-reached');

  const read = run('ReadConnections', {});
  assert(read.data?.kind === 'connections');
  assert.deepEqual(read.data.budgets?.total, {
    reported: usd(60),
    estimated: { ...usd(50), basis: 'price-table', at },
    unreportedTurns: 1,
  });
  // Raising the cap frees the other connection. Its own budget still holds the first.
  assert.equal(run('SetApiBudgetCap', { usdMicros: null }).outcome, 'applied');
  assert.deepEqual([refusal(OPENAI_API), refusal(ANTHROPIC_API)], ['budget-reached', null]);

  // A second account is capped by its provider and takes no budget.
  const second = home(t, { families: ['openai'] });
  const added = second.run('AddConnection', { family: 'openai', billingMode: 'subscription' });
  assert(added.data?.kind === 'connection-added');
  assert.equal(
    second.run('SetApiBudget', {
      connectionId: added.data.connection.connectionId,
      usdMicros: 1_000_000,
    }).reason,
    'not-api-connection',
  );
});
