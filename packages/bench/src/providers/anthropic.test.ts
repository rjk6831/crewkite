import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { runDirectClient } from './anthropic.ts';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'direct-test-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const executable = join(directory, programName('client.cjs'));
  writeProgram(
    executable,
    `#!/usr/bin/env node
if (process.argv[2]==='auth') {
  console.log(JSON.stringify({authMethod:'claude.ai',loggedIn:true}));
  process.exit(0);
}
const { output, code } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
process.stdout.write(output === 'oversize' ? Buffer.alloc(17 * 1024 * 1024) : output);
process.exitCode = code;
`,
    0o700,
  );
  return {
    directory,
    executable,
    ceiling: directory,
    selection: { family: 'anthropic', model: 'model-a', effort: 'high' } as const,
    timeoutMs: 10_000,
  };
}

test('only a complete successful result and a clean exit finish the task', async (t) => {
  const options = fixture(t);
  const success = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 123,
    usage: { input_tokens: 21, output_tokens: 13 },
  };
  for (const [output, code, kind] of [
    ['oversize', 0, 'protocol'],
    ['bad json', 0, 'protocol'],
    [JSON.stringify({ ...success, duration_ms: -1 }), 0, 'protocol'],
    [JSON.stringify({ ...success, usage: {} }), 0, 'protocol'],
    [JSON.stringify({ ...success, is_error: true }), 0, 'client-exit'],
    [JSON.stringify({ ...success, subtype: 'unknown' }), 0, 'client-exit'],
    [JSON.stringify(success), 1, 'client-exit'],
  ] as const) {
    const result = await runDirectClient({ ...options, text: JSON.stringify({ output, code }) });
    assert.equal(result.state, 'failed');
    assert.equal(result.failure?.kind, kind);
    assert.equal(result.tokensIn, kind === 'client-exit' ? 21 : null);
  }
});

test('a missing client, timeout and cancellation each report why the task stopped', async (t) => {
  const options = { ...fixture(t), text: JSON.stringify({ output: '', code: 0 }) };
  const missing = await runDirectClient({
    ...options,
    executable: join(options.directory, 'missing'),
  });
  assert.equal(missing.failure?.kind, 'client-missing');
  const before = process.listenerCount('exit');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = runDirectClient(options);
  t.mock.timers.tick(options.timeoutMs);
  assert.equal((await late).state, 'timed-out');
  const controller = new AbortController();
  const cancelled = runDirectClient({ ...options, signal: controller.signal });
  controller.abort();
  assert.equal((await cancelled).failure?.kind, 'stopped');
  assert.equal(process.listenerCount('exit'), before);
});

test('a direct prompt never reaches an API key or a signed-out client', async (t) => {
  const options = fixture(t);
  for (const status of [
    { authMethod: 'api_key' },
    { authMethod: 'claude.ai', loggedIn: false },
    { authMethod: 'none' },
    {},
  ]) {
    writeProgram(
      options.executable,
      `#!/usr/bin/env node
if (process.argv[2] !== 'auth' || process.argv[3] !== 'status') require('node:fs').writeFileSync('sent','yes');
console.log(JSON.stringify(${JSON.stringify(status)}));
`,
    );
    const result = await runDirectClient({ ...options, text: 'Fix the total.' });
    assert.equal(result.failure?.kind, 'subscription-required');
    assert.equal(existsSync(join(options.directory, 'sent')), false);
  }
});
