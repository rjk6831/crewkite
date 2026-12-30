import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

// A provider's client may run or start something by itself because of a file in the folder it works
// in. The person sees such files once and answers for them. This module reads them for the question
// and gives the answer something to hold on to: a digest that changes with any of them.

/**
 * What a client would act on by itself in one copy: where each file is, and one digest over all of
 * them. The digest is null when CrewKite cannot show them, so nobody can have allowed them.
 */
export type ClientFiles = Readonly<{
  paths: readonly string[];
  digest: string | null;
  /** The contents of the files, as the question shows them. */
  text: string;
  /** False when `text` holds only the start of the contents. */
  whole: boolean;
}>;

// A project's own settings are a few short files. More than this is not something to read and allow.
const MOST_FILES = 200;
const MOST_BYTES = 2 * 1024 * 1024;
/** Each word is looked up on the disk, so a long file must not hold up the controller. */
const MOST_WORDS = 10_000;
/** A `permission.requested` event takes this much detail. */
const DETAIL = 16_384;
/** The question carries every name. Names past this are not something to read and allow. */
const MOST_NAMES = 32_768;
/** Every file of a folder counts, also one the client would only read. */
const NOTHING = /(?!)/;

/**
 * Every file and link at `path` in the copy and below it, by the name the disk has for it, with where
 * the client finds it under `path`. A link counts itself, and then what it opens inside the copy
 * counts too. `text` names what the client only reads.
 */
export function present(
  root: string,
  path: string,
  text: RegExp,
  found = new Map<string, string>(),
  named = '',
): Map<string, string> {
  const place = join(root, path);
  const state = lstatSync(place, { throwIfNoEntry: false });
  if (!state || text.test(named) || found.has(path)) return found;
  if (state.isDirectory()) {
    for (const name of readdirSync(place).sort())
      present(root, `${path}/${name}`, text, found, named ? `${named}/${name}` : name);
    return found;
  }
  found.set(path, named);
  if (!state.isSymbolicLink()) return found;
  const inside = insideOf(root, place);
  return inside ? present(root, inside, text, found, named) : found;
}

/** Where a place is after links, relative to the copy. Null for the copy itself and outside it. */
function insideOf(root: string, place: string): string | null {
  try {
    const inside = relative(root, realpathSync.native(place));
    return inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)
      ? inside.split(sep).join('/')
      : null;
  } catch {
    return null;
  }
}

