import {
  BYTES_PER_TOKEN_ESTIMATE,
  type ChatFamily,
  LOCAL_REPLY_MARGIN,
  localReplyFloor,
} from '@crewkite/contracts';
import { familyName, OLDER_TURNS_LINE, quoted, THREAD_TOOLS_LINE } from './prompt.ts';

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
  person: string | null;
  /**
   * The heading of that newest message when CrewKite wrote it as a brief, such as "CrewKite's
   * brief to the fixer". The brief is then quoted, the way a handoff brief quotes it (ADR 0068).
   */
  personBrief?: string;
  /** The newest reply in the main thread. */
  reply: string | null;
  /** The reply answers the person's newest message. Otherwise it came before that message. */
  replied: boolean;
  /** What the thread's running turn does now, or null. */
  running: string | null;
  /** The changed files as `path +a -d` lines, or the line that says why they could not be read. */
  files: readonly string[];
  patches: readonly Readonly<{ path: string; patch: string }>[];
  /** The line naming the replies an /i-compact left out, or empty. It is never cut. */
  leftOut?: string;
  /** Main-thread messages before the latest exchange, oldest first. A brief carries its heading. */
  earlier: readonly Readonly<{ role: 'user' | 'assistant'; text: string; brief?: string }>[];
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
    ...(input.threadTools ? [THREAD_TOOLS_LINE] : []),
  ].join('\n\n');
  const question = `Side question from the person:\n${input.question}`;
  const parts = {
    earlier: [] as string[],
    dropped: false,
    person: null as string | null,
    reply: null as string | null,
    running: null as string | null,
    files: null as string | null,
    excerpts: null as string | null,
  };
  const who = input.personBrief ?? 'Person';
  const personText = input.person && input.personBrief ? quoted(input.person) : input.person;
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
        ? [
            'The latest exchange in the thread:',
            ...(parts.person ? [`${who}:\n${parts.person}`] : []),
            ...(parts.reply ? [`Assistant:\n${parts.reply}`] : []),
          ].join('\n\n')
        : '',
      !input.replied && parts.reply ? `The newest reply in the thread:\n\n${parts.reply}` : '',
      !input.replied && parts.person
        ? `${input.personBrief ? `${input.personBrief}, the newest message` : "The person's newest message"} in the thread:\n\n${parts.person}`
        : '',
      parts.running ?? '',
      parts.files
        ? `Files changed in the scratch copy against the base commit:\n${parts.files}`
        : '',
      parts.excerpts ? `Patches of the files the question names:\n${parts.excerpts}` : '',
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
  if (input.person)
    place(PERSON_BYTES, (bytes) => (parts.person = cut(personText ?? '', bytes)), 96);
  if (input.reply) place(REPLY_BYTES, (bytes) => (parts.reply = cut(input.reply ?? '', bytes)), 64);
  if (input.running)
    place(RUNNING_BYTES, (bytes) => (parts.running = cut(input.running ?? '', bytes)), 2);
  if (input.files.length)
    place(
      FILES_BYTES,
      (bytes) => {
        const kept: string[] = [];
        let size = 0;
        for (const line of input.files) {
          const more = `And ${input.files.length - kept.length - 1} more files.`;
          if (size + Buffer.byteLength(line) + 1 + Buffer.byteLength(more) + 1 > bytes) break;
          kept.push(line);
          size += Buffer.byteLength(line) + 1;
        }
        const left = input.files.length - kept.length;
        if (kept.length)
          parts.files = [...kept, ...(left ? [`And ${left} more files.`] : [])].join('\n');
      },
      72,
    );
  const excerpts = input.patches.filter((file) => named(input.question, file.path));
  if (excerpts.length)
    place(
      EXCERPT_BYTES,
      (bytes) => {
        const shown: string[] = [];
        let left = bytes;
        for (const file of excerpts) {
          const text = cut(file.patch.trimEnd(), left - 2);
          if (!text) break;
          shown.push(text);
          left -= Buffer.byteLength(text) + 2;
        }
        if (shown.length) parts.excerpts = shown.join('\n\n');
      },
      48,
    );
  // Older turns go in newest first until one does not fit. The line about the rest takes its
  // room first, so it always has a place.
  parts.dropped = input.earlier.length > 0;
  for (let index = input.earlier.length - 1; index >= 0; index--) {
    const entry = input.earlier[index];
    const text =
      entry.text.length > EARLIER_CHARACTERS
        ? `${entry.text.slice(0, EARLIER_CHARACTERS).toWellFormed()} [trimmed]`
        : entry.text;
    const line = entry.brief
      ? `${entry.brief}:\n${quoted(text)}`
      : `${entry.role === 'user' ? 'Person' : 'Assistant'}:\n${text}`;
    parts.earlier.unshift(line);
    if (used() > budget) {
      parts.earlier.shift();
      break;
    }
    if (index === 0) parts.dropped = false;
  }
  if (used() > budget) parts.dropped = false;
  return { kind: 'brief', text: assemble(), budget };
}
