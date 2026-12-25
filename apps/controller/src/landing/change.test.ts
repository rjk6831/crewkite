import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { changeDigest, readChange, sideText } from './change.ts';
import { git } from './landing-test-support.ts';

const posix = process.platform === 'win32' ? { skip: 'Windows has no file modes or links' } : {};

function project(t: TestContext, files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ck-change-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet', '--initial-branch=main', root);
  const put = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const [path, content] of Object.entries(files)) put(path, content);
  const commit = () => {
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'step');
    return git(root, 'rev-parse', 'HEAD');
  };
  return { root, put, commit };
}

test('lines that look like a patch are read as the lines they are', (t) => {
  const { root, put, commit } = project(t, { 'a.txt': '-- old\n' });
  const from = commit();
  const planted = [
    'diff --git a/x b/x',
    '@@ -0,0 +1,9 @@',
    '++ b/.github/workflows/x.yml',
    '\\ No',
  ];
  put('a.txt', `${planted.join('\n')}\n`);
  put('b.txt', 'last line without an end');
  const change = readChange(root, from, commit());
  assert.deepEqual(
    change.files.map(({ path, status, added, removed }) => [
      path,
      status,
      added.map(({ text }) => text),
      removed.map(({ text }) => text),
    ]),
    [
      ['a.txt', 'M', planted, ['-- old']],
      ['b.txt', 'A', ['last line without an end'], []],
    ],
  );
  assert.equal(change.lines, 6);
});

test('a line that goes is known by its number in the old file', (t) => {
  const { root, put, commit } = project(t, { 'a.txt': 'one\ntwo\nthree\nfour\n' });
  const from = commit();
  put('a.txt', 'zero\none\nthree\n');
  const [{ added, removed }] = readChange(root, from, commit()).files;
  assert.deepEqual(added, [{ number: 1, text: 'zero' }]);
  assert.deepEqual(removed, [
    { number: 2, text: 'two' },
    { number: 4, text: 'four' },
  ]);
});

test("the project's own attributes, filters and drivers have no say in how it is read", (t) => {
  const { root, put, commit } = project(t, { 'a.txt': 'one\n' });
  const from = commit();
  put('.gitattributes', '*.txt binary diff=quiet -diff\n');
  put('a.txt', 'two\n');
  const to = commit();
  git(root, 'config', 'diff.quiet.textconv', 'true');
  git(root, 'config', 'diff.external', '/bin/true');
  const [, file] = readChange(root, from, to).files;
  assert.deepEqual(
    [file.removed, file.added],
    [[{ number: 1, text: 'one' }], [{ number: 1, text: 'two' }]],
  );
});

test('links, modes, bytes that are not text and moved files are all seen', posix, (t) => {
  const { root, put, commit } = project(t, {
    'run.sh': 'true\n',
    'was.txt': 'text\n',
    'old name.txt': 'same\n',
    'z.txt': 'z\n',
  });
  const from = commit();
  chmodSync(join(root, 'run.sh'), 0o755);
  rmSync(join(root, 'was.txt'));
  symlinkSync('/etc/passwd', join(root, 'was.txt'));
  put('bytes.txt', Buffer.from([0xff, 0xfe, 0x0a]));
  put('nul.txt', 'a\0b\n');
  renameSync(join(root, 'old name.txt'), join(root, 'neu ü.txt'));
  put('z.txt', 'zz\n');
  const { files } = readChange(root, from, commit());
  const by = Object.fromEntries(files.map((file) => [file.path, file]));
  assert.equal(by['run.sh'].newMode, '100755');
  assert.deepEqual([by['was.txt'].status, by['was.txt'].newMode], ['T', '120000']);
  assert.equal(by['bytes.txt'].binary, true);
  assert.equal(by['nul.txt'].binary, true);
  assert.deepEqual([by['old name.txt'].status, by['neu ü.txt'].status], ['D', 'A']);
  // A link takes two entries of the patch, and the file after it still gets its own lines.
  assert.deepEqual(by['z.txt'].added, [{ number: 1, text: 'zz' }]);
});

test('two commits that do the same read the same, and one more line reads differently', (t) => {
  const { root, put, commit } = project(t, { 'a.txt': 'one\n', 'other.txt': 'x\n' });
  const from = commit();
  put('a.txt', 'two\n');
  const first = commit();
  git(root, 'reset', '--quiet', '--hard', from);
  put('other.txt', 'y\n');
  const moved = commit();
  put('a.txt', 'two\n');
  const second = commit();
  assert.equal(
    changeDigest(readChange(root, from, first)),
    changeDigest(readChange(root, moved, second)),
  );
  put('a.txt', 'two\nthree\n');
  assert.notEqual(
    changeDigest(readChange(root, moved, second)),
    changeDigest(readChange(root, moved, commit())),
  );
});

test('a side that is absent or not text reads as null', (t) => {
  const { root, put, commit } = project(t, { 'a.txt': 'one\n' });
  const from = commit();
  put('a.txt', Buffer.from([0xff]));
  const [file] = readChange(root, from, commit()).files;
  assert.equal(sideText(root, file.oldOid), 'one\n');
  assert.equal(sideText(root, file.newOid), null);
  assert.equal(sideText(root, '0'.repeat(40)), null);
});
