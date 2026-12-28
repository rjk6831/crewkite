import { type ChildProcess, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { askControllerToStop, controllerInput } from '@crewkite/client/controller-stop';
import {
  giveWindowSecret,
  windowEnvironment,
  windowPipe,
} from '@crewkite/client/controller-window';
import {
  ControllerClient,
  type InstalledState,
  prepareInstalledState,
  readControllerEndpoint,
  resolveInstalledState,
  verifyRuntimeIntegrity,
} from '@crewkite/client/node';
import { openSyncNoFollow } from '@crewkite/client/private-path';
import { findWindowsHelperIn, windowsEnvironment } from '@crewkite/client/windows-host';
import type { DesktopNotice, RuntimeManifest } from '@crewkite/contracts';
import { prepareStateDirectory } from '../../../../scripts/demo-state.ts';
import { sourceDesktopState } from '../../../../scripts/desktop-state.ts';
import {
  checkEnvironment,
  checkOwner,
  spawnCheckChild as spawn,
} from '../../../controller/src/host/check-ownership.ts';
import { controllerPath } from './controller-path.ts';

export { prepareStateDirectory } from '../../../../scripts/demo-state.ts';

export const desktopActor = { id: 'desktop', kind: 'desktop' as const };
export type RuntimePaths = {
  mode: RuntimeManifest['mode'];
  root: string;
  node: string;
  controller: string;
  home: string;
  profile: string;
  installedStateRoot?: string;
};

function contained(root: string, path: string) {
  const actual = realpathSync(path);
  const part = relative(root, actual);
  if (part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error('A bundled runtime entry escapes its package.');
  return actual;
}
function readRegular(path: string, limit: number) {
  const file = openSyncNoFollow(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const state = fstatSync(file, { bigint: true });
    if (!state.isFile() || state.nlink !== 1n || state.size > BigInt(limit))
      throw new Error('The runtime entry must be a bounded regular file.');
    const bytes = Buffer.alloc(Number(state.size) + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(file, bytes, count, bytes.length - count, null);
      if (read === 0) break;
      count += read;
    }
    const after = fstatSync(file, { bigint: true });
    if (
      BigInt(count) !== state.size ||
      (['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeNs', 'ctimeNs'] as const).some(
        (key) => state[key] !== after[key],
      )
    )
      throw new Error('The runtime entry changed while reading.');
    return bytes.subarray(0, count);
  } finally {
    closeSync(file);
  }
}
export function resolveRuntime(
  appPath: string,
  environment: NodeJS.ProcessEnv = process.env,
): RuntimePaths {
  const appRoot = realpathSync(appPath);
  let home = environment.CREWKITE_HOME ?? '';
  let profile = environment.CREWKITE_PROFILE ?? '';
  const requireState = () => {
    if (!home || !profile || !isAbsolute(home) || !isAbsolute(profile) || home === profile)
      throw new Error('Choose separate absolute controller home and desktop profile paths.');
  };
  let installed: InstalledState | undefined;
  let installedPayload: string | undefined;
  let internalToCreate: string | undefined;
  let mode: RuntimeManifest['mode'] = 'demo';
  let stateRoots: string[];
  let root: string;
  let node: string;
  let expectedHash: string | undefined;
  let platform: string;
  let arch: string;
  if (existsSync(join(appRoot, 'runtime'))) {
    root = contained(appRoot, join(appRoot, 'runtime'));
    findWindowsHelperIn(root);
    stateRoots = [dirname(appRoot)];
    const verified = verifyRuntimeIntegrity(root);
    const manifest = verified.manifest;
    if (manifest.layout === 'installed') {
      const resources = dirname(appRoot);
      if (
        basename(appRoot) !== 'app' ||
        basename(resources) !== (process.platform === 'darwin' ? 'Resources' : 'resources') ||
        (process.platform === 'darwin' && basename(dirname(resources)) !== 'Contents')
      )
        throw new Error('The installed application layout is invalid.');
      installedPayload =
        process.platform === 'darwin' ? dirname(dirname(resources)) : dirname(resources);
      if (process.platform === 'darwin' && !installedPayload.endsWith('.app'))
        throw new Error('The installed application bundle is invalid.');
      if (manifest.mode === 'demo' && (!environment.CREWKITE_HOME || !environment.CREWKITE_PROFILE))
        throw new Error('An installed demo needs explicit isolated home and profile paths.');
      installed = resolveInstalledState(environment);
      home = installed.home;
      profile = installed.profile;
    } else requireState();
    mode = manifest.mode;
    node = verified.node;
    platform = manifest.node.platform;
    arch = manifest.node.arch;
  } else {
    requireState();
    root = realpathSync(resolve(appRoot, '../..'));
    findWindowsHelperIn(root);
    // `pnpm desktop` names the state root of the person's own CrewKite home and runs the real
    // controller. Its state never sits in this checkout's internal folder, which the demo uses.
    const ownState = environment.CREWKITE_SOURCE_STATE_ROOT;
    if (ownState !== undefined) {
      mode = 'workspace';
      stateRoots = [sourceDesktopState(root, ownState, home, profile).root];
    } else {
      const internal = join(root, 'internal');
      if (!existsSync(internal)) internalToCreate = internal;
      else if (lstatSync(internal).isSymbolicLink())
        throw new Error('The source internal directory cannot be a symlink.');
      stateRoots = [internalToCreate ?? realpathSync(internal)];
      const check = checkOwner();
      if (check) stateRoots.push(check.stateRoot);
      if (existsSync(join(internal, 'tools')))
        stateRoots.push(dirname(realpathSync(join(internal, 'tools'))));
    }
    if (
      appRoot !== join(root, 'apps/desktop') ||
      !environment.CREWKITE_SOURCE_NODE ||
      !/^[a-f0-9]{64}$/.test(environment.CREWKITE_SOURCE_NODE_HASH ?? '')
    )
      throw new Error('The source demo needs its explicit trusted launcher.');
    node = realpathSync(environment.CREWKITE_SOURCE_NODE);
    expectedHash = environment.CREWKITE_SOURCE_NODE_HASH ?? '';
    platform = process.platform;
    arch = process.arch;
  }
  if (platform !== process.platform || arch !== process.arch)
    throw new Error('The bundled runtime platform or architecture does not match.');
  if (
    expectedHash !== undefined &&
    createHash('sha256')
      .update(readRegular(node, 256 * 1024 * 1024))
      .digest('hex') !== expectedHash
  )
    throw new Error('The standalone Node checksum does not match.');
  const identity = execFileSync(
    node,
    [
      '--eval',
      'process.stdout.write([process.versions.node,process.platform,process.arch].join("\\n"))',
    ],
    {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 128,
      env: {},
    },
  );
  if (identity !== `24.22.0\n${platform}\n${arch}`)
    throw new Error('The standalone Node identity does not match.');
  execFileSync(
    node,
    [
      contained(root, join(root, 'apps/controller/src/store/schema-compatibility.ts')),
      join(home, 'state.sqlite'),
      contained(root, join(root, 'apps/controller/migrations')),
    ],
    { encoding: 'utf8', timeout: 5000, maxBuffer: 4096, env: {} },
  );
  if (internalToCreate) mkdirSync(internalToCreate, { mode: 0o700 });
  if (installed) prepareInstalledState(installed, installedPayload);
  const prepare = (path: string) => {
    const base = stateRoots.find((root) => path.startsWith(`${root}${sep}`));
    if (!base) throw new Error('Choose a state path inside its selected runtime directory.');
    return prepareStateDirectory(base, path);
  };
  return {
    mode,
    root,
    node,
    home: installed ? installed.home : prepare(resolve(home)),
    profile: installed ? installed.profile : prepare(resolve(profile)),
    ...(installed ? { installedStateRoot: installed.root } : {}),
    controller: contained(
      root,
      join(root, mode === 'demo' ? 'scripts/demo-controller.ts' : 'apps/controller/src/main.ts'),
    ),
  };
}

/**
 * Node opens a debugger when any program of the person sends the controller SIGUSR1, and through it
 * that program could give the window's yes to merging. The yes lives in the controller's memory.
 */
const NO_DEBUGGER = '--disable-sigusr1';

const controllerEnvironment = (given: NodeJS.ProcessEnv) =>
  process.platform === 'win32' ? windowsEnvironment(given) : given;

export class IncompatibleController extends Error {}

/** The notice for a state of the connection, which says when another program started the controller. */
export const connectionNotice = (
  state: Extract<DesktopNotice, { kind: 'connection' }>['state'],
  startedHere: boolean,
): DesktopNotice => ({
  kind: 'connection',
  state,
  reconnectAvailable: state === 'offline',
  ...(state === 'connected' && !startedHere ? { startedElsewhere: true } : {}),
});

/** The offline notice for a failed connect. Only this refusal gives a reason the person can act on. */
export const offlineNotice = (error: unknown): DesktopNotice => ({
  kind: 'connection',
  state: 'offline',
  reconnectAvailable: true,
  ...(error instanceof IncompatibleController ? { reason: error.message } : {}),
});

// The schema a controller from this runtime brings a home to: one version per bundled migration.
const bundledSchema = (root: string) =>
  readdirSync(join(root, 'apps/controller/migrations')).filter((name) =>
    /^\d{3}-[a-z0-9-]+\.sql$/.test(name),
  ).length;

// Whether a process accepts connections on the socket. Nothing is written, so no token goes out.
function listening(socketPath: string) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * The home's controller record, with a refusal when this desktop must leave that controller alone.
 * A live
 * controller on another schema reads and writes this home its own way, and its owner lock keeps a
 * second controller from starting. Only its own app can end it cleanly. A controller from before
 * this check records no schema. A record left by one that stopped names a socket nobody listens
 * on, and starting ours is safe.
 */
async function homeController(home: string, root: string) {
  const { schema, ...endpoint } = readControllerEndpoint(home);
  const bundled = bundledSchema(root);
  if (schema === bundled || !(await listening(endpoint.socketPath))) return { endpoint };
  return {
    endpoint,
    refusal:
      (schema ?? 0) < bundled
        ? 'An older CrewKite is still running with this home. Quit it from its menu, then open CrewKite again.'
        : 'A newer CrewKite is running with this home. Use that version.',
  };
}

export const ALREADY_OPEN =
  'CrewKite is already open with this profile. Use the window that is open.';
/**
 * What a launch says when another CrewKite already holds this profile. Electron's lock answers
 * only yes or no, and a running 0.1.0 cannot reply, so the controller record in the home tells an
 * older or newer app from one of this version. A home with no record yet gets the plain sentence.
 */
export async function secondLaunchMessage(paths: Pick<RuntimePaths, 'home' | 'root'>) {
  try {
    const { refusal } = await homeController(paths.home, paths.root);
    if (refusal) return refusal;
  } catch {}
  return ALREADY_OPEN;
}

/** Only a ready line from the child we started can reopen a timed out connection. */
export function waitForController(
  child: ChildProcess,
  mode: RuntimePaths['mode'],
  onLateReady?: () => void,
) {
  return new Promise<void>((resolveReady, reject) => {
    const readyLine = mode === 'demo' ? 'CREWKITE_CONTROLLER_READY' : 'Controller ready at ';
    let output = '';
    let finished = false;
    let timedOut = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error);
      else if (timedOut) onLateReady?.();
      else resolveReady();
    };
    // Give the window a way out if startup stalls. A busy machine can still finish the same
    // launch later, so keep listening for its ready line until it exits or exceeds the bound.
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('The controller did not become ready. Check its owner and home.'));
    }, 60_000);
    child.stdout?.on('data', (bytes: Buffer) => {
      if (finished) return;
      output += bytes.toString('utf8');
      if (output.length > 4096)
        finish(new Error('The controller startup output exceeded its bound.'));
      else if (
        output
          .split('\n')
          .some(
            (line) => line === readyLine || (readyLine.endsWith(' ') && line.startsWith(readyLine)),
          )
      )
        finish();
    });
    child.stderr?.on('data', () => {});
    child.once('error', () => finish(new Error('The standalone controller could not start.')));
    child.once('exit', () =>
      finish(new Error('The controller refused startup. Another process may own this home.')),
    );
  });
}

