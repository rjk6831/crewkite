import { z } from 'zod';
import {
  type AccountSet,
  AccountSetSchema,
  type ChatCatalogRead,
  type ChatCredits,
  ChatCreditsSchema,
  ChatCrewRoleSchema,
  type ChatFamily,
  ChatFamilySchema,
  ChatGrantRouteSchema,
  type ChatRole,
  type Spend,
  SpendSchema,
} from './chat.ts';

// Billing connections. A subscription stays the default. An API connection spends only for the
// exact thread or role the person assigned it to, and a subscription limit never moves work onto
// one. No record here holds a secret. Keeping a connection, assigning it and permission to run
// are three separate facts.
//
// A subscription connection is a provider's second account (ADR 0075). The first sign-in stays the
// family's own route with no record. Only OpenAI and Anthropic take one, one each, and no automatic
// move ever lands on it: a thread reaches it through its account set, an assignment or a click.

const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`));
const timestamp = z.iso.datetime();

export const ConnectionIdSchema = id('con');
export const ConnectionBackendSchema = z.enum(['native-client', 'local-runtime', 'google-api']);
export const BillingModeSchema = z.enum(['subscription', 'api', 'local']);
export type BillingMode = z.infer<typeof BillingModeSchema>;
export const ConnectionReadinessSchema = z.enum(['ready', 'needs-attention', 'disconnected']);
/** The families that take a second subscription account. */
export const ConnectionFamilySchema = z.enum(['openai', 'anthropic']);
export type ConnectionFamily = z.infer<typeof ConnectionFamilySchema>;
/** A sign-in command for the person's own terminal. The line itself carries no key. */
const LoginLineSchema = z.string().min(1).max(1000);
const ConnectionLabelSchema = z
  .string()
  .min(1)
  .max(60)
  .refine(
    (value) => value.isWellFormed() && !/\p{Cc}/u.test(value),
    'A label is one line of text.',
  );

export const ConnectionSchema = z
  .strictObject({
    connectionId: ConnectionIdSchema,
    family: ChatFamilySchema,
    backend: ConnectionBackendSchema,
    /** The mode the person chose. Admission compares it with `observedMode` before each turn. */
    billingMode: BillingModeSchema,
    /** The owned client profile the connection signs in through. */
    profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    /** A name the person gives the connection. It never holds a key or token. */
    label: ConnectionLabelSchema.optional(),
    /** Restore after restart. Off for a new API connection. Restoring never starts work. */
    keepConnected: z.boolean(),
    readiness: ConnectionReadinessSchema,
    /** Moves each time the client proves its mode again, so an old proof never admits a turn. */
    proofGeneration: z.number().int().nonnegative(),
    /** The mode the client last reported. Null until it reports one. */
    observedMode: BillingModeSchema.nullable(),
    observedAt: timestamp.nullable(),
    /**
     * Whether the rail draws this account when its provider holds more than two. Missing lets
     * running turns take idle places, with subscriptions first on ties.
     */
    showOnRail: z.boolean().optional(),
    /**
     * The identity the client reported for a second account, such as its email, shown on its card
     * and compared with the first sign-in's. Missing when the client reports none.
     */
    identity: z.string().min(1).max(200).optional(),
    /** A second account's own Allow credit spending switch. Missing reads as off (ADR 0052). */
    creditSpending: z.boolean().optional(),
  })
  .refine(
    (connection) => (connection.observedMode === null) === (connection.observedAt === null),
    'An observed mode has a time, and a missing one has none.',
  )
  .refine(
    (connection) =>
      (connection.family === 'local') === (connection.billingMode === 'local') &&
      (connection.family === 'local') === (connection.backend === 'local-runtime'),
    'Local runs on the local runtime with no provider billing, and only Local does.',
  )
  .refine(
    (connection) =>
      connection.billingMode !== 'subscription' ||
      ConnectionFamilySchema.safeParse(connection.family).success,
    'Only OpenAI and Anthropic take a second subscription account.',
  )
  .refine(
    (c) =>
      c.backend === 'google-api'
        ? c.family === 'google' && c.billingMode === 'api'
        : c.family !== 'google',
    'A Google project key requires a Google API connection.',
  );
export type Connection = z.infer<typeof ConnectionSchema>;

/** The most subscription connections one family holds: its second account. */
export const MAX_SUBSCRIPTION_CONNECTIONS_PER_FAMILY = 1;

/** True when no family holds more second accounts than it may. */
export function subscriptionCountsFit(
  connections: readonly Pick<Connection, 'family' | 'billingMode'>[],
) {
  const counts = new Map<string, number>();
  for (const { family, billingMode } of connections)
    if (billingMode === 'subscription') counts.set(family, (counts.get(family) ?? 0) + 1);
  return [...counts.values()].every((count) => count <= MAX_SUBSCRIPTION_CONNECTIONS_PER_FAMILY);
}

/** What a connection is assigned to: the whole thread or one named role in its crew. */
export const ConnectionRoleSchema = z.enum(['thread', ...ChatCrewRoleSchema.options]);
export type ConnectionRole = z.infer<typeof ConnectionRoleSchema>;

/**
 * One thread holds at most one assignment per role and family, so a thread can name its OpenAI
 * account and its Anthropic account for the same role. The family is the connection's own.
 */
export const ConnectionAssignmentSchema = z.strictObject({
  taskId: id('tsk'),
  role: ConnectionRoleSchema,
  family: ChatFamilySchema,
  connectionId: ConnectionIdSchema,
});
export type ConnectionAssignment = z.infer<typeof ConnectionAssignmentSchema>;

/**
 * The assignment a turn of this role reads besides the thread's. A builder turn is the assistant
 * role. An advisor and a side question have no slot of their own, so only the thread's reaches
 * them.
 */
export function connectionRole(role: ChatRole): ConnectionRole | null {
  if (role === 'assistant') return 'builder';
  if (role === 'advisor' || role === 'ask') return null;
  return role;
}

/**
 * The connection a turn of this role on this family runs on, or null for the family's own route.
 * The role's own assignment comes before the thread's. An assignment on another family never
 * reaches this one, and one role's assignment never reaches another role.
 */
export function routeFor(
  assignments: readonly Pick<ConnectionAssignment, 'role' | 'connectionId' | 'family'>[],
  connection: (connectionId: string) => Connection | undefined,
  role: ChatRole,
  family: ChatFamily,
): Connection | null {
  for (const slot of [connectionRole(role), 'thread'] as const) {
    const assigned =
      slot && assignments.find((value) => value.role === slot && value.family === family);
    const found = assigned ? connection(assigned.connectionId) : undefined;
    if (found?.family === family) return found;
  }
  return null;
}

/** Only the person's choice assigns a connection. No automatic path sends this. */
export const AssignConnectionPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  role: ConnectionRoleSchema,
  connectionId: ConnectionIdSchema,
  consent: z.literal('explicit'),
});
/** Without a family, the role's assignment on every family goes. */
export const UnassignConnectionPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  role: ConnectionRoleSchema,
  family: ChatFamilySchema.optional(),
});
/**
 * Puts a thread on an account set. The person's choice in the composer or the CLI, or a send with
 * the set the composer suggested. It replaces the thread's account on each provider in one consent
 * and leaves hand assignments to API connections as they are. A provider the thread has used keeps
 * its account (ADR 0084).
 */
export const AssignAccountSetPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  set: AccountSetSchema,
  consent: z.literal('explicit'),
});
export const SetShowOnRailPayloadSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  /** Null restores automatic selection. */
  showOnRail: z.boolean().nullable(),
});
export const SetKeepConnectedPayloadSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  keepConnected: z.boolean(),
});
/** The most connections one home keeps. */
export const MAX_CONNECTIONS = 64;

/** With a thread, `assignments` lists that thread's. Without one, it is empty. */
export const ReadConnectionsPayloadSchema = z.strictObject({ taskId: id('tsk').optional() });
/** One usage window of one subscription connection, in the shape the catalog's windows use. */
export const ConnectionUsageWindowSchema = z.strictObject({
  windowId: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
  percent: z.number().min(0).max(100).nullable(),
  resetsAt: timestamp.nullable(),
  observedAt: timestamp.nullable(),
  scope: z.enum(['provider', 'model', 'pool']).optional(),
});
export const ConnectionUsageWindowsSchema = z.array(ConnectionUsageWindowSchema).max(8);
export type ConnectionUsageWindow = z.infer<typeof ConnectionUsageWindowSchema>;

/**
 * A monthly API budget in millionths of a US dollar, the unit turn spend uses. No budget is null,
 * so zero is refused. Disconnect already stops a connection.
 */
export const ApiBudgetMicrosSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/**
 * Sets or clears one API connection's monthly budget. Null clears it. CrewKite never reads or sets
 * a budget at the provider.
 */
export const SetApiBudgetPayloadSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  usdMicros: ApiBudgetMicrosSchema.nullable(),
});
/** Sets or clears the one monthly cap over every API connection together. Null clears it. */
export const SetApiBudgetCapPayloadSchema = z.strictObject({
  usdMicros: ApiBudgetMicrosSchema.nullable(),
});

/**
 * This month's budgets and spend on API connections. A month is the calendar month in the time
 * zone the controller read when it started. The controller runs as the person on their own
 * computer, and the window and the CLI talk to it there, so that zone is their local one and all
 * three read the same month. After travel the month boundary follows the new zone at the next
 * restart. Spend in a currency other than US dollars counts as unreported.
 */
export const ApiBudgetsSchema = z.strictObject({
  /** The month the spend covers, as YYYY-MM. */
  month: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/),
  /** The IANA time zone the month follows, such as Asia/Bangkok. */
  timeZone: z.string().min(1).max(64),
  /** One entry per API connection, with or without a budget. */
  connections: z
    .array(
      z.strictObject({
        connectionId: ConnectionIdSchema,
        /** The budget the person set. Null when they set none. */
        usdMicros: ApiBudgetMicrosSchema.nullable(),
        /**
         * What the connection's turns cost this month, reported, estimated and unreported kept
         * apart. The rail's API cell draws this figure. Null when no turn ran on it this month.
         */
        spend: SpendSchema.nullable(),
      }),
    )
    .max(MAX_CONNECTIONS),
  /** The cap over every API connection together. Null when the person set none. */
  capUsdMicros: ApiBudgetMicrosSchema.nullable(),
  /**
   * Every API turn that ended this month, summed, including turns on connections since forgotten
   * and in threads since deleted, so housekeeping never frees room under the cap. Null when no API
   * turn ended this month.
   */
  total: SpendSchema.nullable(),
});
export type ApiBudgets = z.infer<typeof ApiBudgetsSchema>;

/** Estimates count in full against a budget. An unpriced turn or another currency adds no USD. */
export function countedMicros(spend: Spend | null): number {
  const usd = (part: Spend['reported']) => (part?.currency === 'USD' ? part.amountMicros : 0);
  return spend ? Math.min(usd(spend.reported) + usd(spend.estimated), Number.MAX_SAFE_INTEGER) : 0;
}

export const ConnectionsReadSchema = z.strictObject({
  /** Sign-ins with live turns, for the workspace rail. No thread or assignment details. */
  activeRoutes: z.array(ChatGrantRouteSchema).optional(),
  /** The first sign-ins seen during the last duplicate check, for the desktop account list. */
  primaryIdentities: z
    .strictObject({
      openai: z.string().min(1).max(320).optional(),
      anthropic: z.string().min(1).max(320).optional(),
    })
    .optional(),
  connections: z
    .array(ConnectionSchema)
    .max(MAX_CONNECTIONS)
    .refine(subscriptionCountsFit, 'A provider holds one second account at most.'),
  assignments: z
    .array(ConnectionAssignmentSchema)
    .max(ConnectionRoleSchema.options.length * ChatFamilySchema.options.length),
  /**
   * What the turns on each API connection cost, summed over every thread and every month, for the
   * connection's card. The rail's API cell draws this month's spend from `budgets`. A connection
   * with no turn yet has no row. It is never an allowance and never joins one.
   */
  spend: z
    .array(z.strictObject({ connectionId: ConnectionIdSchema, spend: SpendSchema }))
    .max(MAX_CONNECTIONS)
    .default([]),
  /** The sign-in command for each API connection, so the person can run it again later. */
  loginLines: z
    .array(z.strictObject({ connectionId: ConnectionIdSchema, line: LoginLineSchema }))
    .max(MAX_CONNECTIONS)
    .default([]),
  /**
   * Each subscription connection's own windows. A connection with no entry or an empty list has
   * no reading, which reads as unknown and never as full. No entry sums two accounts.
   */
  usage: z
    .array(
      z.strictObject({
        connectionId: ConnectionIdSchema,
        windows: ConnectionUsageWindowsSchema,
        readAt: timestamp.nullable(),
        /**
         * What the provider last said about paid use past this account's allowance, stored with
         * the usage reading it came with. Missing when that reading carried none.
         */
        credits: ChatCreditsSchema.nullable().optional(),
      }),
    )
    .max(MAX_CONNECTIONS)
    .optional(),
  /** This month's API budgets and spend. Missing from a controller that keeps no budgets. */
  budgets: ApiBudgetsSchema.optional(),
});
export type ConnectionsRead = z.infer<typeof ConnectionsReadSchema>;

/** An unread or replaced account offers no models until its own client answers. */
function secondOpenAiModels(catalog: ChatCatalogRead, connectionId: string | null) {
  const list = catalog.openAiAccount2;
  return list && list.connectionId === connectionId
    ? { models: list.models, defaultModel: list.defaultModel, accepts: list.accepts }
    : { models: [], defaultModel: null, accepts: null };
}

type AccountReading = {
  connectionId: string;
  windows: readonly ConnectionUsageWindow[];
  readAt: string | null;
  credits?: ChatCredits | null;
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
        ...(entry.family === 'openai'
          ? {
              ...secondOpenAiModels(catalog, connected ? connection.connectionId : null),
              keptListAt: undefined,
              needsConnect: !connected,
            }
          : {}),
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

/**
 * Adds a connection for one family: an API connection, or with `subscription` the family's second
 * account. It starts with no observed mode, so it admits nothing until the person signs in to its
 * own profile and the client proves the mode. Keep connected starts off for an API connection and
 * on for a second account.
 */
export const AddConnectionPayloadSchema = z
  .strictObject({
    family: ConnectionFamilySchema.or(z.literal('google')),
    label: ConnectionLabelSchema.optional(),
    billingMode: z.enum(['subscription', 'api']).default('api'),
  })
  .refine((c) => c.family !== 'google' || c.billingMode === 'api');

export const GoogleApiKeySchema = z.string().regex(/^[A-Za-z0-9._-]{16,256}$/);
export const SupplyGoogleApiKeyPayloadSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  apiKey: GoogleApiKeySchema,
  consent: z.literal('project-terms'),
});
export const ConnectionAddedSchema = z.strictObject({
  connection: ConnectionSchema,
  loginLine: LoginLineSchema,
});
/**
 * Asks the connection's own client which mode it is signed in with, outside any turn. The answer
 * moves the proof generation. A signed-out client disconnects the connection.
 */
export const ProveConnectionPayloadSchema = z.strictObject({ connectionId: ConnectionIdSchema });

/**
 * Starts a second account's sign-in through its provider's own flow in the connection's profile,
 * for a provider whose client signs in from CrewKite. The person completes it in the provider's
 * page. CrewKite receives no token.
 */
export const SignInConnectionPayloadSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  consent: z.literal('explicit'),
});

/** Disconnect ends availability. The restoration record stays. */
export const DisconnectConnectionPayloadSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
});
/** Forget removes the restoration record and signs out only the owned profile. */
export const ForgetConnectionPayloadSchema = z.strictObject({ connectionId: ConnectionIdSchema });

/**
 * The sign-in block for a client that reads its API key only from stdin. A terminal opened from
 * the Dock has no key variable, so the block asks for the key with echo off and pipes it into
 * `command`. The subshell holds the key, so it is gone when the block ends, Ctrl-C included, and
 * an exported variable of the same name is neither changed nor passed to the client. The
 * parentheses also make the shell read the whole block before `read` takes the terminal, so a
 * paste never feeds a later line in as the key. It runs in zsh and bash.
 */
/**
 * The set a balanced new thread starts on: the one whose tightest window has more room. `tightest`
 * is the lowest percent left over the set's OpenAI and Anthropic accounts, null when none reads. A
 * set with no reading or a tie gets set 1, and so does every new thread when `pinnedToOne` is true.
 * Set 2 is offered only when a second account exists.
 */
export function suggestedSet(
  tightest: Record<AccountSet, number | null>,
  secondAccount: boolean,
  pinnedToOne: boolean,
): AccountSet {
  if (!secondAccount || pinnedToOne) return 1;
  const [one, two] = [tightest[1], tightest[2]];
  return two !== null && (one === null || two > one) ? 2 : 1;
}

/**
 * The line an older build left when the person moved a thread to the other set at a limit. Nothing
 * writes it now. A later turn reads it to know the thread's older sessions were dropped.
 */
export const chosenSetLine = (set: AccountSet) =>
  `You chose set ${set} after set ${set === 1 ? 2 : 1} reached its limits.`;
/** How the rail, the cards, the chip, the limit card and the CLI name one account. */
export const accountName = (familyName: string, account: AccountSet) =>
  `${familyName} account ${account}`;

/**
 * The person's label with its family, or the family and mode when they gave none. A second account
 * reads the way the rail, the chip and the limit card name it.
 */
export const connectionName = (
  familyName: string,
  { label, billingMode }: Pick<Connection, 'label' | 'billingMode'>,
) => {
  const second = billingMode === 'subscription';
  const base = second ? accountName(familyName, 2) : `${familyName} ${CONNECTION_COPY.apiLabel}`;
  return label ? `${label} (${second ? base : familyName})` : base;
};

/**
 * One word quoted for the person's own terminal. On Windows that is PowerShell, which Windows
 * Terminal opens, and everywhere else a POSIX shell.
 */
export const terminalQuote = (text: string, windows = false) =>
  `'${text.replaceAll("'", windows ? "''" : "'\\''")}'`;

/**
 * A command line that names one folder in a variable, for that command only. PowerShell has no such
 * form, so there the line sets the variable and removes it after the command.
 */
export function folderCommandLine(
  variable: string,
  folder: string,
  command: string,
  windows = false,
): string {
  const quoted = terminalQuote(folder, windows);
  return windows
    ? `$env:${variable}=${quoted}; ${command}; Remove-Item Env:${variable}`
    : `${variable}=${quoted} ${command}`;
}

/** The same block for PowerShell. The key is typed hidden and piped to the command. */
export function windowsApiKeySignInBlock(
  prompt: string,
  variable: string,
  folder: string,
  command: string,
): string {
  return [
    `& { $entered = Read-Host ${terminalQuote(prompt, true)} -AsSecureString`,
    `  $key = [Net.NetworkCredential]::new('', $entered).Password`,
    `  ${folderCommandLine(variable, folder, `$key | ${command}`, true)} }`,
  ].join('\n');
}

export function apiKeySignInBlock(prompt: string, command: string): string {
  return [
    `( unset crewkite_key; printf '%s' '${prompt.replaceAll("'", "'\\''")}: ' >&2`,
    `  read -rs crewkite_key; printf '\\n' >&2`,
    `  printf '%s\\n' "$crewkite_key" | ${command} )`,
  ].join('\n');
}

/** Settings and rail copy for connections. */
export const CONNECTION_COPY = {
  subscriptionLabel: 'Subscription',
  subscriptionDetail: 'Uses your connected subscription.',
  apiLabel: 'API billing',
  apiDetail:
    'Provider charges may apply. CrewKite uses this connection only when you select it for a thread or role.',
  keepConnectedLabel: 'Keep connected on this device',
  keepConnectedDetail: 'Restore this connection after restart. This does not start work.',
  useApiBilling: 'Use API billing',
  spendNotReported: 'Spend not reported',
  signInChanged: 'Sign-in changed. Reconnect this API connection.',
  accountSignInChanged: 'Sign-in changed. Reconnect this account.',
  addSecondAccount: 'Add a second account',
  secondAccountTaken: 'This provider already has a second account. Remove it to add another.',
  duplicateAccount: 'This account is already connected.',
  preview: 'Preview',
  previewDetail: 'Second account support is in Preview.',
  showOnRail: 'Show on rail',
  accountSet: 'Account set',
  accountKept:
    'A thread keeps the account it has used on each provider. Start a new thread to use the other one.',
  balanceSets: 'Balance new threads across sets',
  waitForReset: 'Wait for reset',
  chooseByHand: 'Choose a provider by hand',
  raiseBudget: 'Raise budget',
  waitForNextMonth: 'Wait for next month',
  localRuntime: 'Local runtime. No provider billing.',
  apiUnverified: 'Provider API billing is not verified for this client.',
} as const;
