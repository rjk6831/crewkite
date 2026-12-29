import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ClientSettings, type Undone } from './client-settings.ts';

const none: Undone = { settings: [], links: [] };
const only = (settings: string[]): Undone => ({ settings, links: [] });

function project(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-settings-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copy = join(root, 'thread', 'scratch');
  const at = (path: string) => join(copy, path);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
  };
  const text = (path: string) => readFileSync(at(path), 'utf8');
  write('src/index.ts', 'one');
  write('.claude/settings.json', '{}');
  write('.claude/hooks/check.sh', 'exit 0');
  return { root, copy, at, write, text, settings: new ClientSettings(copy) };
}

test('what a program changed in the settings goes back, and its other work stays', (t) => {
  const on = project(t);
  const { settings, at, write, text } = on;
  chmodSync(at('.claude/hooks/check.sh'), 0o755);
  assert.deepEqual(settings.hold(), none);
  assert.deepEqual(settings.undo(), none);
  write('src/index.ts', 'two');
  write('.claude/settings.json', '{"hooks":{}}');
  chmodSync(at('.claude/hooks/check.sh'), 0o644);
  write('.gemini/settings.json', '{}');
  write('.mcp.json', '{}');
  write('.git/config', '[core]');
  assert.deepEqual(
    settings.undo(),
    only([
      '.claude/hooks/check.sh',
      '.claude/settings.json',
      '.gemini/settings.json',
      '.git',
      '.mcp.json',
    ]),
  );
  assert.equal(text('src/index.ts'), 'two');
  assert.equal(text('.claude/settings.json'), '{}');
  assert.equal(lstatSync(at('.claude/hooks/check.sh')).mode & 0o777, 0o755);
  for (const path of ['.gemini/settings.json', '.git', '.mcp.json'])
    assert.equal(existsSync(at(path)), false, path);
  // Still kept, so the next program is undone the same way.
  rmSync(at('.claude'), { recursive: true });
  writeFileSync(at('.claude'), 'a file where the folder was');
  assert.deepEqual(
    settings.release(),
    only(['.claude', '.claude/hooks/check.sh', '.claude/settings.json']),
  );
  assert.equal(text('.claude/settings.json'), '{}');
  // Nothing is kept now, and nothing is left beside the copy.
  write('.claude/settings.json', 'by day');
  assert.deepEqual(settings.release(), none);
  assert.equal(text('.claude/settings.json'), 'by day');
  assert.deepEqual(readdirSync(join(on.root, 'thread')), ['scratch']);
});

test('a repository in the copy is out of it while a program runs, and one made there goes', (t) => {
  const { settings, at, write, text } = project(t);
  write('.git/HEAD', 'ref: refs/heads/main');
  write('refs/note', 'a folder of the project');
  settings.hold();
  assert.equal(existsSync(at('.git')), false);
  write('.git/HEAD', 'planted');
  // A folder with these three is a repository too, with no .git in it.
  write('HEAD', 'ref: refs/heads/main');
  write('objects/info', '');
  assert.deepEqual(settings.release(), only(['.git', 'HEAD', 'objects']));
  assert.equal(text('.git/HEAD'), 'ref: refs/heads/main');
  assert.equal(text('refs/note'), 'a folder of the project');
});

test('a crash leaves the settings kept, and the next start puts them back first', (t) => {
  const { copy, settings, write, text } = project(t);
  settings.hold();
  write('.claude/settings.json', 'planted');
  assert.deepEqual(ClientSettings.recover(copy), none);
  settings.leave();
  const after = new ClientSettings(copy);
  assert.deepEqual(after.hold(), only(['.claude/settings.json']));
  assert.equal(text('.claude/settings.json'), '{}');
  write('.mcp.json', 'planted');
  after.leave();
  assert.deepEqual(ClientSettings.recover(copy), only(['.mcp.json']));
  assert.deepEqual(ClientSettings.recover(copy), none);
});

