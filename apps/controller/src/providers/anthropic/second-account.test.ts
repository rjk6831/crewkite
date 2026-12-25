import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AnthropicNativeProfileSchema,
  type Connection,
  folderCommandLine,
} from '@crewkite/contracts';
import { createTestClock, createTestIds } from '@crewkite/testkit';
import { Controller } from '../../commands/controller.ts';
import { spawnCheckChild as spawn } from '../../host/check-ownership.ts';
import type { StreamingCommandOptions } from '../../host/worker.ts';
import { Store } from '../../store/index.ts';
import { clientVersionStatus } from '../client-versions.ts';
import type { NativeProfileResolution } from '../openai/profile.ts';
import { anthropicApiLoginLine, anthropicSubscriptionLoginLine } from './native-discovery.ts';
import { AnthropicConnectionUsage } from './usage-refresh.ts';

const migrations = fileURLToPath(new URL('../../../migrations/', import.meta.url));
const FIRST = 'con_01KA0000000000000000000011';
const SECOND = 'con_01KA0000000000000000000012';

const sha256 = createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
const facts = AnthropicNativeProfileSchema.parse({
  id: 'anthropic-file-v1',
  family: 'anthropic',
  displayName: 'Scripted client',
  clientVersion: '2.1.302',
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  effectiveEffort: 'unknown',
  accountClass: 'unknown',
  serviceTier: 'unknown',
  billingBasis: 'requires-user-attestation',
  qualifiedAt: null,
  creditPolicies: ['ordinary'],
  maximumTaskMs: 300000,
  maximumFileBytes: 65536,
  maximumSubmissions: 1,
  available: true,
  reason: 'qualification-pending',
});
const profileFor = (directory: string): NativeProfileResolution => ({
  facts,
  client: { executable: process.execPath, sha256, version: '2.1.302' },
  environment: { HOME: directory, PATH: '/usr/bin:/bin' },
  locationHash: '1'.repeat(64),
});

// Claim: the login line for a second subscription account names only its own folder and carries
// no flag that picks a sign-in method, while the API line keeps its Console flag.
test('the subscription login line names the owned folder and picks no method', () => {
  const environment = { HOME: '/people/ray' };
  const expected = (folder: string) =>
    folderCommandLine(
      'CLAUDE_CONFIG_DIR',
      normalize(folder),
      'claude auth login',
      process.platform === 'win32',
    );
  const line = anthropicSubscriptionLoginLine(environment, 'account-abc');
  assert.equal(
    line,
    expected('/people/ray/.crewkite/providers/anthropic/claude-profiles/account-abc'),
  );
  // A quote and a space in the path stay inside one quoted word.
  assert.equal(
    anthropicSubscriptionLoginLine({ HOME: "/people/o'Brien ray" }, 'account-abc'),
    expected("/people/o'Brien ray/.crewkite/providers/anthropic/claude-profiles/account-abc"),
  );
  assert.ok(anthropicApiLoginLine(environment, 'api-abc').includes('claude auth login --console'));
});

