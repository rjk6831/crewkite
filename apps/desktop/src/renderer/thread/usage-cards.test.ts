import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ChatCatalogReadSchema,
  ConnectionsReadSchema,
  ObservationSchema,
  UsageReaderSchema,
} from '@crewkite/contracts';
import { createDemoFixtures, DEMO_TIME } from '@crewkite/testkit';
import { inspectorCards } from './usage-cards.ts';

test('Usage keeps hidden subscriptions separate from each other and from paid connections', () => {
  const now = '2026-12-16T10:00:00.000Z';
  const window = (percent: number | null) => ({
    windowId: 'weekly',
    label: 'weekly',
    percent,
    observedAt: now,
    resetsAt: null,
  });
  const catalog = ChatCatalogReadSchema.parse({
    families: ['openai', 'anthropic', 'local', 'xai', 'google'].map((family, i) => ({
      family,
      connected: true,
      enabled: true,
      models: [],
      remaining: [window(80 + i)],
      readAt: now,
    })),
  });
  const connections = ['anthropic', 'openai', 'openai'].map((family, i) => {
    const billingMode = i === 2 ? 'api' : 'subscription';
    return {
      connectionId: `con_01KA000000000000000000000${i}`,
      family,
      backend: 'native-client',
      billingMode,
      observedMode: billingMode,
      profileId: `fixture-${i}`,
      keepConnected: true,
      showOnRail: false,
      readiness: 'ready',
      proofGeneration: 1,
      observedAt: now,
    };
  });
  const usage = connections.slice(0, 2).map(({ connectionId }, i) => ({
    connectionId,
    readAt: now,
    windows: [
      window(i === 0 ? 42 : 0),
      { ...window(null), windowId: 'other' },
      { ...window(71), windowId: 'expired', resetsAt: now },
    ],
  }));
  const read = ConnectionsReadSchema.parse({ connections, usage, assignments: [] });
  const header = { routes: [], usage: [], usageReaders: [], googleMetadataHolds: [] };
  const view = () => inspectorCards(header, catalog, read, Date.parse(now));
  const { groups, familyOf } = view();
  assert.deepEqual(
    groups.map(({ family, apis }) => [family, apis.map((row) => row.connectionId)]),
    [
      ['google', []],
      ['xai', []],
      ['openai', [connections[2].connectionId]],
      ['anthropic', []],
      ['local', []],
    ],
  );
  const cards = groups.flatMap((group) => group.cards);
  assert.deepEqual(
    cards.map((card) => [card.title, ...card.primary.map((row) => row.remaining?.value ?? null)]),
    [
      ['Google', 84],
      ['Grok', 83],
      ['OpenAI account 1', 80],
      ['OpenAI account 2', 0, null, null],
      ['Anthropic account 1', 81],
      ['Anthropic account 2', 42, null, null],
      ['Local'],
    ],
  );
  assert.equal(familyOf.has(connections[0].connectionId), false);
  read.connections[0].readiness = 'disconnected';
  assert.equal(
    view()
      .groups.flatMap((group) => group.cards)
      .find((card) => card.id === connections[0].connectionId)?.primary.length,
    0,
  );
});

test('an earlier sign-in with extra usage and no windows cannot supply current credits', () => {
  const route = createDemoFixtures().snapshot.routes.find((row) => row.family === 'anthropic');
  assert.ok(route);
  const reader = UsageReaderSchema.parse({
    id: 'anthropic-usage-v1',
    family: 'anthropic',
    clientVersion: 'fixture',
    available: true,
    reason: 'available',
    lastObservedAt: DEMO_TIME,
    readingScopeHash: 'a'.repeat(64),
    trust: {
      scopeHash: 'b'.repeat(64),
      clientSha256: 'c'.repeat(64),
      command: '/usage',
      generationRequest: false,
      policyHooks: 'covered-by-native-client-trust',
      accepted: true,
    },
    reading: {
      source: 'native-local-command',
      status: 'reported',
      receivedAt: DEMO_TIME,
      observedAt: null,
      freshness: 'unknown',
      windows: [],
      extraUsage: { is_enabled: true },
      model: null,
      modelTurns: 0,
      qualified: false,
    },
  });
  const weekly = { windowId: 'weekly', observedAt: DEMO_TIME, resetsAt: null };
  const observation = ObservationSchema.parse({
    ...weekly,
    routeId: route.id,
    kind: 'weekly',
    remaining: { unit: 'percent', value: 61 },
    source: 'client',
    confidence: 'reported',
  });
  const catalog = ChatCatalogReadSchema.parse({
    families: [
      {
        family: 'anthropic',
        connected: true,
        models: [],
        remaining: [{ ...weekly, label: 'weekly', percent: 61 }],
        readAt: DEMO_TIME,
      },
    ],
  });
  const disconnected = inspectorCards(
    {
      routes: [],
      usage: [],
      usageReaders: [reader],
      providerConnections: { connectedOnce: [], openAiSignIn: { state: 'idle', url: null } },
    },
    null,
    null,
    Date.parse(DEMO_TIME),
  );
  assert.deepEqual(disconnected.groups, [], 'an unconnected client can have an old reading');
  for (const live of [true, false]) {
    const { groups } = inspectorCards(
      {
        routes: [{ ...route, fake: false }],
        usage: live ? [{ observation, state: 'fresh' }] : [],
        usageReaders: [reader],
      },
      catalog,
      null,
      Date.parse(DEMO_TIME),
    );
    const cards = groups.flatMap((group) => group.cards);
    const current = cards.find((card) => card.primary.length);
    assert.ok(current);
    assert.equal(current.credits?.length ?? 0, 0);
    assert.equal(current.tags?.length ?? 0, 0);
    const previous = cards.find((card) => card.credits?.length);
    assert.ok(previous);
    assert.ok(previous.tags?.includes('May be from an earlier sign-in'));
    assert.equal(previous.primary.length, 0);
  }
});
