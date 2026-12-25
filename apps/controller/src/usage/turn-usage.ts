import {
  type ChatTurn,
  ChatTurnSchema,
  type Connection,
  MAX_RESULT_RECORDS,
  type MeteredFamily,
  MeteredFamilySchema,
  type ResultsExport,
  type TurnUsage,
  TurnUsageSchema,
} from '@crewkite/contracts';
import { BRACKET_MS } from '../chat/analytics.ts';
import type { Store } from '../store/index.ts';
import type { CalibrationPair, Rate, UsageSample } from './forecast.ts';
import { fitRate } from './forecast.ts';
import {
  accountEndReading,
  accountStartReading,
  endReading,
  pairStands,
  type Reading,
  sharedBracket,
  startReading,
} from './pairs.ts';

// One row per turn on a metered provider that reached its provider (ADR 0069): the reading on
// each side of it, the tokens its client reported, and the key a forecast matches on. A pair
// stands only when the two readings bracket the turn alone, the same rule a step's allowance in
// the results follows. A second account keeps rows of its own, paired on its own readings, so its
// forecast never borrows the first sign-in's history (ADR 0075). The log reads the journal and
// writes only its own table. Nothing here calls a provider.

/** What the service knows about a turn that the row cannot read from the turn itself. */
export type TurnUsageFacts = Pick<
  TurnUsage,
  'graph' | 'flight' | 'unit' | 'anchor' | 'recipeId' | 'recipeHash'
>;

/**
 * The key a forecast matches on, exactly. No other model's, effort's, graph's or flight mode's
 * history counts: a manual send runs the builder alone, and a glide send runs the steps after it.
 */
export type UsageKey = Pick<TurnUsage, 'family' | 'model' | 'effort' | 'graph' | 'flight'> & {
  unit: 'slice' | 'send';
};

/** Rows older than this go. A forecast reads the newest samples, and a fit only the last month. */
const KEEP_MS = 90 * 24 * 60 * 60_000;
const FIT_MS = 30 * 24 * 60 * 60_000;
/** The most samples and pairs one forecast reads. */
const NEWEST = 200;

const reading = (value: Reading): NonNullable<TurnUsage['before']> => ({
  value: value.value,
  at: new Date(value.at).toISOString(),
  resetsAt: value.resetsAt,
});
/** How a turn ended, from its state, or null while it runs. */
const outcomeOf = (turn: ChatTurn): TurnUsage['outcome'] =>
  turn.state === 'done' || turn.state === 'failed' || turn.state === 'stopped' ? turn.state : null;
const total = (tokens: TurnUsage['tokens']) =>
  tokens === null
    ? null
    : tokens.input + tokens.output + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
/**
 * The second account a row's account names, or undefined for the provider's first sign-in, whose
 * account starts with the provider's own name.
 */
const connectionOf = (account: string) => {
  const head = account.slice(0, account.indexOf('#'));
  return MeteredFamilySchema.safeParse(head).success ? undefined : head;
};
/** The start every account of one route shares: the provider's first sign-in, or a connection. */
const routePrefix = (family: MeteredFamily, connection: Connection | null) =>
  `${connection?.connectionId ?? family}#`;

export class TurnUsageLog {
  private readonly deps: { store: Store; now: () => string };

  constructor(deps: { store: Store; now: () => string }) {
    this.deps = deps;
  }

  /**
   * The account a reading belongs to: the provider and its sign-in in CrewKite, or a second
   * account's connection and its sign-in epoch. Forget and add again makes a new connection and a
   * fresh key. A client sign-out keeps the connection, so its key moves on only once the client
   * reports another identity. The key holds the provider or connection ID and an epoch, never
   * the identity, since it reaches the results export.
   */
  account(
    family: MeteredFamily,
    connection: Pick<Connection, 'connectionId'> | null = null,
  ): string {
    return connection
      ? `${connection.connectionId}#${this.deps.store.signInEpoch(connection.connectionId)}`
      : `${family}#${this.deps.store.usageEpoch(family)}`;
  }

