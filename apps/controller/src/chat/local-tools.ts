import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  read,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { systemPath } from '@crewkite/client/windows-host';
import {
  type ChatFileDiffSchema,
  type ChatPlanFileRange,
  type ChatToolKind,
  MAX_PLAN_FILE_RANGE_LINES,
  ThreadChecksResultSchema,
  ThreadDiffArgsSchema,
  ThreadDiffResultSchema,
  ThreadLiveResultSchema,
  ThreadTurnArgsSchema,
  ThreadTurnResultSchema,
  ThreadTurnsArgsSchema,
  ThreadTurnsResultSchema,
} from '@crewkite/contracts';
import { z } from 'zod';
import { withGitCeiling } from '../host/git-ceiling.ts';
import { groupAbsent, signalGroup, spawn } from '../host/process-group.ts';
import type { ThreadReads } from './thread-reader.ts';

// The tools CrewKite runs itself for a model that has no agent loop of its own. Every result is
// bounded so a small context window survives a few calls, and the model is told the bounds.
// Paths stay inside the scratch copy; .git is off limits because the controller runs git there.

export const READ_LINES = MAX_PLAN_FILE_RANGE_LINES;
export const SEARCH_HITS = 30;
export const RUN_SECONDS = 120;
export const RUN_TAIL_LINES = 60;
export const WRITE_BYTES = 64 * 1024;
const HIT_CHARS = 200;
const LINE_CHARS = 500;
const OUTPUT_BYTES = 64 * 1024;
const READ_BYTES = 8 * 1024 * 1024;
// The most bytes kept of one line read from a large file: four bytes for each shown character.
const LINE_KEEP_BYTES = LINE_CHARS * 4;
const SEARCH_FILE_BYTES = 1024 * 1024;
// The most bytes one listing of the copy may print: about 1 KiB per path for a million paths.
const LIST_BYTES = 1024 * 1024 * 1024;
const KILL_MS = 1000;

type FileDiff = z.output<typeof ChatFileDiffSchema>;

export type ToolContext = Readonly<{
  /**
   * Present when this turn can read its thread. The controller supplies the thread reader per
   * turn, scoped to that thread and redacted, and Local reaches the thread store no other way.
   * The thread tools fail without it.
   */
  threads?: ThreadReads;
  /** Most bytes a thread tool result may take, sized from the room the Local prompt has left. */
  threadBytes?: number;
  /**
   * Most bytes a read, a search or a thread read may return, sized from the room the turn has left
   * above the smallest reply. Absent means only the usual bounds apply.
   */
  readBytes?: number;
  /** The selected model's token check for a diff page and its cursor together. */
  fitsDiff?: (text: string) => Promise<boolean>;
  /** The selected model's token check for a numbered file page and its next line. */
  fitsRange?: (text: string) => Promise<boolean>;
  scratch: string;
  environment: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** The person approved this call. `run` refuses without it. */
  permitted?: boolean;
  /** Called with the process group of a command as soon as it exists. */
  onGroup?: (group: number) => void;
  /** Live command output, as it arrives. */
  onOutput?: (chunk: string) => void;
}>;
export type ToolOutcome = Readonly<{
  kind: ChatToolKind;
  title: string;
  status: 'ok' | 'error';
  /** What the model sees. Bounded. */
  output: string;
  diff?: FileDiff;
  changedPath?: string;
}>;
export type PreparedTool = Readonly<{
  name: string;
  kind: ChatToolKind;
  title: string;
  /** Why the call cannot run, written for the model. Null when it can. */
  error: string | null;
  /** What a permission card shows: the command, or the diff an edit would make. */
  detail: string | null;
  execute(): Promise<ToolOutcome>;
}>;

