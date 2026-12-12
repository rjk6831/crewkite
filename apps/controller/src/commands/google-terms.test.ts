import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from '../store/controller-fixture.ts';

test('a stored Google acknowledgement neither connects the account nor blocks setup', async (t) => {
  const { controller, command, clock } = await setup(t);
  const { store } = controller;
  for (const googleTerms of [
    null,
    { version: '2026-10-31', at: clock.now() },
    { version: 'older', at: clock.now() },
  ]) {
    store.transaction(() => store.putGoogleAcpSetup({ ...store.googleAcpSetup(), googleTerms }));
    const read = command('ObserveUsage', { family: 'google' }, 0);
    assert.equal((await controller.execute(read, 'local-owner')).reason, 'google-not-connected');
    const repeated = { ...read, actor: { id: 'other', kind: 'cli' } };
    assert.equal(
      (await controller.execute(repeated, 'local-owner')).reason,
      'google-not-connected',
    );
    assert.equal(store.receipt(read.key), undefined);
    assert.equal(controller.refreshGoogleUsage('start'), undefined);
    const init = command(
      'InitializeGoogleAcp',
      { profileId: 'google-acp-v1', consent: 'automatic' },
      store.googleAcpSetup().revision,
    );
    assert.equal((await controller.execute(init, 'local-owner')).reason, 'consent-required');
    assert.deepEqual(store.googleAcpSetup().googleTerms, googleTerms);
    assert.deepEqual(store.googleMetadataOperations(), []);
  }
});
