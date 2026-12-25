import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addedProblem } from './checks.ts';
import { outsidePaths, readOnlyCommand } from './read-only-command.ts';

const windows = process.platform === 'win32';

test('Windows paths, shell places and variables count as outside the copy', {
  skip: windows ? false : 'reads Windows paths',
}, (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'read-only-windows-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, 'scratch');
  mkdirSync(join(scratch, 'src'), { recursive: true });
  writeFileSync(join(scratch, 'src', 'a.txt'), 'a\n');
  writeFileSync(join(root, 'secret.txt'), 's\n');
  const slashes = (path: string) => path.replaceAll('\\', '/');
  for (const [command, allowed] of [
    ['cat src/a.txt', true],
    [`cat ${slashes(join(scratch, 'src', 'a.txt'))}`, true],
    ["cat 'src\\a.txt'", true],
    [`cat ${slashes(join(root, 'secret.txt'))}`, false],
    ["cat '..\\secret.txt'", false],
    [`cat src/a.txt,${slashes(join(root, 'secret.txt'))}`, false],
    ['cat env:PATH', false],
    ['ls HKCU:/Software', false],
    ['cat %USERPROFILE%/x', false],
  ] as const)
    assert.equal(readOnlyCommand({ command }, scratch), allowed, command);
  for (const path of [
    join(root, 'secret.txt'),
    '..\\secret.txt',
    'C:secret.txt',
    '%USERPROFILE%\\x',
    'src\\..\\..\\secret.txt',
  ])
    assert.deepEqual(outsidePaths({ command: `type ${path}` }, scratch), [path]);
  assert.deepEqual(outsidePaths({ command: 'type src\\a.txt' }, scratch), []);
  for (const words of [
    ['tool', '..\\secret.txt'],
    ['tool', `--file=${join(root, 'secret.txt')}`],
    ['tool', 'C:secret.txt'],
    ['node.exe', '-e', '1'],
  ])
    assert.notEqual(addedProblem(words, scratch), null, words.join(' '));
  assert.equal(addedProblem(['tool', join(scratch, 'src', 'a.txt')], scratch), null);
});
