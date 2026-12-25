import {
  type ApiBudgets,
  type BillingMode,
  type ChatAdmission,
  type ChatFamily,
  type ChatRole,
  ChatTurnSchema,
  CONNECTION_COPY,
  type Command,
  type CommandResult,
  type Connection,
  type ConnectionAssignment,
  type ConnectionFamily,
  type ConnectionRole,
  type ConnectionsRead,
  countedMicros,
  MAX_CONNECTIONS,
  routeFor,
  type Spend,
  SpendSchema,
} from '@crewkite/contracts';
import type { Store } from '../store/index.ts';
import { ACCOUNT_KEPT, accountsRan } from './account-routes.ts';

// Billing connections (ADR 0056). Each family has its own route: its subscription sign-in, or
// Local, which bills nothing. An API connection runs a turn only for the thread or the role the
// person assigned it to. The catalog never counts one as connected, so no ranking, default or
// preselect reaches it, and an automatic move never lands on one. The connection records hold no keys.

type Refusal = Extract<ChatAdmission, { outcome: 'refused' }>;
const NEXT = 'Reconnect it in Settings, or clear its assignment for this thread or role.';
// A second account the thread has used cannot be cleared (ADR 0084).
const NEXT_ACCOUNT = 'Reconnect it in Settings, or choose another provider.';

/**
 * Why a turn may not start on this connection, or null when it may. The mode the client last
 * proved has to be the mode the person chose: an unknown mode blocks, and so does a client that
 * cannot run this mode on its own profile. `modes` is what the family's adapter can run there.
 */
export function connectionRefusal(
  connection: Connection,
  modes: readonly BillingMode[],
): Refusal | null {
  const api = connection.billingMode === 'api';
  const name = connection.label ?? (api ? CONNECTION_COPY.apiLabel : 'This connection');
  const refused = (message: string): Refusal => ({
    outcome: 'refused',
    reason: 'provider-not-ready',
    message,
    next:
      connection.backend === 'google-api'
        ? 'Run crewkite connections for the Google API sign-in block, or clear the assignment.'
        : api
          ? NEXT
          : NEXT_ACCOUNT,
  });
  if (!modes.includes(connection.billingMode))
    return refused(
      api ? CONNECTION_COPY.apiUnverified : `CrewKite cannot run ${name} on this client yet.`,
    );
  if (connection.readiness === 'disconnected') return refused(`${name} is disconnected.`);
  if (connection.observedMode === null)
    return refused(`${name} has not confirmed its billing mode.`);
  if (connection.observedMode !== connection.billingMode || connection.readiness !== 'ready')
    return refused(
      api ? CONNECTION_COPY.signInChanged : `${name} reports another billing mode. Reconnect it.`,
    );
  return null;
}

/**
 * The subscription accounts a thread has used on a provider, null for the first sign-in. Its own
 * turns come before a plan's lanes, the newest first.
 */
function usedAccounts(store: Store, taskId: string, family: ChatFamily): (string | null)[] {
  const turns = store.db
    .prepare(
      "SELECT body FROM chat_turns WHERE task_id=? AND json_extract(body,'$.selection.family')=? ORDER BY json_extract(body,'$.slice') IS NULL DESC, sequence DESC",
    )
    .all(taskId, family)
    .map((row) => ChatTurnSchema.parse(JSON.parse(row.body as string)));
  return accountsRan(turns, (id) => store.connection(id))
    .filter((value) => value.subscription)
    .map((value) => (value.account === 'primary' ? null : value.account));
}

/**
 * The account that keeps a thread from moving a provider to `target` by hand, or undefined when
 * the move is free. Once a thread has used a provider it keeps that provider's account (ADR 0084),
 * so a limit there never turns into more of the same provider. A provider the thread has not used
 * takes either account.
 */
export const otherUsedAccount = (
  store: Store,
  taskId: string,
  family: ChatFamily,
  target: string | null,
) => usedAccounts(store, taskId, family).find((account) => account !== target);

/** A spend with any amount in another currency turned into one more unreported turn. */
function inUsd(spend: Spend): Spend {
  const other = (part: { currency: string } | null) => !!part && part.currency !== 'USD';
  if (!other(spend.reported) && !other(spend.estimated)) return spend;
  return {
    reported: other(spend.reported) ? null : spend.reported,
    estimated: other(spend.estimated) ? null : spend.estimated,
    unreportedTurns:
      spend.unreportedTurns + Number(other(spend.reported)) + Number(other(spend.estimated)),
  };
}

