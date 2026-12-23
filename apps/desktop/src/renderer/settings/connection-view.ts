import {
  type AccountSet,
  accountName,
  type BillingMode,
  type ChatCatalogRead,
  ChatCrewRoleSchema,
  type ChatFamily,
  type ChatRole,
  type ChatThread,
  type ChatTurn,
  CONNECTION_COPY,
  type Connection,
  type ConnectionAssignment,
  type ConnectionRole,
  type ConnectionsRead,
  crewBuilders,
  routeFor,
  suggestedSet,
  threadCatalog,
  tightestAllowance,
} from '@crewkite/contracts';
import { familyName } from '../family-name.ts';
import { windowLabel } from '../usage-presentation.ts';

// What a person reads about an API connection. Settings, the Crew tab, the rail and the CLI use
// the same words, so a connection reads the same wherever it shows.

/** What a thread or role on an API connection says while it is assigned. */
export const CHARGES_APPLY = 'Provider charges may apply.';

/** An API connection the person set up. A subscription or Local route is never one. */
export const isApiConnection = (connection: Connection) => connection.billingMode === 'api';

/** A provider's second account is a subscription connection. Its first sign-in has no record. */
export const isSecondAccount = (connection: Pick<Connection, 'billingMode'>) =>
  connection.billingMode === 'subscription';

/**
 * The person's label with its family, or the family and mode when they gave none. A second account
 * reads the way the rail, the chip and the limit card name it.
 */
export const connectionName = (
  connection: Pick<Connection, 'label' | 'family' | 'billingMode'>,
) => {
  const family = familyName(connection.family);
  const base = isSecondAccount(connection)
    ? accountName(family, 2)
    : `${family} ${CONNECTION_COPY.apiLabel}`;
  return connection.label
    ? `${connection.label} (${isSecondAccount(connection) ? base : family})`
    : base;
};

/** What the connection needs before a turn can run on it, or null when it can run one now. */
export function connectionAttention(connection: Connection): string | null {
  if (connection.readiness === 'disconnected') return 'Disconnected';
  if (connection.observedMode === null) return 'Sign-in not confirmed';
  if (connection.observedMode !== connection.billingMode || connection.readiness !== 'ready')
    return signInChangedText(connection);
  return null;
}

/** The line for a profile whose client reports the other mode. */
export const signInChangedText = (connection: Pick<Connection, 'billingMode'>) =>
  isSecondAccount(connection)
    ? CONNECTION_COPY.accountSignInChanged
    : CONNECTION_COPY.signInChanged;

/** Check sign-in answers with this reason when an Anthropic subscription signed out under it. */
export const SUBSCRIPTION_SIGNED_OUT = 'subscription-signed-out';

/** The card above an Anthropic API connection's sign-in line. */
export const CONSOLE_CHOICE =
  'Choose "Create an API key", because the other choice can sign your Anthropic subscription out on this computer.';

/**
 * The line for an Anthropic API connection whose folder reports a subscription sign-in and no
 * key. Any other connection reads the plain sign-in changed line.
 */
export const mismatchText = (connection: Connection) =>
  connection.family === 'anthropic' &&
  isApiConnection(connection) &&
  connection.observedMode === 'subscription'
    ? 'This folder is signed in to an Anthropic subscription and holds no API key, so it cannot bill as an API connection. Run the sign-in line again and choose "Create an API key".'
    : signInChangedText(connection);

/** The mode the client last reported for the connection's own profile. */
export const observedModeText = (mode: BillingMode | null) =>
  mode === 'api'
    ? CONNECTION_COPY.apiLabel
    : mode === 'subscription'
      ? CONNECTION_COPY.subscriptionLabel
      : mode === 'local'
        ? 'Local'
        : 'Mode not confirmed';

export const readinessText: Record<Connection['readiness'], string> = {
  ready: 'Ready',
  'needs-attention': 'Needs attention',
  disconnected: 'Disconnected',
};

/**
 * The API connections a thread or role can be assigned now: proven, ready and, for a role, on
 * the family that role runs on. An assignment on another family would never reach the role, and
 * one that is not ready would refuse every turn.
 */
export function readyApiConnections(
  read: ConnectionsRead | null,
  family: ChatFamily | null,
): Connection[] {
  return (read?.connections ?? []).filter(
    (connection) =>
      isApiConnection(connection) &&
      connectionAttention(connection) === null &&
      (family === null || connection.family === family),
  );
}

/**
 * The API connections a thread's turns bill through, each named once the way the Crew tab names
 * it, or null while every turn runs on its family's own route. It routes each role the way the
 * controller does. Advisor and ask turns read only the thread's slot, and the pill describes a
 * normal send, so they are left out.
 */
export function billingSummary(
  read: ConnectionsRead | null,
  assignments: readonly Pick<ConnectionAssignment, 'role' | 'connectionId' | 'family'>[],
  roles: readonly (readonly [ChatRole, ChatFamily])[],
): string | null {
  const connection = (connectionId: string) =>
    read?.connections.find((value) => value.connectionId === connectionId);
  const names = new Set<string>();
  for (const [role, family] of roles) {
    const route = routeFor(assignments, connection, role, family);
    if (route) names.add(connectionName(route));
  }
  return names.size > 0 ? [...names].join(', ') : null;
}

