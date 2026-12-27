// Native frames this adapter assumes, one JSON object per line, checked against Codex 0.163.0 by
// scripts/protocol-check.mjs and the sign-in-free probes it runs.
//
// Launch: `-c` settings, then `app-server --listen stdio://`, with no --strict-config. Every
// turn that edits launches with `approval_policy="on-request"` and `sandbox_mode="workspace-write"`.
// The client's config loader refuses "untrusted" and the app-server exits before it answers
// initialize. The thread's own policy goes in approvalPolicy below: "untrusted" for the ask and
// allow-edits policies, "on-request" for allow-all. Under untrusted the client asks before every
// file change and every command outside its own read-only list. A read-only turn launches with
// "never" and no sandbox mode, and its thread runs under the crewkite-read permission profile.
//
// Client to server, ids counted from 1 per process:
//   {"id":1,"method":"initialize","params":{"clientInfo":{"name":"crewkite","title":"CrewKite","version":"0.1.0"},"capabilities":{"experimentalApi":false,"explicitGatewayOauth":true}}}
//   {"method":"initialized"}
//   {"id":2,"method":"account/read","params":{"refreshToken":false}}
//   {"id":3,"method":"account/rateLimits/read","params":{"supportsLunaReserve":false,"excludeResetCreditDetails":true}},
//     with no params before 0.154.0
//   {"id":4,"method":"config/read","params":{"includeLayers":false,"cwd":SCRATCH}}; the reply
//     confirms approval_policy, sandbox_mode, web_search, features.plugins and that the copy is
//     untrusted, and its config.mcp_servers names each configured server
//   {"id":5,"method":"thread/start","params":{"model":M,"modelProvider":"openai","cwd":SCRATCH,"approvalPolicy":"untrusted"|"on-request"|"never","approvalsReviewer":"user","sandbox":"workspace-write","serviceTier":"default","developerInstructions":CONTEXT,"ephemeral":B}},
//     where CONTEXT is CrewKite's framing for the turn, so TEXT below starts with the person's message
//     where B is false only for a thread the controller resumes later (a writer outside a plan slice)
//     with the thread tools also "config":{"mcp_servers.NAME.enabled":false for each other server,
//     "mcp_servers.crewkite":{"command","args","enabled":true,"default_tools_approval_mode":"approve"}}
//     on a read-only turn no sandbox, and "config" also holds {"default_permissions":"crewkite-read",
//     "permissions":{"crewkite-read":{"filesystem":{":minimal":"read",SCRATCH:"read",FOLDER:"read"}}}}
//     with each attached file's FOLDER; before 0.133.0 "sandbox":"read-only" and no profile
//   {"id":5,"method":"thread/resume","params":{"threadId":T, same settings and config without ephemeral,"excludeTurns":true}},
//     excludeTurns from 0.151.0
//   {"id":5,"method":"model/list","params":{"limit":100,"includeHidden":true}}, before the thread
//     only when the turn carries an image or audio file
//   {"id":6,"method":"turn/start","params":{"threadId":T,"input":[{"type":"text","text":TEXT}],"effort":E}}, effort left out for default,
//     on a read-only thread that did not prove the profile also "sandboxPolicy":{"type":"readOnly",
//     "networkAccess":false},"approvalPolicy":"untrusted"
//     with {"type":"localImage","path":P} or {"type":"localAudio","path":P} before the text for each such file
//   {"id":R,"result":{"decision":"accept"|"acceptForSession"|"decline"}}, the answer to approval request R
//   {"id":R,"result":{"permissions":GRANTED,"scope":"turn"}}, the answer to a permissions request,
//     GRANTED being the access it asked for or {}
//   {"id":R,"error":{"code":-32601,"message":S}}, the answer to any other server request
//   {"id":N,"method":"turn/interrupt","params":{"threadId":T,"turnId":U}}
//
// A request refused with -32600 or -32602 over a field CrewKite can drop (thread/start ephemeral
// and serviceTier, thread/resume excludeTurns and serviceTier, turn/start effort) goes again once
// without it. Persistent requires both the requested model and the effort.
//
// Server to client:
//   {"id":n,"result":...} or {"id":n,"error":{"code":C,"message":S}}
//   account/read result {"account":{"type":"chatgpt"}|null}
//   account/rateLimits/read result {"ordinaryUsageAllowed":B,"rateLimits":{"limitId","primary":{"usedPercent","windowDurationMins","resetsAt"}}}
//   model/list result {"data":[{"model","inputModalities":["text","image","audio"],...}],"nextCursor"}
//   thread/start and thread/resume result {"thread":{"id":T},"reasoningEffort":E,
//     "activePermissionProfile":{"id":P},"sandbox":{"type":S}}, the effort a turn that sends none
//     runs at and, for a read-only thread, the profile and sandbox it got; turn/start result
//     {"turn":{"id":U}}
//   a refused shape {"code":-32600,"message":"Invalid request: readOnly.access is no longer supported; use permissionProfile for restricted reads"}
//   {"id":R,"method":"item/permissions/requestApproval","params":{"threadId","turnId","itemId","cwd","reason","permissions":{"fileSystem","network"},"startedAtMs"}}
//   {"id":R,"method":"item/commandExecution/requestApproval","params":{"threadId","turnId","itemId","reason","command","cwd"}},
//     or for a network access prompt {"threadId","turnId","itemId","reason","networkApprovalContext":{"host","protocol"}}
//     with no command and no cwd
//   {"id":R,"method":"item/fileChange/requestApproval","params":{"threadId","turnId","itemId","reason","grantRoot"}},
//     always after item/started for the same fileChange item, which carries the paths
//   turn/started {"threadId","turn":{"id"}}
//   item/started and item/completed {"threadId","turnId","item":{"id","type",...}} where type is
//     agentMessage {"text"}, reasoning {"summary":[...]}, commandExecution {"command","cwd","status",
//     "exitCode","aggregatedOutput"}, fileChange {"changes":[{"path","kind":{"type","move_path"}}],
//     "status"} where move_path is snake case and set only for a rename, mcpToolCall
//     {"server","tool","status"} or webSearch {"query"}
//   item/agentMessage/delta, item/reasoning/summaryTextDelta, item/reasoning/textDelta,
//     item/commandExecution/outputDelta {"threadId","turnId","itemId","delta"}
//   item/reasoning/summaryPartAdded {"itemId","summaryIndex"}
//   thread/tokenUsage/updated {"tokenUsage":{"last":{"totalTokens"},"modelContextWindow"}}
//   account/rateLimits/updated {"rateLimits":{"limitId","primary":{...},"secondary":{...}}}
//   warning {"message"}; deprecationNotice and configWarning {"summary","details"}
//   error {"error":{"message","codexErrorInfo"},"willRetry"}
//   turn/completed {"threadId","turn":{"id","status":"completed"|"interrupted"|"failed","error"}}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { assertMode } from '@crewkite/client/path-mode';
import {
  type AgentEvent,
  AgentEventSchema,
  type ChatEffort,
  type ChatPermissionPolicy,
  type ChatSession,
  type ChatToolKind,
} from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import { turnNotesBlock } from '../../chat/prompt.ts';
import { ThreadToolsBroker } from '../../chat/thread-tools/broker.ts';
import { fixtureReader } from '../../chat/thread-tools/fixture.ts';
import { startTimingLog } from '../../diagnostics/timing.ts';
import { spawnCheckChild as spawn } from '../../host/check-ownership.ts';
import { defaultSchedule, groupAbsent, type Schedule } from '../../host/worker.ts';
import { findClient } from '../client-versions.ts';
import { type OpenAiChatDeps, openAiChatAdapter } from './chat.ts';
import type { OpenAiUsage } from './discovery.ts';

