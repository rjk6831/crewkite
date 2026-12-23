import {
  type AccountSet,
  type ChatThread,
  CONNECTION_COPY,
  type CommandResult,
  type Connection,
  type ConnectionAssignment,
  type ConnectionRole,
  type ConnectionsRead,
} from '@crewkite/contracts';
import { FIRST_SELECTION, SELECTION } from '../thread/preview-data.ts';
import { SUBSCRIPTION_SIGNED_OUT } from './connection-view.ts';
import { previewLoginLine } from './providers/preview-sign-in.ts';

// Billing connections in the browser preview. A `state` query parameter picks where they start:
// api-spend puts two connections with spend on the rail, the budget- states two API connections
// with this month's spend and budgets (see rail-preview.ts), connections-ready two ready ones and a
// crew to set them on, and every other state none. Add, Check sign-in, Keep connected,
// Disconnect, Forget and the Crew tab's choices answer from memory the way the controller does.
// In connections-mismatch, Check sign-in finds a subscription sign-in in the connection's own
// profile. In connections-console, it finds the Anthropic subscription signed out. The accounts-
// states put a second account on each provider: accounts-added a signed-out OpenAI one,
// accounts-disconnected a disconnected Anthropic one, accounts-ready both with usage, an API
// connection and a crew, accounts-capped both at their limits with credit lines, accounts-unknown
// none with a reading, accounts-mismatch an Anthropic one whose client reports an API key,
// accounts-duplicate an OpenAI one that Check sign-in refuses as the first account again,
// accounts-hand a reviewer set to account 2 on a thread that runs on set 1, accounts-set-two a
// thread that ran on OpenAI account 1 and went to Anthropic account 2, and accounts-paused and
// accounts-paused-wait the limit card with both resets known and with one missing. Nothing leaves
// the window.

const connectionId = (n: number) => `con_01KA${String(n).padStart(22, '0')}`;
const profileOf = (id: string, subscription = false) =>
  `${subscription ? 'account' : 'api'}-${id.slice(4).toLowerCase()}`;
// The client's read takes a moment, so Checking sign-in shows the way it does in the app.
const CHECK_MS = 600;

function readyRecords(now: string): Connection[] {
  const ready = {
    backend: 'native-client',
    billingMode: 'api',
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'api',
    observedAt: now,
  } as const;
  return [
    {
      ...ready,
      connectionId: connectionId(1),
      family: 'openai',
      profileId: profileOf(connectionId(1)),
      keepConnected: true,
    },
    {
      ...ready,
      connectionId: connectionId(2),
      family: 'anthropic',
      profileId: profileOf(connectionId(2)),
      label: 'Client work',
      keepConnected: false,
    },
  ];
}

const isSecond = (value: Pick<Connection, 'billingMode'>) => value.billingMode === 'subscription';
const PAUSE_TURN = `trn_0${'8'.repeat(25)}`;
const in_ = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

function secondRecord(family: 'openai' | 'anthropic', n: number, now: string): Connection {
  return {
    connectionId: connectionId(n),
    family,
    backend: 'native-client',
    billingMode: 'subscription',
    profileId: profileOf(connectionId(n), true),
    keepConnected: true,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'subscription',
    observedAt: now,
    identity: family === 'openai' ? 'second.openai@example.com' : 'second.anthropic@example.com',
  };
}

