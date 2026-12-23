import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setMode } from '../../testkit/src/program.ts';
import { assertMode } from './path-mode.ts';
import { replaceFile } from './whole-file.ts';

test('a file is replaced whole or left as it was, and never through a link', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'ck-whole-file-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const at = (name: string) => join(folder, name);

  replaceFile(at('new.json'), 'one');
  assert.equal(readFileSync(at('new.json'), 'utf8'), 'one');
  assertMode(at('new.json'), 0o600);

  writeFileSync(at('shared.json'), 'old', { mode: 0o644 });
  chmodSync(at('shared.json'), 0o644);
  // A reader that already holds the old file keeps reading it whole: the new text arrives as a
  // new file under the same name, never as a write into the old one.
  // Windows gives the name to no new file while the old one is open, so there none is held.
  const holds = process.platform !== 'win32';
  const held = holds ? openSync(at('shared.json'), 'r') : null;
  const before = statSync(at('shared.json')).ino;
  const mask = process.umask(0o077);
  try {
    replaceFile(at('shared.json'), 'two');
  } finally {
    process.umask(mask);
  }
  if (held !== null) {
    assert.equal(readFileSync(held, 'utf8'), 'old');
    closeSync(held);
  }
  assert.notEqual(statSync(at('shared.json')).ino, before);
  assert.equal(readFileSync(at('shared.json'), 'utf8'), 'two');
  assertMode(at('shared.json'), 0o644);

  writeFileSync(at('keep.txt'), 'keep');
  symlinkSync(at('keep.txt'), at('link.json'));
  symlinkSync(at('nowhere.txt'), at('dangling.json'));
  linkSync(at('keep.txt'), at('hard.json'));
  mkdirSync(at('folder.json'));
  writeFileSync(at('locked.json'), 'locked');
  setMode(at('locked.json'), 0o400);
  // An administrator, as on a build machine, writes to a file that refuses everyone.
  let locked = true;
  try {
    closeSync(openSync(at('locked.json'), 'r+'));
    locked = false;
  } catch {}
  for (const name of [
    'link.json',
    'dangling.json',
    'hard.json',
    'folder.json',
    ...(locked ? ['locked.json'] : []),
    join('missing', 'x.json'),
  ])
    assert.throws(() => replaceFile(at(name), 'no'), name);
  assert.equal(readFileSync(at('keep.txt'), 'utf8'), 'keep');
  assert.equal(readFileSync(at('locked.json'), 'utf8'), 'locked');
  // A refusal and a success both leave no file of the write's own behind.
  assert.deepEqual(
    readdirSync(folder).filter((name) => name.endsWith('.tmp')),
    [],
  );
  assert.equal(readdirSync(folder).includes('nowhere.txt'), false);
});
