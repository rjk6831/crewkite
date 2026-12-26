import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  fileInScratch,
  outsidePaths,
  readOnlyCommand,
  scratchCommand,
} from './read-only-command.ts';

// The commands an OpenAI read-only turn ran on a memory file outside the copy (H11), with the
// client's folder name swapped for a neutral one. providers/openai/chat.test.ts keeps the exact path.
const MEMORY = '/Users/raykraft/.agent/memories/MEMORY.md';

test('a read-only command runs without a question only when every path stays in the copy', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, 'scratch');
  const outside = join(root, 'outside');
  mkdirSync(join(scratch, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(scratch, 'src', 'app.ts'), 'x\n');
  writeFileSync(join(outside, 'secret.txt'), 'x\n');
  // A link inside the copy that leads out of it, at the root and in a folder.
  symlinkSync(join(outside, 'secret.txt'), join(scratch, 'leak.txt'));
  symlinkSync(outside, join(scratch, 'src', 'out'));
  writeFileSync(join(scratch, '--pre=run'), 'x\n');
  // The Windows path has backslashes, which only quotes carry through a shell.
  const inside = join(scratch, 'src', 'app.ts');
  const absolute = process.platform === 'win32' ? `'${inside}'` : inside;
  const rows: [string, Record<string, string>, boolean][] = [
    ['inside, relative', { command: "rg -n 'x' src/app.ts" }, true],
    ['inside, absolute', { command: `sed -n '1,2p' ${absolute}` }, true],
    ['inside, from a folder', { command: 'cat app.ts', cwd: join(scratch, 'src') }, true],
    ['the memory file', { command: `rg -n 'x' ${MEMORY}` }, false],
    ['the memory file through sed', { command: `sed -n '46,51p' ${MEMORY}` }, false],
    ['the memory file in a shell', { command: `/bin/zsh -lc "sed -n '46,51p' ${MEMORY}"` }, false],
    ['home', { command: 'cat ~/.zshrc' }, false],
    ['home in quotes', { command: 'cat "~/.zshrc"' }, false],
    ['up and out', { command: 'cat ../outside/secret.txt' }, false],
    [
      'up from a folder',
      { command: 'cat ../../outside/secret.txt', cwd: join(scratch, 'src') },
      false,
    ],
    ['a link out of the copy', { command: 'cat leak.txt' }, false],
    ['a linked folder', { command: 'cat src/out/secret.txt' }, false],
    [
      'a link reached from a folder',
      { command: 'cat out/secret.txt', cwd: join(scratch, 'src') },
      false,
    ],
    ['a flag that carries a path', { command: `rg --ignore-file=${MEMORY} x src` }, false],
    ['rg following links', { command: 'rg -L x .' }, false],
    ['rg following links, joined flags', { command: 'rg -nL x .' }, false],
    ['grep following links', { command: 'grep -R x .' }, false],
    ['find following links', { command: 'find -L . -name x' }, false],
    ['ls following links', { command: 'ls -RL .' }, false],
    ['find following links, joined flags', { command: 'find -EL . -name x' }, false],
    ['grep following links, flag cut short', { command: 'grep --dereference-r x .' }, false],
    ['a list of paths from a file', { command: 'wc --files0-from=src/app.ts' }, false],
    ['a list cut short', { command: 'wc --files0=src/app.ts' }, false],
    ['rg on packed files', { command: 'rg -nz x .' }, false],
    ['git writing a file, flag cut short', { command: 'git diff --outp=src/app.ts' }, false],
    ['git treating files as text', { command: 'git diff --text' }, true],
    ['sed with a second script', { command: "sed -n 1p -e '1p' src/app.ts" }, false],
    ['sed with a script file', { command: 'sed -n 1p -f src/app.ts src/app.ts' }, false],
    ['sed in place', { command: 'sed -n 1p -i src/app.ts' }, false],
    ['a shell in the copy', { command: "./bash -c 'ls'" }, false],
    ['a shell in the copy, absolute', { command: `${join(scratch, 'bash')} -c 'ls'` }, false],
    ['the shell of the machine', { command: "/bin/bash -lc 'ls src'" }, true],
    ['a folder outside', { command: 'ls', cwd: outside }, false],
    // A line runs without a question when each of its commands would.
    ['commands joined', { command: 'rg -n x src | head -5 && ls; wc -l src/app.ts' }, true],
    ['one of them writes', { command: 'rg -n x src | tee out.txt' }, false],
    ['one of them outside', { command: `ls && cat ${MEMORY}` }, false],
    ['left in the background', { command: 'ls & cat src/app.ts' }, false],
    ['errors dropped', { command: 'grep -rn x src 2>/dev/null' }, true],
    ['a file written', { command: 'cat src/app.ts > src/new.ts' }, false],
    ['a pattern in the script of a shell', { command: 'bash -c "ls "*' }, false],
    ['a comment', { command: "ls # don't\ncat leak.txt '" }, false],
    ['a program by its zsh path', { command: 'rg x =ls' }, false],
    // The shell replaces a pattern with names, so it counts as each of them.
    ['a pattern', { command: 'wc -l src/*.ts' }, true],
    ['a pattern that fits a link', { command: 'cat le*' }, false],
    ['a pattern through folders', { command: 'cat s*/app.ts' }, true],
    ['a pattern through a linked folder', { command: 'cat src/*/secret.txt' }, false],
    ['a pattern that fits a flag', { command: 'rg x *' }, false],
    ['a pattern in quotes', { command: "find . -name '*.ts'" }, true],
    // The text a search looks for names no path. A word after a flag that names the text does.
    ['a route', { command: 'rg -n "/api/users" src' }, true],
    ['a route after a flag', { command: "rg -g '*.ts' '/api/users' src" }, true],
    ['a file after a route', { command: `rg '/api/users' ${MEMORY}` }, false],
    ['a file after the text flag', { command: `rg -e x ${MEMORY}` }, false],
    ['a file after a count', { command: `grep -C 3 ${MEMORY}` }, false],
    ['lines by their text', { command: "sed -n '/^function x/,/^}/p' src/app.ts" }, true],
    ['sed reading a file', { command: `sed -n '/x/r ${MEMORY}' src/app.ts` }, false],
  ];
  for (const [name, input, allowed] of rows)
    assert.equal(readOnlyCommand(input, scratch), allowed, name);

  // A turn that runs commands without a question is checked for every path it names.
  assert.deepEqual(outsidePaths({ command: `rg -n 'x' ${MEMORY}` }, scratch), [MEMORY]);
  assert.deepEqual(
    outsidePaths({ command: `/bin/zsh -lc "sed -n '46,51p' ${MEMORY} | head -3"` }, scratch),
    [MEMORY],
  );
  assert.deepEqual(outsidePaths({ command: 'cat src/out/secret.txt' }, scratch), [
    'src/out/secret.txt',
  ]);
  assert.deepEqual(outsidePaths({ command: 'cat "$HOME/notes"' }, scratch), ['$HOME/notes']);
  assert.deepEqual(outsidePaths({ command: 'ls', cwd: outside }, scratch), [outside]);
  assert.deepEqual(
    outsidePaths({ command: "/bin/zsh -lc 'rg --files src && sed -n 1,5p src/app.ts'" }, scratch),
    [],
  );
  // A review that searches for a route goes on. One that opens the same path stops.
  assert.deepEqual(outsidePaths({ command: `/bin/zsh -lc 'rg "/etc/x" src'` }, scratch), []);
  assert.deepEqual(outsidePaths({ command: `/bin/zsh -lc 'cat "/etc/x"'` }, scratch), ['/etc/x']);
  assert.deepEqual(outsidePaths({ command: "ls; bash -c 'cat /etc/x'" }, scratch), ['/etc/x']);
});

