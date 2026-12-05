import { LMStudioClient } from '@lmstudio/sdk';
import { silentLogger } from './sdk.ts';

// The chat adapter needs a loaded model handle. The controller holds the loopback endpoint and
// the memory-only token, so the runtime client lives here beside the rest of the Local code.
// Each call opens one client for one turn. The caller disposes it when the turn ends.
export async function connectLocalModel(input: {
  endpoint: string;
  token: string | null;
  model: string;
}) {
  const runtime = new LMStudioClient({
    baseUrl: input.endpoint,
    ...(input.token === null ? {} : { apiToken: input.token }),
    verboseErrorMessages: false,
    logger: silentLogger,
  });
  // The SDK throws when a client is disposed twice, so every caller shares one disposal.
  let disposal: Promise<void> | undefined;
  const dispose = () => {
    disposal ??= runtime[Symbol.asyncDispose]();
    return disposal;
  };
  try {
    const loaded = await runtime.llm.listLoaded();
    const requested =
      loaded.find((value) => value.modelKey === input.model) ??
      loaded.find((value) => value.identifier === input.model);
    const model = requested ?? loaded[0];
    if (!model) throw Error('No model is loaded in the Local app.');
    // The runtime lists a reasoning budget in the model's base configuration only when the loaded
    // model and its chat template can honor one. A model with only a thinking toggle lists none.
    // A runtime that cannot answer still runs the turn, with no reasoning budget set.
    const base = await model.getBasePredictionConfig().catch(() => null);
    return {
      model,
      structuredOutput: true as const,
      // Every Local budget is a function of the context this instance reports.
      contextLength: await model.getContextLength(),
      reasoningBudget: base?.reasoningBudget !== undefined,
      modelKey: model.modelKey,
      // True when the asked-for model is not loaded and the first loaded one stands in.
      fellBack: requested === undefined,
      // What the runtime reports for the loaded model. Images go only to a model that says yes.
      vision: model.vision === true,
      // Uploaded images live until this client is disposed, which is the end of the turn.
      files: runtime.files,
      dispose,
    };
  } catch (error) {
    // No caller holds the client yet. Close it without waiting on a runtime that already failed.
    dispose().catch(() => {});
    throw error;
  }
}

/**
 * What the loopback probe found: auth off, a runtime that answered 401 or 403, no answer within
 * the time allowed, or a failure that says nothing about auth.
 */
export type LocalProbe = 'open' | 'token-required' | 'timeout' | 'unavailable';

/**
 * A rejected handshake with status 401 or 403 means the runtime wants a token. The socket library
 * reports it as "Unexpected server response: 401". Any other failure says nothing about auth.
 */
export function localProbeFailure(error: unknown): 'token-required' | 'unavailable' {
  const message = error instanceof Error ? error.message : '';
  return /Unexpected server response: 40[13]\b/.test(message) ? 'token-required' : 'unavailable';
}

/**
 * Probe a loopback endpoint with no token. The SDK reads LM_API_TOKEN when no token is passed, so
 * with that set the probe sends nothing and answers that a token is wanted, since the environment
 * already holds one for this runtime.
 */
export async function probeLocal(endpoint: string, timeoutMs = 2000): Promise<LocalProbe> {
  if (Object.hasOwn(process.env, 'LM_API_TOKEN')) return 'token-required';
  const runtime = new LMStudioClient({
    baseUrl: endpoint,
    verboseErrorMessages: false,
    logger: silentLogger,
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      runtime.llm.listLoaded().then((): LocalProbe => 'open'),
      new Promise<LocalProbe>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } catch (error) {
    return localProbeFailure(error);
  } finally {
    clearTimeout(timer);
    runtime[Symbol.asyncDispose]().catch(() => {});
  }
}

/**
 * How long each probe of one Connect waits. A runtime busy loading a large model answers slowly,
 * so a probe that times out is tried again with a longer wait, about 12 seconds in all.
 */
export const LOCAL_PROBE_TIMEOUTS_MS = [2000, 4000, 6000] as const;

/**
 * True when the runtime at a loopback endpoint lists its models without a token, which means its
 * auth is off. Any failure, including a runtime that wants a token, is false.
 */
export async function probeLocalWithoutToken(endpoint: string, timeoutMs = 2000) {
  return (await probeLocal(endpoint, timeoutMs)) === 'open';
}
