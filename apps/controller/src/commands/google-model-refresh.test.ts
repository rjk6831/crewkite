import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  type ChatCatalogRead,
  type ChatTurn,
  type Command,
  type CommandResult,
  CommandSchema,
  ProjectSchema,
  type Task,
  TaskSchema,
} from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import {
  createDemoFixtures,
  createTestClock,
  createTestIds,
} from '../../../../packages/testkit/src/fixtures.ts';
import { createSyntheticRepository } from '../../../../packages/testkit/src/repository.ts';
import { startTimingLog } from '../diagnostics/timing.ts';
import { spawnCheckChild } from '../host/check-ownership.ts';
import { defaultSchedule } from '../host/worker.ts';
import { GOOGLE_AGENT_ROW, type GoogleAgent } from '../providers/google/acp/agents.ts';
import type { AcpSpawn } from '../providers/google/acp/client.ts';
import { importGoogleAcp } from '../providers/google/acp/import.ts';
import {
  type AcpReviewMapping,
  acpClientPin,
  googleAcpDeveloperIdRequirement,
  resolveGoogleAcpProfile,
} from '../providers/google/acp/profile.ts';
import { ACP_DISCOVERY_SETTLE_MS } from '../providers/google/acp/writer.ts';
import { Controller } from './controller.ts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const harness = '#!/bin/sh\nexit 99\n';
const peerUrl = new URL('../../../../packages/testkit/src/providers/acp-peer.ts', import.meta.url);
const nightPeerUrl = new URL('./grok-night-peer.ts', peerUrl);
// The client reads its scenario from a file, so one test can change what the client reports
// between launches. `sign-in-lost` answers session/new the way a client with no session does.
const script = (scenarioFile: string) => `#!${process.execPath}
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const scenario = readFileSync(${JSON.stringify(scenarioFile)}, 'utf8').trim();
if (scenario !== 'sign-in-lost') {
  const { runAcpPeer, runAcpChatPeer } = await import(${JSON.stringify(peerUrl.href)});
  if (scenario.startsWith('chat-')) runAcpChatPeer(scenario);
  else runAcpPeer(scenario);
} else {
  const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'initialize')
      send({ id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'fixture', version: '1.4.0' }, agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [{ id: 'oauth-personal', name: 'Personal' }] } });
    else if (message.method === 'session/new')
      send({ id: message.id, error: { code: -32000, message: 'Sign in again' } });
  });
}
`;

// These start from Google's bundled agent, a Mac program. Google is held on Windows.
const bundled = {
  skip: process.platform === 'win32' && 'the bundled Google agent is a Mac program',
};

