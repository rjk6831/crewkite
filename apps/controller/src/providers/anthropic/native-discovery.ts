import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { preparePrivateStateDirectory } from '@crewkite/client/node';
import { changedOnlyByUser, openSyncNoFollow, privateToUser } from '@crewkite/client/private-path';
import { systemPath } from '@crewkite/client/windows-host';
import { folderCommandLine } from '@crewkite/contracts';
import { CLOSE_GRACE_MS, groupAbsent, signalGroup, spawn } from '../../host/process-group.ts';
import type { Schedule } from '../../host/worker.ts';
import { fileDigestSync } from '../file-digest.ts';
import { providerStateRoot } from '../openai/native-discovery.ts';
import { type AuthMetadata, metadataCommand, projectAuthStatus } from './discovery.ts';

type Reason =
  | 'identity'
  | 'storage'
  | 'environment'
  | 'launch'
  | 'protocol'
  | 'output-limit'
  | 'deadline'
  | 'stopped'
  | 'ownership';
type Outcome = {
  metadata: AuthMetadata | null;
  reason: Reason | null;
  quiescent: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
};
export type NativePhase = 'auth-status' | 'task';
export type NativeLifecycle = {
  beforePhase: (kind: NativePhase) => void;
  owned: (kind: NativePhase, group: number) => void;
  quiescent: (kind: NativePhase, group: number) => void;
};

// A journal callback must finish before protocol input can authorize native work.
export function nativeSynchronousHook(work: () => unknown) {
  const result = work();
  if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
    void Promise.resolve(result).catch(() => {});
    throw new NativeDiscoveryError('ownership');
  }
}

type CleanupOwner = {
  schedule: Schedule;
  now: () => number;
  remaining: () => number;
  timers: Array<() => void>;
  signal: (value: NodeJS.Signals) => void;
  absent: () => boolean;
  closed: () => boolean;
  finished: () => boolean;
  settle: () => void;
};

/**
 * Arms the kill at one second and the ownership verdict at the cutoff, after SIGTERM went out.
 * Timers run before the poll phase that reaps children. When synchronous work holds the loop
 * past the cutoff, the kill and the verdict run in one pass, microseconds apart, and the
 * verdict finds the group present. Node also runs one timer list per duration at a time, so an
 * older cutoff timer can reach the verdict before the kill. The verdict therefore waits one
 * poll phase, which lets the kill go out and the child be reaped. A group that is still present
 * gets a full second from its kill, capped by the deadline.
 */
export function armOwnedCleanup(owner: CleanupOwner, cutoff: number) {
  let killedAt: number | undefined;
  const settleAtCutoff = () => {
    // An exited group can precede delivery of its final stream-close event.
    if (!owner.closed() && owner.absent())
      owner.timers.push(owner.schedule(owner.settle, CLOSE_GRACE_MS));
    else owner.settle();
  };
  owner.timers.push(
    owner.schedule(
      () => {
        killedAt = owner.now();
        owner.signal('SIGKILL');
      },
      Math.min(1000, cutoff),
    ),
    owner.schedule(() => {
      if (owner.finished()) return;
      if (owner.absent()) return settleAtCutoff();
      setImmediate(() => {
        if (owner.finished()) return;
        if (owner.absent()) return settleAtCutoff();
        const late = killedAt === undefined ? 0 : killedAt + 1000 - owner.now();
        const wait = Math.min(late, owner.remaining());
        if (wait > 0) owner.timers.push(owner.schedule(settleAtCutoff, wait));
        else owner.settle();
      });
    }, cutoff),
  );
}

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

export class NativeDiscoveryError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(`Provider metadata process refused: ${reason}.`);
    this.name = 'NativeDiscoveryError';
    this.reason = reason;
  }
}

const CLAUDE_PROFILES_PATH = 'providers/anthropic/claude-profiles';

/**
 * The configuration folder of one API connection, or null for the family's own sign-in. Claude
 * Code keeps its sign-in under CLAUDE_CONFIG_DIR, and a Console login replaces the subscription
 * login in the folder it runs in, so each API connection gets a folder of its own. The person's
 * own CLAUDE_CONFIG_DIR is never read or passed on.
 */
export function ownedClaudeConfigDir(source: NodeJS.ProcessEnv): string | null {
  const profile = source.CREWKITE_CLAUDE_PROFILE;
  if (profile === undefined) return null;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(profile)) throw new NativeDiscoveryError('environment');
  return join(providerStateRoot(source), CLAUDE_PROFILES_PATH, profile);
}

/** The folder is private to the person before a client writes a sign-in into it. */
export function prepareClaudeConfigDir(source: NodeJS.ProcessEnv) {
  const directory = ownedClaudeConfigDir(source);
  if (directory === null) return;
  preparePrivateStateDirectory(providerStateRoot(source), directory);
}

/**
 * Whether this build signs an Anthropic second account in (ADR 0075): the subscription sign-in
 * line below, and a mode check that requires a subscription sign-in in the owned folder.
 */
export const ANTHROPIC_SECOND_ACCOUNT = true;

