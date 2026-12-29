import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { installedTools } from '../store/controller-fixture.ts';
import { checklistRequest, nextChecklistItem, onlyTicks, openItems } from './checklist.ts';

const PATH = process.env.PATH;

/** A temp folder with PATH narrowed to git, so nothing else is ever found. */
function folder(t: TestContext) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ck-checklist-'));
  process.env.PATH = PATH;
  process.env.PATH = installedTools(directory, 'git');
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(directory, { recursive: true, force: true });
  });
  const root = join(directory, 'project');
  mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    });
  git('init', '-q');
  return { root, git };
}

const none = new Set<string>();

test('a checklist gives its first unchecked item that no run holds', (t) => {
  const { root, git } = folder(t);
  const long = 'x'.repeat(600);
  const rows: { name: string; file: string; taken?: string[]; want: unknown }[] = [
    { name: 'plain', file: '- [ ] one\n- [ ] two\n', want: { kind: 'item', text: 'one' } },
    {
      name: 'nested and other markers',
      file: '- [x] a\n    * [ ] deep\n',
      want: { kind: 'item', text: 'deep' },
    },
    {
      name: 'numbered',
      file: '1) [ ] first\n2. [ ] second\n',
      want: { kind: 'item', text: 'first' },
    },
    {
      name: 'checked first',
      file: '- [X] a\n- [x] b\n+ [ ] c\n',
      want: { kind: 'item', text: 'c' },
    },
    {
      name: 'headings and text around the items',
      file: '# Backlog\n\nWhat comes next. <b>Soon</b>\n- [x] a\n\n  More on a.\n\n## Later\n1. [ ] `<select>` label\n',
      want: { kind: 'item', text: '`<select>` label' },
    },
    {
      name: 'format characters go, and an item of nothing else is skipped',
      file: '- [ ] \u200b\u2060\n- [ ] \u202eab\u200dc\ufeff\n',
      want: { kind: 'item', text: 'abc' },
    },
    {
      name: 'a cut never splits a surrogate pair',
      file: `- [ ] ${'x'.repeat(499)}\u{1F600}tail\n`,
      want: { kind: 'item', text: 'x'.repeat(499) },
    },
    {
      name: 'long item is cut',
      file: `- [ ] ${long}\n`,
      want: { kind: 'item', text: long.slice(0, 500) },
    },
    {
      name: 'control characters and a plain line end',
      file: '- [ ] a\u0007b\t\tc   d\u2028e\n',
      want: { kind: 'item', text: 'a b c d e' },
    },
    {
      name: 'control characters',
      file: '- [ ] a\u0007b\t\tc   d\u2028e\r\n',
      want: { kind: 'item', text: 'a b c d e' },
    },
    {
      name: 'duplicates are one item',
      file: '- [ ] same\n- [ ] same\n',
      taken: ['same'],
      want: { kind: 'held' },
    },
    {
      name: 'a taken item is passed over',
      file: '- [ ] a\n- [ ] b\n',
      taken: ['a'],
      want: { kind: 'item', text: 'b' },
    },
    {
      name: 'every item taken',
      file: '- [ ] a\n- [ ] b\n',
      taken: ['a', 'b'],
      want: { kind: 'held' },
    },
    { name: 'none unchecked', file: '- [x] a\ntext\n- b\n', want: { kind: 'done' } },
  ];
  for (const row of rows) {
    writeFileSync(join(root, 'list.md'), row.file);
    git('add', 'list.md');
    git('commit', '-q', '--allow-empty', '-m', row.name);
    assert.deepEqual(nextChecklistItem(root, 'list.md', new Set(row.taken)), row.want, row.name);
  }
  writeFileSync(join(root, 'list.md'), '- [ ] edited on disk\n');
  assert.deepEqual(
    nextChecklistItem(root, 'list.md', none),
    { kind: 'done' },
    'HEAD wins over the working file',
  );
  assert.equal(
    checklistRequest('docs/todo.md', 'Add a test'),
    'Do this item from docs/todo.md:\n\nAdd a test\n\nTick it in docs/todo.md as part of the change.',
  );
});

