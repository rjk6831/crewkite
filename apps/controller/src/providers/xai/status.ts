import type { ChatCatalogEntry, ChatMetered, XaiSetup } from '@crewkite/contracts';
import type { XaiResolution } from './profile.ts';

type Remaining = ChatCatalogEntry['remaining'][number];
type ClientStatus = NonNullable<ChatCatalogEntry['client']>;

/**
 * The plan reading as one weekly window. The switch off, not connected, no reading, or a reset
 * that has passed shows none, so a stale reading never reads as current.
 */
export function xaiRemaining(setup: XaiSetup | undefined, nowMs: number): Remaining[] {
  const usage = setup?.planReading === false || setup?.connected !== true ? null : setup?.usage;
  if (!usage || Date.parse(usage.resetsAt) <= nowMs) return [];
  return [
    {
      windowId: 'weekly',
      label: 'weekly',
      percent: usage.remainingPercent,
      resetsAt: usage.resetsAt,
      observedAt: usage.observedAt,
    },
  ];
}

/** CrewKite's own count of Grok turns: since local midnight and over the last 7 days. */
export function xaiMetered(setup: XaiSetup | undefined, nowMs: number): ChatMetered {
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  const turns = setup?.turns ?? [];
  const tally = (since: number) => {
    const counted = turns.filter((turn) => {
      const at = Date.parse(turn.at);
      return at >= since && at <= nowMs;
    });
    const costs = counted.flatMap((turn) => (turn.costTicks === null ? [] : [turn.costTicks]));
    // A turn that reported no tokens or no cost is left out of that sum and marks it partial, so
    // a missing count never reads as a measured zero.
    const tokensPartial = counted.some((turn) => turn.tokens === null);
    const costPartial = costs.length > 0 && costs.length < counted.length;
    return {
      turns: counted.length,
      tokens: counted.reduce((sum, turn) => sum + (turn.tokens ?? 0), 0),
      ms: counted.reduce((sum, turn) => sum + turn.ms, 0),
      costTicks: costs.length ? costs.reduce((sum, ticks) => sum + ticks, 0) : null,
      ...(tokensPartial ? { tokensPartial } : {}),
      ...(costPartial ? { costPartial } : {}),
    };
  };
  return {
    today: tally(midnight.getTime()),
    week: tally(nowMs - XAI_WEEK_MS),
    lastTurnTicks: turns.at(-1)?.costTicks ?? null,
  };
}

export const XAI_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The client line on the card. Only a connected preview shows its copy as accepted. Otherwise the
 * card shows what the latest look found on this device and names the last copy that passed a
 * check apart from it, so a client that disappeared is never shown as accepted.
 */
export function xaiClientStatus(
  setup: XaiSetup | undefined,
  connected: boolean,
  detected: XaiResolution | null | undefined,
): ClientStatus | undefined {
  const last = setup?.client ?? null;
  const lastLine = last
    ? `Last check passed on Grok Build ${last.version} at ${last.executable}.`
    : '';
  if (connected && last)
    return {
      state: 'supported',
      accepted: true,
      version: last.version,
      tested: last.version,
      minimum: last.version,
      message: `Grok Build ${last.version} at ${last.executable}. Preview.`,
      ...(setup?.probe ? { probe: setup.probe } : {}),
      ...(setup?.capabilities?.length ? { capabilities: setup.capabilities } : {}),
      copy: { place: 'search-path', path: last.executable, fetched: null, notUsed: null },
    };
  const found = detected ? detected.client : last;
  if (!detected && !last) return undefined;
  const line = detected
    ? [detected.line, lastLine].filter(Boolean).join(' ')
    : `${lastLine} Connect Grok to check it again.`;
  return {
    state: found ? 'supported' : 'missing',
    accepted: false,
    version: found?.version ?? null,
    // Not checked since the last Connect, so no version is claimed as tested.
    tested: 'unknown',
    minimum: 'unknown',
    message: line.slice(0, 1024),
    ...(found
      ? { copy: { place: 'search-path', path: found.executable, fetched: null, notUsed: null } }
      : {}),
  };
}
