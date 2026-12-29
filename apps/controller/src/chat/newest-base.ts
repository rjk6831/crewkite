import { posix } from 'node:path';
import { git } from '../host/source.ts';
import { isClientSetting } from './client-settings.ts';

// Where work that nobody watches starts when changes merge on their own. The project's own commit
// stays behind then, because CrewKite never moves the person's checkout, and a run that starts from
// it does not see what the run before it merged (Proposed ADR 0104).

const LINK = '120000';
type Entry = { mode: string; kind: string; oid: string; path: string };

/** The entries of a commit, at its top or under one path. */
function entries(root: string, commit: string, under?: string): Entry[] {
  const args = ['--literal-pathspecs', 'ls-tree', '-z', ...(under ? ['-r'] : []), commit];
  return git(root, under ? [...args, '--', under] : args)
    .toString('utf8')
    .split('\0')
    .flatMap((line) => {
      const match = /^(\d+) (\w+) ([a-f0-9]+)\t(.+)$/s.exec(line);
      return match ? [{ mode: match[1], kind: match[2], oid: match[3], path: match[4] }] : [];
    });
}

/**
 * The paths of a commit that a client reads its settings from: the ones with such a name at the
 * top, and where links among them lead. Null when a link leads somewhere this cannot follow.
 */
function settingPaths(root: string, commit: string): string[] | null {
  const places = entries(root, commit)
    .map(({ path }) => path)
    .filter(isClientSetting);
  for (const place of places) {
    const found = entries(root, commit, place);
    if (!found.length) return null;
    for (const { mode, oid, path } of found) {
      if (mode !== LINK) continue;
      const target = git(root, ['cat-file', 'blob', oid]).toString('utf8');
      const to = posix.join(posix.dirname(path), target);
      // What lies outside the project did not come with the commit.
      if (posix.isAbsolute(target) || to === '..' || to.startsWith('../')) continue;
      const next = to.replace(/\/$/, '');
      if (next === '.') return null;
      if (!places.includes(next)) places.push(next);
    }
  }
  return places;
}

/**
 * `tip`, when work can start from it in place of the project's own commit. Null when the project
 * is there already or holds commits the tip does not have. Null too when a file that a client or
 * Git would run came in, because the person has not pulled that onto this computer yet.
 */
export function newestStart(root: string, tip: string): string | null {
  const read = (...args: string[]) => git(root, args).toString('utf8');
  const head = read('rev-parse', '--verify', 'HEAD^{commit}').trim();
  if (head === tip || read('merge-base', head, tip).trim() !== head) return null;
  const changed = read('diff-tree', '-r', '-z', '--name-only', '--no-renames', head, tip)
    .split('\0')
    .filter(Boolean);
  if (changed.some((path) => path.split('/').some(isClientSetting))) return null;
  const places = settingPaths(root, tip)?.map((place) => place.toLowerCase());
  if (!places) return null;
  const inside = (path: string) =>
    places.some((place) => path === place || path.startsWith(`${place}/`));
  return changed.some((path) => inside(path.toLowerCase())) ? null : tip;
}
