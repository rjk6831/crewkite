import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { linkDependencies, placeHidden } from './workspace.ts';

test('a client cannot redirect grading writes through a link in its answer', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bench-grading-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  const source = join(root, 'source');
  mkdirSync(work);
  mkdirSync(join(source, 'node_modules'), { recursive: true });
  symlinkSync(source, join(work, 'tests'));
  symlinkSync(source, join(work, 'node_modules'));
  assert.throws(() => linkDependencies(source, work), /symbolic link/);
  assert.throws(() => placeHidden(source, 'HEAD', ['tests/check.ts'], work), /symbolic link/);
});