// Claim: a review that leaves .git out of a search goes on, and one that opens a path stops.
test('a search that only keeps .git out names no path outside the copy', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, 'scratch');
  mkdirSync(join(scratch, '!deep'), { recursive: true });
  mkdirSync(join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(scratch, '!deep', '.git'));
  const outside = (command: string) => outsidePaths({ command }, scratch);
  for (const command of [
    String.raw`rg -n x . -g '!\.git/**'`,
    String.raw`/bin/zsh -lc "rg --files --hidden -g '!\.git/**' | head"`,
    "rg -n x . --glob='!**/.git/**' -g'!**/.git'",
    "grep -rn x . --exclude='.git/*' --exclude-dir=.git",
    "find . -not -path './.git/*' -name '*.ts'",
    'find . -path ./.git -prune -o -print',
    // Lines CrewKite does not read word for word.
    "find . -type f ! -path '*/.git/*' -print",
    String.raw`rg -n "x$" . -g '!\.git/**' --iglob='!**/.git/**'`,
  ])
    assert.deepEqual(outside(command), [], command);

  for (const [command, path] of [
    ["rg -n x . -g '**/.git/**'", '**/.git/**'],
    ["rg -n x '!src/.git/config' .git/config", '.git/config'],
    ["rg -n x . -g '!**/.git/**' /etc/x", '/etc/x'],
    ["cat -g '!**/.git/x'", '!**/.git/x'],
    ["rg x -f -g '!deep/.git'", '!deep/.git'],
    ["find . -path '../.git/*'", '../.git/*'],
    ["find . -path '/etc/.git/*'", '/etc/.git/*'],
    ['find . ! -path ./.git/*', './.git/*'],
    ['find . -path ./.git/*', './.git/*'],
    ['find ./.git -path x', './.git'],
    ['rg x -g "!$HOME/.git/x"', '!$HOME/.git/x'],
  ])
    assert.ok(outside(command).includes(path), command);
});

