import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { xaiAuthMethod, xaiConnectFailure } from './profile.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./connect-fixture.json', import.meta.url), 'utf8'),
) as {
  signedOut: {
    initialize: { authMethods: { id: string }[] };
    sessionNewError: { code: number; message: string };
  };
  signedIn: {
    initialize: { authMethods: { id: string }[]; defaultAuthMethodId: string };
    sessionNew: { models: { availableModels: { modelId: string }[] } };
  };
};

test('grok 1.0.106 lists grok.com, and a session error keeps its message', () => {
  const signedOut = fixture.signedOut.initialize.authMethods.map((method) => method.id);
  assert.deepEqual(signedOut, ['grok.com']);
  assert.equal(xaiAuthMethod(signedOut), 'grok.com');
  assert.equal(xaiAuthMethod(['xai.api_key']), null);
  const error = fixture.signedOut.sessionNewError;
  assert.match(
    xaiConnectFailure({
      step: 'session/new',
      rpcCode: error.code,
      rpcMessage: error.message,
    }),
    /failed at session\/new: Authentication required \(-32000\)/,
  );
  const signedIn = fixture.signedIn.initialize.authMethods.map((method) => method.id);
  assert.equal(xaiAuthMethod(signedIn), fixture.signedIn.initialize.defaultAuthMethodId);
  assert.deepEqual(
    fixture.signedIn.sessionNew.models.availableModels.map((model) => model.modelId),
    ['grok-4.6', 'grok-4.5'],
  );
});