const usageFrames = readFileSync(new URL('./usage-fixture.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));

function scriptedUsage(reported: (folder: string) => number | undefined, extraFolder?: string) {
  let running = 0;
  let overlap = 0;
  const seen: string[] = [];
  const reader = {
    now: () => 0,
    create(launch: StreamingCommandOptions) {
      running++;
      overlap = Math.max(overlap, running);
      assert.equal(launch.input, undefined);
      assert.equal(launch.argv.at(-1), '/usage');
      const folder = launch.environment.CLAUDE_CONFIG_DIR as string;
      seen.push(folder);
      launch.lifecycle.intent({
        operationId: launch.operationId,
        executable: launch.executable,
        executableIdentity: launch.executableIdentity,
        executableSha256: launch.executableSha256,
        argv: launch.argv,
        cwd: launch.directory,
        environment: launch.environment,
        shell: false,
      });
      launch.lifecycle.owned(1_999_999_999);
      const percent = reported(folder);
      const session = launch.argv[launch.argv.indexOf('--session-id') + 1];
      const [init, assistant, terminal] = usageFrames;
      // An account with no reading prints no usage report, which the reader refuses.
      const frames =
        percent === undefined
          ? [init, terminal]
          : [
              init,
              {
                ...assistant,
                usage_report: {
                  ...assistant.usage_report,
                  rate_limits: {
                    ...assistant.usage_report.rate_limits,
                    // Only account two turned extra usage on.
                    extra_usage: {
                      ...assistant.usage_report.rate_limits.extra_usage,
                      is_enabled: folder === extraFolder,
                    },
                    limits: [
                      { kind: 'session', percent, resets_at: '2026-12-10T15:00:00.000+00:00' },
                    ],
                  },
                },
              },
              terminal,
            ];
      async function* output() {
        // Yielding here lets a second read start if nothing held it back.
        await new Promise((resolve) => setImmediate(resolve));
        yield Buffer.from(
          `${frames.map((frame) => JSON.stringify({ ...frame, session_id: session })).join('\n')}\n`,
        );
      }
      const done = (async () => {
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        running--;
      })();
      return {
        stdoutStream: output(),
        stderrStream: (async function* () {})(),
        closed: done,
        exited: done.then(() => ({ code: 0, signal: null, quiescent: true })),
        inputCompleted: Promise.resolve({ bytes: 0 }),
        failed: false,
        ownershipUnknown: false,
        stop() {},
        quiescent: async () => true,
      };
    },
  };
  return { reader, seen, overlap: () => overlap };
}

// Claim: reads for two accounts run one at a time, each in its own folder, send no prompt, and
// each result lands on the connection whose folder was read, with the extra usage switch that
// read reported as its credit reading.
test('usage reads for two accounts never overlap and land on their own connection', async (t: TestContext) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-account-usage-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const clock = createTestClock('2026-12-10T10:00:00.000Z');
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => store.close());
  store.applyMigrations(migrations);
  const connection = (connectionId: string, profileId: string): Connection => ({
    connectionId,
    family: 'anthropic',
    backend: 'native-client',
    billingMode: 'subscription',
    profileId,
    keepConnected: true,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'subscription',
    observedAt: clock.now(),
  });
  const folders = new Map([
    [FIRST, join(directory, 'one')],
    [SECOND, join(directory, 'two')],
  ]);
  // A third account that never signed in has no reading, so it must have no row.
  const THIRD = 'con_01KA0000000000000000000013';
  folders.set(THIRD, join(directory, 'three'));
  store.transaction(() => {
    store.putConnection(connection(FIRST, 'account-one'), clock.now());
    store.putConnection(connection(SECOND, 'account-two'), clock.now());
    store.putConnection({ ...connection(THIRD, 'account-three') }, clock.now());
  });
  const percentByFolder = new Map([
    [join(directory, 'one'), 30],
    [join(directory, 'two'), 80],
  ]);
  const { reader, seen, overlap } = scriptedUsage(
    (folder) => percentByFolder.get(folder),
    join(directory, 'two'),
  );
  const primary = Promise.withResolvers<void>();
  let primaryRead: Promise<void> | undefined = primary.promise;
  let blocked = true;
  let offset = 0;
  const usage = new AnthropicConnectionUsage({
    store,
    home: directory,
    now: () => new Date(Date.parse(clock.now()) + offset).toISOString(),
    resolve: () => profileFor(directory),
    folder: (value) => folders.get(value.connectionId) as string,
    primaryRead: () => primaryRead,
    primaryBlocked: () => blocked,
    reader,
  });
  const waiting = usage.readAll();
  assert.deepEqual(seen, [], 'no account is read while the person’s own account is');
  assert.deepEqual(store.connectionUsage(), []);
  primaryRead = undefined;
  primary.resolve();
  await waiting;
  assert.deepEqual(seen, [], 'ownership must settle before a second reader can start');
  blocked = false;
  await usage.readAll();
  offset = -1000;
  await usage.readAll();
  assert.equal(overlap(), 1);
  assert.deepEqual(seen, [
    join(directory, 'one'),
    join(directory, 'two'),
    join(directory, 'three'),
  ]);
  const rows = store.connectionUsage();
  assert.deepEqual(
    rows.map((row) => [row.connectionId, row.windows[0]?.percent, row.credits?.state]),
    [
      [FIRST, 70, 'extra-usage-off'],
      [SECOND, 20, 'extra-usage-on'],
    ],
  );
  assert.equal(
    rows.find((row) => row.connectionId === THIRD),
    undefined,
  );
});