  /**
   * A turn reached its provider: record it with the reading that stood at its start, on the
   * account it ran on. Local, a turn on an API connection and a turn that is not open record
   * nothing. Never throws.
   */
  opened(turn: ChatTurn, projectId: string, facts: TurnUsageFacts) {
    try {
      const family = MeteredFamilySchema.safeParse(turn.selection.family);
      if (!family.success) return;
      const connection = turn.connectionId
        ? this.deps.store.connection(turn.connectionId)
        : undefined;
      if (turn.connectionId && connection?.billingMode !== 'subscription') return;
      const now = this.deps.now();
      const before = connection
        ? accountStartReading(
            this.deps.store,
            connection.connectionId,
            turn.selection.model,
            Date.parse(now),
          )
        : startReading(this.deps.store, family.data, turn.selection.model, Date.parse(now));
      const row = TurnUsageSchema.parse({
        turnId: turn.id,
        projectId,
        taskId: turn.taskId,
        family: family.data,
        model: turn.selection.model,
        effort: turn.selection.effort,
        role: turn.role,
        ...facts,
        account: this.account(family.data, connection ?? null),
        window: before?.windowId.slice(0, 60) ?? null,
        before: before ? reading(before) : null,
        after: null,
        // With no reading at the start, nothing can stand for the turn's percent.
        pair: before ? 'open' : 'lost',
        tokens: null,
        outcome: null,
        startedAt: now,
        endedAt: null,
      });
      this.put(row);
    } catch {
      // A turn runs whether or not its usage is recorded.
    }
  }

  // The client answers the billing request after the prompt, before the process exits.
  // Even without an opening reading, this one can open the next turn.
  afterPrompt(
    turnId: string,
    plan: { observedAt: string; remainingPercent: number; resetsAt: string },
  ) {
    try {
      const row = this.row(turnId);
      if (
        row?.family !== 'xai' ||
        row.account !== this.account('xai') ||
        row.endedAt ||
        row.after ||
        Date.parse(plan.observedAt) < Date.parse(row.startedAt)
      )
        return;
      this.put({
        ...row,
        after: { at: plan.observedAt, value: plan.remainingPercent, resetsAt: plan.resetsAt },
      });
    } catch {
      // A later reading can still close the pair.
    }
  }

  /**
   * The turn settled: record its end, how it ended and its tokens, then close what can be
   * closed. The row keeps how it ended, so the forecast still knows once the thread is deleted.
   * Never throws.
   */
  settled(turnId: string) {
    try {
      const row = this.row(turnId);
      const turn = this.turn(turnId);
      if (row && turn?.endedAt)
        this.put({
          ...row,
          endedAt: turn.endedAt,
          tokens: turn.tokens ?? null,
          outcome: outcomeOf(turn),
        });
      this.sweep();
    } catch {
      // The next settle or read tries again.
    }
  }

  /**
   * Close each open pair whose window has its first reading after the turn's end, and give up a
   * pair whose reading is past the bracket limit or whose turn ended without the log hearing it,
   * as across a restart. Drop rows older than KEEP_MS. A row whose turn never settled, such as
   * one whose thread was deleted mid-turn, has no end and ages from its start.
   */
  sweep() {
    const { store } = this.deps;
    const now = Date.parse(this.deps.now());
    store.transaction(() => {
      store.db
        .prepare('DELETE FROM turn_usage WHERE coalesce(ended_at, started_at)<?')
        .run(new Date(now - KEEP_MS).toISOString());
      const open = store.db
        .prepare("SELECT body FROM turn_usage WHERE pair='open'")
        .all()
        .flatMap((value) => this.parse(value.body as string));
      for (const row of open) {
        if (row.endedAt === null) {
          const turn = this.turn(row.turnId);
          if (!turn?.endedAt) continue;
          this.put({
            ...row,
            endedAt: turn.endedAt,
            tokens: turn.tokens ?? null,
            outcome: outcomeOf(turn),
            pair: 'lost',
          });
          continue;
        }
        // A sign-in to another account since the start: its reading never closes this pair.
        const connection = connectionOf(row.account);
        const signedIn = connection ? { connectionId: connection } : null;
        if (row.account !== this.account(row.family, signedIn)) {
          this.put({ ...row, pair: 'lost' });
          continue;
        }
        const before = row.before as NonNullable<TurnUsage['before']>;
        const end = Date.parse(row.endedAt);
        const after =
          row.family === 'xai' && row.after
            ? { ...row.after, windowId: 'weekly', at: Date.parse(row.after.at) }
            : connection
              ? accountEndReading(store, connection, row.window ?? '', end)
              : endReading(store, row.family, row.window ?? '', end);
        if (!after) {
          if (now - end > BRACKET_MS) this.put({ ...row, pair: 'lost' });
          continue;
        }
        const opened: Reading = {
          windowId: row.window ?? '',
          value: before.value,
          resetsAt: before.resetsAt,
          at: Date.parse(before.at),
        };
        // A prompt can finish before its process exits. When its closing reading opens
        // the next turn, only that process's teardown falls inside the new bracket.
        const finishedByOpening = (id: string) => {
          const previous = this.row(id);
          return (
            previous?.account === row.account &&
            previous.after?.at === before.at &&
            previous.after.value === before.value &&
            previous.after.resetsAt === before.resetsAt &&
            previous.endedAt !== null &&
            Date.parse(previous.endedAt) <= Date.parse(row.startedAt)
          );
        };
        const stands =
          pairStands(opened, after, end) &&
          !sharedBracket(
            store,
            row.family,
            row.turnId,
            opened.at,
            after.at,
            connection,
            row.family === 'xai' ? finishedByOpening : undefined,
          );
        this.put({ ...row, after: reading(after), pair: stands ? 'stands' : 'lost' });
      }
    });
  }

