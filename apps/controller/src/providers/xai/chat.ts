import { resolve } from 'node:path';
import type { AgentEvent, ChatFailure, ChatSession, ChatToolKind } from '@crewkite/contracts';
import { CREWKITE_VERSION } from '@crewkite/contracts/version';
import { z } from 'zod';
import {
  type ChatAdapter,
  type ChatTurnRequest,
  type ChatTurnResult,
  chatFailure,
  failedAs,
  limitPolicy,
  type PolicyLimit,
} from '../../chat/adapter.ts';
import { GO_ON, GO_ON_LIMIT, heldFailure } from '../../chat/away.ts';
import { CallTrail, dependencyReadAllowed } from '../../chat/dependency-read.ts';
import { googleMcpEntries } from '../../chat/mcp-servers.ts';
import { changesClientSettings } from '../../chat/night-files.ts';
import { attachedLine, attachedSection, stripTurnNotes } from '../../chat/prompt.ts';
import { fileInScratch } from '../../chat/read-only-command.ts';
import { withGitCeiling } from '../../host/git-ceiling.ts';
import { groupAbsent } from '../../host/worker.ts';
import {
  type AcpConnection,
  AcpError,
  type AcpSpawn,
  type AcpStderrSummary,
  chatAcpLimits,
  startAcpProcess,
  type XaiClientIdentity,
} from '../google/acp/client.ts';
import { historyBlock } from '../google/chat.ts';
import { permissionDetail } from '../google/permission-detail.ts';
import {
  addCounts,
  planWait,
  promptCounts,
  readXaiBilling,
  type XaiMeteredTurn,
  type XaiPlanReading,
} from './billing.ts';
import { decideModel } from './models.ts';
import { grokBroke, heldGrok, type NightHome, nightHome, nightStep } from './night-rules.ts';
import {
  assertXaiIdentity,
  XAI_EXPIRED,
  XAI_LAUNCH_ARGS,
  XAI_LAUNCH_ENVIRONMENT,
  XAI_MISSING,
  XAI_SIGN_IN,
  XAI_SIGN_IN_NEXT,
  XaiProofError,
  xaiAuthMethod,
  xaiConnectFailure,
  xaiTurnEnvironment,
} from './profile.ts';
import { withClientWords, type XaiHeard } from './words.ts';

const handshake = z.object({
  authMethods: z.array(z.object({ id: z.string() })).optional(),
  agentCapabilities: z.object({ loadSession: z.boolean().optional() }).optional(),
  _meta: z
    .object({
      modelState: z
        .object({ availableModels: z.array(z.object({ modelId: z.string() })).optional() })
        .optional(),
    })
    .optional(),
});
const sessionReply = z.object({
  sessionId: z.string().min(1),
  models: z
    .object({
      availableModels: z.array(z.object({ modelId: z.string() })).optional(),
    })
    .optional(),
});
const promptReply = z.object({ stopReason: z.string().optional() });
const asked = z.object({
  toolCall: z
    .object({
      toolCallId: z.string().optional(),
      kind: z.string().optional(),
      locations: z.array(z.object({ path: z.string() })).optional(),
      rawInput: z.unknown().optional(),
    })
    .optional(),
  options: z.array(z.object({ optionId: z.string(), name: z.string(), kind: z.string() })),
});

const call = z.object({ toolCall: z.unknown() });

/** One text event holds 64 KiB, so a longer reply goes out as more than one item. */
const TEXT_LIMIT = 65_536;
const TITLE_LIMIT = 1024;
const LABEL_LIMIT = 200;

const limitSignals = new Set(['quota', 'rate-limit', 'resource-exhausted']);

