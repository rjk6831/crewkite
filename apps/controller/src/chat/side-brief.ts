import {
  BYTES_PER_TOKEN_ESTIMATE,
  type ChatFamily,
  LOCAL_REPLY_MARGIN,
  localReplyFloor,
} from '@crewkite/contracts';
import {
  type BriefEntry,
  entryHeading,
  entryText,
  familyName,
  OLDER_TURNS_LINE,
  observationHeading,
  oneLine,
  onePatch,
  PROVENANCE_LINE,
  THREAD_TOOLS_LINE,
} from './prompt.ts';

// A side question reads the thread from a brief sized to the window its model reported. The full
// handoff packet can run past a small Local window: in one run it sent 13,034 tokens to an 8,192
// window and the model refused. The brief keeps what the question needs most and drops the rest,
// and the thread tools read whatever was dropped.

/** The bound of the handoff packet. A side brief never grows past it, whatever the window. */
export const SIDE_BRIEF_BYTES = 96 * 1024;
// The adapter adds its own framing to the system context, such as Local's tool lines at about
// 1 KiB, and a few tokens per message.
const FRAMING_TOKENS = 512;
const PERSON_BYTES = 2 * 1024;
const REPLY_BYTES = 6 * 1024;
const RUNNING_BYTES = 512;
const FILES_BYTES = 3 * 1024;
const EXCERPT_BYTES = 16 * 1024;
// Older turns keep 600 characters each, the rule the handoff packet uses for older replies.
const EARLIER_CHARACTERS = 600;
const LATEST_EXCHANGE = 'The latest exchange in the thread:';
const NEWEST_MESSAGE = 'The newest message in the thread:';
const NEWEST_REPLY = 'The newest reply in the thread:';

/**
 * Bytes a token is taken to hold. Local windows are small and its tokenizers split dense text
 * finely, so Local is sized at two bytes a token. The others keep the slice fit check's three.
 * shortcut: an estimate can differ from the model's tokenizer. Upgrade: count with the runtime
 * tokenizer where the adapter has one. The Local adapter counts exactly and refuses a request
 * that still runs over.
 */
export const bytesPerToken = (family: ChatFamily) =>
  family === 'local' ? 2 : BYTES_PER_TOKEN_ESTIMATE;

/** Tokens a text takes for a family, estimated without a tokenizer. */
export const estimateTokens = (text: string, family: ChatFamily) =>
  Math.ceil(Buffer.byteLength(text) / bytesPerToken(family));

/**
 * Tokens left for the brief in a window of `window` tokens. The reply keeps the floor the Local
 * adapter enforces, and the system context keeps its measured size plus the adapter's framing.
 */
export function sideRoom(window: number, systemBytes: number, family: ChatFamily): number {
  return Math.max(
    0,
    window -
      localReplyFloor(window) -
      LOCAL_REPLY_MARGIN -
      Math.ceil(systemBytes / bytesPerToken(family)) -
      FRAMING_TOKENS,
  );
}

/** Bytes the brief may take. With no reported window it keeps the packet's bound. */
export const sideBudget = (window: number | null, systemBytes: number, family: ChatFamily) =>
  window === null
    ? SIDE_BRIEF_BYTES
    : Math.min(SIDE_BRIEF_BYTES, sideRoom(window, systemBytes, family) * bytesPerToken(family));

export type SideBriefInput = Readonly<{
  family: ChatFamily;
  question: string;
  /** The context the target model reported, or null when it reported none. */
  window: number | null;
  /** Bytes of the system context the turn sends. */
  systemBytes: number;
  threadTools: boolean;
  /** The newest message in the main thread before the question: the person's, or a brief CrewKite wrote. */
  person: BriefEntry | null;
  /** The newest reply in the main thread. */
  reply: BriefEntry | null;
  /** The reply answers the person's newest message. Otherwise it came before that message. */
  replied: boolean;
  /** What the thread's running turn does now, or null. */
  running: string | null;
  /** The base commit the change observations compare against. */
  base: string;
  /** The changed files as `- path +a -d` lines. */
  files: readonly string[];
  /** Why the copy could not be read. */
  unreadable?: string;
  patches: readonly Readonly<{ path: string; patch: string }>[];
  /** The line naming the replies an /i-compact left out, or empty. It is never cut. */
  leftOut?: string;
  /** Main-thread entries before the latest exchange, oldest first. */
  earlier: readonly BriefEntry[];
}>;

