import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { openSyncNoFollow } from '@crewkite/client/private-path';
import { type ChatPlanState, MAX_PLAN_CONFLICTS, planOrder } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import {
  blobToFile,
  type CandidateHash,
  hashCandidateFiles,
  type PlannedFile,
  readPlannedBlobs,
  safePath,
  scratchPlan,
} from '../host/source.ts';
import {
  changedPaths,
  DIFF_READ_BYTES,
  type ListedChange,
  readScratchCandidates,
  readSides,
  scratchChanges,
} from './changes.ts';
import { copyScratch } from './scratch-copy.ts';
import { checkSliceSyntax } from './slice-syntax.ts';

// Parallel plan slices (ADR 0045, amendment of 2026-10-28). Each slice runs in its own scratch
// copy, and a finished slice replays onto the thread's copy in plan order. Files compare by blob
// oid and mode, the way the Changes tab compares a copy with its base.

type Slice = ChatPlanState['slices'][number];
type State = Pick<CandidateHash, 'oid' | 'mode'> | null;
type StartState = (NonNullable<State> & { bytes?: number }) | null;

/**
 * The slices that may open their builder turn now, in plan order: queued, every dependency done,
 * and assigned to a route with no open turn. Two ready slices on one route run one after the other, so
 * at most one of them is picked. Nothing starts while a slice is blocked, since its resolve turn
 * edits the thread copy that a new slice would copy.
 */
export function readySlices(
  plan: Pick<ChatPlanState, 'slices'>,
  busy: ReadonlySet<string>,
  /** The route a slice runs on: its connection, else its family. Missing keys slices by family. */
  routeOf: (slice: Slice) => string | undefined = (slice) => slice.assignment?.family,
  /** A slice that waits for something else. Its route stays free for the next one. */
  waits: (slice: Slice) => boolean = () => false,
): Slice[] {
  if (plan.slices.some((slice) => slice.status === 'blocked')) return [];
  const done = new Set(plan.slices.filter((s) => s.status === 'done').map((s) => s.id));
  const taken = new Set(busy);
  const ready: Slice[] = [];
  for (const id of order(plan)) {
    const slice = plan.slices.find((value) => value.id === id) as Slice;
    const route = routeOf(slice);
    if (slice.status !== 'queued' || !slice.depends.every((dep) => done.has(dep))) continue;
    // A slice with no family has nothing to run on. The runner stops the plan over it.
    if (!route || taken.has(route) || waits(slice)) continue;
    taken.add(route);
    ready.push(slice);
  }
  return ready;
}

/** Slice IDs in plan order: each after the slices it depends on, ties in the order written. */
export function order(plan: Pick<ChatPlanState, 'slices'>): number[] {
  return planOrder(plan.slices) ?? plan.slices.map((slice) => slice.id);
}

/** The folder of one slice's lane: its copy and the record of where the copy started. */
export function laneFolder(threadScratch: string, sliceId: number): string {
  return join(dirname(threadScratch), 'slices', String(sliceId));
}

export const laneCopy = (folder: string) => join(folder, 'copy');
const startFile = (folder: string) => join(folder, 'start.json');
const startBytes = (folder: string) => join(folder, 'start-bytes');
const ownFile = (folder: string) => join(folder, 'own.json');

/**
 * Make a slice's scratch copy: the thread's base through `copyScratch`, then every file the
 * thread copy changed since the base, so a slice that depends on another starts from its merged
 * work. The paths that differ from the base are recorded, so the replay knows where the copy
 * started. Any earlier copy of the slice goes first.
 */
