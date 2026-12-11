import {
  type AccountSet,
  accountName,
  allowanceExhausted,
  type ChatCatalogRead,
  type ChatCredits,
  type ChatFamily,
  type ChatRole,
  type ChatTurn,
  type Connection,
  type ConnectionAssignment,
  type ConnectionUsageWindow,
  routeFor,
  tightestAllowance,
} from '@crewkite/contracts';

// Account routes (ADR 0075). A route is the connection a turn runs on, or the family's own
// sign-in. These helpers hold the rules that never touch the database, so the service and the
// tests read the same code.

/** The key the busy guard compares: one turn runs per route, so two accounts can run together. */
export const routeKey = (connection: Pick<Connection, 'connectionId'> | null, family: ChatFamily) =>
  connection?.connectionId ?? family;

/** The refusal for set 2 on a home, or a provider, with no second account. */
export const NO_SECOND_ACCOUNT = [
  'no-second-account',
  'Add a second account in Settings, then choose set 2.',
] as const;

/**
 * The connection a turn of this role on this family runs on, or null for the family's own route.
 * With no `set` it is the thread's route. A plan slice the person put on its own set (ADR 0077)
 * resolves that set the way AssignAccountSet would for the thread: set 1 is the first sign-in,
 * set 2 the family's second account, and a provider with one account lends it to both. A role's
 * own assignment and an API connection in the thread's slot were made by hand, and a set never
 * moves either.
 */
export function laneRoute(
  assignments: readonly Pick<ConnectionAssignment, 'role' | 'connectionId' | 'family'>[],
  connection: (connectionId: string) => Connection | undefined,
  second: (family: ChatFamily) => Connection | undefined,
  role: ChatRole,
  family: ChatFamily,
  set: AccountSet | undefined,
): Connection | null {
  const held = routeFor(assignments, connection, role, family);
  if (set === undefined) return held;
  const roles = assignments.filter((value) => value.role !== 'thread');
  const own = routeFor(roles, connection, role, family);
  if (own) return own;
  if (held && held.billingMode !== 'subscription') return held;
  return set === 2 ? (second(family) ?? null) : null;
}

/** The account a turn ran on, as the busy guard and the sibling record name it. */
export const turnRoute = (turn: Pick<ChatTurn, 'connectionId' | 'selection'>) =>
  routeKey(turn.connectionId ? { connectionId: turn.connectionId } : null, turn.selection.family);

export type AccountReading = {
  connectionId: string;
  windows: readonly ConnectionUsageWindow[];
  readAt: string | null;
  credits?: ChatCredits;
};

/**
 * An account's credit reading as of now, read the way the first sign-in's is. Credits belong to
 * one bucket of the reading: `codex` when a window names it, else the first bucket stored. A
 * reached limit lifts at the latest reset among that bucket's windows that read zero, ignoring a
 * window with no reset. With no such reset it stands until the next reading.
 */
function currentCredits(reading: AccountReading | undefined, nowMs: number): ChatCredits | null {
  const credits = reading?.credits;
  if (!reading || !credits?.limitReached) return credits ?? null;
  const buckets = reading.windows.map((window) => window.windowId.split(':')[0]);
  const bucket = buckets.includes('codex') ? 'codex' : buckets[0];
  const resets = reading.windows
    .filter((window) => window.windowId.startsWith(`${bucket}:`) && window.percent === 0)
    .flatMap((window) => (window.resetsAt ? [window.resetsAt] : []))
    .sort();
  const reset = resets.at(-1);
  return reset !== undefined && Date.parse(reset) <= nowMs
    ? { ...credits, limitReached: false }
    : credits;
}

/**
 * The catalog as one thread sees it. For OpenAI and Anthropic, a family whose resolved route is a
 * second subscription account carries that account's own windows, credit reading and credit
 * switch and nothing from the first sign-in, so a ranking, the credit gate and a usage stop see
 * one account per provider. An account with no reading has no windows and no credits, which read
 * as unknown and never as full. An API connection never reaches the entries.
 */
export function threadCatalog(
  catalog: ChatCatalogRead,
  route: (family: ChatFamily) => Connection | null,
  readings: readonly AccountReading[],
  nowMs: number,
): ChatCatalogRead {
  return {
    ...catalog,
    families: catalog.families.map((entry) => {
      if (entry.family !== 'openai' && entry.family !== 'anthropic') return entry;
      const connection = route(entry.family);
      if (connection?.billingMode !== 'subscription') return entry;
      const reading = readings.find((value) => value.connectionId === connection.connectionId);
      // The route's own readiness decides, so a thread on set 2 still ranks a ready account 2 when
      // the first sign-in is signed out, and never ranks one that cannot run.
      const connected = connection.readiness === 'ready';
      return {
        ...entry,
        connected,
        reason: connected ? null : 'account-not-ready',
        defaultModel: connected ? (entry.defaultModel ?? entry.models[0]?.model ?? null) : null,
        remaining: (reading?.windows ?? []).map((window) => {
          // A reading from the future or from before a reset says nothing about now.
          const current =
            window.observedAt !== null &&
            Date.parse(window.observedAt) <= nowMs &&
            (window.resetsAt === null || Date.parse(window.resetsAt) > nowMs);
          return { ...window, percent: current ? window.percent : null };
        }),
        readAt: reading?.readAt ?? null,
        credits: currentCredits(reading, nowMs),
        creditSpending: connection.creditSpending === true,
      };
    }),
  };
}

