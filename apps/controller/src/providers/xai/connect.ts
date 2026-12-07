import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type AcpSpawn,
  chatAcpLimits,
  startAcpProcess,
  type XaiClientIdentity,
} from '../google/acp/client.ts';
import { assertXaiIdentity, XAI_LAUNCH_ARGS, XAI_SIGN_IN, xaiTurnEnvironment } from './profile.ts';

const opened = z.object({
  authMethods: z.array(z.object({ id: z.string() })).optional(),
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
        spawn: options.spawn,
      },
      async (live) => {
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
        if (!methods.includes('cached_token')) throw new Error(XAI_SIGN_IN);
        await live.request('authenticate', {
          methodId: 'cached_token',
          _meta: { headless: true },
        });
        const created = session.parse(
          await live.request('session/new', { cwd: directory, mcpServers: [] }),
        );
        return created.models?.availableModels?.map((model) => model.modelId) ?? [];
      },
    );
    const outcome = await running.result;
    if (outcome.reason) throw new Error(XAI_SIGN_IN);
    return { models: outcome.metadata ?? [] };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
