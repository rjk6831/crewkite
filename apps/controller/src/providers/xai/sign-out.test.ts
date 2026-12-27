import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { Controller } from '../../commands/controller.ts';
import { readControllerLogTail } from '../../diagnostics/log.ts';
import { spawn } from '../../host/process-group.ts';
import { setup } from '../../store/controller-fixture.ts';
import type { AcpSpawn } from '../google/acp/client.ts';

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

test('Sign out on Grok marks Grok not connected, keeps its client and models, and tells the card', async (t) => {
  const { controller, command } = await connectedGrok(t);
  const heard = grokCatalogEvents(controller);
  const result = await controller.execute(
    command('SignOutProvider', { family: 'xai' }, 0) as never,
    'local-owner',
  );
  assert.equal(result.outcome, 'applied');
  const after = controller.store.xaiSetup();
  assert.equal(after.connected, false);
  assert.equal(controller.store.usageEpoch('xai'), 1);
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
  assert.equal(controller.store.usageEpoch('xai'), 1);
  assert.equal(heard.length, 1);
});

test('a saved Grok row from before capabilities and probe still reads', async (t) => {
  const { controller } = await connectedGrok(t);
  const row = controller.store.xaiSetup();
  assert.equal(row.capabilities, undefined);
  assert.equal(row.probe, undefined);
});

test('enabling Grok tells the card when the first client lookup finishes', async (t) => {
  const context = await setup(t, {
    schedule: () => () => {},
    xaiResolve: () => ({ client, line: 'Grok Build 1.0.106 found.' }),
  });
  const { controller, command } = context;
  const heard = grokCatalogEvents(controller);
  // Enabling is enough. There is no preview acknowledgment to send.
  const result = await controller.execute(
    command('SetXaiPreview', { enabled: true }, 0) as never,
    'local-owner',
  );
  assert.equal(result.outcome, 'applied');
  assert.equal(controller.store.xaiSetup().enabled, true);
  assert.equal(heard.length, 1);
  const before = await grokEntry(context);
  assert.equal(before.enabled, true);
  await new Promise((done) => setImmediate(done));
  assert.equal(heard.length, 2);
  const found = await grokEntry(context);
  assert.equal(found.reason, 'connect-required');
  assert.equal(found.client?.accepted, false);
  assert.equal(found.connected, false);
  await new Promise((done) => setImmediate(done));
  assert.equal(heard.length, 2);
});

