import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatFamily, ChatRole } from './chat.ts';
import {
  AddConnectionPayloadSchema,
  type Connection,
  type ConnectionAssignment,
  ConnectionSchema,
  ConnectionsReadSchema,
  countedMicros,
  folderCommandLine,
  routeFor,
  SetApiBudgetCapPayloadSchema,
  SetApiBudgetPayloadSchema,
  suggestedSet,
  windowsApiKeySignInBlock,
} from './connections.ts';

const id = (n: number) => `con_01KA${String(n).padStart(22, '0')}`;
const openai: Connection = {
  connectionId: id(1),
  family: 'openai',
  backend: 'native-client',
  billingMode: 'api',
  profileId: 'api-1',
  keepConnected: false,
  readiness: 'ready',
  proofGeneration: 1,
  observedMode: 'api',
  observedAt: '2026-11-18T08:00:00.000Z',
};
const anthropic: Connection = { ...openai, connectionId: id(2), family: 'anthropic' };
const known = new Map([openai, anthropic].map((value) => [value.connectionId, value]));

// Claim: the controller and the composer route a turn by one rule. The role's own slot comes
// first, then the thread's, and a slot counts only for a connection that exists on the turn's
// family.
test('a turn takes its own slot, then the thread slot, on its family only', () => {
  type Slot = Pick<ConnectionAssignment, 'role' | 'connectionId' | 'family'>;
  const rows: [string, Slot[], ChatRole, ChatFamily, string | null][] = [
    [
      'the builder slot reaches an assistant turn',
      [{ role: 'builder', connectionId: id(1), family: 'openai' }],
      'assistant',
      'openai',
      id(1),
    ],
    [
      'the thread slot reaches any role',
      [{ role: 'thread', connectionId: id(2), family: 'anthropic' }],
      'reviewer',
      'anthropic',
      id(2),
    ],
    [
      'a missing connection routes nothing',
      [{ role: 'reviewer', connectionId: id(9), family: 'openai' }],
      'reviewer',
      'openai',
      null,
    ],
    [
      'a connection on another family routes nothing',
      [{ role: 'thread', connectionId: id(2), family: 'anthropic' }],
      'assistant',
      'openai',
      null,
    ],
    [
      'an own slot on another family falls to the thread slot',
      [
        { role: 'reviewer', connectionId: id(1), family: 'openai' },
        { role: 'thread', connectionId: id(2), family: 'anthropic' },
      ],
      'reviewer',
      'anthropic',
      id(2),
    ],
    [
      'one role holds an account on each family, and each family reads its own',
      [
        { role: 'builder', connectionId: id(1), family: 'openai' },
        { role: 'builder', connectionId: id(2), family: 'anthropic' },
      ],
      'assistant',
      'anthropic',
      id(2),
    ],
    [
      'an advisor turn reads only the thread slot',
      [{ role: 'builder', connectionId: id(1), family: 'openai' }],
      'advisor',
      'openai',
      null,
    ],
  ];
  for (const [name, slots, role, family, expected] of rows)
    assert.equal(
      routeFor(slots, (connectionId) => known.get(connectionId), role, family)?.connectionId ??
        null,
      expected,
      name,
    );
});

// Claim: a second account is a subscription connection on OpenAI or Anthropic, one per provider,
// and an add with no mode keeps the 1.0.0 meaning of an API connection.
test('a second account is one subscription connection on OpenAI or Anthropic', () => {
  const second = { ...openai, billingMode: 'subscription', observedMode: 'subscription' } as const;
  const read = (connections: Connection[]) =>
    ConnectionsReadSchema.safeParse({ connections, assignments: [] }).success;
  const rows: [string, boolean, boolean][] = [
    ['an OpenAI second account', ConnectionSchema.safeParse(second).success, true],
    [
      'a Google second account',
      ConnectionSchema.safeParse({ ...second, family: 'google' }).success,
      false,
    ],
    [
      'one second account on each provider',
      read([second, { ...second, connectionId: id(3), family: 'anthropic' }]),
      true,
    ],
    [
      'two second accounts on one provider',
      read([second, { ...second, connectionId: id(3) }]),
      false,
    ],
    [
      'an API connection beside a second account',
      read([second, anthropic, { ...openai, connectionId: id(4) }]),
      true,
    ],
  ];
  for (const [name, actual, expected] of rows) assert.equal(actual, expected, name);
  assert.equal(AddConnectionPayloadSchema.parse({ family: 'openai' }).billingMode, 'api');
});

