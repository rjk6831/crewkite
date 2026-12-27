import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { blobOid } from '../../chat/change-review.ts';
import type { ScratchPlan } from '../../host/source.ts';
import { present } from '../client-files.ts';

// Google's agent runs the hooks it finds in these folders of a session's working folder, starts
// the servers they name and loads their plugins, with no question
// (https://antigravity.google/docs/ide/extensions/acp). A plugin list there can name any folder.
// So a copy that holds one gets no session until the person allowed the files as they are, also when
// the project committed them. The copy is checked when a session is about to start, because an edit
// tool, a command or a merge of any provider's turn may have put one there.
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
 * The files in the copy that the agent may run by itself, or none. A kind it is known to run always
 * counts. Any other counts unless it is the project's committed one, and `committed` is called only
 * for those. The change list cannot answer this: it leaves out what git ignores and a new link.
 */
export function filesItRuns(
  scratch: string,
  committed: () => Pick<ScratchPlan, 'files' | 'links'>,
): string[] {
  const root = realpathSync.native(scratch);
  const found = filesIn(root);
  if (!found.size) return [];
  const paths = [...found.keys()];
  if (firstKnown(found)) return paths;
  const base = committed();
  const files = new Map(base.files.map((file) => [file.path, file]));
  const links = new Map(base.links.map((link) => [link.path, link.target]));
  const known = (path: string) => {
    const place = join(root, path);
    const state = lstatSync(place);
    if (state.isSymbolicLink()) return links.get(path) === readlinkSync(place);
    const file = files.get(path);
    // The size goes first, so a pipe or a huge file in its place is never read.
    if (!file || !state.isFile() || state.size !== file.bytes) return false;
    return blobOid(readFileSync(place), file.oid.length === 64) === file.oid;
  };
  return paths.every(known) ? [] : paths;
}

/** The first file in these folders of `root` of a kind the agent is known to run, or null. */
export const runsKnown = (root: string) => firstKnown(filesIn(root));

function firstKnown(found: ReadonlyMap<string, string>): string | null {
  for (const [path, named] of found) if (RUNS.test(named)) return path;
  return null;
}

function filesIn(root: string) {
  const found = new Map<string, string>();
  for (const folder of FOLDERS) present(root, folder, TEXT, found);
  return found;
}
