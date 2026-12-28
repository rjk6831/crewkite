import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openSyncNoFollow } from '@crewkite/client/private-path';
import { systemPath } from '@crewkite/client/windows-host';
import {
  type AgentEvent,
  type AnthropicUsageReadingSchema,
  accountName,
  type BillingMode,
  type ChatCatalogEntry,
  type ChatFailure,
  type ChatPermissionOption,
  type ChatPermissionPolicy,
  ChatSetEffortSchema,
  type ChatToolKind,
  type ChatTurnTokens,
} from '@crewkite/contracts';
import { z } from 'zod';
import {
  type ChatAdapter,
  type ChatTurnHandle,
  type ChatTurnRequest,
  type ChatTurnResult,
  chatFailure,
} from '../../chat/adapter.ts';
import { ChatClientRefused } from '../../chat/clients.ts';
import { scratchPath, upFromLink } from '../../chat/local-tools.ts';
import { anthropicMcpEntries, mcpToolAnswer } from '../../chat/mcp-servers.ts';
import { attachedLine, attachedSection } from '../../chat/prompt.ts';
import { SubagentTracker } from '../../chat/subagents.ts';
import {
  RUN_COMMAND,
  THREAD_TOOLS_SERVER,
  type ThreadToolsServer,
} from '../../chat/thread-tools/broker.ts';
import { turnTools } from '../../chat/thread-tools/turn.ts';
import { frameTrace } from '../../chat/trace.ts';
import { GitCeilingError, withGitCeiling } from '../../host/git-ceiling.ts';
import { groupAbsent, signalGroup, spawn } from '../../host/process-group.ts';
import { defaultSchedule, type Schedule } from '../../host/worker.ts';
import { recordClient } from '../client-record.ts';
import { fileDigestSync } from '../file-digest.ts';
import {
  armOwnedCleanup,
  ownedClaudeConfigDir,
  prepareClaudeConfigDir,
} from './native-discovery.ts';
import { knownFlags, RESULT_SUBTYPES, withKnownFlags } from './protocol.ts';

// One chat turn on the official claude client: `--print` with stream-json in both directions,
// so the user message goes in on stdin, permission asks come back as control requests, and the
// answers go out on the same stdin while the turn runs.

export type Spawn = (
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    detached: true;
    stdio: ['pipe', 'pipe', 'pipe'];
  },
) => ChildProcessWithoutNullStreams;
type Outcome = { stopReason: ChatTurnResult['stopReason']; failure: ChatFailure | null };
type Item = {
  id: string;
  kind: string;
  text: string;
  done: boolean;
  streamed: boolean;
  tool?: { id: string; name: string; json: string };
};
type Ask = { toolName: string; input: Record<string, unknown>; callId: string | null };
type UsageReading = z.infer<typeof AnthropicUsageReadingSchema>;

const CLEANUP_MS = 2_000;
const TERM_MS = 500;
// The client exits on its own once stdin closes after the result. This covers a client that
// lingers, for example while it flushes the session file.
const RESULT_GRACE_MS = 2_000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_TEXT = 65_536;
const MAX_INPUT_BYTES = 65_536;
const MAX_STDERR = 16_384;
const TRACE_LIMITS = { lines: 5000, bytes: 256 * 1024 };

const id = z.string().min(1).max(200);
// Session IDs and models go into argv, so neither may start with a dash or carry whitespace.
const sessionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/);
// The client writes this marker to stderr for a model ID the API does not know. The result frame
// says the same with a 404, and its subtype stays success, so neither is read from the subtype.
const UNRECOGNIZED_MODEL = /\bunrecognized_model\b/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,199}$/;
const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usage = z.object({
  input_tokens: tokens.optional(),
  output_tokens: tokens.optional(),
  cache_creation_input_tokens: tokens.nullish(),
  cache_read_input_tokens: tokens.nullish(),
});
// Only the subtype has to parse. Every other field falls back to undefined on its own, so a
// finished turn does not fail because one detail changed shape in a later build.
const loose = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
// The window readings are loose too: one that changed shape drops out, and the status still
// decides the turn.
const windowReading = z.object({ utilization: z.unknown(), resetsAt: z.unknown() });
const rateInfo = z.object({
  status: z.string().optional(),
  resetsAt: z.number().optional(),
  isUsingOverage: z.boolean().optional(),
  overageInUse: z.boolean().optional(),
  rateLimitType: loose(z.string()),
  utilization: loose(z.number()),
  unifiedWindows: loose(z.record(z.string(), loose(windowReading))),
});
const block = z.object({
  type: z.string(),
  text: z.string().optional(),
  thinking: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  content: z.unknown().optional(),
  is_error: z.boolean().optional(),
});
const frame = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  parent_tool_use_id: z.string().nullish(),
});
// The values the client reports when it found an API key: its own settings, a helper, the
// environment. A subscription sign-in reports none. Matching exact names keeps an unfamiliar value
// from stopping a subscription turn.
const API_KEY_SOURCES = new Set([
  'user',
  'project',
  'org',
  'temporary',
  'apiKeyHelper',
  'ANTHROPIC_API_KEY',
  // An API key the client created and stored when it signed in with a Console account.
  '/login managed key',
]);
// effort is the level the client sends after its own default, caps and model downgrades, and
// null when it sends none. Builds that do not publish it leave it out.
const init = z.object({
  session_id: sessionId,
  model: z.string().min(1).max(200).optional(),
  effort: ChatSetEffortSchema.nullish().catch(undefined),
  // The names the client lists for feature detection. A list that changed shape drops out.
  capabilities: z.array(z.string().max(80)).max(64).optional().catch(undefined),
  // Where the client found an API key. A subscription sign-in reports none. Builds that do not
  // publish it leave it out.
  apiKeySource: z.string().max(80).optional().catch(undefined),
});
const streamEvent = z.object({
  event: z.object({
    type: z.string(),
    index: z.number().int().nonnegative().max(4096).optional(),
    message: z.object({ id: z.string().optional() }).optional(),
    content_block: block.optional(),
    // message_delta carries a delta with no type, so the type stays optional here.
    delta: z
      .object({
        type: z.string().optional(),
        text: z.string().optional(),
        thinking: z.string().optional(),
        partial_json: z.string().optional(),
      })
      .optional(),
  }),
});
// A subagent's own assistant frame. Only its model and tool calls are read; its text stays out
// of the reply.
const nestedAssistant = z.object({
  message: z.object({
    model: loose(z.string()),
    content: z.array(z.unknown()).max(4096).catch([]),
  }),
});
const assistant = z.object({
  message: z.object({
    id: z.string().optional(),
    content: z.array(z.unknown()).max(4096),
    usage: usage.optional(),
  }),
  error: z.string().optional(),
  api_error: z.string().optional(),
  api_error_status: z.number().int().optional().catch(undefined),
  api_error_params: z.object({ rate_limit_info: rateInfo.optional() }).optional(),
});
const user = z.object({
  message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }),
});
// The documented envelope nests the ask under `request`. Both spellings of the tool fields are
// accepted until a live client confirms which one this build sends.
const control = z.object({
  request_id: id,
  request: z.object({
    subtype: z.string(),
    tool_name: id.optional(),
    toolName: id.optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    tool_use_id: id.optional(),
    toolUseId: id.optional(),
    // What a request CrewKite does not serve says for itself, if it says anything.
    message: z.string().optional().catch(undefined),
    description: z.string().optional().catch(undefined),
    prompt: z.string().optional().catch(undefined),
  }),
});
const cancel = z.object({ request_id: id });
const rateLimit = z.object({
  rate_limit_info: rateInfo.optional(),
  rateLimitInfo: rateInfo.optional(),
});
const result = z.object({
  subtype: z.string().optional(),
  is_error: loose(z.boolean()),
  session_id: loose(z.string()),
  result: loose(z.string()),
  errors: loose(z.array(z.unknown())),
  api_error: loose(z.string()),
  api_error_status: loose(z.number().int()),
  usage: loose(usage),
  // Dollars the client priced the run at. Read only for an API connection, which bills them.
  total_cost_usd: loose(z.number().nonnegative().max(1_000_000)),
  modelUsage: loose(
    z.record(z.string(), z.object({ contextWindow: loose(z.number().int().positive()) }).catch({})),
  ),
});
// The frame parsers, for the protocol check to replay recorded frames through.
export const frameSchemas = { frame, init, control, result };

