import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatFamily, ChatRole } from './chat.ts';
import { type Connection, type ConnectionAssignment, routeFor } from './connections.ts';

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
  type Slot = Pick<ConnectionAssignment, 'role' | 'connectionId'>;
  const rows: [string, Slot[], ChatRole, ChatFamily, string | null][] = [
    [
      'the builder slot reaches an assistant turn',
      [{ role: 'builder', connectionId: id(1) }],
      'assistant',
      'openai',
      id(1),
    ],
    [
      'the thread slot reaches any role',
      [{ role: 'thread', connectionId: id(2) }],
      'reviewer',
      'anthropic',
      id(2),
    ],
    [
      'a missing connection routes nothing',
      [{ role: 'reviewer', connectionId: id(9) }],
      'reviewer',
      'openai',
      null,
    ],
    [
      'a connection on another family routes nothing',
      [{ role: 'thread', connectionId: id(2) }],
      'assistant',
      'openai',
      null,
    ],
    [
      'an own slot on another family falls to the thread slot',
      [
        { role: 'reviewer', connectionId: id(1) },
        { role: 'thread', connectionId: id(2) },
      ],
      'reviewer',
      'anthropic',
      id(2),
    ],
    [
      'an advisor turn reads only the thread slot',
      [{ role: 'builder', connectionId: id(1) }],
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
