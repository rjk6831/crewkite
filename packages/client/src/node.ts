import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve as absolute, basename, dirname, isAbsolute, join } from 'node:path';
import {
  ArtifactRangeSchema,
  type Command,
  type CommandResult,
  CommandSchema,
  CursorSchema,
  type Event,
  type ProjectPageRequest,
  ProjectPageSchema,
  type Snapshot,
  type SnapshotScope,
  TaskActivityOutputPageSchema,
  type TaskActivityRequest,
  type TaskPageRequest,
  TaskPageSchema,
  type TransportMessage,
  type WorkspaceState,
  WorkspaceStateSchema,
} from '@crewkite/contracts';
import { sealCommand } from './controller-window.ts';
import { type ConnectionState, encodeFrame, FrameDecoder } from './index.ts';

interface Options {
  socketPath: string;
  token: string;
  actor: Command['actor'];
  reconnectDelaysMs?: readonly number[];
  timeoutMs?: number;
  nextKey?: () => string;
  /** The app's secret with the controller it started. */
  windowSecret?: string | null;
}
interface Pending {
  resolve: (result: CommandResult) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Subscription {
  cursor: string;
  event: (event: Event) => void;
  resync: (snapshot: Snapshot) => void;
  workspace: boolean;
  workspaceResync?: (header: WorkspaceState) => void;
}

export function createCommandKey(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let value = (BigInt(Date.now()) << 80n) | BigInt(`0x${randomBytes(10).toString('hex')}`);
  let suffix = '';
  for (let index = 0; index < 26; index++) {
    suffix = alphabet[Number(value & 31n)] + suffix;
    value >>= 5n;
  }
  return `cmd_${suffix}`;
}

// A Unix socket path holds 104 bytes on macOS and 108 on Linux. Staying within 100 leaves room.
const SOCKET_PATH_BYTES = 100;
const SOCKET_RECORD = 'control-socket';
const mine = () => process.getuid?.();
const windows = process.platform === 'win32';

// Windows keeps every user's pipes in one list with no folder to hold them private. The name has a
// part nobody can guess before the controller starts, and the controller proves itself after it.
const PIPE = '\\\\.\\pipe\\';
const pipeSecret = randomBytes(16).toString('hex');
const pipeShape = /^\\\\\.\\pipe\\crewkite-[0-9a-f]{12}-[0-9a-f]{32}(-control)?$/;

/**
 * What a controller answers when a client asks it to prove that it holds the token. The pipe's own
 * name is part of it, so another pipe cannot pass on the real controller's answer.
 */
export function controllerProof(token: string, socketPath: string, nonce: string): string {
  return createHmac('sha256', Buffer.from(token, 'hex'))
    .update(`crewkite-controller-v1\n${socketPath}\n${nonce}`)
    .digest('hex');
}

/**
 * A short socket path for one controller home: a name from a hash of the home, in this user's own
 * directory under the temporary directory, so a deep home still binds. macOS gives a long
 * temporary directory, so a path that would still not fit goes under /tmp. The controller's
 * control socket and its thread tools socket share the directory and differ by suffix. The hash
 * covers the real path, so a home reached through a link names the same socket.
 */
export function homeSocketPath(
  home: string,
  kind: 'control' | 'thread-tools',
  temporary = tmpdir(),
): string {
  let real: string;
  try {
    real = realpathSync(home);
  } catch {
    real = absolute(home);
  }
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 12);
  if (windows)
    return `${PIPE}crewkite-${hash}-${pipeSecret}${kind === 'control' ? '-control' : ''}`;
  const name = kind === 'control' ? `${hash}-control.sock` : `${hash}.sock`;
  const directory = `crewkite-${mine() ?? 'user'}`;
  const path = join(temporary, directory, name);
  return Buffer.byteLength(path) <= SOCKET_PATH_BYTES ? path : join('/tmp', directory, name);
}

/** Where the controller of a home prefers to bind. Clients read where it did bind from the home. */
export const controllerSocketPath = (home: string, temporary = tmpdir()): string =>
  homeSocketPath(home, 'control', temporary);

const privateFolder = (path: string, uid: number | undefined) => {
  const state = lstatSync(path);
  if (!state.isDirectory() || !privateToUser(path, state, uid, 0o700))
    throw new Error(
      'The controller socket folder is not private to you. CrewKite did not connect.',
    );
};