// Copied from replacement.ts: the last Unix second that still prints as a four-digit year.
const epochSeconds = z.number().int().nonnegative().max(253_402_300_799);
const unixTime = (seconds: unknown) => {
  const parsed = epochSeconds.safeParse(seconds);
  return parsed.success ? new Date(parsed.data * 1000).toISOString() : null;
};
// A used fraction above 1 may be a reading in another unit, so it counts as unreadable and never
// shows as an exhausted window.
const fraction = z.number().min(0).max(1);
// The window IDs the /usage read produces: five_hour is five-hour, seven_day is weekly and
// seven_day_opus is weekly-opus. Paid overage is billed money and never an included window.
const windowId = (name: string) =>
  name === 'five_hour'
    ? 'five-hour'
    : name === 'seven_day'
      ? 'weekly'
      : /^seven_day_[a-z][a-z0-9_]{0,63}$/.test(name)
        ? `weekly-${name.slice('seven_day_'.length).replaceAll('_', '-')}`
        : null;
type WindowReading = { utilization?: unknown; resetsAt?: unknown } | undefined;
/**
 * The windows one rate limit frame reports. The per-response readings count first. The top-level
 * fields name only the window closest to its limit and stand in when those give nothing.
 */
function turnWindows(info: z.output<typeof rateInfo>): UsageReading['windows'] {
  const read = (entries: [string, WindowReading][]) =>
    entries.flatMap(([name, reading]) => {
      const id = windowId(name);
      const used = fraction.safeParse(reading?.utilization);
      if (!id || !used.success) return [];
      const value = (10_000 - Math.round(used.data * 10_000)) / 100;
      return [
        {
          windowId: id,
          remaining: { value, unit: 'percent' as const },
          resetsAt: unixTime(reading?.resetsAt),
        },
      ];
    });
  const unified = read(Object.entries(info.unifiedWindows ?? {})).slice(0, 64);
  if (unified.length || !info.rateLimitType) return unified;
  return read([[info.rateLimitType, info]]);
}
// The client's own words for a short 429 it already retried. Its error code is the same rate_limit a
// used-up plan sends, and taking it for one would hand off work that a later try finishes.
const THROTTLED = /\(not your usage limit\)/i;
const USAGE_LIMIT = /usage limit|limit reached|hit your limit|out of usage/i;
const SIGNED_OUT =
  /\/login\b|\bnot logged in\b|\blog ?in\b|\bsign(?:ed)? ?in\b|authenticat|\boauth\b|invalid api key/i;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const QUIET_SYSTEM = new Set(['status', 'commands_changed', 'thinking_tokens']);
const label = (value: string | undefined) => (value && NAME.test(value) ? value : 'unnamed');
const clip = (value: string, limit: number) =>
  value.length > limit ? value.slice(0, limit) : value;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const parseInput = (json: string) => {
  try {
    return record(JSON.parse(json));
  } catch {
    return {};
  }
};
const total = (value: z.output<typeof usage>) =>
  (value.input_tokens ?? 0) +
  (value.cache_creation_input_tokens ?? 0) +
  (value.cache_read_input_tokens ?? 0) +
  (value.output_tokens ?? 0);
const toolKinds = new Map<string, ChatToolKind>([
  ['Read', 'read'],
  ['Glob', 'search'],
  ['Grep', 'search'],
  ['Edit', 'edit'],
  ['MultiEdit', 'edit'],
  ['Write', 'edit'],
  ['NotebookEdit', 'edit'],
  ['Bash', 'command'],
  [`mcp__${THREAD_TOOLS_SERVER}__${RUN_COMMAND}`, 'command'],
]);
// The tools that start a subagent. Builds name it Task or Agent, and a turn with subagents off
// disallows both.
const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);
const options: ChatPermissionOption[] = [
  { id: 'allow-once', label: 'Allow once', kind: 'allow-once' },
  { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
  { id: 'deny', label: 'Deny', kind: 'deny' },
];

// Copied from startReplacement in replacement.ts. The profile verified this build when it
// resolved. The digest cache answers for the same file identity without a read, and a binary
// replaced since then has a new identity, so it is hashed again and refused.
export function verifiedExecutable(path: string, sha256: string) {
  if (!isAbsolute(path) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('identity');
  const executable = realpathSync(path);
  const fd = openSyncNoFollow(executable, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 512 * 1024 * 1024 || fileDigestSync(executable) !== sha256)
      throw new Error('identity');
  } finally {
    closeSync(fd);
  }
  return executable;
}

// Follows nativeAuthEnvironment in native-discovery.ts without its safe-mode switch, which
// would strip the tools a chat turn needs. Updates stay off so the verified build is the one
// that runs, and nothing else from the controller's environment, keys included, reaches the
// client.
export function chatEnvironment(source: NodeJS.ProcessEnv, temporary: string): NodeJS.ProcessEnv {
  if (!source.HOME || !isAbsolute(source.HOME)) throw new Error('environment');
  // An API connection names its profile. The folder is CrewKite's own and the person's
  // CLAUDE_CONFIG_DIR is never passed on, so the subscription sign-in is not touched.
  const owned = ownedClaudeConfigDir(source);
  return {
    HOME: source.HOME,
    ...(owned ? { CLAUDE_CONFIG_DIR: owned } : {}),
    USER: userInfo().username,
    PATH: source.PATH || systemPath(),
    LANG: source.LANG || 'C',
    TMPDIR: temporary,
    NO_COLOR: '1',
    DISABLE_UPDATES: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  };
}

// The file types the stream-json user message takes as content blocks: base64 image blocks for
// these four, a base64 document block for PDF, and a text document block, whose only media type
// is text/plain, for any UTF-8 text file. The catalog reports this list, so the composer and the
// adapter read the same fact.
export const anthropicChatAccepts = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/*',
] as const;

type TurnFile = NonNullable<ChatTurnRequest['files']>[number];
const turnFiles = (request: ChatTurnRequest): readonly TurnFile[] => request.files ?? [];
const utf8 = new TextDecoder('utf-8', { fatal: true });
// The blocks travel in one stdin frame with the text. The Messages API refuses a request over
// 32 MB and base64 adds a third, so the raw bytes of all blocks stay under 24 MiB. A file past
// what is left goes as a path line and is never read, which also keeps a large file from
// reaching the string limit of the runtime.
const NATIVE_BYTES = 24 * 1024 * 1024;

class UnreadableFile extends Error {}
class ChangedFile extends Error {}

/** The block a file type goes as, or null for a path line. */
function blockKind(type: string) {
  if (type.startsWith('image/') && anthropicChatAccepts.some((value) => value === type))
    return 'image';
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('text/')) return 'text';
  return null;
}

