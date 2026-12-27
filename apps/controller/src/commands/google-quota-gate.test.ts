import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CommandResult, GoogleAcpSetupSchema } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { unavailableNativeProfile } from '../providers/openai/profile.ts';
import { setup } from '../store/controller-fixture.ts';

type Context = Awaited<ReturnType<typeof setup>>;

function connectGoogle({ controller }: Context) {
  const current = controller.store.googleAcpSetup();
  controller.store.transaction(() => controller.store.markConnectedOnce('google'));
  controller.store.transaction(() =>
    controller.store.putGoogleAcpSetup(
      GoogleAcpSetupSchema.parse({
        ...current,
        revision: current.revision + 1,
        state: 'ready',
        proofId: 'art_01K7M1N2P3Q4R5S6T7V8W9X0YZ',
        client: { version: '1.4.0', sha256: 'a'.repeat(64), signerTeamId: 'EQHXZ8M8AV' },
        auth: { method: 'oauth-personal', status: 'authenticated' },
      }),
    ),
  );
}

// The Google quota read starts the Google client. It waits for Connect, so nothing Google runs
// before the person connected it, and the rail shows Connect with no bars until then.
test('the Google quota read waits until Google is connected', async (t) => {
  let resolved = 0;
  const context = await setup(t, {
    googleUsageClient: () => {
      resolved++;
      return { available: false, reason: 'client-unavailable' };
    },
  });
  const { controller, command } = context;
  const before = resolved;
  const read = await controller.execute(
    command('ObserveUsage', { family: 'google' }, 0) as never,
    'local-owner',
  );
  assert.equal(read.reason, 'google-not-connected');
  assert.equal(controller.refreshGoogleUsage('start'), undefined, 'no start-up read');
  assert.equal(controller.refreshGoogleUsage('connect'), undefined, 'no connect read');
  assert.equal(resolved, before, 'the reads stop before they look for the reader client');
  assert.deepEqual(controller.store.googleMetadataOperations(), [], 'no Google process ran');

  // A ready setup the person connected on this device reads, and the reads go ahead to the client.
  connectGoogle(context);
  const connected = resolved;
  await controller.refreshGoogleUsage('start');
  assert.equal(resolved, connected + 1, 'the start-up read looks for the client once connected');
});

// A look for a client can run a version check, so a command that has its answer must not cause one.
test('a repeated usage read gets its saved answer and looks for no client', async (t) => {
  let looks = 0;
  const context = await setup(t, {
    googleUsageClient: () => {
      looks++;
      return { available: false, reason: 'client-unavailable' };
    },
    openAiUsageClient: () => {
      looks++;
      return unavailableNativeProfile();
    },
  });
  const { controller, command } = context;
  const { store } = controller;
  const send = (raw: object) => controller.execute(raw, 'local-owner');
  const count = async (work: () => Promise<{ outcome: string; reason?: string }>) => {
    const before = looks;
    const { outcome, reason } = await work();
    return [outcome, reason, looks - before];
  };
  const saved = (family: string, result: CommandResult, sender = 'local-owner') => {
    const read = command('ObserveUsage', { family }, 0);
    store.transaction(() => store.saveReceipt(read.key, hashCanonical(read), sender, result));
    return read;
  };
  // Google is not connected here, as after a Sign out.
  const failed = saved('google', { outcome: 'blocked', reason: 'usage-read-failed' });
  const rows = [
    [failed, 'blocked', 'usage-read-failed'],
    [saved('google', { outcome: 'applied' }), 'already-applied', undefined],
    [saved('openai', { outcome: 'applied' }), 'already-applied', undefined],
    [{ ...failed, payload: { family: 'openai' } }, 'denied', 'idempotency-key-reused'],
    [saved('google', { outcome: 'applied' }, 'another'), 'denied', 'idempotency-key-reused'],
    // A read that a crash cut off is settled as unknown and does not run again.
    [
      saved('google', { outcome: 'outcome-unknown', reason: 'usage-read-pending' }),
      'outcome-unknown',
      'google-ownership-unknown',
    ],
  ] as const;
  for (const [raw, outcome, reason] of rows)
    assert.deepEqual(await count(() => send(raw)), [outcome, reason, 0], `${outcome} ${reason}`);

  // A new read is refused before the look while Google is not connected, and looks once after.
  const google = () => command('ObserveUsage', { family: 'google' }, 0);
  assert.deepEqual(await count(() => send(google())), ['blocked', 'google-not-connected', 0]);
  connectGoogle(context);
  assert.deepEqual(await count(() => send(google())), ['blocked', 'client-unavailable', 1]);
  assert.deepEqual(await count(() => send(failed)), ['blocked', 'usage-read-failed', 0]);
});

// The rail's Google bars come from these reads. A timed read is due 90 s after the last attempt,
// failed or not, and a connect read keeps its one minute floor.
test('a timed Google quota read waits 90 seconds after the last attempt', async (t) => {
  let resolved = 0;
  const context = await setup(t, {
    googleUsageClient: () => {
      resolved++;
      return { available: false, reason: 'client-unavailable' };
    },
  });
  const { controller, clock } = context;
  connectGoogle(context);
  controller.store.transaction(() => controller.store.recordGoogleUsageAttempt(clock.now()));
  const rows = [
    { advance: 59_999, trigger: 'connect', reads: 0 },
    { advance: 1, trigger: 'connect', reads: 1 },
    { advance: 29_999, trigger: 'interval', reads: 0 },
    { advance: 1, trigger: 'interval', reads: 1 },
  ] as const;
  for (const row of rows) {
    clock.advance(row.advance);
    const before = resolved;
    await controller.refreshGoogleUsage(row.trigger);
    assert.equal(resolved - before, row.reads, `${row.trigger} at +${row.advance}`);
  }
});
