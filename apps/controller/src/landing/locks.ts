import { basename, posix } from 'node:path';

// What a lock file installs, for the rule that lets new packages land where GitHub's advisories
// know no hole in them. An advisory goes by the name of a package, and a lock file can put other
// code behind a name without leaving the registry. So a change to one has to read whole: every
// entry it touches is fetched under its own name and version, with a hash. Anything else waits.

/** The packages a change adds to a lock file, as name@version, or the entry nobody could match. */
export type LockRead = { added: string[] } | { reason: string };
type Fields = Record<string, unknown>;

const NAME = String.raw`(?:@[a-z0-9~-][\w.~-]*/)?[a-zA-Z0-9~-][\w.~-]*`;
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?`;
/** pnpm writes the peers a package was resolved with after its version. */
const PEERS = String.raw`(?:\([^\s'"]*\))?`;
const whole = (pattern: string) => new RegExp(`^${pattern}$`);
const IS_NAME = whole(NAME);
const IS_VERSION = whole(VERSION);
const IS_HASH = /^sha512-[A-Za-z0-9+/]{86}==$/;
/** One bound of a range, as ^1.2.0 or >=20. */
const BOUND = String.raw`(?:[\^~=]|[<>]=?)?\s?\d+(?:\.(?:\d+|x|\*)){0,2}(?:-[\w.-]+)?`;
/** A tag, an address, a folder, an archive or another package's name is no range. */
const IS_RANGE = whole(
  String.raw`(?!.*\.(?:tgz|tar|gz)$)${BOUND}(?:\s+(?:(?:\|\||-)\s+)?${BOUND})*`,
);
const RANGE_FIELDS = 'dependencies devDependencies optionalDependencies peerDependencies'.split(
  ' ',
);
const REGISTRY = 'https://registry.npmjs.org';

/** An object as JSON text holds it. Null when the text is anything else. */
export function objectIn(text: string): Fields | null {
  try {
    return fields(JSON.parse(text));
  } catch {
    return null;
  }
}
const fields = (value: unknown): Fields | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : null;
const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
/** The keys that differ between two objects. */
const moved = (old: Fields, next: Fields) =>
  [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(
    (key) => !same(old[key], next[key]),
  );

/** The first dependency of a package.json that asks for anything but a version, in words. */
export function oddRange(old: Fields, next: Fields, only: ReadonlySet<string>): string | null {
  for (const field of moved(old, next)) {
    if (!only.has(field)) continue;
    if (!RANGE_FIELDS.includes(field))
      return `The change touches ${field}, which decides what installs.`;
    const [had, has] = [fields(old[field] ?? {}), fields(next[field] ?? {})];
    if (!had || !has) return `CrewKite cannot read ${field}.`;
    for (const name of moved(had, has)) {
      const range = has[name];
      if (range === undefined) continue;
      if (!IS_NAME.test(name) || typeof range !== 'string' || !IS_RANGE.test(range))
        return `${name} is asked for as ${JSON.stringify(range)}, which is no plain version.`;
    }
  }
  return null;
}

const READERS: [RegExp, (before: string, after: string) => LockRead][] = [
  [/^package-lock\.json$/i, npmLock],
  [/^pnpm-lock\.yaml$/i, pnpmLock],
];
const readerOf = (path: string) => READERS.find(([name]) => name.test(basename(path)))?.[1];
/** Whether CrewKite follows this kind of lock file. Every other one waits. */
export const isLock = (path: string) => readerOf(path) !== undefined;

/** What a changed lock file adds, or why it waits. */
export function readLock(path: string, before: string | null, after: string | null): LockRead {
  const read = readerOf(path);
  if (!read) return { reason: 'CrewKite follows package-lock.json and pnpm-lock.yaml only.' };
  if (before === null || after === null) return { reason: 'A lock file came or went.' };
  return read(before, after);
}

/**
 * Why a hash cannot belong to a package, by the ones the file has. An install may take files it
 * has already by their hash alone, so the hash of one package would bring it in as another.
 */
function hashOdd(id: string, hash: string, hashes: Map<string, string>): string | null {
  if ((hashes.get(id) ?? hash) !== hash) return `${id} has another hash than before.`;
  if ([...hashes].some(([other, its]) => its === hash && other !== id))
    return `${id} has the hash of another package.`;
  hashes.set(id, hash);
  return null;
}

type NpmEntry = { key: string; name: string; entry: Fields };
/** The installed packages of an npm lock file. The rest of its entries are the project's own. */
const npmEntries = (packages: Fields): NpmEntry[] =>
  Object.entries(packages).flatMap(([key, value]) => {
    const name = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key)?.[1];
    return name === undefined ? [] : [{ key, name, entry: fields(value) ?? {} }];
  });
const idOf = ({ name, entry }: NpmEntry) => `${name}@${entry.version}`;
const archive = (name: string, version: unknown) => `/${name}/-/${basename(name)}-${version}.tgz`;

function npmLock(before: string, after: string): LockRead {
  const [old, next] = [objectIn(before), objectIn(after)];
  const [had, has] = [fields(old?.packages), fields(next?.packages)];
  if (!old || !next || !had || !has || next.lockfileVersion !== 3)
    return { reason: 'CrewKite follows version 3 of this file, which npm 9 and later write.' };
  const beside = moved(old, next).find((key) => key !== 'packages');
  if (beside !== undefined) return { reason: `The change touches ${beside} in the lock file.` };
  const past = npmEntries(had);
  const now = new Map(npmEntries(has).map((read) => [read.key, read]));
  // A registry of the project's own keeps its address. A new one waits.
  const registries = new Set([REGISTRY]);
  for (const { name, entry } of past) {
    const end = archive(name, entry.version);
    if (typeof entry.resolved === 'string' && /^https:.*\.tgz$/.test(entry.resolved))
      if (entry.resolved.endsWith(end)) registries.add(entry.resolved.slice(0, -end.length));
  }
  const listed = new Set(past.map(idOf));
  const hashes = new Map(
    past.flatMap((one) =>
      typeof one.entry.integrity === 'string' ? [[idOf(one), one.entry.integrity]] : [],
    ),
  );
  const added = new Set<string>();
  for (const key of moved(had, has)) {
    if (!(key in has)) continue;
    const read = now.get(key);
    const own = [fields(had[key]), fields(has[key])];
    if (!read) {
      // The project itself or a package in it, which repeats what its package.json asks for.
      if (!own[0] || !own[1]) return { reason: `${key || 'The project'} came as a new entry.` };
      const touched = new Set(moved(own[0], own[1]));
      const odd = oddRange(own[0], own[1], touched);
      if (odd) return { reason: odd };
      continue;
    }
    const id = idOf(read);
    const reason =
      npmOdd(read, registries, past) ?? hashOdd(id, String(read.entry.integrity), hashes);
    if (reason) return { reason };
    if (!listed.has(id)) added.add(id);
  }
  return { added: [...added] };
}

/** Why one entry of an npm lock file may install something else than it says. */
function npmOdd(
  { name, entry }: NpmEntry,
  registries: ReadonlySet<string>,
  past: readonly NpmEntry[],
): string | null {
  const { version, resolved, integrity } = entry;
  if (!IS_NAME.test(name) || typeof version !== 'string' || !IS_VERSION.test(version))
    return `${name} has no plain name and version.`;
  // `name` puts another package under this one's folder. A link or a bundled one is not fetched.
  if (entry.name !== undefined && entry.name !== name)
    return `${name} stands for another package, ${JSON.stringify(entry.name)}.`;
  if (entry.link || entry.inBundle || typeof resolved !== 'string')
    return `${name} ${version} names no place it is fetched from.`;
  const end = archive(name, version);
  if (!resolved.endsWith(end) || !registries.has(resolved.slice(0, -end.length)))
    return `${name} ${version} is fetched from ${resolved}, which is not its place in a registry this file used before.`;
  if (typeof integrity !== 'string' || !IS_HASH.test(integrity))
    return `${name} ${version} has no hash to check it by.`;
  const before = past.filter((other) => other.name === name);
  if (entry.hasInstallScript && !before.some((other) => other.entry.hasInstallScript))
    return `${name} ${version} runs a program of its own when it is installed.`;
  // npm links what the lock file says, so any file could stand in for a tool the checks run.
  if (entry.bin === undefined || before.some((other) => same(other.entry.bin, entry.bin)))
    return null;
  const programs = Object.keys(fields(entry.bin) ?? {});
  const taken = past.some(({ entry: { bin } }) => programs.some((it) => it in (fields(bin) ?? {})));
  return before.length || taken || !programs.length
    ? `${name} ${version} installs its programs under other names or from other files than before.`
    : null;
}

type Section = Map<string, string[]>;
/** The sections of a pnpm lock file, each with its entries and their lines. Null for a repeat. */
function pnpmSections(text: string): Map<string, Section> | null {
  const sections = new Map<string, Section>();
  let section: Section | undefined;
  let entry: string[] | undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (/^\S/.test(line)) {
      if (sections.has(line)) return null;
      section = new Map();
      entry = undefined;
      sections.set(line, section);
    } else if (/^ {2}\S/.test(line)) {
      if (!section || section.has(line)) return null;
      entry = [];
      section.set(line, entry);
    } else {
      if (!entry) return null;
      entry.push(line);
    }
  }
  return sections;
}

/** A key with both of its quotes or none, since one alone would run on into the next lines. */
const key = (text: string) => `(?<quote>'?)${text}\\k<quote>`;
const KEY = key(`(?<name>${NAME})`);
const PACKAGE = whole(` {2}${key(`(?<name>${NAME})@(?<version>${VERSION})`)}:`);
const SNAPSHOT = whole(` {2}${key(`${NAME}@${VERSION}${PEERS}`)}:(?: \\{\\})?`);
const RESOLUTION = /^ {4}resolution: \{integrity: (sha512-[A-Za-z0-9+/]{86}==)\}$/;
/** A value that YAML reads as text and that ends on its line. */
const PLAIN = String.raw`(?:'(?:[^']|'')*'|[^\s'"&*!|>{}[\]#%@\x60?:,-][^#:{}[\]]*)`;
const PACKAGE_LINE = [
  RESOLUTION,
  /^ {4}(?:engines: \{[^{}#]*\}|(?:cpu|os|libc): \[[^[\]#]*\]|hasBin: true)$/,
  whole(` {4}deprecated: ${PLAIN}`),
  /^ {4}(?:peerDependencies|peerDependenciesMeta):$/,
  whole(` {6}${KEY}:(?: ${PLAIN})?`),
  /^ {8}optional: true$/,
];
const SNAPSHOT_LINE = [
  /^ {4}(?:dependencies|optionalDependencies|transitivePeerDependencies):$/,
  /^ {4}optional: true$/,
  whole(` {6}${KEY}: ${VERSION}${PEERS}`),
  whole(` {6}- ${KEY}`),
];
const odd = (lines: readonly string[], rules: readonly RegExp[]) =>
  lines.find((line) => !rules.some((rule) => rule.test(line)));

const hashesIn = (lines: readonly string[]) =>
  lines.flatMap((line) => RESOLUTION.exec(line)?.[1] ?? []);

function pnpmLock(before: string, after: string): LockRead {
  // pnpm keeps its own version in a document of its own, ahead of the one of the project.
  const [old, next] = [before, after].map((text) => text.split(/^---\n/m));
  const [was, is] = [pnpmSections(old.pop() ?? ''), pnpmSections(next.pop() ?? '')];
  if (!same(old, next)) return { reason: 'The change moves pnpm itself.' };
  if (!was || !is) return { reason: 'CrewKite cannot read this file.' };
  const added: string[] = [];
  const hashes = new Map(
    [...(was.get('packages:') ?? [])].flatMap(([start, lines]) => {
      const { name, version } = PACKAGE.exec(start)?.groups ?? {};
      return name
        ? hashesIn(lines).map((hash): [string, string] => [`${name}@${version}`, hash])
        : [];
    }),
  );
  for (const title of new Set([...was.keys(), ...is.keys()])) {
    const [had, has] = [was.get(title), is.get(title)];
    const list = (section: Section | undefined) => section && [...section];
    if (same(list(had), list(has))) continue;
    if (!had || !has || !/^(?:importers|packages|snapshots):$/.test(title))
      return { reason: `The change touches ${title} in the lock file.` };
    for (const [start, lines] of has) {
      const past = had.get(start);
      if (past && same(past, lines)) continue;
      const at = start.trim().replace(/:.*$/, '');
      if (title === 'importers:') {
        const reason = importerOdd(past ?? [], lines);
        if (reason) return { reason };
        continue;
      }
      const isPackage = title === 'packages:';
      const read = (isPackage ? PACKAGE : SNAPSHOT).exec(start);
      const line = odd(lines, isPackage ? PACKAGE_LINE : SNAPSHOT_LINE);
      if (!read || line !== undefined)
        return { reason: `CrewKite cannot match ${at}${line ? `, for ${line.trim()}` : ''}.` };
      if (!isPackage) continue;
      const id = `${read.groups?.name}@${read.groups?.version}`;
      const [hash, more] = hashesIn(lines);
      if (!hash || more) return { reason: `${id} has no hash to check it by.` };
      const reason = hashOdd(id, hash, hashes);
      if (reason) return { reason };
      if (!past) added.push(id);
    }
  }
  return { added };
}

type Asked = Map<string, { name: string; specifier?: string; version?: string }>;
/** What one folder of the project asks for, by group and name, and the lines that say more. */
function importer(lines: readonly string[]): { asked: Asked; rest: string[] } {
  const asked: Asked = new Map();
  const rest: string[] = [];
  let group = '';
  let item = '';
  for (const line of lines) {
    const said = /^ {8}(specifier|version): (.+)$/.exec(line);
    const one = asked.get(item);
    if (said && one) {
      asked.set(item, { ...one, [said[1]]: said[2].replace(/^'([^']*)'$/, '$1') });
      continue;
    }
    item = '';
    const name = IMPORTED.exec(line)?.groups?.name;
    if (name && group) {
      item = `${group} ${name}`;
      asked.set(item, { name });
    } else if (/^ {4}(?:dependencies|devDependencies|optionalDependencies):$/.test(line))
      group = line.trim();
    else rest.push(line);
  }
  return { asked, rest };
}
const IMPORTED = whole(` {6}${KEY}:`);
const IS_INSTALLED = whole(`${VERSION}${PEERS}`);

/** Why the packages one folder of the project asks for may be others than they say. */
function importerOdd(before: readonly string[], after: readonly string[]): string | null {
  const [old, next] = [importer(before), importer(after)];
  if (!same(old.rest, next.rest)) return 'CrewKite cannot match what a folder asks for.';
  for (const [item, one] of next.asked) {
    const past = old.asked.get(item);
    if (same(past, one)) continue;
    const { name, specifier = '', version = '' } = one;
    if (past?.specifier !== specifier && !IS_RANGE.test(specifier))
      return `${name} is asked for as ${specifier || 'nothing'}, which is no plain version.`;
    if (!IS_INSTALLED.test(version))
      return `${name} installs ${version || 'nothing'}, which is no plain version.`;
  }
  return null;
}

type File = { path: string; before: string | null; after: string | null };
/** The range a lock file has for a package that a folder beside or under it asks for. */
function lockedRange(lock: File, folder: string, name: string): unknown {
  const text = lock.after ?? '';
  const at = posix.relative(posix.dirname(lock.path), folder);
  if (readerOf(lock.path) === npmLock) {
    const entry = fields(fields(objectIn(text)?.packages)?.[at]);
    return RANGE_FIELDS.map((field) => fields(entry?.[field])?.[name]).find(Boolean);
  }
  const own = pnpmSections(text.split(/^---\n/m).pop() ?? '')?.get('importers:');
  const lines = own?.get(`  ${at || '.'}:`) ?? [];
  return [...importer(lines).asked.values()].find((one) => one.name === name)?.specifier;
}

/** Why a changed package.json could install a version that no changed lock file names. */
export function unlocked({ path, before, after }: File, locks: readonly File[]): string | null {
  const [old, next] = [objectIn(before ?? ''), objectIn(after ?? '')];
  if (!old || !next) return null;
  for (const field of RANGE_FIELDS) {
    const has = fields(next[field]) ?? {};
    for (const name of moved(fields(old[field]) ?? {}, has)) {
      if (has[name] === undefined) continue;
      if (!locks.some((lock) => lockedRange(lock, posix.dirname(path), name) === has[name]))
        return `No lock file in this change has ${name} as this file asks for it.`;
    }
  }
  return null;
}
