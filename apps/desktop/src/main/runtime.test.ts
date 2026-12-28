import assert from 'node:assert/strict';
import { ChildProcess, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeFrame, FrameDecoder } from '@crewkite/client';
import {
  connectController,
  controllerProof,
  controllerSocketPlace,
  createCommandKey,
  publishControllerSocket,
  readControllerEndpoint,
} from '@crewkite/client/node';
import { CommandSchema, DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import { programName } from '@crewkite/testkit/program';
import {
  connectionNotice,
  DesktopController,
  IncompatibleController,
  offlineNotice,
  resolveRuntime,
  secondLaunchMessage,
  waitForController,
} from './runtime.ts';

const app = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const node = realpathSync(process.execPath);
const ACTOR = { id: 'desktop', kind: 'desktop' } as const;

/** An installed Windows runtime names its helper too. The other platforms have none. */
function writeWindowsHost(runtime: string) {
  if (process.platform !== 'win32') return;
  mkdirSync(join(runtime, 'packages/client/src/windows'), { recursive: true });
  writeFileSync(join(runtime, 'bin/crewkite-host.exe'), 'host');
  writeFileSync(join(runtime, 'packages/client/src/windows/host-helper.c'), 'host source');
  const path = join(runtime, 'manifest.json');
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const windowsHost = { sha256: hash('host'), sourceHash: hash('host source') };
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), windowsHost }));
}

test('a slow controller can finish opening once, including after the retry button appears', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const delay of [16_000, 60_000]) {
    const child = new ChildProcess();
    const output = new PassThrough();
    child.stdout = output;
    let retries = 0;
    const opening = waitForController(child, 'workspace', () => retries++);
    t.mock.timers.tick(delay);
    if (delay === 60_000) await assert.rejects(opening, /did not become ready/);
    output.write('Controller rea');
    assert.equal(retries, 0);
    output.write('dy at fixture\n');
    output.end('Controller ready at fixture\n');
    if (delay === 16_000) await opening;
    assert.equal(retries, delay === 60_000 ? 1 : 0);
  }
});

test('quitting during the first endpoint check cancels the launch', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'crewkite-quit-opening-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const desktop = new DesktopController({
    root: home,
    home,
    profile: join(home, 'profile'),
    node,
    mode: 'workspace',
    controller: join(home, 'unused.mjs'),
  });
  const opening = desktop.connect();
  await desktop.close();
  await assert.rejects(opening, /desktop is closing/);
  assert.equal(desktop.client, null);
});

test('installed runtime refuses each changed executable or helper source before creating state', (t) => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-runtime-hashes-')));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  for (const changed of [
    'node',
    'helper',
    'source',
    ...(process.platform === 'darwin' ? ['omitted helper'] : []),
  ]) {
    const appRoot =
      process.platform === 'darwin'
        ? join(temporary, changed, 'CrewKite.app/Contents/Resources/app')
        : join(temporary, changed, 'application/resources/app');
    const runtime = join(appRoot, 'runtime');
    mkdirSync(join(runtime, 'bin'), { recursive: true });
    mkdirSync(join(runtime, 'apps/controller/src/providers/local'), { recursive: true });
    writeFileSync(join(runtime, 'bin', programName('node')), 'node');
    writeFileSync(join(runtime, 'bin/local-secure-input'), 'helper');
    writeFileSync(join(runtime, 'apps/controller/src/providers/local/secure-input.m'), 'source');
    writeFileSync(
      join(runtime, 'manifest.json'),
      JSON.stringify({
        version: 1,
        layout: 'installed',
        mode: 'workspace',
        node: {
          version: '24.22.0',
          platform: process.platform,
          arch: process.arch,
          sha256: hash(changed === 'node' ? 'changed' : 'node'),
        },
        localInput:
          changed === 'omitted helper'
            ? undefined
            : {
                sha256: hash(changed === 'helper' ? 'changed' : 'helper'),
                sourceHash: hash(changed === 'source' ? 'changed' : 'source'),
                target: 'darwin-arm64',
                minOS: '13.5.0',
              },
      }),
    );
    writeWindowsHost(runtime);
    const state = join(temporary, changed, 'state');
    assert.throws(
      () =>
        resolveRuntime(appRoot, {
          CREWKITE_HOME: join(state, 'home'),
          CREWKITE_PROFILE: join(state, 'profile'),
        }),
      changed === 'node' ? /Node checksum/ : /Local input identity/,
    );
    assert.equal(existsSync(state), false);
  }
});

