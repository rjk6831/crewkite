import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { outsidePaths, readOnlyCommand, scratchCommand } from './read-only-command.ts';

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
  ];
  for (const [command, allowed] of rows)
    assert.equal(scratchCommand({ command, cwd }, cwd), allowed, command);
});
