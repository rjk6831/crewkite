import type { ChatTurnTokens, XaiSetup } from '@crewkite/contracts';
import { z } from 'zod';
import { type AcpConnection, AcpError } from '../google/acp/client.ts';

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
    currentPeriod: z.object({
      type: z.literal('USAGE_PERIOD_TYPE_WEEKLY'),
      start: instant,
      end: instant,
    }),
  }),
});

// Only these local categories can reach diagnostics. Client error messages can contain account data.
export type XaiPlanMiss = 'timeout' | 'unsupported' | 'rpc' | 'transport' | 'shape' | 'period';

export function parseXaiBilling(
  value: unknown,
  nowMs: number,
  miss: (cause: XaiPlanMiss) => null = () => null,
): XaiPlanReading | null {
  const parsed = billingReply.safeParse(value);
  if (!parsed.success) return miss('shape');
  const end = Date.parse(parsed.data.config.currentPeriod.end);
  const start = Date.parse(parsed.data.config.currentPeriod.start);
  // Only the weekly period in force counts: start <= now < end. A period that has not started,
  // one that already ended, or any other period type says nothing about the week in force.
  if (!Number.isFinite(end) || !Number.isFinite(start) || end <= nowMs || start > nowMs)
    return miss('period');
  return {
    remainingPercent: 100 - parsed.data.config.creditUsagePercent,
    resetsAt: new Date(end).toISOString(),
    observedAt: new Date(nowMs).toISOString(),
  };
}

/** The longest the optional plan lookup may hold a finished turn or a Connect. */
const XAI_PLAN_WAIT_MS = 3000;
/** Below this much time left before the operation deadline, the lookup is skipped. */
const XAI_PLAN_MIN_WAIT_MS = 250;

// The process reserves its last second for shutdown. Leave another 500 ms to settle the reply.
export function planWait(deadline: number, elapsed: number, cap = XAI_PLAN_WAIT_MS) {
  const wait = Math.min(XAI_PLAN_WAIT_MS, cap, deadline - elapsed - 1500);
  return wait >= XAI_PLAN_MIN_WAIT_MS ? wait : 0;
}

/**
 * Asks the client the plan reading on a connection it already opened. A build without the method
 * answers -32601, and any failure is no reading. Nothing here fails the turn or the Connect.
 * A client that never answers is given up on after `waitMs`, and its open request is abandoned so
 * a late reply, or the end of output, cannot fail work that already finished.
 */
export async function readXaiBilling(
  live: AcpConnection,
  now: () => number,
  waitMs = XAI_PLAN_WAIT_MS,
  onMiss?: (cause: XaiPlanMiss) => void,
): Promise<XaiPlanReading | null> {
  const miss = (cause: XaiPlanMiss) => {
    onMiss?.(cause);
    return null;
  };
  if (waitMs < XAI_PLAN_MIN_WAIT_MS) return null;
  if (live.failed) return miss('transport');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reply = live.request('_x.ai/billing', {});
  // A reply that arrives after the wait gave up must not surface as an unhandled rejection.
  reply.catch(() => {});
  try {
    const answer = await Promise.race([
      reply,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), waitMs);
      }),
    ]);
    if (answer === timedOut) {
      live.abandonOpenRequests();
      return miss('timeout');
    }
    return parseXaiBilling(answer, now(), miss);
  } catch (error) {
    if (error instanceof AcpError && error.diagnostic?.site === 'rpc-error')
      return miss(error.diagnostic.rpcCode === -32601 ? 'unsupported' : 'rpc');
    return miss('transport');
  } finally {
    clearTimeout(timer);
  }
}

const timedOut = Symbol('billing timed out');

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
          costUsdTicks: count.nullish().catch(null),
        })
        .optional(),
    })
    .optional(),
});

type PromptCounts = {
  tokens: ChatTurnTokens | null;
  total: number | null;
  context: number | null;
  costTicks: number | null;
};

/** Adds the counts of a turn's next prompt. What either leaves out stays unknown. */
export function addCounts(before: PromptCounts, next: PromptCounts): PromptCounts {
  const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
  const [a, b] = [before.tokens, next.tokens];
  return {
    tokens:
      a && b
        ? {
            input: a.input + b.input,
            output: a.output + b.output,
            cacheRead: sum(a.cacheRead, b.cacheRead),
            cacheWrite: sum(a.cacheWrite, b.cacheWrite),
          }
        : null,
    total: sum(before.total, next.total),
    context: next.context,
    costTicks: sum(before.costTicks, next.costTicks),
  };
}

/**
 * What the session/prompt result says about the turn. `usage.totalTokens` is the turn's billed
 * count, and the parts add up to it: what is left after output and cache is input. The top-level
 * totalTokens is the context the session holds, and only ever counts as context.
 */
export function promptCounts(value: unknown): PromptCounts {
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
