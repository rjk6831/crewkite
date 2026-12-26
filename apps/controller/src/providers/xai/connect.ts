import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREWKITE_VERSION } from '@crewkite/contracts/version';
import { z } from 'zod';
import {
  AcpError,
  type AcpSpawn,
  chatAcpLimits,
  startAcpProcess,
  type XaiClientIdentity,
} from '../google/acp/client.ts';
import { planWait, readXaiBilling, type XaiPlanMiss, type XaiPlanReading } from './billing.ts';
import {
  assertXaiIdentity,
  XAI_LAUNCH_ARGS,
  XAI_LAUNCH_ENVIRONMENT,
  xaiAuthMethod,
  xaiConnectFailure,
  xaiTurnEnvironment,
} from './profile.ts';

const opened = z.object({
  authMethods: z.array(z.object({ id: z.string() })).optional(),
  agentCapabilities: z.record(z.string(), z.unknown()).optional(),
  _meta: z
    .object({
      modelState: z
        .object({
          availableModels: z.array(z.object({ modelId: z.string() })).optional(),
        })
        .optional(),
    })
    .optional(),
});
const session = z.object({
  models: z
    .object({ availableModels: z.array(z.object({ modelId: z.string() })).optional() })
    .optional(),
});

/**
 * Connect checks the sign-in and reads the model list. With `planDue` it also asks the client for
 * the plan reading. It sends no prompt and spends nothing. The work directory is removed when the
 * process ends.
 */
export async function connectXai(options: {
  client: XaiClientIdentity;
  environment: NodeJS.ProcessEnv;
  spawn?: AcpSpawn;
  signal?: AbortSignal;
  planDue?: () => boolean;
  /** How long the optional plan lookup may take. Tests shorten it. */
  planWaitMs?: number;
  onPlanMiss?: (cause: XaiPlanMiss) => void;
  monotonicNow?: () => number;
  now?: () => number;
}): Promise<{
  models: string[];
  capabilities: string[];
  method: string;
  plan: XaiPlanReading | null;
  /** False when the plan was not asked for, so a kept reading is not mistaken for a failed read. */
  planAsked: boolean;
}> {
  const environment = xaiTurnEnvironment(options.environment);
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'xai-connect-')));
  const groups: number[] = [];
  let reported: string | null = null;
  try {
    const timeoutMs = 30_000;
    const clock = options.monotonicNow ?? (() => performance.now());
    const start = clock();
    const running = startAcpProcess(
      {
        client: options.client,
        launch: {
          args: XAI_LAUNCH_ARGS,
          environment: XAI_LAUNCH_ENVIRONMENT,
          identity: assertXaiIdentity,
        },
        directory,
        environment,
        lifecycle: {
          beforePhase() {},
          owned(group) {
            groups.push(group);
          },
          quiescent() {},
        },
        timeoutMs,
        limits: chatAcpLimits,
        spawn: options.spawn,
        // grok streams `_x.ai/*` and session/update notifications around every reply. Connect
        // needs only the replies, so the client records them and goes on.
        unknownNotifications: 'record',
        rpcMessages: 'keep',
      },
      async (live) => {
        let step = 'initialize';
        try {
          const handshake = opened.parse(
            await live.request('initialize', {
              protocolVersion: 1,
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
              },
              clientInfo: { name: 'crewkite', version: CREWKITE_VERSION },
            }),
          );
          const methods = handshake.authMethods?.map((method) => method.id) ?? [];
          const methodId = xaiAuthMethod(methods);
          if (!methodId) {
            throw new Error(
              xaiConnectFailure({
                step,
                rpcMessage: `listed auth methods ${methods.join(', ') || 'none'}`,
              }),
            );
          }
          step = 'authenticate';
          await live.request('authenticate', { methodId });
          step = 'session/new';
          const created = session.parse(
            await live.request('session/new', { cwd: directory, mcpServers: [] }),
          );
          const listed = created.models?.availableModels?.map((model) => model.modelId) ?? [];
          const fromInit =
            handshake._meta?.modelState?.availableModels?.map((model) => model.modelId) ?? [];
          // The lookup is optional, so it gets a short wait of its own inside Connect's 30 s.
          const wait = planWait(timeoutMs, clock() - start, options.planWaitMs);
          // Reserve the minute only when the request can go out.
          const planAsked = wait > 0 && options.planDue?.() === true;
          const plan = planAsked
            ? await readXaiBilling(live, options.now ?? Date.now, wait, options.onPlanMiss)
            : null;
          return {
            models: listed.length ? listed : fromInit,
            capabilities: listedCapabilities(handshake.agentCapabilities),
            method: methodId,
            plan,
            planAsked,
          };
        } catch (error) {
          reported = connectReported(step, error);
          throw error;
        }
      },
    );
    const stop = () => running.stop();
    options.signal?.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) stop();
    const outcome = await running.result.finally(() =>
      options.signal?.removeEventListener('abort', stop),
    );
    if (reported) throw new Error(reported);
    if (outcome.reason)
      throw new Error(
        xaiConnectFailure({
          step: outcome.diagnostic?.method ?? outcome.reason,
          rpcCode: outcome.diagnostic?.rpcCode,
          rpcMessage: outcome.diagnostic?.rpcMessage,
          exitCode: outcome.exitCode,
        }),
      );
    return (
      outcome.metadata ?? {
        models: [],
        capabilities: [],
        method: 'none',
        plan: null,
        planAsked: false,
      }
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The capabilities the client turned on, as names: `loadSession`, or `promptCapabilities.image`
 * for one level down. Anything off or not a switch is left out.
 */
function listedCapabilities(listed: Record<string, unknown> | undefined): string[] {
  const names: string[] = [];
  for (const [key, value] of Object.entries(listed ?? {})) {
    if (value === true) names.push(key);
    else if (value && typeof value === 'object' && !Array.isArray(value))
      for (const [inner, on] of Object.entries(value))
        if (on === true) names.push(`${key}.${inner}`);
  }
  return names.filter((name) => name.length <= 80).slice(0, 64);
}

function connectReported(step: string, error: unknown): string {
  if (error instanceof Error && error.message.startsWith('Grok sign-in check failed'))
    return error.message;
  if (error instanceof AcpError)
    return xaiConnectFailure({
      step: error.diagnostic?.method ?? step,
      rpcCode: error.diagnostic?.rpcCode,
      rpcMessage: error.diagnostic?.rpcMessage,
    });
  return xaiConnectFailure({
    step,
    rpcMessage: error instanceof Error ? error.message : null,
  });
}
