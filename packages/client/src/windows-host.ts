import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

// Windows answers process ownership and file access through job objects and access lists, which
// Node does not reach. One small native helper does both (Proposed ADR 0085). A missing helper
// refuses. Nothing here falls back to a weaker check.

const HELPER = 'crewkite-host.exe';
const INSPECT_MS = 5_000;
const ALREADY_EXISTS = 17;
const NO_GROUP = 18;

let bundledRuntime: string | undefined;
/**
 * The desktop's main process is one built file, away from the runtime this module sits in. It names
 * the runtime it belongs to before it checks any path.
 */
export function findWindowsHelperIn(runtime: string): void {
  bundledRuntime = runtime;
}

/** The packaged helper sits in `bin`. A source checkout builds it into `out`. */
export function windowsHostHelper(): string {
  const roots = [fileURLToPath(new URL('../../../', import.meta.url)), bundledRuntime];
  for (const root of roots)
    for (const folder of root ? ['bin', 'out'] : []) {
      const path = join(root as string, folder, HELPER);
      if (existsSync(path)) return path;
    }
  throw new Error(
    'The CrewKite Windows helper is missing. From source, build it with pnpm windows:helper.',
  );
}

const SYSTEM_NAMES = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
];

/**
 * What a Windows program needs beside the environment the caller chose. Programs fail to start
 * without the system names, and none of them carries a secret. The profile folders follow the
 * caller's HOME: Node fills in a missing USERPROFILE from this process, which would hand a program
 * with a scratch home the person's real one.
 */
export function windowsEnvironment(
  given: NodeJS.ProcessEnv = {},
  own: NodeJS.ProcessEnv = process.env,
  account = homedir(),
): NodeJS.ProcessEnv {
  const system = Object.fromEntries(
    SYSTEM_NAMES.flatMap((name) => (own[name] === undefined ? [] : [[name, own[name]]])),
  );
  const home = given.HOME;
  const profile = home
    ? {
        USERPROFILE: home,
        APPDATA: (home === account && own.APPDATA) || win32.join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA:
          (home === account && own.LOCALAPPDATA) || win32.join(home, 'AppData', 'Local'),
      }
    : {};
  const temporary = given.TMPDIR ? { TEMP: given.TMPDIR, TMP: given.TMPDIR } : {};
  // Windows reads names without case, and Node keeps the first of two that differ only in case.
  const named = new Set(Object.keys(given).map((name) => name.toUpperCase()));
  const added = Object.entries({ ...system, ...profile, ...temporary });
  return {
    ...Object.fromEntries(added.filter(([name]) => !named.has(name.toUpperCase()))),
    ...given,
  };
}

/** The system's own program folders, for a program the person's PATH must not reach. */
export const systemPath = (platform: string = process.platform, own = process.env): string => {
  if (platform !== 'win32') return '/usr/bin:/bin';
  const root = own.SystemRoot ?? 'C:\\Windows';
  return `${win32.join(root, 'System32')};${root}`;
};

/** A folder every program can start in that holds none of the person's files. */
export const neutralFolder = (platform: string = process.platform, own = process.env): string =>
  platform === 'win32' ? (own.SystemRoot ?? 'C:\\Windows') : '/';

/** The bare name a program is known by, in lower case and without the Windows ending. */
export const programName = (path: string): string =>
  (path.split(process.platform === 'win32' ? /[\\/]/ : '/').at(-1) ?? '')
    .toLowerCase()
    .replace(/\.exe$/, '');

/** The file can be started. Windows has no execute bit and goes by the name. */
export const runnable = (path: string, state: { mode: number | bigint }): boolean =>
  process.platform === 'win32' ? /\.exe$/i.test(path) : (Number(state.mode) & 0o111) !== 0;

/** The file name of a program. Windows starts only a real `.exe`, never an npm `.cmd` wrapper. */
export const programFile = (name: string, platform: string = process.platform): string =>
  platform === 'win32' && !/\.exe$/i.test(name) ? `${name}.exe` : name;

function helper(mode: 'inspect' | 'private' | 'group', ...values: string[]) {
  return spawnSync(windowsHostHelper(), [mode, ...values], {
    encoding: 'utf8',
    env: windowsEnvironment(),
    maxBuffer: 4096,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: INSPECT_MS,
    windowsHide: true,
  });
}

export type WindowsAccess = {
  /** `system` is Windows itself, its installer or the administrators group. */
  owner: 'user' | 'system' | 'other';
  /** Someone other than this user and the system can change it. */
  sharedWrite: boolean;
  /** Someone other than this user and the system can read it. */
  sharedRead: boolean;
  kind: 'file' | 'directory' | 'link';
  links: number;
};

/** Who can reach a path. It reads the path itself, never what a link points at. */
export function windowsAccess(path: string): WindowsAccess {
  const result = helper('inspect', path);
  if (result.error || result.status !== 0)
    throw new Error('Windows could not say who can open this path.');
  return JSON.parse(result.stdout) as WindowsAccess;
}

/** Create a folder that only this user and the system can open. False when the path is taken. */
export function createWindowsPrivateDirectory(path: string): boolean {
  const result = helper('private', path);
  if (result.status === ALREADY_EXISTS) return false;
  if (result.error || result.status !== 0)
    throw new Error('Windows could not create a private folder.');
  return true;
}

/**
 * Whether a running process stands for a group CrewKite started: the helper that holds a job, or a
 * child of this process. Windows soon gives the number of an ended process to a new one, which may
 * be anyone's. Undefined when Windows could not say.
 */
export function windowsGroup(pid: number): boolean | undefined {
  const { status } = helper('group', String(pid), String(process.pid));
  return status === 0 ? true : status === NO_GROUP ? false : undefined;
}
