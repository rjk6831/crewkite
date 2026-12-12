import { resolve } from 'node:path';
import type { AgentEvent, ChatFailure, ChatSession } from '@crewkite/contracts';
import { z } from 'zod';
import { type ChatAdapter, type ChatTurnRequest, chatFailure } from '../../chat/adapter.ts';
import { googleMcpEntries } from '../../chat/mcp-servers.ts';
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
import { permissionDetail } from '../google/permission-detail.ts';
import { decideModel } from './models.ts';
import {
  assertXaiIdentity,
  XAI_BUILDER,
  XAI_BUILDER_NEXT,
  XAI_EXPIRED,
  XAI_LAUNCH_ARGS,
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
  if (value === 'execute') return 'command' as const;
  return 'other' as const;
};

const optionKind = (value: unknown) => {
  if (value === 'allow_once') return 'allow-once' as const;
  if (value === 'allow_always') return 'allow-thread' as const;
  return 'deny' as const;
};

/**
 * Grok Build over ACP. Builder turns stay closed until a session proves a mode that asks
 * before edits. Read-only turns run. Authentication uses the method initialize lists.
 */
export function xaiChatAdapter(deps: {
  resolve: (request: ChatTurnRequest) => XaiClientIdentity | null;
  spawn?: AcpSpawn;
  /** Ids the client listed. Empty until Connect has read them. */
  models?: () => readonly string[];
}): ChatAdapter {
  return {
    family: 'xai',
    startTurn(request, emit) {
      const groups: number[] = [];
      let closed = false;
      let stopRun: (() => void) | undefined;
      let connection: AcpConnection | undefined;
      const pending = new Map<string, { rpc: string | number; choice: Map<string, string> }>();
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
          stop: 'done' | 'stopped' | 'limit' | 'error';
        } = { failure: null, stop: 'error' };
        let assistant = '';
        let thought = '';
        let sessionId: string | null = null;
        let replay = false;
        const changed = new Set<string>();
        const heard: XaiHeard = { rpc: null };
        const finish = (
          reason: 'done' | 'stopped' | 'limit' | 'error',
          next: ChatFailure | null,
        ) => {
          if (closed) return;
          next = withClientWords(next, heard);
          if (next?.kind === 'usage-limit') reason = 'limit';
          state.stop = reason;
          state.failure = next;
          if (thought)
            send({ type: 'thinking.completed', turnId: request.turnId, itemId: 'think' });
          if (assistant)
            send({
              type: 'text.completed',
              turnId: request.turnId,
              itemId: 'text',
              text: assistant,
            });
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
            environment = xaiTurnEnvironment(request.environment);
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
          if (decision.line)
            send({
              type: 'provider.notice',
              turnId: request.turnId,
              level: 'info',
              message: decision.line,
            });
          const scratch = resolve(request.scratch.directory);
          const running = startAcpProcess(
            {
              client,
              launch: {
                args: XAI_LAUNCH_ARGS,
                environment: {},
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
                    send({
                      type: 'text.delta',
                      turnId: request.turnId,
                      itemId: 'text',
                      text: content.text,
                    });
                  } else if (sessionUpdate === 'tool_call') {
                    send({
                      type: 'tool.started',
                      turnId: request.turnId,
                      callId: String(update.toolCallId ?? 'tool'),
                      kind: kindOf(update.kind),
                      title: String(update.title ?? 'Tool'),
                    });
                  } else if (sessionUpdate === 'tool_call_update') {
                    const diff = z
                      .object({
                        content: z
                          .array(
                            z.object({
                              type: z.string(),
                              path: z.string().optional(),
                              oldText: z.string().optional(),
                              newText: z.string().optional(),
                            }),
                          )
                          .optional(),
                      })
                      .safeParse(update)
                      .data?.content?.find((part) => part.type === 'diff');
                    if (diff?.path) changed.add(diff.path);
                    send({
                      type: 'tool.completed',
                      turnId: request.turnId,
                      callId: String(update.toolCallId ?? 'tool'),
                      status: update.status === 'failed' ? 'error' : 'ok',
                      ...(diff?.path
                        ? {
                            diff: {
                              path: diff.path,
                              additions: (diff.newText ?? '').split('\n').length,
                              deletions: (diff.oldText ?? '').split('\n').length,
                              patch: null,
                            },
                          }
                        : {}),
                    });
                  }
                };
                live.onRequest = (id, method, params) => {
                  if (method.startsWith('fs/') || method.startsWith('terminal/')) {
                    state.failure = chatFailure({
                      stage: 'tool',
                      kind: 'protocol',
                      message:
                        'The Grok client asked for a file or terminal service this preview does not allow.',
                    });
                    live.fail(new AcpError('protocol'));
                    return;
                  }
                  if (method !== 'session/request_permission') return;
                  const options = z
                    .array(z.object({ optionId: z.string(), name: z.string(), kind: z.string() }))
                    .safeParse(
                      z.object({ options: z.unknown() }).safeParse(params).data?.options,
                    ).data;
                  if (!options?.length) return;
                  const requestId = `perm-${pending.size + 1}`;
                  const choice = new Map(options.map((option) => [option.optionId, option.kind]));
                  pending.set(requestId, { rpc: id, choice });
                  const tool = z
                    .object({
                      toolCall: z.object({ toolCallId: z.string().optional() }).optional(),
                    })
                    .safeParse(params).data?.toolCall;
                  send({
                    type: 'permission.requested',
                    turnId: request.turnId,
                    requestId,
                    callId: tool?.toolCallId ?? null,
                    question: 'Grok asks before it continues.',
                    detail: permissionDetail(
                      z.object({ toolCall: z.unknown() }).safeParse(params).data?.toolCall,
                      new Set(),
                      scratch,
                    ),
                    options: options.map((option) => ({
                      id: option.optionId,
                      label: option.name,
                      kind: optionKind(option.kind),
                    })),
                    kind: 'edit',
                  });
                  if (request.readOnly) {
                    pending.delete(requestId);
                    live.respond(id, { outcome: { outcome: 'cancelled' } });
                    send({
                      type: 'permission.resolved',
                      turnId: request.turnId,
                      requestId,
                      choice: 'cancelled',
                      answeredBy: 'read-only',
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
                    clientInfo: { name: 'crewkite', version: '1.0.0' },
                  }),
                );
                const methods = opened.authMethods?.map((method) => method.id) ?? [];
                const methodId = xaiAuthMethod(methods);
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
                const mcpServers =
                  request.threadTools === false ? [] : googleMcpEntries(request.mcp);
                const prior = request.session?.family === 'xai' ? request.session : null;
                if (prior && opened.agentCapabilities?.loadSession) {
                  replay = true;
                  try {
                    await live.request('session/load', {
                      sessionId: prior.sessionId,
                      cwd: scratch,
                      mcpServers,
                    });
                    sessionId = prior.sessionId;
                  } catch (error) {
                    if (live.failed) throw error;
                    sessionId = null;
                  } finally {
                    replay = false;
                  }
                }
                let listed =
                  opened._meta?.modelState?.availableModels?.map((model) => model.modelId) ?? [];
                if (!sessionId) {
                  const session = sessionReply.parse(
                    await live.request('session/new', { cwd: scratch, mcpServers }),
                  );
                  sessionId = session.sessionId;
                  listed = session.models?.availableModels?.map((model) => model.modelId) ?? listed;
                }
                if (!saved.length) {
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
                  if (late.line)
                    send({
                      type: 'provider.notice',
                      turnId: request.turnId,
                      level: 'info',
                      message: late.line,
                    });
                }
                if (!request.session || request.session.sessionId !== sessionId) {
                  if (listed.includes(request.selection.model))
                    await live.request('session/set_model', {
                      sessionId,
                      modelId: request.selection.model,
                    });
                } else if (request.selection.model) {
                  await live.request('session/set_model', {
                    sessionId,
                    modelId: request.selection.model,
                  });
                }
                // No probe has named a mode that asks before edits, so a builder turn stops here.
                if (!request.readOnly) throw new TurnFailure(readOnlyBuilder());
                const prompted = promptReply.parse(
                  await live.request('session/prompt', {
                    sessionId,
                    prompt: [{ type: 'text', text: request.prompt }],
                  }),
                );
                if (prompted.stopReason === 'cancelled') state.stop = 'stopped';
                else if (prompted.stopReason === 'end_turn') state.stop = 'done';
                else
                  throw new TurnFailure(
                    chatFailure({
                      stage: 'finish',
                      kind: 'protocol',
                      message:
                        'The Grok client ended the turn without a result this preview accepts.',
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
          heard.rpc = outcome.diagnostic?.rpcMessage ?? null;
          const signal = fromSignals(outcome.stderrSummary);
          if (signal) finish(signal.kind === 'usage-limit' ? 'limit' : 'error', signal);
          else if (state.failure)
            finish(state.failure.kind === 'usage-limit' ? 'limit' : 'error', state.failure);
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
          finish(mapped.kind === 'usage-limit' ? 'limit' : 'error', mapped);
        }
        return done(state.stop, state.failure, assistant, sessionId, changed, request);
      })();
      return {
        groups,
        result,
        respondPermission(requestId, choice) {
          const entry = pending.get(requestId);
          if (!entry || !connection || !entry.choice.has(choice)) return;
          pending.delete(requestId);
          try {
            connection.respond(entry.rpc, { outcome: { outcome: 'selected', optionId: choice } });
          } catch {
            return;
          }
          send({ type: 'permission.resolved', turnId: request.turnId, requestId, choice });
        },
        stop() {
          stopRun?.();
        },
      };
    },
  };
}

function readOnlyBuilder(): ChatFailure {
  return chatFailure({
    stage: 'session',
    kind: 'protocol',
    message: XAI_BUILDER,
    nextAction: XAI_BUILDER_NEXT,
  });
}

function done(
  stopReason: 'done' | 'stopped' | 'limit' | 'error',
  failure: ChatFailure | null,
  assistant: string,
  sessionId: string | null,
  changed: Set<string>,
  request: ChatTurnRequest,
) {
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
