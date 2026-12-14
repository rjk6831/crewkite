import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Controller } from '../../commands/controller.ts';
import { setup } from '../../store/controller-fixture.ts';

const client = {
  version: '1.0.106',
  sha256: 'a'.repeat(64),
  executable: '/opt/grok/bin/grok',
};

// The card, the rail and the picker read the catalog again only on this event.
function grokCatalogEvents(controller: Awaited<ReturnType<typeof setup>>['controller']) {
  const heard: unknown[] = [];
  controller.subscribe((event) => {
    if (event.type === 'chat.catalog' && event.payload.family === 'xai') heard.push(event.payload);
  });
  return heard;
}

async function connectedGrok(t: Parameters<typeof setup>[0]) {
  const context = await setup(t, {
    schedule: () => () => {},
    xaiResolve: () => ({ client: null, line: 'Grok Build is not installed on this Mac.' }),
  });
  const { controller } = context;
  controller.store.transaction(() =>
    controller.store.putXaiSetup({
      ...controller.store.xaiSetup(),
      enabled: true,
      acknowledged: true,
      connected: true,
      client,
      models: ['grok-4.7'],
      revision: 1,
    }),
  );
  return context;
}

test('Sign out on Grok marks the preview not connected, keeps its client and models, and tells the card', async (t) => {
  const { controller, command } = await connectedGrok(t);
  const heard = grokCatalogEvents(controller);
  const result = await controller.execute(
    command('SignOutProvider', { family: 'xai' }, 0) as never,
    'local-owner',
  );
  assert.equal(result.outcome, 'applied');
  const after = controller.store.xaiSetup();
  assert.equal(after.connected, false);
  assert.deepEqual(after.client, client);
  assert.deepEqual(after.models, ['grok-4.7']);
  assert.equal(after.usage, null);
  assert.equal(heard.length, 1);
});

test('a Check again that fails reports why, leaves Grok not connected and tells the card', async (t) => {
  const { controller, command } = await connectedGrok(t);
  const heard = grokCatalogEvents(controller);
  const result = await controller.execute(command('ConnectXai', {}, 0) as never, 'local-owner');
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'client-missing');
  assert.equal(result.next, 'Grok Build is not installed on this Mac.');
  assert.equal(controller.store.xaiSetup().connected, false);
  assert.equal(heard.length, 1);
});

test('a saved Grok row from before capabilities and probe still reads', async (t) => {
  const { controller } = await connectedGrok(t);
  const row = controller.store.xaiSetup();
  assert.equal(row.capabilities, undefined);
  assert.equal(row.probe, undefined);
});

test('enabling Grok saves the switch and tells the card, so onboarding shows it on', async (t) => {
  const { controller, command } = await setup(t, { schedule: () => () => {} });
  const heard = grokCatalogEvents(controller);
  const result = await controller.execute(
    command('SetXaiPreview', { enabled: true, acknowledged: true }, 0) as never,
    'local-owner',
  );
  assert.equal(result.outcome, 'applied');
  assert.equal(controller.store.xaiSetup().enabled, true);
  assert.equal(heard.length, 1);
  const read = await controller.execute(command('ReadChatCatalog', {}) as never, 'local-owner');
  const catalog = read.data as { families: { family: string; enabled?: boolean }[] };
  assert.equal(catalog.families.find((entry) => entry.family === 'xai')?.enabled, true);
});

type GrokEntry = {
  connected: boolean;
  reason: string | null;
  remaining: { windowId: string; percent: number | null; resetsAt: string | null }[];
  metered?: { today: { turns: number; tokens: number; costTicks: number | null } };
  client?: { accepted: boolean; state: string; version: string | null; message: string };
};
async function grokEntry(context: Awaited<ReturnType<typeof setup>>) {
  const read = await context.controller.execute(
    context.command('ReadChatCatalog', {}) as never,
    'local-owner',
  );
  const catalog = read.data as { families: ({ family: string } & GrokEntry)[] };
  const entry = catalog.families.find((each) => each.family === 'xai');
  assert.ok(entry);
  return entry;
}
const gone = () => ({ client: null, line: 'Grok Build is not installed on this Mac.' });

