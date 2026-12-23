import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { AnthropicNativeProfileSchema } from '@crewkite/contracts';
import { createTestClock, createTestIds } from '@crewkite/testkit';
import { Controller } from '../../commands/controller.ts';
import { startTimingLog } from '../../diagnostics/timing.ts';
import { spawnCheckChild as spawn } from '../../host/check-ownership.ts';
import { clientVersionStatus } from '../client-versions.ts';
import { API_PROFILE_HAS_SUBSCRIPTION, guardConsoleSignIn } from './console-guard.ts';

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

// A scripted client: node itself, answering `claude auth status` from the folder it was started in.
const peerScript = `
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(process.argv[1] + '\\n', () => process.exit(process.argv[2] === 'none' ? 1 : 0));
});
`;

function temporaryHome(t: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-console-guard-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'home');
  mkdirSync(home, { mode: 0o700 });
  return { directory, home };
}

function folderOf(line: string): string {
  const match = /CLAUDE_CONFIG_DIR='([^']+)'/.exec(line);
  assert(match?.[1], 'the line names its folder');
  return match[1];
}

// Claim: the Console method lands in the connection's own folder, next to every key the file
// already had, and nothing is written to the person's own client home.
test('the settings write keeps other keys and lands only in the connection folder', (t) => {
  const { home } = temporaryHome(t);
  const own = join(home, '.claude');
  const environment = { HOME: home, CLAUDE_CONFIG_DIR: own };
  mkdirSync(own);
  writeFileSync(join(own, 'settings.json'), '{"theme":"dark"}\n');
  guardConsoleSignIn(environment, 'api-abc');
  const folder = join(home, '.crewkite/providers/anthropic/claude-profiles/api-abc');
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8')), {
    forceLoginMethod: 'console',
  });

  writeFileSync(
    join(folder, 'settings.json'),
    '{"permissions":{"allow":["Read"]},"forceLoginMethod":"claudeai"}',
  );
  guardConsoleSignIn(environment, 'api-abc');
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8')), {
    permissions: { allow: ['Read'] },
    forceLoginMethod: 'console',
  });
  assert.equal(readFileSync(join(own, 'settings.json'), 'utf8'), '{"theme":"dark"}\n');
});

// Claim: a settings file the write cannot merge into is left as it was and the guard refuses, so
// the sign-in line is never shown without it.
test('a settings file that is not a plain JSON object is refused and left alone', (t) => {
  const { home, directory } = temporaryHome(t);
  t.after(startTimingLog(directory));
  const folder = join(home, '.crewkite/providers/anthropic/claude-profiles/api-refused');
  guardConsoleSignIn({ HOME: home }, 'api-refused');
  for (const text of ['[]', 'not json', '"console"']) {
    writeFileSync(join(folder, 'settings.json'), text);
    assert.throws(
      () => guardConsoleSignIn({ HOME: home }, 'api-refused'),
      /not a JSON object|JSON/,
      text,
    );
    assert.equal(readFileSync(join(folder, 'settings.json'), 'utf8'), text);
  }
  const target = join(directory, 'elsewhere.json');
  writeFileSync(target, '{}');
  rmSync(join(folder, 'settings.json'));
  symlinkSync(target, join(folder, 'settings.json'));
  assert.throws(() => guardConsoleSignIn({ HOME: home }, 'api-refused'), /not a plain file/);
  assert.equal(readFileSync(target, 'utf8'), '{}');
  // One line says the guard refused, once for the connection, with no path in it.
  const lines = readFileSync(join(directory, 'controller.log'), 'utf8')
    .split('\n')
    .filter((line) => line.includes('console guard'));
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /anthropic console guard refused profile=api-refused$/);
});

function controllerHome(
  t: TestContext,
  status: (folder: string | undefined) => { authMethod: string; email?: string },
) {
  const { directory, home } = temporaryHome(t);
  const saved = { HOME: process.env.HOME };
  process.env.HOME = home;
  const clock = createTestClock('2026-12-11T10:00:00.000Z');
  const stateHome = join(directory, 'controller');
  const stopLog = startTimingLog(stateHome);
  const controller = new Controller({
    home: stateHome,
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
        profile: {
          facts,
          client: { executable: process.execPath, sha256, version: '2.1.302' },
          environment: { HOME: home, PATH: '/usr/bin:/bin' },
          locationHash: '1'.repeat(64),
        },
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
    stopLog();
    await controller.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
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
  return {
    controller,
    run,
    home,
    log: () => readFileSync(join(stateHome, 'controller.log'), 'utf8'),
  };
}

// Claim: adding an API connection writes the Console method into its own folder before its line
// exists, and a second subscription account's folder gets no such setting.
test('an API connection gets the Console method before its sign-in line is shown', async (t) => {
  const { run } = controllerHome(t, () => ({ authMethod: 'none' }));
  const api = await run('AddConnection', { family: 'anthropic', billingMode: 'api' });
  assert(api.data?.kind === 'connection-added');
  const settings = join(folderOf(api.data.loginLine), 'settings.json');
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).forceLoginMethod, 'console');
  const second = await run('AddConnection', { family: 'anthropic', billingMode: 'subscription' });
  assert(second.data?.kind === 'connection-added');
  assert.equal(existsSync(join(folderOf(second.data.loginLine), 'settings.json')), false);
});