export type SideBrief =
  | { kind: 'brief'; text: string; budget: number }
  | { kind: 'too-large'; tokens: number; room: number };

/** Text cut to `bytes` at a line where one is near, with a mark. Whole when it fits. */
function cut(text: string, bytes: number): string | null {
  if (Buffer.byteLength(text) <= bytes) return text;
  const mark = '\n[trimmed]';
  const room = bytes - Buffer.byteLength(mark);
  if (room < 64) return null;
  let kept = text.slice(0, room);
  while (Buffer.byteLength(kept) > room) kept = kept.slice(0, Math.floor(kept.length * 0.9));
  const line = kept.lastIndexOf('\n');
  if (line > kept.length * 0.8) kept = kept.slice(0, line);
  return `${kept.toWellFormed()}${mark}`;
}

/** A file the question names by its path, or by a file name of four characters or more. */
function named(question: string, path: string): boolean {
  if (question.includes(path)) return true;
  const name = path.split('/').at(-1) ?? '';
  return name.length >= 4 && question.toLowerCase().includes(name.toLowerCase());
}

/**
 * The brief for one side question. Parts go in by priority, each up to its cap from what is
 * left: the opening and the question, which are never cut, the latest exchange, what runs now,
 * the changed files, patches of the files the question names, and older turns newest first.
 * Side questions never enter it. It reads oldest first and ends on the question.
 */
