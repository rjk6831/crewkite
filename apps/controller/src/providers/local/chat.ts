import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { moveOver } from '@crewkite/client/private-path';
import {
  type AgentEvent,
  type ChatFailure,
  type ChatOutputLimit,
  type ChatPermissionOption,
  ChatPlanSchema,
  type ChatPlanSlice,
  type ChatTurnStats,
  LOCAL_REPLY_MARGIN,
  localBudget,
  localReplyFloor,
} from '@crewkite/contracts';
import type {
  ChatInput,
  ChatMessage,
  ChatMessageInput,
  FilesNamespace,
  LLMActionOpts,
  LLMPredictionStats,
  PredictionResult,
  Tool,
} from '@lmstudio/sdk';
import { z } from 'zod';
import {
  type ChatAdapter,
  type ChatHistoryEntry,
  type ChatTurnHandle,
  type ChatTurnRequest,
  type ChatTurnResult,
  chatFailure,
} from '../../chat/adapter.ts';
import {
  type LocalPathChoice,
  type LocalPathQuestion,
  localPlanMarked,
  normalizeLocalPlan,
  readLocalPlan,
} from '../../chat/local-plan-intake.ts';
import {
  fitBytes,
  LOCAL_TOOLS,
  listFiles,
  type PreparedTool,
  prepareTool,
  READ_LINES,
  RUN_SECONDS,
  RUN_TAIL_LINES,
  readScratchFile,
  SEARCH_HITS,
  THREAD_TOOLS,
} from '../../chat/local-tools.ts';
import { validatePlan } from '../../chat/plan.ts';
import {
  attachedLine,
  attachedSection,
  byteSize,
  quoted,
  withoutThreadToolsLine,
} from '../../chat/prompt.ts';
import { cachedRepoMap, outlineRepo } from '../../chat/repo-map.ts';
import { SANDBOX_COMMAND_SECONDS } from '../../chat/sandboxed-command.ts';
import type { ThreadReads } from '../../chat/thread-reader.ts';
import { frameTrace } from '../../chat/trace.ts';
import { withGitCeiling } from '../../host/git-ceiling.ts';
import { localEvidenceBytes, localPromptRoom, localThreadReadBytes } from './budget.ts';

// Local chat over the LM Studio SDK. The model has no agent loop of its own, so CrewKite runs
// it: a small prompt (framing, a repo map, a rolling summary, the recent turns), the SDK's
// `act` rounds with CrewKite's bounded tools, and permission prompts for edits and commands.
// Type-only SDK imports keep the SDK runtime out of this module; `connect` supplies the model.

/** The part of the SDK's loaded model this adapter uses. The SDK's `LLM` satisfies it. */
export type LoadedModelLike = {
  act(chat: ChatInput, tools: Tool[], options: LLMActionOpts): Promise<unknown>;
  countTokens(text: string): Promise<number>;
};
/** The part of the SDK client's file namespace this adapter uses. */
export type LocalFiles = Pick<FilesNamespace, 'prepareImageBase64'>;
/**
 * `fellBack` is true when the requested model is not loaded and `modelKey` names another one.
 * `vision` is what the runtime reports for that model. `files` belongs to the same client, so
 * an image it prepares lives as long as the turn. `dispose` closes the runtime client the
 * connection opened. It is safe to call more than once.
 */
export type LocalConnect = (request: ChatTurnRequest) => Promise<{
  model: LoadedModelLike;
  /** The context the loaded instance reports. Every budget in a turn is a function of it. */
  contextLength: number;
  /** True when the runtime takes a reasoning budget for this model, not only a thinking toggle. */
  reasoningBudget?: boolean;
  /** The native transport can request a JSON schema for a prediction with no tools. */
  structuredOutput?: true;
  /** What the connect's probe found: true when the runtime took the turn with no token sent. */
  connectedWithoutToken?: boolean;
  modelKey: string;
  fellBack: boolean;
  vision: boolean;
  files: LocalFiles;
  dispose: () => Promise<void>;
}>;

/**
 * Types Local inlines into the message as text. The model reads them like the rest of the
 * message, so they count toward its context. The catalog reports the same list.
 */
export const LOCAL_TEXT_TYPES = [
  'text/*',
  'application/json',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/javascript',
  'application/sql',
  'application/x-sh',
] as const;
const textType = (mimeType: string) => {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  return base.startsWith('text/') || (LOCAL_TEXT_TYPES as readonly string[]).includes(base);
};

type TurnFile = NonNullable<ChatTurnRequest['files']>[number];

// Text and code run about three to five bytes a token, so a text file larger than the token
// budget times eight cannot fit. The prompt build still counts the tokens of what is read.
const TEXT_BYTES_PER_TOKEN = 8;

