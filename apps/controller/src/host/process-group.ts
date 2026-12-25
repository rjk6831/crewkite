import {
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
  spawn as spawnProcess,
  spawnSync,
} from 'node:child_process';
import type { Writable } from 'node:stream';
import { windowsEnvironment, windowsGroup, windowsHostHelper } from '@crewkite/client/windows-host';

// One owned group for each client. On macOS and Linux it is a process group named by its leader.
// On Windows it is a job object held by a helper process, and the helper's ID names the group: the
// helper leaves only when the job is empty, and the job dies with the helper (Proposed ADR 0085).

const windows = process.platform === 'win32';
/** The pipe that carries stop requests to the helper of each group this controller started. */
const controls = new Map<number, Writable>();

/**
 * Node's spawn, where `detached: true` asks for an owned group on every platform. The caller's
 * three standard streams reach the program unchanged.
 */
export const spawn = ((executable: string, argv: readonly string[], options: SpawnOptions = {}) => {
  if (!windows || options.detached !== true) return spawnProcess(executable, argv, options);
  const { detached: _, stdio, ...rest } = options;
  if (options.shell || !Array.isArray(stdio) || stdio.length !== 3)
    throw new Error('An owned Windows process needs three explicit streams and no shell.');
  const child = spawnProcess(windowsHostHelper(), ['run', '3', executable, ...argv], {
    ...rest,
    env: windowsEnvironment(options.env ?? process.env),
    stdio: [...stdio, 'pipe'],
    windowsHide: true,
  }) as ChildProcess;
  const { pid } = child;
  const control = child.stdio[3] as Writable | null | undefined;
  // A helper that has already gone closes this pipe first. The close event reports it.
  control?.on('error', () => {});
  if (pid && control) {
    controls.set(pid, control);
    child.once('exit', () => {
      controls.delete(pid);
      control.destroy();
    });
  }
  return child;
}) as typeof spawnProcess;

/**
 * Run a program to its end in a group of its own, and end anything it left behind. A child that
 * calls setsid leaves a Unix group and escapes this. Nothing leaves a Windows job.
 */
export function spawnGroupSync(
  executable: string,
  argv: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
  if (windows)
    return spawnSync(windowsHostHelper(), ['run', '-', executable, ...argv], {
      ...options,
      env: windowsEnvironment(options.env ?? process.env),
      windowsHide: true,
    });
  // Node honors detached for spawnSync, which puts the program in its own group; the types omit it.
  const owned: SpawnSyncOptionsWithStringEncoding & { detached: true } = {
    ...options,
    detached: true,
  };
  const result = spawnSync(executable, argv, owned);
  if (result.pid > 0)
    try {
      process.kill(-result.pid, 'SIGKILL');
    } catch {}
  return result;
}

/**
 * How long a group that has gone waits for its streams to close. The next turn of the loop is enough
 * on macOS and Linux. Windows reports the end of a process from another thread.
 */
export const CLOSE_GRACE_MS = process.platform === 'win32' ? 100 : 0;

const usable = (group: number | null): group is number =>
  group !== null && Number.isSafeInteger(group) && group > 0;

/**
 * The zero probe. It sends no signal. Refused means some process this user cannot signal holds the
 * number, so absence stays unproven.
 */
export function probeGroup(group: number): 'absent' | 'present' | 'refused' {
  try {
    process.kill(windows ? group : -group, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'absent' : 'refused';
  }
  // A number no live group of this controller holds may already name another program.
  return windows && !controls.has(group) && windowsGroup(group) === false ? 'absent' : 'present';
}

/** True only when the system says that no process of the group is left. */
export function groupAbsent(group: number | null): boolean {
  return usable(group) && probeGroup(group) === 'absent';
}

/** Signal every process of an owned group. It throws what `process.kill` throws. */
export function signalGroup(group: number, signal: NodeJS.Signals): void {
  if (!usable(group)) throw new Error('A process group needs a positive ID.');
  if (!windows) {
    process.kill(-group, signal);
    return;
  }
  // The same answer as a Unix group that has gone.
  process.kill(group, 0);
  const control = controls.get(group);
  if (!control && !windowsGroup(group))
    throw Object.assign(new Error('The number no longer names this group.'), { code: 'ESRCH' });
  if (control?.writable) control.write(signal === 'SIGKILL' ? 'K' : 'T');
  // A process no helper holds has no way to hear a stop request, so either signal ends it.
  else if (!control) process.kill(group, 'SIGKILL');
  // Without its pipe the group can only be ended. Ending the helper closes the job.
  else if (signal === 'SIGKILL') process.kill(group, 'SIGKILL');
}