/** One account a thread ran a turn on. `subscription` is false for an API connection. */
export type RanOn = { family: ChatFamily; account: string; subscription: boolean };

/**
 * The accounts a thread ran on since the person last chose its set: every turn that started at
 * or after `chosenAt`, or every turn when the set was never chosen. A tie counts, so a turn never
 * slips out of the record. A connection that is gone does not count as a subscription account.
 */
export function accountsRan(
  turns: readonly ChatTurn[],
  chosenAt: string | undefined,
  connection: (connectionId: string) => Pick<Connection, 'billingMode'> | undefined,
): RanOn[] {
  const since = chosenAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(chosenAt);
  const ran = new Map<string, RanOn>();
  for (const turn of turns) {
    if (Date.parse(turn.startedAt) < since) continue;
    const found = turn.connectionId ? connection(turn.connectionId) : undefined;
    const account = turn.connectionId ?? 'primary';
    // A forgotten connection is no account of a set: nothing can route to it any more, and an API
    // connection's record must not leave a subscription account behind.
    const subscription = turn.connectionId ? found?.billingMode === 'subscription' : true;
    ran.set(`${turn.selection.family} ${account}`, {
      family: turn.selection.family,
      account,
      subscription,
    });
  }
  return [...ran.values()];
}

/**
 * Whether landing on `target` would put the thread on the sibling of an account it already ran
 * on: another subscription account of the same provider. Every automatic move asks this before it
 * picks a provider, so a cap never reaches the second account of a provider directly or through
 * a third one. Only the person's own command moves the set, and that stamps a new time.
 */
export function reachesSibling(ran: readonly RanOn[], target: RanOn): boolean {
  return (
    target.subscription &&
    ran.some(
      (value) =>
        value.family === target.family && value.subscription && value.account !== target.account,
    )
  );
}

/**
 * Whether a turn's end proves a subscription cap. The adapter says the turn ended on a usage
 * limit, and one of two facts backs it: the failure names a reset time, or the account's own
 * reading shows its allowance used up. A bare rate-limit answer with neither stops the turn with
 * the provider's words and offers nothing.
 */
export function capEvidence(
  turn: Pick<ChatTurn, 'failure' | 'stopReason' | 'selection'>,
  entry: ChatCatalogRead['families'][number] | undefined,
): boolean {
  if (turn.stopReason !== 'limit' || turn.failure?.kind !== 'usage-limit') return false;
  return (
    turn.failure.resetsAt !== null || (!!entry && allowanceExhausted(entry, turn.selection.model))
  );
}

export type CappedAccount = {
  family: ChatFamily;
  account: AccountSet;
  resetsAt: string | null;
};

/**
 * The accounts of the thread's set that have no allowance: the family that just stopped, and any
 * other connected family whose reading is used up. `account` is 1 for a first sign-in and 2 for a
 * second account.
 */
export function cappedAccounts(
  families: ChatCatalogRead['families'],
  accountOf: (family: ChatFamily) => AccountSet,
  stopped: { family: ChatFamily; resetsAt: string | null; model: string },
): CappedAccount[] {
  const capped: CappedAccount[] = [];
  for (const entry of families) {
    if (!entry.connected && entry.family !== stopped.family) continue;
    const hit = entry.family === stopped.family;
    const model = hit ? stopped.model : null;
    if (!hit && !allowanceExhausted(entry, model)) continue;
    capped.push({
      family: entry.family,
      account: accountOf(entry.family),
      resetsAt: (hit ? stopped.resetsAt : null) ?? tightestAllowance(entry, model).resetsAt,
    });
  }
  return capped;
}

const named = (name: string, capped: CappedAccount) =>
  `${accountName(name, capped.account)}${capped.resetsAt ? ` (resets ${capped.resetsAt.slice(0, 16).replace('T', ' ')} UTC)` : ''}`;

/** The sentence the refused admission and the limit card carry, naming each capped account. */
export function cappedLine(
  names: Record<ChatFamily, string>,
  set: AccountSet,
  capped: readonly CappedAccount[],
): string {
  return `Every provider in set ${set} is out of allowance: ${capped.map((value) => named(names[value.family], value)).join(', ')}.`;
}