/** Local midnight on the first of a month in `timeZone`, as a UTC ISO time. */
function monthStart(year: number, month: number, timeZone: string): string {
  const fields = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  // How far the zone's wall clock runs ahead of UTC at one instant.
  const offset = (ms: number) => {
    const part = Object.fromEntries(
      fields.formatToParts(new Date(ms)).map((value) => [value.type, Number(value.value)]),
    );
    const wall = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
    return wall - Math.floor(ms / 1000) * 1000;
  };
  // The offset at UTC midnight can differ from the one at local midnight when a zone changes its
  // clock that night, so the second pass reads it where the first one landed.
  const midnight = Date.UTC(year, month - 1, 1);
  const first = midnight - offset(midnight);
  return new Date(midnight - offset(first)).toISOString();
}

/**
 * The calendar month `at` falls in, read in `timeZone`, as YYYY-MM with its start and the next
 * month's start in UTC. A budget month starts at local midnight on the first.
 */
export function budgetMonth(at: string, timeZone: string) {
  const part = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric' })
      .formatToParts(new Date(at))
      .map((value) => [value.type, Number(value.value)]),
  );
  const { year, month } = part as { year: number; month: number };
  return {
    month: `${year}-${String(month).padStart(2, '0')}`,
    from: monthStart(year, month, timeZone),
    to: month === 12 ? monthStart(year + 1, 1, timeZone) : monthStart(year, month + 1, timeZone),
  };
}

/**
 * This month's budgets and spend. Spend comes from the api_spend ledger, which outlives threads
 * and connections, so the total counts turns on connections since forgotten.
 */
export function readBudgets(
  store: Store,
  connections: readonly Connection[],
  at: string,
  timeZone: string,
): ApiBudgets {
  const { month, from, to } = budgetMonth(at, timeZone);
  const rows = store
    .apiSpendBetween(from, to)
    .map((row) => ({ connectionId: row.connectionId, spend: inUsd(row.spend) }));
  const budgets = new Map(store.apiBudgets().map((row) => [row.connectionId, row.usdMicros]));
  return {
    month,
    timeZone,
    connections: connections
      .filter((connection) => connection.billingMode === 'api')
      .map(({ connectionId }) => ({
        connectionId,
        usdMicros: budgets.get(connectionId) ?? null,
        spend: sumSpend(
          rows.filter((row) => row.connectionId === connectionId).map((row) => row.spend),
        ),
      })),
    capUsdMicros: store.apiBudgetCap(),
    total: sumSpend(rows.map((row) => row.spend)),
  };
}

/** A budget in whole dollars when it is one, otherwise with cents. Spend always shows cents. */
const dollars = (micros: number, cents = micros % 1_000_000 !== 0) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: cents ? 2 : 0,
  }).format(micros / 1_000_000);

const BUDGET_NEXT = `${CONNECTION_COPY.raiseBudget}, ${CONNECTION_COPY.waitForNextMonth.toLowerCase()} or ${CONNECTION_COPY.chooseByHand.toLowerCase()}.`;

/**
 * Why the next turn on an API connection may not start for money: its own monthly budget or the
 * cap over every API connection is used up. The connection's own budget is named first. A turn
 * already running is never judged here, so it finishes and its cost counts.
 */
export function budgetRefusal(
  store: Store,
  connection: Connection,
  at: string,
  timeZone: string,
): Refusal | null {
  if (connection.billingMode !== 'api') return null;
  const budget = store.apiBudgets().find((row) => row.connectionId === connection.connectionId);
  const cap = store.apiBudgetCap();
  if (!budget && cap === null) return null;
  const read = readBudgets(store, [connection], at, timeZone);
  const spent = countedMicros(read.connections[0]?.spend ?? null);
  const name = connection.label ?? CONNECTION_COPY.apiLabel;
  if (budget && spent >= budget.usdMicros)
    return {
      outcome: 'refused',
      reason: 'budget-reached',
      message: `${name} reached its monthly budget of ${dollars(budget.usdMicros)}, with ${dollars(spent, true)} spent this month.`,
      next: BUDGET_NEXT,
    };
  const total = countedMicros(read.total);
  if (cap !== null && total >= cap)
    return {
      outcome: 'refused',
      reason: 'budget-cap-reached',
      message: `API connections reached the monthly cap of ${dollars(cap)}, with ${dollars(total, true)} spent this month.`,
      next: BUDGET_NEXT,
    };
  return null;
}

