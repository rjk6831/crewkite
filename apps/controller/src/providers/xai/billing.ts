import type { ChatTurnTokens, XaiSetup } from '@crewkite/contracts';
import { z } from 'zod';
import type { AcpConnection } from '../google/acp/client.ts';

/** The plan reading the Grok card, the rail and a usage stop show. Null means no reading. */
export type XaiPlanReading = NonNullable<XaiSetup['usage']>;

/** One finished turn as the client counted it. Unknown parts stay null. */
export type XaiMeteredTurn = {
  at: string;
  /** The client's own totalTokens for the turn. */
  tokens: number | null;
  ms: number;
  /** Cost in the client's ticks, 1e10 to the dollar. */
  costTicks: number | null;
};

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.iso.datetime({ offset: true });

// `_x.ai/billing` is a grok client method that the client guide does not document. The shape is
// the one 1.0.112 sent on 13 Dec 2026. Any other shape is no reading (ADR 0082).
const billingReply = z.object({
  config: z.object({
    creditUsagePercent: z.number().min(0).max(100),
    currentPeriod: z.object({ start: instant, end: instant }),
  }),
});

/** The plan reading from a billing reply, or null when the reply is not the shape it knows. */
export function parseXaiBilling(value: unknown, nowMs: number): XaiPlanReading | null {
  const parsed = billingReply.safeParse(value);
  if (!parsed.success) return null;
  const end = Date.parse(parsed.data.config.currentPeriod.end);
  // A period that already ended says nothing about the one in force.
  if (!Number.isFinite(end) || end <= nowMs) return null;
  return {
    remainingPercent: 100 - parsed.data.config.creditUsagePercent,
    resetsAt: new Date(end).toISOString(),
    observedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Asks the client the plan reading on a connection it already opened. A build without the method
 * answers -32601, and any failure is no reading. Nothing here fails the turn or the Connect.
 */
export async function readXaiBilling(
  live: AcpConnection,
  now: () => number,
): Promise<XaiPlanReading | null> {
  if (live.failed) return null;
  try {
    return parseXaiBilling(await live.request('_x.ai/billing', {}), now());
  } catch {
    return null;
  }
}

const promptUsage = z.object({
  _meta: z
    .object({
      totalTokens: count.optional(),
      usage: z
        .object({
          outputTokens: count,
          totalTokens: count,
          cachedReadTokens: count.optional(),
          cacheCreationTokens: count.optional(),
          costUsdTicks: count.optional(),
        })
        .optional(),
    })
    .optional(),
});

/**
 * What the session/prompt result says about the turn. `usage.totalTokens` is the turn's billed
 * count, and the parts add up to it: what is left after output and cache is input. The top-level
 * totalTokens is the context the session holds, and only ever counts as context.
 */
export function promptCounts(value: unknown): {
  tokens: ChatTurnTokens | null;
  total: number | null;
  context: number | null;
  costTicks: number | null;
} {
  const meta = promptUsage.safeParse(value).data?._meta;
  const usage = meta?.usage;
  const context = meta?.totalTokens ?? null;
  if (!usage) return { tokens: null, total: null, context, costTicks: null };
  const cacheRead = usage.cachedReadTokens ?? null;
  const cacheWrite = usage.cacheCreationTokens ?? null;
  const input = usage.totalTokens - usage.outputTokens - (cacheRead ?? 0) - (cacheWrite ?? 0);
  return {
    tokens: input >= 0 ? { input, output: usage.outputTokens, cacheRead, cacheWrite } : null,
    total: usage.totalTokens,
    context,
    costTicks: usage.costUsdTicks ?? null,
  };
}