/** The records an accounts- state starts with. A second account carries its own usage. */
function accountRecords(named: string | null, now: string) {
  const openai = secondRecord('openai', 11, now);
  const anthropic = secondRecord('anthropic', 12, now);
  const window = (windowId: string, label: string, percent: number, minutes: number) => ({
    windowId,
    label,
    percent,
    resetsAt: in_(minutes),
    observedAt: now,
  });
  const entry = (
    connection: Connection,
    windows: ReturnType<typeof window>[],
    credits?: NonNullable<ConnectionsRead['usage']>[number]['credits'],
  ) => ({
    connectionId: connection.connectionId,
    windows,
    readAt: now,
    ...(credits ? { credits } : {}),
  });
  const api: Connection = {
    ...readyRecords(now)[0],
    connectionId: connectionId(1),
    label: 'Client work',
  };
  switch (named) {
    case 'accounts-added':
      return {
        connections: [
          {
            ...openai,
            identity: undefined,
            readiness: 'needs-attention',
            observedMode: null,
            observedAt: null,
          } as Connection,
        ],
        usage: [],
      };
    case 'accounts-capped':
      return {
        connections: [
          { ...openai, creditSpending: false },
          { ...anthropic, creditSpending: true },
        ],
        usage: [
          entry(openai, [window('five-hour', 'Five-hour', 0, 95)], {
            state: 'none',
            balance: null,
            limitReached: true,
            observedAt: now,
          }),
          entry(anthropic, [window('weekly', 'Weekly', 0, 400)], {
            state: 'available',
            balance: '8.20',
            limitReached: true,
            observedAt: now,
          }),
        ],
      };
    case 'accounts-disconnected':
      return {
        connections: [
          {
            ...anthropic,
            readiness: 'disconnected',
            observedMode: null,
            observedAt: null,
          } as Connection,
        ],
        usage: [],
      };
    case 'accounts-unknown':
      return { connections: [openai, anthropic], usage: [] };
    case 'accounts-mismatch':
      return {
        connections: [
          openai,
          { ...anthropic, readiness: 'needs-attention', observedMode: 'api' } as Connection,
        ],
        usage: [entry(openai, [window('weekly', 'Weekly', 72, 3000)])],
      };
    case 'accounts-duplicate':
      return {
        connections: [
          {
            ...openai,
            identity: undefined,
            readiness: 'needs-attention',
            observedMode: null,
            observedAt: null,
          } as Connection,
        ],
        usage: [],
      };
    default:
      return {
        connections: [openai, anthropic, ...(named === 'accounts-ready' ? [api] : [])],
        usage: [
          entry(openai, [
            window('five-hour', 'Five-hour', 88, 160),
            window('weekly', 'Weekly', 72, 3000),
          ]),
          entry(anthropic, [window('weekly', 'Weekly', 58, 2000)]),
        ],
      };
  }
}

const ACCOUNT_THREADS: Record<string, Partial<ChatThread>> = {
  'accounts-set-two': { accountSet: 2 },
  'accounts-paused': {
    accountSet: 1,
    setPause: {
      turnId: PAUSE_TURN,
      capped: [
        { family: 'openai', account: 1, resetsAt: in_(100) },
        { family: 'anthropic', account: 1, resetsAt: in_(130) },
      ],
      other: null,
    },
  },
  'accounts-paused-wait': {
    accountSet: 1,
    setPause: {
      turnId: PAUSE_TURN,
      capped: [
        { family: 'openai', account: 1, resetsAt: in_(100) },
        { family: 'anthropic', account: 1, resetsAt: null },
      ],
      other: null,
    },
  },
};