test('a search asks when an ignore file it would read on its own links out of the copy', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, 'scratch');
  const deep = join(scratch, 'src', 'deep');
  mkdirSync(deep, { recursive: true });
  mkdirSync(join(scratch, 'docs'));
  for (const file of ['docs/x.md', 'src/app.ts', 'src/deep/a.ts', '.gitignore', 'src/rules'])
    writeFileSync(join(scratch, file), 'x\n');
  writeFileSync(join(root, 'secret'), 'x\n');
  const allowed = (command: string, cwd = scratch) => {
    const input = { command, cwd };
    assert.equal(readOnlyCommand(input, scratch), scratchCommand(input, scratch), command);
    return readOnlyCommand(input, scratch);
  };
  const everywhere = ['rg x', 'rg --files', 'rg -n x | head -5', 'rg --no-heading -e x docs'];
  for (const command of everywhere) assert.equal(allowed(command), true, command);
  // These print the ignore files, the ones above the copy included.
  for (const command of ['rg --debug x', 'rg --trace x docs'])
    assert.equal(allowed(command), false, command);

  // A link that stays in the copy is a file like any other.
  symlinkSync('rules', join(scratch, 'src', '.ignore'));
  assert.equal(allowed('rg x src'), true);
  for (const name of ['.ignore', '.rgignore', '.gitignore']) {
    const link = join(deep, name);
    symlinkSync(join(root, 'secret'), link);
    // Each folder above was read a moment ago, and the new link still counts.
    for (const command of [...everywhere, 'rg x src', 'rg x docs src/deep', 'rg -g docs x'])
      assert.equal(allowed(command), false, `${command} with ${name}`);
    assert.equal(allowed('rg x', deep), false, name);
    // Nothing on these lines reads that folder.
    for (const command of ['rg x docs', 'rg x src/deep/a.ts', 'rg x missing', 'grep -rn x src'])
      assert.equal(allowed(command), true, `${command} with ${name}`);
    rmSync(link);
    assert.equal(allowed('rg x'), true, name);
  }
  // rg reads the ignore files above the folder it searches as well.
  symlinkSync(join(root, 'secret'), join(scratch, '.ignore'));
  assert.equal(allowed('rg x src/deep'), false);
  assert.equal(allowed('rg x', deep), false);
  rmSync(join(scratch, '.ignore'));
  // A `.git` can name an ignore file anywhere.
  mkdirSync(join(scratch, 'docs', '.git'));
  assert.equal(allowed('rg x docs'), false);
  assert.equal(allowed('rg x src'), true);
});

test('git counts as read-only only while the copy holds no repository of its own', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const folder = join(scratch, 'src', 'deep');
  mkdirSync(folder, { recursive: true });
  const allowed = (cwd: string) => {
    const input = { command: 'git status', cwd };
    assert.equal(readOnlyCommand(input, scratch), scratchCommand(input, scratch));
    return readOnlyCommand(input, scratch);
  };
  assert.equal(allowed(folder), true);

  // Git takes a folder with these three names for a repository, with no `.git` around it.
  mkdirSync(join(scratch, 'src', 'objects'));
  mkdirSync(join(scratch, 'src', 'refs'));
  assert.equal(allowed(folder), true);
  writeFileSync(join(scratch, 'src', 'HEAD'), 'ref: refs/heads/main\n');
  assert.equal(allowed(folder), false);
  assert.equal(allowed(join(scratch, 'src')), false);
  assert.equal(allowed(scratch), true, 'git never looks below its folder');

  writeFileSync(join(scratch, '.git'), 'gitdir: src\n');
  assert.equal(allowed(scratch), false);
});

