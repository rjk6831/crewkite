import { readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { scratchPath } from './local-tools.ts';

// rg reads ignore files nobody named: in each folder it goes through and in the folders above. It
// prints a line that is no valid pattern. It also follows a link there, so an ignore file that links
// out of the copy would show lines of the file it leads to. A `.git` can keep one anywhere.
const READ_UNASKED = /^\.(?:git|(?:git|rg)?ignore)$/i;
/** A search through more folders than this goes to the person, so a check stays quick. */
const FOLDERS = 20_000;
const KEPT_FOLDERS = 100_000;

type Contents = { version: string; folders: string[]; ignoreFiles: string[] };
const kept = new Map<string, Contents>();

/**
 * The folders and ignore files in a folder. Reading every folder of a project with its packages
 * takes most of a second on a Mac, so the answer is kept while the folder's change time stands. Any
 * name added, removed or replaced moves that time.
 */
function contents(folder: string): Contents {
  const { dev, ino, ctimeNs } = statSync(folder, { bigint: true });
  const version = `${dev}:${ino}:${ctimeNs}`;
  const known = kept.get(folder);
  if (known?.version === version) return known;
  const entries = readdirSync(folder, { withFileTypes: true });
  const found = {
    version,
    folders: entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    ignoreFiles: entries.map((entry) => entry.name).filter((name) => READ_UNASKED.test(name)),
  };
  if (kept.size >= KEPT_FOLDERS) kept.clear();
  // Some disks keep whole seconds, so a folder that has just changed can change again and show the
  // same time.
  if (Date.now() - Number(ctimeNs / 1_000_000n) > 3000) kept.set(folder, found);
  return found;
}

/**
 * Whether a search of a path would read an ignore file outside the copy through a link inside it.
 * A search that cannot be checked counts too.
 */
export function readsIgnoreOutside(scratch: string, path: string): boolean {
  let left = FOLDERS;
  const inside = (folder: string): boolean =>
    contents(folder).ignoreFiles.every((name) => scratchPath(scratch, join(folder, name)));
  const allInside = (folder: string): boolean =>
    left-- > 0 &&
    inside(folder) &&
    contents(folder).folders.every((name) => allInside(join(folder, name)));
  try {
    // rg reads no ignore file for a file named on the line, or for a path that is not there.
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return false;
    const root = realpathSync.native(scratch);
    const start = realpathSync.native(path);
    if (start !== root && !start.startsWith(root + sep)) return true;
    for (let at = start; at !== root; at = dirname(at)) if (!inside(dirname(at))) return true;
    return !allInside(start);
  } catch {
    return true;
  }
}