  /**
   * The samples of one key on one route, newest first, one per slice or send: what its turns on
   * this model and effort spent together, whatever role ran them. A route is the provider's first
   * sign-in, or with `connection` that second account, and neither reads the other's rows. A send
   * whose roles run on both accounts of one provider splits, and each route's sample holds only its
   * own turns. Tokens count only when every turn reported them. The percent counts only when every
   * turn's pair stood on one window under the current account, and only for samples on the window
   * of the newest measured one, which the forecast names. A slice or send is a sample only once
   * every turn anchored on it ended done, on any model: one still running is not done, and one with
   * a turn that failed or was stopped did not do the work a forecast plans for.
   */
  samples(
    key: UsageKey,
    connection: Connection | null = null,
  ): { samples: UsageSample[]; window: string | null } {
    const route = routePrefix(key.family, connection);
    const rows = this.deps.store.db
      .prepare(
        `SELECT usage.body AS body FROM turn_usage AS usage
         WHERE usage.family=? AND usage.model=? AND usage.effort=? AND usage.graph_kind IS ?
           AND usage.flight=? AND usage.unit=? AND substr(usage.account,1,?)=?
           AND NOT EXISTS (SELECT 1 FROM turn_usage AS other WHERE other.anchor=usage.anchor
             AND (other.ended_at IS NULL OR json_extract(other.body,'$.outcome') IS NOT 'done'))
         ORDER BY usage.ended_at DESC`,
      )
      .all(key.family, key.model, key.effort, key.graph, key.flight, key.unit, route.length, route);
    const anchors = new Map<string, TurnUsage[]>();
    for (const row of rows) {
      const parsed = this.parse(row.body as string)[0];
      if (!parsed) continue;
      const group = anchors.get(parsed.anchor) ?? [];
      group.push(parsed);
      anchors.set(parsed.anchor, group);
    }
    const account = this.account(key.family, connection);
    const measured: { tokens: number | null; percent: number | null; window: string | null }[] = [];
    for (const turns of [...anchors.values()].slice(0, NEWEST)) {
      const tokens = turns.map((turn) => total(turn.tokens));
      const windows = new Set(turns.map((turn) => turn.window));
      const stood =
        windows.size === 1 &&
        turns.every((turn) => turn.pair === 'stands' && turn.account === account);
      measured.push({
        tokens: tokens.every((value) => value !== null)
          ? tokens.reduce((sum: number, value) => sum + (value ?? 0), 0)
          : null,
        percent: stood
          ? turns.reduce(
              (sum, turn) => sum + (turn.before?.value ?? 0) - (turn.after?.value ?? 0),
              0,
            )
          : null,
        window: stood ? turns[0].window : null,
      });
    }
    const window = measured.find((sample) => sample.window !== null)?.window ?? null;
    return {
      samples: measured.map((sample) => ({
        tokens: sample.tokens,
        percent: sample.window === window ? sample.percent : null,
      })),
      window,
    };
  }

