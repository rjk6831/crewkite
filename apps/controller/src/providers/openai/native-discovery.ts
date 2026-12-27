import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { stripVTControlCharacters } from 'node:util';
import { preparePrivateStateDirectory, resolveInstalledState } from '@crewkite/client/node';
import { changedOnlyByUser, privateToUser } from '@crewkite/client/private-path';
import { CLOSE_GRACE_MS, groupAbsent, signalGroup, spawn } from '../../host/process-group.ts';
import type { Schedule } from '../../host/worker.ts';
import { assertSchemaCompatibility } from '../../store/schema-compatibility.ts';
import { fileDigestSync } from '../file-digest.ts';
import {
  type DiscoveryEnvelope,
  type DiscoveryMetadata,
  type DiscoveryRequest,
  OpenAiDiscovery,
  type RefusedEnvelope,
} from './discovery.ts';
import { configArguments, folderTrust, launchArguments, launchSettings } from './protocol.ts';

export type NativeLaunch = {
  executable: string;
  sha256: string;
  directory: string;
  repositoryRoot: string;
  environment: NodeJS.ProcessEnv;
};
export type NativePhase = Readonly<{
  sequence: number;
  kind: 'effective-features' | 'metadata-preparation' | 'app-server-task';
}>;
export type NativeLifecycle = {
  beforePhase: (phase: NativePhase) => void;
  owned: (phase: NativePhase, group: number) => void;
  quiescent: (phase: NativePhase, group: number) => void;
};
function synchronous(result: unknown) {
  if (result instanceof Promise) {
    void result.catch(() => {});
    throw new Error('Native lifecycle callbacks must finish synchronously.');
  }
}
type NativeEnvelope = DiscoveryEnvelope | 'notification' | 'request';
type NativeRequest =
  | DiscoveryRequest
  | 'thread/start'
  | 'turn/start'
  | 'turn/completed'
  | 'account/login/start'
  | 'account/logout';
type Outcome<T = DiscoveryMetadata> = {
  metadata: T | null;
  reason: 'stopped' | 'deadline' | 'launch' | 'protocol' | 'output-limit' | 'ownership' | null;
  quiescent: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  lastRequest: NativeRequest;
  lastEnvelope: NativeEnvelope;
  refusedEnvelope: RefusedEnvelope | null;
  notifications: number;
  stdoutBytes: number;
  stderrBytes: number;
  /** The last lines the client wrote to stderr, oldest first. */
  stderr: readonly string[];
};

/**
 * The last 4 KiB a client wrote to stderr. A client that exits before it answers says why there,
 * and nowhere else. Only the tail is kept, and only in memory.
 */
export class StderrTail {
  private bytes = Buffer.alloc(0);
  private cut = false;

  push(chunk: Buffer) {
    const joined = Buffer.concat([this.bytes, chunk]);
    this.cut ||= joined.length > 4096;
    this.bytes = joined.subarray(Math.max(0, joined.length - 4096));
  }

  /** Non-empty lines without terminal escapes. A line the window cut at its front is dropped. */
  lines(): string[] {
    const lines = stripVTControlCharacters(this.bytes.toString('utf8')).split(/\r?\n/);
    if (this.cut) lines.shift();
    return lines.map((line) => line.trimEnd()).filter(Boolean);
  }
}
export type NativeTranscript<T> = {
  next: () => Uint8Array | null;
  push: (bytes: Uint8Array) => void;
  finish: () => T;
  readonly complete: boolean;
  readonly pendingRequest: NativeRequest;
  readonly submitted?: boolean;
  interrupt?: () => Uint8Array | null;
  readonly lastEnvelope: NativeEnvelope;
  readonly refusedEnvelope: RefusedEnvelope | null;
  readonly notifications: number;
  /** Stdout and stderr bytes the process may write. One MiB when absent. */
  readonly outputLimit?: number;
};
type Spawn = (
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    detached: true;
    stdio: ['pipe', 'pipe', 'pipe'];
  },
) => ChildProcessWithoutNullStreams;

function childDirectory(root: string, name: string) {
  const path = join(root, name);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !privateToUser(path, stat))
    throw new Error('Discovery storage must be a contained directory.');
  const contained = relative(root, realpathSync(path));
  if (contained.startsWith('..') || isAbsolute(contained))
    throw new Error('Discovery storage escapes its directory.');
  return path;
}

