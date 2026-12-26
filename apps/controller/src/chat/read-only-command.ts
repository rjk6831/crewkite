import { isAscii, isUtf8 } from 'node:buffer';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { programName } from '@crewkite/client/windows-host';
import { bareRepository } from '../host/git-ceiling.ts';
import { readsIgnoreOutside } from './ignore-files.ts';
import { scratchPath, upFromLink } from './local-tools.ts';

// The read-only command rule (F12, H11). Balanced and Glide run a command from this set without
// asking when every path it names stays in the scratch copy. A path outside it, through `~`, an
// absolute path, `..` or a link that leads out, goes to the thread's policy.

// Commands Balanced and Glide run without asking. Each reads files and changes nothing. sed
// counts only as `sed -n` with lines to print, by number or by the text in them, and git only with a reading subcommand.
const READ_ONLY_COMMANDS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'rg',
  'grep',
  'find',
  'sed',
  'git',
]);
const SED_LINE = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\[^\n])+/)`;
const SED_PRINT = new RegExp(`^${SED_LINE}(?:,${SED_LINE})?p$`);
// A client can wrap the command in a shell. The script inside is read by the same rules.
const SHELLS = new Set(['sh', 'bash', 'zsh']);
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show']);
// find can run, delete or write through these. rg runs programs with --pre, --hostname-bin and
// --search-zip. git diff and show write a file with --output and run configured programs with
// --ext-diff and --textconv.
const WRITING_FLAGS =
  /^(-exec|-execdir|-ok|-okdir|-delete|-fprint0?|-fprintf|-fls|--pre|--pre-glob|--hostname-bin|-z|--search-zip|--output|--ext-diff|--textconv)(=|$)/;
// Windows writes a path with either slash, or from a drive, and a variable between percent signs.
const windows = process.platform === 'win32';
const NAMES_PATH = windows ? /[\\/]|^[a-z]:/i : /\//;
const VARIABLE = windows ? /\$|%[^%]+%/ : /\$/;
// The Windows shell reads `a,b` as two paths, and `env:NAME` or `HKCU:` as places that hold no files.
const SHELL_PLACE = /,|%|^[^:]{2,}:|^[^a-z]:/i;
// `C:file` starts from the folder that drive was last left in, which nothing here can see.
const DRIVE_FOLDER = /^[a-z]:(?![\\/])/i;

/** A word as the shell hands it to a program. The shell replaces a pattern with the names it fits. */
type Word = { text: string; pattern: boolean };

// The only pieces a command line may hold. Anything else, such as a variable, a substitution, a
// home folder, a brace list, a comment or a file written to, is left to the person.
const PLAIN = /^[\w./:,+@%=-]+/;
const SINGLE = /^'([^'\n]*)'/;
// The Windows shell ends a quoted part at a quote after a backslash, and other shells do not.
const DOUBLE = windows ? /^"((?:[^"$`\\\n]|\\(?!["$`\\\n]))*)"/ : /^"((?:[^"$`\\\n]|\\[^\n])*)"/;
const ESCAPED = windows ? null : /^\\([^\n])/;
const PATTERN = /^(?:[*?]|\[[\w.-]+\])/;
// Output that is dropped, or joined to the other output.
const DROPPED = /^(?:[12]?>>?[ \t]*\/dev\/null|[12]>&[12])(?=[\s;|&]|$)/;
const BETWEEN = /^(?:&&|\|\||[;|\n])/;
const PATTERN_MARK = /[*?[]/;
/** More names than this under one pattern go to the person, so a check stays quick. */
const PATTERN_NAMES = 5000;

// The flags of rg and grep that leave the search text where it is: alone, or with the next word.
const LONG_ALONE =
  '--(?:hidden|no-ignore|no-heading|heading|ignore-case|smart-case|line-number|fixed-strings|word-regexp|count|files-with-matches|json|recursive|colou?r|(?:colou?r|include|exclude|exclude-dir|glob|iglob|type|context|max-count|sort)=.*)';
const searchFlags = (alone: string, takesNext: string) => ({
  alone: new RegExp(`^(?:-[${alone}]+|-[${alone}]*[ABCm]\\d+|${LONG_ALONE})$`),
  takesNext: new RegExp(`^(?:-[${alone}]*${takesNext})$`),
});
const SEARCH_FLAGS: Record<string, ReturnType<typeof searchFlags>> = {
  rg: searchFlags('acFHiIlnNoPqsSuUvwx', '[ABCgtTm]|--(?:glob|iglob|type|context|max-count|sort)'),
  // The number after -C can be left out in the grep of macOS, so a next word may be the text.
  grep: searchFlags('acEFGhHiIlnoqrsvwx', '[ABm]'),
};

/**
 * A path inside the scratch copy by the rules the Local tools use: no `..`, nothing in `.git`, and
 * no link that leads out of the copy. The copy itself counts as inside.
 */
export function inScratch(scratch: string, path: string): boolean {
  if (path === '.') return true;
  if (upFromLink(scratch, path)) return false;
  if (resolve(path) === resolve(scratch)) return true;
  try {
    scratchPath(scratch, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Space, a quote or a mark nobody sees at either end of a path. Grok's client drops these before it
 * opens the file, so what looks like a folder named with a space here is a full path there.
 */
const TRIMMED = /^[\s\p{C}\p{Z}"']|[\s\p{C}\p{Z}"']$/u;

/**
 * Whether the file a client's tool names stays in the scratch copy. A path the client could trim
 * counts as outside. A shell opens the name as it is written, so commands use inScratch alone.
 */
export const fileInScratch = (scratch: string, path: string): boolean =>
  !TRIMMED.test(path) && inScratch(scratch, path);

/**
 * Every spelling of a path an argument can carry: the word, each part around `=`, all that follows
 * the first `=`, and the tail after a short flag written together with its value, such as
 * `-f/etc/passwd`. A word with a leading dash counts too, since after `--` it is a file.
 */
function pathParts(word: string): string[] {
  const parts = [word, ...word.split('='), word.slice(word.indexOf('=') + 1)];
  const short = /^-([\w.]+)(.+)$/.exec(word);
  if (short) for (let at = 1; at <= short[1].length; at++) parts.push(word.slice(at + 1));
  return parts.filter((part) => part !== '');
}

/**
 * True for a command line whose every command is from the read-only set and stays in the scratch
 * copy. A line CrewKite cannot read word for word goes to the person, and so does an argument that
 * points outside the copy or a flag that writes or runs something.
 */
export const readOnlyCommand = (input: unknown, scratch: string): boolean =>
  readsInside(input, scratch, READ_ONLY_COMMANDS);

function readsInside(input: unknown, scratch: string, programs: ReadonlySet<string>): boolean {
  const call = commandOf(input);
  if (!call || (call.cwd !== null && !inScratch(scratch, call.cwd))) return false;
  const folder = folderOf(scratch, call.cwd);
  const commands = shellCommands(call.command, scratch);
  return !!commands?.every((words) => commandInside(words, scratch, folder, programs));
}

/** The command line and folder a client sends, by either spelling of the field names. */
function commandOf(input: unknown): { command: string; cwd: string | null } | null {
  if (!input || typeof input !== 'object') return null;
  // Clients name the fields differently: command and cwd, or CommandLine and Cwd.
  const fields = new Map(
    Object.entries(input as Record<string, unknown>).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  );
  const command = fields.get('command') ?? fields.get('commandline');
  const cwd = fields.get('cwd');
  if (typeof command !== 'string' || (cwd != null && typeof cwd !== 'string')) return null;
  return { command, cwd: cwd ?? null };
}

/** The folder relative arguments start from: the command's own folder, else the copy root. */
const folderOf = (scratch: string, cwd: string | null) =>
  cwd === null ? scratch : resolve(scratch, cwd);

// Flags of one program, alone or joined with others. rg, find, ls, du and tree follow links out of
// the copy with these, and grep with -R. rg -z starts a program for each packed file, and find and
// file read a list of paths from a file with theirs. file -m reads through the links in a folder.
// rg --debug prints the ignore files it reads, and tree --info the notes, links included.
const FOLLOWS: Record<string, RegExp> = {
  rg: /^(--follow$|--debug$|--trace$|-[\w.]*[Lz])/,
  find: /^(-[EHLPXdsx]*[HL][EHLPXdsx]*$|-follow$|-files0-from$)/,
  grep: /^-\w*[RS]/,
  ls: /^-[^-]*L/,
  du: /^-\w*[HLD]/,
  tree: /^(--info$|-\w*[lo])/,
  file: /^-\w*[fmM]/,
};
// Git and the GNU programs take a long flag cut short, so `--dereference-r` counts as well.
const CUT_SHORT: Record<string, readonly string[]> = {
  git: ['--output', '--ext-diff', '--textconv'],
  grep: ['--dereference-recursive'],
  ls: ['--dereference'],
  du: ['--dereference', '--files0-from'],
  wc: ['--files0-from'],
  file: ['--files-from', '--magic-file'],
};

/** Whether a word is a flag that writes, runs a program or reads past the paths it is given. */
function refusedFlag(program: string, word: string): boolean {
  if (WRITING_FLAGS.test(word) || FOLLOWS[program]?.test(word)) return true;
  const flag = word.split('=')[0];
  // `--text` is a whole git flag of its own.
  if (flag.length < 3 || flag === '--text') return false;
  return !!CUT_SHORT[program]?.some((long) => long.startsWith(flag));
}

/** `sed -n` with a line range and only files after it. A later flag could hold a second script. */
const sedPrints = ([flag, script, ...files]: string[]): boolean =>
  flag === '-n' && SED_PRINT.test(script ?? '') && !files.some((word) => word.startsWith('-'));

/**
 * Whether Git would find a repository between the command's folder and the copy root. The copy has
 * none of its own, so one there is part of the work in it, and its settings can name programs that
 * Git starts. A folder that cannot be resolved counts too.
 */
function repositoryInside(scratch: string, folder: string): boolean {
  try {
    const root = realpathSync(scratch);
    for (let at = realpathSync(folder); ; at = dirname(at)) {
      if (existsSync(join(at, '.git')) || bareRepository(at)) return true;
      if (at === root) return false;
      if (at === dirname(at)) return true;
    }
  } catch {
    return true;
  }
}

/** A shell by its bare name or from outside the copy. A file in the copy can carry the same name. */
const hostShell = (program: string, scratch: string): boolean =>
  SHELLS.has(programName(program)) &&
  (!/[\\/]/.test(program) || (isAbsolute(program) && !inScratch(scratch, program)));

/**
 * Whether a word names only paths inside the copy. A relative part starts from the command's
 * folder, and every part goes through the copy rules, links included.
 */
function wordInside(word: string, scratch: string, folder: string): boolean {
  return pathParts(word).every(
    (part) =>
      !part.startsWith('~') &&
      !(windows && (SHELL_PLACE.test(part) || DRIVE_FOLDER.test(part))) &&
      !upFromLink(folder, part) &&
      inScratch(scratch, resolve(folder, part)),
  );
}

/**
 * Whether every name a pattern can stand for stays in the copy. The pattern counts as every name
 * that starts and ends the way it does, so each shell's own rules fit inside that. A shell can
 * join an accent to its letter or fold a letter in its own way first, so a name or a pattern that
 * is not plain ASCII always counts. A name with a leading dash would reach the program as a flag.
 */
function patternInside(pattern: string, scratch: string, folder: string): boolean {
  const parts = pattern.split('/');
  const first = parts.findIndex((part) => PATTERN_MARK.test(part));
  // shortcut: `**` goes to the person. Walk the folders below when a turn often needs it.
  if (parts.some((part) => part === '..' || part.includes('**') || /^\.+[*?[]/.test(part)))
    return false;
  // The shell looks for `--file=src/*` in a folder named `--file=src`, and the program in `src`.
  if (parts.length > 1 && pattern.startsWith('-')) return false;
  let folders = [resolve(folder, pattern.startsWith('/') ? '/' : '', ...parts.slice(0, first))];
  let seen = 0;
  try {
    for (const [at, part] of parts.slice(first).entries()) {
      const start = part.split(PATTERN_MARK)[0].toLowerCase();
      const end = (part.split(/[*?\]]/).at(-1) ?? '').toLowerCase();
      const next: string[] = [];
      for (const from of folders) {
        if (!inScratch(scratch, from)) return false;
        // The disk looks a part with no pattern up itself, `.` and an empty part included.
        if (!PATTERN_MARK.test(part)) {
          next.push(join(from, part));
          continue;
        }
        const found = readdirSync(from, { encoding: 'buffer' });
        // The path of a name that is not UTF-8 cannot be written here, so it cannot be checked.
        if (!found.every(isUtf8)) return false;
        const names = found.map(String).filter((name) => {
          const lower = name.toLowerCase();
          return (
            !isAscii(Buffer.from(name + part)) || (lower.startsWith(start) && lower.endsWith(end))
          );
        });
        seen += names.length;
        if (seen > PATTERN_NAMES) return false;
        if (first + at === 0 && names.some((name) => name.startsWith('-'))) return false;
        next.push(...names.map((name) => join(from, name)));
      }
      if (!next.every((path) => inScratch(scratch, path))) return false;
      folders = next.filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory());
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * The places of the words that are neither a flag of rg or grep nor the value of one: the text to
 * search for, then the paths. Null when a flag is not one known here, since a flag can name the
 * text itself or take the next word, and then the first of these would be a path.
 */
function operands(program: string, words: readonly Word[]): number[] | null {
  const flags = SEARCH_FLAGS[program];
  if (!flags || words.some((word) => word.pattern)) return null;
  const found: number[] = [];
  for (let at = 0; at < words.length; at++) {
    const { text } = words[at];
    if (!text.startsWith('-')) found.push(at);
    else if (flags.takesNext.test(text)) at++;
    else if (!flags.alone.test(text)) return null;
  }
  return found;
}

/** Where a program takes text that names no path: what a search looks for, or the lines sed prints. */
const textAt = (program: string, words: readonly Word[]): number =>
  program === 'sed' && sedPrints(words.map((word) => word.text))
    ? 1
    : (operands(program, words)?.[0] ?? -1);

/**
 * Whether rg would read an ignore file outside the copy, or tree when it is told to use them. With
 * no path on the line rg searches its folder. A line with a flag not known here counts as a search
 * of the whole copy.
 */
function searchesPastCopy(
  program: string,
  words: readonly Word[],
  scratch: string,
  folder: string,
) {
  if (program !== 'rg' && !words.some((word) => word.text === '--gitignore')) return false;
  const [text, ...paths] = operands(program, words) ?? [];
  const searched =
    text === undefined ? [scratch] : paths.length ? paths.map((at) => words[at].text) : ['.'];
  return searched.some((path) => readsIgnoreOutside(scratch, resolve(folder, path)));
}

/** Whether one command is from the given programs, only reads and names only paths in the copy. */
function commandInside(
  [first, ...words]: readonly Word[],
  scratch: string,
  folder: string,
  programs: ReadonlySet<string>,
): boolean {
  const program = first.text;
  if (first.pattern || !programs.has(program)) return false;
  const rest = words.map((word) => word.text);
  if (program === 'sed' && !sedPrints(rest)) return false;
  if (program === 'git' && (!READ_ONLY_GIT.has(rest[0]) || repositoryInside(scratch, folder)))
    return false;
  if (searchesPastCopy(program, words, scratch, folder)) return false;
  const text = textAt(program, words);
  return words.every(
    (word, at) =>
      (at === text && !word.pattern) ||
      (!refusedFlag(program, word.text) &&
        wordInside(word.text, scratch, folder) &&
        (!word.pattern || patternInside(word.text, scratch, folder)) &&
        // diff reads through the links in a folder it is given.
        (program !== 'diff' || !namesFolder(word, folder))),
  );
}

// shortcut: a pattern counts as a folder. Look at the names it fits when a turn often needs it.
const namesFolder = ({ text, pattern }: Word, folder: string): boolean =>
  pattern ||
  pathParts(text).some((part) =>
    statSync(resolve(folder, part), { throwIfNoEntry: false })?.isDirectory(),
  );

const GIT_PART = /(?:^|[\\/=!])\.git(?:[\\/]|$)/;
const LEADS_AWAY = /(?:^|[\\/])\.\.(?:[\\/]|$)|^[\\/~]|^[a-z]:/i;

/**
 * Whether a word only keeps `.git` in or out of a search: the path find compares names with, or a
 * glob that tells rg or grep what to skip. It opens nothing. After a flag that takes a file the
 * same word would be a path, so one that is on disk or leads up or away does not count.
 */
function filtersGit(program: string, words: readonly string[], at: number, folder: string) {
  const word = words[at];
  const before = words[at - 1] ?? '';
  if (!GIT_PART.test(word) || LEADS_AWAY.test(word) || VARIABLE.test(word)) return false;
  const filter =
    (program === 'find' && /^-i?(?:path|wholename)$/.test(before)) ||
    (program === 'rg' && /^(?:-g|--i?glob=)!/.test(word)) ||
    (program === 'rg' && /^(?:-g|--i?glob=?)$/.test(before) && word.startsWith('!')) ||
    (program === 'grep' && /^--exclude(?:-dir)?=/.test(word));
  return filter && !existsSync(resolve(folder, word));
}

/**
 * The paths a command line names outside the scratch copy, in any command it runs, so a turn
 * that runs commands without a question can be stopped when one reaches past the copy. Program
 * names are left out, and so is a word that names no path: one with no slash that is not `~`
 * or `..`, or one that only keeps `.git` in or out of a search. Quotes are taken off, every part
 * goes through the copy rules, and a path through a variable counts as outside.
 */
export function outsidePaths(input: unknown, scratch: string): string[] {
  const call = commandOf(input);
  if (!call) return [];
  const found = new Set<string>();
  if (call.cwd !== null && !inScratch(scratch, call.cwd)) found.add(call.cwd);
  const folder = folderOf(scratch, call.cwd);
  // In a line CrewKite reads word for word, the text a search looks for names no path. A route such
  // as `/api/users` is one, and a review that searches for it goes on.
  const commands = shellCommands(call.command, scratch);
  if (commands?.every(([program]) => SCRATCH_PROGRAMS.has(program.text))) {
    for (const [program, ...words] of commands) {
      const text = textAt(program.text, words);
      const texts = words.map((word) => word.text);
      for (const [at, { text: word, pattern }] of words.entries())
        if (at !== text && (NAMES_PATH.test(word) || word === '..'))
          if (pattern || !filtersGit(program.text, texts, at, folder))
            if (!wordInside(word, scratch, folder)) found.add(word);
    }
    return [...found];
  }
  const visit = (line: string) => {
    for (const segment of line.split(/[;&|()\n`]+|\$\(/)) {
      const words = segment.replace(/[<>]/g, ' ').match(/"[^"]*"|'[^']*'|[^\s"']+/g);
      if (!words) continue;
      const [, ...rest] = words.map((word) => word.replace(/^["']|["']$/g, ''));
      const name = programName((words[0] ?? '').replace(/^["']|["']$/g, ''));
      if (SHELLS.has(name) && (rest[0] === '-c' || rest[0] === '-lc') && rest[1] !== undefined) {
        visit(rest.slice(1).join(' '));
        continue;
      }
      for (const [at, word] of rest.entries()) {
        if (word.includes(' ')) {
          visit(word);
          continue;
        }
        // Outside quotes the shell would put file names where a pattern stands.
        const pattern = PATTERN_MARK.test(word) && !/^["']/.test(words[at + 1]);
        if (!pattern && filtersGit(name, rest, at, folder)) continue;
        const path = NAMES_PATH.test(word) || word.startsWith('~') || word === '..';
        // A variable can name any folder, so a path through one counts as outside.
        if (path && (VARIABLE.test(word) || !wordInside(word, scratch, folder))) found.add(word);
      }
    }
  };
  visit(call.command);
  return [...found];
}

/**
 * The commands of a line, each as the words the shell hands its program, or null when the line
 * holds anything CrewKite does not read the way every shell does. A client can wrap the line in a
 * shell of the machine. The wrapper is taken off once.
 */
function shellCommands(line: string, scratch: string): Word[][] | null {
  const commands = lineWords(line);
  const [shell, flag, script, ...more] = commands?.length === 1 ? commands[0] : [];
  if (!script || more.length || !hostShell(shell.text, scratch)) return commands;
  // Outside the quotes, a pattern would put a file name into the script.
  if (script.pattern || (flag.text !== '-c' && flag.text !== '-lc')) return null;
  return lineWords(script.text);
}

function lineWords(line: string): Word[][] | null {
  const commands: Word[][] = [];
  let words: Word[] = [];
  let word: Word | null = null;
  let rest = line;
  /** The next piece of the line, taken off it, or null when it does not start with one. */
  const take = (piece: RegExp | null) => {
    const found = piece?.exec(rest) ?? null;
    if (found) rest = rest.slice(found[0].length);
    return found;
  };
  const endWord = () => {
    if (word) words.push(word);
    word = null;
  };
  const add = (text: string, pattern = false) => {
    word = { text: (word?.text ?? '') + text, pattern: pattern || word?.pattern === true };
  };
  while (rest) {
    if (take(/^[ \t]+/)) {
      endWord();
      continue;
    }
    // A redirect with no command starts a program of its own in zsh.
    if (!word && words.length && take(DROPPED)) continue;
    if (take(BETWEEN)) {
      endWord();
      if (words.length) commands.push(words);
      words = [];
      continue;
    }
    // zsh reads a leading `=` as the path of the program it names.
    if (!word && rest.startsWith('=')) return null;
    const plain = take(PLAIN) ?? take(SINGLE) ?? take(ESCAPED);
    const quoted = plain ? null : take(DOUBLE);
    const pattern = plain || quoted ? null : take(PATTERN);
    if (plain) add(plain[1] ?? plain[0]);
    else if (quoted) add(quoted[1].replace(/\\([\\"$`])/g, '$1'));
    else if (pattern) add(pattern[0], true);
    else return null;
  }
  endWord();
  if (words.length) commands.push(words);
  return commands.length ? commands : null;
}

// Programs a read-only turn on the wide sandbox may run, each one reading only the paths it is
// given. Anything else, a script in the copy included, could read past it.
const SCRATCH_PROGRAMS = new Set([
  ...READ_ONLY_COMMANDS,
  'pwd',
  'echo',
  'printf',
  'true',
  'false',
  'nl',
  'uniq',
  'cut',
  'tr',
  'diff',
  'stat',
  'file',
  'tree',
  'du',
]);
/**
 * True only for a command line that provably reads inside the scratch copy, for a read-only turn on
 * a sandbox that can read the whole disk. It names the folder it runs in, and every command in it
 * is one that reads only the paths it is given.
 */
export const scratchCommand = (input: unknown, scratch: string): boolean =>
  typeof commandOf(input)?.cwd === 'string' && readsInside(input, scratch, SCRATCH_PROGRAMS);
