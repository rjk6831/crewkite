import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { openSandbox } from '../chat/sandbox-test-support.ts';
import { setup } from '../store/controller-fixture.ts';

test('a repeated command gets its answer also when what it needed is gone', async (t) => {
  let problem: string | null = null;
  let asked = 0;
  const holds = async () => {
    asked += 1;
    return problem;
  };
  const sandbox = { ...openSandbox().sandbox, test: holds, problem: holds };
  const { controller, command, clock, draft } = await setup(t, { sandbox });
  const { store } = controller;
  const { projectId } = draft.payload as { projectId: string };
  const policy = (level: string) => ({ projectId, policy: { ...DEFAULT_LANDING_POLICY, level } });
  const until = new Date(Date.parse(clock.now()) + 3 * 3_600_000).toISOString();
  const send = (raw: object) => controller.execute(raw, 'local-owner', true);
  const old = {
    level: command('SetLandingPolicy', policy('branch'), 0),
    pause: command('PauseLanding', { projectId }, 0),
    resume: command('ResumeLanding', { projectId }, 0),
    away: command('SetAway', { until, sandbox: { sites: [] } }, 0),
    back: command('SetAway', { until: null }, 0),
    off: command('SetLandingPolicy', policy('off'), 0),
  };
  const answers = new Map<object, Awaited<ReturnType<typeof send>>>();
  for (const [name, raw] of Object.entries(old)) {
    const answer = await send(raw);
    assert.equal(answer.outcome, 'applied', `${name} ${answer.next}`);
    answers.set(raw, answer);
  }
  // A Google usage read from before Google was signed out.
  const usage = command('ObserveUsage', { family: 'google' }, 0);
  const read = { outcome: 'blocked', reason: 'usage-read-failed' } as const;
  store.transaction(() =>
    store.saveReceipt(usage.key, hashCanonical(usage), 'local-owner', { ...read }),
  );
  await new Promise(setImmediate);
  assert.equal(asked, 3);
  problem = 'A program could write outside.';

  const kept = () => [
    store.db.prepare('SELECT * FROM receipts').all(),
    store.db.prepare('SELECT * FROM landing_policies').all(),
    store.db.prepare('SELECT * FROM landing_pauses').all(),
    store.db.prepare('SELECT * FROM events').all(),
    store.away(),
  ];
  const before = kept();
  for (const [raw, answer] of answers)
    assert.deepEqual(await send(raw), { ...answer, outcome: 'already-applied' });
  assert.deepEqual(await send(usage), read);
  // A changed command under a used key is refused as that, and never as something to try again.
  for (const [raw, payload] of [
    [old.level, policy('pull-request')],
    [old.resume, { projectId: null }],
    [old.away, { until, sandbox: null }],
    [usage, { family: 'openai' }],
  ] as const)
    assert.equal((await send({ ...raw, payload })).reason, 'idempotency-key-reused');
  assert.equal(asked, 3);
  assert.deepEqual(kept(), before);

  // A new command keeps every check.
  for (const raw of [
    command('SetLandingPolicy', policy('branch'), 0),
    command('SetAway', { until, sandbox: { sites: [] } }, 0),
  ])
    assert.equal((await send(raw)).reason, 'sandbox-unavailable');
  const google = command('ObserveUsage', { family: 'google' }, 0);
  assert.equal((await send(google)).reason, 'google-not-connected');
  assert.deepEqual(kept(), before);
});