test('a read-only turn on the wide sandbox runs only commands that stay in the copy', (t) => {
  if (process.platform === 'win32') return t.skip('These lines follow the rules of a Unix shell.');
  const root = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'scratch');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'app.ts'), 'x\n');
  symlinkSync(root, join(cwd, 'src', 'my link'));
  const rows: [string, boolean][] = [
    ['cat src/app.ts | head -3', true],
    [`/bin/zsh -lc "sed -n '1,5p' src/app.ts && ls *.json"`, true],
    ["rg 'a\\.b' src", true],
    ["rg -g '*.{ts,tsx}' x src", true],
    // Each of these comes out as `..` once the shell has read it.
    ['cat .\\./secret', false],
    ['cat .{./secret,x}', false],
    ['ls .?', false],
    ['ls src/.*', false],
    ["sed -n 1p -e '1p' src/app.ts", false],
    ['sed -n 1p \\-e 1p src/app.ts', false],
    ['file -f src/app.ts', false],
    ['tree -l', false],
    [`${join(cwd, 'bash')} -c 'ls'`, false],
    ['find . -name \\*.ts', true],
    ["rg 'x$' src", true],
    ["ls 'src/my link'", false],
    ['ls src/my*', false],
    ['diff src/app.ts src/app.ts', true],
    ['diff src src', false],
    ['>/dev/null', false],
  ];
  for (const [command, allowed] of rows)
    assert.equal(scratchCommand({ command, cwd }, cwd), allowed, command);
});

test('a path that goes up from a link counts as the file the disk opens', (t) => {
  if (process.platform === 'win32')
    return t.skip('Windows drops `..` before it looks at the disk.');
  const root = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A workspace package linked into the packages of an app, as pnpm leaves it. Its folder sits
  // higher in the copy than the link, so going up from it passes the top of the copy.
  const copy = join(root, 'copy');
  const app = join(copy, 'apps', 'web');
  mkdirSync(join(app, 'node_modules', '@acme'), { recursive: true });
  mkdirSync(join(copy, 'packages', 'ui'), { recursive: true });
  symlinkSync('../../../../packages/ui', join(app, 'node_modules', '@acme', 'ui'));
  writeFileSync(join(app, 'app.ts'), 'x\n');
  const up = 'apps/web/node_modules/@acme/ui/../../../../private.txt';
  const linked = join(app, 'node_modules', '@acme', 'ui');
  const rows: [command: string, cwd: string, allowed: boolean][] = [
    [`cat ${up}`, copy, false],
    [`cat ${copy}/${up}`, copy, false],
    [`rg --ignore-file=${up} x`, copy, false],
    ['cat ../../../private.txt', linked, false],
    ['cat private.txt', `${linked}/../../..`, false],
    ['ls apps/web/node_modules/@acme/ui/..', copy, false],
    ['cat apps/web/node_modules/@acme/ui/./../x', copy, false],
    // Up from a folder of its own, the text and the disk agree.
    ['cat ../web/app.ts', app, true],
    ['cat packages/ui/../../apps/web/app.ts', copy, true],
    ['ls apps/web/node_modules/@acme/ui', copy, true],
  ];
  for (const [command, cwd, allowed] of rows) {
    assert.equal(readOnlyCommand({ command, cwd }, copy), allowed, command);
    assert.equal(scratchCommand({ command, cwd }, copy), allowed, command);
  }
  // A turn that runs commands without a question stops on it.
  assert.deepEqual(outsidePaths({ command: `cat ${up}`, cwd: copy }, copy), [up]);
});

// The list holds every end that Grok's real client 1.0.120 dropped when it was asked to write there.
test('a file name that a client could trim counts as outside the copy', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ends = [
    ' ',
    '\t',
    '\n',
    '\v',
    '\f',
    '\r',
    '\u0085',
    '\u00a0',
    '\u202f',
    '\u3000',
    '\u2028',
  ];
  for (const end of [...ends, '\ufeff', '\u200b', '"', "'"])
    for (const path of ['/outside/a.ts', '../outside/a.ts', join(scratch, 'a.ts')]) {
      assert.equal(fileInScratch(scratch, end + path), false, JSON.stringify(end + path));
      assert.equal(fileInScratch(scratch, path + end), false, JSON.stringify(path + end));
    }
  for (const path of ['a.ts', 'a b.ts', "it's here/a.ts", join(scratch, 'a.ts')])
    assert.equal(fileInScratch(scratch, path), true, path);
  assert.equal(fileInScratch(scratch, '~/a.ts'), false);
});