function readyHome(t: TestContext) {
  mkdirSync(resolve('internal'), { recursive: true });
  const directory = mkdtempSync(resolve('internal/google-refresh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const scenarioFile = join(directory, 'scenario');
  const setScenario = (name: string) => writeFileSync(scenarioFile, name);
  setScenario('complete');
  const executable = join(directory, programName('peer'));
  writeProgram(executable, script(scenarioFile), 0o500);
  writeFileSync(join(directory, 'localharness_external'), harness, { mode: 0o500 });
  const client = {
    executable,
    harnessSha256: sha(harness),
    version: '1.4.0' as const,
    sha256: sha(readFileSync(executable)),
    signerTeamId: 'TESTTEAM01',
  };
  const mapping: AcpReviewMapping = {
    client: acpClientPin(client),
    surface: 'config',
    configId: 'mode-slot',
    valueId: 'fixture-review',
    semantics: 'request-review',
    evidenceHash: 'e'.repeat(64),
  };
  const environment = { HOME: userInfo().homedir, PATH: process.env.PATH };
  const clock = createTestClock();
  const id = createTestIds();
  const state = { launches: 0 };
  const controller = new Controller({
    home: join(directory, 'controller'),
    now: clock.now,
    id,
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    googleAcpInstall: {
      fetch: async () => {
        throw new Error('No network in tests.');
      },
    },
    googleAcp: {
      reviewMappings: [mapping],
      spawn: ((...args: Parameters<AcpSpawn>) => {
        state.launches++;
        return spawnCheckChild(...args);
      }) as AcpSpawn,
      resolve: (proof) => ({
        ...resolveGoogleAcpProfile({ home: directory, proof, environment }),
        client,
        environment,
      }),
    },
  });
  t.after(() => controller.close());
  const send = (command: string, payload: object) =>
    controller.execute(
      CommandSchema.parse({
        protocol: 1,
        key: id('cmd'),
        actor: { id: 'terminal', kind: 'cli' },
        command,
        expectedRevision: controller.store.googleAcpSetup().revision,
        payload,
      }),
      'local-owner',
    );
  const refresh = () =>
    send('RefreshGoogleAcpModels', {
      profileId: 'google-acp-v1',
      proofId: controller.store.googleAcpSetup().proofId,
      consent: 'explicit',
    });
  return {
    controller,
    clock,
    id,
    state,
    setScenario,
    send,
    refresh,
    /** The person's Connect: initialize, sign-in and discovery, ending Ready. */
    async ready() {
      const steps: [string, object][] = [
        ['InitializeGoogleAcp', { profileId: 'google-acp-v1', consent: 'explicit' }],
        ['AuthenticateGoogleAcp', { method: 'oauth-personal' }],
        ['DiscoverGoogleAcp', {}],
      ];
      for (const [command, payload] of steps) {
        const needsProof = ['AuthenticateGoogleAcp', 'DiscoverGoogleAcp'].includes(command);
        const result = await send(command, {
          ...payload,
          ...(needsProof
            ? {
                profileId: 'google-acp-v1',
                proofId: controller.store.googleAcpSetup().proofId,
                consent: 'explicit',
              }
            : {}),
        });
        assert.equal(result.outcome, 'applied', `${command}: ${result.reason}`);
      }
      assert.equal(controller.store.googleAcpSetup().state, 'ready');
    },
  };
}

const catalogOf = (controller: Controller) =>
  JSON.stringify(controller.acpProof(controller.store.googleAcpSetup().proofId)?.configOptions);

test('a refresh from Ready replaces the catalog and records refreshed', async (t) => {
  const home = readyHome(t);
  await home.ready();
  const before = home.controller.store.googleAcpSetup();
  const catalog = catalogOf(home.controller);
  home.setScenario('missing-thought');
  const result = await home.refresh();
  assert.equal(result.outcome, 'applied', result.reason);
  const setup = home.controller.store.googleAcpSetup();
  assert.equal(setup.state, 'ready');
  assert.notEqual(setup.proofId, before.proofId);
  assert.notEqual(catalogOf(home.controller), catalog);
  assert.deepEqual(
    { ...setup.modelRefresh, commandId: undefined, at: undefined },
    { outcome: 'refreshed', reason: null, evidenceId: null, commandId: undefined, at: undefined },
  );
  const row = home.controller.store.googleMetadataOperations().at(-1);
  assert.equal(row?.kind, 'acp-discover');
  assert.equal(row?.state, 'quiescent');
});

test('a failed refresh keeps Ready, the proof, the catalog and the grants, and a lost or new sign-in drops the grants', async (t) => {
  const home = readyHome(t);
  await home.ready();
  const before = home.controller.store.googleAcpSetup();
  const catalog = catalogOf(home.controller);
  // A thread allowed commands on Google. Only a lost sign-in or a new one takes that back.
  const { store } = home.controller;
  const { task } = createDemoFixtures(home.clock.now());
  const allowed = () =>
    store.db.prepare('INSERT OR REPLACE INTO chat_threads(task_id,body) VALUES (?,?)').run(
      task.id,
      JSON.stringify({
        taskId: task.id,
        scratchReady: false,
        base: null,
        selection: null,
        grants: [{ kind: 'command', route: 'google' }],
      }),
    );
  const grants = () =>
    JSON.parse(
      (
        store.db.prepare('SELECT body FROM chat_threads WHERE task_id=?').get(task.id) as {
          body: string;
        }
      ).body,
    ).grants;
  store.transaction(() => {
    store.put('project', task.projectId, 0, { id: task.projectId, name: 'demo', revision: 0 });
    store.put('task', task.id, 0, task);
  });
  allowed();

  // The client names no personal sign-in. Setup stays Ready on the earlier proof.
  home.setScenario('no-sign-in');
  const failed = await home.refresh();
  assert.equal(failed.outcome, 'blocked');
  let setup = home.controller.store.googleAcpSetup();
  assert.equal(setup.state, 'ready');
  assert.equal(setup.proofId, before.proofId);
  assert.equal(catalogOf(home.controller), catalog);
  assert.equal(setup.modelRefresh?.outcome, 'failed');
  assert.equal(setup.modelRefresh?.reason, 'acp-capability-missing');
  const evidence = home.controller.store.get<{ hash: string }>(
    'artifact',
    setup.modelRefresh?.evidenceId ?? '',
  );
  assert.ok(evidence, 'the diagnostic is stored as an artifact');
  assert.deepEqual(grants(), [{ kind: 'command', route: 'google' }]);

  // A client that no longer honors the sign-in is the one failure that leaves Ready. The next
  // sign-in may be another account, so what threads allowed on Google is dropped.
  home.setScenario('sign-in-lost');
  await home.refresh();
  setup = home.controller.store.googleAcpSetup();
  assert.equal(setup.state, 'authentication-required');
  assert.equal(setup.auth.status, 'required');
  assert.equal(setup.modelRefresh?.outcome, 'failed');
  assert.equal(setup.modelRefresh?.reason, 'authentication-required');
  assert.ok(home.controller.store.get('artifact', setup.modelRefresh?.evidenceId ?? ''));
  assert.deepEqual(grants(), []);

  // A sign-in that completes may be another account too, so it drops what was allowed meanwhile.
  allowed();
  home.setScenario('complete');
  const signedIn = await home.send('AuthenticateGoogleAcp', {
    method: 'oauth-personal',
    profileId: 'google-acp-v1',
    proofId: store.googleAcpSetup().proofId,
    consent: 'explicit',
  });
  assert.equal(signedIn.outcome, 'applied', signedIn.reason);
  assert.equal(store.googleAcpSetup().auth.status, 'authenticated');
  assert.deepEqual(grants(), []);
  // Discovery on that sign-in changes no account, so what is allowed after it stays.
  allowed();
  const discovered = await home.send('DiscoverGoogleAcp', {
    profileId: 'google-acp-v1',
    proofId: store.googleAcpSetup().proofId,
    consent: 'explicit',
  });
  assert.equal(discovered.outcome, 'applied', discovered.reason);
  assert.equal(store.googleAcpSetup().state, 'ready');
  assert.deepEqual(grants(), [{ kind: 'command', route: 'google' }]);

  // A setup step that finds the sign-in gone drops them as the refresh does.
  const proof = () => ({
    profileId: 'google-acp-v1',
    proofId: store.googleAcpSetup().proofId,
    consent: 'explicit',
  });
  const initialized = await home.send('InitializeGoogleAcp', {
    profileId: 'google-acp-v1',
    consent: 'explicit',
  });
  assert.equal(initialized.outcome, 'applied', initialized.reason);
  const again = await home.send('AuthenticateGoogleAcp', { method: 'oauth-personal', ...proof() });
  assert.equal(again.outcome, 'applied', again.reason);
  allowed();
  home.setScenario('sign-in-lost');
  const lost = await home.send('DiscoverGoogleAcp', proof());
  assert.deepEqual(
    [lost.outcome, store.googleAcpSetup().reason, grants()],
    ['blocked', 'authentication-required', []],
  );
});

test('a refresh is refused while another Google metadata operation holds the gate', async (t) => {
  const home = readyHome(t);
  await home.ready();
  const before = home.controller.store.googleAcpSetup();
  const launches = home.state.launches;
  home.controller.store.transaction(() =>
    home.controller.store.beginGoogleMetadata(home.id('cmd'), 'usage', 0, home.clock.now()),
  );
  const blocker = home.controller.store.transaction(() =>
    home.controller.store.googleOperationBlocker(),
  );
  assert.ok(blocker);
  const result = await home.refresh();
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, blocker);
  assert.deepEqual(home.controller.store.googleAcpSetup(), before);
  assert.equal(home.state.launches, launches);
});

test('Google reconnects through a model refresh after Sign out, and only when it is applied', async (t) => {
  const home = readyHome(t);
  await home.ready();
  const { controller } = home;
  const signOut = await controller.execute(
    CommandSchema.parse({
      protocol: 1,
      key: home.id('cmd'),
      actor: { id: 'terminal', kind: 'cli' },
      command: 'SignOutProvider',
      expectedRevision: 0,
      payload: { family: 'google' },
    }),
    'local-owner',
  );
  assert.equal(signOut.outcome, 'applied');
  assert.equal(controller.store.hasConnectedOnce('google'), false);
  // Sign out ends the connection and keeps the verified setup.
  assert.equal(controller.store.googleAcpSetup().state, 'ready');

  home.setScenario('no-sign-in');
  assert.equal((await home.refresh()).outcome, 'blocked');
  assert.equal(
    controller.store.hasConnectedOnce('google'),
    false,
    'a refused read connects nothing',
  );

  home.setScenario('complete');
  assert.equal((await home.refresh()).outcome, 'applied');
  assert.equal(controller.store.hasConnectedOnce('google'), true);
  assert.equal(controller.store.signedOut('google'), false);
});

test('a repeated or outdated Google setup command keeps the sign-out and the connect log, and a new press connects', async (t) => {
  const home = readyHome(t);
  t.after(startTimingLog(home.controller.home));
  const log = () =>
    readFileSync(join(home.controller.home, 'controller.log'), 'utf8')
      .split('\n')
      .flatMap((line) => line.match(/connect google manual (?:ok|failed)/)?.[0] ?? []);
  const { controller, id } = home;
  const { store } = controller;
  const input = (command: string, payload: object, expectedRevision: number) =>
    CommandSchema.parse({
      protocol: 1,
      key: id('cmd'),
      actor: { id: 'terminal', kind: 'cli' },
      command,
      expectedRevision,
      payload: { profileId: 'google-acp-v1', consent: 'explicit', ...payload },
    });
  const run = (command: Command) => controller.execute(command, 'local-owner');
  const revision = () => store.googleAcpSetup().revision;
  const proof = () => ({ proofId: store.googleAcpSetup().proofId });
  const install = input('InstallGoogleAcp', {}, 0);
  assert.equal((await run(install)).outcome, 'blocked');
  const initialize = input('InitializeGoogleAcp', {}, revision());
  assert.equal((await run(initialize)).outcome, 'applied');
  const method = { method: 'oauth-personal' };
  const authenticate = input('AuthenticateGoogleAcp', { ...method, ...proof() }, revision());
  assert.equal((await run(authenticate)).outcome, 'applied');
  const discover = input('DiscoverGoogleAcp', proof(), revision());
  assert.equal((await run(discover)).outcome, 'applied');
  assert.equal(store.hasConnectedOnce('google'), true);

  const launches = home.state.launches;
  const logged = log();
  assert.equal(logged.at(-1), 'connect google manual ok');
  const cases: [string, Command, string][] = [
    ['install', install, 'blocked'],
    ['initialize', initialize, 'already-applied'],
    ['authenticate', authenticate, 'already-applied'],
    ['discover', discover, 'already-applied'],
    ['a used key', { ...discover, expectedRevision: revision() } as Command, 'denied'],
    ['an old install', input('InstallGoogleAcp', {}, 1), 'stale-revision'],
    ['an old revision', input('DiscoverGoogleAcp', proof(), 0), 'stale-revision'],
  ];
  for (const [name, command, outcome] of cases) {
    const signOut = { ...install, key: id('cmd'), command: 'SignOutProvider' };
    const payload = { family: 'google' };
    assert.equal((await run(CommandSchema.parse({ ...signOut, payload }))).outcome, 'applied');
    assert.equal((await run(command)).outcome, outcome, name);
    assert.deepEqual(
      [store.hasConnectedOnce('google'), store.signedOut('google'), log()],
      [false, true, logged],
      name,
    );
  }
  assert.equal(home.state.launches, launches);

  // A press sent twice while its step runs is one step, one answer and one line.
  const press = input('DiscoverGoogleAcp', proof(), revision());
  const [first, again] = await Promise.all([run(press), run(press)]);
  assert.equal(first.outcome, 'applied');
  assert.deepEqual(again, first);
  assert.equal(home.state.launches, launches + 1);
  assert.deepEqual(
    [store.hasConnectedOnce('google'), store.signedOut('google'), log()],
    [true, false, [...logged, 'connect google manual ok']],
  );
});

/**
 * A home Ready on the 1.4.0 bundle, imported from a scripted peer as Connect imports the real
 * one, and a search path that a test fills with newer scripted agents. Check again scans it.
 */
async function agentHome(t: TestContext) {
  mkdirSync(resolve('internal'), { recursive: true });
  const directory = realpathSync(mkdtempSync(resolve('internal/google-agent-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bundleScenario = join(directory, 'bundle-scenario');
  writeFileSync(bundleScenario, 'complete');
  const home = join(directory, 'home');
  const staged = join(home, 'imports/google-acp-v1');
  mkdirSync(staged, { recursive: true, mode: 0o700 });
  // Node runs no module from a .par file, so the bundle is a shell line that starts the peer.
  const peer = join(directory, 'bundle-peer.mjs');
  writeFileSync(peer, script(bundleScenario));
  const server = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(peer)}\n`;
  writeFileSync(join(staged, 'agy_acp_server.par'), server, { mode: 0o600 });
  writeFileSync(join(staged, 'localharness_external'), harness, { mode: 0o600 });
  const pin = { version: '1.4.0' as const, sha256: sha(server), signerTeamId: 'EQHXZ8M8AV' };
  writeFileSync(
    join(staged, 'identity.json'),
    JSON.stringify({ ...pin, harnessSha256: sha(harness) }),
    { mode: 0o600 },
  );
  const imported = await importGoogleAcp(
    { home, consent: 'explicit' },
    {
      verifySignature: async ({ client }) => ({
        verified: true,
        quiescent: true,
        signerTeamId: client.signerTeamId,
        requirement: googleAcpDeveloperIdRequirement(client.signerTeamId),
      }),
    },
  );
  assert.equal(imported.reason, 'imported');
  const mapping: AcpReviewMapping = {
    client: pin,
    surface: 'config',
    configId: 'mode-slot',
    valueId: 'fixture-review',
    semantics: 'request-review',
    evidenceHash: 'e'.repeat(64),
  };
  const environment = { HOME: userInfo().homedir, PATH: process.env.PATH };
  const clock = createTestClock();
  const id = createTestIds();
  const pool: GoogleAgent[] = [];
  // Digests of copies a scan saw but could not verify this time.
  const unverified: string[] = [];
  const launches: { executable: string; args: string[] }[] = [];
  const records = join(directory, 'state/clients');
  let agents = 0;
  // The next agent started is stopped at launch while this is set, so its step stays running.
  let holding: PromiseWithResolvers<number> | undefined;
  // Scans wait for this while it is set, and throw while `scanFails` is set.
  let scanGate: Promise<void> | undefined;
  let scanFails = false;
  let scans = 0;
  const open = () =>
    new Controller({
      home: join(directory, 'controller'),
      now: clock.now,
      id,
      registerGoogleAcp: true,
      // Discovery waits a few seconds for options that arrive late. A build that lists no models
      // never sends them, so that wait ends at once here. Every other timer keeps its time.
      schedule: (work, milliseconds) =>
        defaultSchedule(work, milliseconds === ACP_DISCOVERY_SETTLE_MS ? 0 : milliseconds),
      googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
      managedClients: {
        root: records,
        fetch: (async () => {
          throw new Error('No network in tests.');
        }) as typeof fetch,
        host: { platform: 'darwin', arch: 'arm64' },
      },
      googleAcp: {
        reviewMappings: [mapping],
        spawn: ((...args: Parameters<AcpSpawn>) => {
          launches.push({ executable: args[0], args: [...args[1]] });
          const child = spawnCheckChild(...args);
          if (holding && child.pid) {
            process.kill(child.pid, 'SIGSTOP');
            holding.resolve(child.pid);
            holding = undefined;
          }
          return child;
        }) as AcpSpawn,
        scan: async () => {
          scans++;
          await scanGate;
          if (scanFails) throw new Error('The scan failed.');
          return { agents: [...pool], unverified: [...unverified] };
        },
        resolve: (proof, found) =>
          resolveGoogleAcpProfile(
            { home, proof, environment, agents: found },
            { reviewMappings: [mapping], platform: 'darwin', arch: 'arm64' },
          ),
      },
    });
  let controller = open();
  t.after(() => controller.close());
  const send = (command: string, payload: object, revision?: number) =>
    controller.execute(
      CommandSchema.parse({
        protocol: 1,
        key: id('cmd'),
        actor: { id: 'terminal', kind: 'cli' },
        command,
        // Reads and Check again carry no revision.
        ...(['CheckProviderClient', 'ReadChatCatalog', 'ReadAway'].includes(command)
          ? {}
          : {
              expectedRevision: revision ?? controller.store.googleAcpSetup().revision,
            }),
        payload,
      }),
      'local-owner',
    );
  return {
    get controller() {
      return controller;
    },
    launches,
    send,
    /** Stops the next agent the controller starts and resolves with its process ID. */
    hold() {
      holding = Promise.withResolvers<number>();
      return holding.promise;
    },
    /**
     * Closes the controller and opens another on the same home, with what a scan finds then.
     * `during` runs beside the launch steps, from the moment the new controller exists.
     */
    async restart(
      found: GoogleAgent[],
      missed: string[] = [],
      during?: (opened: Controller) => Promise<void>,
    ) {
      await controller.close();
      pool.splice(0, pool.length, ...found);
      unverified.splice(0, unverified.length, ...missed);
      controller = open();
      const beside = during?.(controller);
      await controller.googleAcpPreparation;
      await controller.googleAgentWork;
      await beside;
    },
    /**
     * The launch quota read as the server starts it with the controller: it holds the Google
     * journal until the returned release runs.
     */
    holdQuotaRead(opened: Controller) {
      const key = id('cmd');
      opened.store.transaction(() =>
        opened.store.beginGoogleMetadata(key, 'usage', 0, clock.now()),
      );
      const read = Promise.withResolvers<CommandResult>();
      opened.usageRead = {
        key,
        hash: '',
        principal: 'local-owner',
        abort: new AbortController(),
        promise: read.promise,
        resolve: read.resolve,
      };
      return () => {
        opened.store.transaction(() =>
          opened.store.finishGoogleMetadata(key, null, clock.now(), 'closed'),
        );
        opened.usageRead = undefined;
        read.resolve({ outcome: 'applied' });
      };
    },
    bundle: join(home, 'providers/google-acp-v1', pin.sha256, 'agy_acp_server.par'),
    record: () => JSON.parse(readFileSync(join(records, 'google.json'), 'utf8')),
    google: async () =>
      ((await send('ReadChatCatalog', {})).data as ChatCatalogRead).families.find(
        (entry) => entry.family === 'google',
      ),
    /** A newer scripted agent on the search path or in the folder for a fetched copy. */
    agent(scenario: string, version = '1.5.5', kind: GoogleAgent['kind'] = 'cli'): GoogleAgent {
      const folder =
        kind === 'fetched'
          ? join(records, 'google', version)
          : join(directory, `agent-${++agents}`);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, 'scenario'), scenario);
      const executable = join(folder, programName('agy'));
      writeProgram(executable, script(join(folder, 'scenario')), 0o500);
      return {
        kind,
        executable,
        args: ['acp'],
        version,
        sha256: sha(readFileSync(executable)),
        signerTeamId: 'EQHXZ8M8AV',
        helpers: [],
        place: kind === 'fetched' ? 'crewkite' : 'search-path',
      };
    },
    /** The same file rewritten in place, as an update of Google's desktop app does it. */
    rebuild(agent: GoogleAgent, scenario: string, version: string): GoogleAgent {
      const folder = dirname(agent.executable);
      writeFileSync(join(folder, 'scenario'), scenario);
      chmodSync(agent.executable, 0o700);
      writeProgram(agent.executable, `${script(join(folder, 'scenario'))}// rebuilt\n`);
      chmodSync(agent.executable, 0o500);
      return { ...agent, version, sha256: sha(readFileSync(agent.executable)) };
    },
    /** Holds every scan until the returned release runs. */
    holdScan() {
      const gate = Promise.withResolvers<void>();
      scanGate = gate.promise;
      return () => {
        scanGate = undefined;
        gate.resolve();
      };
    },
    /** Every scan from now on throws, or none does. */
    failScans(fail: boolean) {
      scanFails = fail;
    },
    get scans() {
      return scans;
    },
    /** What the next scan finds, with no Check again. */
    scanFinds(found: GoogleAgent[]) {
      pool.splice(0, pool.length, ...found);
    },
    /** Check again: the scan, then the step that qualifies a newer agent, run to the end. */
    async check(found: GoogleAgent[]) {
      pool.splice(0, pool.length, ...found);
      assert.equal((await send('CheckProviderClient', { family: 'google' })).outcome, 'applied');
      await controller.googleAgentWork;
    },
    async ready() {
      const steps: [string, object][] = [
        ['InitializeGoogleAcp', { profileId: 'google-acp-v1', consent: 'explicit' }],
        ['AuthenticateGoogleAcp', { method: 'oauth-personal' }],
        ['DiscoverGoogleAcp', {}],
      ];
      for (const [command, payload] of steps) {
        const needsProof = ['AuthenticateGoogleAcp', 'DiscoverGoogleAcp'].includes(command);
        const result = await send(command, {
          ...payload,
          ...(needsProof
            ? {
                profileId: 'google-acp-v1',
                proofId: controller.store.googleAcpSetup().proofId,
                consent: 'explicit',
              }
            : {}),
        });
        assert.equal(result.outcome, 'applied', `${command}: ${result.reason}`);
      }
      assert.equal(controller.store.googleAcpSetup().state, 'ready');
    },
  };
}

test(
  "a newer agent whose replies fail the route's checks is not used, the copy in use keeps running and the card says why",
  bundled,
  async (t) => {
    const home = await agentHome(t);
    await home.ready();
    const before = home.controller.store.googleAcpSetup();
    const catalog = catalogOf(home.controller);
    const where = 'The copy on your search path';
    // How many Check agains in a row refuse the build: a wrong protocol or version at once, the
    // reads that can fail for a passing reason on the second, a sign-in never.
    const rows: [scenario: string, reason: string, refusedAfter: number, durable: boolean][] = [
      ['earned-protocol-2', `${where} speaks a protocol version CrewKite does not.`, 1, false],
      [
        'earned-version-mismatch',
        `${where} reported another version than the one it was found under.`,
        1,
        true,
      ],
      ['earned-no-default', `${where} did not offer the mode that asks before edits.`, 2, true],
      ['earned-two-modes', `${where} did not offer the mode that asks before edits.`, 2, true],
      ['earned-mode-ack', `${where} did not offer the mode that asks before edits.`, 2, true],
      ['earned-no-models', `${where} did not list its models in a form CrewKite reads.`, 2, false],
      // A sign-in is the person's to give, so the build waits for it and is not refused.
      [
        'earned-sign-in',
        `${where} needs its own Google sign-in. Press Connect to sign in with it. Until then 1.4.0 runs.`,
        0,
        false,
      ],
    ];
    let waiting: GoogleAgent | undefined;
    for (const [scenario, reason, refusedAfter, durable] of rows) {
      const agent = home.agent(scenario);
      waiting = agent;
      for (let check = 1; check <= Math.max(refusedAfter, 1); check++) {
        await home.check([agent]);
        const name = `${scenario} check ${check}`;
        const setup = home.controller.store.googleAcpSetup();
        assert.equal(setup.state, 'ready', name);
        assert.equal(setup.proofId, before.proofId, name);
        assert.equal(catalogOf(home.controller), catalog, name);
        assert.equal(home.controller.acpResolution().client?.executable, home.bundle, name);
        assert.equal(home.controller.googleRefused.has(agent.sha256), check === refusedAfter, name);
        const record = home.record();
        assert.equal(
          record.refused?.some((entry: { sha256: string }) => entry.sha256 === agent.sha256) ??
            false,
          check === refusedAfter && durable,
          name,
        );
        const notUsed = (await home.google())?.client?.copy?.notUsed;
        assert.deepEqual(
          notUsed,
          { version: '1.5.5', reason, ...(refusedAfter ? {} : { signIn: true }) },
          name,
        );
      }
    }

    // Connect on the copy that waits for its sign-in sends the sign-in to that copy. A cancelled
    // sign-in keeps the copy in use Ready. A finished one moves the route to the waiting copy.
    assert(waiting);
    const connect = () =>
      home.send('AuthenticateGoogleAcp', {
        profileId: 'google-acp-v1',
        proofId: home.controller.store.googleAcpSetup().proofId,
        method: 'oauth-personal',
        consent: 'explicit',
      });
    for (const [scenario, version] of [
      ['earned-sign-in-cancelled', '1.4.0'],
      ['earned', '1.5.5'],
    ] as const) {
      writeFileSync(join(waiting.executable, '../scenario'), scenario);
      const launched = home.launches.length;
      await connect();
      const setup = home.controller.store.googleAcpSetup();
      assert.deepEqual([setup.state, setup.client?.version], ['ready', version], scenario);
      assert.deepEqual(
        home.launches.slice(launched).map((launch) => launch.executable),
        [waiting.executable],
        scenario,
      );
    }
  },
);

test(
  'two failed Google reads hold the same build until the next launch qualifies it again',
  bundled,
  async (t) => {
    for (const [scenario, kind] of [
      ['earned-session-error', 'cli'],
      ['earned-no-models', 'fetched'],
    ] as const) {
      const home = await agentHome(t);
      await home.ready();
      const agent = home.agent(scenario, '1.5.5', kind);
      await home.restart([agent]);
      assert.equal(home.controller.googleRefused.has(agent.sha256), false, scenario);
      await home.check([agent]);
      assert.equal(home.controller.googleRefused.has(agent.sha256), true, scenario);
      assert.notEqual(home.record().notUsed?.sticky, true, scenario);

      const launched = home.launches.length;
      await home.check([agent]);
      assert.deepEqual(home.launches.slice(launched), [], scenario);
      writeFileSync(join(dirname(agent.executable), 'scenario'), 'earned-models-changed');
      await home.restart([agent]);
      assert.deepEqual(
        home.launches.slice(launched),
        [{ executable: agent.executable, args: ['acp'] }],
        scenario,
      );
      assert.deepEqual(
        (await home.google())?.models.map((model) => model.model),
        ['m-three'],
        scenario,
      );
    }
  },
);

test(
  'a Refresh models press during a background model read waits for that read and is answered on the setup it left',
  bundled,
  async (t) => {
    const home = await agentHome(t);
    await home.ready();
    // The press carries the revision and proof from before the read, as the card sends them.
    const before = home.controller.store.googleAcpSetup();
    const held = home.hold();
    const checked = home.check([home.agent('earned')]);
    const pid = await Promise.race([
      held,
      checked.then(() => assert.fail('Check again started no agent.')),
    ]);
    const pressed = home.send(
      'RefreshGoogleAcpModels',
      { profileId: 'google-acp-v1', proofId: before.proofId, consent: 'explicit' },
      before.revision,
    );
    process.kill(pid, 'SIGCONT');
    const answer = await pressed;
    await checked;
    const setup = home.controller.store.googleAcpSetup();
    assert.notEqual(setup.proofId, before.proofId);
    assert.equal(answer.outcome, 'stale-revision');
    assert.deepEqual(
      answer.data?.kind === 'google-acp-setup'
        ? [answer.data.setup.modelRefresh?.outcome, answer.data.setup.proofId]
        : null,
      ['refreshed', setup.proofId],
    );
  },
);

test(
  'the model list shown is the one the agent in use returned, with nothing added',
  bundled,
  async (t) => {
    const home = await agentHome(t);
    await home.ready();
    const agent = home.agent('earned');
    t.after(startTimingLog(home.controller.home));
    await home.check([agent]);
    // Check again's fetch writes one line, here for a registry read that failed.
    assert.deepEqual(
      readFileSync(join(home.controller.home, 'controller.log'), 'utf8')
        .split('\n')
        .flatMap((line) => (/ fetch /.test(line) ? [line.slice(line.indexOf(' ') + 1)] : []))
        .map((line) => line.replace(/ms=\d+$/, 'ms=n')),
      ['fetch google failed host=cdn.agentclientprotocol.com reason=network ms=n'],
    );
    const setup = home.controller.store.googleAcpSetup();
    assert.equal(setup.state, 'ready');
    assert.equal(setup.client?.version, '1.5.5');
    let google = await home.google();
    assert.deepEqual(
      google?.models.map((model) => model.model),
      ['m-one', 'm-two'],
    );
    assert.match(google?.client?.message ?? '', / 1\.5\.5 found\. Tested with 1\.4\.0;/);
    // The bundle starts with no arguments and the agent with exactly one, the acp subcommand.
    assert.deepEqual(
      home.launches.map((launch) => [
        launch.executable === home.bundle ? 'bundle' : launch.executable,
        launch.args,
      ]),
      [
        ...home.launches
          .filter((launch) => launch.executable === home.bundle)
          .map(() => ['bundle', []]),
        [agent.executable, ['acp']],
      ],
    );
    // Refresh models reads the list again from the agent in use, and the catalog follows it.
    writeFileSync(join(agent.executable, '../scenario'), 'earned-models-changed');
    const refreshed = await home.send('RefreshGoogleAcpModels', {
      profileId: 'google-acp-v1',
      proofId: home.controller.store.googleAcpSetup().proofId,
      consent: 'explicit',
    });
    assert.equal(refreshed.outcome, 'applied', refreshed.reason);
    google = await home.google();
    assert.deepEqual(
      google?.models.map((model) => model.model),
      ['m-three'],
    );
    assert.equal(home.launches.at(-1)?.executable, agent.executable);

    // A failed refresh of the copy in use, twice, keeps it in use and refuses nothing, as for the
    // bundle.
    writeFileSync(join(agent.executable, '../scenario'), 'earned-no-models');
    for (const press of [1, 2]) {
      const failed = await home.send('RefreshGoogleAcpModels', {
        profileId: 'google-acp-v1',
        proofId: home.controller.store.googleAcpSetup().proofId,
        consent: 'explicit',
      });
      assert.equal(failed.outcome, 'blocked', `refresh ${press}`);
    }
    assert.equal(home.controller.store.googleAcpSetup().client?.version, '1.5.5');
    assert.equal(home.controller.acpResolution().client?.executable, agent.executable);
    assert.equal(home.controller.googleRefused.has(agent.sha256), false);

    // A restart keeps the copy in use, also when the first scan could not verify it: the proof and
    // the client stay put and no step runs on the bundle.
    const proofId = home.controller.store.googleAcpSetup().proofId;
    const launched = home.launches.length;
    for (const [found, missed] of [
      [[], [agent.sha256]],
      [[agent], []],
    ] as const) {
      await home.restart([...found], [...missed]);
      // A copy on the Mac that the scan could not verify this time is not swapped for 1.4.0 on the
      // card. The card names it again once a scan verifies it.
      assert.match(
        (await home.google())?.client?.message ?? 'none',
        missed.length ? /^none$/ : new RegExp(`^${GOOGLE_AGENT_ROW.name} 1\\.5\\.5 found`),
        `restart with ${missed.length} missed`,
      );
      const kept = home.controller.store.googleAcpSetup();
      assert.deepEqual(
        [kept.state, kept.proofId, kept.client?.version],
        ['ready', proofId, '1.5.5'],
      );
      assert.deepEqual(home.launches.slice(launched), [], `restart with ${missed.length} missed`);
    }

    // When a turn gate refuses the copy in use, the next copy is set up on the saved sign-in.
    home.controller.googleGate(agent.executable, 'edit');
    await home.controller.googleAgentWork;
    const fallback = home.controller.store.googleAcpSetup();
    assert.deepEqual([fallback.state, fallback.client?.version], ['ready', '1.4.0']);
    assert.equal(home.launches.at(-1)?.executable, home.bundle);
    assert.deepEqual((await home.google())?.client?.copy?.notUsed, {
      version: '1.5.5',
      reason: 'The copy on your search path edited a file without asking.',
    });
  },
);

test(
  'the Away read says what keeps Google from a night, and a broken rule costs it that night alone',
  bundled,
  async (t) => {
    const home = await agentHome(t);
    await home.ready();
    const held = async () => {
      const { data } = await home.send('ReadAway', {});
      assert(data?.kind === 'away');
      return data.held?.join('\n') ?? null;
    };
    const person = join(dirname(home.bundle), 'person');
    const before = process.env.HOME;
    t.after(() => {
      if (before === undefined) delete process.env.HOME;
      else process.env.HOME = before;
    });
    process.env.HOME = person;
    // The bundle takes no rules of CrewKite's.
    assert.match((await held()) ?? '', /^Google takes no .+ on, and this one is 1\.4\.0\. /);
    const agent = home.agent('earned-1.6.4', '1.6.4');
    await home.check([agent]);
    assert.equal(await held(), null);
    const config = join(person, '.gemini/config');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'hooks.json'), '{}');
    assert.match((await held()) ?? '', / runs what ~\/\.gemini\/config\/hooks\.json names /);
    rmSync(join(config, 'hooks.json'));
    const leave = (until: string | null) => home.send('SetAway', { until }, 0);
    const until = new Date(Date.parse(home.controller.now()) + 3_600_000).toISOString();
    assert.equal((await leave(until)).outcome, 'applied');
    home.controller.brokeRules('google');
    assert.match((await held()) ?? '', /did not keep to the rules of CrewKite earlier/);
    // The build keeps its place by day.
    assert.equal(home.controller.store.googleAcpSetup().state, 'ready');
    assert.equal((await leave(null)).outcome, 'applied');
    assert.equal(await held(), null);
  },
);