// Discovery keeps the read-only sandbox mode and its own approval policy, which its config/read
// check expects literally (discovery.ts).
const discoverySettings = (directory: string) =>
  launchSettings(directory, {
    approvalPolicy: 'on-request',
    sandboxMode: 'read-only',
    subagents: false,
  });

function mcpOverrides(disabledMcpServers: readonly string[]) {
  // The native override parser splits dots without interpreting quoted key segments.
  if (
    disabledMcpServers.length > 128 ||
    disabledMcpServers.some((name) => !/^[A-Za-z0-9_-]{1,200}$/.test(name))
  )
    throw new Error('MCP override identifiers cannot be represented safely.');
  return disabledMcpServers.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]);
}

/** Run-local settings do not change the existing native authentication location. */
export function nativeDiscoveryArguments(
  directory: string,
  disabledMcpServers: readonly string[] = [],
  folder?: string,
): string[] {
  return launchArguments(
    { ...discoverySettings(directory), ...(folder ? folderTrust(folder) : {}) },
    mcpOverrides(disabledMcpServers),
  );
}

/** The client's private subtree inside the selected state root. */
export const CODEX_HOME_PATH = 'providers/openai/codex-home';
export const CODEX_PROFILES_PATH = 'providers/openai/codex-profiles';

/**
 * CrewKite's own Codex home. Codex keeps its sign-in, config and saved threads there, so nothing
 * CrewKite runs reads the person's ~/.codex or shows in their own Codex app. Installed builds
 * keep this beside the controller home; source and directory builds keep it inside that home.
 */
export function crewKiteCodexHome(source: NodeJS.ProcessEnv): string {
  const profile = source.CREWKITE_CODEX_PROFILE;
  if (profile === undefined) return join(providerStateRoot(source), CODEX_HOME_PATH);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(profile)) throw new Error('A Codex profile is a short id.');
  // An API key login replaces the sign-in in its home, so each API connection keeps its own and
  // the subscription sign-in in the default home stays as it was.
  return join(providerStateRoot(source), CODEX_PROFILES_PATH, profile);
}

export function providerStateRoot(source: NodeJS.ProcessEnv): string {
  if (source.CREWKITE_INSTALLED_STATE_ROOT !== undefined) {
    const state = resolveInstalledState(source);
    if (source.CREWKITE_INSTALLED_STATE_ROOT !== state.root)
      throw new Error('The installed provider state root does not match its workspace.');
    return state.root;
  }
  const home = source.CREWKITE_HOME ?? (source.HOME ? join(source.HOME, '.crewkite') : undefined);
  if (!home || !isAbsolute(home)) throw new Error('Discovery requires the CrewKite home.');
  return home;
}

/**
 * The one place the client's environment is built, for discovery, tasks, sign-in and chat turns.
 * CODEX_HOME is always CrewKite's own. A CODEX_HOME the person set is never passed on.
 */
export function nativeDiscoveryEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    LANG: 'C',
    CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1',
  };
  for (const key of [
    'HOME',
    'CREWKITE_HOME',
    'CREWKITE_PROFILE',
    'CREWKITE_INSTALLED_STATE_ROOT',
    'CREWKITE_CODEX_PROFILE',
    'PATH',
    'TMPDIR',
    'USER',
    'LOGNAME',
    'SHELL',
    'GIT_CEILING_DIRECTORIES',
  ])
    if (source[key] !== undefined) environment[key] = source[key];
  if (!environment.HOME || !isAbsolute(environment.HOME))
    throw new Error('Discovery requires the existing absolute native home.');
  environment.CODEX_HOME = crewKiteCodexHome(environment);
  return environment;
}

/**
 * Codex refuses a CODEX_HOME that does not exist. It holds the sign-in, so it is private to the
 * person, and a symlink or a folder someone else owns is refused.
 */
export function prepareCodexHome(environment: NodeJS.ProcessEnv) {
  const home = environment.CODEX_HOME;
  if (!home || home !== crewKiteCodexHome(environment))
    throw new Error("Codex needs CrewKite's own home.");
  const root = providerStateRoot(environment);
  const controllerHome =
    environment.CREWKITE_INSTALLED_STATE_ROOT !== undefined
      ? resolveInstalledState(environment).home
      : root;
  assertSchemaCompatibility(join(controllerHome, 'state.sqlite'));
  return preparePrivateStateDirectory(root, home);
}

