import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ChatTurnRequest } from './adapter.ts';

// The dependency read rule (ADR 0086). Under Allow all, a turn that only reads may read and search
// the installed packages of the thread's own project without asking. Everything here fails closed:
// an ask that names a path another way, or says something this file cannot place, still asks.

const PATH_KEY = /(path|file|filename|dir|directory|folder|root|source|target|uri|url)s?$/;
const PROSE_KEYS = new Set(['description', 'explanation', 'reason', 'toolaction', 'toolsummary']);
/** A value with no folder of its own, so it cannot step through a link. `**` may lead it. */
const PLAIN_VALUE = /^(\*\*\/)*[^/\\]*$/;
const MAX_VALUES = 256;
const MAX_INPUTS = 32;
const MAX_PATHS = 256;

/** Everything a client said about one call, over every frame that named it. */
export class CallTrail {
  readonly kinds = new Set<string>();
  readonly paths = new Set<string>();
  readonly inputs: unknown[] = [];
  /** The call said more than this file keeps, so nothing about it is certain. */
  overflowed = false;

  note(update: {
    kind?: string | null | undefined;
    locations?: readonly unknown[] | null | undefined;
    rawInput?: unknown;
  }) {
    if (update.kind) this.kinds.add(update.kind);
    for (const entry of update.locations ?? []) {
      const path = (entry as { path?: unknown } | null)?.path;
      // A location nobody can read stays as an empty path, which no rule accepts.
      this.paths.add(typeof path === 'string' ? path : '');
    }
    if (update.rawInput !== undefined && update.rawInput !== null)
      this.inputs.push(update.rawInput);
    if (this.inputs.length > MAX_INPUTS || this.paths.size > MAX_PATHS) {
      this.overflowed = true;
      this.inputs.length = 0;
      this.paths.clear();
    }
  }
}

const climbs = (value: string) => value.split(/[\\/]/).includes('..');

/** The paths an input names, or null when it holds a value this rule cannot place. */
function namedPaths(input: unknown, scratch: string) {
  const paths: string[] = [];
  let values = 0;
  const walk = (value: unknown, key: string): boolean => {
    if (++values > MAX_VALUES) return false;
    if (Array.isArray(value)) return value.every((each) => walk(each, key));
    if (value && typeof value === 'object')
      return Object.entries(value).every(([name, each]) =>
        walk(each, name.toLowerCase().replace(/[^a-z]/g, '')),
      );
    // A search told to follow links can leave the folder it starts in.
    if (value === true) return !key.includes('follow');
    if (typeof value !== 'string' || value === '' || PROSE_KEYS.has(key)) return true;
    // Clients name the folder they run in. The scratch copy is that folder and adds nothing.
    if (key === 'cwd') return resolve(scratch, value) === resolve(scratch);
    if (PATH_KEY.test(key) || isAbsolute(value)) {
      paths.push(value);
      return true;
    }
    return !value.startsWith('~') && !climbs(value) && PLAIN_VALUE.test(value);
  };
  return walk(input, '') ? paths : null;
}

/**
 * Whether a call is one plain read or search that stays inside `node_modules` at the top of the
 * project. Links are followed first, so a package linked to a folder elsewhere in the checkout is
 * outside, and so is the whole of a `node_modules` that is itself a link.
 */
export function readsDependencies(root: string, scratch: string, call: CallTrail): boolean {
  const [kind, ...others] = call.kinds;
  if (call.overflowed || others.length > 0 || (kind !== 'read' && kind !== 'search')) return false;
  // A search with no input hides what it looks for.
  if (kind === 'search' && call.inputs.length === 0) return false;
  const paths = [...call.paths];
  for (const input of call.inputs) {
    const named = namedPaths(input, scratch);
    if (!named) return false;
    paths.push(...named);
  }
  if (paths.length === 0) return false;
  try {
    const modules = join(realpathSync(root), 'node_modules');
    if (realpathSync(modules) !== modules) return false;
    return paths.every((path) => {
      if (path === '' || path.startsWith('~') || path.includes('://') || climbs(path)) return false;
      const rest = relative(modules, realpathSync(resolve(scratch, path)));
      return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
    });
  } catch {
    // A path that does not exist, or that this process cannot follow, goes to the person.
    return false;
  }
}

/** Whether this turn may take a one-time yes for the call without asking the person. */
export function dependencyReadAllowed(request: ChatTurnRequest, call: CallTrail): boolean {
  if (request.readOnly !== true) return false;
  const root = request.dependencyRoot?.() ?? null;
  return root !== null && readsDependencies(root, request.scratch.directory, call);
}
