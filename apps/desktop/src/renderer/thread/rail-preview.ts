import type {
  ChatCatalogRead,
  CommandResult,
  Connection,
  ConnectionsRead,
  LocalSetup,
} from '@crewkite/contracts';
import { kiteCatalog } from '../settings/preview-states.ts';

// Rail states for the browser preview. ?preview=1&state=rail-one starts the rail with every
// provider connected and no second account. The other states change what O and A hold, and the G
// pair is the same in all of them. rail-two-sub: two subscriptions. rail-sub-api: a subscription
// and an API connection. rail-two-api: two API connections. rail-api-only: one API connection
// and no sign-in. rail-signed-out: a second account signed out on O, and the first sign-in gone
// on A. rail-credit: a cell with its allowance used up, one with credits and one without.
// The rail-local- states add two subscriptions and change only Local: running a turn, a model name
// too long for the rail, connected with nothing loaded, and off.
// The budget- states put an API connection beside the OpenAI sign-in, a half cell, and one alone
// on Anthropic, a full line, both in the same state: budget-none spend with no budget,
// budget-under a quarter of a budget, budget-warning past 80 percent, budget-limit at the budget
// with the thread assigned to the Anthropic one, budget-cap the cap over both reached,
// budget-estimate an estimate only and budget-unreported turns that reported nothing. Nothing
// leaves the window.

type Family = ChatCatalogRead['families'][number];
type Spend = ConnectionsRead['spend'][number]['spend'];

const LOCAL_STATES = [
  'rail-local-running',
  'rail-local-long',
  'rail-local-empty',
  'rail-local-off',
] as const;

export const RAIL_STATES = [
  'rail-one',
  'rail-two-sub',
  'rail-sub-api',
  'rail-two-api',
  'rail-api-only',
  'rail-signed-out',
  'rail-credit',
  ...LOCAL_STATES,
] as const;

const id = (n: number) => `con_01KB${String(n).padStart(22, '0')}`;
const usd = (amountMicros: number) => ({ amountMicros, currency: 'USD' });

const record = (
  n: number,
  family: 'openai' | 'anthropic',
  change: Partial<Connection>,
): Connection => ({
  connectionId: id(n),
  family,
  backend: 'native-client',
  billingMode: 'api',
  profileId: `${family}-${n}`,
  keepConnected: true,
  readiness: 'ready',
  proofGeneration: 1,
  observedMode: 'api',
  observedAt: '2026-12-09T09:00:00.000Z',
  ...change,
});
const second = (n: number, family: 'openai' | 'anthropic', change: Partial<Connection> = {}) =>
  record(n, family, { billingMode: 'subscription', observedMode: 'subscription', ...change });

const reported: Spend = { reported: usd(420_000), estimated: null, unreportedTurns: 0 };
const estimated: Spend = {
  reported: null,
  estimated: { ...usd(1_830_000), basis: 'price-table', at: '2026-12-01T00:00:00.000Z' },
  unreportedTurns: 0,
};
const unreported: Spend = { reported: null, estimated: null, unreportedTurns: 3 };

export const BUDGET_STATES = [
  'budget-none',
  'budget-under',
  'budget-warning',
  'budget-limit',
  'budget-cap',
  'budget-estimate',
  'budget-unreported',
] as const;
const budgetState = (state: string | null) =>
  !!state && (BUDGET_STATES as readonly string[]).includes(state);

/** The families a rail state connects: every provider, with the first sign-in gone where it says. */
export function railCatalog(state: string | null, families: Family[]): Family[] {
  if (!state || (!(RAIL_STATES as readonly string[]).includes(state) && !budgetState(state)))
    return families;
  const all = kiteCatalog('kite-five', families);
  const gone = (family: string) =>
    state === 'rail-two-api' ||
    state === 'rail-api-only' ||
    ((state === 'rail-signed-out' || budgetState(state)) && family === 'anthropic');
  return all.map((entry) => {
    if (state === 'rail-local-off' && entry.family === 'local')
      return { ...entry, connected: false, needsConnect: true, defaultModel: null };
    if (state === 'rail-local-empty' && entry.family === 'local')
      return { ...entry, models: [], defaultModel: null };
    if ((entry.family === 'openai' || entry.family === 'anthropic') && gone(entry.family))
      return { ...entry, connected: false, reason: 'signed-out', needsConnect: true };
    const empty = state === 'rail-credit' && entry.family === 'anthropic';
    return empty
      ? {
          ...entry,
          remaining: entry.remaining.map((window) => ({ ...window, percent: 0 })),
          credits: {
            state: 'none' as const,
            balance: null,
            limitReached: true,
            observedAt: '2026-12-10T09:00:00.000Z',
          },
          creditSpending: true,
        }
      : entry;
  });
}

/** The Local setup a rail state shows: a loaded model by name, or none. */
export function railLocalSetup(
  state: string | null,
  setup: LocalSetup | null | undefined,
): LocalSetup | null | undefined {
  if (!setup?.observation || !(LOCAL_STATES as readonly (string | null)[]).includes(state))
    return setup;
  if (state === 'rail-local-off') return { ...setup, connected: false };
  const empty = state === 'rail-local-empty';
  const name = state === 'rail-local-long' ? 'Qwen3 Coder 30B A3B Instruct' : 'Qwen3 14B';
  return {
    ...setup,
    ...(empty
      ? { selection: null, setupHash: null, reason: 'model-selection-required' as const }
      : {}),
    observation: {
      ...setup.observation,
      residentLlms: empty ? 0 : setup.observation.residentLlms,
      models: setup.observation.models.map((choice) =>
        choice.state !== 'loaded-eligible'
          ? choice
          : empty
            ? {
                ...choice,
                state: 'installed-unloaded',
                instanceReference: null,
                contextLength: null,
              }
            : {
                ...choice,
                identity: { ...choice.identity, displayName: name },
                contextLength: 32768,
              },
      ),
    },
  };
}