test('installed startup refuses a newer schema before creating a desktop profile', (t) => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-runtime-schema-')));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const appRoot =
    process.platform === 'darwin'
      ? join(temporary, 'CrewKite.app/Contents/Resources/app')
      : join(temporary, 'application/resources/app');
  const runtime = join(appRoot, 'runtime');
  mkdirSync(join(runtime, 'bin'), { recursive: true });
  mkdirSync(join(runtime, 'apps/controller/src/store'), { recursive: true });
  mkdirSync(join(runtime, 'apps/controller/src/providers/local'), { recursive: true });
  mkdirSync(join(runtime, 'apps/controller/migrations'), { recursive: true });
  copyFileSync(node, join(runtime, 'bin', programName('node')));
  writeFileSync(join(runtime, 'bin/local-secure-input'), 'helper');
  writeFileSync(join(runtime, 'apps/controller/src/providers/local/secure-input.m'), 'source');
  copyFileSync(
    fileURLToPath(
      new URL('../../../controller/src/store/schema-compatibility.ts', import.meta.url),
    ),
    join(runtime, 'apps/controller/src/store/schema-compatibility.ts'),
  );
  writeFileSync(join(runtime, 'apps/controller/migrations/001-initial.sql'), '');
  // The packaged runtime holds the client package the schema check opens the database with.
  mkdirSync(join(runtime, 'node_modules/@crewkite'), { recursive: true });
  symlinkSync(
    fileURLToPath(new URL('../../../../packages/client', import.meta.url)),
    join(runtime, 'node_modules/@crewkite/client'),
    'junction',
  );
  writeFileSync(
    join(runtime, 'manifest.json'),
    JSON.stringify({
      version: 1,
      layout: 'installed',
      mode: 'workspace',
      node: {
        version: '24.22.0',
        platform: process.platform,
        arch: process.arch,
        sha256: createHash('sha256').update(readFileSync(node)).digest('hex'),
      },
      ...(process.platform === 'darwin'
        ? {
            localInput: {
              sha256: createHash('sha256').update('helper').digest('hex'),
              sourceHash: createHash('sha256').update('source').digest('hex'),
              target: 'darwin-arm64',
              minOS: '13.5.0',
            },
          }
        : {}),
    }),
  );
  writeWindowsHost(runtime);
  const home = join(temporary, 'state/home');
  const profile = join(temporary, 'state/profile');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const database = join(home, 'state.sqlite');
  const store = new DatabaseSync(database);
  store.exec('PRAGMA user_version = 999');
  store.close();
  const before = readFileSync(database);
  assert.throws(
    () => resolveRuntime(appRoot, { CREWKITE_HOME: home, CREWKITE_PROFILE: profile }),
    /needs a newer controller/,
  );
  assert.deepEqual(readFileSync(database), before);
  assert.equal(existsSync(profile), false);
  assert.equal(existsSync(`${database}-wal`), false);
  assert.equal(existsSync(`${database}-shm`), false);
  const compatible = new DatabaseSync(database);
  compatible.exec('PRAGMA user_version = 1');
  compatible.close();
  writeFileSync(join(runtime, 'apps/controller/src/main.ts'), '');
  const paths = resolveRuntime(appRoot, { CREWKITE_HOME: home, CREWKITE_PROFILE: profile });
  assert.equal(paths.home, home);
  assert.equal(paths.profile, profile);
  assert.equal(paths.controller, join(runtime, 'apps/controller/src/main.ts'));
  assert.equal(existsSync(profile), true);
});

test('a source desktop on the real controller starts apps/controller and never the demo controller', {
  skip: process.versions.node !== '24.22.0',
}, (t) => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-runtime-')));
  // The guard takes the person's home folder from the system, which follows HOME.
  const variable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const savedHome = process.env[variable];
  process.env[variable] = state;
  t.after(() => {
    if (savedHome === undefined) delete process.env[variable];
    else process.env[variable] = savedHome;
    rmSync(state, { recursive: true, force: true });
  });
  const environment = {
    CREWKITE_HOME: join(state, '.crewkite'),
    CREWKITE_PROFILE: join(state, '.crewkite-desktop'),
    CREWKITE_SOURCE_NODE: node,
    CREWKITE_SOURCE_NODE_HASH: createHash('sha256').update(readFileSync(node)).digest('hex'),
    CREWKITE_SOURCE_STATE_ROOT: state,
  };
  const paths = resolveRuntime(app, environment);
  assert.equal(paths.mode, 'workspace');
  assert.equal(paths.controller, join(paths.root, 'apps/controller/src/main.ts'));
  assert.equal(paths.home, environment.CREWKITE_HOME);
  // A home in the checkout's internal folder is refused before anything is created there.
  assert.throws(
    () =>
      resolveRuntime(app, {
        ...environment,
        CREWKITE_HOME: join(paths.root, 'internal', 'demo-home'),
      }),
    /in or around this checkout/,
  );
  // A state root that is not the person's home folder is refused.
  assert.throws(
    () => resolveRuntime(app, { ...environment, CREWKITE_SOURCE_STATE_ROOT: tmpdir() }),
    /must be your home folder/,
  );
});