// A client script that answers `claude auth status` from the folder the launch names. The
// executable is node itself, so the scripted peer is a real owned child.
const peerScript = `
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(process.argv[1] + '\\n', () => process.exit(process.argv[2] === 'none' ? 1 : 0));
});
`;

function accountHome(
  t: TestContext,
  status: (folder: string | undefined) => { authMethod: string; email?: string },
  reported: () => number | undefined = () => 30,
) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-account-mode-')));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  const home = join(directory, 'home');
  mkdirSync(home, { mode: 0o700 });
  process.env.HOME = home;
  const clock = createTestClock('2026-12-10T10:00:00.000Z');
  const usage = scriptedUsage(reported);
  const controller = new Controller({
    anthropicUsageReader: usage.reader,
    home: join(directory, 'controller'),
    now: clock.now,
    id: createTestIds(clock.now()),
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    chatClients: {
      anthropic: () => ({
        status: clientVersionStatus('anthropic', {
          state: 'version',
          path: process.execPath,
          version: '2.1.302',
        }),
        profile: profileFor(home),
      }),
    },
    nativeSpawn: (_executable, argv, options) => {
      assert.deepEqual(argv, ['auth', 'status']);
      const reported = status(options.env.CLAUDE_CONFIG_DIR);
      return spawn(
        process.execPath,
        ['-e', peerScript, JSON.stringify(reported), reported.authMethod],
        options,
      );
    },
  });
  t.after(async () => {
    await controller.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  let sequence = 0;
  const run = (command: string, payload: object) =>
    controller.execute(
      {
        protocol: 1,
        key: `cmd_01KA00000000000000000000${String(10 + ++sequence).padStart(2, '0')}`,
        actor: { id: 'desktop', kind: 'desktop' },
        expectedRevision: 0,
        command,
        payload,
      },
      'local-owner',
    );
  return { controller, run, seen: usage.seen, clock };
}

// Claim: Check sign-in reads the second account's own folder and needs a subscription there. An
// API sign-in in that folder leaves the account needing attention, and the same account signed in
// to both folders is refused as already connected.
test('the mode check refuses an API sign-in and the same account twice', async (t) => {
  const own = { authMethod: 'claude.ai', email: 'ray@example.test' };
  let second: { authMethod: string; email?: string } = { authMethod: 'api_key' };
  const { controller, run } = accountHome(t, (folder) => (folder ? second : own));
  const added = await run('AddConnection', {
    family: 'anthropic',
    billingMode: 'subscription',
    label: 'Second',
  });
  assert.equal(added.outcome, 'applied');
  assert(added.data?.kind === 'connection-added');
  const { connectionId } = added.data.connection;
  assert.match(added.data.loginLine, / claude auth login(;|$)/);

  const api = await run('ProveConnection', { connectionId });
  assert.equal(api.outcome, 'blocked');
  assert.equal(api.reason, 'mode-mismatch');
  assert.equal(controller.store.connection(connectionId)?.readiness, 'needs-attention');

  second = { authMethod: 'claude.ai', email: 'RAY@example.test' };
  const duplicate = await run('ProveConnection', { connectionId });
  assert.equal(duplicate.outcome, 'blocked');
  assert.equal(duplicate.reason, 'duplicate-account');
  assert.notEqual(controller.store.connection(connectionId)?.readiness, 'ready');

  // One side reporting no identity cannot prove a match, so the person's own label stands.
  second = { authMethod: 'claude.ai' };
  assert.equal((await run('ProveConnection', { connectionId })).outcome, 'applied');
  assert.equal(controller.store.connection(connectionId)?.readiness, 'ready');
  assert.equal(controller.store.connection(connectionId)?.identity, undefined);

  second = { authMethod: 'claude.ai', email: 'second@example.test' };
  assert.equal((await run('ProveConnection', { connectionId })).outcome, 'applied');
  assert.equal(controller.store.connection(connectionId)?.identity, 'second@example.test');
  const result = await controller.execute(
    {
      protocol: 1,
      key: 'cmd_01KA0000000000000000000066',
      actor: { kind: 'desktop', id: 'desktop' },
      command: 'ReadConnections',
      payload: {},
    },
    'local-owner',
  );
  assert(result.data?.kind === 'connections');
  assert.equal(result.data.primaryIdentities?.anthropic, own.email);
});

test('a new second sign-in populates its gauge and notifies the open window', async (t) => {
  let email = 'other@example.test';
  const { controller, run, seen } = accountHome(t, (folder) => ({
    authMethod: 'claude.ai',
    email: folder ? email : 'own@example.test',
  }));
  const added = await run('AddConnection', { family: 'anthropic', billingMode: 'subscription' });
  assert(added.data?.kind === 'connection-added');
  const { connectionId, profileId } = added.data.connection;
  const updated: string[] = [];
  controller.subscribe((event) => {
    if (event.type === 'chat.catalog') updated.push(event.payload.family);
  });
  assert.equal((await run('ProveConnection', { connectionId })).outcome, 'applied');
  assert.equal(seen.length, 1);
  assert.ok(seen[0]?.endsWith(`${sep}claude-profiles${sep}${profileId}`));
  await controller.anthropicConnectionUsage().readAll();
  assert.deepEqual(
    controller.store.connectionUsage().map((row) => [row.connectionId, row.windows[0]?.percent]),
    [[connectionId, 70]],
  );
  assert.deepEqual(updated, ['anthropic']);
  email = email.toUpperCase();
  assert.equal((await run('ProveConnection', { connectionId })).outcome, 'applied');
  assert.equal(seen.length, 1, 'an immediate recheck respects the usage cooldown');
});

for (const next of ['other@example.test', undefined]) {
  test(`a ${next ? 'changed' : 'missing'} identity clears the old reading even if its own read fails`, async (t) => {
    let email: string | undefined = 'first@example.test';
    const { controller, run, seen } = accountHome(
      t,
      (folder) => ({
        authMethod: 'claude.ai',
        email: folder ? email : 'own@example.test',
      }),
      () => (email === 'first@example.test' ? 30 : undefined),
    );
    const added = await run('AddConnection', { family: 'anthropic', billingMode: 'subscription' });
    assert(added.data?.kind === 'connection-added');
    const { connectionId } = added.data.connection;
    const check = async () => {
      assert.equal((await run('ProveConnection', { connectionId })).outcome, 'applied');
      await controller.anthropicConnectionUsage().readAll();
    };
    await check();
    assert.equal(controller.store.connectionUsage().length, 1);
    email = next;
    await check();
    assert.deepEqual(controller.store.connectionUsage(), []);
    assert.equal(seen.length, 2);
  });
}

for (const primary of ['reported', 'unavailable', 'cooldown']) {
  test(`manual refresh checks an eligible second subscription when the first is ${primary}`, async (t) => {
    let attempt = 0;
    const { controller, run, seen, clock } = accountHome(
      t,
      (folder) => ({
        authMethod: 'claude.ai',
        email: folder ? 'other@example.test' : 'own@example.test',
      }),
      () => {
        attempt++;
        if (attempt === 1 || (attempt === 2 && primary === 'unavailable')) return undefined;
        return 35;
      },
    );
    const added = await run('AddConnection', { family: 'anthropic', billingMode: 'subscription' });
    assert(added.data?.kind === 'connection-added');
    const { connectionId } = added.data.connection;
    await run('ProveConnection', { connectionId });
    await controller.anthropicConnectionUsage().readAll();
    assert.deepEqual(controller.store.connectionUsage(), []);
    clock.advance(30_000);
    if (primary === 'cooldown') {
      controller.store.transaction(() => controller.store.markConnectedOnce('anthropic'));
      await controller.anthropicUsage().refreshWhenDue('cmd_01KA0000000000000000000081');
    }
    clock.advance(30_000);
    const refreshed = await run('RefreshAnthropicUsage', {});
    assert.equal(
      refreshed.outcome,
      primary === 'reported' ? 'applied' : 'blocked',
      refreshed.reason,
    );
    if (primary === 'cooldown') assert.equal(refreshed.reason, 'usage-reader-cooldown');
    assert.equal(seen.length, 3);
    assert.equal(seen[0], seen[2]);
    assert.notEqual(seen[0], seen[1]);
    await controller.anthropicConnectionUsage().readAll();
    assert.equal(controller.store.connectionUsage()[0]?.windows[0]?.percent, 65);
  });
}