test('no spelling of a flag or a name reaches a link out of the copy', (t) => {
  if (process.platform === 'win32') return t.skip('These lines follow the rules of a Unix shell.');
  const root = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'scratch');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  mkdirSync(join(cwd, 'tests'));
  for (const name of ['x', 'src/app.ts', 'tests/x']) writeFileSync(join(cwd, name), 'x\n');
  for (const name of ['leak', '-leak', 'a=b', 'src/x']) symlinkSync(root, join(cwd, name));
  // A flag of the whole set runs in Balanced and Glide as well, and the rest in read-only turns.
  const rows: [command: string, allowed: boolean, readOnlyTurnsOnly?: true][] = [
    // Flags joined after one that is a digit or a dot.
    ['grep -1R x src', false],
    ['grep -1 x src/app.ts', true],
    ['grep -1fleak x', false],
    ['rg -.L x src', false],
    ['rg -0L x src', false],
    ['rg -.n x src', true],
    ['rg -.fleak x', false],
    ['ls -1L src', false],
    ['ls -1 src', true],
    ['du -0L src', false, true],
    ['file -0fleak', false, true],
    // A name that starts like a flag, or that holds an equals sign.
    ['cat -- -leak', false],
    ['cat -- src/app.ts', true],
    ['grep -f -leak x', false],
    ['grep --file=-leak x', false],
    ['grep --file=a=b x', false],
    ['grep --file=src/app.ts x', true],
    // diff and file read through the links in a folder, whichever way it is named.
    ['diff --from-file=src x', false, true],
    ['diff --to-file src x', false, true],
    ['diff --from-file=src/app.ts x', true, true],
    ['diff s* t*', false, true],
    ['diff --from-file=s* x', false, true],
    ['file -m src x', false, true],
    ['file -bM src x', false, true],
    ['file --magic-file=src x', false, true],
    ['file --mime-type x', true, true],
    ['tree --info', false, true],
    ['tree -a src', true, true],
  ];
  for (const [command, allowed, readOnlyTurnsOnly] of rows) {
    assert.equal(scratchCommand({ command, cwd }, cwd), allowed, command);
    assert.equal(readOnlyCommand({ command, cwd }, cwd), allowed && !readOnlyTurnsOnly, command);
  }
});

test('a pattern counts as every name a shell can fit to it', (t) => {
  if (process.platform === 'win32') return t.skip('These lines follow the rules of a Unix shell.');
  const root = mkdtempSync(join(tmpdir(), 'crewkite-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'scratch');
  const outside = join(root, 'outside');
  for (const folder of ['deep', 'accent', 'sigma', 'names', 'bytes', '--file=deep'])
    mkdirSync(join(cwd, folder), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'key.txt'), 'x\n');
  for (const name of ['deep/in.txt', 'names/\u00e9.txt', 'names/a.txt', '--file=deep/leak'])
    writeFileSync(join(cwd, name), 'x\n');
  symlinkSync(outside, join(cwd, 'out'));
  symlinkSync(join(outside, 'key.txt'), join(cwd, 'deep', 'leak'));
  // An accent stored apart from its letter. zsh joins the two on macOS before it compares.
  symlinkSync(join(outside, 'key.txt'), join(cwd, 'accent', 'e\u0301-out'));
  // The small form of the last letter depends on what follows it.
  symlinkSync(join(outside, 'key.txt'), join(cwd, 'sigma', '\u039f\u03a3\u0391'));
  const rows: [command: string, allowed: boolean][] = [
    ['cat dee*/leak', false],
    ['cat dee*//leak', false],
    ['cat ./dee*/leak', false],
    ['cat dee*/./leak', false],
    ['cat dee*/././leak', false],
    ['cat d*/./l*', false],
    ["bash -c 'cat dee*/./leak'", false],
    ['cat o*/./key.txt', false],
    ['cat dee*/../out/key.txt', false],
    ['cat dee*/./in.txt', true],
    ["bash -c 'cat dee*//in.txt'", true],
    ["cat accent/'\u00e9'*", false],
    ['cat accent/*', false],
    ["cat sigma/'\u039f\u03a3'*", false],
    ["cat names/'\u00e9'*", true],
    ['cat names/*.txt', true],
    // The shell looks in the folder named `--file=deep`, and grep in `deep`.
    ['grep --file=deep/* x', false],
    ['grep -rn --include=*.txt x deep', true],
  ];
  // A name that is not UTF-8 cannot be written as text, so its path cannot be checked. The disk
  // of a Mac takes no such name.
  if (process.platform === 'linux') {
    const name = (before: string) => Buffer.concat([Buffer.from(before), Buffer.from([0xff])]);
    symlinkSync(join(outside, 'key.txt'), name(join(cwd, 'bytes', 'n')));
    mkdirSync(name(join(cwd, 'bytes', 'd')));
    rows.push(['cat bytes/n*', false], ['cat bytes/n?', false], ['cat bytes/d*/z', false]);
  }
  for (const [command, allowed] of rows) {
    assert.equal(readOnlyCommand({ command, cwd }, cwd), allowed, command);
    assert.equal(scratchCommand({ command, cwd }, cwd), allowed, command);
  }
});