export function prepareLaneCopy(input: {
  root: string;
  base: string;
  threadScratch: string;
  folder: string;
}): void {
  const { root, base, threadScratch, folder } = input;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const plan = scratchPlan(root, base);
  const copy = laneCopy(folder);
  copyScratch(copy, plan.files, plan.links, {
    read: (files) => readPlannedBlobs(root, files as PlannedFile[]),
    stream: (file, target) => blobToFile(root, (file as PlannedFile).oid, target),
    checkout: { root, base },
    name: basename(root),
  });
  const moved = changedPaths(plan, hashCandidateFiles(threadScratch, root, plan));
  const start: Record<string, StartState> = Object.create(null);
  let room = DIFF_READ_BYTES;
  for (const { path, next } of moved) if (!next) put(copy, path, null);
  for (const { path, next } of moved) {
    start[path] = next ? { oid: next.oid, mode: next.mode, bytes: next.bytes } : null;
    if (!next) continue;
    put(copy, path, join(threadScratch, path), next.mode);
    if (next.bytes > room) continue;
    const target = join(startBytes(folder), next.oid);
    if (existsSync(target)) continue;
    try {
      mkdirSync(startBytes(folder), { recursive: true, mode: 0o700 });
      copyFileSync(join(copy, path), target, constants.COPYFILE_FICLONE);
      room -= next.bytes;
    } catch {
      // An inherited file whose bytes cannot be kept still has its path in the review.
    }
  }
  writeFileSync(startFile(folder), JSON.stringify(start), { mode: 0o600 });
}

type Owned = { own: string[]; seen: Record<string, State> };

/** The lane copy now, with the paths that moved since the slice's last recorded step. */
function stepState(input: { root: string; base: string; folder: string }) {
  const { root, base, folder } = input;
  const { lane, startOf, changed, baseOf } = laneState(root, base, folder);
  const owned: Owned = existsSync(ownFile(folder))
    ? (JSON.parse(readFileSync(ownFile(folder), 'utf8')) as Owned)
    : { own: [], seen: {} };
  const was = (path: string) => (path in owned.seen ? owned.seen[path] : startOf(path));
  const moved = [...new Set([...changed, ...Object.keys(owned.seen)])].filter(
    (path) => !same(stateOf(lane.get(path)), was(path)),
  );
  return { lane, changed, owned, moved, baseOf };
}

/** The paths a step changed that ended before it could be recorded, in path order. */
export const unrecordedPaths = (input: { root: string; base: string; folder: string }): string[] =>
  stepState(input).moved.sort();

/**
 * Record what one step of a slice's review chain changed in the lane copy. A path the builder or
 * a fixer changed is the slice's own. A path only a review changed is not, and the replay leaves
 * it out, so a reviewer cannot change other slices' merged work or any other path.
 */
export function recordStep(input: {
  root: string;
  base: string;
  folder: string;
  writer: boolean;
  syntax?: boolean;
}): { tree: string; paths: number } {
  const { folder } = input;
  const { lane, changed, owned, moved, baseOf } = stepState(input);
  // A writer that puts a path back where the slice started gives it up, so a later review edit
  // there stays out of the replay.
  const differs = new Set(changed);
  const own = input.writer
    ? [...new Set([...owned.own, ...moved])].filter((path) => differs.has(path)).sort()
    : owned.own;
  if (input.syntax) {
    for (const path of moved) {
      const file = lane.get(path);
      if (file) checkSliceSyntax(laneCopy(folder), file, baseBytes(input.root, baseOf.get(path)));
    }
  }
  const seen = Object.fromEntries(changed.map((path) => [path, stateOf(lane.get(path))]));
  writeFileSync(ownFile(folder), JSON.stringify({ own, seen } satisfies Owned), { mode: 0o600 });
  return { tree: treeDigest(lane.values()), paths: own.length };
}

/** The bytes the base holds for a file, read only when the syntax gate asks for them. */
const baseBytes = (root: string, file: PlannedFile | undefined) => () =>
  file ? (readPlannedBlobs(root, [file])[0] ?? null) : null;

export type LaneCheckpoint = {
  copy: string;
  files: CandidateHash[];
  paths: string[];
  tree: string;
  unowned: { path: string; state: State }[];
};