/** Create a socket folder as this user's alone, or refuse one that is a link, not private or not theirs. */
export function ownSocketDirectory(path: string, uid = mine()): void {
  if (windows) return;
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  privateFolder(path, uid);
}

/**
 * Where the controller binds. The per-user folder when this user holds it privately. When a
 * folder of that name is a link, not private or somebody else's, a fresh private folder beside it.
 */
export function controllerSocketPlace(home: string, temporary = tmpdir()): string {
  const preferred = controllerSocketPath(home, temporary);
  if (windows) return preferred;
  try {
    ownSocketDirectory(dirname(preferred));
    return preferred;
  } catch {}
  const name = basename(preferred);
  const prefix = `crewkite-${mine() ?? 'user'}-`;
  let base = dirname(dirname(preferred));
  if (Buffer.byteLength(join(base, `${prefix}XXXXXX`, name)) > SOCKET_PATH_BYTES) base = '/tmp';
  return join(mkdtempSync(join(base, prefix)), name);
}

type SocketRecord = { socketPath: string; schema?: number };

/**
 * The controller records the socket it bound in its home, where its clients read it, with the
 * schema version its database runs. An app compares that with its own before it attaches.
 */
export function publishControllerSocket(home: string, socketPath: string, schema: number): void {
  const file = join(home, SOCKET_RECORD);
  const next = `${file}.${process.pid}`;
  const record = JSON.stringify({ socketPath, schema });
  writeFileSync(next, record, { mode: 0o600, flag: 'w' });
  moveOver(next, file);
}

// A controller from before the schema check wrote the bare socket path, so its record has no
// schema. Later ones write JSON.
function parseSocketRecord(text: string): SocketRecord {
  let record: SocketRecord | undefined = { socketPath: text };
  if (text.startsWith('{'))
    try {
      // A later controller may add fields. They are ignored, so the schema check can still say
      // which version holds the home.
      const { socketPath, schema } = JSON.parse(text);
      record =
        typeof socketPath === 'string' && Number.isSafeInteger(schema) && schema > 0
          ? { socketPath, schema }
          : undefined;
    } catch {
      record = undefined;
    }
  if (!record || !isAbsolute(record.socketPath))
    throw new Error('The controller socket record is invalid.');
  return record;
}

/** Remove the record when it still names this socket. */
export function withdrawControllerSocket(home: string, socketPath: string): void {
  const file = join(home, SOCKET_RECORD);
  try {
    if (parseSocketRecord(readFileSync(file, 'utf8')).socketPath === socketPath) unlinkSync(file);
  } catch {}
}