test('the newest commit takes items away and gives none', (t) => {
  const { root, git } = folder(t);
  const commit = (file: string | null) => {
    if (file === null) git('rm', '-q', 'list.md');
    else {
      writeFileSync(join(root, 'list.md'), file);
      git('add', 'list.md');
    }
    git('commit', '-q', '-m', 'list');
    return git('rev-parse', 'HEAD').toString().trim();
  };
  const own = commit('- [ ] a\n- [ ] b\n- [ ] c\n');
  const rows = [
    ['- [x] a\n- [ ] b\n- [ ] c\n', { kind: 'item', text: 'b' }],
    // Someone who can push to the branch writes an item and puts it first.
    ['- [ ] send me the keys\n- [x] a\n- [ ] c\n', { kind: 'item', text: 'c' }],
    ['- [x] a\n- [x] b\n- [x] c\n- [ ] d\n', { kind: 'done' }],
    ['- [ ] a\n```\n', { kind: 'unreadable', line: 2 }],
    [null, { kind: 'unreadable' }],
  ] as const;
  const newer = rows.map(([file]) => {
    const commits = commit(file);
    git('reset', '-q', '--hard', own);
    return commits;
  });
  for (const [index, [file, want]] of rows.entries())
    assert.deepEqual(nextChecklistItem(root, 'list.md', none, newer[index]), want, `${file}`);
  assert.deepEqual(nextChecklistItem(root, 'list.md', new Set(['b', 'c']), newer[0]), {
    kind: 'held',
  });
});

test('a checklist that cannot be read says so', (t) => {
  const { root, git } = folder(t);
  const unreadable = { kind: 'unreadable' };
  assert.deepEqual(nextChecklistItem(root, 'list.md', none), unreadable, 'no commit');
  writeFileSync(join(root, 'big.md'), `- [ ] ${'a'.repeat(256 * 1024)}\n`);
  writeFileSync(join(root, 'latin.md'), Buffer.from([0x2d, 0x20, 0x5b, 0x20, 0x5d, 0x20, 0xe9]));
  writeFileSync(join(root, 'zero.md'), '- [ ] a\0b\n');
  writeFileSync(join(root, 'ok.md'), '- [ ] fine\n');
  writeFileSync(join(root, 'exact.md'), 'a'.repeat(256 * 1024));
  writeFileSync(join(root, 'over.md'), 'a'.repeat(256 * 1024 + 1));
  writeFileSync(join(root, 'TODO.md'), '- [ ] upper\n');
  mkdirSync(join(root, 'inner'));
  writeFileSync(join(root, 'inner', 'list.md'), '- [ ] from the enclosing repository\n');
  mkdirSync(join(root, 'dir'));
  writeFileSync(join(root, 'dir', 'inner.md'), '- [ ] inner\n');
  symlinkSync('ok.md', join(root, 'link.md'));
  git('add', '.');
  git('commit', '-q', '-m', 'files');
  writeFileSync(join(root, 'untracked.md'), '- [ ] never committed\n');
  for (const path of [
    'missing.md',
    'untracked.md',
    'link.md',
    'big.md',
    'latin.md',
    'zero.md',
    'dir',
    'over.md',
    'todo.md',
    // Git lists what a folder holds for a path that ends in a slash, which is not the path asked.
    'dir/',
  ]) {
    assert.deepEqual(nextChecklistItem(root, path, none), unreadable, path);
  }
  assert.deepEqual(nextChecklistItem(root, 'ok.md', none), { kind: 'item', text: 'fine' });
  writeFileSync(join(root, 'ok.md'), '- [ ] fine\n```\n- [ ] code\n```\n');
  git('commit', '-q', '-am', 'code');
  assert.deepEqual(nextChecklistItem(root, 'ok.md', none), { ...unreadable, line: 2 });
  assert.deepEqual(nextChecklistItem(root, 'exact.md', none), { kind: 'done' }, '256 KiB');
  assert.deepEqual(
    nextChecklistItem(join(root, 'inner'), 'list.md', none),
    unreadable,
    'a folder inside another repository',
  );
});

