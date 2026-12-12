import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from '../../store/controller-fixture.ts';

const client = {
  version: '1.0.106',
  sha256: 'a'.repeat(64),
  executable: '/opt/grok/bin/grok',
};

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

test('Sign out on Grok marks the preview not connected and keeps its client and models', async (t) => {
  const { controller, command } = await connectedGrok(t);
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
});

test('a Check again that fails reports why and leaves Grok not connected', async (t) => {
  const { controller, command } = await connectedGrok(t);
  const result = await controller.execute(command('ConnectXai', {}, 0) as never, 'local-owner');
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'client-missing');
  assert.equal(result.next, 'Grok Build is not installed on this Mac.');
  assert.equal(controller.store.xaiSetup().connected, false);
});

test('a saved Grok row from before capabilities and probe still reads', async (t) => {
  const { controller } = await connectedGrok(t);
  const row = controller.store.xaiSetup();
  assert.equal(row.capabilities, undefined);
  assert.equal(row.probe, undefined);
});