/** A turn on an API connection before anything reported its cost. */
export const UNREPORTED: Spend = { reported: null, estimated: null, unreportedTurns: 1 };

/**
 * The sum of turn spends. Reported, estimated and unreported stay apart. An amount in a currency
 * other than the first one seen counts as an unreported turn, since two currencies do not add. A
 * summed estimate dates from its oldest part and counts as a price table when any part was one.
 */
export function sumSpend(spends: readonly Spend[]): Spend | null {
  if (!spends.length) return null;
  let total: Spend = { reported: null, estimated: null, unreportedTurns: 0 };
  for (const spend of spends) total = addSpend(total, spend);
  return SpendSchema.parse(total);
}

const addMicros = (a: number, b: number) => Math.min(a + b, Number.MAX_SAFE_INTEGER);

function addSpend(total: Spend, spend: Spend): Spend {
  let { reported, estimated, unreportedTurns } = total;
  unreportedTurns += spend.unreportedTurns;
  if (spend.reported) {
    if (!reported) reported = spend.reported;
    else if (reported.currency !== spend.reported.currency) unreportedTurns += 1;
    else
      reported = {
        ...reported,
        amountMicros: addMicros(reported.amountMicros, spend.reported.amountMicros),
      };
  }
  if (spend.estimated) {
    if (!estimated) estimated = spend.estimated;
    else if (estimated.currency !== spend.estimated.currency) unreportedTurns += 1;
    else
      estimated = {
        ...estimated,
        amountMicros: addMicros(estimated.amountMicros, spend.estimated.amountMicros),
        basis: spend.estimated.basis === 'price-table' ? 'price-table' : estimated.basis,
        at: spend.estimated.at < estimated.at ? spend.estimated.at : estimated.at,
      };
  }
  return { reported, estimated, unreportedTurns };
}

export class ConnectionsRefused extends Error {
  reason:
    | 'task-not-found'
    | 'connection-not-found'
    | 'connections-full'
    | 'profile-unavailable'
    | 'connection-family'
    | 'second-account-unavailable'
    | 'second-account-taken'
    | 'account-kept'
    | 'not-api-connection';
  next: string;
  constructor(reason: ConnectionsRefused['reason'], next: string) {
    super(next);
    this.reason = reason;
    this.next = next;
  }
}

/**
 * What a family's client does for an API connection outside any turn. Each works in the
 * connection's own profile folder and never touches a sign-in CrewKite does not own.
 */
export type ConnectionClient = {
  projectKeysAvailable?: () => boolean;
  forgetProjectKey?: (id: string) => void;
  /** Makes the profile folder, private to the person, before anyone signs in there. */
  prepare: (connection: Connection) => void;
  /** The line the person runs in their own terminal to sign the profile in. No key passes here. */
  loginLine: (connection: Connection) => string;
  /**
   * The mode the profile is signed in with, read by the client outside any turn. Null when it is
   * signed out. Undefined when the read failed or named something CrewKite cannot place.
   */
  readMode: (connection: Connection) => Promise<BillingMode | null | undefined>;
  signOut: (connection: Connection) => Promise<void>;
  /** Whether this build can sign a second account in for the family. Missing reads as no. */
  secondAccount?: (family: ConnectionFamily) => boolean;
  /**
   * Whether a second account's client reports the same identity as the family's first sign-in.
   * False when either reports none, so the check degrades to the person's own label.
   */
  sameAsPrimary?: (connection: Connection) => Promise<boolean>;
};

type PrimaryLabel = { connectionId: string; identity?: string; epoch: number };

/**
 * The connection records and the person's assignments. Keeping a connection, assigning it and
 * permission to run stay three facts: a restart restores the first two and never the third.
 * Every change runs inside the caller's transaction, except a proof and the restore at startup.
 */
export class Connections {
  private readonly store: Store;
  private readonly now: () => string;
  /** The zone whose calendar month a budget covers. */
  private readonly timeZone: string;
  private readonly id: () => string;
  private readonly client: ConnectionClient;
  /** Stops every open turn on a connection that just stopped being available. */
  private readonly stopTurns: (connectionId: string) => void;
  /** Drops what every thread allowed on a connection, inside the caller's transaction. */
  private readonly dropGrants: (connectionId: string) => void;