export class DesktopController {
  onLateReady?: () => void;
  /** The controller this app started ended on its own, after it had been ready. */
  onGone?: () => void;
  readonly paths: RuntimePaths;
  client: ControllerClient | null = null;
  private child: ChildProcess | null = null;
  /** What shows the controller started here that a command came through this app's window. */
  private windowSecret: string | null = null;
  private closed = false;
  private starting: Promise<ControllerClient> | null = null;
  constructor(paths: RuntimePaths) {
    this.paths = paths;
  }
  connect(): Promise<ControllerClient> {
    if (this.closed) return Promise.reject(new Error('The desktop is closing.'));
    if (this.starting) return this.starting;
    if (this.client) return this.client.connect().then(() => this.client as ControllerClient);
    this.starting = this.open().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
  private async endpoint() {
    const { endpoint, refusal } = await homeController(this.paths.home, this.paths.root);
    if (refusal) throw new IncompatibleController(refusal);
    const client = new ControllerClient({
      ...endpoint,
      actor: desktopActor,
      windowSecret: this.windowSecret,
    });
    try {
      await client.connect();
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }
  private async open() {
    let client: ControllerClient;
    try {
      client = await this.endpoint();
    } catch (error) {
      if (error instanceof IncompatibleController) throw error;
      if (this.closed) throw new Error('The desktop is closing.');
      await this.start();
      if (this.closed) throw new Error('The desktop is closing.');
      client = await this.endpoint();
    }
    if (this.closed) {
      client.close();
      throw new Error('The desktop is closing.');
    }
    this.client = client;
    return client;
  }
  private start(): Promise<void> {
    if (this.startedHere)
      return Promise.reject(new Error('The owned controller is still starting.'));
    const child = spawn(this.paths.node, [NO_DEBUGGER, this.paths.controller], {
      cwd: this.paths.root,
      env: controllerEnvironment({
        ...checkEnvironment(),
        PATH: controllerPath(process.env.PATH, process.platform),
        HOME: process.platform === 'win32' ? homedir() : process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        CODEX_HOME: process.env.CODEX_HOME,
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
        LANG: 'en_US.UTF-8',
        CREWKITE_HOME: this.paths.home,
        CREWKITE_PROFILE: this.paths.profile,
        CREWKITE_INSTALLED_STATE_ROOT: this.paths.installedStateRoot,
        ...windowEnvironment,
        CREWKITE_FIXTURE_IDENTITY:
          this.paths.mode === 'demo' && process.env.CREWKITE_FIXTURE_IDENTITY === '1'
            ? '1'
            : undefined,
      }),
      stdio: [controllerInput, 'pipe', 'pipe', windowPipe],
    });
    this.child = child;
    this.windowSecret = giveWindowSecret(child);
    console.log(`Controller PID: ${child.pid ?? 'starting'}`);
    return waitForController(child, this.paths.mode, () => {
      if (this.child === child) this.onLateReady?.();
    }).then(() => {
      const gone = () => {
        if (this.child === child && !this.closed) this.onGone?.();
      };
      if (child.exitCode !== null || child.signalCode !== null) gone();
      else child.once('exit', gone);
    });
  }
  /** Whether the controller this app started still runs. A home has one controller at a time. */
  get startedHere(): boolean {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }
  resetClient() {
    this.client?.close();
    this.client = null;
  }
  async close() {
    this.closed = true;
    this.onLateReady = undefined;
    this.onGone = undefined;
    this.client?.close();
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolveClosed) => {
      const timer = setTimeout(resolveClosed, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolveClosed();
      });
      askControllerToStop(child);
    });
  }
}
