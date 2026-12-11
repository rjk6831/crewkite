import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideModel } from './models.ts';

const listed = ['grok-4.7', 'grok-4.6-fast'];

// Claim: with credit spending off, only the ids the client listed run. Anything else,
// including an unknown id and Auto, is refused before launch. With the switch on, it may run.
test('the allowlist matches the client list and refuses the rest until credit spending is on', () => {
  for (const id of listed) {
    const decision = decideModel(id, false, listed);
    assert.equal(decision.allowed, true, id);
    assert.equal(decision.allowed && decision.credit, false, id);
  }
  for (const id of ['grok-3', 'auto', 'other-vendor']) {
    const refused = decideModel(id, false, listed);
    assert.equal(refused.allowed, false, id);
    if (!refused.allowed) assert.match(refused.message, /Allow credit spending/);
    const allowed = decideModel(id, true, listed);
    assert.equal(allowed.allowed, true, id);
    assert.equal(allowed.allowed && allowed.credit, true, id);
  }
});
