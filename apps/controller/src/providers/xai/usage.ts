import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';
import type { XaiSetup } from '@crewkite/contracts';
import { z } from 'zod';
import type { XaiClientIdentity } from '../google/acp/client.ts';
import { resolveXaiLaunch } from './profile.ts';

/** The plan limit, with no session, no prompt and no model. */
export const XAI_USAGE_ARGS = ['usage', '--json'] as const;

export type XaiUsageReading = NonNullable<XaiSetup['usage']>;

const stamp = z.iso.datetime();

/**
 * The plan limit from `grok usage --json`. A weekly period, or a limit that names no period,
 * becomes the one shared pool. Any other shape, including a named month, is not a reading.
 */
export function parseXaiUsage(text: string, observedAt: string): XaiUsageReading | null {
  if (!stamp.safeParse(observedAt).success) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.status !== 'ok' || row.partialFailure != null) return null;
  if (row.period != null && row.period !== 'weekly') return null;
  if (
    typeof row.usedPercent !== 'number' ||
    !Number.isFinite(row.usedPercent) ||
    row.usedPercent < 0
  )
    return null;
  if (typeof row.resetsAt !== 'string' || !stamp.safeParse(row.resetsAt).success) return null;
  const remaining = Math.round((100 - row.usedPercent) * 10) / 10;
  return {
    remainingPercent: Math.min(100, Math.max(0, remaining)),
    resetsAt: row.resetsAt,
    observedAt,
  };
}

/** Child environment for the usage command. HOME is the real home. No provider key is copied. */
export function xaiUsageEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv | null {
  if (!source.HOME || source.HOME !== userInfo().homedir) return null;
  const result: NodeJS.ProcessEnv = { HOME: source.HOME, LANG: 'C', NO_COLOR: '1' };
  for (const key of ['USER', 'LOGNAME', 'PATH', 'TERM'])
    if (source[key] !== undefined) result[key] = source[key];
  return result;
}

const USAGE_REUSE_MS = 30_000;

/** A reading younger than 30 seconds is reused. No second `grok usage` call runs. */
export function xaiUsageFresh(
  usage: XaiSetup['usage'],
  now: string,
  reuseMs = USAGE_REUSE_MS,
): boolean {
  if (!usage) return false;
  const age = Date.parse(now) - Date.parse(usage.observedAt);
  return Number.isFinite(age) && age >= 0 && age < reuseMs;
}

/** True when two plan limits are the same reading, including both missing. */
export function xaiUsageUnchanged(previous: XaiSetup['usage'], next: XaiSetup['usage']): boolean {
  if (previous === null || next === null) return previous === next;
  return (
    previous.remainingPercent === next.remainingPercent &&
    previous.resetsAt === next.resetsAt &&
    previous.observedAt === next.observedAt
  );
}

/**
 * The plan limit from the checked `grok`. A copy that fails the saved proof is not spawned,
 * and the reading is null.
 */
export async function readCheckedXaiUsage(input: {
  setup: XaiSetup;
  proved: boolean;
  environment?: NodeJS.ProcessEnv;
  search?: Parameters<typeof resolveXaiLaunch>[0]['search'];
  now: string;
  save: (client: XaiClientIdentity) => void;
  run?: (client: XaiClientIdentity, environment: NodeJS.ProcessEnv) => Promise<string | null>;
}): Promise<XaiUsageReading | null> {
  let client: XaiClientIdentity | null = null;
  try {
    client = resolveXaiLaunch({
      setup: input.setup,
      proved: input.proved,
      environment: input.environment,
      search: input.search,
      save: input.save,
    });
  } catch {
    client = null;
  }
  if (!client) return null;
  // A checked client with a reading under 30 seconds old keeps that reading. No second run.
  if (xaiUsageFresh(input.setup.usage, input.now)) return input.setup.usage;
  const environment = input.environment ?? process.env;
  const text = await (input.run ?? runXaiUsage)(client, environment);
  return text ? parseXaiUsage(text, input.now) : null;
}

/** Run `grok usage --json` on the checked binary. A non-zero exit or a huge reply is no reading. */
export function runXaiUsage(
  client: XaiClientIdentity,
  environment: NodeJS.ProcessEnv,
): Promise<string | null> {
  const env = xaiUsageEnvironment(environment);
  if (!env) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn(client.executable, [...XAI_USAGE_ARGS], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
    });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (Buffer.concat(chunks).length > 1024 * 1024) {
        child.kill();
        finish(null);
      }
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? Buffer.concat(chunks).toString('utf8') : null));
  });
}
