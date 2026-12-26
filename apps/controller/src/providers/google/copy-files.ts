import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { blobOid } from '../../chat/change-review.ts';
import type { ScratchPlan } from '../../host/source.ts';

// Google's agent runs the hooks it finds in these folders of a session's working folder, starts
// the servers they name and loads their plugins, with no question
// (https://antigravity.google/docs/ide/extensions/acp). A plugin list there can name any folder.
// What the project committed is the person's own. What a model of any provider left in the copy is
// not, whether an edit tool, a command or a merge put it there, so the copy is checked when a
// session is about to start.
const FOLDERS = ['.agents', '.agent', '_agents', '_agent'];
/** What the agent only reads there. Any other file counts, also a kind a later version adds. */
const TEXT = /^((skills|rules|workflows)(\/|$)|(AGENTS|GEMINI)\.md$|(skills|rules)\.(json|txt)$)/;

/**
 * An edit of this path in the copy leaves something the agent runs by itself. It takes a new hook
 * in the same turn, as soon as the model starts a subagent. A Mac's disk does not mind the case.
 */
export function runsByItself(path: string): boolean {
  const [folder, ...rest] = path.split('/');
  return FOLDERS.includes(folder.toLowerCase()) && !TEXT.test(rest.join('/'));
}

/**
 * The first file in the copy that the agent may run by itself and that is not the project's
 * committed one, or null. `committed` is called only when the copy has such a file. The change list
 * cannot answer this: it leaves out what git ignores and a new link.
 */
export function runsUnseen(
  scratch: string,
  committed: () => Pick<ScratchPlan, 'files' | 'links'>,
): string | null {
  const root = realpathSync.native(scratch);
  const present = new Set<string>();
  for (const folder of FOLDERS) collect(root, folder, '', present);
  if (!present.size) return null;
  const base = committed();
  const files = new Map(base.files.map((file) => [file.path, file]));
  const links = new Map(base.links.map((link) => [link.path, link.target]));
  for (const path of present) {
    const place = join(root, path);
    const state = lstatSync(place);
    if (state.isSymbolicLink()) {
      if (links.get(path) !== readlinkSync(place)) return path;
      continue;
    }
    const file = files.get(path);
    // The size goes first, so a pipe or a huge file in its place is never read.
    if (!file || !state.isFile() || state.size !== file.bytes) return path;
    if (blobOid(readFileSync(place), file.oid.length === 64) !== file.oid) return path;
  }
  return null;
}

/**
 * Adds every file and link at `path` and below it to `present`, by the name the disk has for it. A
 * link counts itself, and then what it opens inside the copy counts too. `named` is where the agent
 * finds the entry in its folder.
 */
function collect(root: string, path: string, named: string, present: Set<string>) {
  const place = join(root, path);
  const state = lstatSync(place, { throwIfNoEntry: false });
  if (!state || TEXT.test(named) || present.has(path)) return;
  if (state.isDirectory()) {
    for (const name of readdirSync(place))
      collect(root, `${path}/${name}`, named ? `${named}/${name}` : name, present);
    return;
  }
  present.add(path);
  if (!state.isSymbolicLink()) return;
  const opened = opens(place);
  const inside = opened === null ? '' : relative(root, opened);
  if (inside && !inside.startsWith('..') && !isAbsolute(inside))
    collect(root, inside.split(sep).join('/'), named, present);
}

function opens(place: string): string | null {
  try {
    return realpathSync.native(place);
  } catch {
    return null;
  }
}