class TurnFailure extends Error {
  readonly failure: ChatFailure;
  constructor(failure: ChatFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

function signedOut(expired: boolean): ChatFailure {
  return chatFailure({
    stage: 'session',
    kind: 'signed-out',
    message: expired ? XAI_EXPIRED : XAI_SIGN_IN,
    nextAction: XAI_SIGN_IN_NEXT,
  });
}

function fromSignals(summary: AcpStderrSummary | null): ChatFailure | null {
  const kinds = new Set(summary?.signals.map((signal) => signal.kind) ?? []);
  if ([...kinds].some((kind) => limitSignals.has(kind)))
    return chatFailure({
      stage: 'prompt',
      kind: 'usage-limit',
      message: 'Grok reports that the usage allowance for this plan is used up.',
    });
  if (kinds.has('authentication')) return signedOut(true);
  return null;
}

function fromError(error: unknown, summary: AcpStderrSummary | null): ChatFailure {
  const signal = fromSignals(summary);
  if (signal) return signal;
  if (error instanceof TurnFailure) return error.failure;
  if (error instanceof AcpError && error.reason === 'authentication') return signedOut(true);
  if (error instanceof AcpError && (error.reason === 'launch' || error.reason === 'identity'))
    return chatFailure({
      stage: 'launch',
      kind: 'client-missing',
      message: XAI_MISSING,
      nextAction: 'Install it from the official Grok Build page, then Connect Grok.',
    });
  if (error instanceof AcpError && error.reason === 'deadline')
    return chatFailure({
      stage: 'prompt',
      kind: 'timeout',
      message: 'The turn ran past its time limit.',
    });
  return chatFailure({
    stage: 'prompt',
    kind: 'protocol',
    message: 'The Grok client sent something this app could not read.',
    providerMessage: error instanceof Error ? error.message.slice(0, 2000) : null,
  });
}

const kindOf = (value: unknown) => {
  if (value === 'read' || value === 'search' || value === 'edit') return value;
  // A delete or a move changes a file, so it follows the edit rules and the scratch paths.
  if (value === 'delete' || value === 'move') return 'edit' as const;
  if (value === 'execute') return 'command' as const;
  return 'other' as const;
};

/** Paths a call names in its input, so a move is checked at both ends. */
const inputPaths = (value: unknown): string[] => {
  if (!value || typeof value !== 'object') return [];
  const keys = [
    'path',
    'file_path',
    'filePath',
    'target_file',
    'source',
    'destination',
    'from',
    'to',
    'old_path',
    'new_path',
    'oldPath',
    'newPath',
  ];
  return keys.flatMap((key) => {
    const each = (value as Record<string, unknown>)[key];
    return typeof each === 'string' && each ? [each] : [];
  });
};

const optionKind = (value: unknown) => {
  if (value === 'allow_once') return 'allow-once' as const;
  if (value === 'allow_always') return 'allow-thread' as const;
  return 'deny' as const;
};

/**
 * Grok Build over ACP. The session runs in the scratch copy. A builder turn's asks are answered
 * by the thread's Permissions policy or go to the person. A read-only turn declines every edit
 * and command ask and keeps going. Authentication uses the method initialize lists. At night the
 * client starts from a home of CrewKite's, and a step it took without a yes ends the turn.
 */
export function xaiChatAdapter(deps: {
  resolve: (request: ChatTurnRequest) => XaiClientIdentity | null;
  spawn?: AcpSpawn;
  /** Ids the client listed. Empty until Connect has read them. */
  models?: () => readonly string[];
  /** How long the optional plan lookup may take. Tests shorten it. */
  planWaitMs?: number;
  /** The client did not keep to the rules of a night, so it gets no more turns in this one. */
  onBroke?: () => void;
  /** Where the plan reading and each turn's counts go (ADR 0082). Absent reads and keeps none. */
  usage?: {
    signInEpoch(): number;
    /** Connect and turns share the same one-minute interval. */
    planWriter(turnId: string): ((reading: XaiPlanReading | null) => void) | null;
    metered(turn: XaiMeteredTurn): void;
  };
}): ChatAdapter {
  return {
    family: 'xai',
    startTurn(request, emit) {
      const groups: number[] = [];
      let closed = false;
      let stopRun: (() => void) | undefined;
      let connection: AcpConnection | undefined;
      const pending = new Map<
        string,
        { rpc: string | number; callId: string | null; choice: Map<string, string> }
      >();
      // A policy change during the turn can only narrow what the adapter answers on its own.
      let limit: PolicyLimit = {
        policy: request.permissionPolicy,
        grants: request.permissionGrants ?? [],
      };
      let asks = 0;
      const atNight = request.nightRules === true;
      let home: NightHome | null = null;
      // The calls that got a yes. At night every other one has to end without a result.
      const allowed = new Set<string>();
      // A question of this prompt was refused, which ends the client's reply.
      let refused = false;
      let stopping = false;
      // What earlier tool_call updates said about each call, for an ask that leaves its kind out.
      const calls = new Map<string, { kind?: string; paths: string[]; trail: CallTrail }>();
      // The client names a call by its tool alone, and says in its next update what it is about.
      const unnamed = new Map<string, Record<string, unknown>>();
      // Diffs a call reported before it ended.
      const diffs = new Map<string, Extract<AgentEvent, { type: 'tool.completed' }>['diff']>();
      const send = (event: AgentEvent) => {
        if (!closed) emit(event);
      };
      const result = (async () => {
        send({
          type: 'turn.started',
          turnId: request.turnId,
          family: 'xai',
          model: request.selection.model,
          effort: request.selection.effort,
          role: request.role,
        });
        const state: {
          failure: ChatFailure | null;
          stop: ChatTurnResult['stopReason'];
        } = { failure: null, stop: 'error' };
        let assistant = '';
        let item = { id: 'text', text: '' };
        let items = 1;
        const closeText = () => {
          if (!item.text) return;
          send({
            type: 'text.completed',
            turnId: request.turnId,
            itemId: item.id,
            text: item.text,
          });
          item = { id: `text:${++items}`, text: '' };
        };
        let thought = '';
        let sessionId: string | null = null;
        let replay = false;
        const changed = new Set<string>();
        const heard: XaiHeard = { rpc: null };
        // The prompt's own error words. The connection keeps the first error it saw, which can be
        // a session/load failure the turn already recovered from.
        let promptWords: string | null = null;
        let counts: ReturnType<typeof promptCounts> = {
          tokens: null,
          total: null,
          context: null,
          costTicks: null,
        };
        const startedAt = request.now?.() ?? Date.now();
        const launchedAt = performance.now();
        const finish = (reason: ChatTurnResult['stopReason'], next: ChatFailure | null) => {
          if (closed) return;
          next = withClientWords(next, heard);
          if (next?.kind === 'usage-limit') reason = 'limit';
          state.stop = reason;
          state.failure = next;
          if (thought)
            send({ type: 'thinking.completed', turnId: request.turnId, itemId: 'think' });
          closeText();
          send({
            type: 'turn.completed',
            turnId: request.turnId,
            stopReason: reason,
            failure: next,
          });
          closed = true;
        };
        try {
          // With no saved list, the decision waits for the list the client sends before any prompt.
          const saved = deps.models?.() ?? [];
          const decision = saved.length
            ? decideModel(request.selection.model, request.creditSpending === true, saved)
            : ({ allowed: true, credit: false, line: null } as const);
          if (!decision.allowed) {
            finish(
              'error',
              chatFailure({
                stage: 'launch',
                kind: 'model-unavailable',
                message: decision.message,
              }),
            );
            return done(state.stop, state.failure, assistant, sessionId, changed, request);
          }
          let environment: NodeJS.ProcessEnv;
          try {
            environment = withGitCeiling(
              xaiTurnEnvironment(request.environment),
              request.scratch.directory,
              request.noRepository,
            );
          } catch (error) {
            finish(
              'error',
              chatFailure({
                stage: 'launch',
                kind: 'client-missing',
                message: error instanceof Error ? error.message : XAI_MISSING,
              }),
            );
            return done(state.stop, state.failure, assistant, sessionId, changed, request);
          }
          let client: XaiClientIdentity | null;
          try {
            client = deps.resolve(request);
          } catch (error) {
            if (!(error instanceof XaiProofError)) throw error;
            finish(
              'error',
              chatFailure({
                stage: 'launch',
                kind: 'client-missing',
                message: error.message,
                nextAction: 'This copy cannot run until the check passes.',
              }),
            );
            return done(state.stop, state.failure, assistant, sessionId, changed, request);
          }
          if (!client) {
            finish(
              'error',
              chatFailure({
                stage: 'launch',
                kind: 'client-missing',
                message: XAI_MISSING,
                nextAction: 'Install it from the official Grok Build page, then Connect Grok.',
              }),
            );
            return done(state.stop, state.failure, assistant, sessionId, changed, request);
          }
          if (atNight) {
            const why = heldGrok(client.version, environment.HOME ?? '');
            if (why) {
              finish('held', heldFailure(why));
              return done(state.stop, state.failure, assistant, sessionId, changed, request);
            }
            home = nightHome(request, environment.HOME ?? '');
          }
          const night = home;
          if (decision.line)
            send({
              type: 'provider.notice',
              turnId: request.turnId,
              level: 'info',
              message: decision.line,
            });
          const scratch = resolve(request.scratch.directory);
          const epoch = deps.usage?.signInEpoch();
          const running = startAcpProcess(
            {
              client,
              launch: {
                args: XAI_LAUNCH_ARGS,
                environment: { ...XAI_LAUNCH_ENVIRONMENT, ...night?.environment },
                identity: assertXaiIdentity,
              },
              directory: request.work.directory,
              environment,
              lifecycle: {
                beforePhase() {},
                owned(group) {
                  groups.push(group);
                },
                quiescent(group) {
                  if (!groupAbsent(group)) throw new Error('The Grok client is still running.');
                },
              },
              timeoutMs: Math.min(chatAcpLimits.maxTimeoutMs, Math.max(2000, request.deadlineMs)),
              limits: chatAcpLimits,
              spawn: deps.spawn,
              unknownNotifications: 'record',
              rpcMessages: 'keep',
            },
            async (live, onStop) => {
              try {
                connection = live;
                onStop(() => {
                  stopping = true;
                  if (sessionId) live.notify('session/cancel', { sessionId });
                });
                // grok also streams its own `_x.ai/*` notifications. Only session/update carries turn output.
                live.onNotification = (method, params) => {
                  if (replay || method !== 'session/update') return;
                  const update = z
                    .object({ update: z.record(z.string(), z.unknown()).optional() })
                    .safeParse(params).data?.update;
                  if (!update) return;
                  const sessionUpdate = update.sessionUpdate;
                  const content = z
                    .object({ content: z.object({ text: z.string() }).optional() })
                    .safeParse(update).data?.content;
                  if (sessionUpdate === 'agent_thought_chunk' && content?.text) {
                    thought += content.text;
                    send({
                      type: 'thinking.delta',
                      turnId: request.turnId,
                      itemId: 'think',
                      text: content.text,
                    });
                  } else if (sessionUpdate === 'agent_message_chunk' && content?.text) {
                    assistant += content.text;
                    if (item.text.length + content.text.length > TEXT_LIMIT) closeText();
                    item.text += content.text;
                    send({
                      type: 'text.delta',
                      turnId: request.turnId,
                      itemId: item.id,
                      text: content.text,
                    });
                  } else if (
                    sessionUpdate === 'tool_call' ||
                    sessionUpdate === 'tool_call_update'
                  ) {
                    const seen = z
                      .object({
                        toolCallId: z.string(),
                        kind: z.string().optional(),
                        locations: z.array(z.object({ path: z.string() })).optional(),
                        rawInput: z.unknown().optional(),
                      })
                      .safeParse(update).data;
                    if (seen) {
                      const before = calls.get(seen.toolCallId);
                      const trail = before?.trail ?? new CallTrail();
                      trail.note(seen);
                      calls.set(seen.toolCallId, {
                        kind:
                          before?.kind && seen.kind && before.kind !== seen.kind
                            ? 'other'
                            : (seen.kind ?? before?.kind),
                        paths: [
                          ...(before?.paths ?? []),
                          ...(seen.locations?.map((location) => location.path) ?? []),
                          ...inputPaths(seen.rawInput),
                        ],
                        trail,
                      });
                    }
                    const callId = String(update.toolCallId ?? 'tool');
                    const terminal = update.status === 'completed' || update.status === 'failed';
                    if (sessionUpdate === 'tool_call' && !update.kind && !terminal)
                      unnamed.set(callId, update);
                    else if (sessionUpdate === 'tool_call' || unnamed.has(callId)) {
                      const first = unnamed.get(callId);
                      unnamed.delete(callId);
                      send({
                        type: 'tool.started',
                        turnId: request.turnId,
                        callId,
                        kind: kindOf(update.kind),
                        // A shell command can be the title, and it can run to many lines.
                        title: String(update.title || first?.title || 'Tool').slice(0, TITLE_LIMIT),
                      });
                    }
                    const diff = z
                      .object({
                        content: z
                          .array(
                            z.object({
                              type: z.string(),
                              path: z.string().optional(),
                              oldText: z.string().nullish(),
                              newText: z.string().optional(),
                            }),
                          )
                          .optional(),
                      })
                      .safeParse(update)
                      .data?.content?.find((part) => part.type === 'diff');
                    if (diff?.path)
                      diffs.set(callId, {
                        path: diff.path,
                        additions: (diff.newText ?? '').split('\n').length,
                        deletions: (diff.oldText ?? '').split('\n').length,
                        patch: null,
                      });
                    // The first notice can carry the result. A notice with no status ends nothing.
                    if (!terminal) return;
                    const failed = update.status === 'failed';
                    if (atNight && !failed && !allowed.has(callId)) {
                      deps.onBroke?.();
                      state.failure ??= chatFailure({
                        stage: 'tool',
                        kind: 'protocol',
                        message:
                          'Grok did something without the question CrewKite asks for at night. CrewKite stopped the turn and gives Grok no more turns while you are away.',
                      });
                      live.fail(new AcpError('protocol'));
                    }
                    const made = failed ? undefined : diffs.get(callId);
                    if (made) changed.add(made.path);
                    send({
                      type: 'tool.completed',
                      turnId: request.turnId,
                      callId,
                      status: failed ? 'error' : 'ok',
                      ...(made ? { diff: made } : {}),
                    });
                  }
                };
                live.onRequest = (id, method, params) => {
                  // initialize offers no file or terminal service, so a request for one is a
                  // client this app cannot run. It ends the turn with a line that says so.
                  if (method.startsWith('fs/') || method.startsWith('terminal/')) {
                    state.failure = chatFailure({
                      stage: 'tool',
                      kind: 'protocol',
                      message:
                        'The Grok client asked for a file or terminal service CrewKite does not allow.',
                    });
                    live.fail(new AcpError('protocol'));
                    return;
                  }
                  if (method !== 'session/request_permission') return;
                  const ask = asked.safeParse(params).data;
                  if (!ask?.options.length) {
                    // Without an answer the client waits until the turn runs out of time.
                    live.respond(id, { outcome: { outcome: 'cancelled' } });
                    refused = true;
                    send({
                      type: 'provider.notice',
                      turnId: request.turnId,
                      level: 'warning',
                      message:
                        'Grok sent a permission request this app could not read. It was declined.',
                    });
                    return;
                  }
                  const callId = ask.toolCall?.toolCallId;
                  // The rules of a night ask about each read too. One in the copy needs nobody, so
                  // the thread shows no question.
                  const once = ask.options.find((option) => option.kind === 'allow_once');
                  if (
                    atNight &&
                    callId &&
                    once &&
                    nightStep(call.safeParse(params).data?.toolCall, request)
                  ) {
                    allowed.add(callId);
                    live.respond(id, { outcome: { outcome: 'selected', optionId: once.optionId } });
                    return;
                  }
                  const requestId = `${request.turnId}:permission:${++asks}`;
                  const earlier = callId ? calls.get(callId) : undefined;
                  // A later read label cannot clear an earlier edit on the same call.
                  const rawKind = ask.toolCall?.kind;
                  const kind =
                    earlier?.kind && earlier.kind !== rawKind ? 'other' : kindOf(rawKind);
                  const options = ask.options.map((option) => ({
                    id: option.optionId,
                    // An always-allow choice can quote the whole command.
                    label: (option.name || option.kind).slice(0, LABEL_LIMIT),
                    kind: optionKind(option.kind),
                  }));
                  const paths = [
                    ...(ask.toolCall?.locations?.map((location) => location.path) ?? []),
                    ...inputPaths(ask.toolCall?.rawInput),
                    ...(earlier?.paths ?? []),
                  ];
                  const inside =
                    paths.length > 0 &&
                    (rawKind !== 'move' ||
                      new Set(paths.map((path) => resolve(scratch, path))).size >= 2) &&
                    paths.every(
                      (path) =>
                        resolve(scratch, path) !== scratch &&
                        fileInScratch(scratch, path) &&
                        !(atNight && changesClientSettings(scratch, path)),
                    );
                  const option = (wanted: string) => options.find((each) => each.kind === wanted);
                  // An automatic answer takes the one-time option only. With no allow_once offered,
                  // the ask goes to the person, so a one-time answer never becomes allow_always.
                  const allow = option('allow-once');
                  // Review and advice turns read only, whatever the policy says. Only a known read
                  // or search may proceed there. Edits, deletes, moves, commands, unknown kinds and
                  // a missing kind are declined before grants or the policy are read.
                  const refuses = request.readOnly === true && kind !== 'read' && kind !== 'search';
                  const permitted =
                    allow &&
                    (kind === 'edit'
                      ? (limit.policy === 'allow-edits' || limit.policy === 'allow-all') && inside
                      : !atNight && kind !== 'other' && limit.policy === 'allow-all');
                  const granted =
                    kind !== 'other' &&
                    (!atNight || kind === 'edit') &&
                    limit.grants.includes(kind as ChatToolKind) &&
                    (kind !== 'edit' || inside)
                      ? allow
                      : undefined;
                  // Under Allow all a turn that only reads may read the project's installed
                  // packages without asking.
                  const trail = earlier?.trail ?? new CallTrail();
                  if (ask.toolCall) trail.note(ask.toolCall);
                  const dependency = dependencyReadAllowed(request, trail) ? allow : undefined;
                  const automatic = refuses
                    ? options.find((_, i) => ask.options[i]?.kind === 'reject_once')
                    : (granted ?? (permitted ? allow : dependency));
                  if (!automatic && !refuses)
                    pending.set(requestId, {
                      rpc: id,
                      callId: callId ?? null,
                      choice: new Map(options.map((each) => [each.id, each.kind])),
                    });
                  send({
                    type: 'permission.requested',
                    turnId: request.turnId,
                    requestId,
                    callId: callId ?? null,
                    question: 'Grok asks before it continues.',
                    detail: permissionDetail(
                      call.safeParse(params).data?.toolCall,
                      new Set(paths),
                      scratch,
                    ),
                    options,
                    kind,
                  });
                  if (refuses) refused = true;
                  else if (automatic && callId) allowed.add(callId);
                  if (automatic) {
                    live.respond(id, { outcome: { outcome: 'selected', optionId: automatic.id } });
                    send({
                      type: 'permission.resolved',
                      turnId: request.turnId,
                      requestId,
                      choice: automatic.id,
                      answeredBy: refuses ? 'read-only' : granted ? 'thread-grant' : 'policy',
                    });
                  } else if (refuses) {
                    // No reject option to pick, so the ask is cancelled, and the thread says why.
                    live.respond(id, { outcome: { outcome: 'cancelled' } });
                    send({
                      type: 'permission.resolved',
                      turnId: request.turnId,
                      requestId,
                      choice: 'cancelled',
                      answeredBy: 'read-only',
                    });
                    send({
                      type: 'provider.notice',
                      turnId: request.turnId,
                      level: 'info',
                      message:
                        'Grok asked to edit or run a command. This turn only reads, so it declined.',
                    });
                  }
                };
                const opened = handshake.parse(
                  await live.request('initialize', {
                    protocolVersion: 1,
                    clientCapabilities: {
                      fs: { readTextFile: false, writeTextFile: false },
                      terminal: false,
                    },
                    clientInfo: { name: 'crewkite', version: CREWKITE_VERSION },
                  }),
                );
                const methods = opened.authMethods?.map((method) => method.id) ?? [];
                // `grok.com` can open a sign-in in the browser, and nobody is here for it.
                if (atNight && !methods.includes('cached_token'))
                  throw new TurnFailure(signedOut(false));
                const methodId = atNight ? 'cached_token' : xaiAuthMethod(methods);
                if (!methodId)
                  throw new TurnFailure(
                    chatFailure({
                      stage: 'session',
                      kind: 'signed-out',
                      message: xaiConnectFailure({
                        step: 'initialize',
                        rpcMessage: `listed auth methods ${methods.join(', ') || 'none'}`,
                      }),
                      nextAction: XAI_SIGN_IN_NEXT,
                    }),
                  );
                await live.request('authenticate', { methodId });
                const mcpServers = atNight ? [] : googleMcpEntries(request.mcp);
                const prior = request.session?.family === 'xai' ? request.session : null;
                let offered: string[] | undefined;
                if (prior && opened.agentCapabilities?.loadSession) {
                  replay = true;
                  try {
                    const loaded = await live.request('session/load', {
                      sessionId: prior.sessionId,
                      cwd: scratch,
                      mcpServers,
                    });
                    offered = sessionReply
                      .pick({ models: true })
                      .nullish()
                      .parse(loaded)
                      ?.models?.availableModels?.map((model) => model.modelId);
                    sessionId = prior.sessionId;
                  } catch (error) {
                    if (live.failed) throw error;
                    sessionId = null;
                  } finally {
                    replay = false;
                  }
                }
                let listed =
                  offered ??
                  opened._meta?.modelState?.availableModels?.map((model) => model.modelId) ??
                  (sessionId ? saved : []);
                const fresh = !sessionId;
                if (fresh && prior)
                  send({
                    type: 'provider.notice',
                    turnId: request.turnId,
                    level: 'warning',
                    message: 'Previous session could not be resumed; started a new one.',
                    trace: true,
                  });
                if (fresh) {
                  const session = sessionReply.parse(
                    await live.request('session/new', { cwd: scratch, mcpServers }),
                  );
                  sessionId = session.sessionId;
                  listed = session.models?.availableModels?.map((model) => model.modelId) ?? listed;
                }
                {
                  const late = decideModel(
                    request.selection.model,
                    request.creditSpending === true,
                    listed,
                  );
                  if (!late.allowed)
                    throw new TurnFailure(
                      chatFailure({
                        stage: 'launch',
                        kind: 'model-unavailable',
                        message: late.message,
                      }),
                    );
                  if (late.line && !decision.line)
                    send({
                      type: 'provider.notice',
                      turnId: request.turnId,
                      level: 'info',
                      message: late.line,
                    });
                }
                if (night && !night.taken()) {
                  deps.onBroke?.();
                  throw new TurnFailure(heldFailure(grokBroke));
                }
                await live.request('session/set_model', {
                  sessionId,
                  modelId: request.selection.model,
                });
                // A new session reads the instructions in front of its first message. One that takes
                // the place of a lost session reads the conversation too, and its instructions hold
                // the notes the message carried for the old one.
                const text = [
                  ...(fresh ? [request.systemContext] : []),
                  ...(fresh && prior ? [historyBlock(request.history)] : []),
                  fresh && prior ? stripTurnNotes(request.prompt) : request.prompt,
                  attachedSection(
                    (request.files ?? [])
                      .filter((file) => !file.earlier)
                      .map((file) => attachedLine(file.attachment, `Path: ${file.path}`)),
                  ),
                ];
                const prompt = async (words: string) => {
                  refused = false;
                  try {
                    return await live.request('session/prompt', {
                      sessionId,
                      prompt: [{ type: 'text', text: words }],
                    });
                  } catch (error) {
                    promptWords =
                      error instanceof AcpError ? (error.diagnostic?.rpcMessage ?? null) : null;
                    throw error;
                  }
                };
                let reply = await prompt(text.filter(Boolean).join('\n\n'));
                let prompted = promptReply.parse(reply);
                counts = promptCounts(reply);
                // The client ends its reply at a refused question. On a turn that only reads CrewKite
                // refuses by itself, so that one goes on by day too.
                const cutShort = () =>
                  (atNight || request.readOnly === true) &&
                  refused &&
                  !stopping &&
                  prompted.stopReason === 'cancelled';
                try {
                  for (let more = 0; more < GO_ON_LIMIT && cutShort(); more++) {
                    closeText();
                    reply = await prompt(GO_ON);
                    prompted = promptReply.parse(reply);
                    counts = addCounts(counts, promptCounts(reply));
                  }
                } finally {
                  // A failed follow-up still leaves the earlier replies on the bill.
                  deps.usage?.metered({
                    at: new Date(request.now?.() ?? Date.now()).toISOString(),
                    tokens: counts.total,
                    ms: Math.max(0, (request.now?.() ?? Date.now()) - startedAt),
                    costTicks: counts.costTicks,
                  });
                }
                const wait = planWait(
                  Math.min(chatAcpLimits.maxTimeoutMs, Math.max(2000, request.deadlineMs)),
                  performance.now() - launchedAt,
                  deps.planWaitMs,
                );
                // The old client can finish after sign-out and reconnect. Its balance
                // belongs to the sign-in that launched it.
                const savePlan =
                  wait > 0 &&
                  deps.usage &&
                  epoch === deps.usage.signInEpoch() &&
                  deps.usage.planWriter(request.turnId);
                if (savePlan)
                  savePlan(await readXaiBilling(live, () => request.now?.() ?? Date.now(), wait));
                if (prompted.stopReason === 'end_turn' || cutShort()) state.stop = 'done';
                else if (prompted.stopReason === 'cancelled') state.stop = 'stopped';
                else
                  throw new TurnFailure(
                    chatFailure({
                      stage: 'finish',
                      kind: 'protocol',
                      message: 'The Grok client ended the turn without a result CrewKite accepts.',
                    }),
                  );
              } catch (error) {
                if (!state.failure)
                  state.failure =
                    error instanceof TurnFailure ? error.failure : fromError(error, null);
              }
            },
          );
          stopRun = running.stop;
          const outcome = await running.result;
          heard.rpc = promptWords ?? outcome.diagnostic?.rpcMessage ?? null;
          const signal = fromSignals(outcome.stderrSummary);
          if (signal) finish(failedAs(signal), signal);
          else if (state.failure) finish(failedAs(state.failure), state.failure);
          else if (state.stop === 'stopped' || outcome.reason === 'stopped')
            finish('stopped', null);
          else if (state.stop === 'done' && outcome.reason === null) finish('done', null);
          else if (outcome.reason === 'authentication') finish('error', signedOut(true));
          else
            finish(
              'error',
              fromError(new AcpError(outcome.reason ?? 'protocol'), outcome.stderrSummary),
            );
        } catch (error) {
          const mapped = fromError(error, null);
          finish(failedAs(mapped), mapped);
        } finally {
          try {
            home?.close();
          } catch {
            // The next night writes the home anew.
          }
        }
        return {
          ...done(state.stop, state.failure, assistant, sessionId, changed, request),
          ...(counts.tokens ? { tokens: counts.tokens } : {}),
          ...(counts.context !== null
            ? { usage: { usedTokens: counts.context, capacityTokens: null } }
            : {}),
        };
      })();
      return {
        groups,
        result,
        respondPermission(requestId, choice) {
          const entry = pending.get(requestId);
          if (!entry || !connection || !entry.choice.has(choice)) return;
          pending.delete(requestId);
          const yes = entry.choice.get(choice) !== 'deny';
          if (!yes) refused = true;
          else if (entry.callId) allowed.add(entry.callId);
          try {
            connection.respond(entry.rpc, { outcome: { outcome: 'selected', optionId: choice } });
          } catch {
            return;
          }
          send({ type: 'permission.resolved', turnId: request.turnId, requestId, choice });
        },
        setPermissionPolicy(policy, grants) {
          limit = limitPolicy(limit, { policy, grants });
        },
        stop() {
          stopRun?.();
        },
      };
    },
  };
}

function done(
  stopReason: ChatTurnResult['stopReason'],
  failure: ChatFailure | null,
  assistant: string,
  sessionId: string | null,
  changed: Set<string>,
  request: ChatTurnRequest,
): ChatTurnResult {
  const session: ChatSession | null = sessionId
    ? {
        family: 'xai',
        sessionId,
        model: request.selection.model,
        updatedAt: new Date(request.now?.() ?? Date.now()).toISOString(),
      }
    : null;
  return {
    stopReason,
    failure,
    assistantText: assistant,
    session,
    usage: null,
    changedPaths: [...changed],
  };
}