  constructor(deps: {
    store: Store;
    now: () => string;
    timeZone?: string;
    id: () => string;
    client: ConnectionClient;
    stopTurns?: (connectionId: string) => void;
    dropGrants?: (connectionId: string) => void;
  }) {
    this.store = deps.store;
    this.now = deps.now;
    this.timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.id = deps.id;
    this.client = deps.client;
    this.stopTurns = deps.stopTurns ?? (() => {});
    this.dropGrants = deps.dropGrants ?? (() => {});
  }

  // The first sign-in has no connection row. Its label lasts only for this controller session.
  private readonly primary = new Map<ConnectionFamily, PrimaryLabel>();

  forgetPrimary(family: ConnectionFamily) {
    this.primary.delete(family);
  }

  async comparePrimary(
    family: ConnectionFamily,
    connectionId: string,
    second: string | null | undefined,
    read: () => Promise<{ identity?: string | null; subscription: boolean }>,
  ): Promise<boolean> {
    this.primary.delete(family);
    if (!second) return false;
    // A reconnect during the read drops this row. A late result can only fill the old row.
    const row: PrimaryLabel = {
      connectionId,
      epoch: this.store.usageEpoch(family),
    };
    if (!this.store.signedOut(family)) this.primary.set(family, row);
    const { identity, subscription } = await read();
    if (!identity) return false;
    const same = identity.toLowerCase() === second.toLowerCase();
    if (!same && subscription && identity.length <= 320) row.identity = identity;
    return same;
  }

  private primaryIdentities(connections: Connection[]) {
    const labels: NonNullable<ConnectionsRead['primaryIdentities']> = {};
    for (const [family, row] of this.primary) {
      if (
        !row.identity ||
        row.epoch !== this.store.usageEpoch(family) ||
        this.store.signedOut(family)
      )
        continue;
      if (connections.some((c) => c.connectionId === row.connectionId && c.readiness === 'ready'))
        labels[family] = row.identity;
    }
    return labels;
  }

  /**
   * The connections, the given thread's assignments, the spend on each API connection and this
   * month's budgets. Spend comes from the turns that ran there, in every thread.
   */
  read(taskId?: string, desktop = false): ConnectionsRead {
    if (taskId !== undefined && !this.store.get('task', taskId))
      throw new ConnectionsRefused('task-not-found', 'Choose a registered thread.');
    const connections = this.store.connections();
    // The rail reads this after every turn, so a home with no connection skips the turn scan. A
    // turn still running has not had its chance to report, so it counts once it ends. A crash
    // still ends it on restart, unreported.
    const rows = connections.length
      ? (this.store.db
          .prepare(
            "SELECT json_extract(body,'$.connectionId') AS connection_id, json_extract(body,'$.spend') AS spend FROM chat_turns WHERE json_extract(body,'$.connectionId') IS NOT NULL AND json_extract(body,'$.spend') IS NOT NULL AND json_extract(body,'$.endedAt') IS NOT NULL",
          )
          .all() as { connection_id: string; spend: string }[])
      : [];
    const spend = connections.flatMap(({ connectionId }) => {
      const total = sumSpend(
        rows
          .filter((row) => row.connection_id === connectionId)
          .map((row) => SpendSchema.parse(JSON.parse(row.spend))),
      );
      return total ? [{ connectionId, spend: total }] : [];
    });
    const assignments =
      taskId === undefined
        ? []
        : this.store
            .connectionAssignments(taskId)
            .map(({ taskId, role, family, connectionId }) => ({
              taskId,
              role,
              family,
              connectionId,
            }));
    // The person can run a connection's sign-in line again at any time. One that cannot be built
    // leaves only its own line out.
    const loginLines = connections.flatMap((connection) => {
      if (connection.billingMode === 'local') return [];
      try {
        return [{ connectionId: connection.connectionId, line: this.client.loginLine(connection) }];
      } catch {
        return [];
      }
    });
    const usage = this.store.connectionUsage();
    const budgets = readBudgets(this.store, connections, this.now(), this.timeZone);
    return {
      connections,
      assignments,
      spend,
      loginLines,
      usage,
      budgets,
      ...(desktop && !taskId ? { primaryIdentities: this.primaryIdentities(connections) } : {}),
    };
  }