/** What ReadConnections answers in a rail state, or null for every other state. */
export function railConnections(state: string | null, nowMs: number): ConnectionsRead | null {
  if (!state || !(RAIL_STATES as readonly string[]).includes(state)) return null;
  // A reset a little past a whole number of minutes reads the same however long the page took.
  const resets = (hours: number) => new Date(nowMs + hours * 3_600_000 + 30_000).toISOString();
  const readAt = new Date(nowMs - 60_000).toISOString();
  const usage = (
    n: number,
    percent: number,
    credits?: NonNullable<ConnectionsRead['usage']>[number]['credits'],
  ) => ({
    connectionId: id(n),
    readAt,
    windows: [
      {
        windowId: 'weekly',
        label: 'weekly',
        percent,
        resetsAt: resets(percent === 0 ? 3.5 : 70),
        observedAt: readAt,
      },
    ],
    ...(credits ? { credits } : {}),
  });
  const spend = (n: number, value: Spend) => ({ connectionId: id(n), spend: value });
  const base = { loginLines: [], assignments: [] };
  switch (state) {
    case 'rail-two-sub':
    case 'rail-local-running':
    case 'rail-local-long':
    case 'rail-local-empty':
    case 'rail-local-off':
      return {
        ...base,
        activeRoutes: state === 'rail-local-running' ? ['local'] : [],
        connections: [second(1, 'openai'), second(2, 'anthropic')],
        spend: [],
        usage: [usage(1, 40), usage(2, 65)],
      };
    case 'rail-sub-api':
      return {
        ...base,
        connections: [record(1, 'openai', {}), record(2, 'anthropic', { label: 'Client work' })],
        spend: [spend(1, reported), spend(2, unreported)],
      };
    case 'rail-two-api':
      return {
        ...base,
        connections: [
          record(1, 'openai', {}),
          record(2, 'openai', { label: 'Team key' }),
          record(3, 'anthropic', {}),
          record(4, 'anthropic', { label: 'Client work' }),
        ],
        spend: [spend(1, reported), spend(2, estimated), spend(3, unreported)],
      };
    case 'rail-api-only':
      return {
        ...base,
        connections: [record(1, 'openai', {}), record(2, 'anthropic', {})],
        spend: [spend(1, reported)],
      };
    case 'rail-signed-out':
      return {
        ...base,
        connections: [
          second(1, 'openai', {
            readiness: 'needs-attention',
            observedMode: null,
            observedAt: null,
          }),
          second(2, 'anthropic'),
        ],
        spend: [],
        usage: [usage(2, 65)],
      };
    case 'rail-credit':
      return {
        ...base,
        connections: [second(1, 'openai', { creditSpending: true }), second(2, 'anthropic')],
        spend: [],
        usage: [
          usage(1, 0, {
            state: 'available',
            balance: '12.40',
            limitReached: true,
            observedAt: readAt,
          }),
          usage(2, 65),
        ],
      };
    default:
      return { ...base, connections: [], spend: [] };
  }
}

/**
 * What ReadConnections starts with in a budget state, or null for every other state. The thread
 * `taskId` runs on the Anthropic connection, so at its limit the thread shows the budget card.
 */
export function budgetConnections(state: string | null, taskId: string): ConnectionsRead | null {
  if (!budgetState(state)) return null;
  const dollars = (amount: number) => Math.round(amount * 1_000_000);
  const paid = (amount: number): Spend => ({
    reported: usd(dollars(amount)),
    estimated: null,
    unreportedTurns: 0,
  });
  const [spend, budget, cap]: [Spend, number | null, number | null] =
    state === 'budget-none'
      ? [paid(12.4), null, null]
      : state === 'budget-under'
        ? [paid(12.4), 50, null]
        : state === 'budget-warning'
          ? [paid(42.1), 50, null]
          : state === 'budget-limit'
            ? [paid(50.3), 50, null]
            : state === 'budget-cap'
              ? [paid(50.6), null, 100]
              : state === 'budget-estimate'
                ? [
                    {
                      ...estimated,
                      estimated: { ...estimated.estimated, ...usd(12_830_000) },
                    } as Spend,
                    null,
                    null,
                  ]
                : [unreported, null, null];
  const connections = [
    record(1, 'openai', { label: 'Team key' }),
    record(2, 'anthropic', { label: 'Client work' }),
  ];
  const each = connections.map(({ connectionId }) => ({ connectionId, spend }));
  const total = (count: number): Spend => ({
    reported: spend.reported && usd(spend.reported.amountMicros * count),
    estimated: spend.estimated && {
      ...spend.estimated,
      amountMicros: spend.estimated.amountMicros * count,
    },
    unreportedTurns: spend.unreportedTurns * count,
  });
  return {
    loginLines: [],
    connections,
    assignments: [{ taskId, role: 'thread', family: 'anthropic', connectionId: id(2) }],
    spend: each,
    budgets: {
      month: '2026-12',
      timeZone: 'Asia/Bangkok',
      connections: each.map((row) => ({
        ...row,
        usdMicros: budget === null ? null : dollars(budget),
      })),
      capUsdMicros: cap === null ? null : dollars(cap),
      total: total(2),
    },
  };
}

export function railCommand(
  state: string | null,
  name: string,
  nowMs: number,
): CommandResult | null {
  const read = name === 'ReadConnections' ? railConnections(state, nowMs) : null;
  return read
    ? ({ outcome: 'applied', data: { kind: 'connections', ...read } } as CommandResult)
    : null;
}