  /**
   * Percent per token for the model under the route's current account, on the window its newest
   * standing pair read, from the standing pairs with tokens of the last FIT_MS, at most NEWEST of
   * them.
   */
  rate(
    family: MeteredFamily,
    model: string,
    connection: Connection | null = null,
  ): { rate: Rate | null; window: string | null } {
    const since = new Date(Date.parse(this.deps.now()) - FIT_MS).toISOString();
    const rows = this.deps.store.db
      .prepare(
        `SELECT body FROM turn_usage
         WHERE account=? AND model=? AND pair='stands' AND ended_at>=?
         ORDER BY ended_at DESC LIMIT ?`,
      )
      .all(this.account(family, connection), model, since, NEWEST)
      .flatMap((row) => this.parse(row.body as string));
    const window = rows[0]?.window ?? null;
    const pairs: CalibrationPair[] = rows
      .filter((row) => row.window === window && row.before && row.after && row.tokens)
      .reverse()
      .map((row) => ({
        before: row.before as NonNullable<TurnUsage['before']>,
        after: row.after as NonNullable<TurnUsage['after']>,
        tokens: total(row.tokens) ?? 0,
      }));
    return { rate: fitRate(pairs), window };
  }

  /** One page of the project's rows, newest first, for the results export. */
  page(payload: { projectId: string; recipeId?: string; before?: string }): ResultsExport {
    const where = ['project_id=?'];
    const params: (string | number)[] = [payload.projectId];
    if (payload.recipeId !== undefined) {
      where.push("json_extract(body,'$.recipeId')=?");
      params.push(payload.recipeId);
    }
    const split = payload.before?.split('|');
    if (split?.length === 2) {
      where.push('(started_at<? OR (started_at=? AND turn_id<?))');
      params.push(split[0], split[0], split[1]);
    }
    const rows = this.deps.store.db
      .prepare(
        `SELECT turn_id, started_at, body FROM turn_usage WHERE ${where.join(' AND ')}
         ORDER BY started_at DESC, turn_id DESC LIMIT ?`,
      )
      .all(...params, MAX_RESULT_RECORDS + 1);
    const last = rows.length > MAX_RESULT_RECORDS ? rows[MAX_RESULT_RECORDS - 1] : undefined;
    return {
      schema: 1,
      projectId: payload.projectId,
      part: 'usage',
      records: [],
      runs: [],
      usage: rows.slice(0, MAX_RESULT_RECORDS).flatMap((row) => this.parse(row.body as string)),
      next: last ? `${last.started_at as string}|${last.turn_id as string}` : null,
    };
  }

  private put(row: TurnUsage) {
    const value = TurnUsageSchema.parse(row);
    this.deps.store.db
      .prepare(
        `INSERT INTO turn_usage (turn_id, project_id, task_id, family, model, effort, graph_kind,
           flight, unit, anchor, account, pair, body, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET pair=excluded.pair, body=excluded.body,
           ended_at=excluded.ended_at`,
      )
      .run(
        value.turnId,
        value.projectId,
        value.taskId,
        value.family,
        value.model,
        value.effort,
        value.graph,
        value.flight,
        value.unit,
        value.anchor,
        value.account,
        value.pair,
        JSON.stringify(value),
        value.startedAt,
        value.endedAt,
      );
  }

  private row(turnId: string): TurnUsage | undefined {
    const row = this.deps.store.db
      .prepare('SELECT body FROM turn_usage WHERE turn_id=?')
      .get(turnId);
    return row ? this.parse(row.body as string)[0] : undefined;
  }

  private turn(turnId: string): ChatTurn | undefined {
    const row = this.deps.store.db.prepare('SELECT body FROM chat_turns WHERE id=?').get(turnId);
    if (!row) return;
    const parsed = ChatTurnSchema.safeParse(JSON.parse(row.body as string));
    return parsed.success ? parsed.data : undefined;
  }

  private parse(body: string): TurnUsage[] {
    try {
      const parsed = TurnUsageSchema.safeParse(JSON.parse(body));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  }
}
