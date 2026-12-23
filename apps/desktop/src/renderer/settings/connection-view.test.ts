import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ChatCatalogRead,
  ChatCrew,
  ChatFamily,
  Connection,
  ConnectionsRead,
} from '@crewkite/contracts';
import {
  accountActions,
  accountUsage,
  billingSummary,
  catalogForRole,
  effectiveAccount,
  handAssigned,
  keptAccounts,
  newThreadSet,
  openAccountSignIn,
  readyApiConnections,
  turnRoutes,
} from './connection-view.ts';

const at = '2026-11-18T08:00:00.000Z';
const id = (n: number) => `con_01KA${String(n).padStart(22, '0')}`;
const ready: Connection = {
  connectionId: id(1),
  family: 'openai',
  backend: 'native-client',
  billingMode: 'api',
  profileId: 'api-1',
  keepConnected: false,
  readiness: 'ready',
  proofGeneration: 1,
  observedMode: 'api',
  observedAt: at,
};
const connections: Connection[] = [
  ready,
  { ...ready, connectionId: id(2), family: 'anthropic', profileId: 'api-2' },
  // Added and never checked.
  {
    ...ready,
    connectionId: id(3),
    readiness: 'needs-attention',
    observedMode: null,
    observedAt: null,
  },
  // Its profile reports a subscription sign-in.
  { ...ready, connectionId: id(4), readiness: 'needs-attention', observedMode: 'subscription' },
  {
    ...ready,
    connectionId: id(5),
    readiness: 'disconnected',
    observedMode: null,
    observedAt: null,
  },
  // A subscription record is ready, and it is never API billing.
  { ...ready, connectionId: id(6), billingMode: 'subscription', observedMode: 'subscription' },
];
const read: ConnectionsRead = { connections, assignments: [], spend: [], loginLines: [] };

// Claim: AssignConnection takes any connection that exists, so the Crew tab and the CLI are what
// keep an unproven, mismatched, disconnected or subscription connection, or one on another family,
// out of the choices.
test('Use API billing offers only ready API connections on the role family', () => {
  const rows: [string, Parameters<typeof readyApiConnections>, string[]][] = [
    ['an OpenAI role', [read, 'openai'], [id(1)]],
    ['an Anthropic role', [read, 'anthropic'], [id(2)]],
    ['the whole thread, any family', [read, null], [id(1), id(2)]],
    ['a Google role', [read, 'google'], []],
    ['no read yet', [null, 'openai'], []],
  ];
  for (const [name, input, expected] of rows)
    assert.deepEqual(
      readyApiConnections(...input).map(({ connectionId }) => connectionId),
      expected,
      name,
    );
});

// Claim: the crew pill names each connection a turn bills through once, and nothing while every
// turn runs on its subscription. A named builder's turns count on its own family, and so do the
// build turns a plan gives the crew's own fixer. The routing itself is covered with routeFor in
// contracts.
test('the crew pill names each billing connection once', () => {
  const thread = { role: 'thread' as const, connectionId: id(2), family: 'anthropic' as const };
  const reviewer = { role: 'reviewer' as const, connectionId: id(1), family: 'openai' as const };
  const pick = (family: 'anthropic' | 'openai') => ({ family, model: 'm', effort: 'high' });
  const named: ChatCrew = {
    name: 'Pair',
    members: [{ role: 'builder', name: 'Ada', selection: pick('anthropic') }],
    builders: [{ name: 'Bea', selection: pick('openai') }],
  };
  const rows: [string, Parameters<typeof billingSummary>, string | null][] = [
    ['every turn on its subscription', [read, [], [['assistant', 'anthropic']]], null],
    [
      'two roles on the thread connection and one on its own',
      [
        read,
        [thread, reviewer],
        [
          ['assistant', 'anthropic'],
          ['fixer', 'anthropic'],
          ['reviewer', 'openai'],
        ],
      ],
      'Anthropic API billing, OpenAI API billing',
    ],
    [
      'a named builder on the thread connection',
      [
        read,
        [{ role: 'thread', connectionId: id(1), family: 'openai' }],
        turnRoutes({ crew: named, selection: null }),
      ],
      'OpenAI API billing',
    ],
    [
      'a hard slice on the fixer reads the builder slot',
      [
        read,
        [{ role: 'builder', connectionId: id(1), family: 'openai' }],
        turnRoutes({
          crew: {
            name: 'Fixer apart',
            members: [
              { role: 'builder', selection: pick('anthropic') },
              { role: 'fixer', selection: pick('openai') },
            ],
          },
          selection: null,
        }),
      ],
      'OpenAI API billing',
    ],
  ];
  for (const [name, input, expected] of rows)
    assert.equal(billingSummary(...input), expected, name);
});