function loginLine(environment: NodeJS.ProcessEnv, profileId: string, flags: string): string {
  const directory = ownedClaudeConfigDir({ ...environment, CREWKITE_CLAUDE_PROFILE: profileId });
  return folderCommandLine(
    'CLAUDE_CONFIG_DIR',
    String(directory),
    `claude auth login${flags}`,
    process.platform === 'win32',
  );
}

/**
 * The line a person runs in their own terminal to sign one API connection in with an Anthropic
 * Console account. The client opens its own browser login. CrewKite never sees a key, stores one
 * or puts one in an argument.
 */
export function anthropicApiLoginLine(environment: NodeJS.ProcessEnv, profileId: string): string {
  return loginLine(environment, profileId, ' --console');
}

/**
 * The line for a second subscription account. It carries no flag that picks a method: the client
 * offers its own choices and the mode check reads what the person chose.
 */
export function anthropicSubscriptionLoginLine(
  environment: NodeJS.ProcessEnv,
  profileId: string,
): string {
  return loginLine(environment, profileId, '');
}

export function nativeAuthEnvironment(
  source: NodeJS.ProcessEnv,
  temporary: string,
): NodeJS.ProcessEnv {
  const owned = ownedClaudeConfigDir(source);
  if (
    !source.HOME ||
    !isAbsolute(source.HOME) ||
    !isAbsolute(temporary) ||
    (owned === null && source.CLAUDE_CONFIG_DIR)
  )
    throw new NativeDiscoveryError('environment');
  // The state root an API connection's folder sits under, as the OpenAI client's environment
  // carries it. Without these every later step would put the folder under HOME.
  const root = Object.fromEntries(
    (['CREWKITE_HOME', 'CREWKITE_PROFILE', 'CREWKITE_INSTALLED_STATE_ROOT'] as const).flatMap(
      (key) => (source[key] === undefined ? [] : [[key, source[key]]]),
    ),
  );
  return {
    HOME: source.HOME,
    ...root,
    ...(owned ? { CLAUDE_CONFIG_DIR: owned } : {}),
    USER: userInfo().username,
    // A client installed as a script (`#!/usr/bin/env node`) finds node on the person's PATH, as
    // in chatEnvironment. The digest check still binds the client file itself.
    PATH: source.PATH || systemPath(),
    LANG: 'C',
    TMPDIR: temporary,
    DISABLE_UPDATES: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_SAFE_MODE: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  };
}