/** Keep the slice's delta outside the writing copy. A rejected fixer never supplies replay bytes. */
export function checkpointLane(input: {
  root: string;
  base: string;
  folder: string;
  tree: string;
}): LaneCheckpoint {
  const { root, base, folder, tree } = input;
  const { plan, lane, changed } = laneState(root, base, folder);
  if (treeDigest(lane.values()) !== tree)
    throw Error('The slice copy changed after the syntax gate.');
  const own = new Set((JSON.parse(readFileSync(ownFile(folder), 'utf8')) as Owned).own);
  const paths = changed.filter((path) => own.has(path));
  const unowned = changed
    .filter((path) => !own.has(path))
    .map((path) => ({ path, state: stateOf(lane.get(path)) }));
  const files = paths.flatMap((path) => {
    const file = lane.get(path);
    return file ? [file] : [];
  });
  const copy = mkdtempSync(join(folder, 'checked-'));
  try {
    for (const file of files) {
      const source = laneCopy(folder);
      if (!inside(source, file.path)) throw Error('A checked slice path leads outside its copy.');
      put(copy, file.path, join(source, file.path), file.mode, constants.COPYFILE_FICLONE);
    }
    if (treeDigest(hashCandidateFiles(copy, root, plan)) !== treeDigest(files))
      throw Error('The checked slice changed while it was saved.');
    return { copy, files, paths, tree, unowned };
  } catch (error) {
    rmSync(copy, { recursive: true, force: true });
    throw error;
  }
}

/**
 * One digest of a copy's files by path, mode and blob oid: what a commit of the copy would hold,
 * under the Changes tab rules for links, special files and ignored paths (ADR 0066).
 */