export function connectionsPreview(
  named: string | null,
  now: string,
  initial: ConnectionsRead | null,
) {
  const accounts = named?.startsWith('accounts-') ? accountRecords(named, now) : null;
  const tandem = named === 'connections-ready' || accounts !== null;
  let connections: Connection[] =
    initial?.connections ??
    accounts?.connections ??
    (named === 'connections-ready' ? readyRecords(now) : []);
  let usage = accounts?.usage ?? initial?.usage ?? [];
  let assignments: ConnectionAssignment[] = initial?.assignments ?? [];
  const spend = initial?.spend ?? [];
  let budgets = initial?.budgets;
  let added = connections.length;
  let seedSecond = named === 'accounts-set-two';
  const setAccounts = (taskId: string, set: AccountSet) => {
    for (const { family, connectionId } of connections.filter(isSecond)) {
      const held = assignments.find(
        (row) => row.taskId === taskId && row.family === family && row.role === 'thread',
      );
      if (held && held.connectionId !== connectionId) continue;
      if (held) assignments = assignments.filter((row) => row !== held);
      if (set === 2) assignments.push({ taskId, role: 'thread', family, connectionId });
    }
  };
  const read = (taskId: unknown): ConnectionsRead => {
    if (seedSecond && typeof taskId === 'string') {
      seedSecond = false;
      assignments.push({
        taskId,
        role: 'thread',
        family: 'anthropic',
        connectionId: connectionId(12),
      });
    }
    // accounts-hand: the reviewer runs on the second OpenAI account while the thread is on set 1.
    const second = connections.find((value) => value.family === 'openai' && isSecond(value));
    if (named === 'accounts-hand' && typeof taskId === 'string' && second && !assignments.length)
      assignments = [
        { taskId, role: 'reviewer', family: 'openai', connectionId: second.connectionId },
      ];
    return {
      connections: structuredClone(connections),
      assignments: assignments.filter((row) => row.taskId === taskId),
      spend: spend.filter((row) =>
        connections.some((value) => value.connectionId === row.connectionId),
      ),
      ...(accounts && !taskId
        ? {
            primaryIdentities: Object.fromEntries(
              connections
                .filter((row) => isSecond(row) && row.readiness === 'ready')
                .map((row) => [row.family, `first.${row.family}@example.com`]),
            ),
          }
        : {}),
      loginLines: connections.map((value) => ({
        connectionId: value.connectionId,
        line: previewLoginLine(value.family, value.profileId, isSecond(value)),
      })),
      usage: structuredClone(usage),
      ...(budgets ? { budgets: structuredClone(budgets) } : {}),
    };
  };
  const applied = (data?: unknown) =>
    ({ outcome: 'applied', ...(data ? { data } : {}) }) as CommandResult;
  const gone: CommandResult = {
    outcome: 'blocked',
    reason: 'connection-not-found',
    next: 'This connection is gone. Read the connections again.',
  };
  const change = (id: unknown, patch: Partial<Connection>) => {
    if (!connections.some((value) => value.connectionId === id)) return gone;
    connections = connections.map((value) =>
      value.connectionId === id ? { ...value, ...patch } : value,
    );
    return applied();
  };
  return {
    /** The account the demo thread's Anthropic turn runs on, undefined for the first sign-in. */
    turnConnection: named === 'accounts-set-two' ? connectionId(12) : undefined,
    // A builder on Anthropic and a reviewer on OpenAI, so each role offers its own family's.
    thread: tandem
      ? ({
          crew: {
            name: 'Tandem',
            members: [
              { role: 'builder', selection: SELECTION },
              { role: 'reviewer', selection: FIRST_SELECTION },
            ],
          },
          ...(named ? ACCOUNT_THREADS[named] : {}),
        } as Partial<ChatThread>)
      : null,
    command(
      name: string,
      payload: Record<string, unknown>,
    ): CommandResult | Promise<CommandResult> | null {
      const id = payload.connectionId;
      switch (name) {
        case 'ReadConnections':
          return applied({ kind: 'connections', ...read(payload.taskId) });
        case 'AddConnection': {
          const family = payload.family === 'anthropic' ? 'anthropic' : 'openai';
          const subscription = payload.billingMode === 'subscription';
          if (
            subscription &&
            connections.some((value) => value.family === family && isSecond(value))
          )
            return {
              outcome: 'blocked',
              reason: 'second-account-taken',
              next: CONNECTION_COPY.secondAccountTaken,
            };
          const next = connectionId(++added);
          const connection: Connection = {
            connectionId: next,
            family,
            backend: 'native-client',
            billingMode: subscription ? 'subscription' : 'api',
            profileId: profileOf(next, subscription),
            ...(typeof payload.label === 'string' ? { label: payload.label } : {}),
            keepConnected: subscription,
            readiness: 'needs-attention',
            proofGeneration: 0,
            observedMode: null,
            observedAt: null,
          };
          connections = [...connections, connection];
          return applied({
            kind: 'connection-added',
            connection,
            loginLine: previewLoginLine(family, connection.profileId, subscription),
          });
        }
        case 'ProveConnection': {
          const found = connections.find((value) => value.connectionId === id);
          if (!found) return gone;
          const second = isSecond(found);
          // The preview's second accounts read a subscription sign-in. accounts-mismatch reads an
          // API key on the Anthropic one, and accounts-duplicate finds the first account again.
          const mode = second
            ? named === 'accounts-mismatch' && found.family === 'anthropic'
              ? 'api'
              : 'subscription'
            : named === 'connections-mismatch'
              ? 'subscription'
              : 'api';
          const duplicate = second && named === 'accounts-duplicate';
          return new Promise((resolve) =>
            setTimeout(() => {
              if (duplicate) {
                resolve({
                  outcome: 'blocked',
                  reason: 'duplicate-account',
                  next: CONNECTION_COPY.duplicateAccount,
                });
                return;
              }
              change(id, {
                proofGeneration: found.proofGeneration + 1,
                observedMode: mode,
                observedAt: now,
                readiness: mode === found.billingMode ? 'ready' : 'needs-attention',
                ...(second && mode === 'subscription'
                  ? { identity: `second.${found.family}@example.com` }
                  : {}),
              });
              // connections-console: the keyless Console choice signed the subscription out.
              if (named === 'connections-console' && found.family === 'anthropic' && !second) {
                resolve({
                  ...applied({ kind: 'connections', ...read(null) }),
                  reason: SUBSCRIPTION_SIGNED_OUT,
                  next: "Anthropic account 1 now reads signed out. Its last check found it signed in. The client's keyless Console sign-in can end subscription sign-ins on this computer. To sign in again, run claude auth login in Terminal, choose your subscription account, then press Connect on the Anthropic card.",
                });
                return;
              }
              resolve(
                mode === found.billingMode
                  ? applied({ kind: 'connections', ...read(null) })
                  : {
                      outcome: 'blocked',
                      reason: 'mode-mismatch',
                      next: second
                        ? CONNECTION_COPY.accountSignInChanged
                        : CONNECTION_COPY.signInChanged,
                    },
              );
            }, CHECK_MS),
          );
        }
        case 'SignInConnection':
          return connections.some((value) => value.connectionId === id)
            ? new Promise((resolve) => setTimeout(() => resolve(applied()), CHECK_MS))
            : gone;
        case 'SetShowOnRail':
          return change(id, {
            showOnRail: payload.showOnRail === null ? undefined : payload.showOnRail === true,
          });
        case 'SetCreditSpending':
          // Only a second account's own switch is answered here. The family's goes to the catalog.
          return typeof id === 'string'
            ? change(id, { creditSpending: payload.allowed === true })
            : null;
        case 'AssignAccountSet':
          setAccounts(String(payload.taskId), payload.set as AccountSet);
          return applied({ set: payload.set as AccountSet });
        case 'SetApiBudget':
          if (!budgets?.connections.some((row) => row.connectionId === id)) return gone;
          budgets = {
            ...budgets,
            connections: budgets.connections.map((row) =>
              row.connectionId === id
                ? { ...row, usdMicros: payload.usdMicros as number | null }
                : row,
            ),
          };
          return applied();
        case 'SetApiBudgetCap':
          if (budgets) budgets = { ...budgets, capUsdMicros: payload.usdMicros as number | null };
          return applied();
        case 'SetKeepConnected':
          return change(id, { keepConnected: payload.keepConnected === true });
        case 'DisconnectConnection':
          return change(id, { readiness: 'disconnected', observedMode: null, observedAt: null });
        case 'ForgetConnection': {
          const result = change(id, {});
          connections = connections.filter((value) => value.connectionId !== id);
          usage = usage.filter((row) => row.connectionId !== id);
          assignments = assignments.filter((row) => row.connectionId !== id);
          return result;
        }
        case 'AssignConnection': {
          const found = connections.find((value) => value.connectionId === id);
          if (!found) return gone;
          const row = {
            taskId: String(payload.taskId),
            role: payload.role as ConnectionRole,
            family: found.family,
            connectionId: String(id),
          };
          assignments = [
            ...assignments.filter(
              (value) =>
                value.taskId !== row.taskId ||
                value.role !== row.role ||
                value.family !== row.family,
            ),
            row,
          ];
          return applied();
        }
        case 'UnassignConnection':
          assignments = assignments.filter(
            (value) =>
              value.taskId !== payload.taskId ||
              value.role !== payload.role ||
              (payload.family !== undefined && value.family !== payload.family),
          );
          return applied();
        default:
          return null;
      }
    },
  };
}
