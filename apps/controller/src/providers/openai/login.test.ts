import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { openAiApiLoginLine } from './login.ts';

// Claim: the OpenAI sign-in block works in a terminal with no key variable set. The client reads
// the key only from stdin, so the block asks for it, pipes it into the connection's own profile,
// and leaves the key neither in the client's environment nor in the shell that ran it.
test('the OpenAI sign-in block for PowerShell pipes the typed key and leaves no key behind', {
  skip: process.platform !== 'win32' && 'PowerShell runs this block on Windows',
}, (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'crewkite-login-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeProgram(
    join(bin, programName('codex')),
    `#!/usr/bin/env node
let typed = '';
process.stdin.on('data', (part) => { typed += part; }).on('end', () => {
  const kept = Object.values(process.env).filter((value) => value.includes('test-key')).length;
  console.log(JSON.stringify([process.env.CODEX_HOME, process.argv.slice(2), typed.trim(), kept]));
});
`,
  );
  const home = join(root, "o'neil");
  const block = openAiApiLoginLine({ HOME: home }, 'api-1');
  // Read-Host takes a secret only from a console, so this stands in for the person typing.
  const typing =
    'function Read-Host { ConvertTo-SecureString test-key -AsPlainText -Force }\n$env:CODEX_HOME = "mine"';
  const run = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', `${typing}\n${block}\n"after=$key$entered"`],
    {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin};${process.env.PATH}` },
      timeout: 30_000,
    },
  );
  assert.equal(run.status, 0, run.stderr);
  const [seen, after] = run.stdout.trim().split(/\r?\n/);
  assert.deepEqual(JSON.parse(seen), [
    join(home, '.crewkite/providers/openai/codex-profiles/api-1'),
    ['login', '--with-api-key'],
    'test-key',
    0,
  ]);
  assert.equal(after, 'after=');
});

test('the OpenAI sign-in block pipes the typed key to the client and leaves no key behind', {
  skip: process.platform === 'win32' && 'bash runs this block on macOS and Linux',
}, (t) => {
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
