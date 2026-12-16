import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatCatalogReadSchema, ConnectionsReadSchema } from '@crewkite/contracts';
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
    families: ['openai', 'anthropic', 'local'].map((family, i) => ({
      family,
      connected: true,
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
  const { cards, familyOf } = view();
  assert.deepEqual(
    cards.map((card) => [card.title, ...card.primary.map((row) => row.remaining?.value ?? null)]),
    [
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
    view().cards.find((card) => card.id === connections[0].connectionId)?.primary.length,
    0,
  );
});