test('the controller this app starts lets its window switch merging on, and no other program or start', {
  skip: process.versions.node !== '24.22.0',
}, async (t) => {
  const root = realpathSync(join(app, '../..'));
  mkdirSync(join(root, 'internal'), { recursive: true });
  const home = mkdtempSync(join(root, 'internal/window-'));
  const open = () =>
    new DesktopController({
      root,
      home,
      profile: join(home, 'profile'),
      node,
      mode: 'demo',
      controller: join(root, 'scripts/demo-controller.ts'),
    });
  let desktop = open();
  t.after(async () => {
    await desktop.close();
    rmSync(home, { recursive: true, force: true });
  });
  assert.equal(desktop.startedHere, false);
  let window = await desktop.connect();
  assert.equal(desktop.startedHere, true);
  // A second window finds this controller and did not start it.
  const other = open();
  const attached = await other.connect();
  assert.equal(other.startedHere, false);
  assert.equal((await attached.snapshot()).projects.length, 1);
  await other.close();
  assert.equal(desktop.startedHere, true);
  const script = await connectController({ ...readControllerEndpoint(home), actor: ACTOR });
  t.after(() => script.close());
  const { projects } = await script.snapshot();
  const projectId = projects[0].id;
  const command = (name: string, payload: object) =>
    CommandSchema.parse({
      protocol: 1,
      key: createCommandKey(),
      actor: ACTOR,
      command: name,
      payload,
      ...(name === 'ReadLanding' ? {} : { expectedRevision: 0 }),
    });
  // Where changes merge a scanner is needed.
  const scanner = { path: process.execPath, sha256: null };
  const merge = () =>
    command('SetLandingPolicy', {
      projectId,
      policy: { ...DEFAULT_LANDING_POLICY, level: 'merge', scanner },
      confirm: 'explicit',
    });
  const read = async () => {
    const { data } = await window.command(command('ReadLanding', { projectId }));
    assert(data?.kind === 'landing');
    return data;
  };
  assert.equal((await script.command(merge(), true)).reason, 'landing-window-only');
  const saved = await window.command(merge(), true);
  assert.equal(saved.outcome, 'applied', saved.next);
  assert.equal((await read()).unconfirmed, null);

  // Another program can start a controller too and give itself the window's part in it. The next
  // start of the app finds the rules it left, as it finds its own, and asks again.
  script.close();
  await desktop.close();
  desktop = open();
  window = await desktop.connect();
  assert.equal((await read()).policy.level, 'merge');
  assert.match((await read()).unconfirmed ?? '', /^Nothing lands here until you save these rules/);
  assert.equal((await window.command(merge(), true)).outcome, 'applied');
  assert.equal((await read()).unconfirmed, null);
});