  /**
   * Sets or clears one API connection's monthly budget. A subscription has its provider's own
   * limits, so only an API connection takes one. A lower budget never stops a running turn.
   */
  setBudget(connectionId: string, usdMicros: number | null) {
    if (this.find(connectionId).billingMode !== 'api')
      throw new ConnectionsRefused(
        'not-api-connection',
        'Only an API connection takes a budget. Its provider caps a subscription.',
      );
    this.store.setApiBudget(connectionId, usdMicros, this.now());
  }

  /** Sets or clears the one monthly cap over every API connection together. */
  setBudgetCap(usdMicros: number | null) {
    this.store.setApiBudgetCap(usdMicros, this.now());
  }

  /**
   * A new connection with its own profile folder: an API connection, or the family's second
   * account. It starts with no proof, so it admits nothing until the person signs the profile in
   * and a check proves the mode. Keep connected starts off for an API connection and on for a
   * second account, as for the first sign-in (ADR 0051). Restoring never starts work.
   */
  add(
    family: ConnectionFamily | 'google',
    label: string | undefined,
    billingMode: 'subscription' | 'api' = 'api',
  ) {
    const all = this.store.connections();
    if (all.length >= MAX_CONNECTIONS)
      throw new ConnectionsRefused(
        'connections-full',
        `CrewKite keeps at most ${MAX_CONNECTIONS} connections. Forget one first.`,
      );
    if (
      billingMode === 'subscription' &&
      (family === 'google' || !this.client.secondAccount?.(family))
    )
      throw new ConnectionsRefused(
        'second-account-unavailable',
        'A second account is not available for this provider in this build.',
      );
    if (
      billingMode === 'subscription' &&
      all.some((value) => value.family === family && value.billingMode === 'subscription')
    )
      throw new ConnectionsRefused('second-account-taken', CONNECTION_COPY.secondAccountTaken);
    if (family === 'google' && !this.client.projectKeysAvailable?.())
      throw new ConnectionsRefused(
        'profile-unavailable',
        'Add a Google project key in the packaged Mac app with Keychain available.',
      );
    const connectionId = this.id();
    const prefix = billingMode === 'api' ? 'api' : 'account';
    const connection: Connection = {
      connectionId,
      family,
      backend: family === 'google' ? 'google-api' : 'native-client',
      billingMode,
      profileId: `${prefix}-${connectionId.slice(4).toLowerCase()}`,
      ...(label ? { label } : {}),
      keepConnected: billingMode === 'subscription' || family === 'google',
      readiness: 'needs-attention',
      proofGeneration: 0,
      observedMode: null,
      observedAt: null,
    };
    // The folder comes first. A link in its path or a folder others can read refuses the command
    // with an answer, so the desktop does not keep the command and hold every other change. If the
    // row write fails after this, the folder stays, since it holds no sign-in yet.
    try {
      this.client.prepare(connection);
    } catch {
      throw new ConnectionsRefused(
        'profile-unavailable',
        "CrewKite could not make this connection's folder. Its path must be real folders that only you can read. Fix the folder, then add the connection again.",
      );
    }
    this.put(connection);
    return { connection, loginLine: this.client.loginLine(connection) };
  }

