import {
  type ChatFamily,
  type MeteredFamily,
  MeteredFamilySchema,
  ObservationSchema,
  type Route,
  UsageReaderSchema,
  windowAppliesTo,
} from '@crewkite/contracts';
import { BRACKET_MS } from '../chat/analytics.ts';
import type { Store } from '../store/index.ts';

// The readings on each side of a turn, as the journal holds them. A step's allowance in the
// results (ADR 0059) and a turn's usage pair for the forecast (ADR 0069) read them the same way:
// the tightest window at the start, the first reading of that window after the end, and no other
// turn on the family between the two.

/** One reading of one usage window, as the journal holds it. `at` is when it was observed. */
export type Reading = {
  windowId: string;
  scope?: 'provider' | 'model' | 'pool';
  value: number;
  resetsAt: string | null;
  at: number;
};

/**
 * The percent readings of one family the journal received at or after `since`, oldest first.
 * They are the rows analytics reads for its brackets, parsed the same way: an observation of a
 * route on the family, or a reading the Anthropic reader reported. Rows that do not parse are
 * skipped. The scan walks back from the newest row and stops at the first one journaled before
 * `since`, so it reads only the last few minutes.
 */
export function journaled(store: Store, family: MeteredFamily, since: number): Reading[] {
  const routes = new Map<string, ChatFamily | undefined>();
  const familyOf = (routeId: string) => {
    if (!routes.has(routeId)) routes.set(routeId, store.get<Route>('route', routeId)?.family);
    return routes.get(routeId);
  };
  const readings: Reading[] = [];
  const rows = store.db
    .prepare(
      `SELECT json_extract(body,'$.type') AS type, json_extract(body,'$.at') AS at,
         json_extract(body,'$.payload') AS payload
       FROM events WHERE task_id IS NULL ORDER BY cursor DESC`,
    )
    .iterate();
  for (const row of rows) {
    if (!(Date.parse(row.at as string) >= since)) break;
    if (row.type !== 'usage.observed' && row.type !== 'usage.reader-updated') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload as string);
    } catch {
      continue;
    }
    if (row.type === 'usage.observed') {
      const parsed = ObservationSchema.safeParse(payload);
      const value = parsed.success ? parsed.data : null;
      if (value?.remaining?.unit !== 'percent' || familyOf(value.routeId) !== family) continue;
      readings.push({
        windowId: value.windowId,
        ...(value.semantics ? { scope: value.semantics.scope } : {}),
        value: value.remaining.value,
        resetsAt: value.resetsAt,
        at: Date.parse(value.observedAt),
      });
      continue;
    }
    const reader = UsageReaderSchema.safeParse(payload);
    const reading = reader.success && reader.data.family === family ? reader.data.reading : null;
    if (reading?.status !== 'reported') continue;
    for (const window of reading.windows)
      readings.push({
        windowId: window.windowId,
        value: window.remaining.value,
        resetsAt: window.resetsAt,
        at: Date.parse(reading.receivedAt),
      });
  }
  return readings.sort((left, right) => left.at - right.at);
}

// The client reports one weekly window. It lives on the connection, outside the reader journal.
function xaiReading(store: Store): Reading | undefined {
  const setup = store.xaiSetup();
  const usage = setup.usage;
  if (!setup.enabled || !setup.acknowledged || !setup.connected || !usage) return;
  return {
    windowId: 'weekly',
    value: usage.remainingPercent,
    resetsAt: usage.resetsAt,
    at: Date.parse(usage.observedAt),
  };
}

/**
 * The tightest window that limits the model, from the newest reading of each window journaled
 * at most BRACKET_MS before the start. Local has no window. A read that fails is no reading.
 */
export function startReading(
  store: Store,
  family: ChatFamily | null,
  model: string | null,
  at: number,
): Reading | null {
  const metered = MeteredFamilySchema.safeParse(family);
  if (!metered.success || Number.isNaN(at)) return null;
  try {
    if (family === 'xai') {
      const value = xaiReading(store);
      return value &&
        value.at <= at &&
        at - value.at <= BRACKET_MS &&
        Date.parse(value.resetsAt ?? '') > at
        ? value
        : null;
    }
    const latest = new Map<string, Reading>();
    for (const reading of journaled(store, metered.data, at - BRACKET_MS))
      if (reading.at <= at && at - reading.at <= BRACKET_MS) latest.set(reading.windowId, reading);
    const reported = [...latest.keys()];
    let tightest: Reading | undefined;
    for (const reading of latest.values())
      if (
        windowAppliesTo(reading, model, reported) &&
        (!tightest || reading.value < tightest.value)
      )
        tightest = reading;
    return tightest ?? null;
  } catch {
    return null;
  }
}

