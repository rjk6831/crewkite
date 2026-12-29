import { createHash } from 'node:crypto';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

// A provider's client, and the Git it starts, run what some files in the copy tell them to, and
// they do it outside the sandbox. By day a person reads such a change. While nobody is there a
// program in the sandbox could write one of these files and leave the sandbox through the next
// client. So CrewKite keeps a copy of them before a turn or a check starts and puts back what
// changed when it ends. A link that leads out of the copy goes too, since a client that follows it
// reads or writes there with the person's own access (Proposed ADR 0091).

const SETTINGS = [
  '.agents',
  '.antigravity',
  '.claude',
  '.codex',
  '.gemini',
  '.grok',
  '.mcp.json',
] as const;
const GIT = '.git';
/** Git takes a folder with all three for a repository, whatever the folder is called. */
const REPOSITORY = ['HEAD', 'objects', 'refs'];
/** The names as a sentence of a turn's framing lists them. */
export const HELD_NAMES = [...SETTINGS, GIT].join(', ');
// A settings file this large is put back each time. Reading it to compare would hold the controller.
const COMPARED_BYTES = 16 * 1024 * 1024;

const settings = new Set<string>(SETTINGS);
/** Whether a client or Git runs what a file or folder of this name says. */
export const isClientSetting = (name: string) =>
  settings.has(name.toLowerCase()) || name.toLowerCase() === GIT;
const state = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const remove = (path: string) => rmSync(path, { recursive: true, force: true });
const named = (copy: string, wanted: (name: string) => boolean) =>
  readdirSync(copy).filter((name) => wanted(name.toLowerCase()));
const gits = (copy: string) => named(copy, (name) => name === GIT);
const parts = (copy: string) => REPOSITORY.filter((name) => state(join(copy, name)));

/** The kernel's own reading. The other one drops `a/..` as text, and `a` can be a link. */
const real = realpathSync.native;
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

/**
 * Where a link leads, as the kernel would follow it. A part with nothing there stays as it is
 * written. Null when nobody can say, such as for a `..` below a missing folder.
 */
function lead(link: string): string | null {
  const target = readlinkSync(link);
  const names = target.split(sep);
  const start = isAbsolute(target) ? '' : dirname(link);
  for (let at = names.length; at > 0; at--)
    try {
      const rest = names.slice(at);
      return rest.includes('..')
        ? null
        : join(real([start, ...names.slice(0, at)].join(sep) || sep), ...rest);
    } catch {
      // Nothing is there yet. A program could put a file there.
    }
  return names.includes('..') ? null : join(start || sep, ...names);
}

/**
 * The settings of a copy, and every place in it that a link among them leads to. A link that leads
 * out of the copy adds nothing, since no program in the sandbox writes there.
 */
function places(copy: string): string[] {
  const root = realpathSync(copy);
  const found = new Set<string>();
  const visit = (path: string) => {
    const full = join(root, path);
    const entry = state(full);
    if (entry?.isDirectory()) for (const name of readdirSync(full)) visit(join(path, name));
    if (!entry?.isSymbolicLink()) return;
    const target = lead(full);
    if (target === null) throw new Error(`CrewKite cannot tell where the link ${path} leads.`);
    const place = relative(root, target);
    if (place === '')
      throw new Error(`The link ${path} leads to the whole copy, so CrewKite cannot guard it.`);
    if (place === '..' || place.startsWith(`..${sep}`) || isAbsolute(place)) return;
    add(place);
  };
  const add = (path: string) => {
    if (found.has(path)) return;
    found.add(path);
    visit(path);
  };
  for (const name of named(root, (name) => settings.has(name))) add(name);
  return [...found];
}

/** Each file and link in `place`, with a mark that says what it holds. No link is followed. */
function read(root: string, place: string, into: Map<string, string>) {
  const full = join(root, place);
  const entry = state(full);
  if (!entry) return;
  if (entry.isDirectory()) {
    for (const name of readdirSync(full)) read(root, join(place, name), into);
    return;
  }
  into.set(
    place,
    entry.isSymbolicLink()
      ? `link ${readlinkSync(full)}`
      : entry.isFile() && entry.size <= COMPARED_BYTES
        ? `${entry.mode & 0o111} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`
        : `${root} ${entry.size}`,
  );
}
const entries = (root: string, from: readonly string[]) => {
  const into = new Map<string, string>();
  for (const place of from) read(root, place, into);
  return into;
};

/**
 * Removes what stands where a folder above `path` was, such as a link a program left there. Putting
 * a file back through one would write wherever it leads.
 */
function clearWay(copy: string, path: string) {
  let folder = copy;
  for (const name of dirname(path).split(sep)) {
    if (name === '.') return;
    folder = join(folder, name);
    if (state(folder)?.isDirectory() === false) remove(folder);
  }
}

type Link = Readonly<{ path: string; target: string }>;
/** What a program in the sandbox can read without a link, and the folders it may write. */
export type Reach = Readonly<{ shows: (file: string) => boolean; own: readonly string[] }>;
const NO_REACH: Reach = { shows: () => false, own: [] };

/** A file whose bytes depend on who reads it, such as the environment of a program. */
const PROCESS_FILES = ['/proc', '/sys', '/dev'];

/**
 * The links of a copy that lead out of it to something a program in the sandbox has no other way
 * to. A tool often links a file it uses, such as the Python of a virtual environment, and that
 * stays. A folder does not, since a client could write a new file in it.
 */
