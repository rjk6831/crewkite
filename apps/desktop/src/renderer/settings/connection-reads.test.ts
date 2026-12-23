import assert from 'node:assert/strict';
import test from 'node:test';
import type { CommandResult, Connection, ConnectionsRead } from '@crewkite/contracts';
import { proveConnection, type ThreadSource } from '../thread/commands.ts';
import { connectionRead, connectionsChanged } from './connection-reads.ts';

const ready: Connection = {
  connectionId: 'con_01KA0000000000000000000001',
  family: 'anthropic',
  backend: 'native-client',
  billingMode: 'api',
  profileId: 'anthropic-api',
  keepConnected: false,
  readiness: 'ready',
  proofGeneration: 1,
  observedMode: 'api',
  observedAt: '2026-12-03T14:00:00.000Z',
};
const reply = (connection: Connection): CommandResult => ({
  outcome: 'applied',
  data: {
    kind: 'connections',
    connections: [connection],
    spend: [],
    assignments: [],
    loginLines: [],
  },
});
test('a sign-in check updates Settings and the rail from one connection read', async () => {
  const stale = Promise.withResolvers<CommandResult>();
  const proof = Promise.withResolvers<CommandResult>();
  const signedOut = {
    ...ready,
    readiness: 'disconnected',
    observedMode: null,
    observedAt: null,
  } satisfies Connection;
  let calls = 0;
  let subscriptions = 0;
  const source: ThreadSource = {
    command: async ({ command }) => {
      if (command === 'ProveConnection') return proof.promise;
      assert.equal(command, 'ReadConnections');
      calls += 1;
      if (calls === 1) return reply(ready);
      if (calls === 2) return stale.promise;
      return calls === 3 ? reply(signedOut) : { outcome: 'blocked' };
    },
    subscribe: () => {
      subscriptions += 1;
      return () => {
        subscriptions -= 1;
      };
    },
  };
  const rail = connectionRead(source);
  const settings = connectionRead(source);
  const update = Promise.withResolvers<ConnectionsRead | null>();
  const unsubscribeSettings = settings.subscribe(() => {
    const snapshot = settings.getSnapshot();
    if (snapshot?.connections[0]?.readiness === 'disconnected') update.resolve(snapshot);
  });
  const unsubscribeRail = rail.subscribe(() => {});
  try {
    assert.equal(subscriptions, 1);
    const header = {};
    await Promise.all([rail.refresh(header), settings.refresh(header)]);
    assert.equal(calls, 1);
    assert.equal(rail.getSnapshot()?.connections[0]?.readiness, 'ready');
    const olderRead = rail.refresh({});
    // The Settings check invalidates connections even when the proof reports a sign-out.
    const pending = proveConnection(source, ready.connectionId).finally(connectionsChanged);
    proof.resolve({ outcome: 'blocked', reason: 'signed-out' });
    await pending;
    const afterCheck = await update.promise;
    assert.equal(rail.getSnapshot()?.connections[0]?.readiness, 'disconnected');
    assert.equal(afterCheck?.connections[0]?.readiness, 'disconnected');
    assert.equal(rail.getSnapshot(), afterCheck);
    stale.resolve(reply(ready));
    await olderRead;
    assert.equal(rail.getSnapshot(), afterCheck);
    assert.equal(calls, 3);
  } finally {
    unsubscribeRail();
    unsubscribeSettings();
  }
  assert.equal(subscriptions, 0);
});

test('a remounted connection view drops the previous snapshot even when its first read fails', async () => {
  const pending = Promise.withResolvers<CommandResult>();
  let calls = 0;
  const source: ThreadSource = {
    command: async () => {
      calls += 1;
      if (calls === 1) return reply(ready);
      if (calls === 2) return pending.promise;
      return { outcome: 'blocked' };
    },
    subscribe: () => () => {},
  };
  const read = connectionRead(source);
  const unsub = read.subscribe(() => {});
  await read.refresh(null);
  assert.equal(read.getSnapshot()?.connections[0]?.readiness, 'ready');
  const header = {};
  const previous = read.refresh(header);
  unsub();
  const remounted = connectionRead(source);
  const unsubscribe = remounted.subscribe(() => {});
  try {
    assert.equal(remounted.getSnapshot(), null);
    pending.resolve(reply(ready));
    await previous;
    assert.equal(remounted.getSnapshot(), null);
    await remounted.refresh(header);
    assert.equal(calls, 3);
    assert.equal(remounted.getSnapshot(), null);
  } finally {
    unsubscribe();
  }
});

test('a second connection view retries a failed read for the same workspace header', async () => {
  let calls = 0;
  const source: ThreadSource = {
    command: async () => (++calls === 1 ? { outcome: 'blocked' } : reply(ready)),
    subscribe: () => () => {},
  };
  const rail = connectionRead(source);
  const header = {};
  const unsubscribeRail = rail.subscribe(() => {});
  try {
    await rail.refresh(header);
    assert.equal(rail.getSnapshot(), null);
    const settings = connectionRead(source);
    const unsubscribeSettings = settings.subscribe(() => {});
    try {
      await settings.refresh(header);
      assert.equal(calls, 2);
      assert.equal(rail.getSnapshot()?.connections[0]?.readiness, 'ready');
    } finally {
      unsubscribeSettings();
    }
  } finally {
    unsubscribeRail();
  }
});

test('the rail reads once on launch and once on settlement, even through approval', async () => {
  let calls = 0;
  let emit!: Parameters<ThreadSource['subscribe']>[0];
  const source: ThreadSource = {
    command: async () => {
      calls++;
      return reply(ready);
    },
    subscribe: (listener) => {
      emit = listener;
      return () => {};
    },
  };
  const read = connectionRead(source);
  const stop = read.subscribe(() => {});
  const selection = { family: 'anthropic' };
  try {
    await read.refresh(null);
    for (const state of ['queued', 'running', 'waiting-permission', 'running', 'done', 'done']) {
      emit({
        type: 'chat.turn',
        payload: {
          id: 'one',
          selection,
          state,
          endedAt: state === 'done' ? '2026-12-15T00:00:00.000Z' : null,
        },
      } as never);
    }
    assert.equal(calls, 3);
  } finally {
    stop();
  }
});

// Claim: the rail's Local light follows a Local turn on a workspace with no API connection, where
// another family's turn still reads only once it ends.
test('a Local turn reads the connections as it starts, with no API connection', async () => {
  let calls = 0;
  let emit!: Parameters<ThreadSource['subscribe']>[0];
  const source: ThreadSource = {
    command: async () => {
      calls++;
      return reply({ ...ready, billingMode: 'subscription' });
    },
    subscribe: (listener) => {
      emit = listener;
      return () => {};
    },
  };
  const read = connectionRead(source);
  const stop = read.subscribe(() => {});
  const running = (id: string, family: string) =>
    emit({
      type: 'chat.turn',
      payload: { id, state: 'running', endedAt: null, selection: { family } },
    } as never);
  try {
    await read.refresh(null);
    running('one', 'openai');
    assert.equal(calls, 1);
    running('two', 'local');
    running('two', 'local');
    assert.equal(calls, 2);
  } finally {
    stop();
  }
});