const path = { type: 'string', description: 'Path relative to the project root.' };
/** Tool definitions in the OpenAI function format that local runtimes accept. */
export const LOCAL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_range',
      description: `Read lines start to end of a file, 1-based and inclusive. At most ${READ_LINES} lines per call. Returns numbered lines and the total line count.`,
      parameters: {
        type: 'object',
        properties: {
          path,
          start: { type: 'integer', minimum: 1 },
          end: { type: 'integer', minimum: 1 },
        },
        required: ['path', 'start', 'end'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search',
      description: `Search file contents with a regular expression, or as literal text when the pattern is not a valid expression. At most ${SEARCH_HITS} hits, each as path:line: text cut to ${HIT_CHARS} characters.`,
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          glob: {
            type: 'string',
            description: 'Optional file filter, such as src/**/*.ts or *.py.',
          },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description:
        'Replace one exact occurrence of old with new in an existing file. old must appear exactly once, so include nearby lines to make it unique. Returns a diff with 3 lines of context.',
      parameters: {
        type: 'object',
        properties: { path, old: { type: 'string' }, new: { type: 'string' } },
        required: ['path', 'old', 'new'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: `Create a new file under ${WRITE_BYTES / 1024} KiB. Fails when the file exists; use edit for existing files.`,
      parameters: {
        type: 'object',
        properties: { path, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run',
      description: `Run a shell command in the project directory with a ${RUN_SECONDS} second limit. Returns the exit status and the last ${RUN_TAIL_LINES} lines of output. The person approves each command.`,
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
  },
] as const;
export type LocalToolName = (typeof LOCAL_TOOLS)[number]['function']['name'];

/** The thread reads. A turn offers them only when it has a reader. */
export const THREAD_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'thread_turns',
      description:
        'List earlier turns of this thread: id, sequence, family, model, role, status, changed file count and the start of the reply. since is a sequence number. family narrows the list. limit is at most 50.',
      parameters: {
        type: 'object',
        properties: {
          since: { type: 'integer', minimum: 0 },
          family: { type: 'string', enum: ['openai', 'anthropic', 'google', 'local'] },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'thread_turn',
      description:
        'Read one earlier turn by id: its reply, the actions it ran and the files it changed.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'thread_diff',
      description:
        'Read the thread changes as a unified diff, in pages. since is a turn sequence, path narrows to one file. When the result names a cursor, pass it to read on.',
      parameters: {
        type: 'object',
        properties: {
          since: { type: 'integer', minimum: 0 },
          path,
          cursor: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'thread_checks',
      description: 'Read the latest check results for this thread.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'thread_live',
      description:
        'Read the turn that is running now in this thread, if any: its text and actions so far.',
      parameters: { type: 'object', properties: {} },
    },
  },
] as const;

// Small models send numbers as strings now and then. Coercion keeps those calls useful.
const line = z.coerce.number().int().min(1).max(10_000_000);
const ArgumentSchemas = {
  read_range: z.object({ path: z.string(), start: line, end: line }),
  search: z.object({ pattern: z.string().min(1).max(200), glob: z.string().max(200).optional() }),
  edit: z.object({ path: z.string(), old: z.string(), new: z.string() }),
  write: z.object({ path: z.string(), content: z.string() }),
  run: z.object({ command: z.string().min(1).max(4096) }),
};

// Thread arguments come from the contract schemas. Small models send numbers as strings.
const threadArguments = (args: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      (key === 'since' || key === 'limit') && typeof value === 'string' && /^\d{1,9}$/.test(value)
        ? Number(value)
        : value,
    ]),
  );

class ToolError extends Error {}

// The JS realpath applies a link's target to the path as text, so `here/..` drops `here` even
// when `here` points elsewhere. The kernel resolves `..` against where the link leads, and the
// kernel is what opens the file, so every containment check uses its answer.
const kernelPath = realpathSync.native;
// A disk that ignores case opens `.git` by any spelling, and Windows by its short name as well.
const GIT_FOLDER = /^(\.git|git~\d+)[. ]*(:.*)?$/i;
const within = (root: string, path: string) => path === root || path.startsWith(root + sep);
const escapes = (shown: string) =>
  new ToolError(`${shown} leads outside the project through a link.`);

/**
 * Open a file in the copy and prove the open file is the one its path names inside the copy.
 * The path was checked when the call was planned. A link swapped in since then would carry the
 * open outside, so the check runs again on what was opened. Nonblocking, so a FIFO swapped in
 * cannot hang the turn. A hard link to an outside file passes; no path check can see one.
 */
function openInside(root: string, full: string, shown: string, flags: number, mode?: number) {
  const fd = openSync(full, flags | constants.O_NONBLOCK, mode);
  try {
    const opened = fstatSync(fd);
    let named: string;
    try {
      named = kernelPath(full);
    } catch {
      throw new ToolError(`${shown} changed while it was being opened. Try again.`);
    }
    const found = statSync(named, { throwIfNoEntry: false });
    if (!within(root, named) || found?.dev !== opened.dev || found?.ino !== opened.ino)
      throw escapes(shown);
    return { fd, stat: opened };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Whether a path goes up with `..` from a link, or cannot be followed. The disk goes up from the
 * folder the link leads to, and `resolve` from the link itself, so the two can end at different
 * files. A program opens the first, and a check on the second says nothing about it.
 */
export function upFromLink(folder: string, path: string): boolean {
  const parts = path.split(process.platform === 'win32' ? /[\\/]/ : '/');
  const linked = (above: string) =>
    lstatSync(resolve(folder, above), { throwIfNoEntry: false })?.isSymbolicLink();
  try {
    return parts.some((part, at) => part === '..' && linked(parts.slice(0, at).join('/')));
  } catch {
    return true;
  }
}

/** Resolve a model-supplied path inside scratch. Rejects absolute paths, `..`, .git and escaping symlinks. */
export function scratchPath(scratch: string, value: string) {
  if (upFromLink(scratch, value)) throw escapes(value);
  // Models copy the absolute path they were shown. One inside the copy is the same file.
  if (isAbsolute(value) && value.length <= 1024 && !value.includes('\0'))
    for (const base of [scratch, kernelPath(scratch)]) {
      const within = relative(base, resolve(value));
      if (within && !within.startsWith('..') && !isAbsolute(within)) {
        value = within.split(sep).join('/');
        break;
      }
    }
  const parts = value.split(/[\\/]+/);
  if (
    !value ||
    value.length > 1024 ||
    value.includes('\0') ||
    isAbsolute(value) ||
    /^[A-Za-z]:/.test(value) ||
    value.startsWith('~') ||
    parts.includes('..')
  )
    throw new ToolError(
      `${value} is outside the project. Use a path relative to the project root.`,
    );
  if (parts.some((part) => GIT_FOLDER.test(part)))
    throw new ToolError('Paths inside .git are not available.');
  const root = kernelPath(scratch);
  const full = resolve(root, value);
  const outside = () => escapes(value);
  // Walk up to the nearest entry that exists without following links. A dangling link counts
  // as present here, so a write through it cannot land wherever the link points.
  let probe = full;
  for (;;) {
    const stat = lstatSync(probe, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) {
        let target: string;
        try {
          target = kernelPath(probe);
        } catch {
          throw outside();
        }
        if (!within(root, target)) throw outside();
      }
      break;
    }
    probe = dirname(probe);
  }
  if (!within(root, kernelPath(probe))) throw outside();
  return { root, full, relative: relative(root, full).split(sep).join('/') };
}

/** A file in the copy as text, read through the same checks the tools use. */
export function readScratchFile(scratch: string, value: string, maxBytes?: number) {
  const file = scratchPath(scratch, value);
  if (maxBytes !== undefined) return readText(file, maxBytes);
  const { fd } = openInside(file.root, file.full, file.relative, constants.O_RDONLY);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The longest prefix of `text` within `bytes` bytes. The decoder holds back a split character. */
export const fitBytes = (text: string, bytes: number) =>
  new StringDecoder('utf8').write(Buffer.from(text).subarray(0, Math.max(0, bytes)));

const bound = (text: string, bytes = OUTPUT_BYTES) =>
  Buffer.byteLength(text) <= bytes
    ? text
    : `${fitBytes(text, bytes - 64)}\n[output cut at ${bytes / 1024} KiB]`;

type ScratchFile = ReturnType<typeof scratchPath>;

/** Text of an open file. The size and type come from the open file, so a swap cannot change them. */
function readOpen(
  fd: number,
  stat: ReturnType<typeof fstatSync>,
  shown: string,
  limit = READ_BYTES,
) {
  if (!stat.isFile()) throw new ToolError(`${shown} is not a file.`);
  const size = Number(stat.size);
  if (size > limit) throw new ToolError(`${shown} is too large to read.`);
  // Read one extra byte so a file that grows after stat cannot bypass this size cap.
  const buffer = Buffer.allocUnsafe(size + 1);
  let used = 0;
  while (used < buffer.length) {
    const readNow = readSync(fd, buffer, used, buffer.length - used, used);
    if (!readNow) break;
    used += readNow;
  }
  if (used !== size) throw new ToolError(`${shown} changed while reading. Read it again.`);
  const raw = buffer.subarray(0, used);
  const text = raw.toString('utf8');
  if (raw.subarray(0, 8000).includes(0) || !Buffer.from(text).equals(raw))
    throw new ToolError(`${shown} is not UTF-8 text.`);
  return text;
}

function readText(file: ScratchFile, limit = READ_BYTES) {
  // A link at the last step is refused before the open, which would follow it.
  if (!lstatSync(file.full, { throwIfNoEntry: false })?.isFile())
    throw new ToolError(`${file.relative} is not a file.`);
  const { fd, stat } = openInside(file.root, file.full, file.relative, constants.O_RDONLY);
  try {
    return readOpen(fd, stat, file.relative, limit);
  } finally {
    closeSync(fd);
  }
}

/**
 * Lines `start` to `end` of a file too large to read whole, and its line count. It reads the open
 * file in 1 MiB steps and awaits each, so the controller keeps serving while a large file is
 * counted, and it keeps at most `LINE_KEEP_BYTES` of each asked line.
 */
async function readLargeRange(file: ScratchFile, start: number, end: number) {
  if (!lstatSync(file.full, { throwIfNoEntry: false })?.isFile())
    throw new ToolError(`${file.relative} is not a file.`);
  const { fd, stat } = openInside(file.root, file.full, file.relative, constants.O_RDONLY);
  try {
    if (!stat.isFile()) throw new ToolError(`${file.relative} is not a file.`);
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const kept: { bytes: Buffer; cut: boolean; ended: boolean }[] = [];
    let current: Buffer[] = [];
    let currentBytes = 0;
    let cut = false;
    let line = 1;
    let position = 0;
    let endsWithNewline = false;
    const keep = (from: number, to: number) => {
      const room = LINE_KEEP_BYTES - currentBytes;
      if (room <= 0) {
        if (to > from) cut = true;
        return;
      }
      const stop = Math.min(to, from + room);
      if (stop < to) cut = true;
      current.push(Buffer.from(chunk.subarray(from, stop)));
      currentBytes += stop - from;
    };
    const close = (ended: boolean) => {
      kept.push({ bytes: Buffer.concat(current), cut, ended });
      current = [];
      currentBytes = 0;
      cut = false;
    };
    for (;;) {
      const count = await readAt(fd, chunk, position);
      if (!count) break;
      if (position === 0 && chunk.subarray(0, Math.min(count, 8000)).includes(0))
        throw new ToolError(`${file.relative} is not UTF-8 text.`);
      position += count;
      let from = 0;
      for (let at = chunk.indexOf(10); at >= 0 && at < count; at = chunk.indexOf(10, at + 1)) {
        if (line >= start && line <= end) {
          keep(from, at);
          close(true);
        }
        line++;
        from = at + 1;
      }
      if (from < count && line >= start && line <= end) keep(from, count);
      endsWithNewline = chunk[count - 1] === 10;
    }
    // A file without a final newline still has its last line.
    const total = position === 0 || endsWithNewline ? line - 1 : line;
    if (line >= start && line <= end && !endsWithNewline && position > 0) close(false);
    const rows = kept.map(({ bytes, cut: shortened, ended }) => {
      // A cut can fall inside a character, so the partial character goes.
      const whole = shortened ? completeUtf8(bytes) : bytes;
      const text = whole.toString('utf8');
      if (!Buffer.from(text).equals(whole))
        throw new ToolError(`${file.relative} is not UTF-8 text.`);
      // The same lines `lines()` gives: a carriage return before a newline is part of the break.
      const row = ended && !shortened ? text.replace(/\r$/, '') : text;
      return row;
    });
    return { rows, cut: kept.map((row) => row.cut), total };
  } finally {
    closeSync(fd);
  }
}

const readAt = (fd: number, buffer: Buffer, position: number) =>
  new Promise<number>((settle, fail) =>
    read(fd, buffer, 0, buffer.length, position, (error, bytes) =>
      error ? fail(error) : settle(bytes),
    ),
  );

/** `bytes` without a last character that a cut left incomplete. */
function completeUtf8(bytes: Buffer): Buffer {
  let at = bytes.length;
  // Step back over continuation bytes to the lead byte of the last character.
  while (at > 0 && at > bytes.length - 4 && (bytes[at - 1] & 0xc0) === 0x80) at--;
  if (at === 0) return bytes;
  const lead = bytes[at - 1];
  const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return size > bytes.length - (at - 1) ? bytes.subarray(0, at - 1) : bytes;
}

function writeAll(fd: number, text: string) {
  const data = Buffer.from(text);
  for (let at = 0; at < data.length; ) at += writeSync(fd, data, at, data.length - at, at);
}

const lines = (text: string) => (text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/));

function rangeOutput(
  path: string,
  start: number,
  total: number,
  rows: readonly string[],
  shortened?: readonly boolean[],
): string {
  const shown = rows.map((row, index) => {
    const text =
      row.length > LINE_CHARS || shortened?.[index]
        ? `${row.slice(0, LINE_CHARS)} [line cut]`
        : row;
    return `${start + index}: ${text}`;
  });
  return [`${path} lines ${start}-${start + rows.length - 1} of ${total}`, ...shown].join('\n');
}

async function rangePage(
  path: string,
  start: number,
  requestedEnd: number,
  total: number,
  rows: readonly string[],
  shortened: readonly boolean[] | undefined,
  roomBytes: number,
  fitsRange?: (text: string) => Promise<boolean>,
): Promise<Pick<ToolOutcome, 'status' | 'output'>> {
  const cap = Math.min(OUTPUT_BYTES, roomBytes);
  const fits = async (text: string) =>
    Buffer.byteLength(text) <= cap && (!fitsRange || (await fitsRange(text)));
  const page = (count: number) => {
    const body = rangeOutput(path, start, total, rows.slice(0, count), shortened);
    const next = start + count;
    return next <= Math.min(requestedEnd, total) ? `${body}\nNext start: ${next}` : body;
  };

  const full = page(rows.length);
  if (await fits(full)) return { status: 'ok', output: full };
  // Every retained row and its continuation must fit as one result.
  let low = 1;
  let high = rows.length - 1;
  let best = '';
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const candidate = page(count);
    if (await fits(candidate)) {
      best = candidate;
      low = count + 1;
    } else high = count - 1;
  }
  if (best) return { status: 'ok', output: best };
  const empty = `No whole line fits in the Local context. Next start: ${start}`;
  return { status: 'error', output: (await fits(empty)) ? empty : '' };
}

type FileSpan = Pick<ChatPlanFileRange, 'start' | 'end'>;
export type LocalRangeIssue = { path: string; span?: FileSpan; lines?: number };

/** Read the named file once so every validated range is measured on the same bytes. */
export function measureLocalFileRanges(
  scratch: string,
  path: string,
  ranges: readonly FileSpan[],
): { bytes: number } | { range: LocalRangeIssue } {
  try {
    // Admission runs in the controller transaction. Eight ranges per slice keep this scan
    // bounded before the adapter gets its token and tool budgets.
    const file = scratchPath(scratch, path);
    const text = readText(file, 64 * 1024);
    const all = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let bytes = 0;
    for (const span of ranges) {
      const { start, end } = span;
      if (end > all.length) return { range: { path, span, lines: all.length } };
      const raw = all.slice(start - 1, end);
      const rows = raw.map((row) => row.replace(/\r?\n$/, ''));
      if (
        rows.length !== end - start + 1 ||
        rows.some((row) => row.includes('\0') || row.length > LINE_CHARS) ||
        Buffer.byteLength(rangeOutput(file.relative, start, all.length, rows)) > OUTPUT_BYTES
      )
        return { range: { path, span } };
      bytes += Buffer.byteLength(raw.join(''));
    }
    return { bytes };
  } catch {
    return { range: { path } };
  }
}

/** One hunk with `context` lines around the changed span. A single replacement makes one span. */
export function unifiedDiff(file: string, before: string, after: string, context = 3): FileDiff {
  const a = lines(before);
  const b = lines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  const start = Math.max(0, head - context);
  const lead = a.slice(start, head);
  const trail = a.slice(a.length - tail, a.length - tail + context);
  const oldCount = lead.length + removed.length + trail.length;
  const newCount = lead.length + added.length + trail.length;
  const patch = [
    `--- ${before === '' ? '/dev/null' : `a/${file}`}`,
    `+++ b/${file}`,
    `@@ -${oldCount ? start + 1 : start},${oldCount} +${newCount ? start + 1 : start},${newCount} @@`,
    ...lead.map((value) => ` ${value}`),
    ...removed.map((value) => `-${value}`),
    ...added.map((value) => `+${value}`),
    ...trail.map((value) => ` ${value}`),
  ].join('\n');
  return {
    path: file,
    additions: added.length,
    deletions: removed.length,
    patch: patch.length < 262_144 ? `${patch}\n` : null,
  };
}

// An empty repository whose only job is to apply a copy's .gitignore rules to a plain folder.
let emptyRepository: string | null = null;
function ignoreRules(): string {
  if (emptyRepository && existsSync(emptyRepository)) return emptyRepository;
  const folder = mkdtempSync(join(tmpdir(), 'crewkite-list-'));
  execFileSync('git', ['init', '--bare', '--quiet', folder], {
    stdio: 'ignore',
    env: { PATH: process.env.PATH ?? systemPath(), GIT_CONFIG_NOSYSTEM: '1' },
  });
  emptyRepository = folder;
  return folder;
}

/**
 * Files in scratch, without the ones its .gitignore rules leave out. Symlinks are skipped. Search
 * takes every file; a caller that only needs a sample, such as completion, passes `limit`.
 */
export function listFiles(scratch: string, environment: NodeJS.ProcessEnv, limit?: number) {
  const root = kernelPath(scratch);
  const run = (args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      env: withGitCeiling(environment, root),
      maxBuffer: LIST_BYTES,
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
  let paths: string[] | null = null;
  try {
    // Git lists the copy as a work tree of an empty repository, so build output and other ignored
    // folders stay out, as they do in a checkout. A chat copy has no .git of its own. One that a
    // turn made there is never read, because its settings can name a program for Git to run.
    paths = run([
      '--git-dir',
      ignoreRules(),
      '--work-tree',
      root,
      'ls-files',
      '-z',
      '--others',
      '--exclude-standard',
      // The walk below leaves dependency folders out too, ignored or not.
      '--exclude=node_modules',
    ]);
  } catch {
    // Without Git the walk below lists the copy.
  }
  if (paths === null) {
    const walked: string[] = [];
    paths = walked;
    const walk = (directory: string) => {
      for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
        const child = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules')
          walk(child);
        else if (entry.isFile()) walked.push(child);
      }
    };
    walk('');
  }
  const files: { path: string; bytes: number }[] = [];
  for (const file of paths.sort().slice(0, limit)) {
    const stat = lstatSync(resolve(root, file), { throwIfNoEntry: false });
    if (stat?.isFile()) files.push({ path: file, bytes: stat.size });
  }
  return files;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// shortcut: model patterns run in-process. Nested quantifiers are refused and lines are tested
// up to 500 characters, which stops the usual catastrophic backtracking cases. Upgrade: run the
// search in a worker thread with a deadline.
const nestedQuantifier = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)[+*{]/;

function search(scratch: string, environment: NodeJS.ProcessEnv, pattern: string, glob?: string) {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    regex = new RegExp(escapeRegExp(pattern));
  }
  const root = kernelPath(scratch);
  const hits: string[] = [];
  let more = false;
  // Files too large to search are counted, so the model knows the answer may be incomplete.
  let large = 0;
  for (const file of listFiles(scratch, environment)) {
    if (file.path.split('/').includes('.git')) continue;
    if (
      glob &&
      !matchesGlob(file.path, glob) &&
      !(!glob.includes('/') && matchesGlob(basename(file.path), glob))
    )
      continue;
    if (file.bytes > SEARCH_FILE_BYTES) {
      large++;
      continue;
    }
    let text: string;
    try {
      // listFiles saw a file at this path. A folder above it can still be a link.
      const { fd, stat } = openInside(
        root,
        resolve(root, file.path),
        file.path,
        constants.O_RDONLY,
      );
      try {
        if (!stat.isFile() || stat.size > SEARCH_FILE_BYTES) continue;
        text = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    if (text.slice(0, 8000).includes('\0')) continue;
    const rows = text.split(/\r?\n/);
    for (let index = 0; index < rows.length; index++) {
      if (!regex.test(rows[index].slice(0, LINE_CHARS))) continue;
      if (hits.length === SEARCH_HITS) {
        more = true;
        break;
      }
      hits.push(`${file.path}:${index + 1}: ${rows[index].trim()}`.slice(0, HIT_CHARS));
    }
    if (more) break;
  }
  // With the hit limit reached the walk stopped early, so the count would be short.
  const skipped =
    large && !more
      ? [
          `${large.toLocaleString('en-US')} ${large === 1 ? 'file' : 'files'} over 1 MiB ${large === 1 ? 'was' : 'were'} not searched. Use read_range or run on them.`,
        ]
      : [];
  if (!hits.length) return ['No matches.', ...skipped].join('\n');
  return [
    ...hits,
    ...(more ? [`Showing the first ${SEARCH_HITS} hits. Narrow the pattern or add a glob.`] : []),
    ...skipped,
  ].join('\n');
}

function runCommand(command: string, context: ToolContext) {
  return new Promise<{ status: 'ok' | 'error'; output: string }>((settle) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: kernelPath(context.scratch),
      env: context.environment,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const group = child.pid ?? 0;
    if (group > 0) context.onGroup?.(group);
    let tail = '';
    let ending: string | null = null;
    let exit: string | null = null;
    let done = false;
    const send = (signal: NodeJS.Signals) => {
      if (group > 0 && !groupAbsent(group))
        try {
          signalGroup(group, signal);
        } catch {}
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      context.signal?.removeEventListener('abort', abort);
      child.stdout.destroy();
      child.stderr.destroy();
      const shown = tail
        .split(/\r?\n/)
        .slice(-RUN_TAIL_LINES - 1)
        .join('\n')
        .trimEnd();
      const status = ending ?? exit ?? 'ended';
      settle({
        status: !ending && exit === 'exit 0' ? 'ok' : 'error',
        output: bound(shown ? `${status}\n${shown}` : status),
      });
    };
    // The group owns what the command started. Every end terminates the group and kills it a
    // second later if anything is left. A process that left the group can hold the pipes open,
    // so the call finishes two seconds after termination either way.
    const terminate = (reason: string | null) => {
      if (reason) ending ??= reason;
      send('SIGTERM');
      setTimeout(() => send('SIGKILL'), KILL_MS).unref();
      setTimeout(finish, 2 * KILL_MS).unref();
    };
    const collect = (text: string) => {
      context.onOutput?.(text);
      tail = (tail + text).slice(-OUTPUT_BYTES);
    };
    const abort = () => terminate('stopped');
    const limit = setTimeout(
      () => terminate(`timed out after ${RUN_SECONDS} s`),
      RUN_SECONDS * 1000,
    );
    // The stream decodes, so a character split across two reads stays whole.
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    context.signal?.addEventListener('abort', abort, { once: true });
    if (context.signal?.aborted) abort();
    child.once('exit', (code, signal) => {
      exit = code !== null ? `exit ${code}` : `ended by ${signal ?? 'a signal'}`;
      terminate(null);
    });
    child.once('error', (error) => {
      ending ??= `could not start: ${error.message}`;
      if (group <= 0) finish();
    });
    child.once('close', finish);
  });
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '');
function describe(name: string, args: Record<string, unknown>) {
  const target = textOf(args.path) || '(no path)';
  const [kind, title]: [ChatToolKind, string] =
    name === 'read_range'
      ? ['read', `Read ${target}:${String(args.start ?? '?')}-${String(args.end ?? '?')}`]
      : name === 'search'
        ? [
            'search',
            `Search ${JSON.stringify(textOf(args.pattern))}${args.glob ? ` in ${textOf(args.glob)}` : ''}`,
          ]
        : name === 'edit'
          ? ['edit', `Edit ${target}`]
          : name === 'write'
            ? ['edit', `Create ${target}`]
            : name === 'run'
              ? ['command', `Run ${textOf(args.command) || '(no command)'}`]
              : name === 'thread_turns'
                ? ['read', 'Read thread turns']
                : name === 'thread_turn'
                  ? ['read', `Read thread turn ${textOf(args.id) || '(no id)'}`]
                  : name === 'thread_diff'
                    ? ['read', `Read thread diff${args.path ? ` of ${textOf(args.path)}` : ''}`]
                    : name === 'thread_checks'
                      ? ['read', 'Read thread checks']
                      : name === 'thread_live'
                        ? ['read', 'Read the running turn']
                        : ['other', `Unknown tool ${name || '(no name)'}`];
  return { kind, title: title.slice(0, 1024) };
}

/** A result cut to the room the Local prompt has left. The notice says so, so the model asks again. */
const CUT_NOTICE = '\n[cut to fit the Local context; ask for less]';
const cutToRoom = (text: string, bytes: number) => {
  if (Buffer.byteLength(text) <= bytes) return text;
  // Room too small for the notice gets the text alone, and none gets nothing.
  return bytes > Buffer.byteLength(CUT_NOTICE)
    ? `${fitBytes(text, bytes - Buffer.byteLength(CUT_NOTICE))}${CUT_NOTICE}`
    : fitBytes(text, bytes);
};

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** One thread read as compact text. Each result is checked against its contract first. */
async function readThread(
  name: string,
  args: Record<string, unknown>,
  threads: ThreadReads,
  limit: number,
  fitsDiff?: ToolContext['fitsDiff'],
) {
  switch (name) {
    case 'thread_turns': {
      const { turns } = ThreadTurnsResultSchema.parse(
        await threads.turns(ThreadTurnsArgsSchema.parse(args)),
      );
      return turns.length
        ? turns
            .map(
              (turn) =>
                `#${turn.sequence} ${turn.id} ${turn.family} ${turn.model} ${turn.role} ${turn.status}, ${turn.changedFiles} files: ${oneLine(turn.reply)}`,
            )
            .join('\n')
        : 'No turns match.';
    }
    case 'thread_turn': {
      const turn = ThreadTurnResultSchema.parse(
        await threads.turn(ThreadTurnArgsSchema.parse(args)),
      );
      return [
        `Turn ${turn.id} [conclusion; ${turn.copy}]${turn.truncated ? ' (reply cut at 32 KiB)' : ''}`,
        'Reply:',
        turn.reply || '(empty)',
        'Actions:',
        ...turn.trace.map(
          (entry) =>
            `- ${entry.kind} ${entry.outcome}: ${entry.title}${entry.target ? ` (${entry.target})` : ''}`,
        ),
        `Files changed: ${turn.files.join(', ') || 'none'}`,
      ].join('\n');
    }
    case 'thread_diff': {
      // Keep enough room to return a cursor with the page.
      const cursorRoom = 64;
      const noRoom = 'The Local context has no room for another diff page.';
      if (limit <= cursorRoom) return noRoom;
      const parsed = ThreadDiffArgsSchema.parse(args);
      const result = ThreadDiffResultSchema.parse(await threads.diff(parsed, limit - cursorRoom));
      const render = (diff: string, more: string | null) =>
        `${diff || 'No changes.'}${more ? `\n[more: call thread_diff with cursor "${more}"]` : ''}`;
      const whole = render(result.diff, result.more);
      if (!fitsDiff || (await fitsDiff(whole))) return whole;
      // A dense page can exceed the byte estimate. Advance only by the bytes actually returned.
      const start = Math.max(0, Number(parsed.cursor ?? 0) || 0);
      for (
        let bytes = Math.floor(Buffer.byteLength(result.diff) / 2);
        bytes > 0;
        bytes = Math.floor(bytes / 2)
      ) {
        const prefix = fitBytes(result.diff, bytes);
        if (!prefix) break;
        const page = render(prefix, String(start + Buffer.byteLength(prefix)));
        if (await fitsDiff(page)) return page;
      }
      return (await fitsDiff(noRoom)) ? noRoom : '';
    }
    case 'thread_checks': {
      const { lines } = ThreadChecksResultSchema.parse(await threads.checks());
      return lines.length ? lines.join('\n') : 'No checks have run.';
    }
    default: {
      const live = ThreadLiveResultSchema.parse(await threads.live());
      if (live.state === 'none') return 'No turn is running.';
      return [
        `Running: ${live.family} ${live.model} ${live.role}, ${Math.round(live.elapsedMs / 1000)} s.`,
        'Text so far:',
        live.text || '(none yet)',
        'Actions:',
        ...live.trace.map(
          (entry) =>
            `- ${entry.kind} ${entry.outcome}: ${entry.title}${entry.target ? ` (${entry.target})` : ''}`,
        ),
      ].join('\n');
    }
  }
}

/** Check a call and plan it without side effects, so a permission card can show what it does. */
export function prepareTool(name: string, input: unknown, context: ToolContext): PreparedTool {
  const args =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const { kind, title } = describe(name, args);
  const roomBytes = Math.max(0, context.readBytes ?? Number.POSITIVE_INFINITY);
  const failed = (error: string): PreparedTool => ({
    name,
    kind,
    title,
    error,
    detail: null,
    execute: async () => ({ kind, title, status: 'error', output: error }),
  });
  const ready = (detail: string | null, work: () => Promise<Omit<ToolOutcome, 'kind' | 'title'>>) =>
    ({
      name,
      kind,
      title,
      error: null,
      detail,
      execute: async () => {
        try {
          return { kind, title, ...(await work()) };
        } catch (error) {
          const output = error instanceof Error ? error.message : 'The tool failed.';
          return { kind, title, status: 'error', output } as const;
        }
      },
    }) satisfies PreparedTool;
  try {
    switch (name) {
      case 'read_range': {
        const call = ArgumentSchemas.read_range.parse(args);
        const file = scratchPath(context.scratch, call.path);
        return ready(null, async () => {
          const requestedEnd = Math.max(call.start, call.end);
          const wanted = Math.min(requestedEnd, call.start + READ_LINES - 1);
          const size = lstatSync(file.full, { throwIfNoEntry: false })?.size ?? 0;
          // A file past the whole-file read limit is read in steps, so only the asked lines load.
          const large = size > READ_BYTES ? await readLargeRange(file, call.start, wanted) : null;
          const all = large ? null : lines(readText(file));
          const total = large ? large.total : (all as string[]).length;
          if (call.start > total) throw new ToolError(`${file.relative} has ${total} lines.`);
          const end = Math.min(wanted, total);
          const picked = large ? large.rows : (all as string[]).slice(call.start - 1, end);
          return rangePage(
            file.relative,
            call.start,
            requestedEnd,
            total,
            picked,
            large?.cut,
            roomBytes,
            context.fitsRange,
          );
        });
      }
      case 'search': {
        const call = ArgumentSchemas.search.parse(args);
        if (nestedQuantifier.test(call.pattern))
          return failed('Patterns with nested repeats are not supported. Simplify the pattern.');
        return ready(null, async () => ({
          status: 'ok',
          output: cutToRoom(
            search(context.scratch, context.environment, call.pattern, call.glob),
            roomBytes,
          ),
        }));
      }
      case 'edit': {
        const call = ArgumentSchemas.edit.parse(args);
        const file = scratchPath(context.scratch, call.path);
        const before = readText(file);
        // Models write \n. A CRLF file only matches when the edit uses its line endings.
        const crlf = before.includes('\r\n');
        let old = crlf ? call.old.replace(/\r?\n/g, '\r\n') : call.old;
        let next = crlf ? call.new.replace(/\r?\n/g, '\r\n') : call.new;
        if (!old) return failed('old must not be empty.');
        let first = before.indexOf(old);
        if (first < 0) {
          // A numbered read adds display prefixes. Strip them only when the literal edit misses.
          const numbers = /^\d+: /gm;
          old = old.replace(numbers, '');
          next = next.replace(numbers, '');
          if (old) first = before.indexOf(old);
        }
        if (first < 0)
          return failed(
            `old text was not found in ${file.relative}. Read the lines again and copy them exactly.`,
          );
        let count = 0;
        for (let at = first; at >= 0; at = before.indexOf(old, at + 1)) count++;
        if (count > 1)
          return failed(
            `old text appears ${count} times in ${file.relative}. Include nearby lines so it matches once.`,
          );
        const after = before.slice(0, first) + next + before.slice(first + old.length);
        const diff = unifiedDiff(file.relative, before, after);
        return ready(diff.patch, async () => {
          // One open file for the compare and the write, so the bytes compared are the bytes
          // replaced.
          if (!lstatSync(file.full, { throwIfNoEntry: false })?.isFile())
            throw new ToolError(`${file.relative} is not a file.`);
          const { fd, stat } = openInside(file.root, file.full, file.relative, constants.O_RDWR);
          try {
            if (readOpen(fd, stat, file.relative) !== before)
              throw new ToolError(`${file.relative} changed before the edit ran. Read it again.`);
            ftruncateSync(fd, 0);
            writeAll(fd, after);
          } finally {
            closeSync(fd);
          }
          return {
            status: 'ok',
            output: bound(`Edited ${file.relative}.\n${diff.patch ?? ''}`),
            diff,
            changedPath: file.relative,
          };
        });
      }
      case 'write': {
        const call = ArgumentSchemas.write.parse(args);
        const file = scratchPath(context.scratch, call.path);
        if (lstatSync(file.full, { throwIfNoEntry: false }))
          return failed(`${file.relative} exists. Use edit to change it.`);
        if (Buffer.byteLength(call.content) >= WRITE_BYTES)
          return failed(`New files must be under ${WRITE_BYTES / 1024} KiB.`);
        const diff = unifiedDiff(file.relative, '', call.content);
        return ready(diff.patch, async () => {
          // The folders may have changed since the call was planned. Check them again before
          // creating any, and once more after.
          scratchPath(context.scratch, call.path);
          mkdirSync(dirname(file.full), { recursive: true });
          if (!within(file.root, kernelPath(dirname(file.full)))) throw escapes(file.relative);
          // O_EXCL never follows a link at the last step. A folder swapped for a link after the
          // check above can still place the new empty file outside; the open check then refuses
          // to write into it. Node has no openat, which would close that gap.
          const { fd } = openInside(
            file.root,
            file.full,
            file.relative,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o666,
          );
          try {
            writeAll(fd, call.content);
          } finally {
            closeSync(fd);
          }
          return {
            status: 'ok',
            output: `Created ${file.relative} with ${diff.additions} lines.`,
            diff,
            changedPath: file.relative,
          };
        });
      }
      case 'thread_turns':
      case 'thread_turn':
      case 'thread_diff':
      case 'thread_checks':
      case 'thread_live': {
        const threads = context.threads;
        if (!threads) return failed('Thread tools are not available in this turn.');
        const limit = Math.min(context.threadBytes ?? OUTPUT_BYTES, roomBytes);
        return ready(null, async () => ({
          status: 'ok',
          output: cutToRoom(
            await readThread(name, threadArguments(args), threads, limit, context.fitsDiff),
            limit,
          ),
        }));
      }
      case 'run': {
        const call = ArgumentSchemas.run.parse(args);
        return ready(call.command, async () => {
          if (!context.permitted) throw new ToolError('Commands need the person to approve them.');
          return runCommand(call.command, context);
        });
      }
      default:
        return failed(
          `There is no tool named ${name}. Use ${LOCAL_TOOLS.map((tool) => tool.function.name).join(', ')}.`,
        );
    }
  } catch (error) {
    if (error instanceof z.ZodError)
      return failed(
        `The arguments for ${name} are invalid: ${error.issues.map((issue) => `${issue.path.join('.') || 'input'} ${issue.message}`).join('; ')}.`,
      );
    if (error instanceof ToolError) return failed(error.message);
    return failed(error instanceof Error ? error.message : 'The tool failed.');
  }
}

/** Check and run one call. `run` only runs when the context says the person approved it. */
export function runTool(name: string, input: unknown, context: ToolContext) {
  return prepareTool(name, input, context).execute();
}
