import { LocalModelObservationSchema } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { z } from 'zod';
import { refreshAvailableMemory } from './hardware.ts';

const text = z.string().trim().min(1).max(200);
const count = z.number().int().positive();
const details = z.object({ format: text.optional(), quantization_level: text.optional() });
const model = z.object({
  name: text,
  size: count,
  digest: text,
  details: details.optional(),
  context_length: count.optional(),
  remote_host: text.optional(),
  remote_model: text.optional(),
});
const localModels = (value: unknown) =>
  z
    .object({ models: z.array(z.unknown()) })
    .parse(value)
    .models.flatMap((row) => {
      const item = model.safeParse(row);
      return item.success ? [item.data] : [];
    });
const show = z.object({
  capabilities: z.array(text).default([]),
  details: details.optional(),
  model_info: z.record(z.string(), z.unknown()).default({}),
  remote_host: text.optional(),
  remote_model: text.optional(),
});
const positive = (x: unknown) => count.safeParse(x).data;

export async function discoverNative(
  endpoint: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(10000);
  const read = async (path: string, name?: string) => {
    const result = await fetcher(`${endpoint}/api/${path}`, {
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      ...(name
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: name }),
          }
        : {}),
    });
    if (!result.ok) throw Error(`Local could not read /api/${path}.`);
    return result.json() as Promise<unknown>;
  };
  const version = z
    .object({
      version: z
        .string()
        .regex(/^\d+\.\d+\.\d+/)
        .max(96),
    })
    .safeParse(await read('version').catch(() => null));
  if (!version.success) return null;
  const runtime = {
    connectorId: 'local-sdk-v1',
    version: `Ollama ${version.data.version}`,
    build: 0,
  };
  const [tags, ps] = await Promise.all([read('tags'), read('ps')]);
  const loaded = new Map(localModels(ps).map((m) => [m.name, m]));
  const entries = localModels(tags)
    .sort((a, b) => Number(loaded.has(b.name)) - Number(loaded.has(a.name)))
    .slice(0, 64);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname);
  const free = local ? await refreshAvailableMemory() : null;
  const models = [];
  const thinking = new Set<string>();
  for (const entry of entries) {
    const id = entry.name;
    const live = loaded.get(id);
    if (
      entry.remote_host ||
      entry.remote_model ||
      live?.remote_host ||
      live?.remote_model ||
      id.endsWith(':cloud') ||
      id.endsWith('-cloud')
    )
      continue;
    const info = show.parse(await read('show', id));
    if (info.remote_host || info.remote_model || info.capabilities.includes('embedding')) continue;
    const meta = info.model_info;
    const key = String(meta['general.architecture']);
    const field = (name: string) => positive(meta[`${key}.${name}`]);
    const max = field('context_length');
    const current = live?.context_length;
    const format = (info.details?.format ?? entry.details?.format ?? 'unknown').toLowerCase();
    const quant = info.details?.quantization_level ?? entry.details?.quantization_level;
    const bits = Number(quant?.match(/^(?:I?Q|BF|F|FP)(\d+)/i)?.[1]);
    const metadataHash = hashCanonical({ id, digest: entry.digest });
    const identity = {
      modelKey: id,
      displayName: id,
      format,
      sizeBytes: entry.size,
      quantization: quant && bits > 0 && bits <= 64 ? { name: quant, bits } : null,
      selectedVariant: null,
      metadataHash,
    };
    const context = current ? Math.min(current, max ?? current) : null;
    // Only budget an expansion on this machine. A remote runtime has its own memory pressure.

    const heads = field('attention.head_count');
    const width = field('embedding_length');
    const layers = field('block_count');
    const kv = field('attention.head_count_kv') ?? heads;
    const dim = heads && width ? Math.ceil(width / heads) : undefined;
    const k = field('attention.key_length') ?? dim;
    const v = field('attention.value_length') ?? dim;
    // Two bytes per cache element. Leave half the available memory for the runtime and OS.
    const bytes = layers && kv && k && v ? 2 * layers * kv * (k + v) : null;
    const limit =
      context && local && max && bytes && free
        ? Math.min(max, context + Math.floor(free / (2 * bytes)))
        : context;
    const reasons = !['gguf', 'safetensors'].includes(format)
      ? ['unsupported-format']
      : live && live.digest !== entry.digest
        ? ['identity-ambiguous']
        : live && !context
          ? ['context']
          : [];
    if (info.capabilities.includes('thinking')) thinking.add(id);
    models.push({
      identity,
      selectionId: hashCanonical({ runtime, metadataHash }),
      qualification: 'unqualified',
      reasons,
      state: reasons.length ? 'incompatible' : context ? 'loaded-eligible' : 'installed-unloaded',
      contextLength: context,
      instanceReference: live ? id : null,
      vision: info.capabilities.includes('vision'),
      trainedForToolUse: info.capabilities.includes('tools'),
      ...(max ? { maxContextLength: max } : {}),
      ...(limit ? { contextLimit: limit } : {}),
    });
  }
  const base = {
    version: 1,
    runtime,
    models,
    residentLlms: models.filter((m) => m.instanceReference).length,
    embeddingInstances: 0,
  };
  return {
    observation: LocalModelObservationSchema.parse({
      ...base,
      observationHash: hashCanonical(base),
    }),
    thinking,
  };
}

export function estimateTokens() {
  let ratio = 1 / 3;
  return {
    count: (text: string) => Math.ceil(Buffer.byteLength(text) * ratio),
    observe: (bytes: number, tokens: number) => {
      if (bytes > 0 && tokens > 0) ratio = Math.max(ratio, tokens / bytes);
    },
  };
}

export const frame = z.object({
  error: z.string().optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  message: z
    .object({
      content: z.string().optional(),
      thinking: z.string().optional(),
      tool_calls: z
        .array(
          z.object({
            function: z.object({ name: text, arguments: z.record(z.string(), z.unknown()) }),
          }),
        )
        .max(64)
        .optional(),
    })
    .optional(),
  prompt_eval_count: count.optional(),
  eval_count: z.number().int().nonnegative().optional(),
  eval_duration: z.number().nonnegative().optional(),
});

// The native server has no required tool choice. A constrained retry can request one
// project search. The regular guard still decides whether that search runs.
export const searchRetry = z.strictObject({ pattern: z.string().min(1).max(256) });