test(
  'once both clients left the rules of a night, neither starts again before the person is back',
  bundled,
  async (t) => {
    const home = await agentHome(t);
    await home.ready();
    const agent = home.agent('earned-1.6.4', '1.6.4');
    await home.check([agent]);
    // From here on it takes turns, and never opens the rules it is given.
    writeFileSync(join(dirname(agent.executable), 'scenario'), 'chat-earned');
    const { controller } = home;
    const folder = dirname(home.bundle);
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
    t.after(() => {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    });

    // Grok's client notes each start, and then starts from the person's home.
    const starts = join(folder, 'grok-starts');
    writeFileSync(starts, '');
    const grok = join(folder, programName('grok'));
    writeProgram(
      grok,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { runGrokNightPeer } from ${JSON.stringify(nightPeerUrl.href)};
appendFileSync(${JSON.stringify(starts)}, 'x');
runGrokNightPeer({ prompts: [], otherHome: true });
`,
    );
    process.env.PATH = `${folder}${delimiter}${saved.PATH}`;
    controller.saveXaiClient({
      executable: grok,
      version: '1.0.60',
      sha256: sha(readFileSync(grok)),
    });
    controller.store.transaction(() =>
      controller.store.putXaiSetup({
        ...controller.store.xaiSetup(),
        enabled: true,
        models: ['grok-4.7'],
      }),
    );
    const counts = () => [home.launches.length, readFileSync(starts, 'utf8').length];

    const source = join(folder, 'demo-shop');
    createSyntheticRepository(source);
    const registered = await home.send('RegisterProject', { path: source }, 0);
    const project = ProjectSchema.parse(registered.entity);
    const { title, outcome, criteria } = createDemoFixtures(controller.now()).task;
    const created = await home.send(
      'CreateTask',
      { projectId: project.id, title, outcome, criteria },
      0,
    );
    const task = TaskSchema.parse(created.entity);
    const turn = async (family: 'google' | 'xai') => {
      // No file of the person's own holds Google's client back. Grok starts in the real home alone.
      process.env.HOME = family === 'google' ? join(folder, 'person') : userInfo().homedir;
      const { data } = await home.send('ReadChatCatalog', {});
      assert(data?.kind === 'chat-catalog');
      const model = data.families.find((entry) => entry.family === family)?.defaultModel;
      const ended = new Promise<ChatTurn>((resolve) => {
        const stop = controller.store.subscribe(({ type, payload }) => {
          const seen = payload as ChatTurn;
          if (type !== 'chat.turn' || !['done', 'failed', 'stopped'].includes(seen.state)) return;
          stop();
          resolve(seen);
        });
      });
      const sent = await home.send(
        'SendChatMessage',
        { taskId: task.id, text: 'Tidy.', selection: { family, model, effort: 'default' } },
        controller.store.get<Task>('task', task.id)?.revision,
      );
      assert.equal(sent.outcome, 'applied', sent.reason);
      return ended;
    };
    const leave = async (until: string | null) => {
      const result = await home.send('SetAway', { until }, 0);
      assert.equal(result.outcome, 'applied', result.reason ?? result.next);
    };
    await leave(new Date(Date.parse(controller.now()) + 3_600_000).toISOString());
    const before = counts();
    for (const family of ['google', 'xai'] as const) {
      const { stopReason, failure } = await turn(family);
      assert.equal(stopReason, 'held', failure?.message);
      assert.match(failure?.message ?? '', /did not keep to the rules/);
    }
    const after = counts();
    assert.deepEqual(after, [before[0] + 1, before[1] + 1], 'each found out by starting once');
    // The next messages of that night start neither.
    for (const family of ['google', 'xai'] as const)
      assert.equal((await turn(family)).stopReason, 'held');
    assert.deepEqual(counts(), after);

    await leave(null);
    for (const family of ['google', 'xai'] as const)
      assert.equal((await turn(family)).stopReason, 'done');
    assert.deepEqual(counts(), [after[0] + 1, after[1] + 1]);
  },
);

test(
  'a launch after the agent in use changed on disk sets up the newest signed copy and says checking until then, never Connect',
  bundled,
  async (t) => {
    // The stored setup names the copy in use by digest. An update of Google's desktop app rewrites
    // that file in place, at the same version or a newer one, and the scan may refuse the new
    // file's signature. The launch quota read holds the Google journal while the scan finishes.
    const rows = [
      { claim: 'same version', from: ['earned', '1.5.5'], to: ['earned', '1.5.5'], signed: true },
      {
        claim: 'newer version',
        from: ['earned-version-mismatch', '1.5.4'],
        to: ['earned', '1.5.5'],
        signed: true,
      },
      {
        claim: 'signature refused',
        from: ['earned', '1.5.5'],
        to: ['earned', '1.5.5'],
        signed: false,
      },
    ] as const;
    for (const row of rows) {
      const home = await agentHome(t);
      await home.ready();
      const before = home.agent(row.from[0], row.from[1]);
      await home.check([before]);
      const stored = home.controller.store.googleAcpSetup();
      assert.equal(stored.client?.sha256, before.sha256, row.claim);
      const after = home.rebuild(before, row.to[0], row.to[1]);
      // The copy CrewKite sets up and the card names: the changed file when its signature checks
      // out, else the 1.4.0 bundle.
      const expected = row.signed
        ? { version: after.version, executable: after.executable, sha256: after.sha256 }
        : { version: '1.4.0', executable: home.bundle, sha256: null };
      const launched = home.launches.length;
      let checking: ChatCatalogRead['families'][number] | undefined;
      const events: unknown[] = [];
      let unscanned: ChatCatalogRead['families'][number] | undefined;
      let scanned = 0;
      let waiting: Promise<unknown> | undefined;
      let waitingAtCheck: unknown;
      const releaseScan = home.holdScan();
      await home.restart(row.signed ? [after] : [], [], async (opened) => {
        opened.subscribe((event) => {
          if (event.type === 'chat.catalog') events.push(event.payload);
        });
        const release = home.holdQuotaRead(opened);
        // A loop's catch-up waits on this entry, so it must last until the check ends.
        void opened.refreshUsage('start');
        waiting = opened.launchReads.get('google');
        void waiting?.then(() => {
          waitingAtCheck = 'ended';
        });
        unscanned = await home.google();
        releaseScan();
        await new Promise((done) => setImmediate(done));
        checking = await home.google();
        scanned = events.length;
        waitingAtCheck ??= 'pending';
        release();
      });
      // Before the first scan ends nothing says which copies are here, so the card names none.
      assert.deepEqual(
        [unscanned?.reason, unscanned?.client],
        ['client-checking', undefined],
        `${row.claim}: before the scan ends`,
      );
      assert.equal(scanned, 1, `${row.claim}: the scan's end reaches the card at once`);
      assert.deepEqual(
        [checking?.connected, checking?.reason, checking?.needsConnect ?? false],
        [false, 'client-checking', false],
        `${row.claim}: while the copies are checked`,
      );
      assert.match(
        checking?.client?.message ?? '',
        new RegExp(`^${GOOGLE_AGENT_ROW.name} ${expected.version.replaceAll('.', '\\.')} found`),
        `${row.claim}: the line while checking`,
      );
      assert.ok(waiting, `${row.claim}: a launch registers Google's wait`);
      assert.equal(
        waitingAtCheck,
        'pending',
        `${row.claim}: a Google loop's launch wait lasts until the check ends`,
      );
      const setup = home.controller.store.googleAcpSetup();
      assert.equal(setup.state, 'ready', row.claim);
      assert.notEqual(setup.proofId, stored.proofId, `${row.claim}: the old proof is not reused`);
      assert.equal(setup.client?.version, expected.version, row.claim);
      if (expected.sha256) assert.equal(setup.client?.sha256, expected.sha256, row.claim);
      assert.deepEqual(
        home.launches.slice(launched).map((launch) => launch.executable),
        [expected.executable],
        `${row.claim}: one check of the copy that is used`,
      );
      const google = await home.google();
      assert.equal(google?.connected, true, row.claim);
      await waiting;
      assert.equal(
        home.controller.launchReads.has('google'),
        false,
        `${row.claim}: the wait is dropped`,
      );
      assert.match(
        google?.client?.message ?? '',
        new RegExp(`^${GOOGLE_AGENT_ROW.name} ${expected.version.replaceAll('.', '\\.')} found`),
        row.claim,
      );
      // The card learns that the check ended without a press.
      assert.deepEqual(events.at(-1), { family: 'google', models: 2, reason: null }, row.claim);
    }
  },
);