test('after a Check again finds the client gone, the card never shows the last copy as accepted, also after reopening', async (t) => {
  let closed = false;
  const first = await setup(t, { schedule: () => () => {}, xaiResolve: gone }, async (each) => {
    if (!closed) await each.close();
  });
  first.controller.store.transaction(() =>
    first.controller.store.putXaiSetup({
      ...first.controller.store.xaiSetup(),
      enabled: true,
      acknowledged: true,
      connected: true,
      client,
      models: ['grok-4.7'],
      revision: 1,
    }),
  );
  assert.equal((await grokEntry(first)).client?.accepted, true);
  await first.controller.execute(first.command('ConnectXai', {}, 0) as never, 'local-owner');
  const failed = await grokEntry(first);
  assert.equal(failed.connected, false);
  assert.equal(failed.reason, 'client-missing');
  assert.equal(failed.client?.accepted, false);
  assert.equal(failed.client?.state, 'missing');
  assert.equal(failed.client?.version, null);
  // The last good check is named apart from what the look found now.
  assert.match(
    failed.client?.message ?? '',
    /not installed[\s\S]*Last check passed on Grok Build 1\.0\.106/,
  );
  closed = true;
  await first.controller.close();
  const controller = new Controller({
    home: first.controller.home,
    now: first.clock.now,
    id: first.id,
    schedule: () => () => {},
    xaiResolve: gone,
  });
  t.after(() => controller.close());
  const reopened = { ...first, controller };
  const before = await grokEntry(reopened);
  assert.equal(before.connected, false);
  assert.equal(before.client?.accepted, false);
  await new Promise((done) => setImmediate(done));
  const looked = await grokEntry(reopened);
  assert.equal(looked.client?.accepted, false);
  assert.equal(looked.reason, 'client-missing');
});

test('a normal sign out offers Connect with the copy found now, and a connected preview shows it accepted', async (t) => {
  const context = await setup(t, {
    schedule: () => () => {},
    xaiResolve: () => ({ client, line: 'Grok Build 1.0.106 found.' }),
  });
  const { controller, command } = context;
  controller.store.transaction(() =>
    controller.store.putXaiSetup({
      ...controller.store.xaiSetup(),
      enabled: true,
      acknowledged: true,
      connected: true,
      client,
      models: ['grok-4.7'],
      revision: 1,
    }),
  );
  assert.equal((await grokEntry(context)).client?.accepted, true);
  await controller.execute(
    command('SignOutProvider', { family: 'xai' }, 0) as never,
    'local-owner',
  );
  await grokEntry(context);
  await new Promise((done) => setImmediate(done));
  const signedOut = await grokEntry(context);
  assert.equal(signedOut.reason, 'connect-required');
  assert.equal(signedOut.client?.accepted, false);
  assert.equal(signedOut.client?.version, '1.0.106');
});

test('Read plan usage off drops the plan window and keeps the token counts; on shows the reading', async (t) => {
  const context = await connectedGrok(t);
  const { controller, command, clock } = context;
  const now = Date.parse(clock.now());
  const resetsAt = new Date(now + 3 * 24 * 60 * 60 * 1000).toISOString();
  controller.store.transaction(() =>
    controller.store.putXaiSetup({
      ...controller.store.xaiSetup(),
      usage: { remainingPercent: 73, resetsAt, observedAt: new Date(now).toISOString() },
      turns: [{ at: new Date(now).toISOString(), tokens: 19966, ms: 2460, costTicks: 384240000 }],
    }),
  );
  const on = await grokEntry(context);
  assert.deepEqual(
    on.remaining.map((each) => [each.windowId, each.percent, each.resetsAt]),
    [['weekly', 73, resetsAt]],
  );
  assert.deepEqual(on.metered?.today, { turns: 1, tokens: 19966, ms: 2460, costTicks: 384240000 });
  const result = await controller.execute(
    command('SetXaiPreview', { enabled: true, acknowledged: true, planReading: false }, 1) as never,
    'local-owner',
  );
  assert.equal(result.outcome, 'applied');
  assert.equal(controller.store.xaiSetup().planReading, false);
  assert.equal(controller.store.xaiSetup().usage, null);
  const off = await grokEntry(context);
  assert.deepEqual(off.remaining, []);
  assert.equal(off.metered?.today.tokens, 19966);
});
