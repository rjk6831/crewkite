import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { openAiApiLoginLine } from './login.ts';

// Claim: the OpenAI sign-in block works in a terminal with no key variable set. The client reads
// the key only from stdin, so the block asks for it, pipes it into the connection's own profile,
// and leaves the key neither in the client's environment nor in the shell that ran it.
test('the OpenAI sign-in block pipes the typed key to the client and leaves no key behind', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-login-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeProgram(
    join(bin, programName('codex')),
    '#!/bin/sh\nprintf \'home=%s\\nargs=%s\\nstdin=%s\\nenv=%s\\n\' "$CODEX_HOME" "$*" "$(cat)" "$(env | grep -c crewkite_key)"\n',
  );
  const home = join(root, "o'neil");
  const block = openAiApiLoginLine({ HOME: home }, 'api-1');
  const run = spawnSync('bash', ['-c', `${block}\necho "after=\${crewkite_key-unset}"`], {
    input: 'test-key\n',
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    run.stdout,
    [
      `home=${home}/.crewkite/providers/openai/codex-profiles/api-1`,
      'args=login --with-api-key',
      'stdin=test-key',
      'env=0',
      'after=unset',
      '',
    ].join('\n'),
  );
});