/**
 * The families a role's turns run on in this thread, none for the whole thread or a role the crew
 * does not name. Builder turns run on every builder of the crew, the named builders included, and
 * on the thread's own selection when there is no crew. A crew's own fixer builds too: a plan sends
 * it hard slices and the slices a rule gives the fixer, and those build turns read the builder's
 * slot. The fixer is the builders again unless the crew names its own, since each slice's builder
 * then runs its fixes.
 */
export function roleFamilies(
  thread: Pick<ChatThread, 'crew' | 'selection'>,
  role: ConnectionRole,
): ChatFamily[] {
  if (role === 'thread') return [];
  const { crew } = thread;
  const own = crew?.members.find((value) => value.role === role)?.selection.family;
  const builders = [
    ...new Set(
      crew
        ? crewBuilders(crew).map(({ selection }) => selection.family)
        : thread.selection
          ? [thread.selection.family]
          : [],
    ),
  ];
  const fixer = crew?.members.find((value) => value.role === 'fixer')?.selection.family;
  if (role === 'builder')
    return fixer && !builders.includes(fixer) ? [...builders, fixer] : builders;
  if (role === 'fixer') return own ? [own] : crew ? builders : [];
  return own ? [own] : [];
}

/**
 * Each role that takes turns in this thread with each family it runs on, the way billingSummary
 * reads them. A builder turn is the assistant role.
 */
export const turnRoutes = (thread: Pick<ChatThread, 'crew' | 'selection'>) =>
  ChatCrewRoleSchema.options.flatMap((role) =>
    roleFamilies(thread, role).map(
      (family) => [role === 'builder' ? 'assistant' : role, family] as const,
    ),
  );

/** The provider's second account, or null while it has none. */
export const secondAccount = (read: ConnectionsRead | null, family: ChatFamily) =>
  read?.connections.find((value) => value.family === family && isSecondAccount(value)) ?? null;

/** True once a second account is connected, which is when the set chip and its pin appear. */
export const hasSecondAccount = (read: ConnectionsRead | null) =>
  (read?.connections ?? []).some((value) => isSecondAccount(value) && value.readiness === 'ready');

/** What a second account's usage reading says: unknown, at its limit, or room left. */
export type AccountUsage =
  | { kind: 'unknown' }
  | { kind: 'capped'; label: string; resetsAt: string | null }
  | { kind: 'room'; percent: number; label: string; resetsAt: string | null };

type UsageEntry = NonNullable<ConnectionsRead['usage']>[number];

/**
 * The tightest window of one account. A missing entry, no window or no percent is unknown and
 * never full, as the contract says.
 */
export function accountUsage(entry: UsageEntry | undefined): AccountUsage {
  let tightest: UsageEntry['windows'][number] | null = null;
  for (const window of entry?.windows ?? [])
    if (window.percent !== null && (!tightest || window.percent < (tightest.percent ?? 100)))
      tightest = window;
  if (!tightest || tightest.percent === null) return { kind: 'unknown' };
  const { resetsAt, windowId } = tightest;
  // The client can report a slot without a duration. It says nothing about the account number.
  let label = tightest.label;
  if (label === windowId) {
    label = windowLabel(windowId);
    if (entry?.windows.length === 1 && (label === 'Main window' || label === 'Second window'))
      label = '';
  }
  return tightest.percent < 1
    ? { kind: 'capped', label, resetsAt }
    : { kind: 'room', percent: Math.floor(tightest.percent), label, resetsAt };
}

/** What a second account's row offers in its state. Check sign-in is always there. */
export function accountActions(connection: Connection, hasLoginLine: boolean) {
  const second = isSecondAccount(connection);
  return {
    // Keep the profile-specific terminal line available if the browser cannot open.
    signIn: second && connection.family === 'openai' && connection.readiness !== 'ready',
    copyLine:
      hasLoginLine &&
      (connection.readiness === 'needs-attention' ||
        (second && connection.readiness === 'disconnected')),
    // An API connection can be disconnected without signing its profile out.
    disconnect: !second && connection.readiness !== 'disconnected',
    forget: second ? 'Sign out' : 'Forget',
  } as const;
}

/**
 * Each set's lowest percent left over its OpenAI and Anthropic accounts. Set 1 is the first
 * sign-ins. Set 2 is the second accounts, and a provider with none lends its first sign-in. A
 * second account that cannot run a turn leaves set 2 unread, so the suggestion never lands on it.
 */
