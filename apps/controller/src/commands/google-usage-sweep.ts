import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { privateToUser } from '@crewkite/client/private-path';

// Google usage reads create two folders directly under the controller home (see
// launchGoogleUsage). A read removes its own pair once it settles its row: the client closed with
// its group gone, or it never started. A read that cannot prove that leaves them, and once no
// Google operation can own one, recovery clears what is left. Only the exact shapes mkdtemp makes
// qualify. Setup folders, native client homes and credentials never match. Age is not evidence of
// anything here, so it is never read.

const SHAPE = /^google-usage-(?:tmp-)?[A-Za-z0-9]{6}$/;
export const SWEEP_BATCH = 32;

export type UsageSweep = { removed: number; failed: number };

/**
 * True for a folder shaped like a quota read's and made by this process: a real directory, ours,
 * with no group or other access.
 */
function removable(home: string, name: string): boolean {
  if (!SHAPE.test(name)) return false;
  const path = join(home, name);
  const info = lstatSync(path);
  return (
    info.isDirectory() &&
    !info.isSymbolicLink() &&
    privateToUser(path, info) &&
    realpathSync(path) === path
  );
}

/**
 * Removes one usage folder under `root`, which must already be a real path. A link, a folder
 * someone else made or opened up, or a folder whose removal fails stays, and the answer is false.
 */
export function removeUsageDirectory(root: string, name: string): boolean {
  try {
    if (!removable(root, name)) return false;
    rmSync(join(root, name), { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes leftover usage folders in batches. `quiet` is asked before every batch and the sweep
 * stops the moment it answers false, so a read that starts mid-sweep keeps its folders. A folder
 * that matches the name but fails a check or cannot be removed counts as failed and stays. Only
 * counts come back. Names and contents are never kept. A later run picks up what is left.
 */
export function sweepGoogleUsageDirectories(
  home: string,
  quiet: () => boolean,
  batch = SWEEP_BATCH,
): UsageSweep {
  const result: UsageSweep = { removed: 0, failed: 0 };
  if (!quiet()) return result;
  // Resolving once makes the containment check below compare against the real home.
  const root = realpathSync(home);
  const names = readdirSync(root)
    .filter((name) => SHAPE.test(name))
    .sort();
  for (let start = 0; start < names.length; start += batch) {
    if (!quiet()) break;
    for (const name of names.slice(start, start + batch))
      if (removeUsageDirectory(root, name)) result.removed++;
      else result.failed++;
  }
  return result;
}