type GrokEntry = {
  enabled?: boolean;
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

test('a failed first Connect replaces a queued lookup and tells the card once', async (t) => {
  let probes = 0;
  const context = await setup(t, {
    schedule: () => () => {},
    xaiResolve: () => {
      probes++;
      return gone();
    },
  });
  const { controller, command } = context;
  await controller.execute(
    command('SetXaiPreview', { enabled: true, acknowledged: true }, 0) as never,
    'local-owner',
  );
  const heard = grokCatalogEvents(controller);
  const revision = controller.store.xaiSetup().revision;
  await grokEntry(context);
  const result = await controller.execute(command('ConnectXai', {}, 0) as never, 'local-owner');
  assert.equal(result.reason, 'client-missing');
  await new Promise((done) => setImmediate(done));
  assert.equal(probes, 1);
  assert.equal(heard.length, 1);
  assert.equal(controller.store.xaiSetup().revision, revision);
});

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

test('a normal sign out offers Connect with the copy found now, and a connected Grok shows it accepted', async (t) => {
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

test('a weekly plan reading keeps the token and dollar counts visible', async (t) => {
  const context = await connectedGrok(t);
  const { controller, clock } = context;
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
});

// Claim: a failed Check again disconnects Grok and drops its plan reading, before and after a
// reopen, and keeps the turn counts.
test('a failed Check again clears the plan reading and keeps the turn totals, also after reopening', async (t) => {
  const first = await setup(t, { schedule: () => () => {}, xaiResolve: gone }, async (each) => {
    if (!closed) await each.close();
  });
  let closed = false;
  const now = Date.parse(first.clock.now());
  const turns = [
    { at: new Date(now).toISOString(), tokens: 19966, ms: 2460, costTicks: 384240000 },
  ];
  first.controller.store.transaction(() =>
    first.controller.store.putXaiSetup({
      ...first.controller.store.xaiSetup(),
      enabled: true,
      acknowledged: true,
      connected: true,
      client,
      models: ['grok-4.7'],
      usage: {
        remainingPercent: 73,
        resetsAt: new Date(now + 3 * 86_400_000).toISOString(),
        observedAt: new Date(now).toISOString(),
      },
      turns,
      revision: 1,
    }),
  );
  assert.equal((await grokEntry(first)).remaining.length, 1);
  await first.controller.execute(first.command('ConnectXai', {}, 0) as never, 'local-owner');
  const failed = await grokEntry(first);
  assert.equal(failed.connected, false);
  assert.deepEqual(failed.remaining, []);
  assert.equal(first.controller.store.xaiSetup().usage, null);
  assert.deepEqual(first.controller.store.xaiSetup().turns, turns);
  assert.equal(failed.metered?.today.tokens, 19966);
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
  const reopened = await grokEntry({ ...first, controller });
  assert.deepEqual(reopened.remaining, []);
  assert.equal(reopened.metered?.today.tokens, 19966);
});

test('a disconnected Grok row that still holds a reading shows no weekly window', async (t) => {
  const context = await connectedGrok(t);
  const now = Date.parse(context.clock.now());
  context.controller.store.transaction(() =>
    context.controller.store.putXaiSetup({
      ...context.controller.store.xaiSetup(),
      connected: false,
      usage: {
        remainingPercent: 73,
        resetsAt: new Date(now + 3 * 86_400_000).toISOString(),
        observedAt: new Date(now).toISOString(),
      },
    }),
  );
  assert.deepEqual((await grokEntry(context)).remaining, []);
});

test('an old disabled flag still gets automatic weekly reads at most once a minute', async (t) => {
  mkdirSync(resolve('internal'), { recursive: true });
  const directory = realpathSync(mkdtempSync(resolve('internal/xai-plan-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = join(directory, programName('grok'));
  const log = join(directory, 'billing.log');
  const missing = join(directory, 'bad-reply');
  const script = fileURLToPath(
    new URL('../../../../../packages/testkit/src/providers/grok-106-peer.ts', import.meta.url),
  );
  writeProgram(
    executable,
    `#!${process.execPath}\nimport {appendFileSync,existsSync} from 'node:fs';import {runGrok106Peer} from ${JSON.stringify(pathToFileURL(script).href)};process.stdin.on('data',(chunk)=>{{for(const line of String(chunk).split('\\n'))if(line.includes('"_x.ai/billing"'))appendFileSync(${JSON.stringify(log)},'billing\\n')}});runGrok106Peer(existsSync(${JSON.stringify(missing)})?'billing-changed':'billing');\n`,
  );
  const found = {
    version: '1.0.112',
    sha256: createHash('sha256').update(readFileSync(executable)).digest('hex'),
    executable,
  };
  const timers = new Map<() => void, number>();
  const schedule = (work: () => void, ms: number) => {
    timers.set(work, ms);
    return () => {
      timers.delete(work);
    };
  };
  // Connect checks the account home even for the scripted peer. Keep discovery off on both starts.
  const accountHome = userInfo().homedir;
  const xaiSpawn: AcpSpawn = (program, args, options) => {
    assert.equal(program, executable);
    assert.equal(options.env.HOME, accountHome);
    return spawn(program, args, options);
  };
  const clients = {
    nativeProfiles: () => [],
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }) as const,
    xaiSpawn,
  };
  const context = await setup(t, {
    ...clients,
    schedule,
    xaiResolve: () => ({ client: found, line: 'Grok Build 1.0.112 found.' }),
  });
  const previousHome = process.env.HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  process.env.HOME = accountHome;
  const { controller, command, clock } = context;
  // The recorded weekly period runs 11 to 18 December 2026.
  clock.advance(Date.parse('2026-12-14T09:00:00.000Z') - Date.parse(clock.now()));
  controller.store.transaction(() =>
    controller.store.putXaiSetup({
      ...controller.store.xaiSetup(),
      enabled: true,
      planReading: false,
      acknowledged: true,
      revision: 1,
    }),
  );
  const asked = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0);
  const connect = () => controller.execute(command('ConnectXai', {}, 0) as never, 'local-owner');
  const first = await connect();
  assert.equal(first.outcome, 'applied', JSON.stringify(first));
  assert.equal(asked(), 1);
  assert.equal((await grokEntry(context)).remaining[0]?.percent, 73);
  // Check again straight after Connect does not ask again, and keeps the reading.
  assert.equal((await connect()).outcome, 'applied');
  assert.equal(asked(), 1);
  assert.equal((await grokEntry(context)).remaining[0]?.percent, 73);
  clock.advance(61_000);
  assert.equal((await connect()).outcome, 'applied');
  assert.equal(asked(), 2);
  assert.equal((await grokEntry(context)).remaining[0]?.percent, 73);
  assert.ok(controller.xaiProofMatches(controller.store.xaiSetup()));
  const idle = [...timers].findLast(([, ms]) => ms === 300_000);
  assert.ok(idle);
  const revision = controller.store.xaiSetup().revision;
  clock.advance(300_000);
  await idle[0]();
  assert.equal(asked(), 3);
  assert.equal(controller.store.xaiSetup().usage?.observedAt, clock.now());
  assert.equal(controller.store.xaiSetup().revision, revision);
  const disabled = await controller.execute(
    command(
      'SetXaiPreview',
      { enabled: false, acknowledged: true },
      controller.store.xaiSetup().revision,
    ) as never,
    'local-owner',
  );
  assert.equal(disabled.outcome, 'applied');
  assert.deepEqual((await grokEntry(context)).remaining, []);
  clock.advance(61_000);
  assert.equal((await connect()).outcome, 'blocked');
  assert.equal(asked(), 3);
  assert.ok(!timers.has(idle[0]));
  await controller.execute(
    command(
      'SetXaiPreview',
      { enabled: true, acknowledged: true },
      controller.store.xaiSetup().revision,
    ) as never,
    'local-owner',
  );
  await controller.close();
  clock.advance(300_000);
  timers.clear();
  const reopened = new Controller({
    ...clients,
    home: controller.home,
    now: clock.now,
    id: context.id,
    schedule,
    xaiResolve: () => ({ client: found, line: 'Test client' }),
  });
  try {
    const overdue = [...timers].findLast(([, ms]) => ms === 0);
    assert.ok(overdue);
    await overdue[0]();
    assert.equal(asked(), 4);
    assert.equal(reopened.store.xaiSetup().usage?.observedAt, clock.now());
    const tick = async (ms: number) => {
      const timer = [...timers].findLast(([, delay]) => delay === ms);
      assert.ok(timer);
      clock.advance(ms);
      await timer[0]();
    };
    writeFileSync(missing, '');
    await tick(300_000);
    assert.equal(reopened.store.xaiSetup().usage, null);
    const failedAt = clock.now();
    await tick(60_000);
    rmSync(missing);
    await tick(60_000);
    const recoveredAt = clock.now();
    assert.equal(reopened.store.xaiSetup().usage?.observedAt, recoveredAt);
    await tick(300_000);
    assert.deepEqual(
      readControllerLogTail(reopened.home, 4096)
        ?.trim()
        .split('\n')
        .filter((line) => line.includes('idle plan')),
      [`${failedAt} xai idle plan unavailable (shape)`, `${recoveredAt} xai idle plan recovered`],
    );
  } finally {
    await reopened.close();
  }
});
