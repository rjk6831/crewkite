import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RuntimeSandbox } from './sandbox.ts';
import { missing as missingTools } from './sandbox-test-support.ts';

const missing = process.platform === 'linux' ? missingTools : 'only Linux needs the helpers';

const runs = (pid: number) => {
  try {
    // A process that ended and was not collected yet has no words left.
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8') !== '';
  } catch {
    return false;
  }
};

test('the helpers of a controller that was killed end with the next one, and nothing else does', {
  skip: missing,
  timeout: 60_000,
}, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-bridge-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const noted = join(home, 'sandbox-bridges.json');
  const controller = spawn(process.execPath, [
    '--input-type=module',
    '--eval',
    `import { RuntimeSandbox } from ${JSON.stringify(new URL('./sandbox.ts', import.meta.url).href)};
     const sandbox = new RuntimeSandbox({ home: ${JSON.stringify(home)} });
     console.log(await sandbox.problem());
     setInterval(() => {}, 1000);`,
  ]);
  t.after(() => controller.kill('SIGKILL'));
  const [said] = await once(controller.stdout, 'data');
  assert.equal(String(said).trim(), 'null');
  const helpers = JSON.parse(readFileSync(noted, 'utf8')) as { pid: number; listens: string }[];
  assert.ok(helpers.length > 0);
  const gone = once(controller, 'exit');
  controller.kill('SIGKILL');
  await gone;
  assert.ok(helpers.every(({ pid }) => runs(pid)));

  // A number that another program has by now is left alone.
  const other = spawn('/bin/sleep', ['60']);
  t.after(() => other.kill());
  const [first] = helpers;
  writeFileSync(noted, JSON.stringify([...helpers, { ...first, pid: other.pid }]));
  const sandbox = new RuntimeSandbox({ home });
  t.after(() => sandbox.close());
  while (helpers.some(({ pid }) => runs(pid))) await new Promise((done) => setTimeout(done, 20));
  assert.ok(runs(other.pid ?? 0));
  assert.ok(!existsSync(noted));
});
