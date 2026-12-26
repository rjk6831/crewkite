import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { blobOid } from '../../chat/change-review.ts';
import type { ScratchPlan } from '../../host/source.ts';

// Google's agent runs the hooks it finds in these folders of a session's working folder, starts
// the servers they name and loads their plugins, with no question
// (https://antigravity.google/docs/ide/extensions/acp). A plugin list there can name any folder.
// CrewKite cannot ask about such a file yet, so a copy that holds one gets no session, also when the
// project committed it. The copy is checked when a session is about to start, because an edit tool,
// a command or a merge of any provider's turn may have put it there.
const FOLDERS = ['.agents', '.agent', '_agents', '_agent'];
/** What the agent only reads there. Any other file counts, also a kind a later version adds. */
const TEXT = /^((skills|rules|workflows)(\/|$)|(AGENTS|GEMINI)\.md$|(skills|rules)\.(json|txt)$)/;
/** What the agent is known to run or start there. */
const RUNS = /^(hooks\.json$|mcp_config\.json$|plugins(\/|$)|plugins\.(json|txt)$)/i;

/**
 * An edit of this path in the copy leaves something the agent runs by itself. It takes a new hook
 * in the same turn, as soon as the model starts a subagent. A Mac's disk does not mind the case.
 */
export function runsByItself(path: string): boolean {
  const [folder, ...rest] = path.split('/');
  return FOLDERS.includes(folder.toLowerCase()) && !TEXT.test(rest.join('/'));
}

/** The agent runs this file of the project, or starts what it names, when a session opens. */
export function runsOnOpen(path: string): boolean {
  const [folder, ...rest] = path.split('/');
  return FOLDERS.includes(folder.toLowerCase()) && RUNS.test(rest.join('/'));
}

/**
 * The first file in the copy that the agent may run by itself, or null. A kind it is known to run
 * always counts. Any other counts unless it is the project's committed one, and `committed` is
 * called only for those. The change list cannot answer this: it leaves out what git ignores and a
 * new link.
 */
export function runsUnseen(
  scratch: string,
  committed: () => Pick<ScratchPlan, 'files' | 'links'>,
): string | null {
  const root = realpathSync.native(scratch);
  const present = new Map<string, string>();
  for (const folder of FOLDERS) collect(root, folder, '', present);
  if (!present.size) return null;
  for (const [path, named] of present) if (RUNS.test(named)) return path;
  const base = committed();
  const files = new Map(base.files.map((file) => [file.path, file]));
  const links = new Map(base.links.map((link) => [link.path, link.target]));
  for (const path of present.keys()) {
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
 * Adds every file and link at `path` and below it to `present`, by the name the disk has for it, with
 * `named`, where the agent finds it in its folder. A link counts itself, and then what it opens
 * inside the copy counts too.
 */
function collect(root: string, path: string, named: string, present: Map<string, string>) {
  const place = join(root, path);
  const state = lstatSync(place, { throwIfNoEntry: false });
  if (!state || TEXT.test(named) || present.has(path)) return;
  if (state.isDirectory()) {
    for (const name of readdirSync(place))
      collect(root, `${path}/${name}`, named ? `${named}/${name}` : name, present);
    return;
  }
  present.set(path, named);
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