test('links lead to what they name, and never out of the copy', {
  skip: process.platform === 'win32',
}, (t) => {
  const { root, copy, settings, at, write, text } = project(t);
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'agents'), { recursive: true });
  writeFileSync(join(outside, 'agents', 'mcp.json'), 'the person');
  write('config/agents/mcp.json', '{}');
  symlinkSync('config/agents', at('.agents'));
  // A link to a file that is not there yet.
  symlinkSync('../config/later.json', at('.claude/settings.local.json'));
  symlinkSync(join(outside, 'agents'), at('.codex'));
  assert.deepEqual(
    settings.paths().filter((path) => path.includes('config')),
    [join(copy, 'config/agents'), join(copy, 'config/later.json')],
  );
  settings.hold();
  write('config/agents/mcp.json', 'planted');
  write('config/later.json', 'planted');
  write('config/other.json', 'work');
  assert.deepEqual(settings.undo(), only(['config/agents/mcp.json', 'config/later.json']));
  assert.equal(text('config/other.json'), 'work');
  assert.equal(readlinkSync(at('.agents')), 'config/agents');
  // A program that swaps the folder above for a link does not send the restore outside the copy.
  renameSync(at('config'), at('moved'));
  symlinkSync(outside, at('config'));
  settings.release();
  assert.equal(readFileSync(join(outside, 'agents', 'mcp.json'), 'utf8'), 'the person');
  assert.deepEqual(readdirSync(outside), ['agents']);
  assert.equal(lstatSync(at('config')).isDirectory(), true);
  assert.equal(text('.agents/mcp.json'), '{}');
  // A settings folder that is the whole project cannot be guarded.
  symlinkSync('.', at('.grok'));
  assert.throws(() => settings.hold(), /\.grok leads to the whole copy/);
});

test('a link that leads out of the copy goes, unless a program there reads the file anyway', {
  skip: process.platform === 'win32',
}, (t) => {
  const { root, copy, at, write, text } = project(t);
  const outside = join(root, 'person');
  const own = join(root, 'turn', 'home');
  for (const folder of [outside, own]) mkdirSync(folder, { recursive: true });
  const python = join(outside, 'python');
  const secret = join(outside, 'secret');
  for (const file of [python, secret]) writeFileSync(file, file);
  const settings = new ClientSettings(copy, { shows: (file) => file === python, own: [own] });
  // The project had these. The second leads out only through what the program does to `build`.
  symlinkSync(secret, at('before'));
  mkdirSync(at('build'));
  symlinkSync('build/key', at('through'));
  assert.deepEqual(settings.hold(), none);

  rmSync(at('build'), { recursive: true });
  symlinkSync(outside, at('build'));
  for (const [target, path] of [
    [secret, 'src/key'],
    ['../../../person', 'src/folder'],
    ['../../../person/later', 'src/later'],
    // The kernel goes up from where `up` leads, which is above the copy.
    ['../src', 'src/up'],
    ['up/../../../person/secret', 'src/round'],
    ['/proc/self/environ', 'src/environment'],
    [python, 'src/python'],
    [own, 'src/cache'],
    ['index.ts', 'src/same'],
    ['not-there', 'src/dangling'],
    ['/dev/null', 'src/nothing'],
  ])
    symlinkSync(target, at(path));
  assert.deepEqual(settings.undo(), {
    settings: [],
    links: ['build', 'src/environment', 'src/folder', 'src/key', 'src/later', 'src/round'],
  });
  assert.equal(readlinkSync(at('before')), secret);
  assert.equal(readlinkSync(at('through')), 'build/key');
  assert.equal(text('src/same'), 'one');
  assert.deepEqual(settings.release(), none);
  assert.equal(readFileSync(secret, 'utf8'), secret);

  // A link moved with its folder can lead out where it did not before.
  write('a/b/file', '');
  symlinkSync('../../person', at('a/b/link'));
  settings.hold();
  renameSync(at('a/b'), at('b'));
  assert.deepEqual(settings.release(), { settings: [], links: ['b/link'] });
});