function strays(copy: string, { shows, own }: Reach): Link[] {
  const root = real(copy);
  const found: Link[] = [];
  const writable = [root, ...own.filter((folder) => state(folder)).map((folder) => real(folder))];
  const harmless = (target: string) => {
    if (writable.some((folder) => inside(folder, target)) || target === '/dev/null') return true;
    return (
      !!state(target)?.isFile() &&
      !PROCESS_FILES.some((folder) => inside(folder, target)) &&
      shows(target)
    );
  };
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isSymbolicLink()) {
        const target = lead(path);
        if (target === null || !harmless(target))
          found.push({ path: relative(root, path), target: readlinkSync(path) });
      }
    }
  };
  walk(root);
  return found;
}

type Kept = Readonly<{
  places: readonly string[];
  repository: readonly string[];
  links: readonly Link[];
}>;

/** What CrewKite undid: the settings it put back and the links it removed. */
export type Undone = Readonly<{ settings: readonly string[]; links: readonly string[] }>;
const NOTHING: Undone = { settings: [], links: [] };

/** The copies a program of this process runs in, with their settings kept. */
const open = new Set<string>();

/** The settings of one scratch copy. What is kept lies beside the copy, where no sandbox shows it. */
export class ClientSettings {
  private readonly copy: string;
  private readonly aside: string;
  private readonly reach: Reach;

  constructor(copy: string, reach: Reach = NO_REACH) {
    this.copy = copy;
    this.reach = reach;
    this.aside = join(dirname(copy), `.held-${basename(copy)}`);
  }

  /** Undoes what a program changed that CrewKite went down with. Nothing while one runs here now. */
  static recover(copy: string, reach?: Reach): Undone {
    return open.has(copy) ? NOTHING : new ClientSettings(copy, reach).release();
  }

  /** The paths a program in the sandbox must not write, there or not. */
  paths(): string[] {
    const root = real(this.copy);
    return [...new Set([...SETTINGS, GIT, ...places(this.copy)])].map((path) => join(root, path));
  }

  /**
   * Keeps the settings before a program starts, and moves a repository out of the copy. What a
   * program changed that CrewKite went down with is undone first, and its paths come back.
   */
  hold(): Undone {
    const undone = this.release();
    const kept: Kept = {
      places: places(this.copy),
      repository: parts(this.copy),
      links: strays(this.copy, this.reach),
    };
    const next = `${this.aside}-new`;
    remove(next);
    mkdirSync(join(next, 'settings'), { recursive: true, mode: 0o700 });
    for (const path of entries(this.copy, kept.places).keys())
      this.put(this.copy, join(next, 'settings'), path);
    writeFileSync(join(next, 'kept.json'), JSON.stringify(kept));
    renameSync(next, this.aside);
    open.add(this.copy);
    // Moved last, so a stop before this line leaves the repository where it was.
    mkdirSync(join(this.aside, 'git'));
    for (const name of gits(this.copy))
      renameSync(join(this.copy, name), join(this.aside, 'git', name));
    return undone;
  }

  private put(from: string, to: string, path: string) {
    const [source, target] = [join(from, path), join(to, path)];
    clearWay(to, path);
    remove(target);
    mkdirSync(dirname(target), { recursive: true });
    const entry = state(source);
    if (entry?.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
    // Reading a pipe would wait for a writer. One is not kept.
    else if (entry?.isFile()) copyFileSync(source, target);
  }

  /** Undoes what changed since `hold`. The settings stay kept. */
  undo(): Undone {
    if (!state(this.aside)) return NOTHING;
    const kept = JSON.parse(readFileSync(join(this.aside, 'kept.json'), 'utf8')) as Kept;
    const settings = this.putBack(kept);
    return { settings, links: this.unlink(kept.links) };
  }

  /**
   * Removes the links that lead out of the copy and were not there at `hold`. Those that name such
   * a place themselves go first, since a link of the project can lead through one of them.
   */
  private unlink(before: readonly Link[]): string[] {
    const root = real(this.copy);
    const known = new Set(before.map(({ path, target }) => `${path}\0${target}`));
    const gone: string[] = [];
    for (;;) {
      const found = strays(this.copy, this.reach).filter(
        ({ path, target }) => !known.has(`${path}\0${target}`),
      );
      if (!found.length) return gone.sort();
      const direct = found.filter(
        ({ path, target }) =>
          !inside(root, isAbsolute(target) ? join(target) : join(root, dirname(path), target)),
      );
      for (const { path } of direct.length ? direct : found) {
        remove(join(root, path));
        gone.push(path);
      }
    }
  }

  private putBack(kept: Kept): string[] {
    const from = join(this.aside, 'settings');
    const changed = new Set<string>();
    // A link above a place would lead the reading out of the copy.
    for (const place of kept.places) clearWay(this.copy, place);
    const before = entries(from, kept.places);
    const now = entries(this.copy, [
      ...new Set([...kept.places, ...named(this.copy, (name) => settings.has(name))]),
    ]);
    for (const [path, mark] of now)
      if (before.get(path) !== mark) {
        remove(join(this.copy, path));
        changed.add(path);
      }
    for (const [path, mark] of before)
      if (now.get(path) !== mark) {
        this.put(from, this.copy, path);
        changed.add(path);
      }
    for (const name of gits(this.copy)) {
      remove(join(this.copy, name));
      changed.add(name);
    }
    const made = parts(this.copy);
    if (made.length === REPOSITORY.length)
      for (const name of made.filter((part) => !kept.repository.includes(part))) {
        remove(join(this.copy, name));
        changed.add(name);
      }
    return [...changed].sort();
  }

  /** A process may still run in the copy. What is kept stays for the next start to put back. */
  leave(): void {
    open.delete(this.copy);
  }

  /** Undoes what changed and keeps nothing. For the end of a program, and after a crash. */
  release(): Undone {
    const undone = this.undo();
    const git = join(this.aside, 'git');
    if (state(git))
      for (const name of readdirSync(git)) renameSync(join(git, name), join(this.copy, name));
    remove(this.aside);
    open.delete(this.copy);
    return undone;
  }
}
