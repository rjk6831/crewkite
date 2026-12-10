import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscoveryError, metadataCommand, projectAuthStatus } from './discovery.ts';

const privateText = 'private-token-email@example.test';
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
type Scenario = {
  name: string;
  value?: unknown;
  stdout?: Uint8Array;
  stderrBytes?: number;
  exitCode?: number | null;
  reason?: DiscoveryError['reason'];
  expected?: ReturnType<typeof projectAuthStatus>['status'];
};

test('authentication discovery exposes only bounded metadata and grants no authority', () => {
  const cases: Scenario[] = [
    ...(
      ['none', 'claude.ai', 'oauth_token', 'api_key', 'api_key_helper', 'third_party'] as const
    ).map(
      (authMethod): Scenario => ({
        name: `known method ${authMethod}`,
        value: {
          authMethod,
          email: privateText,
          accountId: privateText,
          organizationId: privateText,
          configDirectory: `/private/${privateText}`,
          token: privateText,
          subscriptionType: privateText,
        },
        exitCode: authMethod === 'none' ? 1 : 0,
        expected:
          authMethod === 'none'
            ? 'signed-out'
            : authMethod === 'claude.ai'
              ? 'subscription-candidate'
              : 'unsupported',
      }),
    ),
    { name: 'unknown method', value: { authMethod: privateText }, reason: 'invalid-message' },
    { name: 'missing method', value: { email: privateText }, reason: 'invalid-message' },
    { name: 'array', value: [{ authMethod: 'claude.ai' }], reason: 'invalid-message' },
    {
      name: 'logged in without method',
      value: { authMethod: 'none' },
      reason: 'inconsistent-status',
    },
    { name: 'nonzero signed-in status', exitCode: 1, reason: 'inconsistent-status' },
    { name: 'no child exit', exitCode: null, reason: 'incomplete' },
    { name: 'native failure', exitCode: 2, reason: 'incomplete' },
    ...['type', 'method', 'request_id', 'response'].map(
      (field): Scenario => ({
        name: `reject protocol field ${field}`,
        value: { authMethod: 'claude.ai', [field]: privateText },
        reason: 'invalid-message',
      }),
    ),
    {
      name: 'trailing document',
      stdout: new TextEncoder().encode('{"authMethod":"claude.ai"}\n{}'),
      reason: 'invalid-message',
    },
    { name: 'malformed JSON', stdout: encode(privateText), reason: 'invalid-message' },
    {
      name: 'truncated JSON',
      stdout: new TextEncoder().encode('{"authMethod":'),
      reason: 'invalid-message',
    },
    { name: 'invalid UTF-8', stdout: new Uint8Array([0xc3, 0x28]), reason: 'invalid-message' },
    { name: 'truncated UTF-8', stdout: new Uint8Array([0xc3]), reason: 'invalid-message' },
    {
      name: 'stdout byte bound',
      stdout: new Uint8Array(65_537),
      reason: 'limit',
    },
    { name: 'stderr byte bound', stderrBytes: 16_385, reason: 'limit' },
    { name: 'invalid stderr count', stderrBytes: -1, reason: 'limit' },
    { name: 'nonfinite stderr count', stderrBytes: Number.NaN, reason: 'limit' },
    { name: 'stderr boundary', stderrBytes: 16_384, expected: 'subscription-candidate' },
    {
      name: 'stdout boundary with trailing whitespace',
      stdout: new TextEncoder().encode('{"authMethod":"claude.ai"}'.padEnd(65_536)),
      expected: 'subscription-candidate',
    },
  ];
  for (const scenario of cases) {
    try {
      const result = projectAuthStatus({
        stdout: scenario.stdout ?? encode(scenario.value ?? { authMethod: 'claude.ai' }),
        stderrBytes: scenario.stderrBytes ?? 0,
        exitCode: scenario.exitCode === undefined ? 0 : scenario.exitCode,
      });
      assert.equal(scenario.reason, undefined, scenario.name);
      assert.equal(result.status, scenario.expected, scenario.name);
      assert.equal(result.billing, 'unknown', scenario.name);
      assert.equal(result.qualified, false, scenario.name);
      assert.deepEqual(Object.keys(result).sort(), [
        'authMethod',
        'billing',
        'expired',
        'qualified',
        'status',
      ]);
      assert(!JSON.stringify(result).includes(privateText), scenario.name);
    } catch (error) {
      assert(error instanceof DiscoveryError, scenario.name);
      assert.equal(error.reason, scenario.reason, scenario.name);
      assert(!error.message.includes(privateText), scenario.name);
      assert.equal(error.cause, undefined, scenario.name);
    }
  }
  // A client that reports loggedIn false is signed out, whatever its exit code. A past
  // loginExpiresAt alone proves nothing, so a renewable sign-in still reads as signed in.
  for (const [name, value, exitCode, expired] of [
    ['logged out', { authMethod: 'claude.ai', loggedIn: false }, 0, true],
    ['logged out exit 1', { authMethod: 'claude.ai', loggedIn: false }, 1, true],
    [
      'past expiry',
      { authMethod: 'claude.ai', loggedIn: true, loginExpiresAt: '2026-11-01T00:00:00Z' },
      0,
      false,
    ],
    [
      'numeric expiry in the past',
      { authMethod: 'claude.ai', loggedIn: true, loginExpiresAt: 1 },
      0,
      false,
    ],
  ] as const) {
    const result = projectAuthStatus({ stdout: encode(value), stderrBytes: 0, exitCode });
    assert.equal(result.expired, expired, name);
    assert.equal(result.status, expired ? 'signed-out' : 'subscription-candidate', name);
    assert.equal(result.authMethod, expired ? 'none' : 'claude.ai', name);
    assert(!JSON.stringify(result).includes(privateText), name);
  }
  assert.throws(
    () =>
      projectAuthStatus({
        stdout: encode({ authMethod: 'api_key', loggedIn: false }),
        stderrBytes: 0,
        exitCode: 1,
      }),
    { name: 'DiscoveryError', reason: 'inconsistent-status' },
  );
  for (const [kind, argv] of [
    ['version', ['--version']],
    ['help', ['--help']],
    ['auth-status', ['auth', 'status']],
  ] as const) {
    const plan = metadataCommand(kind);
    assert.deepEqual(plan.argv, argv);
    assert.equal(plan.timeoutMs, kind === 'auth-status' ? 30_000 : 5_000);
    assert(plan.maxStdoutBytes <= 65_536 && plan.maxStderrBytes <= 16_384);
    plan.argv.push('login');
    assert.deepEqual(metadataCommand(kind).argv, argv);
  }
  assert.throws(() => metadataCommand('login' as 'auth-status'), {
    name: 'DiscoveryError',
    reason: 'invalid-command',
  });
});

// Claim: the email or account ID is kept only for a caller that asks, so no stored artifact
// holds the person's identity.
test('authentication metadata keeps the identity only when asked', () => {
  const read = (identity?: boolean) =>
    projectAuthStatus({
      stdout: new TextEncoder().encode(
        '{"authMethod":"claude.ai","email":"signed-in@example.test"}',
      ),
      stderrBytes: 0,
      exitCode: 0,
      identity,
    });
  assert.equal('identity' in read(), false);
  assert.equal(read(true).identity, 'signed-in@example.test');
});
