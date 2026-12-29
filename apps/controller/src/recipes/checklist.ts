import { realpathSync } from 'node:fs';
import { oneLine } from '../chat/prompt.ts';
import { git } from '../host/source.ts';

// The next item of a markdown checklist a recipe works through. The file is read from the
// project's committed HEAD. A run that starts from a newer commit takes an item only when that
// commit still holds it open, so the item is in its copy to tick. Item text comes from a repository
// file. These functions return it and never act on it.

export type ChecklistItem =
  | { kind: 'item'; text: string }
  | { kind: 'held' }
  | { kind: 'done' }
  /** `line` is the first one that the reader does not follow, when the file itself could be read. */
  | { kind: 'unreadable'; line?: number };

const MAX_BYTES = 256 * 1024;
const MAX_ITEM = 500;
const MARK = String.raw`(?:[-*+]|\d{1,9}[.)])`;
/** A list line: its indent, its marker, the spaces after it and its text. */
const LISTED = new RegExp(`^( *)(${MARK})( {1,4})(\\S.*)$`, 's');
const MARKED = new RegExp(`^ *${MARK}(?:\\s|$)`);
const BOX = /^\[([ xX])\] +(\S.*)$/s;
/**
 * What opens a quote, code, HTML, a formula or a footnote, which can hide or hold list lines, and
 * what turns the text above it into a heading or a table.
 */
const OTHER_BLOCK = /^(?:`{3}|~{3}|\$\$|<|>|\[\^)/;
const UNDERLINE = /^ +[-=|: ]+$/;

/**
 * The first unchecked item of the checklist at `path` whose text no run holds, in file order.
 * Unreadable covers a path that is not a file at HEAD, a link, a file over 256 KiB, text that is
 * not UTF-8 or holds a NUL, a project with no commit, a project folder that is not its
 * repository's top level, and a file that is more than plain lists, headings and text. The size
 * is read from the tree before any content is, and nothing on disk is followed.
 *
 * `newer` is the later commit the run would start from. It can only take items away, so nobody who
 * pushes to that branch gives this computer work.
 */
export function nextChecklistItem(
  directory: string,
  path: string,
  taken: ReadonlySet<string>,
  newer: string | null = null,
): ChecklistItem {
  const own = itemsAt(directory, path, 'HEAD');
  if ('kind' in own) return own;
  const left = newer === null ? own : itemsAt(directory, path, newer);
  if ('kind' in left) return left;
  const items = own.items.filter((item) => left.items.includes(item));
  const next = items.find((item) => !taken.has(item));
  if (next !== undefined) return { kind: 'item', text: next };
  return { kind: items.length ? 'held' : 'done' };
}

/** The open items of the file at one commit, as a run is given them. */
function itemsAt(
  directory: string,
  path: string,
  commit: string,
): { items: string[] } | Extract<ChecklistItem, { kind: 'unreadable' }> {
  const bytes = readAt(directory, path, commit);
  if (!bytes) return { kind: 'unreadable' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { kind: 'unreadable' };
  }
  if (text.includes('\0')) return { kind: 'unreadable' };
  const read = openItems(text);
  if ('line' in read) return { kind: 'unreadable', line: read.line };
  return { items: read.items.map(itemText).filter(Boolean) };
}

/**
 * The open items of a file, or its first line that this reader does not follow. Nobody watches
 * what an item starts, so the reader takes only lines that mean the same to it as to a full
 * Markdown parser. It refuses the whole file at any other line. That one could hide items below
 * it, or make an item of a line that a person does not see as one.
 */
export function openItems(text: string): { items: string[] } | { line: number } {
  const items: string[] = [];
  /** Where the text of each list line around this one starts. */
  const lists: number[] = [];
  let paragraph = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const refused = { line: index + 1 };
    if (/^[ \t]*$/.test(line)) {
      paragraph = false;
      continue;
    }
    const indent = /^ */.exec(line)?.[0].length ?? 0;
    const said = line.slice(indent);
    if (/^\t|\r/.test(said) || line.includes('<!--')) return refused;
    if (OTHER_BLOCK.test(said) || UNDERLINE.test(line)) return refused;
    const outer = lists.length;
    while (lists.length && indent < (lists.at(-1) ?? 0)) lists.pop();
    const listed = LISTED.exec(line);
    if (!listed) {
      if (MARKED.test(line)) return refused;
      // Four spaces make it code, or more of the text above even when it looks like a heading.
      if (indent - (lists.at(-1) ?? 0) > 3) return refused;
      paragraph = !/^#{1,6}(?:\s|$)/.test(said);
      continue;
    }
    const [, , mark, space, rest] = listed;
    // Four spaces make it code or more of the text above. A number above 1 ends no paragraph.
    if (indent - (lists.at(-1) ?? 0) > 3) return refused;
    if (paragraph && outer === lists.length && /^\d/.test(mark) && Number.parseInt(mark, 10) !== 1)
      return refused;
    if (OTHER_BLOCK.test(rest) || MARKED.test(rest) || /^#{1,6}(?:\s|$)/.test(rest)) return refused;
    // `- ---` is a rule across the page, which ends the list.
    if (/^(?:[-*_] *){2,}$/.test(rest)) return refused;
    const box = BOX.exec(rest);
    // The text of a box alone could follow on the next line.
    if (!box && /^\[[ xX]\](?:\s|$)/.test(rest)) return refused;
    lists.push(indent + mark.length + space.length);
    paragraph = true;
    if (box?.[1] === ' ') items.push(box[2]);
  }
  return { items };
}

/** Whether a change to a list ticks open items and no more, so it gives a loop no new work. */
export function onlyTicks(before: string, after: string): boolean {
  const [old, next] = [before.split('\n'), after.split('\n')];
  const open = new RegExp(`^( *${MARK} +)\\[ \\]`);
  return (
    old.length === next.length &&
    old.every(
      (line, at) =>
        line === next[at] ||
        ['$1[x]', '$1[X]'].some((ticked) => line.replace(open, ticked) === next[at]),
    )
  );
}

/** The first message of a checklist run. The item sits in a fixed frame as plain text. */
export function checklistRequest(path: string, text: string): string {
  return `Do this item from ${path}:\n\n${text}\n\nTick it in ${path} as part of the change.`;
}

/**
 * Format characters such as zero-width spaces and bidi controls go, control characters become
 * spaces, runs of spaces one, and the text is cut at 500 characters.
 */
function itemText(rest: string): string {
  const spaced = oneLine(rest.replace(/\p{Cf}/gu, ''))
    .replace(/ {2,}/g, ' ')
    .trim();
  let cut = spaced.slice(0, MAX_ITEM);
  // A cut between the halves of a surrogate pair would leave text the contract refuses.
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trim();
}

/** The committed bytes of a regular file at a commit, or null for anything else. */
function readAt(directory: string, path: string, commit: string): Buffer | null {
  try {
    // A folder inside another repository would read that repository's files.
    const top = git(directory, ['rev-parse', '--show-toplevel'])
      .toString('utf8')
      .replace(/\n$/, '');
    // The native form, because Windows also has short folder names.
    if (realpathSync.native(top) !== realpathSync.native(directory)) return null;
    const listed = git(directory, [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '-l',
      commit,
      '--',
      path,
    ]).toString('utf8');
    const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +(\d+)\t(.+)$/s.exec(
      listed.split('\0')[0] ?? '',
    );
    if (!match || match[4] !== path || Number(match[3]) > MAX_BYTES) return null;
    return git(directory, ['cat-file', 'blob', match[2]]);
  } catch {
    return null;
  }
}
