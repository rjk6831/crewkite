import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { newestStart } from './newest-base.ts';

/** A project at `start`, and commits made on top of it that its checkout does not have. */
function project(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ck-newest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const commit = (files: Record<string, string>, links: Record<string, string> = {}) => {
    for (const [path, value] of [...Object.entries(files), ...Object.entries(links)]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      rmSync(join(root, path), { force: true });
      if (path in links) symlinkSync(value, join(root, path));
      else writeFileSync(join(root, path), value);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'work');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  return {
    root,
    git,
    commit,
    /** Whether a run starts from a commit with `files` on top, while the checkout stays behind. */
    takes: (files: Record<string, string>, links?: Record<string, string>) => {
      const from = git('rev-parse', 'HEAD');
      const tip = commit(files, links);
      git('reset', '-q', '--hard', from);
      const start = newestStart(root, tip);
      assert.ok(start === null || start === tip);
      return start === tip;
    },
  };
}

test('a run starts from the newest commit unless this computer has work of its own', (t) => {
  const { root, git, commit, takes } = project(t);
  const start = commit({ 'src/a.ts': 'one' });
  assert.equal(newestStart(root, start), null, 'nothing is newer');
  assert.equal(takes({ 'src/a.ts': 'two' }), true);
  assert.equal(git('rev-parse', 'HEAD'), start, 'the checkout stays where it is');
  const tip = commit({ 'src/b.ts': 'theirs' });
  git('reset', '-q', '--hard', start);
  commit({ 'src/c.ts': 'mine' });
  assert.equal(newestStart(root, tip), null, 'a commit that only this computer has');
  git('reset', '-q', '--hard', tip);
  assert.equal(newestStart(root, start), null, 'the branch is behind this computer');
  git('checkout', '-q', '--orphan', 'other');
  commit({ 'src/d.ts': 'no shared start' });
  assert.throws(() => newestStart(root, tip));
});

test('a run stays at the project when what came in would run in a client or in Git', {
  skip: process.platform === 'win32' && 'the links need a POSIX system',
}, (t) => {
  const { commit, takes } = project(t);
  commit(
    { 'src/a.ts': 'one', 'tools/skills/ship.md': 'Ship it.', '.agents/plan.md': 'Plan.' },
    { '.claude/skills': '../tools/skills', '.codex': '.agents', '.gemini': '/etc' },
  );
  for (const path of [
    '.claude/settings.json',
    '.Claude/settings.json',
    '.mcp.json',
    'packages/web/.claude/settings.json',
    '.agents/plan.md',
    // A client reads this one through a link.
    'tools/skills/ship.md',
    'tools/skills/new/run.sh',
  ])
    assert.equal(takes({ [path]: 'changed' }), false, path);
  for (const path of ['src/a.ts', 'tools/other.sh', 'tools/skills.md', 'claude.md'])
    assert.equal(takes({ [path]: 'changed' }), true, path);
  assert.equal(takes({}, { '.grok': 'src' }), false, 'a new link is a setting of its own');
});

test('a link to nowhere or to the whole project leaves a run at the project', {
  skip: process.platform === 'win32' && 'the links need a POSIX system',
}, (t) => {
  for (const [target, starts] of [
    ['gone', false],
    ['..', true],
    ['.', false],
    ['src/', true],
  ] as const) {
    const { commit, takes } = project(t);
    commit({ 'src/a.ts': 'one', 'lib/b.ts': 'one' }, { '.claude': target });
    assert.equal(takes({ 'lib/b.ts': 'two' }), starts, target);
  }
});
