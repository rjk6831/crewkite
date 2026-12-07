import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatFamilySchema } from './chat.ts';
import { MeteredFamilySchema } from './usage-stop.ts';

// Claim: xai is a valid chat family and a valid metered family. The four families already stored
// keep their relative order, and xai comes last, so a saved row does not move.
test('xai joins the chat and metered families last', () => {
  assert.deepEqual(ChatFamilySchema.options, ['openai', 'anthropic', 'google', 'local', 'xai']);
  assert.deepEqual(MeteredFamilySchema.options, ['openai', 'anthropic', 'google', 'xai']);
});