// A scripted app-server. It logs every line it reads, answers the metadata requests, and plays
// one scenario after turn/start.
const peer = String.raw`
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const [scenario, frames, detail] = process.argv.slice(2);
const given = JSON.parse(detail ?? 'null') ?? {};
// A client that rejects its configuration says so on stderr and exits before it reads a line.
if (scenario === 'crash')
  process.stderr.write('\u001b[2mstarting\u001b[0m\n\nError: invalid configuration\n', () => process.exit(1));
// Paths in a scenario are relative to the scratch copy, which is this process's cwd. They stay
// unnormalized so the adapter has to resolve the '..' itself.
const here = (path) => process.cwd() + '/' + path;
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const running = { id: 'turn-1', status: 'inProgress', items: [], error: null };
let threadId = 'thread-1';
const ids = () => ({ threadId, turnId: 'turn-1' });
const replies = {
  initialize: { userAgent: 'fixture', platformFamily: 'unix', platformOs: 'fixture' },
  'account/read': { account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true },
  'account/rateLimits/read': {
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: 'codex', primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1793000000 }, secondary: null },
  },
};
const message = (id, text) => ({ id, type: 'agentMessage', text });
const done = (status = 'completed', error = null) => ['turn/completed', { threadId, turn: { ...running, status, error } }];
const command = { id: 'command-1', type: 'commandExecution', command: 'pnpm test', cwd: '/scratch', status: 'inProgress', aggregatedOutput: null, exitCode: null };
const limit = { message: "You've hit your usage limit. Try again later.", codexErrorInfo: 'usageLimitExceeded' };
const scripts = {
  stream: () => [
    ['turn/started', { threadId, turn: running }],
    ['item/started', { ...ids(), item: { id: 'reasoning-1', type: 'reasoning', summary: [], content: [] } }],
    ['item/reasoning/summaryTextDelta', { ...ids(), itemId: 'reasoning-1', summaryIndex: 0, delta: 'Reading ' }],
    ['item/reasoning/summaryTextDelta', { ...ids(), itemId: 'reasoning-1', summaryIndex: 0, delta: 'the tests.' }],
    ['item/completed', { ...ids(), item: { id: 'reasoning-1', type: 'reasoning', summary: ['Reading the tests.'], content: [] } }],
    ['item/started', { ...ids(), item: message('message-1', '') }],
    ['item/agentMessage/delta', { ...ids(), itemId: 'message-1', delta: 'Two ' }],
    ['item/agentMessage/delta', { ...ids(), itemId: 'message-1', delta: 'files.' }],
    ['item/completed', { ...ids(), item: message('message-1', 'Two files.') }],
    ['thread/tokenUsage/updated', { ...ids(), tokenUsage: { total: { totalTokens: 900 }, last: { totalTokens: 300 }, modelContextWindow: 400000 } }],
    done(),
  ],
  approval: () => [
    ['item/started', { ...ids(), item: command }],
    // A network access prompt names the host and leaves out the command and its cwd.
    { id: 0, method: 'item/commandExecution/requestApproval', params: { ...ids(), itemId: 'command-1', reason: 'Runs the test suite.', ...(given.network ? { networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' } } : { command: 'pnpm test', ...(given.cwd ? { cwd: here(given.cwd) } : {}) }) } },
  ],
  edit: () => [
    ['item/started', { ...ids(), item: { id: 'change-1', type: 'fileChange', changes: [{ path: here(given.path), kind: given.movePath ? { type: 'update', move_path: here(given.movePath) } : { type: given.delete ? 'delete' : 'add' }, diff: 'x\n' }], status: 'inProgress' } }],
    { id: 0, method: 'item/fileChange/requestApproval', params: { ...ids(), itemId: 'change-1', reason: null, grantRoot: given.grantRoot ? here(given.grantRoot) : null } },
  ],
  // Two commands in one turn. The second asks only after the first is answered.
  'two-commands': () => [
    ['item/started', { ...ids(), item: command }],
    { id: 0, method: 'item/commandExecution/requestApproval', params: { ...ids(), itemId: 'command-1', reason: null, command: 'pnpm test', cwd: here('.') } },
  ],
  'second-command': () => [
    ['item/completed', { ...ids(), item: { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok\n' } }],
    ['item/started', { ...ids(), item: { ...command, id: 'command-2', command: 'pnpm lint' } }],
    { id: 1, method: 'item/commandExecution/requestApproval', params: { ...ids(), itemId: 'command-2', reason: null, command: 'pnpm lint', cwd: here(given.cwd ?? '.') } },
  ],
  approved: () => [
    ['item/commandExecution/outputDelta', { ...ids(), itemId: 'command-1', delta: 'ok\n' }],
    ['item/completed', { ...ids(), item: { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok\n' } }],
    done(),
  ],
  stop: () => [
    ['item/started', { ...ids(), item: message('message-1', '') }],
    ['item/agentMessage/delta', { ...ids(), itemId: 'message-1', delta: 'Partial' }],
  ],
  unknown: () => [
    // Housekeeping notices the thread does not show.
    ['mcpServer/startupStatus/updated', { name: 'fixture', status: 'starting', error: null }],
    ['item/commandExecution/terminalInteraction', { ...ids(), itemId: 'command-1', processId: '1', stdin: '' }],
    ['skills/changed', {}],
    ['thread/compacted', ids()],
    ['fixture/newNotice', { ...ids(), value: 1 }],
    ['fixture/newNotice', { ...ids(), value: 2 }],
    // The client's word on its own settings. It is not model output.
    ['configWarning', { summary: 'The thread was recorded with another model.' }],
    ['item/completed', { ...ids(), item: message('message-1', 'Done.') }],
    done(),
  ],
  limit: () => [
    ['account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1793000000 }, secondary: null } }],
    ['error', { ...ids(), willRetry: false, error: given.error ?? limit }],
    done('failed', given.error ?? limit),
  ],
  reply: () => [['item/completed', { ...ids(), item: message('message-1', 'Hello.') }], done()],
  // A turn that reports a cost, and optionally a sign-in that changes under it.
  priced: () => [
    ['thread/tokenUsage/updated', { ...ids(), tokenUsage: { total: { totalTokens: 900 }, last: { totalTokens: 300, inputTokens: 200, outputTokens: 100, costUsd: 0.0125 }, modelContextWindow: 400000 } }],
    ...(given.switched ? [['account/updated', { authMode: given.switched }]] : []),
    ['item/completed', { ...ids(), item: message('message-1', 'Hello.') }],
    done(),
  ],
  // Two model requests, the first one's frame sent twice. The totals run on from earlier turns.
  tokens: () => [
    ['thread/tokenUsage/updated', { ...ids(), tokenUsage: { total: { totalTokens: 900, inputTokens: 600, outputTokens: 300 }, last: { totalTokens: 300, inputTokens: 200, outputTokens: 100 } } }],
    ['thread/tokenUsage/updated', { ...ids(), tokenUsage: { total: { totalTokens: 900, inputTokens: 600, outputTokens: 300 }, last: { totalTokens: 300, inputTokens: 200, outputTokens: 100 } } }],
    ['thread/tokenUsage/updated', { ...ids(), tokenUsage: { total: { totalTokens: 1250, inputTokens: 900, outputTokens: 350 }, last: { totalTokens: 350, inputTokens: 300, outputTokens: 50 } } }],
    ['item/completed', { ...ids(), item: message('message-1', 'Hello.') }],
    done(),
  ],
  // A turn that ends on the turn value given, whatever its status or shape.
  ending: () => [['item/completed', { ...ids(), item: message('message-1', 'Hello.') }], ['turn/completed', { threadId, turn: given.turn }]],
  // A server request CrewKite has no answer for, then the client's own stop on its denial limit.
  denials: () => [
    { id: 0, method: 'item/tool/requestUserInput', params: { ...ids(), itemId: 'command-1' } },
    done('interrupted', { message: 'Too many denials in this turn.', codexErrorInfo: 'tooManyDenials' }),
  ],
  // A read-only command on a file outside the scratch copy, as one OpenAI turn ran it (H11).
  'outside-read': () => [
    ['item/started', { ...ids(), item: { ...command, command: "/bin/zsh -lc \"sed -n '46,51p' /Users/raykraft/.codex/memories/MEMORY.md\"", cwd: given.cwd } }],
  ],
  // A command on the plain read-only sandbox: the client asks first, or with a rule of its own
  // runs it without asking.
  'wide-ask': () => [
    { id: 0, method: 'item/commandExecution/requestApproval', params: { ...ids(), itemId: 'command-1', reason: null, command: given.command, cwd: here('') } },
  ],
  'wide-run': () => [
    ['item/started', { ...ids(), item: { ...command, command: given.command, cwd: here('') } }],
  ],
  // A command that asks for access past its sandbox, then a request no build CrewKite knows sends.
  'more-access': () => [
    { id: 0, method: 'item/permissions/requestApproval', params: { ...ids(), itemId: 'command-1', cwd: here(''), reason: 'Needs the network.', permissions: { network: { enabled: true } }, startedAtMs: 1 } },
  ],
  'new-request': () => [{ id: 0, method: 'item/fixture/requestSomething', params: ids() }],
  // A write inside the copy that the read-only profile's sandbox declines.
  'sandbox-declined': () => [
    ['item/started', { ...ids(), item: { ...command, command: 'touch notes.txt', cwd: here('') } }],
    ['item/completed', { ...ids(), item: { ...command, command: 'touch notes.txt', cwd: here(''), status: 'declined' } }],
    done(),
  ],
  'usage-warning': () => [
    ['warning', { message: 'You have used 80% of your usage limit.' }],
    ['warning', { message: 'A setting in config.toml is deprecated.' }],
    ['item/completed', { ...ids(), item: message('message-1', 'Hello.') }],
    done(),
  ],
};
const play = (name) => {
  for (const frame of scripts[name]()) send(Array.isArray(frame) ? { method: frame[0], params: frame[1] } : frame);
};
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  if (scenario === 'crash') return;
  appendFileSync(frames, line + '\n');
  const value = JSON.parse(line);
  // Codex 0.126 and later refuse the removed restricted read shape, before any thread lookup.
  if (value.method === 'turn/start' && value.params.sandboxPolicy?.access)
    return send({ id: value.id, error: { code: -32600, message: 'Invalid request: readOnly.access is no longer supported; use permissionProfile for restricted reads' } });
  // A build that refuses a request once while it carries the field, or every time.
  if (given.refuse && value.method === given.refuse.method && (given.refuse.always || (!given.refused && given.refuse.field in value.params))) {
    given.refused = true;
    return send({ id: value.id, error: given.refuse.error });
  }
  if (value.method === 'turn/start' && scenario === 'refuse')
    return send({ id: value.id, error: { code: -32602, message: 'Invalid params: thread not loaded\nretry later' } });
  if (value.method === 'thread/resume' && given.lostThread)
    return send({ id: value.id, error: { code: -32600, message: 'no rollout found for thread' } });
  if (value.method === undefined && scenario === 'two-commands')
    return value.id === 0 ? play('second-command') : send({ method: 'turn/completed', params: { threadId, turn: { ...running, status: 'completed' } } });
  if (value.method === undefined) return play(scenario === 'edit' ? 'reply' : scenario === 'more-access' || scenario === 'new-request' ? 'reply' : 'approved');
  if (value.id === undefined) return;
  // A hung client never answers the interrupt.
  if (value.method === 'turn/interrupt' && given.silent) return;
  let result = replies[value.method];
  if (value.method === 'account/read' && given.account !== undefined) result = { account: given.account, requiresOpenaiAuth: true };
  if (value.method === 'account/rateLimits/read' && given.limits) result = given.limits;
  // Fields CrewKite does not read change shape between client builds.
  // A thread opened with a permission profile names it and a read-only sandbox, as 0.163 does.
  // given.profile stands in for a build that answers with another profile, or none.
  const profile = value.params?.config?.default_permissions;
  const applied = profile ? { activePermissionProfile: given.profile === null ? undefined : { id: given.profile ?? profile, extends: null }, sandbox: { type: 'readOnly', networkAccess: false } } : { sandbox: { type: 'futureSandbox' } };
  if (value.method === 'thread/start') result = { thread: { id: threadId, preview: '' }, model: value.params.model, reasoningEffort: 'medium', ...applied, ...(scenario === 'ignored-policy' ? { approvalPolicy: 'never' } : {}) };
  if (value.method === 'thread/start' && scenario === 'another-model') result.model = 'other';
  if (value.method === 'thread/resume') {
    threadId = scenario === 'another-thread' ? 'thread-2' : value.params.threadId;
    result = { thread: { id: threadId }, model: value.params.model, ...applied };
  }
  if (value.method === 'turn/start') result = { turn: running };
  if (value.method === 'model/list') result = { data: [{ id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', hidden: false, inputModalities: given.modalities ?? ['text', 'image'] }], nextCursor: null };
  if (value.method === 'turn/interrupt') result = {};
  if (value.method === 'thread/name/set') result = {};
  // Unknown keys come back flattened into config, mcp_servers among them.
  // The settings CrewKite launched with come back, nested under features as 0.163 does it.
  if (value.method === 'config/read') {
    const features = {};
    const config = { model: null, features, mcp_servers: given.mcp ?? {} };
    for (const [key, setting] of Object.entries(given.settings ?? {}))
      if (key.startsWith('features.')) features[key.slice(9)] = setting;
      else config[key] = setting;
    if (given.trust !== undefined) config.projects = given.trust;
    result = { config, origins: {} };
    // A folder's own config.toml is a layer of its own, trusted or not. Codex 0.133.0 to 0.180.0.
    if (value.params.includeLayers)
      result.layers = [
        { name: { type: 'sessionFlags' }, config },
        ...(given.own ? [{ name: { type: 'project' }, config: given.own }] : []),
        { name: { type: 'user' }, config: {} },
      ];
  }
  send({ id: value.id, result });
  if (value.method === 'turn/start') play(scenario);
  if (value.method === 'turn/interrupt') send({ method: 'turn/completed', params: { threadId, turn: { ...running, status: 'interrupted' } } });
});
input.on('close', () => process.exit(0));
`;