/**
 * The first reading of the window at or after a turn's end. A later one never stands in for it.
 */
export function endReading(
  store: Store,
  family: MeteredFamily,
  windowId: string,
  end: number,
): Reading | undefined {
  if (family === 'xai') {
    const value = xaiReading(store);
    return value?.windowId === windowId && value.at >= end ? value : undefined;
  }
  return journaled(store, family, end).find(
    (reading) => reading.windowId === windowId && reading.at >= end,
  );
}

/**
 * A second account's readings, from the one reading its row keeps (ADR 0075). `at` is when each
 * window was observed. A window with no percent or no observation time is no reading.
 */
function accountReadings(store: Store, connectionId: string): Reading[] {
  const row = store.connectionUsage().find((value) => value.connectionId === connectionId);
  return (row?.windows ?? []).flatMap((window) =>
    window.percent === null || window.observedAt === null
      ? []
      : [
          {
            windowId: window.windowId,
            ...(window.scope ? { scope: window.scope } : {}),
            value: window.percent,
            resetsAt: window.resetsAt,
            at: Date.parse(window.observedAt),
          },
        ],
  );
}

/**
 * The tightest window that limits the model on a second account, from its stored reading when
 * that was observed at most BRACKET_MS before the start.
 */
export function accountStartReading(
  store: Store,
  connectionId: string,
  model: string,
  at: number,
): Reading | null {
  const readings = accountReadings(store, connectionId).filter(
    (reading) => reading.at <= at && at - reading.at <= BRACKET_MS,
  );
  const reported = readings.map((reading) => reading.windowId);
  let tightest: Reading | null = null;
  for (const reading of readings)
    if (windowAppliesTo(reading, model, reported) && (!tightest || reading.value < tightest.value))
      tightest = reading;
  return tightest;
}

/**
 * The second account's stored reading of the window, when it was observed at or after the turn's
 * end. The row keeps only the newest reading, so a later one closes the pair when no sweep ran
 * between the two. The pair still stands only when no other turn on the account shared it.
 */
export function accountEndReading(
  store: Store,
  connectionId: string,
  windowId: string,
  end: number,
): Reading | undefined {
  return accountReadings(store, connectionId).find(
    (reading) => reading.windowId === windowId && reading.at >= end,
  );
}

/**
 * Whether another chat turn on the family overlaps the two readings, in any thread of any project:
 * the window is the account's. With `connectionId`, only turns on that second account count, since
 * a turn on another account spends none of its allowance. A turn overlaps when it started before
 * the closing reading and had not ended by the opening one. A turn whose time cannot be read counts
 * as overlapping. The two halves, turns that ended at or after the opening reading and turns not
 * ended, are each a search on the family and the end in the index migration 027 adds, so only those
 * turns are read. The index serves the query only while both repeat its expressions. A task run and
 * a design preview's own turn write no chat turn row, and use of the account outside CrewKite
 * leaves none, so the check cannot see them.
 */
export function sharedBracket(
  store: Store,
  family: ChatFamily,
  turnId: string,
  from: number,
  to: number,
  connectionId?: string,
  finishedByOpening?: (id: string) => boolean,
): boolean {
  return store.db
    .prepare(
      `SELECT id, json_extract(body,'$.startedAt') AS started, json_extract(body,'$.endedAt') AS ended,
         json_extract(body,'$.connectionId') AS connection
       FROM chat_turns
       WHERE json_extract(body,'$.selection.family')=? AND json_extract(body,'$.endedAt')>=?
         AND id<>?
       UNION ALL
       SELECT id, json_extract(body,'$.startedAt') AS started, NULL AS ended,
         json_extract(body,'$.connectionId') AS connection
       FROM chat_turns
       WHERE json_extract(body,'$.selection.family')=? AND json_extract(body,'$.endedAt') IS NULL
         AND id<>?`,
    )
    .all(family, new Date(from).toISOString(), turnId, family, turnId)
    .filter((turn) => connectionId === undefined || turn.connection === connectionId)
    .some(
      (turn) =>
        !(Date.parse(turn.started as string) >= to) &&
        (turn.ended === null || !(Date.parse(turn.ended as string) <= from)) &&
        !finishedByOpening?.(turn.id as string),
    );
}

/**
 * Whether a turn's two readings stand as its usage: the closing one came within BRACKET_MS of
 * the end, both name the same reset, so no reset fell between them, and the window did not grow.
 * With no reset time on either side a reset between the two cannot be ruled out. The caller
 * checks that no other turn shared the bracket.
 */
export function pairStands(before: Reading, after: Reading, end: number): boolean {
  return (
    after.at - end <= BRACKET_MS &&
    before.resetsAt !== null &&
    after.resetsAt === before.resetsAt &&
    after.value <= before.value
  );
}