  /**
   * Asks the connection's own client for its mode, outside any turn, and records the answer in a
   * transaction of its own. A signed-out client disconnects the connection, and an answer CrewKite
   * cannot place records nothing. It never sends a prompt or starts work. `reconnect` marks the
   * person's own check, the one proof that brings back a disconnected connection.
   */
  async prove(connectionId: string, reconnect: boolean): Promise<CommandResult> {
    const gone: CommandResult = {
      outcome: 'blocked',
      reason: 'connection-not-found',
      next: 'This connection is gone. Read the connections again.',
    };
    const connection = this.store.connection(connectionId);
    if (!connection) return gone;
    const mode = await this.client.readMode(connection).catch(() => undefined);
    if (mode === undefined)
      return {
        outcome: 'blocked',
        reason: 'proof-unavailable',
        next: 'The client did not say which mode it is signed in with. Check that it is installed, then check again.',
      };
    // Two sign-ins to one account are one allowance, so the second is refused before it is ready.
    if (
      mode === 'subscription' &&
      connection.billingMode === 'subscription' &&
      (await this.client.sameAsPrimary?.(connection).catch(() => false))
    ) {
      // A ready account that was signed in to the first account since stops admitting turns now.
      this.store.transaction(() => {
        const current = this.store.connection(connectionId);
        if (!current || current.readiness === 'disconnected') return;
        this.dropGrants(connectionId);
        this.put({
          ...current,
          proofGeneration: current.proofGeneration + 1,
          readiness: 'needs-attention',
        });
      });
      return {
        outcome: 'blocked',
        reason: 'duplicate-account',
        next: `${CONNECTION_COPY.duplicateAccount} Sign this profile in to your other account, then check again.`,
      };
    }
    let saved: Connection | undefined;
    try {
      // A Disconnect pressed while the client was read is the later word, so the answer to a check
      // that began on a connected one does not bring the connection back.
      saved = this.record(connectionId, mode, reconnect && connection.readiness === 'disconnected');
    } catch {
      return gone;
    }
    if (!saved) return gone;
    if (mode === null)
      return {
        outcome: 'blocked',
        reason: 'signed-out',
        next: 'Run the sign-in line in your terminal, then check again.',
      };
    if (saved.readiness === 'needs-attention')
      return {
        outcome: 'blocked',
        reason: 'mode-mismatch',
        next:
          saved.billingMode === 'subscription'
            ? CONNECTION_COPY.accountSignInChanged
            : CONNECTION_COPY.signInChanged,
      };
    return { outcome: 'applied', data: { kind: 'connections', ...this.read() } };
  }

  /**
   * Records the mode a client proved for a connection's profile, the person's check or a turn's
   * own read, in a transaction of its own. A signed-out client disconnects the connection, and
   * every turn still running on it stops once that commits. Undefined when the connection is gone.
   */
  record(
    connectionId: string,
    mode: BillingMode | null,
    reconnect = false,
    /** The generation the proof's turn started on, when a turn sent it. */
    generation?: number,
  ): Connection | undefined {
    const effects: (() => void)[] = [];
    const saved = this.store.transaction(() => {
      const current = this.store.connection(connectionId);
      if (!current) return undefined;
      // A proof from a turn that started before the last one was made never makes the connection
      // ready again: that newer proof may have found a mismatch. A mismatch or a sign-out still
      // counts from any turn, since it only stops work.
      if (
        generation !== undefined &&
        generation < current.proofGeneration &&
        mode === current.billingMode
      )
        return current;
      return mode === null
        ? this.disconnect(connectionId, effects)
        : this.observe(connectionId, mode, reconnect);
    });
    for (const effect of effects) effect();
    return saved;
  }

  /** The connection a turn of this role on this family runs on, or null for its own route. */
  route(taskId: string, role: ChatRole, family: ChatFamily): Connection | null {
    return routeFor(
      this.store.connectionAssignments(taskId),
      (connectionId) => this.store.connection(connectionId),
      role,
      family,
    );
  }

  /** Only the person's explicit choice reaches here. The contract refuses any other consent. */
  assign(taskId: string, role: ConnectionRole, connectionId: string) {
    this.thread(taskId);
    const { family, billingMode } = this.find(connectionId);
    if (
      billingMode === 'subscription' &&
      otherUsedAccount(this.store, taskId, family, connectionId) !== undefined
    )
      throw new ConnectionsRefused(...ACCOUNT_KEPT);
    this.store.putConnectionAssignment({ taskId, role, family, connectionId }, this.now());
  }

  /** Takes the person's assignments off, and refuses when every one of them stays. */
  unassign(taskId: string, role: ConnectionRole, family?: ChatFamily) {
    this.thread(taskId);
    const held = this.store
      .connectionAssignments(taskId)
      .filter((row) => row.role === role && (!family || row.family === family));
    if (held.length && !held.filter((row) => this.release(row)).length)
      throw new ConnectionsRefused(...ACCOUNT_KEPT);
  }

  /**
   * Takes one assignment off. With none on the thread below it, the next turn would run on the
   * first sign-in, so a second account the thread has used stays, and an API connection gives its
   * place back to that account. Returns false when the assignment stays.
   */
  private release(row: ConnectionAssignment): boolean {
    const { taskId, role, family } = row;
    const below =
      role !== 'thread' &&
      this.store
        .connectionAssignments(taskId)
        .some((other) => other.role === 'thread' && other.family === family);
    const used = below ? [] : usedAccounts(this.store, taskId, family);
    if (used.includes(row.connectionId)) return false;
    this.store.deleteConnectionAssignments(taskId, role, family);
    if (used[0])
      this.store.putConnectionAssignment(
        { taskId, role, family, connectionId: used[0] },
        this.now(),
      );
    return true;
  }

