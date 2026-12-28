import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildManifest } from './release-evidence.mjs';

const hash = (text) => createHash('sha256').update(text).digest('hex');

test('the release manifest records the commit, versions, migrations, tests and artifact checksums', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'release-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('package.json', JSON.stringify({ name: 'crewkite', version: '0.1.0' }));
  write(
    'apps/controller/package.json',
    JSON.stringify({ name: '@crewkite/controller', version: '0.1.0' }),
  );
  write(
    'packages/contracts/package.json',
    JSON.stringify({ name: '@crewkite/contracts', version: '0.2.0' }),
  );
  write('pnpm-lock.yaml', 'lockfile\n');
  write('apps/controller/migrations/001-first.sql', 'create table a (id);');
  write('apps/controller/migrations/002-second.sql', 'create table b (id);');
  write('artifacts/CrewKite.zip', 'archive');
  const testOutput = [
    `✔ ${join(root, 'apps/controller/src/a.test.ts')} (12.5ms)`,
    `✔ ${join(root, 'scripts/b.test.mjs')} (3.1ms)`,
    'ℹ tests 3',
    'ℹ suites 0',
    'ℹ pass 2',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 1',
    'ℹ todo 0',
    'ℹ duration_ms 20.1',
  ].join('\n');

  const manifest = buildManifest({
    root,
    source: { commit: 'abc1234', clean: true },
    nodeVersion: 'v24.22.0',
    testOutput,
    artifactsDir: join(root, 'artifacts'),
    macos: { notarized: true },
  });

  assert.deepEqual(manifest, {
    format: 1,
    source: { commit: 'abc1234', clean: true },
    node: 'v24.22.0',
    packages: {
      crewkite: '0.1.0',
      '@crewkite/controller': '0.1.0',
      '@crewkite/contracts': '0.2.0',
    },
    lockfile: { path: 'pnpm-lock.yaml', sha256: hash('lockfile\n') },
    migrations: { count: 2, latest: '002-second.sql' },
    tests: {
      files: ['apps/controller/src/a.test.ts', 'scripts/b.test.mjs'],
      counts: { tests: 3, pass: 2, fail: 0, cancelled: 0, skipped: 1, todo: 0 },
    },
    artifacts: [{ name: 'CrewKite.zip', bytes: 7, sha256: hash('archive') }],
    macos: { notarized: true },
  });
});

function summary(t) {
  const root = mkdtempSync(join(tmpdir(), 'release example '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'crewkite', version: '1' }));
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  return (testOutput) => buildManifest({ root, testOutput }).tests;
}

test('the manifest lists each completed file once even if the spec report names only tests', (t) => {
  const read = summary(t);
  const log = [
    'Verification start: apps/only-started.test.ts :: still running',
    'Verification complete: apps/a.test.ts :: one (passed)',
    'Verification complete: apps/a.test.ts :: apps/a.test.ts (failed) test failed',
    'Verification complete: ./apps/a.test.ts :: ./apps/a.test.ts (failed)',
    'Verification complete: scripts/b.test.mjs :: scripts/b.test.mjs (passed)',
    '✔ scripts/b.test.mjs (3.1ms)',
    '✔ reads scripts/b.test.mjs (2ms)',
    '✔ scripts/title.test.mjs (1ms)',
    'ℹ tests 3',
    'ℹ pass 2',
    'ℹ fail 1',
  ].join('\r\n');
  assert.deepEqual(read(log), {
    files: ['apps/a.test.ts', 'scripts/b.test.mjs'],
    counts: { tests: 3, pass: 2, fail: 1 },
  });
});

test('a completed test inside an interrupted file does not finish the file', (t) => {
  const read = summary(t);
  const log = [
    'Verification start: apps/a.test.ts :: apps/a.test.ts',
    'Verification complete: apps/a.test.ts :: one (passed)',
    '✔ apps/a.test.ts (1ms)',
  ];
  assert.deepEqual(read(log.join('\n')).files, []);
});

test('paths outside the checkout stay out of published file lists', (t) => {
  const read = summary(t);
  const spec = [
    '✔ /elsewhere/project/scripts/example.test.mjs (1ms)',
    '✔ C:\\elsewhere\\apps\\private.test.ts (1ms)',
    '✔ reads scripts/title.test.mjs (1ms)',
    '✔ ./apps/valid.test.ts (1ms)',
  ].join('\n');
  assert.deepEqual(read(spec).files, ['apps/valid.test.ts']);
  const log = [
    'Verification complete: ../apps/outside.test.ts :: ../apps/outside.test.ts (passed)',
    'Verification complete: scripts\\valid.test.mjs :: scripts\\valid.test.mjs (passed)',
  ].join('\n');
  assert.deepEqual(read(log).files, ['scripts/valid.test.mjs']);
});

test('a second summary cannot replace the first run in a release receipt', (t) => {
  const read = summary(t);
  const failed = 'ℹ tests 8\nℹ pass 7\nℹ fail 1\n';
  const passed = 'ℹ tests 6\nℹ pass 6\nℹ fail 0\n';
  for (const text of [failed + passed, passed + failed]) {
    assert.throws(() => read(text), /one test run/);
  }
});
