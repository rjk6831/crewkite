import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectSource } from './source.ts';

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

test('a tracked text file past 64 MiB is read and hashed, so it is dirty only when its bytes changed', () => {
  const root = mkdtempSync(join(tmpdir(), 'source-scale-'));
  try {
    git(root, 'init', '-q');
    // One byte past the old 64 MiB bound, as lines of text.
    const line = Buffer.from(`${'x'.repeat(63)}\n`);
    const size = 64 * 1024 * 1024 + 1;
    const content = Buffer.alloc(size);
    for (let at = 0; at < size; at += line.length) line.copy(content, at);
    writeFileSync(join(root, 'large.txt'), content);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'fixture');
    const rows = [
      { name: 'unchanged', last: content.at(-1) as number, dirty: 0 },
      { name: 'last byte edited', last: 0x79, dirty: 1 },
    ];
    for (const row of rows) {
      const fd = openSync(join(root, 'large.txt'), 'r+');
      writeSync(fd, Buffer.from([row.last]), 0, 1, size - 1);
      closeSync(fd);
      assert.equal(inspectSource('prj_fixture', root).dirtyCount, row.dirty, row.name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