/** Metadata completion requires closed streams and absence of the owned process group. */
function startTranscript<T>(
  launch: NativeLaunch,
  options: {
    timeoutMs: number;
    now?: () => number;
    schedule?: Schedule;
    spawn?: Spawn;
    arguments: (directory: string) => string[];
    reader: NativeTranscript<T>;
    closeInput?: boolean;
    task?: boolean;
    deadline?: number;
    onSubmitted?: () => void;
    onGroup?: (group: number) => void;
    onQuiescent?: (group: number) => void;
  },
): { group: number; result: Promise<Outcome<T>>; stop: () => void } {
  const now = options.now ?? (() => performance.now());
  const started = now();
  const deadline = options.deadline ?? started + options.timeoutMs;
  const schedule: Schedule =
    options.schedule ??
    ((work, milliseconds) => {
      const timer = setTimeout(work, milliseconds);
      return () => clearTimeout(timer);
    });
  if (!isAbsolute(launch.executable) || !/^[a-f0-9]{64}$/.test(launch.sha256))
    throw new Error('Discovery requires an exact executable identity.');
  const executable = realpathSync(launch.executable);
  if (!lstatSync(executable).isFile())
    throw new Error('Discovery executable must be a regular file.');
  if (fileDigestSync(executable) !== launch.sha256)
    throw new Error('Discovery executable identity changed.');
  if (!isAbsolute(launch.directory) || !isAbsolute(launch.repositoryRoot))
    throw new Error('Discovery requires absolute repository and run directories.');
  const repository = realpathSync(launch.repositoryRoot);
  const repositoryStat = lstatSync(launch.repositoryRoot);
  if (
    !repositoryStat.isDirectory() ||
    repositoryStat.isSymbolicLink() ||
    !changedOnlyByUser(launch.repositoryRoot, repositoryStat)
  )
    throw new Error('Discovery requires an owned repository without shared write access.');
  const directory = resolve(launch.directory);
  const contained = relative(repository, directory);
  if (!contained || contained.startsWith('..') || isAbsolute(contained))
    throw new Error('Discovery storage must stay within the repository.');
  let current = repository;
  for (const part of contained.split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      !(current === directory ? privateToUser : changedOnlyByUser)(current, stat)
    )
      throw new Error('Discovery requires owned private storage without symlink parents.');
  }
  const reader = options.reader;
  if (options.task && now() >= deadline - 2000)
    throw new Error('Native task deadline elapsed before launch.');
  const env = nativeDiscoveryEnvironment(launch.environment);
  prepareCodexHome(env);
  childDirectory(directory, 'logs');
  childDirectory(directory, 'sqlite');
  const child = (options.spawn ?? spawn)(executable, options.arguments(directory), {
    cwd: directory,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const group = child.pid ?? 0;
  let metadata: T | null = null;
  let reason: Outcome['reason'] = null;
  let closed = false;
  let finished = false;
  let received = 0;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stderr = new StderrTail();
  let stopping = false;
  let owned = false;
  let killedAt: number | undefined;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  const cancellations: Array<() => void> = [];
  let finish!: (outcome: Outcome<T>) => void;
  const result = new Promise<Outcome<T>>((resolve) => {
    finish = resolve;
  });
  const settle = (quiescent: boolean) => {
    if (finished) return;
    const settledAt = now();
    if (!Number.isFinite(settledAt) || settledAt >= deadline) reason ??= 'deadline';
    finished = true;
    for (const cancel of cancellations) cancel();
    if (quiescent) {
      try {
        options.onQuiescent?.(group);
      } catch {
        reason ??= 'protocol';
      }
    }
    finish({
      metadata: quiescent && reason === null ? metadata : null,
      reason: quiescent ? reason : 'ownership',
      quiescent,
      exitCode,
      signal: exitSignal,
      lastRequest: reader.pendingRequest,
      lastEnvelope: reader.lastEnvelope,
      refusedEnvelope: reader.refusedEnvelope,
      notifications: reader.notifications,
      stdoutBytes,
      stderrBytes,
      stderr: stderr.lines(),
    });
  };
  const absent = () => group === 0 || groupAbsent(group);
  const signal = (value: NodeJS.Signals) => {
    if (!Number.isSafeInteger(group) || group <= 0 || groupAbsent(group)) return;
    try {
      signalGroup(group, value);
    } catch {
      // Only an observed absent group proves that a failed signal needs no further action.
    }
  };
  const settleAtCutoff = () => {
    // An exited group can precede delivery of its final stream-close event.
    if (group > 0 && !closed && absent())
      cancellations.push(schedule(() => settle(closed && absent()), CLOSE_GRACE_MS));
    else settle(closed && absent());
  };
  const sawEnd = () => {
    if (closed) return true;
    // Node reports the close only once this turn is over. Both streams have already ended here
    // when no program holds them any more.
    if (!child.stdout.readableEnded || !child.stderr.readableEnded) return false;
    exitCode = child.exitCode;
    exitSignal = child.signalCode;
    return true;
  };
  const lastLook = (look: () => void) => {
    if (finished) return;
    // A program that ends this late gives no result, even when its answer was complete.
    reason ??= 'deadline';
    // The loop can be held here too, so an end that waits is read before this decides. The turn
    // proves nothing: an absent group and closed streams are still needed.
    setImmediate(() => {
      if (!finished) look();
    });
  };
  const cutoff = () => {
    if (finished) return;
    if (absent()) return settleAtCutoff();
    // Timers run before the poll phase that reaps children. When synchronous work holds the
    // loop past the cutoff, KILL and this check run in one pass, microseconds apart, and an
    // owned task's deferred TERM runs with them. Node runs one timer list per duration at a
    // time, so an older 2000 ms list can even reach this check before the 1000 ms kill.
    // Deciding after one poll phase lets that kill go out and the child be reaped. A group
    // still present then gets a full second from its kill, still inside a task's deadline.
    setImmediate(() => {
      if (finished) return;
      if (absent()) return settleAtCutoff();
      const late = killedAt === undefined ? 0 : killedAt + 1000 - now();
      const wait = options.task ? Math.min(late, deadline - now()) : late;
      if (wait > 0) cancellations.push(schedule(() => lastLook(settleAtCutoff), wait));
      // No time is left, so this look gets its turn and no wait after it.
      else lastLook(() => settle(sawEnd() && absent()));
    });
  };
  const stop = (failure: Outcome['reason']) => {
    if (finished) return;
    reason ??= failure;
    if (stopping) return;
    stopping = true;
    if (options.task && owned) {
      try {
        const interrupt = reader.interrupt?.();
        if (interrupt) child.stdin.write(interrupt);
      } catch {
        // Owned termination still runs if the protocol can no longer accept an interrupt.
      }
      cancellations.push(
        schedule(
          () => {
            child.stdin.end();
            signal('SIGTERM');
          },
          Math.max(0, Math.min(250, deadline - now())),
        ),
      );
    } else {
      child.stdin.end();
    }
    if (closed && absent()) return settle(true);
    if (!options.task || !owned) signal('SIGTERM');
    cancellations.push(
      schedule(
        () => {
          killedAt = now();
          signal('SIGKILL');
        },
        options.task ? Math.max(0, Math.min(1000, deadline - now())) : 1000,
      ),
    );
    cancellations.push(
      schedule(cutoff, options.task ? Math.max(0, Math.min(2000, deadline - now())) : 2000),
    );
  };
  let submissionReported = false;
  const canWrite = () => {
    if (finished || stopping || closed) return false;
    const checkedAt = now();
    if (!Number.isFinite(checkedAt) || checkedAt >= deadline - (options.task ? 2000 : 0)) {
      stop('deadline');
      return false;
    }
    return true;
  };
  const advance = () => {
    try {
      if (!canWrite()) return;
      const request = reader.next();
      if (request) {
        if (!canWrite()) return;
        if (reader.submitted && !submissionReported) {
          submissionReported = true;
          synchronous(options.onSubmitted?.());
        }
        if (!canWrite()) return;
        child.stdin.write(request);
      }
      if (reader.complete) {
        metadata = reader.finish();
        child.stdin.end();
        cancellations.push(schedule(() => stop(null), 250));
      }
    } catch {
      stop('protocol');
    }
  };
  child.stdin.on('error', () => stop('protocol'));
  child.on('error', () => stop('launch'));
  child.stdout.on('data', (bytes: Buffer) => {
    stdoutBytes += bytes.length;
    received += bytes.length;
    if (received > (reader.outputLimit ?? 1_048_576)) return stop('output-limit');
    if (finished || (stopping && reason !== null)) return;
    try {
      reader.push(bytes);
      advance();
    } catch {
      stop('protocol');
    }
  });
  child.stderr.on('data', (bytes: Buffer) => {
    stderrBytes += bytes.length;
    stderr.push(bytes);
    received += bytes.length;
    if (received > (reader.outputLimit ?? 1_048_576)) stop('output-limit');
  });
  child.stdout.once('end', () => {
    // A completed response can still be followed by an incomplete frame before EOF.
    if (finished || reason !== null) return;
    try {
      metadata = reader.finish();
    } catch {
      stop('protocol');
    }
  });
  child.once('close', (code, signal) => {
    exitCode = code;
    exitSignal = signal;
    closed = true;
    if (code !== 0 && !reason && !stopping) reason = 'protocol';
    if (!metadata && !reason) reason = 'protocol';
    if (absent()) settle(true);
    else stop(reason);
  });
  cancellations.push(
    schedule(
      () => stop('deadline'),
      options.task
        ? Math.max(0, deadline - now() - 2000)
        : Math.max(0, options.timeoutMs - (now() - started)),
    ),
  );
  try {
    options.onGroup?.(group);
    owned = true;
    advance();
    if (options.closeInput) child.stdin.end();
  } catch {
    // Ownership must persist before input. The installed handlers still own failed cleanup.
    stop('protocol');
  }
  return { group, result, stop: () => stop('stopped') };
}

const disabledFeatures = ['plugins', 'remote_plugin', 'apps', 'hooks', 'multi_agent'] as const;
type DisabledFeatures = Record<(typeof disabledFeatures)[number], false>;

class FeatureList implements NativeTranscript<DisabledFeatures> {
  private bytes = Buffer.alloc(0);
  readonly complete = false;
  readonly pendingRequest = 'features-list' as const;
  readonly lastEnvelope = null;
  readonly refusedEnvelope = null;
  readonly notifications = 0;
  next() {
    return null;
  }
  push(bytes: Uint8Array) {
    if (this.bytes.length + bytes.length > 65_536)
      throw new Error('Feature output exceeds its bound.');
    this.bytes = Buffer.concat([this.bytes, bytes]);
  }
  finish(): DisabledFeatures {
    const values = new Map<string, boolean>();
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(this.bytes).split('\n');
    if (lines.pop() !== '' || lines.length > 512) throw new Error('Feature output is incomplete.');
    for (const line of lines) {
      // Only the five disabled features are acted on. The maturity label and other names can change.
      const row = /^([a-z][a-z0-9_.-]{0,99})\s+([a-z]+(?: [a-z]+){0,3})\s+(true|false)$/.exec(line);
      if (!row || values.has(row[1])) throw new Error('Feature output is invalid.');
      values.set(row[1], row[3] === 'true');
    }
    for (const key of disabledFeatures)
      if (values.get(key) !== false) throw new Error('Required startup feature is not disabled.');
    return { plugins: false, remote_plugin: false, apps: false, hooks: false, multi_agent: false };
  }
}

/** Each process has independent ownership evidence. Policy can change between observations. */
function nativeSession<T>(
  launch: NativeLaunch,
  options: {
    timeoutMs: number;
    now?: () => number;
    schedule?: Schedule;
    spawn?: Spawn;
    task?: boolean;
    maximumTaskMs?: 300_000 | 600_000;
    onSubmitted?: () => void;
    disableMcpServers?: boolean;
    /** The folder the task works in, when that is not its own private storage. */
    folder?: string;
    lifecycle?: NativeLifecycle;
  },
  createReader: (remainingMs: number) => NativeTranscript<T>,
) {
  const now = options.now ?? (() => performance.now());
  const started = now();
  if (
    !Number.isFinite(started) ||
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < (options.task ? 2001 : 1) ||
    options.timeoutMs > (options.task ? (options.maximumTaskMs ?? 300_000) : 60_000)
  )
    throw new Error('Discovery deadline is invalid.');
  const deadline = started + options.timeoutMs;
  let stopped = false;
  const groups: number[] = [];
  let sequence = 0;
  const phase = (kind: NativePhase['kind']) => {
    if (stopped) throw new Error('Native session was stopped before its next phase.');
    const identity = Object.freeze({ sequence: sequence++, kind });
    synchronous(options.lifecycle?.beforePhase(identity));
    if (stopped) throw new Error('Native session was stopped before its next phase.');
    return {
      onGroup: (group: number) => {
        groups.push(group);
        synchronous(options.lifecycle?.owned(identity, group));
        if (stopped) throw new Error('Native session was stopped before protocol input.');
      },
      onQuiescent: (group: number) => synchronous(options.lifecycle?.quiescent(identity, group)),
    };
  };
  const preflight = startTranscript(launch, {
    ...options,
    now,
    reader: new FeatureList(),
    ...phase('effective-features'),
    ...(options.task ? { deadline } : {}),
    closeInput: true,
    arguments: (directory) => [
      ...configArguments(discoverySettings(directory)),
      'features',
      'list',
    ],
  });
  let current: { group: number; stop: () => void } = preflight;
  const result: Promise<Outcome<T>> = preflight.result.then(async (outcome) => {
    if (!outcome.quiescent || outcome.reason || stopped)
      return { ...outcome, metadata: null, reason: outcome.reason ?? 'stopped' };
    try {
      let disabledMcpServers: string[] = [];
      if (options.task && options.disableMcpServers) {
        const remaining = Math.floor(deadline - now());
        if (remaining < 2001) return { ...outcome, metadata: null, reason: 'deadline' };
        const preparation = startTranscript(launch, {
          ...options,
          now,
          timeoutMs: Math.min(60_000, remaining),
          deadline: Math.min(deadline, now() + 60_000),
          ...phase('metadata-preparation'),
          reader: new OpenAiDiscovery({
            now,
            timeoutMs: Math.min(60_000, remaining),
            readConfiguration: true,
            readMcpConfiguration: true,
            configurationDirectory: resolve(launch.directory),
          }),
          arguments: nativeDiscoveryArguments,
        });
        current = preparation;
        const prepared = await preparation.result;
        if (!prepared.quiescent || prepared.reason || stopped)
          return { ...prepared, metadata: null, reason: prepared.reason ?? 'stopped' };
        if (!prepared.metadata?.mcpServers)
          return { ...prepared, metadata: null, reason: 'protocol' };
        disabledMcpServers = Object.keys(prepared.metadata.mcpServers);
      }
      // A metadata read gives the app-server transcript its whole window after the preflight. The
      // preflight is a second launch, and on a busy start it used up the read's time before the
      // read began. A task keeps one deadline because its caller bounds the whole turn.
      const remaining = options.task ? Math.floor(deadline - now()) : options.timeoutMs;
      if (remaining < (options.task ? 2001 : 1))
        return { ...outcome, metadata: null, reason: 'deadline' };
      const reader = createReader(remaining);
      const discovery = startTranscript(launch, {
        ...options,
        now,
        timeoutMs: remaining,
        ...(options.task ? { deadline } : {}),
        reader,
        ...phase('app-server-task'),
        arguments: (directory) =>
          nativeDiscoveryArguments(directory, disabledMcpServers, options.folder),
      });
      current = discovery;
      return discovery.result;
    } catch {
      return {
        ...outcome,
        metadata: null,
        reason: stopped
          ? 'stopped'
          : options.task && now() >= deadline - 2000
            ? 'deadline'
            : 'launch',
      };
    }
  });
  return {
    get group() {
      return current.group;
    },
    get groups() {
      return [...groups];
    },
    result,
    stop: () => {
      stopped = true;
      current.stop();
    },
  };
}

/** Metadata callers retain their original deadline and cleanup behavior. */
export function startNativeSession<T>(
  launch: NativeLaunch,
  options: {
    timeoutMs: number;
    now?: () => number;
    schedule?: Schedule;
    spawn?: Spawn;
    lifecycle?: NativeLifecycle;
  },
  createReader: (remainingMs: number) => NativeTranscript<T>,
) {
  return nativeSession(launch, options, createReader);
}

/** A task reserves two seconds for native interruption and owned termination. */
export function startNativeTask<T>(
  launch: NativeLaunch,
  options: {
    timeoutMs: number;
    now?: () => number;
    schedule?: Schedule;
    spawn?: Spawn;
    maximumTaskMs?: 300_000 | 600_000;
    onSubmitted: () => void;
    disableMcpServers?: boolean;
    /** The folder the task works in, when that is not its own private storage. */
    folder?: string;
    lifecycle?: NativeLifecycle;
  },
  createReader: (remainingMs: number) => NativeTranscript<T>,
) {
  return nativeSession(launch, { ...options, task: true }, createReader);
}

/** Discovery keeps the fixed metadata transcript and caller bound. */
export function startNativeDiscovery(
  launch: NativeLaunch,
  options: { timeoutMs: number; now?: () => number; schedule?: Schedule; spawn?: Spawn },
) {
  const now = options.now ?? (() => performance.now());
  return startNativeSession(
    launch,
    options,
    (remaining) =>
      new OpenAiDiscovery({
        now,
        timeoutMs: remaining,
        readConfiguration: true,
        configurationDirectory: resolve(launch.directory),
      }),
  );
}