/** A fence longer than any backtick run in the content, so the content cannot close it early. */
const fenced = (content: string) => {
  const ticks = '`'.repeat(
    Math.max(3, ...[...content.matchAll(/`+/g)].map((run) => run[0].length + 1)),
  );
  return `${ticks}\n${content}${content.endsWith('\n') ? '' : '\n'}${ticks}`;
};

/**
 * Sort the turn's files before any token is spent. Images go to a vision model as images, text
 * goes into the message in full, and anything else is refused with the reason. Each file is
 * checked by its size on disk before any byte is read. Text files share `budgetTokens`, and one
 * past what is left goes by name alone and shows in `skipped`. The packet lists files from earlier
 * messages, so they are skipped here and never refuse the turn. `texts` are the lines of the
 * message's own file section.
 */
function sortFiles(
  files: readonly TurnFile[],
  vision: boolean,
  modelKey: string,
  budgetTokens: number,
) {
  const texts: string[] = [];
  const images: TurnFile[] = [];
  const refused: string[] = [];
  const skipped: string[] = [];
  let room = Math.max(0, budgetTokens) * TEXT_BYTES_PER_TOKEN;
  for (const file of files) {
    const { name, mimeType } = file.attachment;
    if (file.earlier) continue;
    if (mimeType.startsWith('image/')) {
      if (vision) {
        closeSync(openStored(file.path).fd);
        images.push(file);
        texts.push(attachedLine(file.attachment, 'sent as an image with this message'));
      } else refused.push(`${name}: the loaded model ${modelKey} does not take images`);
      continue;
    }
    if (!textType(mimeType)) {
      refused.push(`${name}: Local takes images and text files, and this file is ${mimeType}`);
      continue;
    }
    const { fd, size } = openStored(file.path);
    let raw: Buffer | null = null;
    try {
      if (size <= room) raw = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    if (raw === null) {
      skipped.push(name);
      texts.push(
        attachedLine(
          { name, mimeType, bytes: size },
          "too large for this model's context, so its content is not in this message",
        ),
      );
      continue;
    }
    const text = raw.toString('utf8');
    if (raw.subarray(0, 8000).includes(0) || !Buffer.from(text).equals(raw))
      refused.push(`${name}: it is not UTF-8 text`);
    else {
      room -= size;
      // The model's tools reach only the scratch copy. Without the last sentence a model tries to
      // read the file there by name, fails, and searches before it uses the text it already has.
      texts.push(
        `Attached to this message: ${name} (${mimeType}, ${byteSize(size)}). Its full content follows. It is not in the scratch copy, so do not read or search for it on disk.\n${fenced(text)}`,
      );
    }
  }
  return { texts, images, refused, skipped };
}

/** An open regular file and its size. O_NONBLOCK keeps a FIFO from holding the turn. */
function openStored(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

const MAX_TOOL_CALLS = 12;
// Refusals and failures still use prediction rounds. The last round must answer in text.
const MAX_ROUNDS = MAX_TOOL_CALLS + 2;
const CHANGING_TOOLS = new Set<string>(['edit', 'write', 'run']);
// Review and advice turns read only. The thread reads join the list when the controller gave
// this turn a reader.
const offeredTools = (request: ChatTurnRequest, threads = false): readonly LocalTool[] =>
  [...LOCAL_TOOLS, ...(threads ? THREAD_TOOLS : [])].filter(
    ({ function: definition }) => !request.readOnly || !CHANGING_TOOLS.has(definition.name),
  );
// The reply budget R is what the prompt leaves of the context C the instance reports, less a
// margin for the chat template's own tokens. A turn starts only when R is at least the larger of
// 2,048 and 30 percent of C, so a small window still gets a usable reply and a large one a reply
// in proportion. Reasoning counts inside R. The rule lives in contracts as `localBudget`.
const MAP_SHARE = 0.18;
// The first plan needs an outline to pick files. Leave room to read those files in the same turn.
const COLD_PLAN_MAP_SHARE = 0.09;
// A slice with preloaded source still needs room to ground an edit in another file.
const SCOPE_READ_RESERVE = 512;
// The outline ranks files by imports and fits a token budget, so a sample of a large copy serves.
const MAP_FILES = 50_000;
const SUMMARY_SHARE = 0.6;
const SUMMARY_TOKENS = 300;
// Chat templates wrap each message in role markers. This is a margin, measured nowhere.
const MESSAGE_TOKENS = 8;
const OUTPUT_BYTES = 64 * 1024;
// Stop asks the runtime to cancel. A runtime that does not answer still frees the turn after this.
const CANCEL_GRACE_MS = 2000;

const PERMISSION_OPTIONS: ChatPermissionOption[] = [
  { id: 'allow-once', label: 'Allow once', kind: 'allow-once' },
  { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
  { id: 'deny', label: 'Deny', kind: 'deny' },
];

const SETTINGS_ACTION = 'Start your local server, load a model and connect Local in Settings.';
const SHORTEN_ACTION = 'Shorten the request or split it into smaller steps, then send again.';

/**
 * True when a Local turn failed because the work did not fit the loaded model's context. Every
 * such failure is a protocol failure that asks for a smaller step, and no other failure is.
 */
export const isLocalFitFailure = (failure: ChatFailure | null | undefined) =>
  failure?.kind === 'protocol' && failure.nextAction === SHORTEN_ACTION;

// The stop reasons of a last round that end a Local turn as done. A reply cut at its output limit
// is done too: the service offers Continue for it.
const LOCAL_FINISHED: ReadonlySet<string> = new Set([
  'eosFound',
  'stopStringFound',
  'maxPredictedTokensReached',
]);

// A turn whose tool results fill the window folds them into the rolling summary and goes on, at
// most this many times. Past that the turn fails with the context it filled.
const MAX_FOLDS = 2;
const FOLD_CONTINUE =
  'You already worked on this request in this turn, and the summary above holds what your tool calls found. Go on from it: read only what is still missing, then answer.';
// Reads, searches and thread reads. The room check stops these, and edits and commands still run.
const READING_TOOLS = new Set<string>([
  'read_range',
  'search',
  ...THREAD_TOOLS.map((tool) => tool.function.name),
]);
const TOOL_RESULT_CUT = '\n[Tool output shortened to fit. Read a smaller range for more detail.]';
const ROOM_FULL =
  'The context has room only for your answer now. Do not call tools again. Answer from what you have read.';
const SANDBOX_RUN = `The run tool checks thread permissions without asking. It runs a shell command in the sandbox for up to ${SANDBOX_COMMAND_SECONDS} seconds and returns the exit status and the last ${RUN_TAIL_LINES} lines of output.`;

function systemPrompt(request: ChatTurnRequest, threads: boolean) {
  const names = offeredTools(request, threads).map((tool) => tool.function.name);
  const run = request.sandboxed
    ? SANDBOX_RUN
    : `run returns the last ${RUN_TAIL_LINES} lines within ${RUN_SECONDS} seconds. Continue if the person declines a call.`;
  return [
    request.systemContext,
    '',
    'Use project-relative paths. Search first and read narrowly.',
    // Some chat templates have no native tool calls. The loop reads this form from the reply.
    `Call one tool at a time: ${names.join(', ')}. Without native tool calls, write ${TEXT_CALL_EXAMPLE} and end the reply there.`,
    `read_range returns up to ${READ_LINES} lines and search up to ${SEARCH_HITS} hits. Partial reads give the next start.`,
    ...(threads ? ['Page thread reads one turn or diff page at a time.'] : []),
    ...(request.readOnly
      ? []
      : [`Use edit for exact replacements and write for new files. ${run}`]),
    `Use up to ${MAX_TOOL_CALLS} tool calls. Reasoning and reply share one budget.`,
  ].join('\n');
}

// A writer can fold tool output before the first reply. Its summary matches an empty history.
function scopedContext(request: ChatTurnRequest): boolean {
  return (
    request.slice !== undefined ||
    request.role === 'orchestrator' ||
    (request.history.length === 0 && (request.role === 'reviewer' || request.role === 'challenger'))
  );
}

// The rolling summary is model input only and never reaches the thread, so the person keeps the
// raw turns. It sits beside the task's turn directories, in <home>/chat/<taskId>/local-summary.json,
// and records how many history entries it covers with their hash. When the history under it
// changes, the hash no longer matches and the summary is ignored. `count` is how many times the
// summary was written or extended; files from before it existed count as one.
const SummarySchema = z.object({
  version: z.literal(1),
  covered: z.number().int().nonnegative(),
  coveredHash: z.string(),
  summary: z.string().min(1).max(16_384),
  count: z.number().int().min(1).max(10_000).default(1),
});
type Summary = z.output<typeof SummarySchema>;
const summaryFile = (request: ChatTurnRequest) =>
  join(dirname(request.work.directory), 'local-summary.json');
const historyHash = (entries: readonly ChatHistoryEntry[]) =>
  createHash('sha256')
    .update(JSON.stringify(entries.map((entry) => [entry.role, entry.text])))
    .digest('hex');

function loadSummary(request: ChatTurnRequest): Summary | null {
  try {
    const saved = SummarySchema.parse(JSON.parse(readFileSync(summaryFile(request), 'utf8')));
    const covered = request.history.slice(0, saved.covered);
    if (covered.length !== saved.covered || historyHash(covered) !== saved.coveredHash) return null;
    return saved;
  } catch {
    return null;
  }
}

function saveSummary(
  request: ChatTurnRequest,
  summary: string,
  count: number,
  covered = request.history.length,
  persist = true,
) {
  const file = summaryFile(request);
  const value: Summary = {
    version: 1,
    covered,
    coveredHash: historyHash(request.history.slice(0, covered)),
    // The schema's ceiling. A summary that outgrew it keeps its newest part.
    summary: summary.slice(-16_384),
    count,
  };
  if (!persist) return value;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  moveOver(`${file}.tmp`, file);
  return value;
}

/**
 * `carried` is true when the summary fit and went into the prompt. `tokens` is the prompt's count
 * P. `over` means the whole conversation leaves less than the reply needs, so earlier turns should
 * fold into the summary first. `too-large` means the framing and the message alone do.
 */
type Prompt =
  | { kind: 'fits'; chat: ChatInput; summary: Summary | null; carried: boolean; tokens: number }
  | { kind: 'over'; tokens: number }
  | { kind: 'too-large'; tokens: number };

/**
 * `message` is the person's text with the message's own files after it. With `trim` false every
 * turn since the summary must fit. With `trim` true the oldest turns drop until the rest fits.
 */
async function buildPrompt(
  request: ChatTurnRequest,
  message: string,
  model: LoadedModelLike,
  contextLength: number,
  summary: Summary | null,
  trim: boolean,
  warn: (message: string) => void,
  threads: boolean,
  synthesis = false,
): Promise<Prompt> {
  const room = localPromptRoom(contextLength);
  const count = async (text: string) => (await model.countTokens(text)) + MESSAGE_TOKENS;
  let system = synthesis ? request.systemContext : systemPrompt(request, threads);
  let left = room - (await count(system)) - (await count(message));
  if (left < 0) return { kind: 'too-large', tokens: room - left };

  const firstPlan = request.role === 'orchestrator' && request.threadTools === false;
  const mapShare = firstPlan ? COLD_PLAN_MAP_SHARE : MAP_SHARE;
  const mapBudget = Math.min(Math.floor(contextLength * mapShare), left);
  if (!synthesis && request.localSliceScope) {
    for (const scope of new Set([request.localSliceScope.text, request.localSliceScope.outline])) {
      if (!scope) continue;
      const section = `\n\n${scope}`;
      const tokens = await model.countTokens(section);
      if (tokens + SCOPE_READ_RESERVE > left) continue;
      system += section;
      left -= tokens;
      break;
    }
  } else if (!synthesis && request.slice === undefined && mapBudget >= 64) {
    try {
      const root = request.scratch.directory;
      const map = cachedRepoMap(join(request.work.home, 'chat', 'repo-maps'), {
        base: request.scratch.base,
        // Listing the tree is only needed when the cache misses.
        get files() {
          return listFiles(root, request.environment, MAP_FILES);
        },
        read: (path) => readScratchFile(root, path),
        budgetTokens: mapBudget,
      });
      const section = `\n\nProject outline, most imported files first:\n${map.text}`;
      const tokens = await model.countTokens(section);
      if (tokens <= left) {
        system += section;
        left -= tokens;
      }
    } catch {
      warn('Local: the project outline is unavailable for this turn.');
    }
  }

  let history = request.history;
  let carried = false;
  if (summary) {
    const heading = scopedContext(request)
      ? 'Summary of tool results from this turn'
      : 'Summary of earlier turns in this thread';
    const section = `\n\n${heading}:\n${summary.summary}`;
    const tokens = await model.countTokens(section);
    if (tokens <= left) {
      system += section;
      left -= tokens;
      history = history.slice(summary.covered);
      carried = true;
    }
  }
  const kept: ChatHistoryEntry[] = [];
  for (let index = history.length - 1; index >= 0; index--) {
    const tokens = await count(history[index].text);
    if (tokens > left) {
      if (!trim) return { kind: 'over', tokens: room - left + tokens };
      break;
    }
    kept.unshift(history[index]);
    left -= tokens;
  }
  // Chat templates expect the conversation to open with the person.
  while (kept[0]?.role === 'assistant') kept.shift();
  return {
    kind: 'fits',
    summary,
    carried,
    tokens: room - left,
    chat: [
      { role: 'system', content: system },
      ...kept.map((entry) => ({ role: entry.role, content: entry.text })),
      { role: 'user', content: message },
    ],
  };
}

async function summarize(
  request: ChatTurnRequest,
  model: LoadedModelLike,
  contextLength: number,
  previous: Summary | null,
  signal: AbortSignal,
) {
  const entries = request.history.slice(previous?.covered ?? 0);
  if (!entries.length) return null;
  const instructions = `Summarize the earlier turns of this coding conversation in at most ${SUMMARY_TOKENS} tokens. Keep decisions, files touched, failing checks and open questions. Write plain sentences with no preamble.`;
  const prior = previous ? `Summary so far:\n${previous.summary}\n\n` : '';
  let left =
    contextLength - 2 * SUMMARY_TOKENS - (await model.countTokens(instructions + prior)) - 32;
  const kept: string[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const line = `${entries[index].role === 'user' ? 'Person' : 'Assistant'}: ${entries[index].text}`;
    const tokens = await model.countTokens(line);
    if (tokens > left) break;
    kept.unshift(line);
    left -= tokens;
  }
  if (!kept.length) return null;
  let content = '';
  await model.act(
    [
      { role: 'system', content: instructions },
      { role: 'user', content: `${prior}Turns to fold in:\n${kept.join('\n\n')}` },
    ],
    [],
    {
      maxTokens: 2 * SUMMARY_TOKENS,
      enableThinking: false,
      signal,
      onPredictionCompleted: (result: PredictionResult) => {
        content = result.nonReasoningContent;
      },
    },
  );
  return content.trim() || null;
}

/**
 * Notes on what this turn's tool calls found, at most the summary's size, so the turn can drop the
 * raw results and go on. The results are cut to what the summary call can hold. Null when nothing
 * came back.
 */
async function summarizeResults(
  request: ChatTurnRequest,
  model: LoadedModelLike,
  contextLength: number,
  results: readonly string[],
  signal: AbortSignal,
) {
  const instructions = `Write notes of at most ${SUMMARY_TOKENS} tokens on what these tool results show for the request. Keep file paths, line numbers, names and values the answer needs. Write plain sentences with no preamble.`;
  const room =
    contextLength -
    2 * SUMMARY_TOKENS -
    LOCAL_REPLY_MARGIN -
    (await model.countTokens(instructions));
  if (room <= 0) return null;
  // The request takes at most a quarter of the room, so the results keep the most of it.
  const asked = `Request:\n${fitBytes(request.prompt, Math.floor(room / 4) * TEXT_BYTES_PER_RESULT)}`;
  const left = room - (await model.countTokens(asked)) - 2 * MESSAGE_TOKENS;
  if (left <= 0) return null;
  // Each result gets an equal share, so the last read is in the notes as much as the first.
  const share = Math.floor((left * TEXT_BYTES_PER_RESULT) / results.length) - 2;
  const found = results.map((result) => fitBytes(result, Math.max(0, share))).join('\n\n');
  let content = '';
  await model.act(
    [
      { role: 'system', content: instructions },
      { role: 'user', content: `${asked}\n\nTool results:\n${found}` },
    ],
    [],
    {
      maxTokens: 2 * SUMMARY_TOKENS,
      enableThinking: false,
      signal,
      onPredictionCompleted: (result: PredictionResult) => {
        content = result.nonReasoningContent;
      },
    },
  );
  return content.trim() || null;
}
// Text and code run three to five bytes a token. Three never undercounts.
const TEXT_BYTES_PER_RESULT = 3;

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error.';
const overflow = /context (length|window|size|overflow)|n_ctx|too many tokens|tokens to keep/i;
const unreachable = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|socket|connect/i;

// `connect` rejects with an Error. Connection errors come first because their text can mention
// the model it was trying to reach.
function connectFailure(error: unknown): ChatFailure {
  const providerMessage = describeError(error).slice(0, 16_384);
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (!unreachable.test(`${code} ${providerMessage}`) && /model/i.test(providerMessage))
    return chatFailure({
      stage: 'session',
      kind: 'model-unavailable',
      message: 'The local server has no model loaded for Local.',
      providerMessage,
      nextAction: SETTINGS_ACTION,
    });
  return chatFailure({
    stage: 'launch',
    kind: 'client-missing',
    message: 'CrewKite could not connect to the local server.',
    providerMessage,
    nextAction: SETTINGS_ACTION,
  });
}

function streamFailure(error: unknown): ChatFailure {
  const providerMessage = describeError(error).slice(0, 16_384);
  if (overflow.test(providerMessage))
    return chatFailure({
      stage: 'stream',
      kind: 'protocol',
      message: 'The request no longer fits in the model context.',
      providerMessage,
      nextAction: SHORTEN_ACTION,
    });
  if (/not loaded|unloaded|no model/i.test(providerMessage))
    return chatFailure({
      stage: 'stream',
      kind: 'model-unavailable',
      message: 'The Local model was unloaded during the turn.',
      providerMessage,
      nextAction: SETTINGS_ACTION,
    });
  if (unreachable.test(providerMessage) || /disconnect/i.test(providerMessage))
    return chatFailure({
      stage: 'stream',
      kind: 'client-exit',
      message: 'The local server closed the connection during the turn.',
      providerMessage,
    });
  return chatFailure({
    stage: 'stream',
    kind: 'internal',
    message: 'The Local turn failed.',
    providerMessage,
  });
}

/**
 * The turn's measure from the runtime's per-round stats. In is the last round's prompt, the most
 * context the turn used. Out sums every round, and tokens per second divides it by the time spent
 * predicting. Turn time is the wall clock, tool calls and permission waits included.
 */
function turnStats(
  rounds: readonly LLMPredictionStats[],
  turnMs: number,
  context: { used: number; capacity: number | null },
  summaries: number,
  reasoning: number,
): ChatTurnStats {
  const out = rounds.reduce((sum, stats) => sum + (stats.predictedTokensCount ?? 0), 0);
  const seconds = rounds.reduce(
    (sum, stats) =>
      sum +
      (stats.tokensPerSecond && stats.predictedTokensCount
        ? stats.predictedTokensCount / stats.tokensPerSecond
        : 0),
    0,
  );
  const first = rounds[0]?.timeToFirstTokenSec;
  const tokensIn = rounds.at(-1)?.promptTokensCount ?? null;
  const reported = rounds.some((stats) => stats.predictedTokensCount !== undefined);
  return {
    tokensIn,
    tokensOut: reported ? out : null,
    tokensPerSecond: seconds > 0 ? Math.round((out / seconds) * 10) / 10 : null,
    firstTokenMs: first === undefined ? null : Math.round(first * 1000),
    turnMs: Math.max(0, Math.round(turnMs)),
    contextUsed: tokensIn === null ? null : context.used,
    contextCapacity: context.capacity,
    summaries,
    // Reasoning is counted from the streamed fragments, and the reply is the rest of the output.
    ...(reported
      ? { reasoningTokens: Math.min(reasoning, out), replyTokens: out - Math.min(reasoning, out) }
      : {}),
  };
}

// A chat template without native tool calls leaves the call in the reply text. These are the forms
// small models write: the Hermes JSON form inside <tool_call>, the Qwen form with <function=name>
// and <parameter=key> tags, the same with each parameter as its own <key> tag, and a bare
// <function=name> block with no wrapper.
export const TEXT_CALL_EXAMPLE =
  '<tool_call>{"name": "read_range", "arguments": {"path": "src/main.py", "start": 1, "end": 40}}</tool_call>';
const TEXT_CALL_OPENER = /<tool_call>|<function=/g;
const TEXT_CALL_FUNCTION = /^<function=([^>]+)>([\s\S]*?)(?:<\/function>)?$/;
const TEXT_CALL_PARAMETER =
  /\s*(?:<parameter=([^>]+)>([\s\S]*?)<\/parameter>|<([A-Za-z_][\w-]*)>([\s\S]*?)<\/\3>)/y;
const NUMBER = /^-?\d+(\.\d+)?$/;

type LocalTool = (typeof LOCAL_TOOLS)[number] | (typeof THREAD_TOOLS)[number];
export type TextToolCall =
  | { ok: true; name: string; arguments: Record<string, unknown> }
  | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const unquote = (value: string) => value.trim().replace(/^["']|["']$/g, '');

function readTextCall(body: string, tools: readonly LocalTool[]): TextToolCall {
  const unreadable = {
    ok: false,
    error: `That tool call could not be read. Write it as ${TEXT_CALL_EXAMPLE}`,
  } as const;
  let name: unknown;
  let args: unknown;
  if (body.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(body);
      if (!isRecord(value)) return unreadable;
      name = value.name;
      args = value.arguments ?? value.parameters ?? {};
      if (typeof args === 'string') args = JSON.parse(args);
    } catch {
      return unreadable;
    }
  } else {
    const match = TEXT_CALL_FUNCTION.exec(body);
    if (!match) return unreadable;
    name = unquote(match[1]);
    const values: Record<string, string> = {};
    let read = 0;
    TEXT_CALL_PARAMETER.lastIndex = 0;
    for (
      let found = TEXT_CALL_PARAMETER.exec(match[2]);
      found;
      found = TEXT_CALL_PARAMETER.exec(match[2])
    ) {
      // Qwen writes each value on its own lines. One newline on each side belongs to the markup.
      values[unquote(found[1] ?? found[3])] = (found[2] ?? found[4]).replace(/^\r?\n|\r?\n$/g, '');
      read = TEXT_CALL_PARAMETER.lastIndex;
    }
    if (match[2].slice(read).trim()) return unreadable;
    args = values;
  }
  if (typeof name !== 'string' || !name || !isRecord(args)) return unreadable;
  const tool = tools.find((candidate) => candidate.function.name === name);
  if (!tool)
    return {
      ok: false,
      error: `There is no tool named ${name.slice(0, 100)}. Use ${tools.map((candidate) => candidate.function.name).join(', ')}.`,
    };
  // Tag values are always text. A schema that wants a number gets one.
  const schema: Record<string, { type?: string }> = tool.function.parameters.properties;
  const numeric = (key: string) => /^(integer|number)$/.test(schema[key]?.type ?? '');
  return {
    ok: true,
    name,
    arguments: Object.fromEntries(
      Object.entries(args).map(([key, value]) => [
        key,
        typeof value === 'string' && numeric(key) && NUMBER.test(value.trim())
          ? Number(value)
          : value,
      ]),
    ),
  };
}

/**
 * Tool calls a model wrote as text, in order, and the reply text around them. Only the tools
 * offered this turn count. A block that cannot be read or names another tool comes back as an
 * error the model reads. Nothing here throws.
 */
export function parseTextToolCalls(text: string, tools: readonly LocalTool[] = LOCAL_TOOLS) {
  const calls: TextToolCall[] = [];
  let rest = '';
  let at = 0;
  for (const open of text.matchAll(TEXT_CALL_OPENER)) {
    if (open.index < at) continue;
    rest += text.slice(at, open.index);
    const wrapped = open[0] === '<tool_call>';
    const close = wrapped ? '</tool_call>' : '</function>';
    const end = text.indexOf(close, open.index + open[0].length);
    // A stop string or the token limit can leave the last block open. Read what is there.
    at = end < 0 ? text.length : end + close.length;
    const body = wrapped
      ? text.slice(open.index + open[0].length, end < 0 ? text.length : end)
      : text.slice(open.index, at);
    calls.push(readTextCall(body.trim(), tools));
  }
  return { calls, rest: rest + text.slice(at) };
}

const TEXT_CALL_OPENERS = ['<tool_call>', '<function='];
const HARMONY_OPENERS = [
  '<|start|>assistant',
  '<|channel|>analysis to=functions.',
  '<|channel|>commentary to=functions.',
  'to=functions.',
];
const HARMONY_CALL =
  /^(?:(?:<\|start\|>assistant)?(?:<\|channel\|>(?:analysis|commentary))? )?to=functions\.[a-z_][\w-]*(?=(?: code)?<\||\s*$)/;
const FENCE_OPENERS = ['```', '~~~'];
const FENCE_ROW = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n?$/;
const DECLINED_PLAN =
  /^(?:Plan incomplete[.!]?|(?:(?:I['’]m )?sorry, but )?I (?:can['’]t|cannot|couldn['’]t) (?:complete|do|plan) (?:this|that|the) (?:task|work|request)(?: right now)?[.!]?)$/i;

// A notice, so the words stay out of the reply that later prompts and handoffs carry. The model
// gets its own error for the call.
const UNREADABLE_CALL =
  'Local: the model wrote a tool call CrewKite could not read. Try again or pick another model.';

/**
 * Where streamed reply text has to start waiting: at the first opening tag, or at a tail that could
 * still grow into one. `open` is true once a whole opening tag is there.
 */
function heldFrom(text: string) {
  const at = text.search(TEXT_CALL_OPENER);
  if (at >= 0) return { at, open: true };
  for (let size = Math.min(text.length, 10); size > 0; size--)
    if (TEXT_CALL_OPENERS.some((opener) => opener.startsWith(text.slice(-size))))
      return { at: text.length - size, open: false };
  return { at: text.length, open: false };
}

const toolResponse = (output: string) => `<tool_response>\n${output}\n</tool_response>`;

/**
 * A finished message carried into the next `act` call. Native calls and their results are written
 * as <tool_call> and <tool_response> text, so the carried history stays plain messages.
 */
function plainMessage(message: ChatMessage): ChatMessageInput {
  if (message.getRole() === 'tool')
    return {
      role: 'user',
      content: message
        .getToolCallResults()
        .map((result) => toolResponse(result.content))
        .join('\n'),
    };
  const calls = message
    .getToolCallRequests()
    .map(
      (call) =>
        `<tool_call>${JSON.stringify({ name: call.name, arguments: call.arguments ?? {} })}</tool_call>`,
    );
  return { role: 'assistant', content: [message.getText(), ...calls].filter(Boolean).join('\n') };
}

export function localChatAdapter(deps: {
  connect: LocalConnect;
  /**
   * The thread reads for one turn, scoped to that turn's thread. The controller supplies it.
   * Without it, or when it answers null, the turn offers no thread tool.
   */
  threadReader?: (request: ChatTurnRequest) => ThreadReads | null;
}): ChatAdapter {
  return {
    family: 'local',
    startTurn: (request, emit) =>
      startLocalTurn(
        deps.connect,
        request,
        emit,
        request.threadTools === false ? null : (deps.threadReader?.(request) ?? null),
      ),
  };
}

function startLocalTurn(
  connect: LocalConnect,
  request: ChatTurnRequest,
  emit: (event: AgentEvent) => void,
  threads: ThreadReads | null,
): ChatTurnHandle {
  const now = request.now ?? Date.now;
  const began = now();
  const { turnId } = request;
  const planIntake = request.localPlan;
  const planner = request.role === 'orchestrator';
  const scoped = scopedContext(request);
  const abort = new AbortController();
  const groups: number[] = [];
  const pending = new Map<
    string,
    (
      choice: string | null,
      by?: Extract<AgentEvent, { type: 'permission.resolved' }>['answeredBy'],
    ) => void
  >();
  const grants = new Set<'edit' | 'command'>();
  // The thread's policy can narrow during the turn, and later calls follow it.
  let limit = { policy: request.permissionPolicy, grants: request.permissionGrants ?? [] };
  let attemptedChange = false;
  const changed = new Set<string>();
  const rounds: LLMPredictionStats[] = [];
  // Reasoning and reply tokens of each finished round, from the streamed fragments.
  let counting = { reasoning: 0, reply: 0 };
  const counted: (typeof counting)[] = [];
  const texts: string[] = [];
  const noticed = new Set<string>();
  let summaries = 0;
  let ending: 'stopped' | 'timeout' | null = null;
  // Set once the prompt is built, from the room it leaves. No thread read runs before then.
  let threadBytes = 0;
  // The tokens the next round's prompt holds so far: the prompt of the running `act` call, what the
  // model generated since and the tool results given back. Results count three bytes a token.
  let spent = 0;
  // Set once connected: true when the runtime takes a reasoning budget, and the window's size.
  let budgeted = false;
  let window = 0;
  // What the tool calls returned since the last fold, as the summary call reads them.
  const results: string[] = [];
  const draftText: string[] = [];
  let hasReadEvidence = false;
  let connecting: ReturnType<LocalConnect> | null = null;
  let items = 0;
  let permissions = 0;
  let toolCalls = 0;

  const notice = (level: 'info' | 'warning', message: string) => {
    if (noticed.has(message)) return;
    noticed.add(message);
    emit({ type: 'provider.notice', turnId, level, message });
  };
  let text: { id: string; value: string } | null = null;
  let thinking: string | null = null;
  const closeThinking = () => {
    if (thinking) emit({ type: 'thinking.completed', turnId, itemId: thinking });
    thinking = null;
  };
  const closeText = () => {
    if (text) {
      emit({ type: 'text.completed', turnId, itemId: text.id, text: text.value });
      texts.push(text.value);
    }
    text = null;
  };
  let deniedForRoom = false;
  let triedRoomFold = false;
  const pendingAfterDenial: string[] = [];
  const say = (chunk: string) => {
    if (!chunk) return;
    if (planner && deniedForRoom && !triedRoomFold && hasReadEvidence && !finishingPlan) {
      pendingAfterDenial.push(chunk);
      return;
    }
    if (planIntake) {
      draftText.push(chunk);
      return;
    }
    publish(chunk);
  };
  const publish = (chunk: string) => {
    closeThinking();
    if (text && text.value.length + chunk.length > 65_536) closeText();
    text ??= { id: `${turnId}:item-${++items}`, value: '' };
    text.value += chunk;
    emit({ type: 'text.delta', turnId, itemId: text.id, text: chunk });
  };
  const think = (chunk: string) => {
    if (!chunk) return;
    closeText();
    thinking ??= `${turnId}:item-${++items}`;
    emit({ type: 'thinking.delta', turnId, itemId: thinking, text: chunk });
  };

  // A model without native tool calls writes them into its reply. From the first opening tag on,
  // the round's text waits for the round to end, so markup never reaches the thread as text.
  const offered = offeredTools(request, threads !== null);
  let held = '';
  let holding = false;
  let nativeRound = false;
  let roundHasText = false;
  let lastRoundHasText = false;
  let incompleteToolReply = false;
  let finishingPlan = false;
  let requireRead = false;
  let retriedRead = false;
  let constrainPlan = false;
  let exhaustedReads = false;
  let written: TextToolCall[] = [];
  const speakText = (chunk: string) => {
    if (holding) {
      held += chunk;
      return;
    }
    const value = held + chunk;
    const from = heldFrom(value);
    const spoken = value.slice(0, from.at);
    roundHasText ||= !!spoken.trim();
    say(spoken);
    held = value.slice(from.at);
    holding = from.open;
  };
  let atLineStart = true;
  let fence = '';
  let frameTail = '';
  let rawFrame = false;
  const speak = (chunk: string) => {
    if (rawFrame) return;
    const value = frameTail + chunk;
    frameTail = '';
    let end = 0;
    // A runtime call can follow narration. Hold a possible header across fragments, and
    // leave examples in quoted prose and fenced code intact.
    for (const row of value.matchAll(/[^\n]*\n|[^\n]+$/g)) {
      const line = row[0];
      const complete = line.endsWith('\n');
      if (atLineStart) {
        const lead = line.trimStart();
        const runtime =
          !fence && HARMONY_OPENERS.some((open) => open.startsWith(lead) || lead.startsWith(open));
        const fenceLead = line.replace(/^ {0,3}/, '');
        const couldFence = FENCE_OPENERS.some(
          (open) => open.startsWith(fenceLead) || fenceLead.startsWith(open),
        );
        if (!complete && (runtime || couldFence)) {
          frameTail = line;
          break;
        }
        if (runtime && HARMONY_CALL.test(lead)) {
          rawFrame = true;
          break;
        }
        const mark = couldFence ? FENCE_ROW.exec(line) : null;
        if (mark) {
          const [, marker, rest] = mark;
          if (!fence && (marker[0] === '~' || !rest.includes('`'))) fence = marker;
          else if (marker[0] === fence[0] && marker.length >= fence.length && !rest.trim())
            fence = '';
        }
      }
      atLineStart = complete;
      end = row.index + line.length;
    }
    if (end) speakText(value.slice(0, end));
  };
  const settleRound = () => {
    rawFrame ||= !fence && HARMONY_CALL.test(frameTail.trimStart());
    if (!rawFrame && frameTail) speakText(frameTail);
    const value = held;
    const native = nativeRound;
    const parsed = holding && !rawFrame ? parseTextToolCalls(value, offered) : null;
    lastRoundHasText =
      !native && !rawFrame && !parsed?.calls.length && (roundHasText || !!value.trim());
    held = '';
    holding = false;
    nativeRound = false;
    roundHasText = false;
    incompleteToolReply = rawFrame || (!native && finishingPlan && !!parsed?.calls.length);
    // A tool round can include narration. Only its settled reply can propose a plan.
    if (planIntake && (native || rawFrame || parsed?.calls.length)) {
      draftText.length = 0;
      pendingAfterDenial.length = 0;
    }
    atLineStart = true;
    fence = '';
    frameTail = '';
    rawFrame = false;
    if (incompleteToolReply || (planIntake && native)) return;
    if (!parsed?.calls.length) {
      say(value);
      return;
    }
    if (!planIntake && parsed.rest.trim()) say(parsed.rest);
    // The runtime runs the calls it reported. Running the written ones too would run them twice.
    if (native) return;
    if (parsed.calls.some((call) => !call.ok)) notice('warning', UNREADABLE_CALL);
    written.push(...parsed.calls);
  };

  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = (reason: 'stopped' | 'timeout') => {
    if (ending) return;
    ending = reason;
    abort.abort();
    for (const resolve of pending.values()) resolve(null);
    setTimeout(release, CANCEL_GRACE_MS).unref();
  };
  /** Wait for work, but give up once a stop has had its grace period. */
  const bounded = <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => {});
    return Promise.race([
      work,
      released.then((): never => {
        throw new Error('The turn was stopped.');
      }),
    ]);
  };
  const deadline = setTimeout(() => stop('timeout'), Math.min(request.deadlineMs, 2 ** 31 - 1));
  deadline.unref();

  const ask = (callId: string, tool: PreparedTool, granted: boolean) => {
    const requestId = `${turnId}:permission-${++permissions}`;
    const question =
      tool.name === 'run'
        ? 'Run this command in the scratch copy?'
        : `${tool.title} in the scratch copy?`;
    // Register before emitting, so an answer given from inside `emit` still lands.
    const answer = new Promise<string>((resolve) => {
      pending.set(requestId, (choice, by) => {
        pending.delete(requestId);
        const known = PERMISSION_OPTIONS.find((option) => option.id === choice);
        emit({
          type: 'permission.resolved',
          turnId,
          requestId,
          choice: known?.id ?? 'deny',
          ...(by ? { answeredBy: by } : {}),
        });
        resolve(known?.kind ?? 'deny');
      });
    });
    emit({
      type: 'permission.requested',
      turnId,
      requestId,
      callId,
      question: question.slice(0, 4096),
      detail: tool.detail === null ? null : fitBytes(tool.detail, 16_384),
      options: PERMISSION_OPTIONS,
      kind: tool.kind,
    });
    // Thread grant: answer at once. The answer names the grant, so the thread shows a line.
    if (granted) pending.get(requestId)?.('allow-thread', 'thread-grant');
    return answer;
  };

  // The SDK serializes native tool responses before placing them in the next prompt.
  const resultTokens = (model: LoadedModelLike, text: string) =>
    bounded(model.countTokens(JSON.stringify(text)));

  const resultRoom = () =>
    Math.min(
      Math.floor(localEvidenceBytes(window) / TEXT_BYTES_PER_RESULT),
      localPromptRoom(window) - spent - 2 * MESSAGE_TOKENS,
    );

  /**
   * Check, gate and plan one call. Native calls and calls written as text both come through here,
   * so they share the call limit, the permission prompt and the tool card.
   */
  const admit = async (
    callId: string,
    name: string,
    input: unknown,
  ): Promise<{ tool: PreparedTool } | { refused: string }> => {
    closeText();
    closeThinking();
    let streamed = 0;
    let environment: NodeJS.ProcessEnv;
    try {
      environment = withGitCeiling(request.environment, request.scratch.directory);
    } catch (error) {
      return { refused: error instanceof Error ? error.message : 'The environment is not usable.' };
    }
    // Without a reasoning budget nothing holds the reasoning back, so a read gets only the room
    // left above the smallest reply, and none once that room is gone.
    const room = budgeted && !scoped ? null : Math.max(0, localPromptRoom(window) - spent);
    const readBytes =
      scoped && budgeted
        ? Math.min(
            localEvidenceBytes(window),
            Math.max(0, (room ?? 0) - MESSAGE_TOKENS) * TEXT_BYTES_PER_RESULT,
          )
        : room === null
          ? undefined
          : room * TEXT_BYTES_PER_RESULT;
    const fitsPage = async (text: string) => {
      const model = (await connecting)?.model;
      return model !== undefined && (await resultTokens(model, text)) <= resultRoom();
    };
    // Each call gets its own permission check.
    const context = {
      ...(threads ? { threads, threadBytes } : {}),
      ...(readBytes === undefined ? {} : { readBytes }),
      ...(name === 'thread_diff' && scoped && budgeted ? { fitsDiff: fitsPage } : {}),
      ...(name === 'read_range' && scoped && budgeted ? { fitsRange: fitsPage } : {}),
      scratch: request.scratch.directory,
      environment,
      signal: abort.signal,
      permitted: false,
      ...(request.sandboxed ? { sandboxed: request.sandboxed } : {}),
      onGroup: (group: number) => groups.push(group),
      onOutput: (chunk: string) => {
        if (streamed > OUTPUT_BYTES) return;
        const bytes = Buffer.byteLength(chunk);
        const truncated = streamed + bytes > OUTPUT_BYTES;
        emit({
          type: 'tool.output',
          turnId,
          callId,
          chunk: truncated ? fitBytes(chunk, OUTPUT_BYTES - streamed) : chunk,
          ...(truncated ? { truncated } : {}),
        });
        streamed = truncated ? OUTPUT_BYTES + 1 : streamed + bytes;
      },
    };
    if (CHANGING_TOOLS.has(name)) attemptedChange = true;
    const tool = prepareTool(name, input, context);
    emit({ type: 'tool.started', turnId, callId, kind: tool.kind, title: tool.title, input });
    const refuse = (status: 'error' | 'denied', summary: string, refused: string) => {
      emit({ type: 'tool.completed', turnId, callId, status, summary });
      return { refused };
    };
    if (toolCalls >= MAX_TOOL_CALLS) {
      exhaustedReads = true;
      return refuse(
        'denied',
        `Tool limit of ${MAX_TOOL_CALLS} calls reached.`,
        `The limit of ${MAX_TOOL_CALLS} tool calls for this turn is reached. Do not call tools again. Answer now with what you found.`,
      );
    }
    if (readBytes === 0 && READING_TOOLS.has(tool.name)) {
      deniedForRoom = true;
      exhaustedReads = true;
      return refuse('denied', 'The context is full. The model answers now.', ROOM_FULL);
    }
    if (tool.error !== null) {
      emit({ type: 'tool.output', turnId, callId, chunk: fitBytes(tool.error, OUTPUT_BYTES) });
      return refuse('error', tool.error.slice(0, 200), tool.error);
    }
    // allow-all also runs commands without asking. Allow-edits still asks before a command. One that
    // stays in CrewKite's sandbox needs no answer.
    const gate =
      tool.name === 'run'
        ? limit.policy === 'allow-all' || request.sandboxed
          ? null
          : 'command'
        : tool.kind === 'edit' && limit.policy === 'ask'
          ? 'edit'
          : null;
    const granted = gate !== null && limit.grants.includes(gate);
    if (gate && !grants.has(gate)) {
      const choice = await ask(callId, tool, granted);
      if (ending) {
        emit({ type: 'tool.completed', turnId, callId, status: 'denied', summary: 'Stopped.' });
        throw new Error('The turn was stopped.');
      }
      if (choice === 'deny')
        return refuse(
          'denied',
          'Declined by the person.',
          'The person declined this call. Do not retry it. Continue without it or ask them.',
        );
      // A thread grant is answered call by call. Only a choice made now covers the rest of the turn.
      if (choice === 'allow-thread' && !granted) grants.add(gate);
    }
    context.permitted = true;
    return { tool };
  };

  /** Run an admitted call and return what the model reads. */
  const execute = async (callId: string, tool: PreparedTool) => {
    const outcome = await tool.execute();
    if (outcome.status === 'ok') toolCalls++;
    if (tool.name !== 'run')
      emit({ type: 'tool.output', turnId, callId, chunk: fitBytes(outcome.output, OUTPUT_BYTES) });
    if (outcome.changedPath) changed.add(outcome.changedPath);
    let output = outcome.output;
    const fit = scoped && (budgeted || !READING_TOOLS.has(tool.name));
    const model = fit ? (await connecting)?.model : undefined;
    if (model) {
      // Tool calls and their wrappers need space too. Keep the full result in the tool card.
      const room = resultRoom();
      let tokens = await resultTokens(model, output);
      if (tokens > room && tool.name === 'read_range') {
        // A line page already fit its text and cursor together. A tighter room must not cut it.
        output = '';
        tokens = 0;
      } else if (tokens > room && tool.name !== 'thread_diff') {
        output = `${fitBytes(output, room * TEXT_BYTES_PER_RESULT - Buffer.byteLength(TOOL_RESULT_CUT))}${TOOL_RESULT_CUT}`;
        tokens = await resultTokens(model, output);
        while (tokens > room && output !== TOOL_RESULT_CUT) {
          output = `${fitBytes(output, Math.floor(Buffer.byteLength(output) / 2) - Buffer.byteLength(TOOL_RESULT_CUT))}${TOOL_RESULT_CUT}`;
          tokens = await resultTokens(model, output);
        }
        if (tokens > room) {
          output = '';
          tokens = 0;
        }
      }
      spent += tokens + 2 * MESSAGE_TOKENS;
    } else spent += Math.ceil(Buffer.byteLength(output) / TEXT_BYTES_PER_RESULT) + MESSAGE_TOKENS;
    const result = `${tool.title}:\n${output}`;
    results.push(result);
    if (tool.kind === 'read' && outcome.status === 'ok' && output) {
      if (output !== TOOL_RESULT_CUT) hasReadEvidence = true;
    }
    emit({
      type: 'tool.completed',
      turnId,
      callId,
      status: outcome.status,
      ...(outcome.diff ? { diff: outcome.diff } : {}),
      summary: outcome.output.split('\n', 1)[0].slice(0, 200),
    });
    return output;
  };

  const prepared = new Map<number, PreparedTool>();
  const tools = offered.map(
    ({ function: definition }): Tool => ({
      type: 'rawFunction',
      name: definition.name,
      description:
        definition.name === 'run' && request.sandboxed ? SANDBOX_RUN : definition.description,
      parametersJsonSchema: definition.parameters,
      // prepareTool checks arguments, so a bad call gets a tool card and an answer the model reads.
      checkParameters: () => {},
      implementation: async (_parameters, context) => {
        const tool = prepared.get(context.callId);
        prepared.delete(context.callId);
        if (!tool) return 'The call was not checked and did not run.';
        return execute(`${turnId}:call-${context.callId}`, tool);
      },
    }),
  );

  const guardToolCall: LLMActionOpts['guardToolCall'] = async (_round, sdkCallId, guard) => {
    nativeRound = true;
    const call = guard.toolCallRequest;
    const verdict = await admit(`${turnId}:call-${sdkCallId}`, call.name, call.arguments ?? {});
    if ('refused' in verdict) return guard.deny(verdict.refused);
    prepared.set(sdkCallId, verdict.tool);
    guard.allow();
  };

  // Written calls run in order through the same gate as native ones. Their results go back in one
  // user message, wrapped the way Hermes and Qwen chat templates wrap tool results.
  let textCalls = 0;
  const runWritten = async (calls: readonly TextToolCall[]) => {
    const results: string[] = [];
    for (const call of calls) {
      if (!call.ok) {
        results.push(toolResponse(call.error));
        continue;
      }
      const callId = `${turnId}:text-call-${++textCalls}`;
      const verdict = await admit(callId, call.name, call.arguments);
      results.push(
        toolResponse('refused' in verdict ? verdict.refused : await execute(callId, verdict.tool)),
      );
    }
    return results.join('\n');
  };

  const usedContext = () => {
    const last = rounds.at(-1);
    return (last?.promptTokensCount ?? 0) + (last?.predictedTokensCount ?? 0);
  };

  const run = async (): Promise<ChatTurnResult> => {
    let usage: ChatTurnResult['usage'] = null;
    let session: ChatTurnResult['session'] = null;
    let outputLimit: ChatOutputLimit | undefined;
    const finish = (stopReason: ChatTurnResult['stopReason'], failure: ChatFailure | null) => {
      closeText();
      closeThinking();
      // A turn that never reached the model has nothing measured, so it reports no stats.
      if (rounds.length) {
        usage = { usedTokens: usedContext(), capacityTokens: usage?.capacityTokens ?? null };
        emit({ type: 'usage.context', turnId, ...usage });
        const context = { used: usage.usedTokens, capacity: usage.capacityTokens };
        emit({
          type: 'turn.stats',
          turnId,
          stats: turnStats(
            rounds,
            now() - began,
            context,
            summaries,
            counted.reduce((sum, round) => sum + round.reasoning, 0),
          ),
        });
      }
      emit({
        type: 'turn.completed',
        turnId,
        stopReason,
        failure,
        ...(outputLimit ? { outputLimit } : {}),
      });
      return {
        stopReason,
        failure,
        assistantText: texts.filter(Boolean).join('\n\n'),
        session,
        usage,
        changedPaths: [...changed],
        ...(outputLimit ? { outputLimit } : {}),
      } satisfies ChatTurnResult;
    };
    const ended = () =>
      ending === 'timeout'
        ? finish(
            'error',
            chatFailure({
              stage: 'stream',
              kind: 'timeout',
              message: 'The Local turn ran past its time limit.',
            }),
          )
        : finish(
            'stopped',
            chatFailure({ stage: 'stream', kind: 'stopped', message: 'The turn was stopped.' }),
          );

    emit({
      type: 'turn.started',
      turnId,
      family: 'local',
      model: request.selection.model,
      effort: request.selection.effort,
      role: request.role,
    });
    let connection: Awaited<ReturnType<LocalConnect>>;
    try {
      connecting = connect(request);
      connection = await bounded(connecting);
    } catch (error) {
      return ending ? ended() : finish('error', connectFailure(error));
    }
    if (ending) return ended();
    const { model, contextLength, modelKey, fellBack } = connection;
    budgeted = connection.reasoningBudget === true;
    window = contextLength;
    if (connection.connectedWithoutToken !== undefined) {
      // The trace says how this turn reached the runtime, so a failed connect can be read later.
      const trace = frameTrace(now, { lines: 4, bytes: 1024 });
      trace.open(join(request.work.directory, 'trace.jsonl'));
      trace.write(() => ({
        local: connection?.connectedWithoutToken
          ? 'probe found auth off on loopback; no token sent'
          : 'probe found auth on; token sent',
      }));
      trace.close();
    }
    if (fellBack)
      notice(
        'warning',
        `Local: ${request.selection.model} is not loaded, so ${modelKey} answered. Load ${request.selection.model} or pick ${modelKey} in the composer.`,
      );
    usage = { usedTokens: 0, capacityTokens: contextLength };
    session = {
      family: 'local',
      sessionId: modelKey.slice(0, 512),
      // The thread shows the model that answered.
      model: (fellBack ? modelKey : request.selection.model).slice(0, 200),
      updatedAt: new Date(now()).toISOString(),
    };

    let files: ReturnType<typeof sortFiles>;
    try {
      files = sortFiles(
        request.files ?? [],
        connection.vision,
        modelKey,
        localPromptRoom(contextLength),
      );
    } catch (error) {
      return finish(
        'error',
        chatFailure({
          stage: 'session',
          kind: 'internal',
          message: 'CrewKite could not read a stored file for this turn.',
          providerMessage: describeError(error).slice(0, 16_384),
        }),
      );
    }
    if (files.refused.length)
      return finish(
        'error',
        chatFailure({
          stage: 'session',
          kind: 'attachment-rejected',
          message: `Local cannot take ${files.refused.join('; ')}.`.slice(0, 4096),
        }),
      );
    if (files.skipped.length)
      notice(
        'warning',
        `Local: too large for the model's context, sent by name only: ${files.skipped.join(', ')}.`.slice(
          0,
          4096,
        ),
      );

    /** Fold the turns since `previous` into the summary. Null when nothing was written. */
    const compact = async (previous: Summary | null) => {
      try {
        const text = await bounded(
          summarize(request, model, contextLength, previous, abort.signal),
        );
        if (!text) return null;
        summaries = (previous?.count ?? 0) + 1;
        const saved = saveSummary(request, text, summaries, request.history.length, !scoped);
        emit({
          type: 'context.compacted',
          turnId,
          summaries,
          coveredTurns: Math.max(
            1,
            request.history.filter((entry) => entry.role === 'user').length,
          ),
          usedTokens: usedContext(),
          capacityTokens: contextLength,
        });
        return saved;
      } catch {
        if (!ending) notice('warning', 'Local: the summary of earlier turns could not be updated.');
        return null;
      }
    };
    const message = [
      threads === null ? withoutThreadToolsLine(request.prompt) : request.prompt,
      attachedSection(files.texts),
    ]
      .filter(Boolean)
      .join('\n\n');
    const build = (summary: Summary | null, trim: boolean, text = message, synthesis = false) =>
      bounded(
        buildPrompt(
          request,
          text,
          model,
          contextLength,
          summary,
          trim,
          (text) => notice('warning', text),
          threads !== null,
          synthesis,
        ),
      );
    let prompt: Prompt;
    try {
      const saved = scoped ? null : loadSummary(request);
      prompt = await build(saved, false);
      // The whole conversation leaves less than the reply needs. Earlier turns fold into the
      // summary first, and the prompt is built again with the oldest turns dropping if needed.
      if (prompt.kind === 'over') {
        const folded = await compact(saved);
        prompt = await build(folded ?? saved, true);
      }
    } catch (error) {
      return ending ? ended() : finish('error', connectFailure(error));
    }
    if (ending) return ended();
    // R, the reply budget, and half of it for reasoning when the runtime takes a reasoning budget.
    const budget =
      prompt.kind === 'fits' ? localBudget(contextLength, prompt.tokens, budgeted) : null;
    if (prompt.kind !== 'fits' || !budget) {
      const left = contextLength - prompt.tokens - LOCAL_REPLY_MARGIN;
      const figure = (value: number) => value.toLocaleString('en-US');
      const counts = `This request takes ${figure(prompt.tokens)} tokens of the Local model's ${figure(contextLength)} token context and leaves ${figure(Math.max(0, left))} for the reply, short of the ${figure(localReplyFloor(contextLength))} it needs.`;
      // A plan slice fails, so the plan can hand it to a family with more room. So does a side
      // question, so it reads as refused and offers Retry on another family.
      if (scoped || request.role === 'ask')
        return finish(
          'error',
          chatFailure({
            stage: 'prompt',
            kind: 'protocol',
            message: counts,
            nextAction: SHORTEN_ACTION,
          }),
        );
      say(`${counts} Send a smaller first step, such as one file or one function.`);
      return finish('done', null);
    }
    // A thread read gets the prompt room this prompt leaves, never more than any tool result.
    threadBytes = localThreadReadBytes(contextLength, prompt.tokens, OUTPUT_BYTES);
    if (prompt.carried && prompt.summary) summaries = prompt.summary.count;

    let images: Awaited<ReturnType<LocalFiles['prepareImageBase64']>>[] = [];
    if (files.images.length) {
      try {
        images = await bounded(
          Promise.all(
            files.images.map(({ attachment, path }) =>
              connection.files.prepareImageBase64(
                attachment.name,
                readFileSync(path).toString('base64'),
              ),
            ),
          ),
        );
      } catch (error) {
        if (ending) return ended();
        const failure = streamFailure(error);
        return finish(
          'error',
          failure.kind === 'internal'
            ? chatFailure({
                stage: 'session',
                kind: 'attachment-rejected',
                message: 'The local server did not accept the attached images.',
                providerMessage: failure.providerMessage,
              })
            : failure,
        );
      }
    }
    // The person's message carries the images. Later `act` calls resend the same message, so the
    // model keeps seeing them for the whole turn.
    const withImages = (base: ChatInput): ChatInput =>
      images.length ? [...base.slice(0, -1), { ...base[base.length - 1], images }] : base;

    // `act` runs rounds until one ends without a native call. When that round wrote its calls as
    // text, they run here and `act` starts again with the results, inside the same round budget.
    // Each call gets R from the prompt it sends, so a longer chat gets a smaller reply budget.
    let chat = withImages(prompt.chat);
    // The messages added after the built prompt, counted for the next call's R.
    let tail: ChatInput = [];

    /**
     * Fold the tool results since the last fold into the rolling summary and build the prompt
     * again, with the summary in place of the raw results. False when the fold did not help.
     */
    let folds = 0;
    const fold = async (): Promise<boolean> => {
      if (prompt.kind !== 'fits' || !results.length || folds >= MAX_FOLDS) return false;
      if (rounds.length >= MAX_ROUNDS) return false;
      folds++;
      let notes: string | null;
      try {
        notes = await bounded(
          summarizeResults(request, model, contextLength, results, abort.signal),
        );
      } catch {
        if (!ending)
          notice('warning', 'Local: the tool results could not be folded into a summary.');
        return false;
      }
      if (!notes || ending) return false;
      const previous = prompt.summary;
      summaries = (previous?.count ?? 0) + 1;
      // The summary keeps the turns it already covered, so the next turn still reads it.
      const covered = previous?.covered ?? 0;
      const saved = saveSummary(
        request,
        previous ? `${previous.summary}\n${notes}` : notes,
        summaries,
        covered,
        !scoped,
      );
      results.length = 0;
      hasReadEvidence = false;
      emit({
        type: 'context.compacted',
        turnId,
        summaries,
        coveredTurns:
          request.history.slice(0, covered).filter((entry) => entry.role === 'user').length + 1,
        usedTokens: usedContext(),
        capacityTokens: contextLength,
      });
      const next = await build(saved, true, `${message}\n\n${FOLD_CONTINUE}`);
      if (next.kind !== 'fits' || !next.carried) return false;
      prompt = next;
      chat = withImages(next.chat);
      tail = [];
      return true;
    };

    let inventory: ReturnType<typeof listFiles> | undefined;
    const projectFiles = () =>
      (inventory ??= listFiles(request.scratch.directory, request.environment));

    // The retry asks about files first and leaves room for an ordinary answer.
    const finishPlan = async (): Promise<boolean> => {
      const known = new Set(projectFiles().map(({ path }) => path));
      const outline =
        (prompt.kind === 'fits' ? prompt.chat[0]?.content : '')
          ?.split('\n')
          .filter((line) => known.has(line))
          .slice(0, 32) ?? [];
      const listed = outline.length ? outline : [...known].slice(0, 32);
      const stage = planIntake
        ? [
            'First decide which of these project files the request touches.',
            JSON.stringify(listed),
            planIntake.required
              ? 'Give the full plan using those choices and any other files you know the request needs.'
              : 'If the request asks a question, answer it directly. For work, give the full plan using those choices and any other files you know it needs.',
          ].join('\n')
        : 'Finish the reply using the request and observations. Follow the original response format.';
      const base = `${message}\n\n${stage}`;
      let next = await build(null, true, base, true);
      if (next.kind !== 'fits') return false;
      const evidence = results
        .slice(-3)
        .map((result) => quoted(fitBytes(result, 600)))
        .join('\n\n');
      if (evidence) {
        const more = await build(
          null,
          true,
          `${base}\n\nRead results [observation]:\n${evidence}`,
          true,
        );
        if (more.kind === 'fits') next = more;
      }
      constrainPlan =
        !!planIntake &&
        !!connection.structuredOutput &&
        (planIntake.required ||
          incompleteToolReply ||
          localPlanMarked(draftText.join('')) ||
          DECLINED_PLAN.test(draftText.join('').trim()));
      finishingPlan = true;
      draftText.length = 0;
      prompt = next;
      chat = withImages(next.chat);
      tail = [];
      notice('info', 'Local: retrying the reply with project file choices.');
      return true;
    };

    const choosePath = async (
      question: LocalPathQuestion,
      slice: ChatPlanSlice,
    ): Promise<LocalPathChoice | null> => {
      const options: (string | null)[] = [...question.files];
      if (question.allowNew) options.push(null);
      if (!options.length) return null;
      const choices = options.map((path, index) => [index + 1, path ?? 'Create the named file']);
      const unresolved = choices.length + 1;
      choices.push([unresolved, 'Path unresolved']);
      const system =
        'Choose the existing file this slice needs. Choose create only when the slice calls for a new file at the named path. Choose unresolved if you cannot tell. Reply with an object containing only the choice number.';
      const message = JSON.stringify({
        request: planIntake?.request,
        path: question.path,
        slice: { title: slice.title, brief: slice.brief },
        choices,
      });
      const tokens =
        (await bounded(model.countTokens(system))) +
        (await bounded(model.countTokens(message))) +
        2 * MESSAGE_TOKENS;
      const allowance = localBudget(contextLength, tokens, budgeted);
      if (!allowance) return null;
      let reply = '';
      let reasoning = 0;
      let output = 0;
      let stopReason: LLMPredictionStats['stopReason'] | undefined;
      await bounded(
        model.act(
          [
            { role: 'system', content: system },
            { role: 'user', content: message },
          ],
          [],
          {
            maxTokens: Math.min(allowance.outputTokens, 256),
            ...(allowance.reasoningTokens === null
              ? {}
              : { reasoningBudget: Math.min(allowance.reasoningTokens, 128) }),
            contextOverflowPolicy: 'stopAtLimit',
            maxPredictionRounds: 1,
            signal: abort.signal,
            ...(connection.structuredOutput
              ? {
                  structured: {
                    type: 'json' as const,
                    jsonSchema: {
                      type: 'object',
                      properties: { choice: { enum: choices.map(([number]) => number) } },
                      required: ['choice'],
                      additionalProperties: false,
                    },
                  },
                }
              : {}),
            onPredictionFragment: (fragment) => {
              if (fragment.reasoningType === 'none') output += fragment.tokensCount;
              else reasoning += fragment.tokensCount;
            },
            onPredictionCompleted: (result) => {
              reply = result.nonReasoningContent ?? '';
              stopReason = result.stats.stopReason;
              rounds.push(result.stats);
              counted.push({ reasoning, reply: output });
            },
          },
        ),
      );
      if (ending || !stopReason || !LOCAL_FINISHED.has(stopReason)) return null;
      let chosen: unknown;
      try {
        chosen = JSON.parse(reply);
      } catch {
        return null;
      }
      const checked = z
        .strictObject({ choice: z.number().int().min(1).max(choices.length) })
        .safeParse(chosen);
      if (!checked.success || checked.data.choice === unresolved) return null;
      return {
        slice: question.slice,
        path: question.path,
        chosen: options[checked.data.choice - 1],
      };
    };

    // A fresh builder can propose exact edits. Only the controller names the files and decides
    // whether each call can run. A raw frame never supplies arguments to a tool.
    const scope = request.localSliceScope;
    const proposals =
      connection.structuredOutput &&
      request.slice !== undefined &&
      request.role === 'assistant' &&
      !request.readOnly &&
      scope?.paths?.length
        ? z.strictObject({
            edits: z
              .array(
                z.strictObject({
                  path: z.enum(scope.paths),
                  old: z.string(),
                  new: z.string(),
                }),
              )
              .min(1)
              .max(MAX_TOOL_CALLS),
          })
        : null;
    const proposalPrompt = async () => {
      if (!scope || !proposals) return null;
      const instruction =
        'Return JSON with an edits array. Each edit has path, old and new. Copy old exactly once from the file, including whitespace. Use empty old only to create a new file. Include every change the task needs.';
      const proposed = await build(
        null,
        true,
        [message, scope.text, instruction].join('\n\n'),
        true,
      );
      return proposed.kind === 'fits' ? proposed : null;
    };
    let proposing = false;
    let proposedText = '';
    const startProposal = async () => {
      if (
        attemptedChange ||
        proposing ||
        rounds.length >= MAX_ROUNDS ||
        toolCalls >= MAX_TOOL_CALLS
      )
        return false;
      const next = await proposalPrompt();
      if (!next) return false;
      proposing = true;
      prompt = next;
      chat = withImages(next.chat);
      tail = [];
      incompleteToolReply = false;
      return true;
    };
    let current = budget;
    let from = 0;
    // True when the chat left no reply budget to call the model with.
    let starved = false;
    try {
      if (scope?.retryEmpty) await startProposal();
      for (;;) {
        let tokens = prompt.tokens;
        for (const entry of tail)
          tokens += (await bounded(model.countTokens(entry.content ?? ''))) + MESSAGE_TOKENS;
        const next = localBudget(contextLength, tokens, budgeted);
        if (!next) {
          if (await fold()) continue;
          starved = true;
          break;
        }
        current = next;
        spent = tokens;
        from = rounds.length;
        const retryRead = requireRead;
        requireRead = false;
        const appended: ChatInput = [];
        written = [];
        await bounded(
          model.act(chat, finishingPlan || proposing ? [] : tools, {
            maxTokens: current.outputTokens,
            // A budget the runtime takes is capped at half of R. A thinking toggle stays as set.
            ...(current.reasoningTokens === null
              ? {}
              : { reasoningBudget: current.reasoningTokens }),
            contextOverflowPolicy: 'stopAtLimit',
            // The SDK reserves its last prediction for text. Two rounds allow one tool round.
            maxPredictionRounds:
              finishingPlan || proposing ? 1 : retryRead ? 2 : MAX_ROUNDS - rounds.length,
            ...(retryRead
              ? { toolChoice: { type: 'generic' as const, mode: 'required' as const } }
              : {}),
            ...(proposing && proposals
              ? { structured: { type: 'json' as const, jsonSchema: proposals.toJSONSchema() } }
              : {}),
            ...(constrainPlan
              ? { structured: { type: 'json' as const, jsonSchema: ChatPlanSchema.toJSONSchema() } }
              : {}),
            signal: abort.signal,
            onPredictionFragment: (fragment) => {
              spent += fragment.tokensCount;
              if (fragment.reasoningType === 'none') counting.reply += fragment.tokensCount;
              else counting.reasoning += fragment.tokensCount;
              if (ending || fragment.isStructural) return;
              if (fragment.reasoningType === 'reasoning') think(fragment.content);
              else if (fragment.reasoningType === 'none') {
                if (proposing) proposedText += fragment.content;
                else speak(fragment.content);
              }
            },
            onMessage: (message) => {
              appended.push(plainMessage(message));
            },
            onRoundEnd: () => {
              settleRound();
              closeText();
              closeThinking();
            },
            onPredictionCompleted: (result) => {
              rounds.push(result.stats);
              counted.push(counting);
              counting = { reasoning: 0, reply: 0 };
            },
            ...(finishingPlan || proposing ? {} : { guardToolCall }),
            handleInvalidToolRequest: (error, call) => {
              notice('warning', 'Local: the model sent a tool call CrewKite could not read.');
              if (!call) return undefined;
              // The SDK answers this call and starts another round on its own.
              nativeRound = true;
              return `That tool call was invalid: ${error.message}`;
            },
          }),
        );
        if (ending) break;
        const these = rounds.slice(from);
        if (these.some((stats) => stats.stopReason === 'modelUnloaded')) break;
        // A turn that read and then ran out of room folds what it read and goes on.
        const full = these.some((stats) => stats.stopReason === 'contextLengthReached');
        const limited = these.at(-1)?.stopReason === 'maxPredictedTokensReached';
        if (proposing || finishingPlan) break;
        if (!planner && incompleteToolReply) {
          if (await startProposal()) continue;
          break;
        }
        // Discard the raw frame. Only a new call through the normal read guard can run.
        if (
          incompleteToolReply &&
          planIntake &&
          planner &&
          request.readOnly &&
          connection.structuredOutput &&
          !retriedRead &&
          tools.length &&
          toolCalls < MAX_TOOL_CALLS &&
          rounds.length + 2 < MAX_ROUNDS &&
          !full
        ) {
          retriedRead = true;
          requireRead = true;
          incompleteToolReply = false;
          if (appended.at(-1)?.role === 'assistant') appended.pop();
          chat = [...chat, ...appended];
          tail = [...tail, ...appended];
          continue;
        }
        const recoverRead = planner && deniedForRoom && !triedRoomFold && hasReadEvidence;
        if (recoverRead) {
          triedRoomFold = true;
          const draft = [...texts, ...draftText, ...pendingAfterDenial].join('');
          // An explicit guard denial need not fill the native call's context. Preserve a
          // complete plan or ordinary prose if the tighter prompt cannot be built.
          if (!readLocalPlan(draft) && toolCalls < MAX_TOOL_CALLS && (await fold())) {
            pendingAfterDenial.length = 0;
            draftText.length = 0;
            exhaustedReads = false;
            continue;
          }
          if (pendingAfterDenial.length) {
            for (const chunk of pendingAfterDenial) say(chunk);
            pendingAfterDenial.length = 0;
            closeText();
          }
        }
        const reply = draftText.join('').trim();
        const endedWithoutPlan =
          planIntake &&
          !written.length &&
          !readLocalPlan(reply) &&
          (planIntake.required ||
            !lastRoundHasText ||
            !reply ||
            DECLINED_PLAN.test(reply) ||
            localPlanMarked(reply));
        if (
          planner &&
          (incompleteToolReply || (exhaustedReads && !lastRoundHasText) || endedWithoutPlan)
        ) {
          if (await finishPlan()) continue;
          incompleteToolReply = true;
          break;
        }
        if (!recoverRead && (full || limited) && (await fold())) continue;
        if (ending || full || !written.length) break;
        if (rounds.length >= MAX_ROUNDS) {
          notice(
            'warning',
            'Local: the model was still calling tools when the turn ran out of rounds. Send a follow-up to continue, or split the request into smaller steps.',
          );
          break;
        }
        const output = await bounded(runWritten(written));
        const added: ChatInput = [...appended, { role: 'user', content: output }];
        chat = [...chat, ...added];
        tail = [...tail, ...added];
      }
    } catch (error) {
      return ending ? ended() : finish('error', streamFailure(error));
    }
    if (ending) return ended();
    if (rounds.some((stats) => stats.stopReason === 'modelUnloaded'))
      return finish('error', streamFailure(new Error('The model was unloaded.')));
    const last = rounds.at(-1);
    const planFailure = (reason: string) =>
      finish(
        'error',
        chatFailure({
          stage: 'finish',
          kind: 'protocol',
          message: reason.slice(0, 2048).toWellFormed(),
          nextAction: 'Retry the turn or pick another model.',
        }),
      );
    if (
      incompleteToolReply ||
      (finishingPlan && (!lastRoundHasText || last?.stopReason === 'maxPredictedTokensReached'))
    )
      return planFailure(
        planner
          ? 'The Local planner did not finish a reply.'
          : 'The Local model returned a tool call CrewKite could not run.',
      );
    // The last call's rounds filled the window, or the chat left no reply budget to call with.
    if (starved || rounds.slice(from).some((stats) => stats.stopReason === 'contextLengthReached'))
      return finish(
        'error',
        chatFailure({
          stage: 'stream',
          kind: 'protocol',
          message: `The turn filled the Local model's ${contextLength.toLocaleString('en-US')} token context.`,
          nextAction: SHORTEN_ACTION,
        }),
      );
    // The model finished only when its last round found the end of its reply. Any other reason,
    // or none, leaves CrewKite unable to say how far the work got. This is never a fit failure:
    // a slice that ended this way does not move to another provider.
    if (!last?.stopReason || !LOCAL_FINISHED.has(last.stopReason))
      return finish(
        'error',
        chatFailure({
          stage: 'finish',
          kind: 'completion-unknown',
          message: last?.stopReason
            ? `The local server ended the turn with a reason CrewKite does not accept as finished (${String(last.stopReason).slice(0, 80)}).`
            : 'The local server ended the turn without a reason CrewKite could read.',
        }),
      );
    if (proposing && proposals) {
      if (last.stopReason === 'maxPredictedTokensReached')
        return planFailure('The Local edit proposal reached the output limit.');
      let data: unknown;
      try {
        data = JSON.parse(proposedText);
      } catch {
        return planFailure('Local returned an incomplete edit proposal.');
      }
      const parsed = proposals.safeParse(data);
      if (!parsed.success || parsed.data.edits.length > MAX_TOOL_CALLS - toolCalls)
        return planFailure('Local returned edits outside the slice or tool limit.');
      try {
        for (const edit of parsed.data.edits) {
          if (ending) return ended();
          const callId = `${turnId}:proposal-${++textCalls}`;
          const verdict = edit.old
            ? await admit(callId, 'edit', edit)
            : await admit(callId, 'write', { path: edit.path, content: edit.new });
          if (ending) return ended();
          if ('refused' in verdict) return planFailure(verdict.refused);
          const before = toolCalls;
          await bounded(execute(callId, verdict.tool));
          if (ending) return ended();
          if (toolCalls === before)
            return planFailure('A proposed Local edit could not be applied.');
        }
      } catch (error) {
        return ending ? ended() : finish('error', streamFailure(error));
      }
      publish(
        parsed.data.edits.length === 1
          ? 'Applied one proposed file change.'
          : `Applied ${parsed.data.edits.length} proposed file changes.`,
      );
    }
    if (planIntake) {
      const reply = draftText.join('').trim();
      const original = readLocalPlan(reply);
      if (original) {
        const files = projectFiles();
        const sizes = new Map(files.map(({ path, bytes }) => [path, bytes]));
        const options = {
          directory: request.scratch.directory,
          paths: files.map(({ path }) => path),
          checks: planIntake.checks,
          symbols: (path: string) =>
            (
              outlineRepo({
                files: [{ path, bytes: sizes.get(path) ?? 0 }],
                read: (path) => readScratchFile(request.scratch.directory, path),
              })[0] ?? []
            )
              .slice(1)
              .flatMap((line) => /^ {2}\S+ ([\w$]+)/.exec(line)?.[1] ?? []),
        };
        let { draft, questions } = normalizeLocalPlan(original.draft, options);
        const initial = validatePlan(draft, true);
        if ('error' in initial) return planFailure(initial.error);
        if (questions.length) {
          const choices: LocalPathChoice[] = [];
          for (const question of questions) {
            const choice = await choosePath(question, initial.plan.slices[question.slice]);
            if (ending) return ended();
            if (!choice)
              return planFailure(
                `The Local plan names an unresolved path: ${JSON.stringify(question.path)}.`,
              );
            choices.push(choice);
          }
          ({ draft, questions } = normalizeLocalPlan(original.draft, options, choices));
          if (questions.length) return planFailure('The Local plan still has unresolved paths.');
        }
        const parsed = validatePlan(draft, true);
        if ('error' in parsed) return planFailure(parsed.error);
        publish(
          [original.summary, `\`\`\`json plan\n${JSON.stringify(parsed.plan)}\n\`\`\``]
            .filter(Boolean)
            .join('\n\n'),
        );
      } else if (
        planIntake.required ||
        !reply ||
        DECLINED_PLAN.test(reply) ||
        localPlanMarked(reply)
      ) {
        return planFailure('The Local planner did not finish a plan.');
      } else publish(reply);
    }

    // The service turns these counts into the output limit line and offers Continue.
    if (last.stopReason === 'maxPredictedTokensReached') {
      const tokens = counted.at(-1) ?? counting;
      const predicted = last.predictedTokensCount ?? tokens.reasoning + tokens.reply;
      const reasoningTokens = Math.min(tokens.reasoning, predicted);
      outputLimit = {
        reasoningTokens,
        replyTokens: predicted - reasoningTokens,
        allowedTokens: current.outputTokens,
      };
    }

    // Measured on the first round, which carries the whole conversation without tool results.
    const carried =
      (rounds[0]?.promptTokensCount ?? 0) + Math.ceil(texts.join('').length / 4) + MESSAGE_TOKENS;
    if (!scoped && carried > contextLength * SUMMARY_SHARE) {
      await compact(prompt.summary);
      if (ending) return ended();
    }
    return finish('done', null);
  };

  const result = run()
    .catch((error: unknown) => {
      const failure = chatFailure({
        stage: 'finish',
        kind: 'internal',
        message: 'The Local turn failed.',
        providerMessage: describeError(error).slice(0, 16_384),
      });
      emit({ type: 'turn.completed', turnId, stopReason: 'error', failure });
      return {
        stopReason: 'error',
        failure,
        assistantText: texts.join('\n\n'),
        session: null,
        usage: null,
        changedPaths: [...changed],
      } satisfies ChatTurnResult;
    })
    .finally(() => {
      clearTimeout(deadline);
      // Every turn opens its own client. A connect that gave up on a stop and lands later is
      // closed here too. Nothing waits on the disposal: a runtime that never answers cancel
      // keeps it pending, and that must not hold the turn open.
      connecting?.then((connection) => connection.dispose()).catch(() => {});
    });

  return {
    respondPermission: (requestId, choice) => pending.get(requestId)?.(choice),
    stop: () => stop('stopped'),
    setPermissionPolicy: (policy, permissionGrants) => {
      limit = { policy, grants: permissionGrants };
    },
    get groups() {
      return groups;
    },
    result,
  };
}