const second = (n: number, family: 'openai' | 'anthropic', patch: Partial<Connection> = {}) =>
  ({
    ...ready,
    connectionId: id(n),
    family,
    billingMode: 'subscription',
    observedMode: 'subscription',
    ...patch,
  }) as Connection;
const window = (percent: number | null) => ({
  windowId: 'weekly',
  label: 'Weekly',
  percent,
  resetsAt: null,
  observedAt: at,
});
test('the OpenAI picker follows a draft set and a saved role without borrowing another login', () => {
  const primary = {
    family: 'openai' as const,
    connected: true,
    models: [
      { model: 'one', label: 'One', efforts: ['low' as const], defaultEffort: 'low' as const },
    ],
    defaultModel: 'one',
    reason: null,
    remaining: [],
    accepts: null,
  };
  const catalog: ChatCatalogRead = {
    families: [primary],
    openAiAccount2: {
      connectionId: id(6),
      models: [
        { model: 'two', label: 'Two', efforts: ['persistent'], defaultEffort: 'persistent' },
      ],
      defaultModel: 'two',
      accepts: ['image/*'],
    },
  };
  const role: ConnectionsRead = {
    ...read,
    assignments: [
      {
        taskId: 'tsk_01KA0000000000000000000001',
        role: 'reviewer',
        family: 'openai',
        connectionId: id(6),
      },
    ],
  };
  const models = (view: ChatCatalogRead | null) => view?.families[0]?.models;
  assert.deepEqual(
    models(catalogForRole(catalog, read, 2, 'builder')),
    catalog.openAiAccount2?.models,
  );
  assert.deepEqual(models(catalogForRole(catalog, read, 1, 'builder')), primary.models);
  assert.deepEqual(
    models(catalogForRole(catalog, role, 1, 'reviewer')),
    catalog.openAiAccount2?.models,
  );
  assert.deepEqual(models(catalogForRole(catalog, role, 1, 'builder')), primary.models);
  const taskId = role.assignments[0].taskId;
  const thread: ConnectionsRead = {
    ...read,
    assignments: [
      { taskId, role: 'thread', family: 'openai', connectionId: id(6) },
      { taskId, role: 'builder', family: 'openai', connectionId: id(1) },
    ],
  };
  assert.deepEqual(models(catalogForRole(catalog, thread, 1, 'builder')), primary.models);
  assert.deepEqual(
    models(catalogForRole(catalog, thread, 1, 'thread')),
    catalog.openAiAccount2?.models,
  );
  assert.deepEqual(
    models(catalogForRole(catalog, read, 2, 'builder', new Map([['thread', id(1)]]))),
    primary.models,
  );
  const other = { ...read, connections: [second(7, 'openai')] };
  assert.deepEqual(models(catalogForRole(catalog, other, 2, 'builder')), []);
  assert.deepEqual(models(catalogForRole({ families: [primary] }, read, 2, 'builder')), []);
});

const catalogAt = (openai: number, anthropic: number) =>
  ({
    families: [
      { family: 'openai', connected: true, defaultModel: 'm', remaining: [window(openai)] },
      { family: 'anthropic', connected: true, defaultModel: 'm', remaining: [window(anthropic)] },
    ],
  }) as unknown as ChatCatalogRead;
const withSecond = (
  openai: number | null,
  anthropic: number | null,
  patch = {},
): ConnectionsRead => ({
  connections: [second(7, 'openai', patch), second(8, 'anthropic', patch)],
  assignments: [],
  spend: [],
  loginLines: [],
  usage: [
    { connectionId: id(7), windows: openai === null ? [] : [window(openai)], readAt: at },
    { connectionId: id(8), windows: anthropic === null ? [] : [window(anthropic)], readAt: at },
  ],
});