// The settings can name a file as one argument, or as a word in a command. Keep both readings.
// No shell runs here. Only literal folders and the variable for the project root are useful.
const projectPath = (name: string) => name.replace(/^\$\w*\//, '');
const unknownFolder = (path: string) =>
  path.length > 1024 || /[$`*?]/.test(path.replace(/^\$PROJECT\//, ''));

function* commandPaths(value: string, cwd: string): Generator<string | null> {
  const at = (folder: string, name: string) =>
    name !== projectPath(name) ? projectPath(name) : join(folder, name);
  if (value && value.length <= 1024) yield at(cwd, value);
  let folder = cwd;
  let changing = false;
  for (const match of value.matchAll(/"([^"]*)"|'([^']*)'|(?:\\ |[^\s"';|&])+/g)) {
    const word = match[1] ?? match[2] ?? match[0].replaceAll('\\ ', ' ');
    if (changing) {
      if (!word || word === '-' || unknownFolder(word)) {
        yield null;
        return;
      }
      folder = at(folder, word);
      if (folder.length > 1024) {
        yield null;
        return;
      }
      changing = false;
    } else if (word === 'cd' && value !== word) changing = true;
    else if (word && word.length <= 1024) yield at(folder, word);
  }
  if (changing) yield null;
}

function* jsonPaths(value: unknown, cwd = '', depth = 0): Generator<string | null> {
  if (depth > 64) yield null;
  else if (typeof value === 'string') yield* commandPaths(value, cwd);
  else if (value && typeof value === 'object') {
    if ('cwd' in value) {
      if (typeof value.cwd !== 'string' || unknownFolder(value.cwd)) {
        yield null;
        return;
      }
      cwd = projectPath(value.cwd);
    }
    for (const [key, item] of Object.entries(value))
      if (key !== 'cwd') yield* jsonPaths(item, cwd, depth + 1);
  }
}

function* settingPaths(path: string, content: string): Generator<string | null> {
  if (/\.json$/i.test(path)) {
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      // A partial list from a broken hook or server file cannot carry an answer.
      if (/(^|\/)(hooks|mcp_config|plugins)\.json$/i.test(path)) yield null;
      return;
    }
    yield* jsonPaths(value);
  } else if (/\.toml$/i.test(path)) {
    // A server's working folder can come after its arguments. Keep it local to that table.
    for (const table of content.split(/^[ \t]*\[+[ \t]*["'\w-][^\n]*\][ \t]*(?:#[^\n]*)?$/m)) {
      const values = new Set<string>();
      let cwd = '';
      for (const part of table.matchAll(
        /#[^\n]*|(?:(\bcwd\b|"cwd"|'cwd')\s*=\s*)?("(?:\\.|[^"\\\n])*"|'[^'\n]*')/g,
      )) {
        if (!part[2]) continue;
        const word = part[2];
        let name: string;
        try {
          name = word.startsWith("'") ? word.slice(1, -1) : JSON.parse(word);
        } catch {
          yield null;
          return;
        }
        if (part[1]) {
          if (unknownFolder(name)) {
            yield null;
            return;
          }
          cwd = projectPath(name);
        } else values.add(name);
        if (values.size > MOST_WORDS) {
          yield null;
          return;
        }
      }
      for (const value of values) yield* commandPaths(value, cwd);
    }
  }
}

/**
 * Reads the files a client opens by itself, and with them the files of the copy that they name, such
 * as a hook's script. One step only: what a script calls in turn is the project's own code.
 */
export function readClientFiles(scratch: string, opened: Iterable<string>): ClientFiles {
  const root = realpathSync.native(scratch);
  const read = new Map<string, Buffer | string>();
  let bytes = 0;
  let whole = true;
  let words = 0;
  const add = (path: string): string | null => {
    if (read.has(path)) return null;
    const place = join(root, path);
    const state = lstatSync(place, { throwIfNoEntry: false });
    if (state?.isSymbolicLink()) {
      // What is outside the copy can change with nobody asked.
      if (!insideOf(root, place)) whole = false;
      read.set(path, `link to ${readlinkSync(place)}`);
      return null;
    }
    bytes += state?.size ?? 0;
    // The size goes first, so a pipe or a huge file in its place is never read.
    if (!state?.isFile() || bytes > MOST_BYTES || read.size >= MOST_FILES) {
      whole = false;
      return null;
    }
    const content = readFileSync(place);
    read.set(path, content);
    return content.toString('utf8');
  };
  const texts = [...opened].map((path) => [path, add(path)] as const);
  for (const [path, content] of texts) {
    if (!content) continue;
    const names = new Set(content.split(/[\s"'`=,;:()[\]{}<>|&\\]+/).map(projectPath));
    for (const extra of settingPaths(path, content)) {
      if (extra === null || names.size > MOST_WORDS + 1) {
        whole = false;
        break;
      }
      names.add(extra);
    }
    for (const name of names) {
      if (!name || name.length > 1024) continue;
      if (++words > MOST_WORDS) {
        whole = false;
        break;
      }
      // A name counts from the copy or from the file's own folder, where Google runs a hook.
      for (const from of ['', dirname(path)]) {
        const inside = insideOf(root, join(root, from, name));
        const state = inside && lstatSync(join(root, inside), { throwIfNoEntry: false });
        if (!state) continue;
        if (state.isFile()) add(inside);
        // Only a plugin list names folders to load. Elsewhere a folder is what a command works on.
        else if (/(^|\/)plugins\.(json|txt)$/i.test(path))
          for (const file of present(root, inside, NOTHING).keys()) add(file);
      }
    }
  }
  const paths = [...read.keys()];
  if (Buffer.byteLength(paths.map(plain).join('\n')) > MOST_NAMES) whole = false;
  const hash = createHash('sha256');
  for (const [path, content] of read) {
    const kind = typeof content === 'string' ? 'link' : 'file';
    const sum = createHash('sha256').update(content).digest('hex');
    hash.update(`${JSON.stringify([kind, path, sum])}\n`);
  }
  return { paths, digest: whole ? hash.digest('hex') : null, ...shown(read) };
}

