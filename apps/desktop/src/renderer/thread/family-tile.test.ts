import assert from 'node:assert/strict';
import test from 'node:test';
import { familyTile } from './family-tile.ts';

// Claim: Google and Grok each name their own tile. Grok's letter carries a superscript x.
test('Google and Grok tiles have their own names and Grok has a superscript', () => {
  assert.deepEqual(familyTile('google'), { letter: 'G', superscript: null, name: 'Google' });
  assert.deepEqual(familyTile('xai'), { letter: 'G', superscript: 'x', name: 'Grok' });
  assert.equal(familyTile('openai').name, null);
});
