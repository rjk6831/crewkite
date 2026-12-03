import assert from 'node:assert/strict';
import test from 'node:test';
import { windowMayUse } from './permissions.ts';

// Claim: a window may put text on the clipboard, which every Copy button needs, and every other
// permission stays refused. Reading the clipboard stays refused too.
test('a window may write the clipboard and is refused every other permission', () => {
  for (const [permission, allowed] of [
    ['clipboard-sanitized-write', true],
    ['clipboard-read', false],
    ['media', false],
    ['notifications', false],
    ['geolocation', false],
    ['openExternal', false],
  ] as const)
    assert.equal(windowMayUse(permission), allowed, permission);
});