function shown(read: ReadonlyMap<string, Buffer | string>): Pick<ClientFiles, 'text' | 'whole'> {
  const parts = [...read].map(([path, content]) => {
    if (typeof content === 'string') return `${plain(path)}\n${plain(content)}`;
    const text = content.toString('utf8');
    return Buffer.from(text).equals(content) && !text.includes('\0')
      ? `${plain(path)}\n${plain(text.trimEnd())}`
      : `${plain(path)}\nNot text, ${content.length.toLocaleString('en-US')} bytes.`;
  });
  const all = parts.join('\n\n');
  return { text: all.slice(0, DETAIL), whole: all.length <= DETAIL };
}

/** Text as it is, with what would hide a part of it spelled out. */
const plain = (text: string) =>
  text
    .replaceAll('\r\n', '\n')
    .replace(
      /[^\P{C}\n\t]|[\u2028\u2029]/gu,
      (mark) => `\\u{${(mark.codePointAt(0) as number).toString(16)}}`,
    )
    .replace(/[^\S\n]{40,}/g, (gap) => ` [${gap.length} spaces] `)
    .replace(/\n{5,}/g, (gap) => `\n[${gap.length - 1} empty lines]\n`);

/** The longest a yes for a project lasts. */
const PROJECT_DAYS = 30;
const HOUR = 3_600_000;
const PROJECT_YES = 'allow-project:';

/** When a yes for the project given now ends. A full hour, so a page read again shows the same. */
const projectEnd = (now: string) =>
  new Date(Math.floor(Date.parse(now) / HOUR + PROJECT_DAYS * 24) * HOUR).toISOString();

/** The end the person saw on the answer they picked, or null when it was not for the project. */
export const projectYes = (choice: string): string | null =>
  choice.startsWith(PROJECT_YES) ? choice.slice(PROJECT_YES.length) : null;

/** Whether a yes that ends at `end` still counts. A clock set back does not make it longer. */
export function projectYesHolds(end: string, now: string): boolean {
  const left = Date.parse(end) - Date.parse(now);
  return left > 0 && left <= PROJECT_DAYS * 24 * HOUR;
}

/**
 * The question about these files on one sign-in, by the name the app shows for it. `waits` says a
 * turn waits for the answer. Allow once needs one.
 */
export function filesQuestion(
  family: 'openai' | 'google',
  files: ClientFiles,
  signIn: string,
  project: { name: string; now: string; timeZone: string },
  waits = true,
) {
  const end = projectEnd(project.now);
  const at = (style: Intl.DateTimeFormatOptions) =>
    new Date(end).toLocaleString('en-GB', { ...style, timeZone: project.timeZone });
  const day = at({ dateStyle: 'long' });
  const more = files.paths.length - 5;
  const named = `${files.paths.slice(0, 5).map(plain).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  const holds = `Allow for this thread counts on ${signIn} only. Signing out or choosing Ask each time again clears it. Allow for this project counts on ${signIn} in every thread of ${project.name}, new ones too. It also covers threads where you chose Deny for these files. It ends when you sign out or choose Ask each time again in any of its threads, and at ${at({ timeStyle: 'short' })} on ${day} at the latest. Saved answers cover only these versions. Restore the approved files and a saved answer can apply again. Code they call can change without a question.${
    waits ? '' : ' No turn waits for this answer, so there is no Allow once.'
  }`;
  return {
    question: `${
      family === 'openai'
        ? `Let ${signIn} use this project's own settings?`
        : `Let ${signIn} run this project's own hooks, servers and plugins?`
    } ${named}`.slice(0, 4096),
    detail: files.text,
    files: { paths: files.paths.map(plain), whole: files.whole },
    reason:
      family === 'openai'
        ? `Servers run as you outside the sandbox. Rules and settings can let commands out too. These stay off for turns started while you are away. After Deny, OpenAI continues without these files in this thread. ${holds}`
        : `They run as you with no further question. While you are away they stay off, and Google starts no turn in this thread. After Deny, Google does not start. ${holds}`,
    options: [
      ...(waits ? [{ id: 'allow', label: 'Allow once', kind: 'allow-once' as const }] : []),
      { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' as const },
      {
        id: `${PROJECT_YES}${end}`,
        label: `Allow for this project until ${day}`,
        kind: 'allow-project' as const,
      },
      { id: 'deny', label: 'Deny', kind: 'deny' as const },
    ],
  };
}