test(
  'a copy in use that changes on disk while CrewKite runs is checked again at the next catalog read',
  bundled,
  async (t) => {
    const home = await agentHome(t);
    await home.ready();
    const before = home.agent('earned');
    await home.check([before]);
    assert.equal((await home.google())?.connected, true);
    const after = home.rebuild(before, 'earned', '1.5.5');
    home.scanFinds([after]);
    const held = home.hold();
    await home.google();
    const pid = await Promise.race([
      held,
      (home.controller.googleAgentWork ?? Promise.resolve()).then(() =>
        assert.fail('The catalog read started no check.'),
      ),
    ]);
    const checking = await home.google();
    assert.deepEqual([checking?.connected, checking?.reason], [false, 'client-checking']);
    process.kill(pid, 'SIGCONT');
    await home.controller.googleAgentWork;
    assert.equal(home.controller.store.googleAcpSetup().client?.sha256, after.sha256);
    assert.equal((await home.google())?.connected, true);

    // A scan that throws starts one check for that change.
    home.rebuild(after, 'earned', '1.5.5');
    home.failScans(true);
    const scansBefore = home.scans;
    for (let read = 0; read < 3; read++) {
      await home.google();
      await home.controller.googleAgentWork;
    }
    assert.equal(home.scans - scansBefore, 1);
  },
);