// Claim: a new thread is suggested the set with more room, and never set 2 without a second
// account, without a reading or against the person's pin.
test('the suggested set is the one whose tightest window has more room', () => {
  const rows: [string, Parameters<typeof suggestedSet>, 1 | 2][] = [
    ['set 2 has more room', [{ 1: 10, 2: 60 }, true, false], 2],
    ['set 1 has more room', [{ 1: 70, 2: 60 }, true, false], 1],
    ['a tie stays on set 1', [{ 1: 50, 2: 50 }, true, false], 1],
    ['set 1 has no reading', [{ 1: null, 2: 40 }, true, false], 2],
    ['set 2 has no reading', [{ 1: 5, 2: null }, true, false], 1],
    ['no second account', [{ 1: 0, 2: 90 }, false, false], 1],
    ['pinned to set 1', [{ 1: 0, 2: 90 }, true, true], 1],
  ];
  for (const [name, input, expected] of rows) assert.equal(suggestedSet(...input), expected, name);
});

// Claim: a budget is a positive whole number of millionths of a dollar, and only null clears it.
// Zero would read as a budget that refuses every turn, which is what Disconnect is for.
test('a budget or a cap is a positive whole amount, and null clears it', () => {
  const rows: [string, unknown, boolean][] = [
    ['fifty dollars', 50_000_000, true],
    ['no budget', null, true],
    ['zero', 0, false],
    ['a negative amount', -1, false],
    ['a fraction of a micro dollar', 1.5, false],
  ];
  for (const [name, usdMicros, expected] of rows) {
    assert.equal(
      SetApiBudgetPayloadSchema.safeParse({ connectionId: id(1), usdMicros }).success,
      expected,
      name,
    );
    assert.equal(SetApiBudgetCapPayloadSchema.safeParse({ usdMicros }).success, expected, name);
  }
});

test('a budget counts USD estimates in full and caps the sum at a safe integer', () => {
  const reported = { amountMicros: 10, currency: 'USD' };
  const estimated = { ...reported, basis: 'price-table' as const, at: '2026-12-15T00:00:00.000Z' };
  const spend = { reported, estimated, unreportedTurns: 1 };
  assert.equal(countedMicros(spend), 20);
  assert.equal(countedMicros({ ...spend, reported: { ...reported, currency: 'EUR' } }), 10);
  assert.equal(
    countedMicros({ ...spend, reported: { ...reported, amountMicros: Number.MAX_SAFE_INTEGER } }),
    Number.MAX_SAFE_INTEGER,
  );
});

test('a sign-in line names its folder for that command only, in the shell each system opens', () => {
  const folder = "/people/o'Brien ray/home";
  assert.equal(
    folderCommandLine('CODEX_HOME', folder, 'codex login'),
    "CODEX_HOME='/people/o'\\''Brien ray/home' codex login",
  );
  // PowerShell doubles a single quote and has no variable for one command, so the line clears it.
  assert.equal(
    folderCommandLine('CODEX_HOME', "C:\\Users\\o'Brien ray\\home", 'codex login', true),
    "$env:CODEX_HOME='C:\\Users\\o''Brien ray\\home'; codex login; Remove-Item Env:CODEX_HOME",
  );
  assert.equal(
    windowsApiKeySignInBlock('API key', 'CODEX_HOME', 'C:\\home', 'codex login --with-api-key'),
    [
      "& { $entered = Read-Host 'API key' -AsSecureString",
      "  $key = [Net.NetworkCredential]::new('', $entered).Password",
      "  $env:CODEX_HOME='C:\\home'; $key | codex login --with-api-key; Remove-Item Env:CODEX_HOME }",
    ].join('\n'),
  );
});