/** An open regular file and its size. O_NONBLOCK keeps a FIFO from holding the turn. */
function openStored(path: string) {
  if (!isAbsolute(path)) throw new Error('relative');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('not a file');
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * The user message for this turn. Each file the protocol has a block for goes as that block, read
 * now and checked against its hash so the bytes match what the person attached. Any other file
 * goes as a line in the text naming a copy under `staging`, and only that folder joins the launch
 * through --add-dir. Under allow-edits the client can write in an added folder, and a stored file
 * is shared by every message that attached the same bytes, so the client never gets the store.
 * A file from an earlier message always goes as a line and never refuses the turn. File blocks
 * come before the text, which is the order the API documents for images.
 */
function userMessage(text: string, files: readonly TurnFile[], staging: string) {
  const blocks: unknown[] = [];
  let body = text;
  const lines: string[] = [];
  let room = NATIVE_BYTES;
  let staged = false;
  // A copy keeps the stored file out of reach of an in-place write, which a hard link would
  // pass through. COPYFILE_FICLONE clones on APFS and falls back to a plain copy elsewhere.
  const stage = ({ attachment, path }: TurnFile) => {
    const target = join(staging, attachment.id, attachment.name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(path, target, constants.COPYFILE_FICLONE);
    staged = true;
    return target;
  };
  for (const file of files) {
    const { attachment, path } = file;
    // The packet lists an earlier file by its stored path. The client reads only the staged copy.
    if (file.earlier) {
      let target: string | null = null;
      try {
        if (isAbsolute(path)) target = stage(file);
      } catch {}
      body = body.replaceAll(`Path: ${path}`, target ? `Path: ${target}` : 'not available');
      continue;
    }
    const type = attachment.mimeType.split(';')[0].trim().toLowerCase();
    const kind = blockKind(type);
    let opened: ReturnType<typeof openStored>;
    try {
      opened = openStored(path);
    } catch {
      throw new UnreadableFile(attachment.name);
    }
    let block: unknown = null;
    try {
      if (kind && opened.size <= room) {
        let bytes: Buffer;
        try {
          bytes = readFileSync(opened.fd);
        } catch {
          throw new UnreadableFile(attachment.name);
        }
        if (createHash('sha256').update(bytes).digest('hex') !== attachment.id)
          throw new ChangedFile(attachment.name);
        const title = attachment.name;
        if (kind === 'image')
          block = {
            type: 'image',
            source: { type: 'base64', media_type: type, data: bytes.toString('base64') },
          };
        else if (kind === 'pdf')
          block = {
            type: 'document',
            title,
            source: { type: 'base64', media_type: type, data: bytes.toString('base64') },
          };
        else
          try {
            block = {
              type: 'document',
              title,
              source: { type: 'text', media_type: 'text/plain', data: utf8.decode(bytes) },
            };
          } catch {}
        if (block) {
          room -= opened.size;
          lines.push(
            attachedLine(
              attachment,
              `sent as ${kind === 'image' ? 'an image block' : kind === 'pdf' ? 'a PDF document block' : 'a text document block'} above`,
            ),
          );
        }
      }
    } finally {
      closeSync(opened.fd);
    }
    if (block) {
      blocks.push(block);
      continue;
    }
    let target: string;
    try {
      target = stage(file);
    } catch {
      throw new UnreadableFile(attachment.name);
    }
    lines.push(attachedLine(attachment, `Path: ${target}`));
  }
  return {
    content: [
      ...blocks,
      { type: 'text', text: [body, attachedSection(lines)].filter(Boolean).join('\n\n') },
    ],
    native: blocks.length > 0,
    folders: staged ? [staging] : [],
  };
}

/** The client's own mode: under ask every edit comes back as a question. */
const permissionMode = (policy: ChatPermissionPolicy, asksEdits = false) =>
  policy === 'ask' || asksEdits ? 'default' : 'acceptEdits';

// What the client asks about in accept-edits mode too, inside the copy or not. Read from its
// documentation on 2026-12-25 (https://code.claude.com/docs/en/permission-modes#protected-paths).
const PROTECTED_FOLDERS =
  /(?:^|\/)(?:\.(?:git|vscode|idea|husky|cargo|devcontainer|yarn|mvn|claude)|\.config\/git)\//i;
const PROTECTED_FILES = new Set([
  '.bash_aliases',
  '.bash_login',
  '.bash_logout',
  '.bash_profile',
  '.bashrc',
  '.bazeliskrc',
  '.bazelrc',
  '.bazelversion',
  '.bunfig.toml',
  '.claude.json',
  '.devcontainer.json',
  '.envrc',
  '.gitconfig',
  '.gitmodules',
  '.lefthook.yaml',
  '.lefthook.yml',
  '.mcp.json',
  '.npmrc',
  '.pnp.cjs',
  '.pnp.loader.mjs',
  '.pnpmfile.cjs',
  '.pre-commit-config.yaml',
  '.profile',
  '.ripgreprc',
  '.yarnrc',
  '.yarnrc.yml',
  '.zlogin',
  '.zlogout',
  '.zprofile',
  '.zshenv',
  '.zshrc',
  'bunfig.toml',
  'gradle-wrapper.properties',
  'lefthook.yaml',
  'lefthook.yml',
  'maven-wrapper.properties',
  'pyrightconfig.json',
]);
const protectedPath = (path: string) =>
  PROTECTED_FOLDERS.test(path) || PROTECTED_FILES.has(basename(path).toLowerCase());

export function chatArguments(
  request: ChatTurnRequest,
  resume: string | null,
  folders: string[],
  tools: ThreadToolsServer | null,
  /** The config as inline JSON, or the path of the file that holds it when it carries secrets. */
  config: (server: Record<string, unknown>) => string,
  /** The flags the build lists, when its help has been read. Optional flags it lacks are dropped. */
  known: ReadonlySet<string> | null = null,
) {
  const { effort, model } = request.selection;
  // CrewKite's own server is the one MCP server a turn gets. Strict mode keeps the person's own
  // servers, project files and plugins out, and the allow rule answers the tools without an ask.
  const allowed = [
    ...(request.readOnly ? ['Read', 'Grep', 'Glob'] : []),
    ...(tools ? [`mcp__${tools.name}__*`] : []),
  ];
  const server = tools && {
    [tools.name]: { type: 'stdio', command: tools.command, args: tools.args },
  };
  const off = [
    // The crew role turned subagents off, so the tools that start one are not offered.
    ...(request.subagents === false ? SUBAGENT_TOOLS : []),
    // CrewKite runs this turn's commands in its sandbox, so the client's own shell is not offered.
    ...(request.sandboxed && tools ? ['Bash'] : []),
  ];
  return withKnownFlags(
    [
      '--print',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      // Settings files carry allow rules that answer before CrewKite is asked, in the scratch
      // copy's own file and in the person's user file. No source loads; hooks stay off too. The
      // usage read runs the same way and signs in fine, so sign-in does not depend on settings.
      // Empty commit and pr attribution keep a trailer or a generated-with line out of any commit
      // or pull request text the model writes.
      '--setting-sources',
      '',
      '--settings',
      '{"disableAllHooks":true,"attribution":{"commit":"","pr":"","sessionUrl":false}}',
      '--permission-mode',
      permissionMode(request.permissionPolicy, request.asksEdits),
      // Review and advice turns read only. The thread tools only read, on every turn, and a command
      // that CrewKite runs stays in its sandbox.
      ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
      ...(off.length ? ['--disallowedTools', off.join(',')] : []),
      // The config option takes several values, so the flag after it closes the list. Strict mode
      // goes on every turn: with no thread tools the config is empty and no other server loads.
      '--mcp-config',
      config({ ...(server ?? {}), ...anthropicMcpEntries(request.mcp) }),
      '--strict-mcp-config',
      '--model',
      model,
      // The client documents low, medium, high, xhigh and max. It has no minimal level.
      ...(effort === 'default' || effort === 'minimal' ? [] : ['--effort', effort]),
      ...(resume ? ['--resume', resume] : []),
      // The option takes several folders, so it goes last where no later flag can be read as one.
      ...(folders.length ? ['--add-dir', ...folders] : []),
    ],
    known,
  );
}

export function anthropicChatAdapter(deps: {
  launch: (request: ChatTurnRequest) => { executable: string; sha256: string };
  spawn?: Spawn;
  schedule?: Schedule;
  /**
   * Each rate limit frame that reports a window. The last one in a turn is the newest. A turn on
   * a connection names it, since its frames describe that account and never the person's own.
   */
  onUsage?: (reading: UsageReading, connection?: ChatTurnRequest['connection']) => void;
  /**
   * The mode the client reported at system/init for a turn on a connection, read before anything
   * was sent. The controller records it as the connection's proof. Null when the client named no
   * source CrewKite knows.
   */
  onAccountMode?: (proof: {
    connectionId: string;
    mode: BillingMode | null;
    proofGeneration: number;
  }) => void;
  /** The thread tools server for this turn, with its own token. Null runs the turn without. */
  threadTools?: (request: ChatTurnRequest) => ThreadToolsServer | null;
}): ChatAdapter {
  return {
    family: 'anthropic',
    // The mode shows in system/init before the turn sends its first request.
    connectionModes: ['subscription', 'api'],
    startTurn: (request, emit) => {
      const turn = turnTools(deps.threadTools, request, emit);
      return startTurn({ ...deps, threadTools: () => turn.server }, turn.request, emit);
    },
  };
}

function startTurn(
  deps: Parameters<typeof anthropicChatAdapter>[0],
  request: ChatTurnRequest,
  emit: (event: AgentEvent) => void,
): ChatTurnHandle {
  const { turnId } = request;
  const now = request.now ?? Date.now;
  const schedule = deps.schedule ?? defaultSchedule;
  const send = (event: AgentEvent) => {
    try {
      emit(event);
    } catch {
      // A failing sink must not take the native process handlers down with it.
    }
  };
  // Copies of the files that go as path lines. The folder lives as long as the turn.
  const staging = join(request.work.directory, 'files');
  // The person's servers can carry secret arguments and variables, so their config goes in a file
  // only this user can read, and the client's argv names the file. It goes with the turn.
  const mcpFile = join(request.work.directory, 'tmp', 'mcp.json');
  // Only a file this turn created is removed. Anything already at the path stays where it is.
  let mcpWritten = false;
  let mcpRefused = false;
  const unstage = () => {
    if (!isAbsolute(staging)) return;
    try {
      rmSync(staging, { recursive: true, force: true });
      if (mcpWritten) rmSync(mcpFile, { force: true });
    } catch {}
  };
  const refuse = (failure: ChatFailure): ChatTurnHandle => ({
    respondPermission() {},
    stop() {},
    groups: [],
    result: new Promise((resolve) =>
      queueMicrotask(() => {
        unstage();
        send({ type: 'turn.completed', turnId, stopReason: 'error', failure });
        resolve({
          stopReason: 'error',
          failure,
          assistantText: '',
          session: request.session?.family === 'anthropic' ? request.session : null,
          usage: null,
          changedPaths: [],
        });
      }),
    ),
  });

  const prior = request.session?.family === 'anthropic' ? request.session.sessionId : null;
  if (prior !== null && !sessionId.safeParse(prior).success)
    return refuse(
      chatFailure({
        stage: 'session',
        kind: 'internal',
        message: 'The saved Anthropic session ID cannot be resumed.',
      }),
    );
  if (!MODEL.test(request.selection.model))
    return refuse(
      chatFailure({
        stage: 'launch',
        kind: 'model-unavailable',
        message: 'The selected model name cannot be passed to the Anthropic client.',
      }),
    );
  // The work directory comes first because the path-line copies go in it.
  const scratch = request.scratch.directory;
  let environment: NodeJS.ProcessEnv;
  try {
    if (!isAbsolute(scratch) || !isAbsolute(request.work.directory)) throw new Error();
    const temporary = join(request.work.directory, 'tmp');
    mkdirSync(temporary, { recursive: true, mode: 0o700 });
    const { CREWKITE_CLAUDE_PROFILE: _own, ...base } = request.environment;
    // A subscription connection signs in to its own folder as an API connection does, so the
    // person's own sign-in is never read for it.
    const owned =
      request.connection && request.connection.billingMode !== 'local' ? request.connection : null;
    const profileEnvironment = owned ? { ...base, CREWKITE_CLAUDE_PROFILE: owned.profileId } : base;
    prepareClaudeConfigDir(profileEnvironment);
    environment = withGitCeiling(
      chatEnvironment(profileEnvironment, temporary),
      scratch,
      request.noRepository,
    );
  } catch (error) {
    return refuse(
      chatFailure({
        stage: 'launch',
        kind: 'internal',
        message:
          error instanceof GitCeilingError
            ? error.message
            : 'CrewKite could not prepare the working directory for this turn.',
      }),
    );
  }
  // A resumed session already holds CrewKite's framing from its first message.
  const text = prior
    ? request.prompt
    : [request.systemContext, request.prompt].filter(Boolean).join('\n\n');
  let message: ReturnType<typeof userMessage>;
  try {
    message = userMessage(text, turnFiles(request), staging);
  } catch (error) {
    if (error instanceof ChangedFile)
      return refuse(
        chatFailure({
          stage: 'prompt',
          kind: 'attachment-rejected',
          message: `The stored file ${clip(error.message, 255)} changed after it was attached, so it was not sent.`,
          nextAction: 'Attach the file again, then send.',
        }),
      );
    if (!(error instanceof UnreadableFile)) throw error;
    return refuse(
      chatFailure({
        stage: 'prompt',
        kind: 'attachment-rejected',
        message: `CrewKite could not read the attached file ${clip(error.message, 255)}.`,
      }),
    );
  }
  let executable: string;
  let build = '';
  let droppedFlags: string[] = [];
  try {
    const client = deps.launch(request);
    build = client.sha256;
    executable = verifiedExecutable(client.executable, client.sha256);
  } catch (error) {
    return refuse(
      chatFailure({
        stage: 'launch',
        kind: 'client-missing',
        message:
          error instanceof ChatClientRefused
            ? error.message
            : 'The Anthropic client is missing or changed since Settings checked it.',
      }),
    );
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    const planned = chatArguments(
      request,
      prior,
      message.folders,
      request.threadTools === false ? null : (deps.threadTools?.(request) ?? null),
      (servers) => {
        const text = JSON.stringify({ mcpServers: servers });
        if (!request.mcp?.servers.length) return text;
        // O_EXCL refuses a file already at the path and O_NOFOLLOW refuses a link there, so the
        // secrets are never written through a path another process placed.
        let handle: number;
        try {
          handle = openSyncNoFollow(
            mcpFile,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
          );
        } catch (error) {
          mcpRefused = true;
          throw error;
        }
        mcpWritten = true;
        try {
          writeSync(handle, text);
        } finally {
          closeSync(handle);
        }
        return mcpFile;
      },
      knownFlags(build),
    );
    droppedFlags = planned.dropped;
    child = (deps.spawn ?? (spawn as Spawn))(executable, planned.argv, {
      cwd: scratch,
      env: environment,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    if (mcpRefused)
      return refuse(
        chatFailure({
          stage: 'launch',
          kind: 'internal',
          message:
            'CrewKite did not start this turn because a file or link already sits where it writes the settings for your MCP servers.',
          nextAction: 'Remove mcp.json from the turn work folder, then send again.',
        }),
      );
    return refuse(
      chatFailure({
        stage: 'launch',
        kind: 'client-missing',
        message: 'The Anthropic client could not be started.',
      }),
    );
  }

  const group = child.pid ?? 0;
  let model = request.selection.model;
  let session: string | null = null;
  let started = false;
  let resultSeen = false;
  let outcome: Outcome | null = null;
  let usageSeen: ChatTurnResult['usage'] = null;
  // Dollars the client priced the run at, in millionths. Null until a result carries one.
  let costMicros: number | null = null;
  // The result frame's usage covers every call in the turn. A turn with no result has none.
  let spentTokens: ChatTurnTokens | null = null;
  let lastCall: number | null = null;
  let apiError: { kind: ChatFailure['kind']; resetsAt: string | null } | null = null;
  let closed = false;
  let settled = false;
  let terminating = false;
  let inputOpen = true;
  let exitCode: number | null = null;
  let stderr = '';
  let pending: Buffer = Buffer.alloc(0);
  let ordinals = 0;
  let streaming: { ordinal: number; items: Item[] } | null = null;
  const messages = new Map<string, { ordinal: number; items: Item[] }>();
  const tools = new Map<string, { path: string | null; done: boolean }>();
  const asks = new Map<string, Ask>();
  // The thread's policy can narrow during the turn. Later asks follow it, and the client's own
  // permission mode follows it too, so an edit asks again once the thread asks before edits.
  let policy = request.permissionPolicy;
  let grants = request.permissionGrants ?? [];
  let mode = permissionMode(policy, request.asksEdits);
  let modeRequests = 0;
  const allowed = new Set<string>();
  const denied = new Set<string>();
  const changed = new Set<string>();
  const noticed = new Set<string>();
  const texts: string[] = [];
  const timers: Array<() => void> = [];
  const subagents = new SubagentTracker(turnId, send);
  // Spawns that run in the background. Their call returns at once, so its result does not
  // finish them; one still running at the end of the turn is stopped.
  const background = new Set<string>();
  let resolveResult!: (value: ChatTurnResult) => void;
  const outcomePromise = new Promise<ChatTurnResult>((resolve) => {
    resolveResult = resolve;
  });

  // A model the API does not know fails on the first request. The line names the model the
  // person picked, which the init frame echoes back unchanged.
  const modelRefusal = (base: Pick<ChatFailure, 'stage' | 'providerMessage' | 'method'>) =>
    chatFailure({
      ...base,
      kind: 'model-unavailable',
      message: `Anthropic does not serve the model ${clip(request.selection.model, 120)} to this account.`,
      nextAction: 'Pick another model or type a different model ID.',
    });
  const decide = (stopReason: Outcome['stopReason'], failure: ChatFailure | null = null) => {
    outcome ??= { stopReason, failure };
  };
  // `trace` marks what the client says about its own settings. The view keeps it in the turn trace.
  const notice = (
    key: string,
    message: string,
    level: 'info' | 'warning' = 'info',
    trace = false,
  ) => {
    if (noticed.has(key)) return;
    noticed.add(key);
    send({ type: 'provider.notice', turnId, level, message, ...(trace ? { trace: true } : {}) });
  };
  // An event CrewKite does not handle goes to the turn's trace and never to the thread. The file
  // appears with the first one.
  const trace = frameTrace(now, TRACE_LIMITS);
  const unknown = (name: string) => {
    trace.open(join(request.work.directory, 'trace.jsonl'));
    trace.write(() => ({ method: name }));
  };
  // One notice per turn for an event CrewKite acts on and could not read.
  const unreadable = (name: string) =>
    notice('unreadable', `The client sent a ${name} event that CrewKite could not read.`);
  const write = (value: unknown) => {
    if (!inputOpen) return;
    try {
      child.stdin.write(`${JSON.stringify(value)}\n`);
    } catch {
      // A closed pipe means the client is going away. Its close event decides the outcome.
    }
  };
  const endInput = () => {
    if (!inputOpen) return;
    inputOpen = false;
    try {
      child.stdin.end();
    } catch {}
  };
  const absent = () => group <= 0 || groupAbsent(group);
  const signal = (value: NodeJS.Signals) => {
    if (group <= 0 || groupAbsent(group)) return;
    try {
      signalGroup(group, value);
    } catch {
      // Only an absent group proves a failed signal needs nothing more.
    }
  };
  // The client may report a path through the scratch directory as given or through its real path.
  let real = scratch;
  try {
    real = realpathSync(scratch);
  } catch {}
  const roots = [...new Set([resolve(scratch), real])];
  /** A path relative to scratch, or null when it leaves through `..` or a link, or lands in .git. */
  const local = (file: string) => {
    if (upFromLink(scratch, file)) return null;
    const full = resolve(scratch, file);
    for (const root of roots) {
      const inside = relative(root, full);
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
      try {
        return scratchPath(scratch, inside).relative;
      } catch {
        return null;
      }
    }
    return null;
  };
  // Paths inside the scratch copy show relative to it. The target is what a person needs to
  // recognize the call: the file, the pattern or the command.
  const describe = (name: string, input: Record<string, unknown>) => {
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const file = text(input.file_path) ?? text(input.notebook_path);
    const inside = file === undefined ? null : local(file);
    const path = inside ?? file;
    const target =
      path ??
      text(input.pattern) ??
      text(input.command) ??
      text(input.path) ??
      text(input.url) ??
      (SUBAGENT_TOOLS.has(name) ? text(input.description) : undefined);
    return {
      kind: toolKinds.get(name) ?? 'other',
      path: path ?? null,
      inside: inside !== null,
      target: target ?? null,
    };
  };

  const complete = (item: Item, text: string) => {
    item.done = true;
    if (item.kind === 'text') {
      item.text = text || item.text;
      if (!item.text) return;
      texts.push(item.text);
      send({ type: 'text.completed', turnId, itemId: item.id, text: clip(item.text, MAX_TEXT) });
      return;
    }
    if (!item.streamed && text)
      send({ type: 'thinking.delta', turnId, itemId: item.id, text: clip(text, MAX_TEXT) });
    item.text = text || item.text;
    send({ type: 'thinking.completed', turnId, itemId: item.id });
  };
  const messageFor = (key: string | undefined) => {
    const name = key ?? `unnamed-${ordinals + 1}`;
    let found = messages.get(name);
    if (!found) {
      found = { ordinal: ++ordinals, items: [] };
      messages.set(name, found);
    }
    return found;
  };
  const titleOf = (name: string, input: Record<string, unknown>) => {
    const { kind, target } = describe(name, input);
    return target ? (kind === 'other' ? `${name} ${target}` : target).replace(/\s+/g, ' ') : name;
  };
  const startTool = (callId: string, name: string, input: Record<string, unknown>) => {
    if (tools.has(callId) || !id.safeParse(callId).success) return;
    const { kind, path } = describe(name, input);
    tools.set(callId, { path: kind === 'edit' ? path : null, done: false });
    const title = titleOf(name, input);
    // shortcut: an input over 64 KiB, such as a whole file for Write, is left off the event.
    // Upgrade: store large inputs as artifacts and reference them.
    const small = Buffer.byteLength(JSON.stringify(input), 'utf8') <= MAX_INPUT_BYTES;
    send({
      type: 'tool.started',
      turnId,
      callId,
      kind,
      title: clip(title, 1024),
      ...(small ? { input } : {}),
    });
    // The subagent starts with the call. Its frames name this call as their parent.
    if (SUBAGENT_TOOLS.has(name) && input.run_in_background === true) background.add(callId);
    if (SUBAGENT_TOOLS.has(name))
      subagents.update(callId, callId, {
        model: typeof input.model === 'string' ? input.model : null,
      });
  };
  /** `by` names an answer the adapter gave on its own. CrewKite's own answers leave it out. */
  const answer = (
    requestId: string,
    ask: Ask,
    choice: string,
    by?: Extract<AgentEvent, { type: 'permission.resolved' }>['answeredBy'],
    reply = 'The user declined this action.',
  ) => {
    const allow = choice === 'allow-once' || choice === 'allow-thread';
    if (choice === 'allow-thread') allowed.add(ask.toolName);
    if (!allow && ask.callId) denied.add(ask.callId);
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: allow
          ? { behavior: 'allow', updatedInput: ask.input }
          : { behavior: 'deny', message: reply },
      },
    });
    send({
      type: 'permission.resolved',
      turnId,
      requestId,
      choice: allow ? choice : 'deny',
      ...(by ? { answeredBy: by } : {}),
    });
  };

  const onInit = (value: unknown) => {
    const parsed = init.safeParse(value);
    if (!parsed.success) return unreadable('system/init');
    // The client reports where it found an API key before its first request, and none for a
    // subscription sign-in. That is the mode the turn would bill in. It has to be the mode the
    // person chose, so a mismatch stops the turn here, before anything was sent, and the work can
    // move to another provider. A value it does not know goes to the trace.
    const key = parsed.data.apiKeySource;
    const observed: BillingMode | null =
      key !== undefined && API_KEY_SOURCES.has(key)
        ? 'api'
        : key === 'none'
          ? 'subscription'
          : null;
    const chosen: BillingMode = request.connection?.billingMode ?? 'subscription';
    if (request.connection)
      deps.onAccountMode?.({
        connectionId: request.connection.connectionId,
        mode: observed,
        proofGeneration: request.connection.proofGeneration,
      });
    if (key !== undefined && key !== 'none' && observed === null)
      unknown(`system/init apiKeySource ${clip(key, 40)}`);
    // A subscription turn with no named source stays as before. A connection turn needs the proof.
    const mismatch = observed === null ? request.connection !== undefined : observed !== chosen;
    if (mismatch) {
      decide(
        'error',
        chatFailure({
          stage: 'session',
          kind: 'signed-out',
          message:
            chosen === 'api'
              ? 'The Anthropic client is not signed in with an API account for this connection, so CrewKite stopped the turn before it sent anything.'
              : 'The Anthropic client would bill an API key, so CrewKite stopped the turn before it sent anything.',
          providerMessage: null,
          method: 'system/init',
          nextAction:
            chosen === 'api'
              ? 'Run the sign-in line for this connection in your own terminal, then check the connection.'
              : request.connection
                ? 'Run the sign-in line for this account in your terminal, then check the account.'
                : 'Remove the API key from Claude Code settings, run claude auth login with your Claude subscription account, then check the Anthropic sign-in in Settings.',
        }),
      );
      endInput();
      signal('SIGTERM');
      return;
    }
    session = parsed.data.session_id;
    if (parsed.data.model) model = parsed.data.model;
    if (parsed.data.capabilities?.length && build)
      recordClient('anthropic', { build, capabilities: parsed.data.capabilities });
    if (started) return;
    started = true;
    // The badge names the level the turn runs at. The client's own report wins, since it covers
    // its default and any cap. Without one, a level chatArguments did not pass runs at default.
    const { effort } = request.selection;
    send({
      type: 'turn.started',
      turnId,
      family: 'anthropic',
      model,
      effort:
        parsed.data.effort === undefined
          ? effort === 'minimal'
            ? 'default'
            : effort
          : (parsed.data.effort ?? 'default'),
      role: request.role,
    });
    if (droppedFlags.length)
      notice(
        'flags',
        `This build of the client does not list ${droppedFlags.join(', ')}, so the turn ran without ${droppedFlags.length === 1 ? 'it' : 'them'}.`,
        'info',
        true,
      );
    if (request.selection.effort === 'minimal')
      notice(
        'effort',
        'The client has no minimal effort level, so this turn runs at its default.',
        'info',
        true,
      );
  };
  const onStream = (value: unknown) => {
    const parsed = streamEvent.safeParse(value);
    if (!parsed.success) return unreadable('stream_event');
    const event = parsed.data.event;
    const item = event.index === undefined ? undefined : streaming?.items[event.index];
    switch (event.type) {
      case 'message_start':
        streaming = messageFor(event.message?.id);
        return;
      case 'content_block_start': {
        const content = event.content_block;
        if (!streaming || event.index === undefined || !content) return;
        streaming.items[event.index] = {
          id: `m${streaming.ordinal}-${event.index}`,
          kind: content.type,
          text: '',
          done: false,
          streamed: true,
          ...(content.type === 'tool_use' && content.id && content.name
            ? { tool: { id: content.id, name: content.name, json: '' } }
            : {}),
        };
        return;
      }
      case 'content_block_delta': {
        const delta = event.delta;
        if (!item || item.done || !delta) return;
        if (delta.type === 'text_delta' && item.kind === 'text' && delta.text) {
          item.text += delta.text;
          send({ type: 'text.delta', turnId, itemId: item.id, text: clip(delta.text, MAX_TEXT) });
        } else if (delta.type === 'thinking_delta' && item.kind === 'thinking' && delta.thinking) {
          item.text += delta.thinking;
          send({
            type: 'thinking.delta',
            turnId,
            itemId: item.id,
            text: clip(delta.thinking, MAX_TEXT),
          });
        } else if (delta.type === 'input_json_delta' && item.tool && delta.partial_json)
          item.tool.json += delta.partial_json;
        return;
      }
      case 'content_block_stop':
        if (item?.tool) startTool(item.tool.id, item.tool.name, parseInput(item.tool.json));
        return;
      case 'message_delta':
      case 'message_stop':
      case 'ping':
        return;
      default:
        return unknown(`stream_event/${label(event.type)}`);
    }
  };
  const onAssistant = (value: unknown) => {
    const parsed = assistant.safeParse(value);
    if (!parsed.success) return unreadable('assistant');
    const data = parsed.data;
    if (data.message.usage) lastCall = total(data.message.usage);
    if (data.error === 'rate_limit' || data.api_error === 'usage_limit_reached')
      apiError = {
        kind: 'usage-limit',
        resetsAt: unixTime(data.api_error_params?.rate_limit_info?.resetsAt) ?? null,
      };
    else if (data.error === 'authentication_failed' || data.error === 'oauth_org_not_allowed')
      apiError = { kind: 'signed-out', resetsAt: null };
    else if (data.error === 'model_not_found' || data.api_error_status === 404)
      apiError = { kind: 'model-unavailable', resetsAt: null };
    // A turn without file blocks gets the same answer for other reasons, such as a prompt over
    // the context window, so only a turn that sent blocks names the files.
    else if (message.native && (data.error === 'invalid_request' || data.api_error_status === 400))
      apiError = { kind: 'attachment-rejected', resetsAt: null };
    // A streamed message arrives again as one assistant frame per content block. Match each
    // block to the first open streamed item of its kind, and treat a block whose text an item
    // already completed with as a repeat.
    const target = messageFor(data.message.id);
    for (const raw of data.message.content) {
      const parsedBlock = block.safeParse(raw);
      if (!parsedBlock.success) continue;
      const content = parsedBlock.data;
      if (content.type === 'tool_use') {
        if (content.id && content.name) startTool(content.id, content.name, record(content.input));
        continue;
      }
      if (content.type !== 'text' && content.type !== 'thinking') continue;
      const text = (content.type === 'text' ? content.text : content.thinking) ?? '';
      let item = target.items.find((entry) => entry?.kind === content.type && !entry.done);
      if (!item) {
        if (target.items.some((entry) => entry?.kind === content.type && entry.text === text))
          continue;
        item = {
          id: `m${target.ordinal}-${target.items.length}`,
          kind: content.type,
          text: '',
          done: false,
          streamed: false,
        };
        target.items.push(item);
      }
      complete(item, text);
    }
  };
  const onUser = (value: unknown) => {
    const parsed = user.safeParse(value);
    if (!parsed.success) return unreadable('user');
    const content = parsed.data.message.content;
    if (typeof content === 'string') return;
    for (const raw of content) {
      const parsedBlock = block.safeParse(raw);
      if (!parsedBlock.success || parsedBlock.data.type !== 'tool_result') continue;
      const { tool_use_id: callId, content: output, is_error: failed } = parsedBlock.data;
      // A subagent finishes when its parent call's result arrives.
      if (callId && !background.has(callId) && subagents.parentOf(callId) === callId)
        subagents.settle(callId, failed ? 'failed' : 'done');
      const tool = callId ? tools.get(callId) : undefined;
      if (!callId || !tool || tool.done) continue;
      tool.done = true;
      const text =
        typeof output === 'string'
          ? output
          : Array.isArray(output)
            ? output
                .map((part) => record(part))
                .filter((part) => part.type === 'text' && typeof part.text === 'string')
                .map((part) => part.text)
                .join('\n')
            : '';
      if (text) {
        const bytes = Buffer.from(text, 'utf8');
        const truncated = bytes.length > MAX_TEXT;
        send({
          type: 'tool.output',
          turnId,
          callId,
          chunk: truncated ? bytes.subarray(0, MAX_TEXT).toString('utf8') : text,
          ...(truncated ? { truncated } : {}),
        });
      }
      const status = denied.has(callId) ? 'denied' : failed ? 'error' : 'ok';
      if (status === 'ok' && tool.path) changed.add(tool.path);
      send({ type: 'tool.completed', turnId, callId, status });
    }
  };
  const onControl = (value: unknown) => {
    const parsed = control.safeParse(value);
    if (!parsed.success) return unreadable('control_request');
    const { request_id: requestId, request: ask } = parsed.data;
    if (ask.subtype !== 'can_use_tool') {
      // The client waits for an answer to every control request, so refuse the ones CrewKite
      // does not serve.
      write({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: 'Unsupported request.' },
      });
      unknown(`control_request/${label(ask.subtype)}`);
      // A request CrewKite cannot answer is a release it has not read. The turn stops in the
      // client's words, so nothing looks finished that was never served.
      decide(
        'error',
        chatFailure({
          stage: 'stream',
          kind: 'protocol',
          method: `control_request/${label(ask.subtype)}`,
          message: `The client sent a request CrewKite does not know (control_request/${label(ask.subtype)}). The turn stopped. Check for a CrewKite update.`,
          providerMessage: clip(ask.message ?? ask.description ?? ask.prompt ?? '', 4096) || null,
        }),
      );
      return terminate();
    }
    const toolName = ask.tool_name ?? ask.toolName ?? 'tool';
    const input = ask.input ?? {};
    const callId = ask.tool_use_id ?? ask.toolUseId ?? null;
    const { kind, path, target, inside } = describe(toolName, input);
    const question =
      kind === 'command' && target
        ? `Run ${target}?`
        : kind === 'edit' && target
          ? `Change ${target}?`
          : target
            ? `Allow ${toolName} on ${target}?`
            : `Allow ${toolName}?`;
    const entry = { toolName, input, callId };
    // Thread grant: a kind the person allowed for the whole thread is answered without asking.
    // For an edit the grant covers the scratch copy only, so a file outside it is asked about.
    // `other` spans every tool CrewKite cannot name, from web fetches to MCP tools, so no grant
    // covers it. An allow for this thread given in this turn names the one tool.
    const granted =
      (kind !== 'edit' || inside) &&
      (allowed.has(toolName) || (kind !== 'other' && grants.includes(kind)));
    // A tool of the person's own MCP server follows the policy the controller cut to the thread's
    // ceiling. Allow-all and the kind grants say nothing about it, and a tool of any server this
    // turn did not attach asks.
    const mcp = mcpToolAnswer(request.mcp, toolName);
    // Review and advice turns read only. Those three tools never ask, so any ask is declined.
    // Edits land only in the scratch copy, so allow-all sends an edit outside it to the person.
    const [automatic, by] = request.readOnly
      ? (['deny', 'read-only'] as const)
      : mcp !== null
        ? mcp === 'allow'
          ? (['allow-once', 'policy'] as const)
          : allowed.has(toolName)
            ? (['allow-thread', 'thread-grant'] as const)
            : [null, undefined]
        : (policy === 'allow-all' && (kind !== 'edit' || inside)) ||
            // The client asks only because CrewKite told it to. What accept-edits mode would have
            // asked about stays a question.
            (request.asksEdits &&
              policy === 'allow-edits' &&
              kind === 'edit' &&
              inside &&
              !protectedPath(path ?? ''))
          ? (['allow-once', 'policy'] as const)
          : granted
            ? (['allow-thread', 'thread-grant'] as const)
            : [null, undefined];
    // The ask is open before the event goes out, so an answer given from inside the
    // controller's event handler still finds it.
    if (!automatic) asks.set(requestId, entry);
    send({
      type: 'permission.requested',
      turnId,
      requestId,
      callId,
      question: clip(question, 4096),
      // The input came from JSON.parse, so it serializes again without throwing.
      detail: clip(JSON.stringify(input, null, 2), 16_384),
      options,
      kind,
      // An edit grant covers the scratch copy only, so the card says why this one asks.
      ...(!automatic && kind === 'edit' && !inside && grants.includes('edit')
        ? { reason: 'Asked because the file is outside the scratch copy.' }
        : {}),
    });
    if (automatic) answer(requestId, entry, automatic, by);
  };
  const onCancel = (value: unknown) => {
    const parsed = cancel.safeParse(value);
    if (!parsed.success || !asks.delete(parsed.data.request_id)) return;
    send({
      type: 'permission.resolved',
      turnId,
      requestId: parsed.data.request_id,
      choice: 'cancelled',
    });
  };
  const account =
    request.connection?.billingMode === 'api'
      ? 'The Anthropic API connection'
      : accountName('Anthropic', request.connection ? 2 : 1);
  const latest = new Map<string, ChatCatalogEntry['remaining'][number]>();
  const onRateLimit = (name: string, value: unknown) => {
    const parsed = rateLimit.safeParse(value);
    const info = parsed.success
      ? (parsed.data.rate_limit_info ?? parsed.data.rateLimitInfo)
      : undefined;
    if (!info) return unreadable(name);
    const windows = turnWindows(info);
    if (windows.length) {
      const at = now();
      const receivedAt = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
      for (const w of windows) {
        if (latest.size >= 64 && !latest.has(w.windowId)) continue;
        latest.set(w.windowId, {
          windowId: w.windowId,
          label: w.windowId,
          percent: w.remaining.value,
          resetsAt: w.resetsAt,
          observedAt: receivedAt,
        });
      }
      try {
        deps.onUsage?.(
          {
            source: 'turn-rate-limit',
            status: 'reported',
            receivedAt,
            observedAt: null,
            freshness: 'unknown',
            windows,
            extraUsage: null,
            model: null,
            modelTurns: 0,
            qualified: false,
          },
          request.connection,
        );
      } catch {
        // Usage is advisory. A failing sink leaves the turn as it was.
      }
    }
    if (info.isUsingOverage === true || info.overageInUse === true)
      notice('overage', `This turn is using paid extra usage on ${account}.`, 'warning');
    if (info.status === 'allowed_warning')
      notice('limit-warning', `${account} reported an early usage warning.`, 'warning', true);
    if (info.status !== 'rejected') return;
    notice('limit-reached', `${account} reached its usage limit.`, 'warning');
    decide(
      'limit',
      chatFailure({
        stage: 'stream',
        kind: 'usage-limit',
        message: `${account} reached its usage limit.`,
        method: name,
        resetsAt: unixTime(info.resetsAt),
      }),
    );
    terminate();
  };
  const onResult = (value: unknown) => {
    resultSeen = true;
    const parsed = result.safeParse(value);
    if (!parsed.success) {
      decide(
        'error',
        chatFailure({
          stage: 'finish',
          kind: 'protocol',
          message: 'The client finished the turn with a result CrewKite could not read.',
          method: 'result',
        }),
      );
    } else {
      const data = parsed.data;
      const reported = sessionId.safeParse(data.session_id);
      if (reported.success) session ??= reported.data;
      if (data.total_cost_usd != null) costMicros = Math.round(data.total_cost_usd * 1_000_000);
      if (data.usage?.input_tokens != null && data.usage.output_tokens != null)
        spentTokens = {
          input: data.usage.input_tokens,
          output: data.usage.output_tokens,
          cacheRead: data.usage.cache_read_input_tokens ?? null,
          cacheWrite: data.usage.cache_creation_input_tokens ?? null,
        };
      const windows = Object.values(data.modelUsage ?? {});
      const capacity =
        data.modelUsage?.[model]?.contextWindow ??
        windows.find((entry) => entry.contextWindow)?.contextWindow ??
        null;
      // The last API call's usage is what the context holds. The result's usage sums every
      // call in the turn and stands in only when no call reported its own.
      const used = lastCall ?? (data.usage ? total(data.usage) : null);
      if (used !== null) {
        usageSeen = { usedTokens: used, capacityTokens: capacity };
        if (capacity !== null)
          send({ type: 'usage.context', turnId, usedTokens: used, capacityTokens: capacity });
      }
      if (data.subtype === 'success' && data.is_error !== true) {
        // A single reply can cross both thresholds. Show only the final balance.
        if (!noticed.has('overage') && request.allowanceNotice) {
          try {
            const low = request.allowanceNotice(model, [...latest.values()]);
            if (low) notice('allowance', low.message, low.level);
          } catch {
            // An unavailable reading or notice receipt cannot undo a completed turn.
          }
        }
        decide('done');
      } else {
        const errors = (data.errors ?? []).filter((entry) => typeof entry === 'string');
        const text = [data.result, ...errors].filter(Boolean).join('\n');
        const base = {
          stage: 'stream' as const,
          providerMessage: clip(text, 16_384) || null,
          method: `result/${label(data.subtype)}`,
        };
        // A subtype the client does not document is a release CrewKite has not read. Its text
        // decides nothing, so a line in it that mentions a limit never moves the work elsewhere.
        if (!RESULT_SUBTYPES.has(data.subtype ?? ''))
          decide(
            'error',
            chatFailure({
              ...base,
              stage: 'finish',
              kind: 'completion-unknown',
              message: `The client ended the turn with a result CrewKite does not know (${base.method}). Check for a CrewKite update.`,
            }),
          );
        else if (THROTTLED.test(text))
          decide(
            'error',
            chatFailure({
              ...base,
              kind: 'protocol',
              message: `${account} is slowing requests for a moment. This is not a usage limit.`,
              nextAction: 'Send again in a few minutes.',
            }),
          );
        else if (
          apiError?.kind === 'usage-limit' ||
          data.api_error === 'usage_limit_reached' ||
          USAGE_LIMIT.test(text)
        )
          decide(
            'limit',
            chatFailure({
              ...base,
              kind: 'usage-limit',
              message: `${account} reached its usage limit.`,
              // An older client message ends with `|<unix seconds>` for the reset.
              resetsAt: apiError?.resetsAt ?? unixTime(Number(/\|(\d{9,12})\b/.exec(text)?.[1])),
            }),
          );
        else if (apiError?.kind === 'attachment-rejected')
          decide(
            'error',
            chatFailure({
              ...base,
              kind: 'attachment-rejected',
              message: 'The Anthropic API refused the attached files.',
            }),
          );
        else if (apiError?.kind === 'signed-out' || SIGNED_OUT.test(text))
          decide(
            'error',
            chatFailure({
              ...base,
              kind: 'signed-out',
              message: 'The Anthropic client is not signed in.',
            }),
          );
        else if (
          apiError?.kind === 'model-unavailable' ||
          data.api_error_status === 404 ||
          UNRECOGNIZED_MODEL.test(stderr)
        )
          decide('error', modelRefusal(base));
        else
          decide(
            'error',
            // The turn limit is a known step limit, so the work stopped partway.
            chatFailure({
              ...base,
              kind: data.subtype === 'error_max_turns' ? 'incomplete' : 'protocol',
              message:
                data.subtype === 'error_max_turns'
                  ? 'The client reached its turn limit before it finished.'
                  : 'The client reported an error and ended the turn.',
            }),
          );
      }
    }
    endInput();
    timers.push(schedule(terminate, RESULT_GRACE_MS));
  };

  // A frame from a subagent. It counts under its parent call and its tool calls become the
  // subagent's latest action. Its text and its tool cards never reach the reply. Its permission
  // asks arrive as control requests, which carry no parent and take the usual path.
  const onNested = (parent: string, type: string, value: unknown) => {
    if (!id.safeParse(parent).success) return;
    if (type !== 'assistant') return subagents.update(parent, parent);
    const parsed = nestedAssistant.safeParse(value);
    if (!parsed.success) return subagents.update(parent, parent);
    let action: string | null = null;
    for (const raw of parsed.data.message.content) {
      const content = block.safeParse(raw);
      if (content.success && content.data.type === 'tool_use' && content.data.name)
        action = titleOf(content.data.name, record(content.data.input));
    }
    subagents.update(parent, parent, {
      ...(action ? { action } : {}),
      ...(parsed.data.message.model && MODEL.test(parsed.data.message.model)
        ? { model: parsed.data.message.model }
        : {}),
    });
  };

  const handleLine = (line: string) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return notice('unreadable', 'The client wrote a line that is not JSON. CrewKite skipped it.');
    }
    const head = frame.safeParse(value);
    if (!head.success) return unknown('unnamed');
    const { type, subtype } = head.data;
    // Subagent frames carry the parent's tool call ID.
    const parent = head.data.parent_tool_use_id;
    if (
      typeof parent === 'string' &&
      (type === 'stream_event' || type === 'assistant' || type === 'user')
    )
      return onNested(parent, type, value);
    switch (type) {
      case 'system':
        if (subtype === 'init') return onInit(value);
        // Status, command list and thinking token updates arrive in every turn and would fill
        // the trace.
        if (QUIET_SYSTEM.has(subtype ?? '')) return;
        return unknown(`system/${label(subtype)}`);
      case 'stream_event':
        return onStream(value);
      case 'assistant':
        return onAssistant(value);
      case 'user':
        return onUser(value);
      case 'control_request':
        return onControl(value);
      case 'control_cancel_request':
        return onCancel(value);
      // The client's answer to a permission mode change. Nothing waits on it.
      case 'control_response':
        return;
      case 'rate_limit_event':
      case 'rate_limit':
        return onRateLimit(type, value);
      case 'result':
        return onResult(value);
      case 'keep_alive':
        return;
      default:
        return unknown(label(type));
    }
  };

  const settle = () => {
    if (settled) return;
    settled = true;
    for (const cancelTimer of timers) cancelTimer();
    trace.close();
    unstage();
    // Items cut off by a stop or an exit still close, so the thread shows what arrived.
    for (const message of messages.values())
      for (const item of message.items)
        if (item && !item.done && item.text && (item.kind === 'text' || item.kind === 'thinking'))
          complete(item, item.text);
    // A subagent whose parent call got no result did not finish.
    subagents.close('stopped');
    const signedOut = SIGNED_OUT.test(stderr);
    const { stopReason, failure }: Outcome = outcome ?? {
      stopReason: 'error',
      failure: UNRECOGNIZED_MODEL.test(stderr)
        ? modelRefusal({ stage: 'session' as const, providerMessage: null, method: null })
        : chatFailure({
            stage: started ? 'stream' : 'session',
            kind: signedOut ? 'signed-out' : 'client-exit',
            message: signedOut
              ? 'The Anthropic client is not signed in.'
              : 'The Anthropic client exited before it finished the turn.',
            providerMessage:
              stderr
                .split('\n')
                .filter((line) => line.trim())
                .at(-1)
                ?.trim() ?? null,
            code: exitCode,
          }),
    };
    send({ type: 'turn.completed', turnId, stopReason, failure });
    const at = now();
    resolveResult({
      stopReason,
      failure,
      assistantText: texts.join('\n\n'),
      // A refused model leaves no session to resume, since the next try may name another model.
      session:
        session && failure?.kind !== 'model-unavailable'
          ? {
              family: 'anthropic',
              sessionId: session,
              model,
              updatedAt: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(),
            }
          : request.session?.family === 'anthropic'
            ? request.session
            : null,
      usage: usageSeen,
      changedPaths: [...changed],
      ...(spentTokens ? { tokens: spentTokens } : {}),
      // Only a connection that bills per token has a spend, and only the client's own figure counts.
      ...(request.connection?.billingMode === 'api' && costMicros !== null
        ? {
            spend: {
              reported: { amountMicros: costMicros, currency: 'USD' as const },
              estimated: null,
              unreportedTurns: 0,
            },
          }
        : {}),
    });
  };
  // Close input, interrupt, then escalate. armOwnedCleanup sends SIGKILL at one second and
  // settles once the group is gone, as every other owned native process does.
  function terminate() {
    if (settled || terminating) return;
    terminating = true;
    endInput();
    if (closed && absent()) return settle();
    signal('SIGINT');
    timers.push(schedule(() => signal('SIGTERM'), TERM_MS));
    armOwnedCleanup(
      {
        schedule,
        now: () => performance.now(),
        remaining: () => CLEANUP_MS,
        timers,
        signal,
        absent,
        closed: () => closed,
        finished: () => settled,
        settle,
      },
      CLEANUP_MS,
    );
  }

  child.on('error', () => {
    decide(
      'error',
      chatFailure({
        stage: 'launch',
        kind: 'client-missing',
        message: 'The Anthropic client could not be started.',
      }),
    );
    if (group > 0) return terminate();
    closed = true;
    settle();
  });
  child.stdin.on('error', () => {
    inputOpen = false;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR);
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (settled) return;
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10, start)) {
      const line = pending.subarray(start, end).toString('utf8');
      start = end + 1;
      // After the result, a stop or a limit, the turn is decided and later frames change nothing.
      if (line.trim() && !resultSeen && !terminating) handleLine(line);
    }
    pending = pending.subarray(start);
    if (pending.length > MAX_LINE_BYTES) {
      pending = Buffer.alloc(0);
      decide(
        'error',
        chatFailure({
          stage: 'stream',
          kind: 'protocol',
          message: 'The client sent a frame larger than CrewKite accepts.',
        }),
      );
      terminate();
    }
  });
  child.once('close', (code: number | null) => {
    closed = true;
    exitCode = code;
    inputOpen = false;
    if (absent()) settle();
    else terminate();
  });
  if (Number.isFinite(request.deadlineMs))
    timers.push(
      schedule(
        () => {
          decide(
            'error',
            chatFailure({
              stage: 'stream',
              kind: 'timeout',
              message: 'The turn ran past its time limit.',
            }),
          );
          terminate();
        },
        Math.max(0, Math.min(request.deadlineMs, 2_147_483_647)),
      ),
    );

  write({ type: 'user', message: { role: 'user', content: message.content } });

  return {
    respondPermission(requestId, choice, reply) {
      const ask = asks.get(requestId);
      if (!ask || settled || terminating) return;
      asks.delete(requestId);
      answer(requestId, ask, choice, undefined, reply);
    },
    stop() {
      if (settled) return;
      decide(
        'stopped',
        chatFailure({ stage: 'stream', kind: 'stopped', message: 'The turn was stopped.' }),
      );
      terminate();
    },
    setPermissionPolicy(next, nextGrants) {
      policy = next;
      grants = nextGrants;
      const wanted = permissionMode(next, request.asksEdits);
      if (wanted === mode || settled || terminating) return;
      mode = wanted;
      write({
        type: 'control_request',
        request_id: `crewkite-mode-${++modeRequests}`,
        request: { subtype: 'set_permission_mode', mode },
      });
    },
    groups: group > 0 ? [group] : [],
    result: outcomePromise,
  };
}
