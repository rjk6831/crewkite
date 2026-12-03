import assert from 'node:assert/strict';
import test from 'node:test';
import { openAiApiLoginLine } from './login.ts';

// Claim: the OpenAI sign-in line works as printed. The client reads the key only from stdin, so
// the line pipes it from the person's own environment and never carries the key itself.
test('the OpenAI sign-in line pipes the key from the environment into the connection profile', () => {
  const line = openAiApiLoginLine({ HOME: "/Users/o'neil" }, 'api-1');
  assert.match(line, /^printenv OPENAI_API_KEY \| CODEX_HOME='.*' codex login --with-api-key$/);
  assert.match(line, /CODEX_HOME='\/Users\/o'\\''neil\/[^']*api-1'/);
});