  setShowOnRail(connectionId: string, choice: boolean | null) {
    const connection = this.find(connectionId);
    if (choice === null) delete connection.showOnRail;
    else connection.showOnRail = choice;
    this.put(connection);
  }

  setKeepConnected(connectionId: string, keepConnected: boolean): Connection {
    const connection = this.find(connectionId);
    return this.put({ ...connection, keepConnected });
  }

  /**
   * A second account's own Allow credit spending switch (ADR 0052). It never touches the family's
   * switch, which belongs to the first sign-in. Only a subscription connection on `family` has one.
   */
  setCreditSpending(connectionId: string, family: ChatFamily, creditSpending: boolean): Connection {
    const connection = this.find(connectionId);
    if (connection.billingMode !== 'subscription' || connection.family !== family)
      throw new ConnectionsRefused(
        'connection-family',
        'Only a second subscription account on this provider has its own credit switch.',
      );
    return this.put({ ...connection, creditSpending });
  }

  /**
   * Ends availability now. The record, its Keep connected choice and its assignments stay, so a
   * turn assigned to it is refused with a reason and never moves to another connection. A turn
   * already running on it stops once the change commits. What threads allowed on it is dropped,
   * since the next sign-in may be another account.
   */
  disconnect(connectionId: string, effects: (() => void)[] = []): Connection {
    const connection = this.put({
      ...this.find(connectionId),
      readiness: 'disconnected',
      observedMode: null,
      observedAt: null,
    });
    this.dropGrants(connectionId);
    effects.push(() => this.stopTurns(connectionId));
    return connection;
  }

  /**
   * Removes the record, every assignment to it and what threads allowed on it, stops a turn
   * running on it, then signs the owned profile out.
   */
  forget(connectionId: string, effects: (() => void)[]) {
    const connection = this.find(connectionId);
    if (connection.backend === 'google-api') {
      try {
        if (!this.client.forgetProjectKey) throw Error();
        this.client.forgetProjectKey(connectionId);
      } catch {
        throw new ConnectionsRefused(
          'profile-unavailable',
          'Could not remove the Google key. Unlock Keychain and retry Forget in the packaged Mac app.',
        );
      }
    }
    // A thread that used a second account under this API connection goes back to that account.
    if (connection.billingMode === 'api')
      for (const { task_id } of this.store.db
        .prepare('SELECT DISTINCT task_id FROM connection_assignments WHERE connection_id=?')
        .all(connectionId))
        for (const row of this.store.connectionAssignments(task_id as string))
          if (row.connectionId === connectionId) this.release(row);
    this.store.deleteConnection(connectionId);
    this.dropGrants(connectionId);
    effects.push(() => {
      this.stopTurns(connectionId);
      void this.client.signOut(connection).catch(() => {});
    });
  }

  /**
   * Records the mode the client just proved for the connection's profile, inside the caller's
   * transaction. Each proof moves the generation, so a proof read before it never admits a turn.
   * A mode other than the chosen one leaves the connection needing attention. A proof from a turn
   * or a restart leaves a disconnected connection as it is. Only the person's own check, with
   * `reconnect`, brings it back.
   */
  observe(connectionId: string, mode: BillingMode, reconnect = false): Connection {
    const connection = this.find(connectionId);
    if (connection.readiness === 'disconnected' && !reconnect) return connection;
    // Another mode means another sign-in, maybe another account, so what threads allowed on the
    // connection is dropped.
    if (mode !== connection.billingMode) this.dropGrants(connectionId);
    return this.put({
      ...connection,
      proofGeneration: connection.proofGeneration + 1,
      observedMode: mode,
      observedAt: this.now(),
      readiness: mode === connection.billingMode ? 'ready' : 'needs-attention',
    });
  }