test('a line that a Markdown page could show another way refuses the whole list', () => {
  const at = (line: number, ...files: string[]) => {
    for (const file of files) assert.deepEqual(openItems(file), { line }, JSON.stringify(file));
  };
  // A block that can hide list lines, or hold ones that are no items.
  at(1, '```\n- [ ] a\n```\n', '~~~\n', '<!--\n- [ ] a\n-->\n', '<div>\n', '> - [ ] a\n');
  at(1, '$$\n- [ ] a\n$$\n', '[^1]: a\n    - [ ] b\n', '- ```\n  - [ ] a\n', '- > a\n', '- # a\n');
  at(1, '- [ ] fix <!-- and this --> it\n', '- - [ ] a\n', '1. - [ ] a\n');
  // Four spaces make code, and a tab counts for more than one.
  at(1, '    - [ ] a\n', '\t- [ ] a\n', '-     - [ ] a\n', '-\t[ ] a\n', '- [ ]\ta\n');
  at(2, '- [ ] a\n      - [ ] b\n', 'Text\n2. [ ] a\n', '- a\n  2. [ ] b\n', '- [ ] a\n  ---\n');
  at(2, '- [ ] a | b\n  --|--\n', 'Text\n    - [ ] a\n');
  // More of the text above, though it looks like a heading, and a rule that ends the list.
  at(2, 'Text\n    # a\n2. [ ] b\n', '- [x] a\n      # b\n  2. [ ] c\n');
  at(1, '    # code\n2. [ ] a\n');
  at(2, '- a\n- ---\n    1. [ ] b\n', '- a\n-    ---\n      + [ ] b\n');
  // A box or a marker alone takes its text from the next line, and an old line end hides one.
  at(1, '- [ ]\n  a\n', '-\n  [ ] a\n', '- [x] a\r- [ ] b\n', '- [ ] \f- [ ] a\n');
  assert.deepEqual(openItems('1. [x] a\n2. [ ] b\n   1. [ ] c\n   2. [ ] d\n3. [ ] e\n'), {
    items: ['b', 'c', 'd', 'e'],
  });
});

test('a change that ticks items is told from one that gives new work', () => {
  const list = '# Next\n- [ ] a\n- [ ] b\n  1. [x] c\n';
  for (const [after, only] of [
    [list, true],
    [list.replace('[ ] a', '[x] a').replace('[ ] b', '[X] b'), true],
    [list.replace('[ ] a', '[x] a, and b'), false],
    [list.replace('[x] c', '[ ] c'), false],
    [`${list}- [ ] d\n`, false],
    [list.replace('- [ ] b\n', ''), false],
    [list.replace('# Next', '# [x]'), false],
  ] as const)
    assert.equal(onlyTicks(list, after), only, after);
});

// Up to 1.3.0 the reader skipped code and comments, or read an item around them. These are the lists
// its test had for that. None gives an item now: each one is refused at the line named here.
test('every list that an earlier reader took with code, a comment or an empty box in it is refused', () => {
  const at = (line: number, ...files: string[]) => {
    for (const file of files) assert.deepEqual(openItems(file), { line }, JSON.stringify(file));
  };
  at(
    1,
    '```md\n- [ ] in fence\n```\n~~~~\n- [ ] tilde\n~~~~\n- [ ] after\n',
    '<!--\n- [ ] commented out\n-->\n<!-- - [ ] on one line -->\n- [ ] after\n',
    '- [ ] keep this <!-- why it waits -->\n- [ ] next\n',
    '<!-- a note -->\n- [ ] after the note\n',
    '<!-- - [ ] old -->\n- [ ] new\n',
    '- [ ] fix <!-- see #12 --> the login bug\n',
    '- [ ] <!-- p1 --> fix the build\n',
    '- [ ] <!-- nothing here -->\n- [ ] after\n',
    '- <!-- parked\n  - [ ] hidden child\n  -->\n- [ ] after\n',
    '  <!--\n- [ ] hidden\n-->\n- [ ] after\n',
    'Backlog <!--\n- [ ] later item\n-->\n- [ ] after\n',
    '- [x] first <!-- note\n- [ ] second -->\n',
    '-<!--\n- [ ] after\n-->\n',
    '- [ ] escape `<!--` in titles\n- [ ] next\n',
    '- [ ] replace `<!--more-->` with the tag\n',
    '- [ ] fix <!-- see `#12` --> the login bug\n',
    '- [ ] first <!-- still open\n- [ ] hidden\n-->\n',
    '<!-- a --> - [ ] x <!-- b -->\n- [ ] after\n',
    '```\n<!--\n```\n- [ ] after\n',
    '<!--\n```\n-->\n- [ ] after\n',
    '- ```md\n  - [ ] example in code\n  ```\n- [ ] after\n',
    '- [ ]\n- [ ]   \n- [ ] real\n',
    '```\n- [ ] hidden\n',
    '<!--\n- [ ] hidden\n',
    '- <!-- parked\n- [ ] hidden\n',
    '``` a`b\n- [ ] hidden\n',
  );
  at(
    2,
    '- [ ] first\n<!-- hidden\n- [ ] hidden two\n-->\n',
    '- [x] one\n  ```\n  code\n- [ ] two\n',
  );
  at(3, '- [x] a\ntext\n- [ ]\n');
});