export function treeDigest(files: Iterable<CandidateHash>): string {
  return hashCanonical(
    [...files].map(({ path, mode, oid }) => [path, mode, oid]).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/** The thread copy's tree digest, read from disk. */
export function copyTree(root: string, base: string, threadScratch: string): string {
  return treeDigest(readScratchCandidates(root, threadScratch, base).candidates);
}

/**
 * `dropped` holds the paths only a review changed, outside the slice's own changes. `skipped`
 * holds paths the replay after a resolve turn could not write safely in the thread copy.
 * `stale` says the thread copy did not hold the expected tree, so nothing was
 * written. `tree` is the thread copy's tree digest once the replay ends.
 */
export type Replay = {
  applied: string[];
  conflicts: string[];
  dropped: string[];
  skipped: string[];
  /** The slice's own changed paths that the thread copy now holds as the slice or a resolve left them. */
  paths: string[];
  stale: boolean;
  tree: string;
};

/**
 * Put a slice's changes on the thread copy. A path the slice changed is written when the thread
 * copy still holds what the slice started from, skipped when the thread copy already matches the
 * slice, and a conflict otherwise. Links and file-directory collisions can also block a replay.
 * A slice with any conflict writes nothing, so a resolve turn that fails
 * leaves the thread copy as the finished slices left it. After the resolve turn, `resolved`
 * writes the clean paths and leaves each path the thread copy changed as the orchestrator left
 * it. A path only a review changed, outside the slice's own changes, is dropped. With `expected`,
 * a thread copy whose tree digest differs writes nothing and reads as stale. A replay that writes
 * verifies its projected tree against the copy on disk before recording the result.
 */
export function replayLane(input: {
  root: string;
  base: string;
  threadScratch: string;
  folder: string;
  resolved?: boolean;
  resolveStart?: readonly CandidateHash[];
  expected?: string;
  checkpoint?: LaneCheckpoint;
  expectedLane?: string;
}): Replay {
  const { root, base, threadScratch, folder } = input;
  const checkpoint = input.checkpoint;
  const { plan, lane, startOf, changed } = laneState(root, base, folder, checkpoint);
  if (
    input.expectedLane !== undefined &&
    (checkpoint?.tree ?? treeDigest(lane.values())) !== input.expectedLane
  )
    throw Error('The slice copy changed after its declared checks.');
  const copy = checkpoint?.copy ?? laneCopy(folder);
  // A lane with no review chain records nothing, and all it changed is its own.
  const own =
    !checkpoint && existsSync(ownFile(folder))
      ? new Set((JSON.parse(readFileSync(ownFile(folder), 'utf8')) as Owned).own)
      : null;
  const thread = byPath(hashCandidateFiles(threadScratch, root, plan));
  const before = treeDigest(thread.values());
  if (input.expected !== undefined && input.expected !== before)
    return {
      applied: [],
      conflicts: [],
      dropped: [],
      skipped: [],
      paths: [],
      stale: true,
      tree: before,
    };
  const clean: string[] = [];
  const conflicts: string[] = [];
  const dropped =
    checkpoint?.unowned
      .filter(({ path, state }) => !same(stateOf(thread.get(path)), state))
      .map(({ path }) => path) ?? [];
  const skipped: string[] = [];
  for (const path of changed) {
    const mine = stateOf(lane.get(path));
    const theirs = stateOf(thread.get(path));
    if (same(theirs, mine)) continue;
    if (own && !own.has(path)) {
      dropped.push(path);
      continue;
    }
    const linked = !inside(threadScratch, path);
    if (!same(theirs, startOf(path)) || linked) {
      // After the resolve turn, a path the thread copy changed stays as the orchestrator left it.
      if (!input.resolved) conflicts.push(path);
      else if (linked) skipped.push(path);
      continue;
    }
    clean.push(path);
  }
  if (dropped.length && input.expectedLane !== undefined)
    throw Error(
      "The declared checks read changes outside the slice's own paths. Run the slice again.",
    );
  const blocked = blockedDestinations(threadScratch, thread, lane, clean);
  let writable = clean;
  if (input.resolved && blocked.length) {
    const affected = changed.filter((path) => blocked.some((other) => relatedPaths(path, other)));
    const left = new Set(affected);
    skipped.push(...affected.filter((path) => !skipped.includes(path)));
    writable = clean.filter((path) => !left.has(path));
  } else conflicts.push(...blocked);
  if (conflicts.length)
    return {
      applied: [],
      conflicts: conflicts.sort(),
      dropped,
      skipped,
      paths: [],
      stale: false,
      tree: before,
    };
  // The projection is the thread's tree with these exact files replaced. Check it before replay
  // writes anything. A resolve already wrote its paths into the thread copy, so check those too.
  const projected = new Map(thread);
  for (const path of writable) {
    const mine = lane.get(path);
    if (mine) projected.set(path, mine);
    else projected.delete(path);
  }
  const fromLane = new Set(writable);
  for (const { path, old, next } of changedPaths(plan, [...projected.values()]))
    if (next)
      checkSliceSyntax(fromLane.has(path) ? copy : threadScratch, next, baseBytes(root, old));
  // A legitimate shape change removes the old files before creating the new ones.
  for (const path of writable) if (!lane.has(path)) put(threadScratch, path, null);
  for (const path of writable) {
    const mine = lane.get(path);
    if (mine) put(threadScratch, path, join(copy, path), mine.mode);
  }
  const tree = writable.length ? treeDigest(hashCandidateFiles(threadScratch, root, plan)) : before;
  if (tree !== treeDigest(projected.values()))
    throw Error('The thread copy does not match the replayed slice.');
  return {
    applied: writable,
    conflicts,
    dropped,
    skipped,
    paths: input.resolveStart
      ? changesSinceResolve(input.resolveStart, projected)
      : changed.filter((path) => (!own || own.has(path)) && !skipped.includes(path)),
    stale: false,
    tree,
  };
}

/** The merge owns only changes that remain after the resolve turn and its replay. */
function changesSinceResolve(
  start: readonly CandidateHash[],
  end: ReadonlyMap<string, CandidateHash>,
) {
  const begin = byPath(start);
  return [...new Set([...begin.keys(), ...end.keys()])]
    .filter((path) => !same(stateOf(begin.get(path)), stateOf(end.get(path))))
    .sort();
}

/** The lane copy by path, where it started, and the paths it changed since, sorted. */
function laneState(root: string, base: string, folder: string, checkpoint?: LaneCheckpoint) {
  const plan = scratchPlan(root, base);
  const start = new Map(
    Object.entries(
      JSON.parse(readFileSync(startFile(folder), 'utf8')) as Record<string, StartState>,
    ),
  );
  const baseOf = new Map(plan.files.map((file) => [file.path, file]));
  const startOf = (path: string): State => {
    if (start.has(path)) return start.get(path) ?? null;
    const file = baseOf.get(path);
    return file ? { oid: file.oid, mode: file.mode } : null;
  };
  if (checkpoint) {
    const files = hashCandidateFiles(checkpoint.copy, root, plan);
    if (treeDigest(files) !== treeDigest(checkpoint.files))
      throw Error('The checked slice copy changed.');
    return { plan, lane: byPath(files), startOf, changed: checkpoint.paths, start, baseOf };
  }
  const lane = byPath(hashCandidateFiles(laneCopy(folder), root, plan));
  const paths = new Set([
    ...changedPaths(plan, [...lane.values()]).map((entry) => entry.path),
    ...start.keys(),
  ]);
  const changed = [...paths].sort().filter((path) => !same(stateOf(lane.get(path)), startOf(path)));
  return { plan, lane, startOf, changed, start, baseOf };
}

/** Review compares with the slice's start, including inherited edits to the same file. */
export function laneChanges(root: string, base: string, folder: string) {
  const { lane, changed, start, baseOf } = laneState(root, base, folder);
  const copy = laneCopy(folder);
  const entries: ListedChange[] = changed.map((path) => {
    const inherited = start.get(path);
    const old = start.has(path)
      ? inherited && { path, ...inherited, bytes: inherited.bytes ?? 0, hash: '' }
      : baseOf.get(path);
    return { path, old: old ?? undefined, next: lane.get(path) };
  });
  return scratchChanges(root, copy, base, true, { entries }, (entry) => {
    const { old } = entry;
    if (!old || !start.has(entry.path)) return readSides(root, copy, entry);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(old.oid)) return null;
    const before = join(startBytes(folder), old.oid);
    if (!existsSync(before)) return null;
    const { next } = readSides(root, copy, { ...entry, old: undefined });
    return { old: { content: readFileSync(before), mode: old.mode }, next };
  });
}

const FILE_CHARACTERS = 16_000;
const TOTAL_CHARACTERS = 48_000;

/**
 * The message of the orchestrator's one turn on a blocked slice. It runs in the thread copy and
 * gets the slice's version of each conflicting path, so it never reads the slice's own copy.
 */
export function resolveBrief(input: {
  slice: { id: number; title: string };
  brief: string | null;
  folder: string;
  conflicts: readonly string[];
  checkpoint?: LaneCheckpoint | undefined;
}): string {
  const copy = input.checkpoint?.copy ?? laneCopy(input.folder);
  let room = TOTAL_CHARACTERS;
  const files = input.conflicts.map((path) => {
    const text = readText(join(copy, path));
    if (text === null) return `${path}: the slice deleted this file, or it is not text.`;
    if (typeof text === 'number' || text.length > FILE_CHARACTERS || text.length > room)
      return `${path}: too large to quote here. Name it in your reply as not merged.`;
    room -= text.length;
    return `${path}, as the slice left it:\n\n\`\`\`\n${text.replace(/\n$/, '')}\n\`\`\``;
  });
  return [
    `Slice ${input.slice.id} (${input.slice.title}) finished, and paths in the thread copy conflict with its changes. Its other files merge into the scratch copy when your turn ends.`,
    'Merge these files by hand in the scratch copy. Keep what the scratch copy holds now and add what the slice changed. Read each file before you change it.',
    input.brief ? `The slice's brief:\n\n${input.brief}` : '',
    files.join('\n\n'),
    'When you are done, say what you merged in each file.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The first conflicts the card lists. The line names the total. */
export const listedConflicts = (paths: readonly string[]) => paths.slice(0, MAX_PLAN_CONFLICTS);

function byPath(files: readonly CandidateHash[]) {
  return new Map(files.map((file) => [file.path, file]));
}

const stateOf = (file: CandidateHash | undefined): State =>
  file ? { oid: file.oid, mode: file.mode } : null;

const same = (a: State, b: State) => a?.oid === b?.oid && a?.mode === b?.mode;

/** Whether the folder that would hold a path resolves inside the copy, through any links. */
function inside(root: string, path: string): boolean {
  const top = realpathSync(root);
  let folder = dirname(join(root, path));
  while (true) {
    try {
      const real = realpathSync(folder);
      return real === top || real.startsWith(`${top}${sep}`);
    } catch {
      // A folder that does not exist yet is made below the nearest one that does.
      const up = dirname(folder);
      if (up === folder) return false;
      folder = up;
    }
  }
}

const pathKey = (path: string) => path.normalize('NFC').toLowerCase();

function relatedPaths(left: string, right: string): boolean {
  const a = pathKey(left);
  const b = pathKey(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function blockedDestinations(
  root: string,
  thread: ReadonlyMap<string, CandidateHash>,
  lane: ReadonlyMap<string, CandidateHash>,
  clean: readonly string[],
): string[] {
  if (!clean.some((path) => lane.has(path))) return [];
  const changing = new Set(clean);
  const removing = new Set(clean.filter((path) => !lane.has(path)).map(pathKey));
  const seen = new Set<string>();
  const prefixes = new Map<string, string>();
  for (const path of thread.keys()) if (!changing.has(path)) safePath(path, seen, prefixes);
  return clean.filter((path) => {
    if (!lane.has(path)) return false;
    if (!destinationFits(root, path, removing, thread.has(path))) return true;
    try {
      safePath(path, seen, prefixes);
      return false;
    } catch {
      return true;
    }
  });
}

/** A directory can give way only if every file below it has its own replay deletion. */
function directoryClears(root: string, path: string, removing: ReadonlySet<string>): boolean {
  return readdirSync(join(root, path), { withFileTypes: true }).every((entry) => {
    const child = `${path}/${entry.name}`;
    return entry.isDirectory()
      ? directoryClears(root, child, removing)
      : entry.isFile() && removing.has(pathKey(child));
  });
}

function destinationFits(
  root: string,
  path: string,
  removing: ReadonlySet<string>,
  replacingFile: boolean,
): boolean {
  const parts = path.split('/');
  for (let end = 1; end < parts.length; end++) {
    const ancestor = parts.slice(0, end).join('/');
    const state = lstatSync(join(root, ancestor), { throwIfNoEntry: false });
    if (!state) return true;
    if (!state.isDirectory()) return state.isFile() && removing.has(pathKey(ancestor));
  }
  const state = lstatSync(join(root, path), { throwIfNoEntry: false });
  if (!state) return true;
  if (state.isFile()) return replacingFile || removing.has(pathKey(path));
  return state.isDirectory() && directoryClears(root, path, removing);
}

/** Replay has already removed the regular files. A leftover file must never be discarded here. */
function removeEmptyDirectory(path: string) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isDirectory()) throw Error('A directory still holds a file outside the replay.');
    removeEmptyDirectory(join(path, entry.name));
  }
  rmdirSync(path);
}

/** Write one regular file from `from` at `path` under `root`, or remove it when `from` is null. */
function put(root: string, path: string, from: string | null, mode?: string, flags = 0) {
  const target = join(root, path);
  const prior = lstatSync(target, { throwIfNoEntry: false });
  if (from === null) {
    if (prior && !prior.isFile()) throw Error(`${path} changed shape before replay.`);
    rmSync(target, { force: true });
    return;
  }
  const state = lstatSync(from);
  if (!state.isFile()) throw new Error(`${path} is not a regular file.`);
  if (prior?.isDirectory()) removeEmptyDirectory(target);
  else if (prior?.isFile()) rmSync(target);
  else if (prior) throw Error(`${path} changed shape before replay.`);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(from, target, flags);
  chmodSync(target, mode === '100755' ? 0o755 : 0o644);
}

/** A file's text, its size in bytes when it is too large to quote, or null for no text file. */
function readText(path: string): string | number | null {
  let fd: number;
  try {
    fd = openSyncNoFollow(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const state = fstatSync(fd);
    if (!state.isFile()) return null;
    if (state.size > FILE_CHARACTERS * 4) return state.size;
    const bytes = readFileSync(fd);
    if (bytes.includes(0)) return null;
    return bytes.toString('utf8');
  } finally {
    closeSync(fd);
  }
}
