import { hashCanonical } from '@crewkite/contracts/hash';
import { git } from '../host/source.ts';

// The change a landing would make, read from Git objects alone. No checkout, attribute file,
// text filter or external diff of the project takes part, so nothing in the change can alter how
// it is read. A change that does not read whole throws, and the landing is held.

export type ChangedLine = { number: number; text: string };
export type ChangedFile = {
  path: string;
  /** Added, modified, deleted, or a file that turned into a link or back. */
  status: 'A' | 'M' | 'D' | 'T';
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  /** Lines with their number in the new file, and in the old one. */
  added: ChangedLine[];
  removed: ChangedLine[];
  /** A byte that is not UTF-8 text, or a NUL. */
  binary: boolean;
};
export type LandingChange = { files: ChangedFile[]; lines: number };

const RAW = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([AMDT])$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const UNREADABLE = 'The change could not be read whole.';

/** Every file that differs between two commits or trees, with the lines each one adds. */
export function readChange(repository: string, from: string, to: string): LandingChange {
  const fields = text(
    git(repository, ['diff-tree', '-r', '-z', '--no-renames', '--full-index', from, to]),
  ).split('\0');
  const files: ChangedFile[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const match = RAW.exec(fields[at]);
    if (!match) throw new Error(UNREADABLE);
    files.push({
      path: fields[at + 1],
      oldMode: match[1],
      newMode: match[2],
      oldOid: match[3],
      newOid: match[4],
      status: match[5] as ChangedFile['status'],
      added: [],
      removed: [],
      binary: false,
    });
  }
  // A submodule or link has no lines to read, and the mode alone holds it.
  const patch = git(repository, [
    '-c',
    'core.quotePath=false',
    'diff-tree',
    '-r',
    '-p',
    '--unified=0',
    '--inter-hunk-context=0',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--text',
    '--submodule=short',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    from,
    to,
  ]);
  readPatch(patch, files);
  return {
    files,
    lines: files.reduce((total, file) => total + file.added.length + file.removed.length, 0),
  };
}

/**
 * Fills in each file's lines. The patch lists files in the order of the raw listing, and a hunk
 * says how many lines it holds, so no line of a file can pass as a header.
 */
function readPatch(patch: Buffer, files: ChangedFile[]) {
  let at = 0;
  let index = -1;
  const next = () => {
    const end = patch.indexOf(0x0a, at);
    const line = patch.subarray(at, end < 0 ? patch.length : end);
    at = end < 0 ? patch.length : end + 1;
    return line;
  };
  while (at < patch.length) {
    const line = next();
    const head = line.toString('latin1');
    if (head.startsWith('diff --git ')) {
      index++;
      // git shows a file that became a link as a deletion and an addition of the same path.
      if (files[index - 1]?.status === 'T' && !files[index - 1].binary) {
        files[index - 1].binary = true;
        index--;
      }
      if (!files[index]) throw new Error(UNREADABLE);
      continue;
    }
    const hunk = HUNK.exec(head);
    if (!hunk) continue;
    const file = files[index];
    if (!file) throw new Error(UNREADABLE);
    let old = Number(hunk[1]);
    let removed = Number(hunk[2] ?? 1);
    let number = Number(hunk[3]);
    let added = Number(hunk[4] ?? 1);
    while (removed || added) {
      if (at >= patch.length) throw new Error(UNREADABLE);
      const body = next();
      const sign = body[0];
      if (sign === 0x5c) continue;
      if (sign === 0x2d && removed) {
        removed--;
        const value = line8(body.subarray(1));
        if (value === null) file.binary = true;
        file.removed.push({ number: old++, text: value ?? '' });
      } else if (sign === 0x2b && added) {
        added--;
        const value = line8(body.subarray(1));
        if (value === null) file.binary = true;
        file.added.push({ number: number++, text: value ?? '' });
      } else throw new Error(UNREADABLE);
    }
  }
  if (index !== files.length - 1) throw new Error(UNREADABLE);
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function line8(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** Paths in Git output. One that is not UTF-8 cannot be matched against a rule. */
function text(bytes: Buffer): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error(UNREADABLE);
  }
}

/**
 * What the change does, whatever commit it sits on: the same lines out and in, on the same files.
 * Two that match read the same to a reviewer.
 */
export const changeDigest = (change: LandingChange): string =>
  hashCanonical(
    change.files.map((file) => [
      file.path,
      file.status,
      file.oldMode,
      file.newMode,
      file.binary ? file.newOid : null,
      file.removed.map(({ text }) => text),
      file.added.map(({ text }) => text),
    ]),
  );

/** A commit a push would send, with the commit its own change is read against. */
export type PushedCommit = { id: string; parent: string; message: string };
/** The most commits one landing pushes. Each is read whole. */
const MAX_COMMITS = 50;

/**
 * Every commit on the way from `from` to `to`, oldest first, or null when there are too many to
 * read. A merge takes the base in, so it is read against its parent on the base.
 */
export function pushedCommits(repository: string, from: string, to: string): PushedCommit[] | null {
  const rows = text(
    git(repository, [
      'rev-list',
      '--topo-order',
      '--reverse',
      '--parents',
      `--max-count=${MAX_COMMITS + 1}`,
      `${from}..${to}`,
    ]),
  )
    .split('\n')
    .filter(Boolean)
    .map((row) => row.split(' '));
  if (rows.length > MAX_COMMITS) return null;
  const own = new Set(rows.map(([id]) => id));
  return rows.map(([id, ...parents]) => {
    const outside = parents.filter((parent) => !own.has(parent));
    const parent =
      parents.length < 2
        ? parents[0]
        : (outside.find((entry) => entry === from) ?? outside.at(-1) ?? parents[0]);
    if (!parent) throw new Error(UNREADABLE);
    const body = text(git(repository, ['cat-file', 'commit', id]));
    return { id, parent, message: body.slice(body.indexOf('\n\n') + 2) };
  });
}

/** One file's text on one side, for the manifests a rule reads by field. */
export function sideText(repository: string, oid: string): string | null {
  if (/^0+$/.test(oid)) return null;
  return line8(git(repository, ['cat-file', 'blob', oid]));
}
