import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { chatScratchDirectory } from './scratch-folder.ts';
import { selection, standalone, textReply, turnReaches } from './thread-fixture.ts';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Each script notes the home and temporary folders it was given in that temporary folder. Its
// output stays exactly what the test expects.
const environment = [
  "import { writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  'const { HOME, TMPDIR } = process.env;',
  "writeFileSync(join(TMPDIR, 'seen.json'), JSON.stringify({ HOME, TMPDIR }));",
].join('\n');

// About 200 KiB of build log. A 4-byte character starts two bytes before the 64 KiB mark, so it
// straddles the first artifact frame. The log ends in a run of 4-byte characters and a short
// line, sized so the 12 KiB kept for the fix message and the 1,000 character tail both start
// inside a character.
const buildLog = [
  `${'x'.repeat(79)}\n`.repeat(819),
  'y'.repeat(14),
  '😀\n',
  `${'z'.repeat(79)}\n`.repeat(1700),
  '😀'.repeat(3500),
  '\nbuild failed: 12 errors.\n',
].join('');

// Claim: a thread runs test, lint and build checks as real processes, one after another. The
// failing build keeps its exit code, and its 200 KiB of output is saved whole: the artifact's hash
// matches the bytes the build wrote, across the 64 KiB frame a 4-byte character straddles. The
// tail a person reads has no colour codes, bell or carriage returns, redacts a token, and starts
// at a whole character, and so does the fix message. The saved output holds no token either. Each check gets HOME and TMPDIR in its own
// operation folder.
test('lint, test and build checks keep exit codes, whole output and a clean tail, each in its own folders', {
  timeout: 60000,
}, async (t) => {
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', createScriptedChatAdapter({ family: 'openai', turns: [textReply('Built.')] })],
    ]),
  });
  const { service, store, taskId, home, configure, artifacts } = thread;
  const done = turnReaches(store, 'done');
  thread.send('Build it.');
  await done;
  configure({
    crew: { name: 'Solo', members: [{ role: 'builder', selection }] },
    flightMode: 'glide',
    permissionPolicy: 'allow-all',
  });
  const scratch = realpathSync(chatScratchDirectory(home, taskId));
  const files = {
    'package.json': JSON.stringify({
      name: 'shop',
      private: true,
      scripts: { lint: 'node lint.mjs', test: 'node test.mjs' },
    }),
    // A linter that forces colour, rings the bell, redraws a progress line, links a file through
    // an escape sequence and prints a token it found.
    'lint.mjs': [
      environment,
      "process.stdout.write('checking 1/3\\rchecking 2/3\\rchecking 3/3\\n');",
      "process.stdout.write('\\u001b[33mwarning\\u001b[0m \\u0007unused import in \\u001b]8;;file:///src/a.mjs\\u0007src/a.mjs\\u001b]8;;\\u0007\\n');",
      "process.stdout.write('found API_KEY sk-fixture0123456789abcdef in .env.example\\n');",
      "process.stdout.write('lint: 3 files, 1 warning\\n');",
    ].join('\n'),
    'test.mjs': [environment, "console.log('✔ prices round to the cent (0.4 ms)');"].join('\n'),
    'build.mjs': [
      environment,
      `process.stdout.write(${JSON.stringify(buildLog)});`,
      'process.exitCode = 2;',
    ].join('\n'),
  };
  for (const [path, body] of Object.entries(files)) writeFileSync(join(scratch, path), body);
  configure({ checks: { refresh: true } });
  configure({ checks: { switch: { id: 'package.json:lint', enabled: true } } });
  configure({ checks: { switch: { id: 'package.json:test', enabled: true } } });
  configure({ checks: { add: 'node build.mjs' } });

  const result = await service.runCombinedChecks(taskId, scratch);
  assert.equal(result.outcome, 'failed');
  const runs = thread.read().thread.checks?.runs ?? [];
  assert.deepEqual(
    runs.map((run) => [run.command, run.status, run.exitCode, run.reason]),
    [
      ['npm run test', 'passed', 0, null],
      ['npm run lint', 'passed', 0, null],
      ['node build.mjs', 'failed', 2, 'Exit code 2.'],
    ],
  );
  const [tests, lint, build] = runs;
  // Line breaks stay. Escape sequences, the bell and carriage returns go.
  const control = /(?![\n\t])\p{Cc}/u;
  for (const run of runs) assert.doesNotMatch(run.tail, control, run.command);
  assert.match(
    lint.tail,
    /checking 1\/3\nchecking 2\/3\nchecking 3\/3\nwarning unused import in src\/a\.mjs\n/,
  );
  assert.match(
    lint.tail,
    /found API_KEY \[redacted\] in \.env\.example\nlint: 3 files, 1 warning$/,
  );
  // The saved copy of that output holds no token either, and keeps every other line as printed.
  assert(lint.stdout);
  const kept = artifacts.read(lint.stdout.hash).toString('utf8');
  assert.ok(kept.includes('checking 1/3\rchecking 2/3\rchecking 3/3\n'));
  assert.ok(kept.includes('\u001b[33mwarning\u001b[0m \u0007unused import'));
  assert.ok(kept.endsWith('found API_KEY [redacted] in .env.example\nlint: 3 files, 1 warning\n'));
  assert.match(tests.tail, /✔ prices round to the cent \(0\.4 ms\)$/);

  // The build's output is whole in its artifact, byte for byte.
  const written = Buffer.from(buildLog);
  assert.ok(written.length > 200 * 1024);
  assert.equal(written.subarray(65534, 65538).toString('utf8'), '😀');
  assert(build.stdout);
  assert.deepEqual([build.stdout.bytes, build.stdout.hash], [written.length, sha256(written)]);
  assert(artifacts.read(build.stdout.hash).equals(written));
  // The tail and the fix message start at a whole character, and none was made up.
  assert.equal(build.tail.length, 999);
  assert.match(build.tail, /^😀+\nbuild failed: 12 errors\.$/u);
  assert.ok(result.brief?.includes('build failed: 12 errors.'));
  assert.equal(result.brief?.includes('\ufffd'), false);
  assert.ok(result.brief?.isWellFormed());

  // Each check ran with HOME and TMPDIR in the folder of its own operation, and wrote nothing to
  // stderr.
  const operations = store.db
    .prepare('SELECT operation_id FROM task_operations WHERE task_id=?')
    .all(taskId)
    .map((row) => join(home, 'operations', (row as { operation_id: string }).operation_id));
  assert.equal(operations.length, 3);
  for (const folder of operations)
    assert.deepEqual(JSON.parse(readFileSync(join(folder, 'temporary/seen.json'), 'utf8')), {
      HOME: join(folder, 'environment'),
      TMPDIR: join(folder, 'temporary'),
    });
  assert.deepEqual(
    runs.map((run) => run.stderr?.bytes),
    [0, 0, 0],
  );
});