export function sideBrief(input: SideBriefInput): SideBrief {
  const budget = sideBudget(input.window, input.systemBytes, input.family);
  // The tools line is a paragraph of its own, so an adapter without thread tools can take it out.
  const opening = [
    `Side question to ${familyName[input.family]} about this thread. Answer from what follows and the scratch copy, and change nothing.`,
    PROVENANCE_LINE,
    ...(input.threadTools ? [THREAD_TOOLS_LINE] : []),
  ].join('\n\n');
  const question = `Side question from the person:\n${input.question}`;
  const files = input.unreadable ? [oneLine(input.unreadable)] : input.files;
  const filesHeading = input.unreadable ? '[observation] ' : `${observationHeading(input.base)}\n`;
  const patchesHeading = `[observation] Patches against ${input.base.slice(0, 7)} for the files the question names:`;
  const parts = {
    earlier: [] as string[],
    dropped: false,
    person: null as string | null,
    reply: null as string | null,
    running: null as string | null,
    files: null as string | null,
    excerpts: null as string | null,
  };
  const assemble = () =>
    [
      opening,
      input.leftOut ?? '',
      parts.earlier.length
        ? `Earlier in the thread, oldest first:\n\n${parts.earlier.join('\n\n')}`
        : '',
      parts.dropped && input.threadTools ? OLDER_TURNS_LINE : '',
      // A reply that came before the person's newest message prints first under its own heading,
      // so it never reads as the answer to that message.
      input.replied && (parts.person || parts.reply)
        ? [LATEST_EXCHANGE, parts.person, parts.reply].filter(Boolean).join('\n\n')
        : '',
      !input.replied && parts.reply ? `${NEWEST_REPLY}\n\n${parts.reply}` : '',
      !input.replied && parts.person ? `${NEWEST_MESSAGE}\n\n${parts.person}` : '',
      parts.running ?? '',
      parts.files ? `${filesHeading}${parts.files}` : '',
      parts.excerpts ? `${patchesHeading}\n${parts.excerpts}` : '',
      question,
    ]
      .filter(Boolean)
      .join('\n\n');
  const used = () => Buffer.byteLength(assemble());
  // Local's estimate is deliberately coarse, and a few KiB of project notes can take all of a
  // 4,096 window by it. The opening and the question then go alone, and the adapter's exact count
  // decides whether they fit.
  if (used() > budget && input.family === 'local')
    return { kind: 'brief', text: assemble(), budget };
  if (used() > budget)
    return {
      kind: 'too-large',
      tokens: estimateTokens(assemble(), input.family),
      room: Math.floor(budget / bytesPerToken(input.family)),
    };
  // A part's headings and separators come out of what it may take, so the total never passes.
  const place = (cap: number, write: (bytes: number) => void, overhead: number) => {
    const room = Math.min(cap, budget - used() - overhead);
    if (room > 0) write(room);
  };
  const placeEntry = (
    entry: BriefEntry | null,
    part: 'person' | 'reply',
    cap: number,
    section: string,
  ) => {
    if (!entry?.text) return;
    const heading = `${entryHeading(entry)}\n`;
    const overhead =
      Buffer.byteLength(heading) + 2 + (section ? Buffer.byteLength(section) + 2 : 0);
    place(
      cap,
      (bytes) => {
        const text = cut(entryText(entry), bytes);
        if (text !== null) parts[part] = heading + text;
      },
      overhead,
    );
  };
  placeEntry(
    input.person,
    'person',
    PERSON_BYTES,
    input.replied ? LATEST_EXCHANGE : NEWEST_MESSAGE,
  );
  placeEntry(
    input.reply,
    'reply',
    REPLY_BYTES,
    input.replied ? (parts.person ? '' : LATEST_EXCHANGE) : NEWEST_REPLY,
  );
  if (input.running)
    place(RUNNING_BYTES, (bytes) => (parts.running = cut(input.running ?? '', bytes)), 2);
  if (files.length)
    place(
      FILES_BYTES,
      (bytes) => {
        const kept: string[] = [];
        let size = 0;
        for (const line of files) {
          const more = `And ${files.length - kept.length - 1} more files.`;
          if (size + Buffer.byteLength(line) + 1 + Buffer.byteLength(more) + 1 > bytes) break;
          kept.push(line);
          size += Buffer.byteLength(line) + 1;
        }
        const left = files.length - kept.length;
        if (kept.length)
          parts.files = [...kept, ...(left ? [`And ${left} more files.`] : [])].join('\n');
      },
      Buffer.byteLength(filesHeading) + 2,
    );
  const excerpts = input.patches.filter((file) => named(input.question, file.path));
  if (excerpts.length)
    place(
      EXCERPT_BYTES,
      (bytes) => {
        const shown: string[] = [];
        let left = bytes;
        for (const file of excerpts) {
          const text = cut(onePatch(file.path, file.patch).trimEnd(), left - 2);
          if (!text) break;
          shown.push(text);
          left -= Buffer.byteLength(text) + 2;
        }
        if (shown.length) parts.excerpts = shown.join('\n\n');
      },
      Buffer.byteLength(patchesHeading) + 3,
    );
  // Older turns go in newest first until one does not fit. The line about the rest takes its
  // room first, so it always has a place.
  parts.dropped = input.earlier.length > 0;
  for (let index = input.earlier.length - 1; index >= 0; index--) {
    const entry = input.earlier[index];
    const body = entryText(entry);
    const text =
      body.length > EARLIER_CHARACTERS
        ? `${body.slice(0, EARLIER_CHARACTERS).toWellFormed()} [trimmed]`
        : body;
    parts.earlier.unshift(`${entryHeading(entry)}\n${text}`);
    if (used() > budget) {
      parts.earlier.shift();
      break;
    }
    if (index === 0) parts.dropped = false;
  }
  if (used() > budget) parts.dropped = false;
  return { kind: 'brief', text: assemble(), budget };
}