// Claim: a new thread starts on set 1 unless balancing is on, and then on the set with more room.
// A second account that cannot run a turn or has no reading never wins on a guess.
test('a new thread starts on set 1 unless balancing is on', () => {
  const rows: [string, ChatCatalogRead | null, ConnectionsRead | null, boolean, number][] = [
    ['balancing off ignores more room on set 2', catalogAt(20, 40), withSecond(70, 60), false, 1],
    ['set 2 has more room', catalogAt(20, 40), withSecond(70, 60), true, 2],
    ['set 1 has more room', catalogAt(70, 90), withSecond(30, 90), true, 1],
    ['a tie stays on set 1', catalogAt(50, 50), withSecond(50, 50), true, 1],
    ['no second account', catalogAt(20, 40), { ...read, connections: [ready] }, true, 1],
    ['no reading on set 2', catalogAt(20, 40), withSecond(null, null), true, 1],
    [
      'a second account that needs sign-in',
      catalogAt(20, 40),
      withSecond(70, 60, { readiness: 'needs-attention' }),
      true,
      1,
    ],
    ['no catalog yet', null, withSecond(70, 60), true, 1],
  ];
  for (const [name, catalog, connections, balance, expected] of rows)
    assert.equal(newThreadSet(catalog, connections, balance), expected, name);
});

// Claim: each account's row offers only the actions its state allows: OpenAI signs the second
// account in from the app, every other row shows its terminal line while it needs one, and only an
// API connection can be disconnected.
test('an account row offers the actions its state allows', () => {
  const rows: [string, Connection, boolean, Record<string, unknown>][] = [
    [
      'OpenAI second account, signed out',
      second(7, 'openai', { readiness: 'needs-attention', observedMode: null, observedAt: null }),
      false,
      { signIn: true, copyLine: false, disconnect: false, forget: 'Sign out' },
    ],
    [
      'OpenAI second account with a terminal fallback',
      second(7, 'openai', { readiness: 'disconnected', observedMode: null, observedAt: null }),
      true,
      { signIn: true, copyLine: true, disconnect: false, forget: 'Sign out' },
    ],
    [
      'OpenAI second account already connected',
      second(7, 'openai'),
      true,
      { signIn: false, copyLine: false, disconnect: false, forget: 'Sign out' },
    ],
    [
      'Anthropic second account, signed out',
      second(8, 'anthropic', {
        readiness: 'needs-attention',
        observedMode: null,
        observedAt: null,
      }),
      true,
      { signIn: false, copyLine: true, disconnect: false, forget: 'Sign out' },
    ],
    [
      'Anthropic second account, disconnected by a sign-out',
      second(8, 'anthropic', { readiness: 'disconnected', observedMode: null, observedAt: null }),
      true,
      { signIn: false, copyLine: true, disconnect: false, forget: 'Sign out' },
    ],
    [
      'second account, ready',
      second(7, 'openai'),
      true,
      { signIn: false, copyLine: false, disconnect: false, forget: 'Sign out' },
    ],
    [
      'API connection, needs sign-in',
      { ...ready, readiness: 'needs-attention' },
      true,
      { signIn: false, copyLine: true, disconnect: true, forget: 'Forget' },
    ],
    [
      'API connection, disconnected',
      { ...ready, readiness: 'disconnected' },
      true,
      { signIn: false, copyLine: false, disconnect: false, forget: 'Forget' },
    ],
  ];
  for (const [name, connection, line, expected] of rows)
    assert.deepEqual(accountActions(connection, line), expected, name);
});

// Claim: an account with no reading reads as unknown, never as full, and a window at zero is a cap.
test('an account usage reading says unknown, capped or room left', () => {
  const entry = (...percents: (number | null)[]) => ({
    connectionId: id(7),
    windows: percents.map(window),
    readAt: at,
  });
  assert.deepEqual(accountUsage(undefined), { kind: 'unknown' });
  assert.deepEqual(accountUsage(entry()), { kind: 'unknown' });
  assert.deepEqual(accountUsage(entry(null)), { kind: 'unknown' });
  assert.equal(accountUsage(entry(0.4, 60)).kind, 'capped');
  assert.deepEqual(accountUsage(entry(72.9, 30.2)), {
    kind: 'room',
    percent: 30,
    label: 'Weekly',
    resetsAt: null,
  });
});

