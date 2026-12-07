import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';
import type { XaiSetup } from '@crewkite/contracts';
import { z } from 'zod';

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

/** Run `grok usage --json`. A missing binary, a non-zero exit or a huge reply is no reading. */
export function runXaiUsage(environment: NodeJS.ProcessEnv): Promise<string | null> {
  const env = xaiUsageEnvironment(environment);
  if (!env) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn('grok', [...XAI_USAGE_ARGS], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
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