/** Only this current child can be stopped. No persisted PID is accepted. */
export function startNativeAuthStatus(
  launch: {
    executable: string;
    sha256: string;
    repositoryRoot: string;
    directory: string;
    environment: NodeJS.ProcessEnv;
  },
  options: {
    now?: () => number;
    deadline?: number;
    schedule?: Schedule;
    spawn?: Spawn;
    lifecycle?: NativeLifecycle;
    /** Sign the environment's own configuration folder out. Reads no status. */
    signOut?: boolean;
    /** Keep the identity the client reports in the metadata. Off unless a caller needs it. */
    identity?: boolean;
  } = {},
) {
  const plan = metadataCommand(options.signOut ? 'auth-logout' : 'auth-status');
  const now = options.now ?? (() => performance.now());
  const started = now();
  if (
    !Number.isFinite(started) ||
    (options.deadline !== undefined && !Number.isFinite(options.deadline))
  )
    throw new NativeDiscoveryError('deadline');
  const end = Math.min(started + plan.timeoutMs, options.deadline ?? Infinity);
  let previous = started;
  let invalidClock = false;
  const remaining = () => {
    const current = now();
    if (invalidClock || !Number.isFinite(current) || current < previous) {
      invalidClock = true;
      return 0;
    }
    previous = current;
    return Math.max(0, end - current);
  };
  if (remaining() <= 2000) throw new NativeDiscoveryError('deadline');
  const schedule: Schedule =
    options.schedule ??
    ((work, milliseconds) => {
      const timer = setTimeout(work, milliseconds);
      return () => clearTimeout(timer);
    });
  let executable: string;
  try {
    if (!isAbsolute(launch.executable) || !/^[a-f0-9]{64}$/.test(launch.sha256)) throw new Error();
    executable = realpathSync(launch.executable);
    const fd = openSyncNoFollow(executable, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.size > 512 * 1024 * 1024) throw new Error();
      if (fileDigestSync(executable) !== launch.sha256) throw new Error();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new NativeDiscoveryError('identity');
  }
  const directory = resolve(launch.directory);
  const temporary = join(directory, 'tmp');
  const environment = nativeAuthEnvironment(launch.environment, temporary);
  try {
    if (!isAbsolute(launch.repositoryRoot) || !isAbsolute(launch.directory)) throw new Error();
    const repository = realpathSync(launch.repositoryRoot);
    const root = lstatSync(launch.repositoryRoot);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      !changedOnlyByUser(launch.repositoryRoot, root)
    )
      throw new Error();
    const path = relative(repository, directory);
    if (!path || path.startsWith('..') || isAbsolute(path)) throw new Error();
    let current = repository;
    for (const part of path.split(sep)) {
      current = join(current, part);
      const file = lstatSync(current);
      if (
        !file.isDirectory() ||
        file.isSymbolicLink() ||
        !(current === directory ? privateToUser : changedOnlyByUser)(current, file)
      )
        throw new Error();
    }
    if (readdirSync(directory).length) throw new Error();
    mkdirSync(temporary, { mode: 0o700 });
  } catch {
    throw new NativeDiscoveryError('storage');
  }
  if (remaining() <= 2000) throw new NativeDiscoveryError('deadline');
  try {
    nativeSynchronousHook(() => options.lifecycle?.beforePhase('auth-status'));
  } catch {
    throw new NativeDiscoveryError('ownership');
  }
  if (remaining() <= 2000) throw new NativeDiscoveryError('deadline');
  let child: ChildProcessWithoutNullStreams;
  try {
    child = (options.spawn ?? spawn)(executable, plan.argv, {
      cwd: directory,
      env: environment,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    return {
      group: 0,
      stop: () => {},
      result: Promise.resolve<Outcome>({
        metadata: null,
        reason: 'launch',
        quiescent: true,
        exitCode: null,
        signal: null,
      }),
    };
  }
  const group = child.pid ?? 0;
  let reason: Reason | null = group > 0 ? null : 'launch';
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let closed = false;
  let stopping = false;
  let finished = false;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stdout: Buffer[] = [];
  const cancellations: Array<() => void> = [];
  let cancelDeadline = () => {};
  let resolveResult!: (value: Outcome) => void;
  const result = new Promise<Outcome>((resolve) => {
    resolveResult = resolve;
  });
  const absent = () => group === 0 || groupAbsent(group);
  const settle = () => {
    if (finished) return;
    finished = true;
    for (const cancel of cancellations) cancel();
    const quiescent = closed && absent();
    let metadata: AuthMetadata | null = null;
    if (!quiescent) reason = 'ownership';
    if (quiescent && group > 0) {
      try {
        nativeSynchronousHook(() => options.lifecycle?.quiescent('auth-status', group));
      } catch {
        reason = 'ownership';
      }
    }
    if (remaining() === 0) reason ??= 'deadline';
    if (quiescent && reason === null && options.signOut) {
      if (exitCode !== 0) reason = 'protocol';
    } else if (quiescent && reason === null) {
      try {
        metadata = projectAuthStatus({
          stdout: Buffer.concat(stdout),
          stderrBytes,
          exitCode,
          identity: options.identity,
        });
      } catch {
        reason = 'protocol';
      }
    }
    if (remaining() === 0) {
      reason ??= 'deadline';
      metadata = null;
    }
    stdout.length = 0;
    resolveResult({ metadata, reason, quiescent, exitCode, signal: exitSignal });
  };
  const signal = (value: NodeJS.Signals) => {
    if (!Number.isSafeInteger(group) || group <= 0 || groupAbsent(group)) return;
    try {
      signalGroup(group, value);
    } catch {
      // A failed signal does not prove that the owned group is absent.
    }
  };
  const stop = (failure: Reason | null) => {
    if (finished) return;
    reason ??= failure;
    if (reason) {
      stdout.length = 0;
      cancelDeadline();
    }
    if (stopping) return;
    stopping = true;
    try {
      child.stdin.end();
    } catch {
      reason ??= 'launch';
    }
    if (closed && absent()) return settle();
    signal('SIGTERM');
    armOwnedCleanup(
      {
        schedule,
        now,
        remaining,
        timers: cancellations,
        signal,
        absent,
        closed: () => closed,
        finished: () => finished,
        settle,
      },
      Math.min(2000, remaining()),
    );
  };
  child.stdin.on('error', () => stop('launch'));
  child.on('error', () => stop('launch'));
  child.stdout.on('data', (bytes: Buffer) => {
    if (finished) return;
    stdoutBytes = Math.min(plan.maxStdoutBytes + 1, stdoutBytes + bytes.length);
    if (stdoutBytes > plan.maxStdoutBytes) return stop('output-limit');
    if (!reason) stdout.push(bytes);
  });
  child.stderr.on('data', (bytes: Buffer) => {
    if (finished) return;
    stderrBytes = Math.min(plan.maxStderrBytes + 1, stderrBytes + bytes.length);
    if (stderrBytes > plan.maxStderrBytes) stop('output-limit');
  });
  child.once('exit', (code, value) => {
    exitCode = code;
    exitSignal = value;
    stop(null);
  });
  child.once('close', () => {
    closed = true;
    if (absent()) settle();
    else stop(null);
  });
  cancelDeadline = schedule(() => stop('deadline'), Math.max(0, remaining() - 2000));
  cancellations.push(cancelDeadline);
  try {
    if (group > 0) nativeSynchronousHook(() => options.lifecycle?.owned('auth-status', group));
    if (remaining() <= 2000) stop('deadline');
    else {
      try {
        child.stdin.end();
      } catch {
        stop('launch');
      }
    }
  } catch {
    stop('ownership');
  }
  return { group, result, stop: () => stop('stopped') };
}