export function setTightest(
  catalog: ChatCatalogRead | null,
  read: ConnectionsRead | null,
  modelFor: (family: ChatFamily) => string | null = () => null,
): Record<AccountSet, number | null> {
  const lowest = (values: (number | null)[]) =>
    values.reduce<number | null>(
      (low, value) => (value === null ? low : low === null || value < low ? value : low),
      null,
    );
  const first = (['openai', 'anthropic'] as const).map((family) => {
    const entry = catalog?.families.find((value) => value.family === family);
    return entry?.connected
      ? tightestAllowance(entry, modelFor(family) ?? entry.defaultModel).percent
      : null;
  });
  const usage = (connectionId: string) =>
    read?.usage?.find((value) => value.connectionId === connectionId);
  let usable = true;
  const second = (['openai', 'anthropic'] as const).map((family, at) => {
    const account = secondAccount(read, family);
    if (!account) return first[at];
    if (account.readiness !== 'ready') usable = false;
    const entry = usage(account.connectionId);
    return entry ? tightestAllowance({ remaining: entry.windows }).percent : null;
  });
  return { 1: lowest(first), 2: usable ? lowest(second) : null };
}

/** The set a new thread starts on: set 1, or the suggestion while balancing is on. */
export function newThreadSet(
  catalog: ChatCatalogRead | null,
  read: ConnectionsRead | null,
  balance: boolean,
  modelFor?: (family: ChatFamily) => string | null,
): AccountSet {
  // Until the catalog reads, set 1 shows, so the chip does not flicker to set 2 and back.
  if (!catalog || !balance) return 1;
  return suggestedSet(setTightest(catalog, read, modelFor), hasSecondAccount(read), false);
}

/**
 * The accounts a thread was given by hand that differ from its set: a second account on a thread
 * that runs on set 1. Set 2 already means the second accounts.
 */
export function handAssigned(read: ConnectionsRead | null, set: AccountSet): string[] {
  if (set === 2 || !read) return [];
  const names = read.assignments.flatMap(({ connectionId }) => {
    const found = read.connections.find((value) => value.connectionId === connectionId);
    return found && isSecondAccount(found) ? [connectionName(found)] : [];
  });
  return [...new Set(names)];
}

/** An account of a provider that a thread has used, so the provider stays on it. */
export type KeptAccount = { family: ChatFamily; account: AccountSet };

/**
 * The accounts a thread keeps, for each provider it has used that has a second account (ADR 0084).
 * The controller holds the same rule and refuses a move.
 */
export function keptAccounts(
  read: ConnectionsRead | null,
  turns: readonly Pick<ChatTurn, 'selection' | 'connectionId'>[],
): KeptAccount[] {
  return (read?.connections ?? []).filter(isSecondAccount).flatMap(({ family, connectionId }) => {
    const used = turns.filter((turn) => turn.selection.family === family);
    return [
      ...(used.some((turn) => !turn.connectionId) ? [{ family, account: 1 as const }] : []),
      ...(used.some((turn) => turn.connectionId === connectionId)
        ? [{ family, account: 2 as const }]
        : []),
    ];
  });
}

/**
 * The account a role or the whole thread runs on for one provider, 1 or 2, or null while an API
 * connection carries it. A role's own assignment comes first, then the thread's, then the set.
 */
export function effectiveAccount(
  read: ConnectionsRead | null,
  set: AccountSet,
  role: ConnectionRole,
  family: ChatFamily,
): AccountSet | null {
  for (const slot of role === 'thread' ? (['thread'] as const) : ([role, 'thread'] as const)) {
    const assigned = read?.assignments.find(
      (value) => value.role === slot && value.family === family,
    );
    const found = read?.connections.find((value) => value.connectionId === assigned?.connectionId);
    if (found) return isSecondAccount(found) ? 2 : null;
  }
  return set === 2 && secondAccount(read, family) ? 2 : 1;
}

/** A draft has no task yet. A saved crew can also put one role on its own sign-in. */
export function catalogForRole(
  catalog: ChatCatalogRead | null,
  read: ConnectionsRead | null,
  set: AccountSet,
  role: ConnectionRole,
  draft?: ReadonlyMap<ConnectionRole, string | null> | null,
): ChatCatalogRead | null {
  if (!catalog || (!read && catalog.openAiAccount2)) return null;
  return threadCatalog(
    catalog,
    (family) => {
      if (effectiveAccount(read, set, role, family) !== 2) return null;
      const api = read?.connections.some(
        (item) =>
          item.family === family &&
          (item.connectionId === draft?.get(role) || item.connectionId === draft?.get('thread')),
      );
      return api ? null : secondAccount(read, family);
    },
    read?.usage ?? [],
    Date.now(),
  );
}

/** The accounts of one provider a role can run on now: its first sign-in and a ready second. */
export function readyAccounts(read: ConnectionsRead | null, family: ChatFamily) {
  const second = secondAccount(read, family);
  return second && connectionAttention(second) === null ? ([1, 2] satisfies AccountSet[]) : [];
}

/** Only a sign-in answer from this client can open a browser without a separate link click. */
export async function openAccountSignIn(
  next: string | undefined,
  open: ((url: string) => Promise<string>) | undefined,
): Promise<boolean> {
  const prefix = 'Open this page to sign in: ';
  if (!open || !next?.startsWith(prefix)) return false;
  try {
    const url = new URL(next.slice(prefix.length));
    if (
      url.origin !== 'https://auth.openai.com' ||
      url.pathname !== '/oauth/authorize' ||
      url.username ||
      url.password
    )
      return false;
    return (await open(url.href)) === 'opened';
  } catch {
    return false;
  }
}
