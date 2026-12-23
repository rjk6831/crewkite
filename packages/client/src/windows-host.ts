import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Windows answers process ownership and file access through job objects and access lists, which
// Node does not reach. One small native helper does both (Proposed ADR 0085). A missing helper
// refuses. Nothing here falls back to a weaker check.

const HELPER = 'crewkite-host.exe';
const INSPECT_MS = 5_000;
const ALREADY_EXISTS = 17;

/** The packaged helper sits in `bin`. A source checkout builds it into `out`. */
export function windowsHostHelper(): string {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  for (const folder of ['bin', 'out']) {
    const path = join(root, folder, HELPER);
    if (existsSync(path)) return path;
  }
  throw new Error(
    'The CrewKite Windows helper is missing. From source, build it with pnpm windows:helper.',
  );
}

/** Windows programs fail to start without these, and none of them carries a secret. */
export function windowsSystemEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  return root ? { SystemRoot: root } : {};
}

function helper(mode: 'inspect' | 'private', path: string) {
  return spawnSync(windowsHostHelper(), [mode, path], {
    encoding: 'utf8',
    env: windowsSystemEnvironment(),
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