test('the desktop attaches only to a live controller on its own schema and starts none beside another', async (t) => {
  const root = realpathSync(join(app, '../..'));
  const bundled = readdirSync(join(root, 'apps/controller/migrations')).filter((name) =>
    name.endsWith('.sql'),
  ).length;
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-handshake-')));
  const sockets: string[] = [];
  t.after(() => {
    for (const socket of sockets) rmSync(socket, { force: true });
    rmSync(state, { recursive: true, force: true });
  });
  // A start runs this empty file, which exits at once, so any start shows as a refused startup.
  const controller = join(state, 'exits.mjs');
  writeFileSync(controller, '');
  const older =
    'An older CrewKite is still running with this home. Quit it from its menu, then open CrewKite again.';
  for (const [index, row] of [
    // 0.1.0 records no schema.
    { schema: undefined, live: true, outcome: older },
    { schema: bundled - 1, live: true, outcome: older },
    {
      schema: bundled + 1,
      live: true,
      outcome: 'A newer CrewKite is running with this home. Use that version.',
    },
    { schema: bundled, live: true, outcome: 'attached' },
    // An older controller that crashed left its record and socket file, and holds nothing.
    {
      schema: undefined,
      live: false,
      outcome: 'The controller refused startup. Another process may own this home.',
    },
  ].entries()) {
    const home = join(state, `home-${index}`);
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, 'token'), 'a'.repeat(64), { mode: 0o600 });
    const socketPath = controllerSocketPlace(home);
    sockets.push(socketPath);
    const tokens: string[] = [];
    const server = createServer((socket) => {
      const decoder = new FrameDecoder();
      socket.on('error', () => {});
      socket.on('data', (bytes) => {
        for (const message of decoder.push(bytes))
          if (message.type === 'prove') {
            const mac = controllerProof('a'.repeat(64), socketPath, message.nonce);
            socket.write(encodeFrame({ type: 'proof', protocol: 1, mac }));
          } else if (message.type === 'hello') {
            tokens.push(message.token);
            socket.write(encodeFrame({ type: 'welcome', protocol: 1, cursor: '0' }));
          }
      });
    });
    if (row.live) {
      server.listen(socketPath);
      await once(server, 'listening');
    } else
      spawnSync(process.execPath, [
        '-e',
        'require("node:net").createServer().listen(process.argv[1],()=>process.exit(0))',
        socketPath,
      ]);
    // A 0.1.0 controller wrote the bare path, which publishControllerSocket no longer does.
    if (row.schema === undefined)
      writeFileSync(join(home, 'control-socket'), socketPath, { mode: 0o600 });
    else publishControllerSocket(home, socketPath, row.schema);
    const desktop = new DesktopController({
      mode: 'workspace',
      root,
      node: process.execPath,
      controller,
      home,
      profile: join(state, 'profile'),
    });
    const outcome = await desktop.connect().then(
      () => 'attached',
      (error: Error) => error.message,
    );
    await desktop.close();
    if (row.live) await new Promise((closed) => server.close(closed));
    assert.equal(outcome, row.outcome, `schema ${row.schema}, live ${row.live}`);
    // The token goes only to a controller the desktop attaches to.
    assert.equal(tokens.length, outcome === 'attached' ? 1 : 0);
  }
});

test('a launch that finds the profile in use says which CrewKite holds it', async (t) => {
  const root = realpathSync(join(app, '../..'));
  const bundled = readdirSync(join(root, 'apps/controller/migrations')).filter((name) =>
    name.endsWith('.sql'),
  ).length;
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-second-launch-')));
  const sockets: string[] = [];
  t.after(() => {
    for (const socket of sockets) rmSync(socket, { force: true });
    rmSync(state, { recursive: true, force: true });
  });
  const open = 'CrewKite is already open with this profile. Use the window that is open.';
  for (const [index, row] of [
    // 0.1.0 records no schema.
    {
      schema: undefined,
      record: true,
      outcome:
        'An older CrewKite is still running with this home. Quit it from its menu, then open CrewKite again.',
    },
    { schema: bundled, record: true, outcome: open },
    // The other app holds the profile but its controller has not written its record yet.
    { schema: undefined, record: false, outcome: open },
  ].entries()) {
    const home = join(state, `home-${index}`);
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, 'token'), 'a'.repeat(64), { mode: 0o600 });
    const socketPath = controllerSocketPlace(home);
    sockets.push(socketPath);
    const server = createServer((socket) => socket.on('error', () => {}));
    server.listen(socketPath);
    await once(server, 'listening');
    if (row.record) {
      if (row.schema === undefined)
        writeFileSync(join(home, 'control-socket'), socketPath, { mode: 0o600 });
      else publishControllerSocket(home, socketPath, row.schema);
    }
    const outcome = await secondLaunchMessage({ home, root });
    await new Promise((closed) => server.close(closed));
    assert.equal(outcome, row.outcome, `schema ${row.schema}, record ${row.record}`);
  }
});

test('the connection notice says when another program started the controller', () => {
  const connected = { kind: 'connection', state: 'connected', reconnectAvailable: false };
  assert.deepEqual(connectionNotice('connected', true), connected);
  assert.deepEqual(connectionNotice('connected', false), { ...connected, startedElsewhere: true });
  for (const state of ['connecting', 'offline'] as const)
    assert.deepEqual(connectionNotice(state, false), {
      kind: 'connection',
      state,
      reconnectAvailable: state === 'offline',
    });
});

test('the offline notice carries a reason only for the older controller refusal', () => {
  const refusal = new IncompatibleController('An older CrewKite is still running with this home.');
  assert.deepEqual(offlineNotice(refusal), {
    kind: 'connection',
    state: 'offline',
    reconnectAvailable: true,
    reason: 'An older CrewKite is still running with this home.',
  });
  assert.deepEqual(offlineNotice(new Error('The controller refused startup.')), {
    kind: 'connection',
    state: 'offline',
    reconnectAvailable: true,
  });
});
