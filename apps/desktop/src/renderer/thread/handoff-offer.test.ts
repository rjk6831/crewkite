import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPauseActions } from './handoff-offer.ts';

// Claim: the limit card offers Continue only when the other set has an account with room, and
// always offers Wait for reset and a provider by hand.
test('the limit card offers Continue only when the other set has room', () => {
  assert.deepEqual(setPauseActions({ other: 2 }), ['continue', 'wait', 'by-hand']);
  assert.deepEqual(setPauseActions({ other: 1 }), ['continue', 'wait', 'by-hand']);
  assert.deepEqual(setPauseActions({ other: null }), ['wait', 'by-hand']);
});