mkdirSync(resolve('internal'), { recursive: true });
const root = mkdtempSync(resolve('internal/openai-chat-'));
after(() => rmSync(root, { recursive: true, force: true }));
const executable = join(root, 'app-server.cjs');
writeFileSync(executable, peer);
const sha256 = createHash('sha256').update(peer).digest('hex');
const turnId = 'trn_01M51M322B2AEBXD9MA74CBCFM';
const prompt = 'What does this project do?';
const systemContext = 'You are working in a scratch copy of demo.';
const strip = (events: AgentEvent[]) => events.map(({ turnId: _turnId, ...rest }) => rest);
// Stored files as the controller lays them out: <files folder>/<sha256>/<name>.
function file(name: string, mimeType: string, bytes = Buffer.from(name)) {
  const id = createHash('sha256').update(bytes).digest('hex');
  const path = join(root, 'files', id, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { attachment: { id, name, mimeType, bytes: bytes.length }, path };
}
type File = ReturnType<typeof file> & { earlier?: boolean };
const png = file('screen.png', 'image/png');
const pdf = file('spec.pdf', 'application/pdf');

function turn(
  scenario: string,
  options: {
    session?: ChatSession;
    effort?: ChatEffort;
    permissionPolicy?: ChatPermissionPolicy;
    permissionGrants?: ChatToolKind[];
    /**
     * Scenario input for the peer: a command cwd or a network prompt, a file change path, its
     * move destination and grant root, the error that ends a turn, or a client that never
     * answers an interrupt.
     */
    detail?: {
      cwd?: string;
      network?: boolean;
      /** The profile a read-only thread reply names. Null leaves it out. */
      profile?: string | null;
      /** A request the peer refuses while it carries the field, once or every time. */
      refuse?: {
        method: string;
        field: string;
        always?: boolean;
        error: { code: number; message: string };
      };
      /** The command line in a wide-ask or wide-run scenario. */
      command?: string;
      path?: string;
      movePath?: string;
      grantRoot?: string;
      error?: { message: string; codexErrorInfo: string | null };
      silent?: boolean;
      /** What model/list reports the selected model takes. Text and image when left out. */
      modalities?: string[];
      /** The servers config/read reports as configured. */
      mcp?: Record<string, unknown>;
      /** What config/read reports of the copy's own config.toml. */
      own?: Record<string, unknown>;
      /** The folder trust config/read reports in place of what the launch set. */
      trust?: Record<string, unknown> | null;
      /** A client that no longer has the thread, so thread/resume answers with an error. */
      lostThread?: boolean;
      /** The account/rateLimits/read result in place of the default. */
      limits?: Record<string, unknown>;
      /** The turn an ending scenario completes with. */
      turn?: unknown;
      /** The account/read answer in place of the ChatGPT sign-in. */
      account?: { type: string } | null;
      /** The auth mode the priced scenario's sign-in changes to mid-turn. */
      switched?: string;
    };
    /** The connection the turn runs on. */
    connection?: ChatTurnRequest['connection'];
    /** The person allowed credit spending for OpenAI. */
    creditSpending?: boolean;
    /** The message, when a test needs more than the default. */
    prompt?: string;
    threadTools?: OpenAiChatDeps['threadTools'];
    readOnly?: boolean;
    confined?: boolean;
    away?: boolean;
    projectFiles?: readonly string[];
    /** False for a turn whose session the controller never resumes. */
    resumable?: boolean;
    /** The CrewKite thread's title. */
    title?: string;
    /** Extra variables in the environment CrewKite starts from. */
    environment?: NodeJS.ProcessEnv;
    allowanceLeft?: number | null;
    files?: File[];
    /** Runs on the empty scratch copy before the turn starts. */
    prepare?: (scratch: string) => void;
    schedule?: Schedule;
    /** The client the turn launches, when a test resolved its own. */
    client?: { executable: string; sha256: string; version?: string };
  } = {},
) {
  const home = mkdtempSync(join(root, `${scenario}-`));
  const scratch = join(home, 'scratch');
  const work = join(home, 'work');
  mkdirSync(scratch);
  mkdirSync(work, { mode: 0o700 });
  options.prepare?.(scratch);
  const frames = join(home, 'frames.jsonl');
  const events: AgentEvent[] = [];
  const targets: (string | null)[] = [];
  const listeners: Array<(event: AgentEvent) => void> = [];
  const usage: OpenAiUsage[] = [];
  const usageConnections: (string | undefined)[] = [];
  const proofs: unknown[] = [];
  const environment = { HOME: home, PATH: process.env.PATH, ...options.environment };
  let args: string[] = [];
  let launchEnvironment: NodeJS.ProcessEnv = {};
  const adapter = openAiChatAdapter({
    launch: () => ({
      ...(options.client ?? { executable, sha256 }),
      directory: work,
      repositoryRoot: home,
      environment,
    }),
    onUsage: (value, connectionId) => {
      usage.push(value);
      usageConnections.push(connectionId);
    },
    // Like the controller, a proof that finds the sign-in gone stops every turn on the connection,
    // this one included.
    onAccountMode: (proof) => {
      proofs.push(proof);
      if (proof.mode === null) handle.stop();
    },
    spawn: (path, clientArgs, spawnOptions) => {
      args = clientArgs;
      launchEnvironment = spawnOptions.env;
      // The peer answers config/read with the settings it was launched with.
      const settings = Object.fromEntries(
        clientArgs.flatMap((arg, index) => {
          if (clientArgs[index - 1] !== '-c') return [];
          const [key, ...value] = arg.split('=');
          // The folders' trust is a TOML table.
          const text = value
            .join('=')
            .replaceAll('"={', '":{')
            .replaceAll('"trust_level"=', '"trust_level":');
          try {
            return [[key, JSON.parse(text)]];
          } catch {
            return [];
          }
        }),
      );
      const input = JSON.stringify({ ...options.detail, settings });
      // A Windows test program is a small starter with its script beside it.
      const peerPath = path.replace(/(\.cjs)\.exe$/, '$1');
      return spawn(process.execPath, [peerPath, scenario, frames, input], spawnOptions);
    },
    schedule: options.schedule,
    threadTools: options.threadTools,
  });
  const request: ChatTurnRequest & { files: File[] } = {
    turnId,
    taskId: 'tsk_01M51M322B2AEBXD9MA74CBCFM',
    role: 'assistant',
    selection: { family: 'openai', model: 'gpt-6.1-sol', effort: options.effort ?? 'low' },
    prompt: options.prompt ?? prompt,
    systemContext,
    history: [],
    session: options.session ?? null,
    scratch: { directory: scratch, base: 'a'.repeat(40), projectName: 'demo' },
    work: { directory: work, home },
    permissionPolicy: options.permissionPolicy ?? 'ask',
    permissionGrants: options.permissionGrants ?? [],
    deadlineMs: 10_000,
    environment,
    now: () => Date.parse('2026-10-23T12:00:00.000Z'),
    files: options.files ?? [],
    readOnly: options.readOnly,
    confined: options.confined,
    away: options.away,
    ...(options.projectFiles ? { projectFiles: options.projectFiles } : {}),
    ...(options.resumable !== undefined ? { resumable: options.resumable } : {}),
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(options.allowanceLeft !== undefined ? { allowanceLeft: options.allowanceLeft } : {}),
    ...(options.creditSpending ? { creditSpending: true } : {}),
    ...(options.connection ? { connection: options.connection } : {}),
  };
  const handle = adapter.startTurn(request, (event, editTarget) => {
    events.push(event);
    if (editTarget) targets.push(editTarget());
    for (const listener of listeners) listener(event);
  });
  return {
    handle,
    events,
    targets,
    usage,
    usageConnections,
    proofs,
    home,
    scratch,
    work,
    args: () => args,
    launchEnvironment: () => launchEnvironment,
    frames: () =>
      readFileSync(frames, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    when: <T extends AgentEvent['type']>(type: T) =>
      new Promise<Extract<AgentEvent, { type: T }>>((resolve) => {
        const match = (event: AgentEvent): event is Extract<AgentEvent, { type: T }> =>
          event.type === type;
        const found = events.find(match);
        if (found) return resolve(found);
        listeners.push((event) => match(event) && resolve(event));
      }),
    // Every event must satisfy the shared contract the renderer reads.
    settled: async () => {
      const result = await handle.result;
      for (const event of events) AgentEventSchema.parse(event);
      return result;
    },
  };
}

test('streamed thinking and text reach the thread in the order the client sends them', async () => {
  const run = turn('stream');
  const result = await run.settled();
  assert.deepEqual(strip(run.events), [
    {
      type: 'turn.started',
      family: 'openai',
      model: 'gpt-6.1-sol',
      effort: 'low',
      role: 'assistant',
    },
    { type: 'thinking.delta', itemId: 'reasoning-1', text: 'Reading ' },
    { type: 'thinking.delta', itemId: 'reasoning-1', text: 'the tests.' },
    { type: 'thinking.completed', itemId: 'reasoning-1' },
    { type: 'text.delta', itemId: 'message-1', text: 'Two ' },
    { type: 'text.delta', itemId: 'message-1', text: 'files.' },
    { type: 'text.completed', itemId: 'message-1', text: 'Two files.' },
    { type: 'usage.context', usedTokens: 300, capacityTokens: 400_000 },
    { type: 'turn.completed', stopReason: 'done', failure: null },
  ]);
  assert.deepEqual(result, {
    stopReason: 'done',
    failure: null,
    assistantText: 'Two files.',
    session: {
      family: 'openai',
      sessionId: 'thread-1',
      model: 'gpt-6.1-sol',
      updatedAt: '2026-10-23T12:00:00.000Z',
    },
    usage: { usedTokens: 300, capacityTokens: 400_000 },
    changedPaths: [],
  });
});

test('a Codex build newer than the tested one, found by version range, launches a chat turn', async () => {
  // One file answers --version as the client would and plays the app-server peer otherwise.
  const bin = join(root, 'newer-bin');
  mkdirSync(bin);
  const script = join(root, programName('codex-newer.cjs'));
  writeProgram(
    script,
    `#!/usr/bin/env node\nif (process.argv[2] === '--version') { console.log('codex-cli 0.170.2'); process.exit(0); }\n${peer}`,
  );
  symlinkSync(script, join(bin, programName('codex')));
  const found = findClient('openai', {
    directories: [bin],
    home: root,
    path: dirname(process.execPath),
    cache: new Map(),
  });
  assert.equal(found.status.state, 'newer');
  assert.equal(
    found.status.message,
    'Codex 0.170.2 found. Checked with 0.163.0 on 2 Nov 2026; this build is newer than the last checked build.',
  );
  assert(found.client);
  const run = turn('reply', { client: found.client });
  const result = await run.settled();
  assert.equal(result.stopReason, 'done', JSON.stringify(result));
  assert.equal(result.assistantText, 'Hello.');
});

test('a command approval holds the turn until respondPermission answers it', async () => {
  const run = turn('approval');
  const request = await run.when('permission.requested');
  // The peer sends nothing more until it reads an answer, so these are all the events so far.
  assert.deepEqual(strip(run.events), [
    {
      type: 'turn.started',
      family: 'openai',
      model: 'gpt-6.1-sol',
      effort: 'low',
      role: 'assistant',
    },
    {
      type: 'tool.started',
      callId: 'command-1',
      kind: 'command',
      title: 'pnpm test',
      input: { command: 'pnpm test', cwd: '/scratch' },
    },
    {
      type: 'permission.requested',
      requestId: 'approval-1',
      kind: 'command',
      callId: 'command-1',
      question: 'Run this command?',
      detail: 'pnpm test\n\nRuns the test suite.',
      options: [
        { id: 'allow-once', label: 'Allow once', kind: 'allow-once' },
        { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
        { id: 'deny', label: 'Deny', kind: 'deny' },
      ],
    },
  ]);
  run.handle.respondPermission(request.requestId, 'allow-once');
  const result = await run.settled();
  assert.deepEqual(strip(run.events.slice(3)), [
    { type: 'permission.resolved', requestId: 'approval-1', choice: 'allow-once' },
    { type: 'tool.output', callId: 'command-1', chunk: 'ok\n' },
    { type: 'tool.completed', callId: 'command-1', status: 'ok', summary: 'Exit code 0.' },
    { type: 'turn.completed', stopReason: 'done', failure: null },
  ]);
  assert.deepEqual(
    run.frames().find((frame) => frame.id === 0),
    { id: 0, result: { decision: 'accept' } },
  );
  assert.equal(result.stopReason, 'done');
});

test('a command kind the thread allows is answered without asking only inside the scratch copy', async () => {
  // Every row holds a command grant. Only a command run from inside the copy is answered from it,
  // with no respondPermission call, and the answer names the grant. A network prompt names its
  // host and goes to the person under every policy. An ask the grant did not cover says why.
  const network = {
    question: 'Allow network access to registry.npmjs.org over HTTPS?',
    detail: 'Host: registry.npmjs.org\nProtocol: HTTPS\n\npnpm test\n\nRuns the test suite.',
  };
  const offline = 'Asked because it needs network access.';
  const rows: Array<{
    policy?: ChatPermissionPolicy;
    detail: { cwd?: string; network?: boolean };
    answered: string[];
    decision: string;
    asked?: { question: string; detail: string };
    reason?: string;
  }> = [
    { detail: { cwd: '.' }, answered: ['allow-thread thread-grant'], decision: 'acceptForSession' },
    {
      detail: { cwd: '..' },
      answered: [],
      decision: 'decline',
      reason: 'Asked because the command runs outside the scratch copy.',
    },
    {
      detail: { network: true },
      answered: [],
      decision: 'decline',
      asked: network,
      reason: offline,
    },
    {
      policy: 'allow-all',
      detail: { network: true },
      answered: [],
      decision: 'decline',
      asked: network,
      reason: offline,
    },
  ];
  for (const row of rows) {
    const run = turn('approval', {
      permissionPolicy: row.policy,
      permissionGrants: ['command'],
      detail: row.detail,
    });
    const asked = await run.when('permission.requested');
    if (row.asked) assert.deepEqual({ question: asked.question, detail: asked.detail }, row.asked);
    assert.equal(asked.reason, row.reason, JSON.stringify(row));
    const answered = run.events.flatMap((event) =>
      event.type === 'permission.resolved' ? [`${event.choice} ${event.answeredBy}`] : [],
    );
    assert.deepEqual(answered, row.answered, JSON.stringify(row));
    if (!answered.length) run.handle.respondPermission(asked.requestId, 'deny');
    assert.equal((await run.settled()).stopReason, 'done');
    assert.deepEqual(
      run.frames().find((frame) => frame.id === 0),
      { id: 0, result: { decision: row.decision } },
    );
  }
});

test('Allow for this thread answers the later commands of the same turn inside the copy', async () => {
  // The client applies acceptForSession to the one command it asked about, so the adapter
  // answers the next command itself. One run from outside the copy still goes to the person.
  for (const row of [
    { cwd: '.', asked: 1, decisions: ['acceptForSession', 'acceptForSession'] },
    { cwd: '..', asked: 2, decisions: ['acceptForSession', 'decline'] },
  ]) {
    const run = turn('two-commands', { detail: { cwd: row.cwd } });
    const first = await run.when('permission.requested');
    run.handle.respondPermission(first.requestId, 'allow-thread');
    if (row.asked === 2) {
      await new Promise<void>((resolve) => {
        const check = () =>
          run.events.filter((event) => event.type === 'permission.requested').length === 2
            ? resolve()
            : setTimeout(check, 10);
        check();
      });
      const second = run.events.filter((event) => event.type === 'permission.requested')[1];
      assert(second?.type === 'permission.requested');
      assert.equal(second.question, 'Run this command?');
      run.handle.respondPermission(second.requestId, 'deny');
    }
    assert.equal((await run.settled()).stopReason, 'done', row.cwd);
    const asks = run.events.filter((event) => event.type === 'permission.requested');
    assert.equal(asks.length, 2, row.cwd);
    // Both asks show in the thread, and the second is resolved without the person when inside.
    assert.deepEqual(
      run.events.flatMap((event) => (event.type === 'permission.resolved' ? [event.choice] : [])),
      row.asked === 1 ? ['allow-thread', 'allow-thread'] : ['allow-thread', 'deny'],
      row.cwd,
    );
    assert.deepEqual(
      run.frames().flatMap((frame) => (frame.result?.decision ? [frame.result.decision] : [])),
      row.decisions,
      row.cwd,
    );
  }
});

test('a write outside the scratch copy still asks under allow-edits and allow-all', async () => {
  // Every row also holds an edit grant, so no rule may answer a change that leaves the copy by
  // '..', through a link, by a rename, or with a grant root outside it. Rows run under
  // allow-edits unless they name a policy.
  const rows: Array<{
    policy?: ChatPermissionPolicy;
    detail: { path: string; movePath?: string; grantRoot?: string; delete?: boolean };
    answered: string[];
  }> = [
    { detail: { path: 'src/app.ts' }, answered: ['allow-once'] },
    // The approval carries the client's delete, so Balanced can send it to the person.
    { detail: { path: 'src/app.ts', delete: true }, answered: ['allow-once'] },
    { detail: { path: '../outside.txt' }, answered: [] },
    { detail: { path: 'link/outside.txt' }, answered: [] },
    { detail: { path: 'link/../outside.txt' }, answered: [] },
    { detail: { path: 'src/app.ts', movePath: '../outside.ts' }, answered: [] },
    { detail: { path: 'src/app.ts', grantRoot: '..' }, answered: [] },
    { policy: 'allow-all', detail: { path: '../outside.txt' }, answered: [] },
  ];
  for (const row of rows) {
    const run = turn('edit', {
      permissionPolicy: row.policy ?? 'allow-edits',
      permissionGrants: ['edit'],
      detail: row.detail,
      prepare: (scratch) => symlinkSync(dirname(scratch), join(scratch, 'link')),
    });
    const asked = await run.when('permission.requested');
    assert.equal(asked.deletes, row.detail.delete, JSON.stringify(row));
    const answered = run.events.flatMap((event) =>
      event.type === 'permission.resolved' ? [event.choice] : [],
    );
    assert.deepEqual(answered, row.answered, JSON.stringify(row));
    if (!answered.length) run.handle.respondPermission(asked.requestId, 'deny');
    assert.equal((await run.settled()).stopReason, 'done');
  }
});

test('stop interrupts the native turn, waits for the client to confirm it and ends the process group', {
  timeout: 30_000,
}, async () => {
  // The test runs the two-second wait by hand and every other timer as usual. A client that
  // confirms the interrupt is shut down before the wait ends. One that never answers is shut down
  // when the wait runs.
  for (const silent of [false, true]) {
    const waits: Array<() => void> = [];
    const run = turn('stop', {
      detail: { silent },
      schedule: (work, milliseconds) => {
        if (milliseconds !== 2000) return defaultSchedule(work, milliseconds);
        waits.push(work);
        return () => {};
      },
    });
    await run.when('text.delta');
    run.handle.stop();
    // The thread shows the stop at once. Only the client process waits.
    assert.deepEqual(strip(run.events).at(-1)?.type, 'turn.completed');
    assert.equal(waits.length, 1);
    if (silent) waits[0]();
    const result = await run.settled();
    assert.deepEqual(run.frames().at(-1), {
      id: 7,
      method: 'turn/interrupt',
      params: { threadId: 'thread-1', turnId: 'turn-1' },
    });
    assert.equal(result.stopReason, 'stopped');
    assert.equal(result.failure?.kind, 'stopped');
    assert.equal(result.session?.sessionId, 'thread-1');
    assert.deepEqual(strip(run.events).at(-1), {
      type: 'turn.completed',
      stopReason: 'stopped',
      failure: result.failure,
    });
    assert.equal(run.handle.groups.length, 1);
    for (const group of run.handle.groups) assert(groupAbsent(group));
  }
});

test('an unknown notification goes to the turn trace and never the thread, and the turn completes', async () => {
  const run = turn('unknown');
  const result = await run.settled();
  // A client warning is a notice marked for the turn trace, never a line in the reply.
  assert.deepEqual(
    run.events.filter((event) => event.type === 'provider.notice'),
    [
      {
        type: 'provider.notice',
        turnId,
        level: 'warning',
        message: 'The thread was recorded with another model.',
        trace: true,
      },
    ],
  );
  // Housekeeping notices stay out of the trace too. Each unknown frame gets its own line.
  assert.deepEqual(
    readFileSync(join(run.work, 'trace.jsonl'), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [
      { ms: 0, method: 'fixture/newNotice' },
      { ms: 0, method: 'fixture/newNotice' },
    ],
  );
  assert.equal(result.stopReason, 'done');
  assert.equal(result.assistantText, 'Done.');
});

test('a turn Codex stops on its own says why, and so does a question CrewKite cannot answer', async () => {
  const run = turn('denials');
  const result = await run.settled();
  assert.equal(result.stopReason, 'stopped');
  assert.equal(result.failure?.message, 'Codex interrupted the turn (too many denials).');
  assert.equal(result.failure?.providerMessage, 'Too many denials in this turn.');
  assert.deepEqual(
    run.events.flatMap((event) =>
      event.type === 'provider.notice' && !event.trace ? [event.message] : [],
    ),
    [
      'Codex asked a question CrewKite cannot answer (item/tool/requestUserInput). The turn may stop.',
    ],
  );
});

test('a Codex turn is done only on a completed status, and a new, missing or unreadable status fails as completion-unknown', async () => {
  const rows: Array<{ turn: unknown; expected: [string, string | null] }> = [
    { turn: { id: 'turn-1', status: 'completed' }, expected: ['done', null] },
    { turn: { id: 'turn-1', status: 'failed' }, expected: ['error', 'protocol'] },
    // inProgress is in the client's list, and it never ends a turn.
    { turn: { id: 'turn-1', status: 'inProgress' }, expected: ['error', 'completion-unknown'] },
    { turn: { id: 'turn-1', status: 'paused' }, expected: ['error', 'completion-unknown'] },
    { turn: { id: 'turn-1' }, expected: ['error', 'completion-unknown'] },
    { turn: 'unreadable', expected: ['error', 'completion-unknown'] },
  ];
  for (const row of rows) {
    const { stopReason, failure, assistantText } = await turn('ending', {
      detail: { turn: row.turn },
    }).settled();
    const label = JSON.stringify(row.turn);
    assert.deepEqual([stopReason, failure?.kind ?? null], row.expected, label);
    // The reply so far stays with the turn, whatever its end.
    assert.equal(assistantText, 'Hello.', label);
  }
});

test('a refusal of the selected model points to another model before a retry', async () => {
  for (const model of ['gpt-6.1-sol', 'other']) {
    const message = `The '${model}' model is not supported when using Codex with a ChatGPT account.`;
    const run = turn('limit', {
      effort: 'persistent',
      detail: { error: { message, codexErrorInfo: null } },
    });
    const { failure, stopReason } = await run.settled();
    assert.equal(stopReason, 'error');
    assert.equal(failure?.providerMessage, message);
    assert.equal(failure?.kind, model === 'other' ? 'protocol' : 'model-unavailable');
    if (model !== 'other') assert.match(failure?.nextAction ?? '', /another model/);
  }
});

test('only a used-up plan ends the turn as a limit with the reset time, and only a turn that sent an image names it in a bad request', async () => {
  // The client's error code decides. The text decides only when the code is missing, and a
  // transient rate limit stays an ordinary error that a resend can finish.
  const resetsAt = new Date(1_793_000_000 * 1000).toISOString();
  const usage = "You've hit your usage limit. Try again later.";
  const rate = 'Rate limit reached. Please try again in 20s.';
  const invalid = 'Invalid image: the file could not be decoded.';
  const rows: Array<{
    error?: { message: string; codexErrorInfo: string | null };
    files?: File[];
    expected: [string, string | undefined, string | null];
  }> = [
    { expected: ['limit', 'usage-limit', resetsAt] },
    {
      error: { message: rate, codexErrorInfo: 'rateLimitExceeded' },
      expected: ['error', 'protocol', null],
    },
    {
      error: { message: usage, codexErrorInfo: null },
      expected: ['limit', 'usage-limit', resetsAt],
    },
    { error: { message: rate, codexErrorInfo: null }, expected: ['error', 'protocol', null] },
    {
      error: { message: invalid, codexErrorInfo: 'badRequest' },
      files: [png],
      expected: ['error', 'attachment-rejected', null],
    },
    // A path line sends the client nothing to refuse.
    {
      error: { message: invalid, codexErrorInfo: 'badRequest' },
      files: [pdf],
      expected: ['error', 'protocol', null],
    },
  ];
  for (const row of rows) {
    const run = turn('limit', {
      ...(row.error ? { detail: { error: row.error } } : {}),
      files: row.files,
    });
    const { stopReason, failure } = await run.settled();
    assert.deepEqual(
      [stopReason, failure?.kind, failure?.resetsAt],
      row.expected,
      JSON.stringify(row),
    );
    assert.equal(failure?.providerMessage, row.error?.message ?? usage);
    assert.equal(run.usage.at(-1)?.windows[0].remaining?.value, 0);
  }
});

test('an image or audio file goes as a local input only to a model that takes it, any other file as a path line, and a file the client would drop refuses the turn before it starts', async () => {
  const opus = file('call.flac', 'audio/flac');
  const voice = file('call.ogg', 'audio/ogg');
  const missing = { ...png, path: join(root, 'files', 'gone', 'screen.png') };
  const listing = { id: 5, method: 'model/list', params: { limit: 100, includeHidden: true } };
  const rows: Array<{
    files: File[];
    modalities?: string[];
    failure?: string;
    spawned: boolean;
    input?: unknown[];
    listed?: boolean;
  }> = [
    {
      // An earlier image is listed in the packet, so a text-only model runs the turn, the model
      // list is never read, and the request adds no line of its own.
      files: [
        { ...png, earlier: true },
        { ...missing, earlier: true },
      ],
      modalities: ['text'],
      spawned: true,
      listed: false,
      input: [
        {
          type: 'text',
          text: prompt,
        },
      ],
    },
    {
      files: [png, pdf, voice],
      modalities: ['text', 'image', 'audio'],
      spawned: true,
      input: [
        { type: 'localImage', path: png.path },
        { type: 'localAudio', path: voice.path },
        {
          type: 'text',
          text: `${prompt}\n\nFiles attached to this message:\nscreen.png, image/png, 10 bytes, sent as an image input above\nspec.pdf, application/pdf, 8 bytes, Path: ${pdf.path}\ncall.ogg, audio/ogg, 8 bytes, sent as an audio input above`,
        },
      ],
    },
    {
      files: [png],
      modalities: ['text'],
      spawned: true,
      failure: 'Codex does not report that gpt-6.1-sol takes images, so screen.png was not sent.',
    },
    {
      files: [opus],
      spawned: false,
      failure: 'Codex takes audio as wav, mp3, m4a, webm or ogg, and call.flac is none.',
    },
    {
      files: [missing],
      spawned: false,
      failure: 'CrewKite could not read the attached file screen.png.',
    },
  ];
  for (const row of rows) {
    const run = turn('reply', { files: row.files, detail: { modalities: row.modalities } });
    const { stopReason, failure } = await run.settled();
    assert.equal(run.args().length > 0, row.spawned, JSON.stringify(row.files));
    if (row.failure) {
      assert.equal(stopReason, 'error');
      assert.equal(failure?.kind, 'attachment-rejected');
      assert.equal(failure?.message, row.failure);
      // No thread opened and no turn spent.
      if (row.spawned) assert.deepEqual(run.frames().slice(5), [listing]);
      continue;
    }
    assert.equal(stopReason, 'done');
    const frames = run.frames();
    const at = row.listed === false ? 5 : 6;
    if (at === 6) assert.deepEqual(frames[5], listing);
    assert.deepEqual(
      frames.slice(at).map((frame) => frame.method),
      ['thread/start', 'turn/start'],
    );
    assert.deepEqual(frames[at + 1].params, {
      threadId: 'thread-1',
      input: row.input,
      effort: 'low',
    });
  }
});

test('a thread the client lost starts again with the notes once, in the system context', async () => {
  const first = turn('reply');
  const { session } = await first.settled();
  assert(session);
  const notes = ['Use pnpm, not npm.'];
  const block = turnNotesBlock(notes, undefined);
  // Rows: a resumed thread gets the block in front of the message. A lost thread starts again with
  // the notes in its system context, so the block must not ride in the message a second time.
  const rows = [
    { name: 'a resumed thread keeps the block', lost: false, text: `${block}\n\n${prompt}` },
    { name: 'a lost thread drops the block', lost: true, text: prompt },
  ];
  for (const row of rows) {
    const run = turn('reply', {
      session,
      prompt: `${block}\n\n${prompt}`,
      detail: row.lost ? { lostThread: true } : undefined,
    });
    await run.settled();
    const sent = run.frames().find((frame) => frame.method === 'turn/start');
    assert(sent);
    const text = (sent.params.input as { text: string }[]).at(-1)?.text ?? '';
    assert.equal(text, row.text, row.name);
  }
});

test('the next turn resumes the thread with its own approval policy and effort and sends only the prompt', async () => {
  // A default turn sends no effort and runs at the level the thread reply names.
  const first = turn('reply', { effort: 'default' });
  const { session } = await first.settled();
  assert(session);
  const second = turn('reply', { session, permissionPolicy: 'allow-all' });
  const result = await second.settled();
  assert.deepEqual(
    [first, second].map((run) => run.events.find((event) => event.type === 'turn.started')),
    ['medium', 'low'].map((effort) => ({
      type: 'turn.started',
      turnId,
      family: 'openai',
      model: 'gpt-6.1-sol',
      effort,
      role: 'assistant',
    })),
  );
  const settings = {
    model: 'gpt-6.1-sol',
    modelProvider: 'openai',
    cwd: first.scratch,
    approvalPolicy: 'untrusted',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
    serviceTier: 'default',
    // CrewKite's framing rides as developer instructions on both calls, so the person's own
    // message is the thread's first user input and its title in the client's own app.
    developerInstructions: systemContext,
  };
  // The launch never names untrusted, which the client refuses at startup. The thread calls
  // carry each turn's own policy.
  for (const run of [first, second]) {
    assert(run.args().includes('approval_policy="on-request"'));
    assert(!run.args().includes('approval_policy="untrusted"'));
  }
  assert.deepEqual(first.frames().slice(5), [
    { id: 5, method: 'thread/start', params: { ...settings, ephemeral: false } },
    {
      id: 6,
      method: 'turn/start',
      params: {
        threadId: 'thread-1',
        input: [{ type: 'text', text: prompt }],
      },
    },
  ]);
  assert.deepEqual(
    second.frames().map((frame) => frame.method),
    [
      'initialize',
      'initialized',
      'account/read',
      'account/rateLimits/read',
      'config/read',
      'thread/resume',
      'turn/start',
    ],
  );
  assert.deepEqual(second.frames().slice(5), [
    {
      id: 5,
      method: 'thread/resume',
      params: {
        threadId: 'thread-1',
        ...settings,
        cwd: second.scratch,
        approvalPolicy: 'on-request',
        excludeTurns: true,
      },
    },
    {
      id: 6,
      method: 'turn/start',
      params: { threadId: 'thread-1', input: [{ type: 'text', text: prompt }], effort: 'low' },
    },
  ]);
  assert.equal(result.session?.sessionId, 'thread-1');

  // config/read comes before the thread, and with the thread tools the thread config holds the
  // one server and turns off each server the person configured. A read-only turn gets it too,
  // beside its permission profile.
  const broker = new ThreadToolsBroker({ home: root });
  const minted: Array<readonly string[]> = [];
  const threadTools = (request: ChatTurnRequest) => {
    const server = broker.mint({ ...request, reader: fixtureReader() });
    minted.push(server.args);
    return server;
  };
  const mcp = { docs: { command: 'docs-server' }, crewkite: { command: 'stale' } };
  const rows = [
    { method: 'thread/start', options: {} },
    { method: 'thread/resume', options: { session, readOnly: true } },
    // The project's own server, which the person allowed, stays on beside ours.
    { method: 'thread/start', options: { projectFiles: ['.codex/config.toml'] }, own: ['docs'] },
  ];
  for (const row of rows) {
    const own = row.own && { mcp_servers: { docs: mcp.docs } };
    const run = turn('reply', { ...row.options, threadTools, detail: { mcp, own } });
    await run.settled();
    const frames = run.frames();
    assert.deepEqual(frames[4], {
      id: 4,
      method: 'config/read',
      params: { includeLayers: !row.options.readOnly, cwd: run.scratch },
    });
    const opened = frames.find((frame) => frame.method === row.method);
    const {
      default_permissions: profile,
      permissions: _table,
      ...servers
    } = opened?.params.config ?? {};
    assert.equal(profile, row.options.readOnly ? 'crewkite-read' : undefined);
    assert.deepEqual(servers, {
      ...(row.own ? {} : { 'mcp_servers.docs.enabled': false }),
      'mcp_servers.crewkite': {
        command: process.execPath,
        args: minted.at(-1),
        enabled: true,
        default_tools_approval_mode: 'approve',
      },
    });
    // The launch arguments never name a server, so the token stays off the client's argv.
    assert(!run.args().some((arg) => arg.includes('mcp_servers')));
  }
  const tokens = minted.map((args) => args[args.indexOf('--token') + 1]);
  assert.equal(new Set(tokens).size, rows.length);
});

test('a turn the controller never resumes opens an ephemeral thread and keeps no session', async () => {
  // Rows: a side question, a review and a plan slice never resume their thread, so the client
  // saves none of them and the person's own app lists none. The thread that resumes stays saved.
  const rows = [
    { options: { resumable: false, readOnly: true }, ephemeral: true, kept: false },
    { options: { resumable: false }, ephemeral: true, kept: false },
    { options: { resumable: true }, ephemeral: false, kept: true },
    { options: {}, ephemeral: false, kept: true },
  ];
  for (const row of rows) {
    const run = turn('reply', row.options);
    const result = await run.settled();
    assert.equal(result.stopReason, 'done');
    const started = run.frames().find((frame) => frame.method === 'thread/start');
    assert.equal(started?.params.ephemeral, row.ephemeral, JSON.stringify(row.options));
    assert.equal(result.session?.sessionId ?? null, row.kept ? 'thread-1' : null);
  }
});

test("a resumable writer thread is named after the person's request and internal turns stay ephemeral", async () => {
  const title = 'Add a dark mode toggle to settings';
  // The writer turn opens with a handoff packet, whose first line is CrewKite prose.
  const packet = 'CrewKite handoff from anthropic.\n\nAdd a dark mode toggle to settings';
  const rows = [
    { options: { resumable: true, title, prompt: packet }, ephemeral: false, named: true },
    {
      options: { resumable: true, title, session: { family: 'openai', sessionId: 'thread-9' } },
      ephemeral: null,
      named: true,
    },
    { options: { resumable: false, title, readOnly: true }, ephemeral: true, named: false },
    { options: { resumable: false, title }, ephemeral: true, named: false },
  ] as const;
  for (const row of rows) {
    const run = turn('reply', row.options as Parameters<typeof turn>[1]);
    assert.equal((await run.settled()).stopReason, 'done', JSON.stringify(row.options));
    const frames = run.frames();
    const opened = frames.findIndex((frame) => /^thread\/(start|resume)$/.test(frame.method));
    if (row.ephemeral !== null) assert.equal(frames[opened].params.ephemeral, row.ephemeral);
    const naming = frames.filter((frame) => frame.method === 'thread/name/set');
    assert.deepEqual(
      naming.map((frame) => frame.params),
      row.named
        ? [
            {
              threadId: frames[opened].method === 'thread/start' ? 'thread-1' : 'thread-9',
              name: title,
            },
          ]
        : [],
      JSON.stringify(row.options),
    );
    if (row.named) assert.ok(frames.indexOf(naming[0]) > opened);
  }
});

test("every Codex chat turn runs in CrewKite's own Codex home and leaves the person's alone", async () => {
  const run = turn('reply', {
    environment: { CODEX_HOME: '/nonexistent/person-codex', OPENAI_API_KEY: 'person-key' },
  });
  assert.equal((await run.settled()).stopReason, 'done');
  const codexHome = join(run.home, '.crewkite', 'providers', 'openai', 'codex-home');
  assert.equal(run.launchEnvironment().CODEX_HOME, codexHome);
  assert.equal(run.launchEnvironment().OPENAI_API_KEY, undefined);
  assertMode(codexHome, 0o700);
  assert.equal(existsSync('/nonexistent/person-codex'), false);
  assert.equal(existsSync(join(run.home, '.codex')), false);
  let before: Buffer | undefined;
  const refused = turn('reply', {
    prepare: (scratch) => {
      const home = join(dirname(scratch), '.crewkite');
      mkdirSync(home, { mode: 0o700 });
      const path = join(home, 'state.sqlite');
      const database = new DatabaseSync(path);
      database.exec('PRAGMA user_version=999');
      database.close();
      before = readFileSync(path);
    },
  });
  assert.notEqual((await refused.settled()).stopReason, 'done');
  assert.equal(existsSync(join(refused.work, 'logs')), false);
  assert.equal(existsSync(join(refused.home, '.crewkite/providers')), false);
  assert.deepEqual(refused.launchEnvironment(), {});
  assert.deepEqual(readFileSync(join(refused.home, '.crewkite/state.sqlite')), before);
});

test("a client usage warning shows in the thread only when CrewKite's reading is low or missing", async () => {
  // Any other client warning stays in the trace whatever the allowance.
  for (const [left, shown] of [
    [60, false],
    [20, true],
    [null, true],
  ] as const) {
    const run = turn('usage-warning', { allowanceLeft: left });
    assert.equal((await run.settled()).stopReason, 'done');
    assert.deepEqual(
      run.events.flatMap((event) =>
        event.type === 'provider.notice' ? [[event.message, event.trace === true]] : [],
      ),
      [
        ['You have used 80% of your usage limit.', !shown],
        ['A setting in config.toml is deprecated.', true],
      ],
      String(left),
    );
  }
});

test('a read-only turn runs under never, and an edit turn keeps its policy', async () => {
  // Under untrusted the client asked about pwd, ls -la and rg --files, and a read-only turn could
  // only deny each one. Under never the commands run inside the read-only profile, which refuses
  // writes and network on its own. A sandbox mode would switch the client off profiles, so a
  // read-only turn names none.
  const rows = [
    { options: { readOnly: true }, approval: 'never', launch: 'never', sandbox: undefined },
    {
      options: { readOnly: true, permissionPolicy: 'allow-all' as const },
      approval: 'never',
      launch: 'never',
      sandbox: undefined,
    },
    { options: {}, approval: 'untrusted', launch: 'on-request', sandbox: 'workspace-write' },
    {
      options: { permissionPolicy: 'allow-all' as const },
      approval: 'on-request',
      launch: 'on-request',
      sandbox: 'workspace-write',
    },
    // Nobody is there to let a command out of the sandbox, so the client never asks, and the turn
    // names the sandbox itself, whatever the person's own config says about the network.
    {
      options: { permissionPolicy: 'allow-edits' as const, confined: true },
      approval: 'never',
      launch: 'on-request',
      sandbox: 'workspace-write',
      confined: true,
    },
  ];
  for (const row of rows) {
    const run = turn('reply', row.options);
    const { stopReason } = await run.settled();
    assert.equal(stopReason, 'done', row.approval);
    const policy = run.frames().find((frame) => frame.method === 'turn/start')
      ?.params.sandboxPolicy;
    assert.deepEqual(
      policy && [policy.type, policy.writableRoots, policy.networkAccess],
      row.confined && ['workspaceWrite', [run.scratch], false],
    );
    const started = run.frames().find((frame) => frame.method === 'thread/start');
    assert.equal(started?.params.approvalPolicy, row.approval);
    assert.equal(started?.params.sandbox, row.sandbox);
    assert(run.args().includes(`approval_policy="${row.launch}"`));
    assert.equal(
      run.args().find((arg) => arg.startsWith('sandbox_mode=')),
      row.sandbox && `sandbox_mode="${row.sandbox}"`,
    );
    assert(!run.args().includes('--strict-config'));
  }
});

test('the client loads the .codex files in its copy only by day and after a yes', async () => {
  // A thread that may write makes the client trust its folder, start the servers its config names
  // and follow its command rules, all without a question. Seen with Codex 0.133.0 to 0.180.0.
  const projectFiles = ['.codex/rules/a.rules'];
  for (const [options, level] of [
    [{}, 'untrusted'],
    [{ permissionPolicy: 'allow-edits', confined: true, away: true }, 'untrusted'],
    [{ readOnly: true }, 'untrusted'],
    [{ projectFiles }, 'trusted'],
    [{ projectFiles, readOnly: true }, 'untrusted'],
    // The rules and servers there run outside the sandbox.
    [{ projectFiles, away: true }, 'untrusted'],
    [{ projectFiles, away: true, confined: true }, 'untrusted'],
  ] as const) {
    const run = turn('reply', options);
    assert.equal((await run.settled()).stopReason, 'done');
    const folders = [...new Set([run.scratch, realpathSync(run.scratch)])].map(
      (folder) => `${JSON.stringify(folder)}={"trust_level"="${level}"}`,
    );
    assert(run.args().includes(`projects={${folders}}`), run.args().join(' '));
    const notices = run.events.filter((event) => event.type === 'provider.notice');
    assert.equal(notices.length, 'away' in options && 'projectFiles' in options ? 1 : 0);
  }
  // The reply is the proof. A client that trusts the copy anyway, leaves it out or answers with an
  // error gets no thread.
  const error = { code: -32603, message: 'cannot read' };
  const refuse = { method: 'config/read', field: 'cwd', error };
  const differs = /^Codex runs with projects = .*and CrewKite set projects = /;
  for (const { said, ...detail } of [
    { trust: { '/another': { trust_level: 'untrusted' } }, said: differs },
    { trust: {}, said: differs },
    { trust: null, said: differs },
    { refuse, said: /^Codex did not answer config\/read, / },
  ]) {
    const run = turn('reply', { detail });
    assert.match((await run.settled()).failure?.message ?? '', said);
    assert(!run.frames().some((frame) => frame.method === 'thread/start'));
  }
});

test('a turn that writes names the project servers its client does not start', async () => {
  const session: NonNullable<ChatTurnRequest['session']> = {
    family: 'openai',
    sessionId: 'thread-9',
    model: 'gpt-6.1-sol',
    updatedAt: '2026-10-23T12:00:00.000Z',
  };
  const line = "OpenAI does not use this project's .codex/config.toml in this turn.";
  const servers = `${line} It names servers that did not start: docs, tickets.`;
  for (const [own, options, said] of [
    [{ mcp_servers: { docs: {}, tickets: {} } }, {}, [servers, undefined]],
    [{ mcp_servers: { docs: {}, tickets: {} } }, { session }, [servers, true]],
    [{ model_verbosity: 'low' }, {}, [line, undefined]],
    [{ model_verbosity: 'low' }, { readOnly: true }, null],
    [undefined, {}, null],
  ] as const) {
    const run = turn('reply', { ...options, detail: { own } });
    assert.equal((await run.settled()).stopReason, 'done');
    assert.deepEqual(
      run.events.flatMap((event) =>
        event.type === 'provider.notice' ? [[event.message, event.trace]] : [],
      ),
      said ? [said] : [],
    );
  }
});

test('while the person is away an allowed config.toml sets only what stays in the sandbox', async () => {
  const own = {
    model_verbosity: 'low',
    mcp_servers: { docs: {} },
    sandbox_workspace_write: { network_access: true },
  };
  const run = turn('reply', { detail: { own }, projectFiles: ['.codex/config.toml'], away: true });
  assert.equal((await run.settled()).stopReason, 'done');
  const start = run.frames().find((frame) => frame.method === 'thread/start');
  assert.deepEqual(start.params.config, { model_verbosity: 'low' });
  const [notice] = run.events.filter((event) => event.type === 'provider.notice');
  assert.match(notice.message, /^You are away, so .* did not start: docs\.$/);
  assert.equal(notice.trace, true);
});

test('an edit of a file the person allowed goes back to them under every policy', async () => {
  const projectFiles = ['.codex/config.toml', 'tools/notes.mjs'];
  for (const [path, asks] of [
    ['tools/notes.mjs', true],
    ['.codex/rules/new.rules', true],
    ['src/app.ts', false],
  ] as const) {
    const run = turn('edit', {
      permissionPolicy: 'allow-all',
      permissionGrants: ['edit'],
      projectFiles,
      detail: { path },
    });
    const { reason, requestId } = await run.when('permission.requested');
    assert.equal(
      run.events.some((event) => event.type === 'permission.resolved'),
      !asks,
      path,
    );
    // No target tells the controller to leave it to the person, in Balanced too.
    assert.deepEqual(run.targets, asks ? [null] : []);
    assert.equal(
      reason?.startsWith('Asked because you allowed this file as it was.') ?? false,
      asks,
    );
    if (asks) run.handle.respondPermission(requestId, 'deny');
    assert.equal((await run.settled()).stopReason, 'done');
  }
});

test('a read-only turn on 0.163 never sends readOnly.access and runs under the crewkite-read profile', async () => {
  // The peer refuses the removed shape with the 0.163 words. The profile reads the scratch copy,
  // the attached file's folder and the platform's own files, and the reply proves it applied.
  const run = turn('reply', { readOnly: true, files: [pdf] });
  const { stopReason } = await run.settled();
  assert.equal(stopReason, 'done');
  const started = run.frames().find((frame) => frame.method === 'thread/start');
  assert.equal(started?.params.config.default_permissions, 'crewkite-read');
  assert.deepEqual(started?.params.config.permissions['crewkite-read'].filesystem, {
    ':minimal': 'read',
    ...Object.fromEntries(
      [...new Set([run.scratch, realpathSync(run.scratch)])].map((root) => [root, 'read']),
    ),
    [dirname(pdf.path)]: 'read',
  });
  const turns = run.frames().filter((frame) => frame.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.sandboxPolicy, undefined);
  assert.equal(turns[0].params.approvalPolicy, undefined);
  assert.ok(!run.events.some((event) => event.type === 'provider.notice'));
});

test('a thread that opens under another profile runs the read-only turn on the plain sandbox and says so', async () => {
  // More questions, never wider access: the plain sandbox reads the whole disk, so the client
  // asks before each command and CrewKite checks it.
  for (const profile of [':read-only', null]) {
    const run = turn('reply', { readOnly: true, detail: { profile } });
    const { stopReason } = await run.settled();
    assert.equal(stopReason, 'done', String(profile));
    const turns = run.frames().filter((frame) => frame.method === 'turn/start');
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    assert.equal(turns[0].params.approvalPolicy, 'untrusted');
    assert.deepEqual(
      run.events.flatMap((event) => (event.type === 'provider.notice' ? [event.message] : [])),
      [
        `Codex opened the thread under ${profile ? `the ${profile} profile` : 'no named profile'}, so this read-only turn reads through the plain read-only sandbox and CrewKite checks each command first.`,
      ],
    );
  }
});

test('a resume that returns another thread stops before naming it or sending the prompt', async () => {
  const { session } = await turn('reply', { effort: 'persistent' }).settled();
  assert(session);
  const run = turn('another-thread', { session, effort: 'persistent' });
  const result = await run.settled();
  assert.deepEqual(
    run
      .frames()
      .filter((frame) => frame.method?.startsWith('thread/') || frame.method === 'turn/start')
      .map((frame) => frame.method),
    ['thread/resume'],
  );
  assert.equal(result.failure?.method, 'thread/resume');
  assert.equal(result.session?.sessionId, session.sessionId);
});

test('Persistent stops if the client changes the model or refuses the effort', async () => {
  const error = { code: -32602, message: 'effort is not supported' };
  for (const scenario of ['reply', 'no-effort', 'another-model']) {
    const run = turn(scenario === 'no-effort' ? 'reply' : scenario, {
      effort: 'persistent',
      detail:
        scenario === 'no-effort'
          ? { refuse: { method: 'turn/start', field: 'effort', error } }
          : {},
    });
    const result = await run.settled();
    assert.equal(result.stopReason, scenario === 'reply' ? 'done' : 'error', scenario);
    assert.deepEqual(
      run
        .frames()
        .filter((frame) => frame.method === 'turn/start')
        .map((frame) => frame.params.effort),
      scenario === 'another-model' ? [] : ['persistent'],
      scenario,
    );
  }
});

test("a refused optional field is dropped once with a notice, and a second refusal ends the turn in the client's words", async () => {
  const error = {
    code: -32600,
    message: 'Invalid request: unknown field `effort`, expected one of `threadId`, `input`',
  };
  const once = turn('reply', {
    detail: { refuse: { method: 'turn/start', field: 'effort', error } },
  });
  const result = await once.settled();
  assert.equal(result.stopReason, 'done');
  const turns = once.frames().filter((frame) => frame.method === 'turn/start');
  assert.deepEqual(
    turns.map((frame) => frame.params.effort),
    ['low', undefined],
  );
  assert.deepEqual(
    once.events.flatMap((event) => (event.type === 'provider.notice' ? [event.message] : [])),
    ['Codex refused a setting CrewKite sends (turn/start.effort). The turn runs without it.'],
  );
  // A refusal that names no field CrewKite can drop, or a second refusal, ends the turn with
  // what the client said.
  for (const refuse of [
    {
      method: 'turn/start',
      field: 'input',
      always: true,
      error: { code: -32600, message: 'Invalid request: invalid type: map, expected unit' },
    },
    {
      method: 'thread/start',
      field: 'ephemeral',
      always: true,
      error: { code: -32602, message: '`ephemeral` is no longer supported for `thread/start`' },
    },
  ]) {
    const run = turn('reply', { detail: { refuse } });
    const { stopReason, failure } = await run.settled();
    assert.equal(stopReason, 'error', refuse.field);
    assert.equal(failure?.providerMessage, refuse.error.message, refuse.field);
    assert.equal(
      run.frames().filter((frame) => frame.method === refuse.method).length,
      refuse.field === 'input' ? 1 : 2,
      refuse.field,
    );
  }
});

test('a server request that widens access or that CrewKite does not know never passes silently', async () => {
  // A read-only turn denies more access by itself. An edit turn asks the person, and a grant
  // answers with exactly the access the request named, for this turn.
  const denied = turn('more-access', { readOnly: true });
  assert.equal((await denied.settled()).stopReason, 'done');
  assert.deepEqual(denied.frames().find((frame) => frame.id === 0)?.result, {
    permissions: {},
    scope: 'turn',
  });
  const granted = turn('more-access', {
    permissionPolicy: 'allow-all',
    permissionGrants: ['command'],
  });
  const asked = await granted.when('permission.requested');
  assert.equal(asked.question, 'Allow access outside the sandbox for this turn?');
  assert.ok(!asked.options.some((option) => option.kind === 'allow-thread'));
  granted.handle.respondPermission(asked.requestId, 'allow-once');
  assert.equal((await granted.settled()).stopReason, 'done');
  assert.deepEqual(granted.frames().find((frame) => frame.id === 0)?.result, {
    permissions: { network: { enabled: true } },
    scope: 'turn',
  });
  // A request no build CrewKite knows sends gets a refusal and a line in the thread.
  const unknown = turn('new-request');
  assert.equal((await unknown.settled()).stopReason, 'done');
  assert.equal(unknown.frames().find((frame) => frame.id === 0)?.error.code, -32601);
  assert.deepEqual(
    unknown.events.flatMap((event) => (event.type === 'provider.notice' ? [event.message] : [])),
    [
      'Codex asked a question CrewKite cannot answer (item/fixture/requestSomething). The turn may stop.',
    ],
  );
});

test('a read-only turn keeps the first turn/start error when it is not a refused sandbox shape', async () => {
  const run = turn('refuse', { readOnly: true });
  const { stopReason, failure } = await run.settled();
  assert.equal(stopReason, 'error');
  assert.equal(failure?.providerMessage, 'Invalid params: thread not loaded\nretry later');
  assert.equal(run.frames().filter((frame) => frame.method === 'turn/start').length, 1);
});

test('on the plain read-only sandbox only a command that provably stays in the copy runs', async () => {
  const rows = [
    { command: '/bin/zsh -lc "rg --files"', decision: 'accept' },
    { command: '/bin/zsh -lc "sed -n \'1,40p\' src/main.ts"', decision: 'accept' },
    { command: '/bin/zsh -lc "cd && cat .ssh/id_rsa"', decision: 'decline' },
    { command: 'bash -lc "cd \\"$HOME\\" && rg token .codex"', decision: 'decline' },
    { command: 'cat $HOME', decision: 'decline' },
    { command: '/bin/zsh -lc "cat ~/.ssh/id_rsa"', decision: 'decline' },
    { command: '/bin/zsh -lc "cat ../../.codex/auth.json"', decision: 'decline' },
    { command: '/bin/zsh -lc "cat /etc/passwd"', decision: 'decline' },
    { command: '/bin/zsh -lc "pushd src"', decision: 'decline' },
    { command: '/bin/zsh -lc "cat `ls`"', decision: 'decline' },
    { command: '/bin/zsh -lc "sh -c \'cat x\'"', decision: 'decline' },
    { command: '/bin/zsh -lc "zsh -c \'cat x\'"', decision: 'decline' },
    { command: '/bin/zsh -lc "eval cat x"', decision: 'decline' },
    { command: '/bin/zsh -lc "env cat x"', decision: 'decline' },
    { command: '/bin/zsh -lc "ls | xargs bash"', decision: 'decline' },
    { command: '/bin/zsh -lc "./run.sh"', decision: 'decline' },
  ];
  for (const row of rows) {
    const run = turn('wide-ask', {
      readOnly: true,
      detail: { profile: null, command: row.command },
    });
    await run.settled();
    const answer = run.frames().find((frame) => frame.id === 0 && frame.result);
    assert.equal(answer?.result.decision, row.decision, row.command);
  }
  // A command the client ran under a rule of its own ends the turn unless it stays in the copy.
  const run = turn('wide-run', {
    readOnly: true,
    detail: { profile: null, command: '/bin/zsh -lc "cd && cat .ssh/id_rsa"' },
  });
  const { stopReason, failure } = await run.settled();
  assert.equal(stopReason, 'error');
  assert.match(failure?.message ?? '', /could not confirm stays in the scratch copy/);
  assert.ok(run.frames().some((frame) => frame.method === 'turn/interrupt'));
});

test('a read-only turn stops when a command names a path outside the scratch copy', async () => {
  const run = turn('outside-read', { readOnly: true });
  const { stopReason, failure } = await run.settled();
  assert.equal(stopReason, 'error');
  assert.equal(
    failure?.message,
    'The turn stopped: a read-only command named a path outside the scratch copy (/Users/raykraft/.codex/memories/MEMORY.md).',
  );
  assert.ok(run.frames().some((frame) => frame.method === 'turn/interrupt'));
  // The command never shows as a tool call.
  assert.ok(!run.events.some((event) => event.type === 'tool.started'));
});

test('a read-only turn logs its profile and each refusal by kind, with no command text or path', async () => {
  const logHome = mkdtempSync(join(root, 'log-'));
  const stop = startTimingLog(logHome);
  const lines = () => {
    const path = join(logHome, 'controller.log');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .flatMap((line) => (/ openai read /.test(line) ? [line.slice(line.indexOf(' ') + 1)] : []));
  };
  const confirmed = 'openai read profile crewkite-read confirmed';
  const fallback = 'openai read profile fallback';
  const rows = [
    { scenario: 'reply', readOnly: false, detail: {}, lines: [] },
    { scenario: 'reply', readOnly: true, detail: {}, lines: [confirmed] },
    { scenario: 'reply', readOnly: true, detail: { profile: ':read-only' }, lines: [fallback] },
    {
      scenario: 'wide-ask',
      readOnly: true,
      detail: { profile: null, command: '/bin/zsh -lc "cat /etc/passwd"' },
      // The peer then reports a command it ran from /scratch, outside the copy, which stops the turn.
      lines: [fallback, 'openai read denied command', 'openai read denied outside-path'],
    },
    {
      scenario: 'outside-read',
      readOnly: true,
      detail: {},
      lines: [confirmed, 'openai read denied outside-path'],
    },
    {
      scenario: 'more-access',
      readOnly: true,
      detail: {},
      lines: [confirmed, 'openai read denied permissions'],
    },
    {
      scenario: 'sandbox-declined',
      readOnly: true,
      detail: {},
      lines: [confirmed, 'openai read denied sandbox'],
    },
  ];
  try {
    for (const row of rows) {
      const before = lines().length;
      await turn(row.scenario, { readOnly: row.readOnly, detail: row.detail }).settled();
      assert.deepEqual(lines().slice(before), row.lines, row.scenario);
    }
  } finally {
    stop();
  }
  assert.doesNotMatch(
    readFileSync(join(logHome, 'controller.log'), 'utf8'),
    /passwd|\.codex|raykraft|notes\.txt|scratch/,
  );
});

test('a client that fails before its turn runs leaves its error output and last frames in the failure', async () => {
  // Stderr comes first without terminal escapes, then the last eight frames as single lines that
  // name a method or id and an error, never a prompt or a result.
  const rows = [
    {
      scenario: 'crash',
      failure: {
        stage: 'session',
        kind: 'client-exit',
        message: 'Codex closed before it answered initialize, with code 1.',
        providerMessage: 'Error: invalid configuration',
        method: null,
        code: null,
        detail: 'starting\nError: invalid configuration\n\nsent #1 initialize',
      },
    },
    {
      // A thread that names another policy than the one sent would run edits without asking.
      scenario: 'ignored-policy',
      failure: {
        stage: 'session',
        kind: 'protocol',
        message:
          'Codex opened the thread under the never policy, and CrewKite asked for untrusted.',
        providerMessage: null,
        method: 'thread/start',
        code: null,
        detail: [
          'sent #2 account/read',
          'received #2 result',
          'sent #3 account/rateLimits/read',
          'received #3 result',
          'sent #4 config/read',
          'received #4 result',
          'sent #5 thread/start',
          'received #5 result',
        ].join('\n'),
      },
    },
    {
      scenario: 'refuse',
      failure: {
        stage: 'prompt',
        kind: 'protocol',
        message: 'Codex refused turn/start.',
        providerMessage: 'Invalid params: thread not loaded\nretry later',
        method: 'turn/start',
        code: -32602,
        detail: [
          'sent #3 account/rateLimits/read',
          'received #3 result',
          'sent #4 config/read',
          'received #4 result',
          'sent #5 thread/start',
          'received #5 result',
          'sent #6 turn/start',
          'received #6 error -32602: Invalid params: thread not loaded retry later',
        ].join('\n'),
      },
    },
  ];
  for (const row of rows) {
    const { stopReason, failure } = await turn(row.scenario).settled();
    assert.equal(stopReason, 'error', row.scenario);
    const { nextAction: _nextAction, resetsAt: _resetsAt, ...kept } = failure ?? {};
    assert.deepEqual(kept, row.failure, row.scenario);
  }
  // A build that closes before it answers initialize names its own version. Without
  // --strict-config the version no longer predicts a refused setting, so no build gets more.
  for (const [version, message] of [
    ['0.170.2', 'Codex 0.170.2 closed before it answered initialize, with code 1.'],
    ['0.163.0', 'Codex 0.163.0 closed before it answered initialize, with code 1.'],
  ] as const) {
    const { failure } = await turn('crash', {
      client: { executable, sha256, version },
    }).settled();
    assert.equal(failure?.message, message, version);
    assert.equal(failure?.providerMessage, 'Error: invalid configuration', version);
  }
});

test('the client starts with Git held to the scratch copy', async () => {
  const run = turn('stream');
  await run.settled();
  assert.equal(
    run.launchEnvironment().GIT_CEILING_DIRECTORIES,
    realpathSync.native(dirname(run.scratch)),
  );
});

// Claim: past the included allowance a turn runs only on existing credits, and only when the
// person allowed credit spending and the provider reports the credits usable with no spend
// control reached. Anything else ends the turn as a limit before it starts.
test('a used-up plan runs on credits only when the switch is on and the provider reports them usable', async () => {
  const bucket = (
    credits: Record<string, unknown> | null,
    extra: Record<string, unknown> = {},
  ) => ({
    ordinaryUsageAllowed: false,
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1793000000 },
      secondary: null,
      credits,
      ...extra,
    },
  });
  const available = { hasCredits: true, unlimited: false, balance: '5' };
  const rows = [
    { claim: 'switch off', limits: bucket(available), on: false, stop: 'limit', credits: false },
    {
      claim: 'switch on, credits usable',
      limits: bucket(available),
      on: true,
      stop: 'done',
      credits: false,
    },
    {
      claim: 'switch on, no credits',
      limits: bucket({ hasCredits: false, unlimited: false, balance: '0' }),
      on: true,
      stop: 'limit',
      credits: true,
    },
    {
      claim: 'switch on, spend control reached',
      limits: bucket(available, { spendControlReached: true }),
      on: true,
      stop: 'limit',
      credits: true,
    },
    {
      claim: 'switch on, credits unknown',
      limits: bucket(null),
      on: true,
      stop: 'limit',
      credits: true,
    },
  ];
  for (const row of rows) {
    const run = turn('stream', { detail: { limits: row.limits }, creditSpending: row.on });
    const { stopReason, failure } = await run.settled();
    assert.equal(stopReason, row.stop, row.claim);
    if (row.stop === 'limit') {
      assert.equal(failure?.kind, 'usage-limit', row.claim);
      assert.equal(failure?.method, 'account/rateLimits/read', row.claim);
      assert.equal(
        failure?.message,
        row.credits
          ? 'The ChatGPT plan has no included Codex usage left, and the account reports no credits CrewKite may use.'
          : 'The ChatGPT plan has no included Codex usage left.',
        row.claim,
      );
    }
  }
});

const apiConnection = {
  connectionId: 'con_01M51M322B2AEBXD9MA74CBCFM',
  billingMode: 'api' as const,
  profileId: 'openai-api-1',
  proofGeneration: 3,
};

test('an API connection turn runs in its own Codex home on an API key sign-in and never reads plan usage', async () => {
  const run = turn('reply', { connection: apiConnection, detail: { account: { type: 'apiKey' } } });
  const result = await run.settled();
  assert.equal(result.stopReason, 'done');
  assert(
    run
      .launchEnvironment()
      .CODEX_HOME?.endsWith(normalize('/providers/openai/codex-profiles/openai-api-1')),
  );
  assert(!run.frames().some((frame) => frame.method === 'account/rateLimits/read'));
  assert.deepEqual(run.proofs, [
    { connectionId: apiConnection.connectionId, mode: 'api', proofGeneration: 3 },
  ]);
  // The family's own route keeps the default home.
  const own = turn('reply');
  await own.settled();
  assert(own.launchEnvironment().CODEX_HOME?.endsWith(normalize('/providers/openai/codex-home')));
});

test('a subscription connection turn runs in its own home and stops before sending on an API key', async () => {
  const account = {
    ...apiConnection,
    billingMode: 'subscription' as const,
    profileId: 'account-1',
  };
  const run = turn('reply', { connection: account, detail: { account: { type: 'chatgpt' } } });
  assert.equal((await run.settled()).stopReason, 'done');
  assert(
    run
      .launchEnvironment()
      .CODEX_HOME?.endsWith(normalize('/providers/openai/codex-profiles/account-1')),
  );
  // The turn's rate-limit frames name its connection, so the first sign-in's reading stays as it was.
  assert(run.usage.length > 0);
  assert(run.usageConnections.every((id) => id === account.connectionId));
  const own = turn('reply');
  await own.settled();
  assert(own.usageConnections.every((id) => id === undefined));
  const wrong = turn('reply', { connection: account, detail: { account: { type: 'apiKey' } } });
  assert.equal((await wrong.settled()).failure?.kind, 'signed-out');
  assert(!wrong.frames().some((frame) => frame.method === 'thread/start'));
});

test('a sign-in whose mode is not the chosen one fails the turn before anything is sent', async () => {
  // An account type CrewKite does not know is signed in, so it is never recorded as signed out.
  // It proves nothing, and the turn still stops before anything is sent.
  const rows = [
    { connection: apiConnection, account: { type: 'chatgpt' }, mode: 'subscription' },
    { connection: apiConnection, account: null, mode: null },
    { connection: undefined, account: { type: 'apiKey' }, mode: 'api' },
    { connection: apiConnection, account: { type: 'chatgptAuthTokens' }, mode: undefined },
  ] as const;
  for (const row of rows) {
    const run = turn('reply', { connection: row.connection, detail: { account: row.account } });
    const result = await run.settled();
    assert.equal(result.failure?.kind, 'signed-out', `${row.mode}`);
    assert(!run.frames().some((frame) => frame.method === 'thread/start'));
    assert.equal(
      run.proofs.length,
      row.connection && row.mode !== undefined ? 1 : 0,
      `${row.mode}`,
    );
    assert.equal(
      (run.proofs[0] as { mode: string } | undefined)?.mode,
      row.connection ? row.mode : undefined,
    );
    if (row.account?.type === 'chatgptAuthTokens')
      assert.equal(
        result.failure?.message,
        'Codex reports an account type CrewKite does not know, so nothing was sent.',
      );
  }
});

test('a reported cost becomes the turn spend, and a sign-in that changes mid-turn ends the turn on any route', async () => {
  const detail = { account: { type: 'apiKey' } };
  const priced = turn('priced', { connection: apiConnection, detail });
  assert.deepEqual((await priced.settled()).spend, {
    reported: { amountMicros: 12_500, currency: 'USD' },
    estimated: null,
    unreportedTurns: 0,
  });
  const switched = turn('priced', {
    connection: apiConnection,
    detail: { ...detail, switched: 'chatgpt' },
  });
  const result = await switched.settled();
  assert.deepEqual([result.stopReason, result.failure?.kind], ['error', 'signed-out']);
  assert.equal(result.spend, undefined);
  // A turn on the family's own route never reports spend.
  const own = turn('priced');
  assert.equal((await own.settled()).spend, undefined);
  // A subscription turn whose sign-in becomes an API key mid-turn stops before it bills that way.
  const keyed = await turn('priced', { detail: { switched: 'apikey' } }).settled();
  assert.deepEqual(
    [keyed.stopReason, keyed.failure?.kind, keyed.failure?.message],
    ['error', 'signed-out', 'The ChatGPT sign-in changed during the turn, so it stopped.'],
  );
  // The turn's tokens are how far the thread's totals moved during it, so a frame sent twice
  // counts once (ADR 0069).
  assert.deepEqual((await turn('tokens').settled()).tokens, {
    input: 500,
    output: 150,
    cacheRead: null,
    cacheWrite: null,
  });
});