  /**
   * At startup no earlier proof counts. A kept connection asks its client for the mode again,
   * through the same read the person's check uses, and starts no work. One not kept stays
   * disconnected until the person reconnects it. Local keeps its own setup and restore. The
   * records change before this returns, and a failure there stops startup. The proofs start once
   * startup has finished.
   */
  restore(): Promise<void> {
    const kept = this.store.transaction(() =>
      this.store.connections().flatMap((connection) => {
        if (connection.backend === 'local-runtime') return [];
        const keep = connection.keepConnected && connection.readiness !== 'disconnected';
        this.put({
          ...connection,
          readiness: keep ? 'needs-attention' : 'disconnected',
          observedMode: null,
          observedAt: null,
        });
        return keep ? [connection.connectionId] : [];
      }),
    );
    return Promise.resolve()
      .then(() => Promise.all(kept.map((connectionId) => this.prove(connectionId, false))))
      .then(() => {});
  }

  private put(connection: Connection): Connection {
    this.store.putConnection(connection, this.now());
    return connection;
  }

  private find(connectionId: string): Connection {
    const connection = this.store.connection(connectionId);
    if (!connection)
      throw new ConnectionsRefused(
        'connection-not-found',
        'This connection is gone. Read the connections again.',
      );
    return connection;
  }

  private thread(taskId: string) {
    if (!this.store.get('task', taskId))
      throw new ConnectionsRefused('task-not-found', 'Choose a registered thread.');
  }
}

export type ConnectionsCommand = Extract<
  Command,
  {
    command:
      | 'ReadConnections'
      | 'AddConnection'
      | 'AssignConnection'
      | 'UnassignConnection'
      | 'SetShowOnRail'
      | 'SetKeepConnected'
      | 'DisconnectConnection'
      | 'ForgetConnection'
      | 'SetApiBudget'
      | 'SetApiBudgetCap';
  }
>;

/**
 * The commands that change connections. The controller does not race them on a revision. A proof
 * runs outside the journal, since it waits on the client and changes only what the client says.
 */
export const connectionMutations = [
  'AddConnection',
  'AssignConnection',
  'UnassignConnection',
  'SetShowOnRail',
  'SetKeepConnected',
  'DisconnectConnection',
  'ForgetConnection',
  'SetApiBudget',
  'SetApiBudgetCap',
];

/**
 * Runs one connections command. A read answers with the records, the thread's assignments and the
 * spend. A change answers applied, and the caller reads again to see it. A refusal comes back as a
 * blocked result that carries the sentence for the person.
 */
export function connectionsCommand(
  connections: Connections,
  command: ConnectionsCommand,
  effects: (() => void)[],
  activeRoutes?: () => ConnectionsRead['activeRoutes'],
): CommandResult {
  try {
    if (command.command === 'ReadConnections')
      return {
        outcome: 'applied',
        data: {
          kind: 'connections',
          ...(command.actor?.kind === 'desktop' && !command.payload.taskId
            ? { activeRoutes: activeRoutes?.() ?? [] }
            : {}),
          ...connections.read(command.payload.taskId, command.actor?.kind === 'desktop'),
        },
      };
    if (command.command === 'AddConnection')
      return {
        outcome: 'applied',
        data: {
          kind: 'connection-added',
          ...connections.add(
            command.payload.family,
            command.payload.label,
            command.payload.billingMode,
          ),
        },
      };
    if (command.command === 'AssignConnection')
      connections.assign(
        command.payload.taskId,
        command.payload.role,
        command.payload.connectionId,
      );
    else if (command.command === 'UnassignConnection')
      connections.unassign(command.payload.taskId, command.payload.role, command.payload.family);
    else if (command.command === 'SetShowOnRail')
      connections.setShowOnRail(command.payload.connectionId, command.payload.showOnRail);
    else if (command.command === 'SetKeepConnected')
      connections.setKeepConnected(command.payload.connectionId, command.payload.keepConnected);
    else if (command.command === 'DisconnectConnection')
      connections.disconnect(command.payload.connectionId, effects);
    else if (command.command === 'SetApiBudget')
      connections.setBudget(command.payload.connectionId, command.payload.usdMicros);
    else if (command.command === 'SetApiBudgetCap')
      connections.setBudgetCap(command.payload.usdMicros);
    else connections.forget(command.payload.connectionId, effects);
    return { outcome: 'applied' };
  } catch (failure) {
    if (failure instanceof ConnectionsRefused)
      return { outcome: 'blocked', reason: failure.reason, next: failure.next };
    throw failure;
  }
}
