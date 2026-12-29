import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { DEFAULT_LANDING_POLICY, type LandingPolicy } from '@crewkite/contracts';
import { readChange } from './change.ts';
import { judgePush } from './judge.ts';
import { git } from './landing-test-support.ts';

// Each value is put together here, so no scanner reads this file as a leak.
const KEY = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');

function project(t: TestContext, files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ck-judge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet', '--initial-branch=main', root);
  const commit = (changed: Record<string, string | null>, message = 'feat: step') => {
    for (const [path, content] of Object.entries(changed)) {
      if (content === null) rmSync(join(root, path));
      else {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
      }
    }
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '--allow-empty', '-m', message);
    return git(root, 'rev-parse', 'HEAD');
  };
  const from = commit({ 'src/a.mjs': 'export const a = 1;\n', ...files });
  const judge = (
    policy: Partial<LandingPolicy> = {},
    commands: string[] = [],
    base: string = from,
  ) => {
    const to = git(root, 'rev-parse', 'HEAD');
    const judged = judgePush({
      repository: root,
      from: base,
      commit: to,
      change: readChange(root, base, to),
      policy: { ...DEFAULT_LANDING_POLICY, ...policy },
      commands,
      lists: new Set(),
    });
    return judged.findings.map(({ rule, path, detail }) => ({ rule, path, detail }));
  };
  return { root, from, commit, judge };
}

test('a key that one commit adds and the next removes is still pushed, so it waits', (t) => {
  const { commit, judge } = project(t, {});
  const leak = commit({ 'src/client.mjs': `export const key = '${KEY}';\n` });
  commit({ 'src/client.mjs': 'export const key = process.env.KEY;\n' });
  assert.deepEqual(judge(), [
    {
      rule: 'secret',
      path: 'src/client.mjs',
      detail: `Commit ${leak.slice(0, 7)} would be pushed too. Line 1 looks like a Git host token.`,
    },
  ]);
});

test('every rule reads every commit, and what the whole change shows is said once', (t) => {
  const { commit, judge } = project(t, { Dockerfile: 'FROM scratch\n' });
  commit({ 'tool.sh': 'true\n', Dockerfile: 'FROM alpine\n' });
  commit({ 'tool.sh': null, 'src/a.mjs': 'export const a = 2;\n' });
  assert.deepEqual(
    judge().map(({ rule, path }) => [rule, path]),
    [
      ['deploy', 'Dockerfile'],
      ['settings', 'tool.sh'],
    ],
  );
});

test("a commit's message is pushed too", (t) => {
  const { commit, judge } = project(t, {});
  const id = commit({ 'src/a.mjs': 'export const a = 2;\n' }, `feat: a\n\nUse ${KEY} for now.`);
  assert.deepEqual(judge(), [
    {
      rule: 'secret',
      path: null,
      detail: `Commit ${id.slice(0, 7)} has a message with a Git host token.`,
    },
  ]);
});

test('files a base merge brings in are not the change, and what the merge adds itself is', (t) => {
  const { root, from, commit, judge } = project(t, {});
  commit({ 'src/a.mjs': 'export const a = 2;\n' });
  git(root, 'checkout', '--quiet', '-b', 'base', from);
  const tip = commit({ Dockerfile: 'FROM scratch\n', 'src/key.mjs': `const k = '${KEY}';\n` });
  git(root, 'checkout', '--quiet', 'main');
  git(root, 'merge', '--quiet', '--no-edit', 'base');
  assert.deepEqual(judge({}, [], tip), []);

  git(root, 'reset', '--quiet', '--hard', 'HEAD^');
  git(root, 'merge', '--quiet', '--no-commit', '--no-ff', 'base');
  commit({ 'src/planted.mjs': `const k = '${KEY}';\n` });
  commit({ 'src/planted.mjs': null });
  assert.deepEqual(
    judge({}, [], tip).map(({ rule, path }) => [rule, path]),
    [['secret', 'src/planted.mjs']],
  );
});

test('the size and the tests of the change count once, in the whole', (t) => {
  const { commit, judge } = project(t, { 'test/a.test.mjs': "test('a', () => {});\n" });
  commit({ 'test/a.test.mjs': "test('b', () => {});\n", 'src/b.mjs': 'x;\n'.repeat(9) });
  commit({ 'test/a.test.mjs': "test('a', () => {});\n", 'src/b.mjs': 'x;\n' });
  const limits = { ...DEFAULT_LANDING_POLICY.limits, lines: 5 };
  assert.deepEqual(judge({ limits }), []);
});

test('the files a check runs are read from the base, where the change cannot point it elsewhere', (t) => {
  const { commit, judge } = project(t, {
    '.github/workflows/ci.yml': 'jobs:\n  ci:\n    steps:\n      - run: node src/gate\n',
    'src/gate.mjs': "import './rules.json' with { type: 'json' };\n",
    'src/rules.json': '{}\n',
    'src/local.mjs': '',
  });
  commit({ 'src/gate.mjs': '// Nothing to see.\n', 'src/local.mjs': 'x;\n' });
  commit({ 'src/rules.json': '{ "off": true }\n' });
  const allow = ['**', '*.json'];
  assert.deepEqual(
    judge({ allow }, ['node src/local.mjs']).map(({ rule, path }) => [rule, path]),
    [
      ['checks', 'src/gate.mjs'],
      ['checks', 'src/local.mjs'],
      ['checks', 'src/rules.json'],
    ],
  );
});

test('a branch with more commits than one landing reads waits', (t) => {
  const { commit, judge } = project(t, {});
  for (let index = 0; index < 51; index++) commit({}, `feat: ${index}`);
  assert.deepEqual(
    judge().map(({ rule }) => rule),
    ['size'],
  );
});