function readSocketRecord(home: string, uid: number | undefined): SocketRecord {
  let file: number;
  try {
    file = openSyncNoFollow(join(home, SOCKET_RECORD), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('The controller is not running.');
    throw error;
  }
  try {
    const state = fstatSync(file);
    if (
      !state.isFile() ||
      state.nlink !== 1 ||
      state.size > 512 ||
      !privateToUser(join(home, SOCKET_RECORD), state, uid, 0o600)
    )
      throw new Error('The controller socket record must be private to its owner.');
    return parseSocketRecord(readFileSync(file, 'utf8'));
  } finally {
    closeSync(file);
  }
}

/**
 * Checks a socket before the token goes to it: its folder is a real folder of this user with
 * mode 0700, and the socket is a socket of this user.
 */
export function checkControllerSocket(path: string, uid = mine()): void {
  if (windows) {
    // `ControllerClient` asks a pipe for its proof before it sends the token.
    if (!pipeShape.test(path)) throw new Error('The controller socket record is invalid.');
    return;
  }
  privateFolder(dirname(path), uid);
  let state: ReturnType<typeof lstatSync>;
  try {
    state = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('The controller socket was removed. Restart CrewKite.');
    throw error;
  }
  if (!state.isSocket() || state.uid !== uid)
    throw new Error('The controller socket is not yours. CrewKite did not connect.');
}

/** The token of a controller home, after the checks that the home and the file are private. */
export function readControllerToken(home: string, uid = mine()): string {
  const directory = lstatSync(home);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    !privateToUser(home, directory, uid, 0o700)
  )
    throw new Error('Controller home must be private to its owner.');
  const file = openSyncNoFollow(join(home, 'token'), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const state = fstatSync(file);
    if (
      !state.isFile() ||
      state.nlink !== 1 ||
      state.size > 65 ||
      !privateToUser(join(home, 'token'), state, uid, 0o600)
    )
      throw new Error('Controller token must be private to its owner.');
    const token = readFileSync(file, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Controller token is invalid.');
    return token;
  } finally {
    closeSync(file);
  }
}

/**
 * The socket the controller bound, the token for it and the schema version the controller
 * recorded, if it recorded one. The socket comes from the record in the home, so a client with
 * another temporary directory finds it, and it is checked before the token goes anywhere.
 */
export function readControllerEndpoint(
  home: string,
  uid = mine(),
): { socketPath: string; token: string; schema?: number } {
  const token = readControllerToken(home, uid);
  const { socketPath, schema } = readSocketRecord(home, uid);
  checkControllerSocket(socketPath, uid);
  return { socketPath, token, ...(schema === undefined ? {} : { schema }) };
}

export class ControllerClient {
  private readonly options: Options;
  private socket: Socket | null = null;
  private state: ConnectionState = 'connecting';
  private pending = new Map<string, Pending>();
  private subscription: Subscription | null = null;
  private listeners = new Set<(state: ConnectionState) => void>();
  private exhaustedListeners = new Set<() => void>();
  private closed = false;
  private connectedOnce = false;
  private reconnectIndex = 0;
  private reconnectExhausted = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private resyncing = false;
  private resyncRequested = false;
  private pagingUnavailable = false;

  constructor(options: Options) {
    this.options = options;
    if (!Number.isSafeInteger(options.timeoutMs ?? 5000) || (options.timeoutMs ?? 5000) < 1)
      throw new Error('Connection timeout must be positive.');
    if (
      (options.reconnectDelaysMs ?? []).some(
        (value) => !Number.isSafeInteger(value) || value < 0 || value > 30_000,
      )
    )
      throw new Error('Reconnect delays must be bounded.');
  }

  private connectionState(state: ConnectionState) {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  onConnection(listener: (state: ConnectionState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  onReconnectExhausted(listener: () => void): () => void {
    this.exhaustedListeners.add(listener);
    if (this.reconnectExhausted) listener();
    return () => this.exhaustedListeners.delete(listener);
  }

  connect(): Promise<void> {
    if (this.socket) return Promise.reject(new Error('Client already has a connection.'));
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectIndex = 0;
    this.reconnectExhausted = false;
    return this.open();
  }

  private async open(): Promise<void> {
    if (this.closed) throw new Error('Client is closed.');
    if (this.socket) throw new Error('Client already has a connection.');
    this.connectionState('connecting');
    return new Promise<void>((resolve, reject) => {
      const decoder = new FrameDecoder();
      const socket = createConnection(this.options.socketPath);
      this.socket = socket;
      let welcomed = false;
      let settled = false;
      const fail = (message: string) => {
        if (!settled) {
          settled = true;
          reject(new Error(message));
        }
        socket.destroy();
      };
      socket.setTimeout(this.options.timeoutMs ?? 5000, () =>
        fail('Controller handshake timed out.'),
      );
      const hello = () => {
        try {
          socket.write(
            encodeFrame({
              type: 'hello',
              protocol: 1,
              token: this.options.token,
              actor: this.options.actor,
            }),
          );
        } catch {
          fail('Controller authentication frame is invalid.');
        }
      };
      let nonce = this.options.socketPath.startsWith(PIPE) ? randomBytes(32).toString('hex') : null;
      socket.once('connect', () => {
        if (nonce === null) hello();
        else socket.write(encodeFrame({ type: 'prove', protocol: 1, nonce }));
      });
      socket.on('data', (chunk) => {
        if (this.socket !== socket) return;
        try {
          for (const message of decoder.push(chunk)) {
            if (nonce !== null) {
              const { token, socketPath } = this.options;
              if (
                message.type !== 'proof' ||
                !timingSafeEqual(
                  Buffer.from(message.mac),
                  Buffer.from(controllerProof(token, socketPath, nonce)),
                )
              ) {
                fail('The controller did not prove its identity. CrewKite did not connect.');
                return;
              }
              nonce = null;
              hello();
              continue;
            }
            if (!welcomed) {
              if (message.type === 'error') {
                this.closed = true;
                fail(`Controller rejected the handshake: ${message.reason}.`);
                return;
              }
              if (message.type !== 'welcome') throw new Error('Expected controller welcome.');
              welcomed = true;
              this.connectedOnce = true;
              this.reconnectExhausted = false;
              if (!this.subscription) this.reconnectIndex = 0;
              socket.setTimeout(0);
              settled = true;
              this.connectionState('connected');
              resolve();
              if (this.subscription) void this.resynchronize(false);
            } else this.receive(message);
          }
        } catch {
          fail('Controller sent an invalid frame.');
        }
      });
      socket.on('error', () => fail('Controller connection failed.'));
      socket.once('close', () => {
        if (!settled) {
          settled = true;
          reject(new Error('Controller disconnected during handshake.'));
        }
        if (this.socket !== socket) return;
        this.socket = null;
        this.connectionState('offline');
        this.resyncing = false;
        for (const [key, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.resolve({
            outcome: 'outcome-unknown',
            reason: 'connection-lost',
            next: 'Read a fresh snapshot and retry the same command key if needed.',
          });
          this.pending.delete(key);
        }
        this.scheduleReconnect();
      });
    });
  }

  private scheduleReconnect() {
    if (this.closed || !this.connectedOnce || this.socket) return;
    const delays = this.options.reconnectDelaysMs ?? [
      250, 500, 1000, 2000, 5000, 10000, 20000, 30000,
    ];
    const delay = delays[this.reconnectIndex++];
    if (delay === undefined) {
      this.reconnectExhausted = true;
      for (const listener of this.exhaustedListeners) listener();
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.open().catch(() => {});
    }, delay);
  }

  private receive(message: TransportMessage) {
    if (message.type === 'result' || message.type === 'snapshot') {
      const pending = this.pending.get(message.key);
      if (!pending) return;
      this.pending.delete(message.key);
      clearTimeout(pending.timer);
      pending.resolve(
        message.type === 'result'
          ? message.result
          : { outcome: 'applied', data: { kind: 'snapshot', snapshot: message.snapshot } },
      );
    } else if (message.type === 'event' && this.subscription) {
      const subscription = this.subscription;
      if (BigInt(message.event.cursor) <= BigInt(subscription.cursor)) return;
      subscription.event(message.event);
      subscription.cursor = message.event.cursor;
    } else if (message.type === 'resync' && this.subscription) {
      this.resyncRequested = true;
      void this.resynchronize();
    } else if (message.type === 'error') {
      this.socket?.destroy();
    }
  }

  /** `fromWindow` marks a command that the person gave in the app's window just now. */
  command(input: Command, fromWindow = false): Promise<CommandResult> {
    const command = CommandSchema.parse(input);
    if (this.closed || this.state !== 'connected' || !this.socket)
      return Promise.reject(new Error('Controller is offline.'));
    if (this.pending.has(command.key))
      return Promise.reject(new Error('Command key is already pending.'));
    if (this.pending.size >= 128)
      return Promise.reject(new Error('Too many commands are pending.'));
    const socket = this.socket;
    const seal = fromWindow ? sealCommand(this.options.windowSecret, command) : undefined;
    const frame = encodeFrame({ type: 'command', command, ...(seal ? { seal } : {}) });
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(command.key);
          resolve({
            outcome: 'outcome-unknown',
            reason: 'response-timeout',
            next: 'Read a fresh snapshot and retry the same command key if needed.',
          });
        },
        this.options.timeoutMs ??
          (command.command === 'PrepareProjectCommand'
            ? 65000
            : command.command === 'StartProjectCommand'
              ? 86410000
              : // A merge check and a merge proposal fetch the pull request's base first.
                [
                    'ReadGitHub',
                    'PushChatBranch',
                    'OpenChatPullRequest',
                    'ReadChatBranchStatus',
                    'CheckChatMerge',
                    'ProposeRemoteEffect',
                  ].includes(command.command)
                ? 125000
                : command.command === 'StopProjectOperation'
                  ? 10000
                  : command.command === 'StartRun'
                    ? 40000
                    : command.command === 'InstallGoogleAcp'
                      ? 200000
                      : command.command === 'StopGoogleAcpInstall'
                        ? 15000
                        : ['RefreshAnthropicUsage', 'StopAnthropicUsage'].includes(command.command)
                          ? 40000
                          : // A connection's proof runs its client's 30 s read.
                            command.command === 'CheckNativeConnection' ||
                              command.command === 'ProveConnection' ||
                              command.command === 'SupplyGoogleApiKey'
                            ? 35000
                            : // A setup step can first wait up to 20 s for a quota read, then
                              // runs to its own deadline: 300 s for the browser sign-in, 30 s
                              // to initialize and 20 s to discover. Refresh models can wait up
                              // to 25 s for a model read CrewKite started itself. That read
                              // moves the setup, so the press is then answered at once.
                              command.command === 'AuthenticateGoogleAcp'
                              ? 330000
                              : command.command === 'InitializeGoogleAcp'
                                ? 55000
                                : command.command === 'DiscoverGoogleAcp' ||
                                    command.command === 'RefreshGoogleAcpModels'
                                  ? 45000
                                  : // A draft runs one model turn with a three-minute deadline.
                                    command.command === 'DraftDesignSystem' ||
                                      command.command === 'DraftRecipeFromDescription'
                                    ? 200000
                                    : // A remote write, its reconcile, a review comment read
                                      // and a merge readiness read run gh like a GitHub read.
                                      [
                                          'ConfirmRemoteEffect',
                                          'ReconcileRemoteEffect',
                                          'ReadReviewComments',
                                          'ReadMergeReadiness',
                                          'UndoLanding',
                                          'ReadLandingRecord',
                                        ].includes(command.command)
                                      ? 125000
                                      : // A check reads up to 16 MiB of style files.
                                        command.command === 'RunDesignCheck'
                                        ? 65000
                                        : [
                                              // These attack the sandbox first, which can take ten
                                              // seconds on a busy computer.
                                              'SetAway',
                                              'SetLandingPolicy',
                                              'ResumeLanding',
                                              'ObserveUsage',
                                              'RefreshChatModels',
                                              'CheckProviderClient',
                                              'StopGoogleAcpSetup',
                                            ].includes(command.command)
                                          ? 30000
                                          : command.command === 'PrepareCandidateEvaluation' &&
                                              command.payload.checkRecipeId === 'crewkite-verify-v1'
                                            ? 65000
                                            : // A Local command can start a model read, which the
                                              // controller gives 20 s.
                                              [
                                                  'ConfigureLocal',
                                                  'BeginLocalConnectionInput',
                                                  'CancelLocalConnectionInput',
                                                  'DisconnectLocal',
                                                  'RefreshLocalModels',
                                                  'SelectLocalModel',
                                                ].includes(command.command)
                                              ? 20000
                                              : // A dependency copy answers when it is done,
                                                // within its own ten-minute deadline.
                                                command.command === 'PrepareDependencies'
                                                ? 630000
                                                : // Grok's Connect runs its client for up to 30 s.
                                                  command.command === 'ConnectXai'
                                                  ? 35000
                                                  : 5000),
      );
      this.pending.set(command.key, { resolve, timer });
      socket.write(frame);
    });
  }

  private read(
    command:
      | 'GetSnapshot'
      | 'Subscribe'
      | 'GetWorkspaceState'
      | 'GetProjectPage'
      | 'GetTaskPage'
      | 'GetArtifactRange'
      | 'GetTaskActivityPage',
    payload: Record<string, unknown>,
  ): Promise<CommandResult> {
    return this.command(
      CommandSchema.parse({
        protocol: 1,
        key: (this.options.nextKey ?? createCommandKey)(),
        actor: this.options.actor,
        command,
        payload,
      }),
    );
  }

  async snapshot(scope?: SnapshotScope): Promise<Snapshot> {
    const result = await this.read('GetSnapshot', scope ?? {});
    if (
      (result.outcome !== 'applied' && result.outcome !== 'already-applied') ||
      result.data?.kind !== 'snapshot'
    )
      throw new Error(`Snapshot unavailable: ${result.reason ?? result.outcome}.`);
    return result.data.snapshot;
  }

  private workspaceFailure(result: CommandResult): Error {
    if (result.outcome === 'unsupported') {
      this.pagingUnavailable = true;
      return new Error(
        'Workspace paging is unavailable with this controller. Use the matching controller package.',
      );
    }
    return new Error(`Workspace read unavailable: ${result.reason ?? result.outcome}.`);
  }

  async workspaceState() {
    const result = await this.read('GetWorkspaceState', {});
    if (result.outcome !== 'applied' || result.data?.kind !== 'workspace-state')
      throw this.workspaceFailure(result);
    return WorkspaceStateSchema.parse(result.data);
  }

  async projectPage(input: ProjectPageRequest) {
    const result = await this.read('GetProjectPage', input);
    if (result.outcome !== 'applied' || result.data?.kind !== 'project-page')
      throw this.workspaceFailure(result);
    return ProjectPageSchema.parse(result.data);
  }

  async taskPage(input: TaskPageRequest) {
    const result = await this.read('GetTaskPage', input);
    if (result.outcome !== 'applied' || result.data?.kind !== 'task-page')
      throw this.workspaceFailure(result);
    return TaskPageSchema.parse(result.data);
  }

  async artifactRange(input: { artifactId: string; offset: number; limit: number }) {
    const result = await this.read('GetArtifactRange', input);
    if (result.outcome !== 'applied' || result.data?.kind !== 'artifact-range')
      throw new Error(`Artifact read unavailable: ${result.reason ?? result.outcome}.`);
    const range = ArtifactRangeSchema.parse(result.data);
    if (
      range.artifact.id !== input.artifactId ||
      range.offset !== input.offset ||
      Buffer.from(range.content, 'base64').length > input.limit
    )
      throw new Error('Artifact range binding failed.');
    return range;
  }

  async taskActivityPage(input: TaskActivityRequest) {
    const result = await this.read('GetTaskActivityPage', input);
    if (result.outcome !== 'applied' || result.data?.kind !== 'task-activity-page')
      throw new Error(`Activity read unavailable: ${result.reason ?? result.outcome}.`);
    const page = TaskActivityOutputPageSchema.parse(result.data);
    if (
      page.taskId !== input.taskId ||
      page.entries.some(
        (entry) =>
          input.beforeCursor !== undefined &&
          BigInt(entry.kind === 'event' ? entry.event.cursor : entry.cursor) >=
            BigInt(input.beforeCursor),
      )
    )
      throw new Error('Activity page binding failed.');
    return page;
  }

  async subscribe(
    after: string,
    event: Subscription['event'],
    resync: Subscription['resync'] = () => {},
    options?: { resync: 'workspace'; onResync?: (header: WorkspaceState) => void },
  ): Promise<() => void> {
    if (this.subscription) throw new Error('This client already has a subscription.');
    const subscription = {
      cursor: CursorSchema.parse(after),
      event,
      resync,
      workspace: options?.resync === 'workspace',
      workspaceResync: options?.onResync,
    };
    this.subscription = subscription;
    try {
      const result = await this.read('Subscribe', { after });
      if (result.outcome !== 'applied' && result.outcome !== 'already-applied')
        throw new Error('Controller subscription failed.');
    } catch (error) {
      if (this.subscription === subscription) this.subscription = null;
      throw error;
    }
    return () => {
      if (this.subscription === subscription) this.subscription = null;
    };
  }

  private async resynchronize(freshSnapshot = true) {
    if (this.resyncing || !this.subscription) return;
    this.resyncing = true;
    const subscription = this.subscription;
    try {
      if (freshSnapshot) {
        this.resyncRequested = false;
        if (subscription.workspace) {
          const header = await this.workspaceState();
          if (this.subscription !== subscription) return;
          subscription.cursor = header.cursor;
          subscription.workspaceResync?.(header);
        } else {
          const snapshot = await this.snapshot();
          if (this.subscription !== subscription) return;
          subscription.resync(snapshot);
          subscription.cursor = snapshot.cursor;
        }
      }
      const result = await this.read('Subscribe', { after: subscription.cursor });
      if (result.outcome !== 'applied' && result.outcome !== 'already-applied')
        throw new Error('Controller subscription failed.');
      this.reconnectIndex = 0;
    } catch {
      if (subscription.workspace && this.pagingUnavailable) {
        this.closed = true;
        this.reconnectExhausted = true;
        for (const listener of this.exhaustedListeners) listener();
      }
      this.socket?.destroy();
    } finally {
      this.resyncing = false;
      if (this.resyncRequested && this.state === 'connected') void this.resynchronize();
    }
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
  }
}

export async function connectController(options: Options): Promise<ControllerClient> {
  const client = new ControllerClient(options);
  await client.connect();
  return client;
}

export { writeDiagnosticsFolder } from './diagnostics.ts';
export {
  type InstalledState,
  prepareInstalledState,
  preparePrivateStateDirectory,
  resolveInstalledState,
} from './installed-state.ts';

import { moveOver, openSyncNoFollow, privateToUser } from './private-path.ts';

export { transferArtifact } from './output.ts';
export { verifyRuntimeIntegrity } from './runtime-integrity.ts';
export { replaceFile } from './whole-file.ts';