// Claim: when Check sign-in on an API connection finds a subscription route that was ready and
// now reads signed out, the answer carries a card text naming it and the controller log records
// it. A route that was already signed out before raises nothing.
test('a subscription that was ready and reads signed out after Check sign-in is named and logged', async (t) => {
  const reports = {
    own: { authMethod: 'claude.ai', email: 'ray@example.test' } as {
      authMethod: string;
      email?: string;
    },
    second: { authMethod: 'claude.ai', email: 'second@example.test' } as {
      authMethod: string;
      email?: string;
    },
  };
  const { controller, run, log } = controllerHome(t, (folder) =>
    folder === undefined
      ? reports.own
      : folder.includes(join('claude-profiles', 'api-'))
        ? { authMethod: 'api_key' }
        : reports.second,
  );
  assert.equal(
    (await run('CheckNativeConnection', { family: 'anthropic', consent: 'explicit' })).outcome,
    'applied',
  );
  const secondAdded = await run('AddConnection', {
    family: 'anthropic',
    billingMode: 'subscription',
  });
  assert(secondAdded.data?.kind === 'connection-added');
  const secondId = secondAdded.data.connection.connectionId;
  assert.equal((await run('ProveConnection', { connectionId: secondId })).outcome, 'applied');
  const added = await run('AddConnection', { family: 'anthropic', billingMode: 'api' });
  assert(added.data?.kind === 'connection-added');
  const apiId = added.data.connection.connectionId;

  const quiet = await run('ProveConnection', { connectionId: apiId });
  assert.equal(quiet.outcome, 'applied');
  assert.equal(quiet.reason, undefined);
  assert.doesNotMatch(log(), /signed-out after api sign-in/);

  reports.own = { authMethod: 'none' };
  reports.second = { authMethod: 'none' };
  const lost = await run('ProveConnection', { connectionId: apiId });
  assert.equal(lost.reason, 'subscription-signed-out');
  assert.match(
    lost.next ?? '',
    /^Anthropic account 1 and Anthropic account 2 now read signed out\. Their last checks found them signed in/,
  );
  assert.match(lost.next ?? '', /claude auth login/);
  assert.equal(controller.store.connection(secondId)?.readiness, 'disconnected');
  assert.equal(controller.store.connection(apiId)?.readiness, 'ready');
  assert.match(log(), /anthropic subscription signed-out after api sign-in account=1\n/);
  assert.match(log(), /anthropic subscription signed-out after api sign-in account=2\n/);

  const again = await run('ProveConnection', { connectionId: apiId });
  assert.equal(again.reason, undefined);
  assert.equal(log().match(/signed-out after api sign-in/g)?.length, 2);
});

// Claim: an API connection whose folder reports a subscription sign-in and no key is not ready,
// a turn on it is refused, and the answer says why.
test('a profile sign-in with no key refuses the API connection and says why', async (t) => {
  const { controller, run } = controllerHome(t, (folder) =>
    folder === undefined ? { authMethod: 'none' } : { authMethod: 'claude.ai' },
  );
  const added = await run('AddConnection', { family: 'anthropic', billingMode: 'api' });
  assert(added.data?.kind === 'connection-added');
  const { connectionId } = added.data.connection;
  const proof = await run('ProveConnection', { connectionId });
  assert.equal(proof.outcome, 'blocked');
  assert.equal(proof.reason, 'mode-mismatch');
  assert.equal(proof.next, API_PROFILE_HAS_SUBSCRIPTION);
  const saved = controller.store.connection(connectionId);
  assert.equal(saved?.readiness, 'needs-attention');
  assert.equal(saved?.observedMode, 'subscription');
});

// Claim: a first sign-in whose read fails is unknown and raises no card, even though it was saved
// as signed in. When it did read signed out beside a refused API proof, the answer keeps both.
test('a failed read raises no card and a signed-out read keeps the proof refusal', async (t) => {
  const reports = { own: { authMethod: 'claude.ai' } as { authMethod: string } };
  const { run } = controllerHome(t, (folder) =>
    folder === undefined ? reports.own : { authMethod: 'claude.ai' },
  );
  assert.equal(
    (await run('CheckNativeConnection', { family: 'anthropic', consent: 'explicit' })).outcome,
    'applied',
  );
  const added = await run('AddConnection', { family: 'anthropic', billingMode: 'api' });
  assert(added.data?.kind === 'connection-added');
  const { connectionId } = added.data.connection;

  reports.own = { authMethod: 'not-a-method' };
  const unread = await run('ProveConnection', { connectionId });
  assert.equal(unread.reason, 'mode-mismatch');
  assert.equal(unread.next, API_PROFILE_HAS_SUBSCRIPTION);

  reports.own = { authMethod: 'claude.ai' };
  await run('CheckNativeConnection', { family: 'anthropic', consent: 'explicit' });
  reports.own = { authMethod: 'none' };
  const both = await run('ProveConnection', { connectionId });
  assert.equal(both.reason, 'subscription-signed-out');
  assert.match(
    both.next ?? '',
    /^Anthropic account 1 now reads signed out\. Its last check found it/,
  );
  assert.ok(both.next?.endsWith(API_PROFILE_HAS_SUBSCRIPTION));
});
