import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// What a coding client reads its hooks, servers and rules from, at any depth of a project. Some
// clients start what such a file names with no question, and the next turn may run on another one.
const NAMES = new Set([
  '.agent',
  '.agents',
  '.antigravity',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.grok',
  '.mcp.json',
  '_agent',
  '_agents',
]);

/**
 * Whether an edit of `path` in the copy changes what a client runs by itself. Nobody can read such
 * a file at night before it counts, so an edit of one is refused then. A path that cannot be
 * followed counts.
 */
export function changesClientSettings(copy: string, path: string): boolean {
  // A Mac's disk does not mind the case of a name.
  const named = (from: string, to: string) => {
    const inside = relative(from, to);
    return isAbsolute(inside) || inside.split(sep).some((name) => NAMES.has(name.toLowerCase()));
  };
  const written = resolve(copy, path);
  if (named(copy, written)) return true;
  // A link in the copy can lead to one under another name.
  try {
    let there = written;
    while (!lstatSync(there, { throwIfNoEntry: false })) there = dirname(there);
    const real = join(realpathSync.native(there), relative(there, written));
    return named(realpathSync.native(copy), real);
  } catch {
    return true;
  }
}