// Claim: the chip names an account only when a hand assignment differs from the set, and a role
// follows its own assignment, then the thread's, then the set.
test('the chip and the Crew tab read hand assignments against the set', () => {
  const connections = withSecond(70, 60);
  const handed: ConnectionsRead = {
    ...connections,
    assignments: [
      { taskId: 'tsk_0', role: 'builder', family: 'openai', connectionId: id(7) },
    ] as ConnectionsRead['assignments'],
  };
  assert.deepEqual(handAssigned(handed, 1), ['OpenAI account 2']);
  assert.deepEqual(handAssigned(handed, 2), []);
  assert.deepEqual(handAssigned(connections, 1), []);
  assert.equal(effectiveAccount(handed, 1, 'builder', 'openai'), 2);
  assert.equal(effectiveAccount(handed, 1, 'reviewer', 'openai'), 1);
  assert.equal(effectiveAccount(handed, 1, 'builder', 'anthropic'), 1);
  assert.equal(effectiveAccount(connections, 2, 'reviewer', 'anthropic'), 2);
  // An API connection carries its role, so the account choice has nothing to say there.
  const api: ConnectionsRead = {
    ...connections,
    connections: [...connections.connections, ready],
    assignments: [
      { taskId: 'tsk_0', role: 'thread', family: 'openai', connectionId: id(1) },
    ] as ConnectionsRead['assignments'],
  };
  assert.equal(effectiveAccount(api, 2, 'builder', 'openai'), null);
});

// Claim: a thread keeps each account it ran on for a provider with a second account. An API turn
// and a provider with one account keep nothing, so the chip and the Crew tab still offer those.
test('the accounts a thread keeps come from its turns', () => {
  const read = withSecond(70, 60);
  const turn = (family: ChatFamily, connectionId?: string) => ({
    selection: { family, model: 'm', effort: 'default' as const },
    ...(connectionId ? { connectionId } : {}),
  });
  assert.deepEqual(keptAccounts(read, []), []);
  assert.deepEqual(keptAccounts(read, [turn('openai', id(1)), turn('google')]), []);
  assert.deepEqual(keptAccounts(read, [turn('openai'), turn('openai')]), [
    { family: 'openai', account: 1 },
  ]);
  assert.deepEqual(keptAccounts(read, [turn('openai', id(7))]), [{ family: 'openai', account: 2 }]);
});

test('a second sign-in opens only the client authorization page and checks the browser result', async () => {
  const opened: string[] = [];
  const address = 'https://auth.openai.com/oauth/authorize?state=test';
  const prefix = 'Open this page to sign in: ';
  const open = async (url: string) => {
    opened.push(url);
    return 'opened' as const;
  };
  assert.equal(await openAccountSignIn(prefix + address, open), true);
  for (const next of [
    undefined,
    'No browser',
    `${prefix}http://auth.openai.com/oauth/authorize`,
    `${prefix}https://auth.openai.com.example.test/oauth/authorize`,
    `${prefix}https://user@auth.openai.com/oauth/authorize`,
    `${prefix}https://auth.openai.com/other`,
  ]) {
    assert.equal(await openAccountSignIn(next, open), false);
  }
  assert.deepEqual(opened, [address]);
  assert.equal(await openAccountSignIn(prefix + address, async () => 'refused'), false);
  assert.equal(
    await openAccountSignIn(prefix + address, async () => {
      throw new Error('unavailable');
    }),
    false,
  );
});

test('a plan window slot never doubles as an account name', () => {
  const main = { ...window(100), windowId: 'plan:primary', label: 'plan:primary' };
  const entry = { connectionId: id(7), windows: [main], readAt: at };
  assert.deepEqual(accountUsage(entry), { kind: 'room', percent: 100, label: '', resetsAt: null });
  const raw = { ...main, windowId: 'weekly_pool_42', label: 'weekly_pool_42' };
  assert.deepEqual(accountUsage({ ...entry, windows: [raw] }), {
    kind: 'room',
    percent: 100,
    label: 'Weekly pool 42',
    resetsAt: null,
  });
  const other = { ...window(40), windowId: 'plan:secondary', label: 'plan:secondary' };
  assert.deepEqual(accountUsage({ ...entry, windows: [main, other] }), {
    kind: 'room',
    percent: 40,
    label: 'Second window',
    resetsAt: null,
  });
});
