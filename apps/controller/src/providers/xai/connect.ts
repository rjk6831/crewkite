import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  AcpError,
  type AcpSpawn,
  chatAcpLimits,
  startAcpProcess,
  type XaiClientIdentity,
} from '../google/acp/client.ts';
import {
  assertXaiIdentity,
  XAI_LAUNCH_ARGS,
  xaiAuthMethod,
  xaiConnectFailure,
  xaiTurnEnvironment,
} from './profile.ts';
import { listeningSpawn, type XaiHeard } from './words.ts';

const opened = z.object({
  authMethods: z.array(z.object({ id: z.string() })).optional(),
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
 * Connect checks the sign-in and reads the model list. It sends no prompt and spends nothing.
 * The work directory is removed when the process ends.
 */
export async function connectXai(options: {
  client: XaiClientIdentity;
  environment: NodeJS.ProcessEnv;
  spawn?: AcpSpawn;
}): Promise<{ models: string[] }> {
  const environment = xaiTurnEnvironment(options.environment);
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'xai-connect-')));
  const groups: number[] = [];
  let reported: string | null = null;
  const heard: XaiHeard = { rpc: null };
  try {
    const running = startAcpProcess(
      {
        client: options.client,
        launch: { args: XAI_LAUNCH_ARGS, environment: {}, identity: assertXaiIdentity },
        directory,
        environment,
        lifecycle: {
          beforePhase() {},
          owned(group) {
            groups.push(group);
          },
          quiescent() {},
        },
        timeoutMs: 30_000,
        limits: chatAcpLimits,
        spawn: listeningSpawn(options.spawn, heard),
      },
      async (live) => {
        // grok streams `_x.ai/*` and session/update notifications around every reply. Connect
        // needs only the replies, so the notifications are read and dropped.
        live.onNotification = () => {};
        let step = 'initialize';
        try {
          const handshake = opened.parse(
            await live.request('initialize', {
              protocolVersion: 1,
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
              },
              clientInfo: { name: 'crewkite', version: '1.0.0' },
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
          return listed.length ? listed : fromInit;
        } catch (error) {
          reported = connectReported(step, error, heard.rpc);
          throw error;
        }
      },
    );
    const outcome = await running.result;
    if (reported) throw new Error(reported);
    if (outcome.reason)
      throw new Error(
        xaiConnectFailure({
          step: outcome.diagnostic?.method ?? outcome.reason,
          rpcCode: outcome.diagnostic?.rpcCode,
          rpcMessage: heard.rpc,
          exitCode: outcome.exitCode,
        }),
      );
    return { models: outcome.metadata ?? [] };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function connectReported(step: string, error: unknown, words: string | null): string {
  if (error instanceof Error && error.message.startsWith('Grok sign-in check failed'))
    return error.message;
  if (error instanceof AcpError)
    return xaiConnectFailure({
      step: error.diagnostic?.method ?? step,
      rpcCode: error.diagnostic?.rpcCode,
      rpcMessage: words,
    });
  return xaiConnectFailure({
    step,
    rpcMessage: error instanceof Error ? error.message : null,
  });
}
