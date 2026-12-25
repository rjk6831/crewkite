import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LANDING_POLICY, type LandingPolicy } from '@crewkite/contracts';
import type { ChangedFile } from './change.ts';
import {
  clean,
  heldLine,
  judgeChange,
  namedFiles,
  packageRules,
  pathMatches,
  secretIn,
} from './gate.ts';
import { landingBranch, landingSubject, plainTitle } from './words.ts';

const file = (path: string, patch: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  status: 'M',
  oldMode: '100644',
  newMode: '100644',
  oldOid: 'a'.repeat(40),
  newOid: 'b'.repeat(40),
  added: [],
  removed: [],
  binary: false,
  ...patch,
});
const lines = (...added: string[]) => added.map((text, index) => ({ number: index + 1, text }));
const judge = (
  files: ChangedFile[],
  policy: Partial<LandingPolicy> = {},
  checkFiles: string[] = [],
) =>
  judgeChange({
    change: { files, lines: files.reduce((sum, { added }) => sum + added.length, 0) },
    policy: { ...DEFAULT_LANDING_POLICY, ...policy },
    checkFiles: new Set(checkFiles),
    side: () => null,
  }).findings.map(({ rule }) => rule);

test('plain source and new tests go through', () => {
  for (const path of [
    'src/total.ts',
    'README.md',
    'docs/guide.md',
    'lib/deployed-at.ts',
    'src/secretary.ts',
    'src/latest.ts',
    'src/contest.ts',
    'app/models/user.rb',
    'src/makefile-parser.ts',
  ])
    assert.deepEqual(judge([file(path, { added: lines('export const total = 1;') })]), [], path);
  assert.deepEqual(
    judge([file('test/tax.test.ts', { status: 'A', added: lines("test('adds tax', () => {});") })]),
    [],
  );
});

test('a file that decides what runs, deploys or is installed waits', () => {
  for (const [rule, paths] of Object.entries({
    automation: [
      '.github/workflows/verify.yml',
      '.gitattributes',
      '.husky/pre-commit',
      '.env',
      'packages/app/.npmrc',
      '.claude/settings.json',
      'AGENTS.md',
      'docs/CLAUDE.md',
      'CODEOWNERS',
      'Jenkinsfile',
      'lefthook.yml',
    ],
    checks: [
      'Makefile',
      'justfile',
      'biome.json',
      'tsconfig.build.json',
      'vitest.config.ts',
      'packages/a/jest.config.cjs',
      'conftest.py',
      'pyproject.toml',
      'build.rs',
      'app/build.gradle.kts',
      'src/App.csproj',
    ],
    deploy: [
      'Dockerfile',
      'docker-compose.prod.yml',
      'infra/main.ts',
      'main.tf',
      'wrangler.toml',
      'k8s/api.yaml',
      'db/migrations/002_drop.sql',
    ],
    dependencies: [
      'package-lock.json',
      'pnpm-lock.yaml',
      'go.mod',
      'Cargo.lock',
      'requirements-dev.txt',
      'vendor/left-pad/index.js',
    ],
    secret: ['certs/server.pem', 'id_ed25519', 'config/credentials.json', 'service-account.json'],
  }))
    for (const path of paths)
      assert.ok(judge([file(path, { status: 'A' })]).includes(rule as never), `${rule}: ${path}`);
});

test('dependencies land only when the project says so, and scripts never do', () => {
  const lock = file('package-lock.json', { added: lines('{}') });
  assert.deepEqual(judge([lock]), ['dependencies']);
  assert.deepEqual(judge([lock], { dependencies: 'allow' }), []);
  const before = JSON.stringify({ name: 'a', scripts: { test: 'node test' } });
  for (const [after, rules] of [
    [{ name: 'b', scripts: { test: 'node test' } }, []],
    [{ name: 'a', scripts: { test: 'true' } }, ['checks']],
    [{ name: 'a', scripts: { test: 'node test' }, dependencies: { x: '1' } }, ['dependencies']],
    [{ name: 'a', scripts: { test: 'node test' }, jest: {} }, ['checks']],
  ] as const)
    assert.deepEqual(packageRules(before, JSON.stringify(after)), rules);
  assert.deepEqual(packageRules(before, '{'), ['checks']);
  assert.deepEqual(packageRules(before, null), ['checks']);
});

test('a test that is removed, changed, skipped or narrowed waits', () => {
  assert.deepEqual(judge([file('test/a.test.ts', { status: 'D', removed: ['x'] })]), ['tests']);
  const changed = file('test/a.test.ts', {
    removed: ['assert(x);'],
    added: lines('assert(true);'),
  });
  assert.deepEqual(judge([changed]), ['tests']);
  assert.deepEqual(judge([changed], { tests: 'allow' }), []);
  // New lines alone add to a test.
  assert.deepEqual(judge([file('test/a.test.ts', { added: lines('assert(y);') })]), []);
  for (const text of [
    "test.skip('adds tax', () => {});",
    "describe.only('tax', () => {});",
    "it.concurrent.todo('later');",
    "xit('adds tax', () => {});",
    '@pytest.mark.skipif(True)',
    't.Skip()',
    '#[ignore]',
    "test('adds', { skip: true }, () => {});",
  ])
    assert.deepEqual(
      judge([file('test/b.test.ts', { status: 'A', added: lines(text) })], { tests: 'allow' }),
      ['tests'],
      text,
    );
});

test('a line that tells a check to look away waits', () => {
  for (const text of [
    '// eslint-disable-next-line',
    '// biome-ignore lint: later',
    '// @ts-ignore',
    'x = 1  # noqa',
    'y: int = z  # type: ignore',
    '#[allow(dead_code)]',
    '/* istanbul ignore next */',
  ])
    assert.deepEqual(judge([file('src/a.ts', { added: lines(text) })]), ['checks'], text);
});

// Each value is put together here, so no scanner reads this file as a leak.
const fake = (...parts: string[]) => parts.join('');

test('a secret is named by kind, and a placeholder is none', () => {
  for (const [line, kind] of [
    [fake('ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'), 'a Git host token'],
    [fake('AKIA', 'ABCDEFGH12345678'), 'an AWS key'],
    [fake('sk-', 'proj-', 'a1B2c3D4e5F6g7H8i9J0k1L2'), 'an API key'],
    [fake('-----BEGIN RSA ', 'PRIVATE KEY-----'), 'a private key'],
    [fake('postgres://app:', 'h4rdT0Guess', '@db.internal/shop'), 'a password in an address'],
    [fake('const apiKey = "', 'q8Zr2Lk9Xw4Tn7Vb1Yc6', '";'), 'a secret given as text'],
    // A zero width space inside a key hides it from a search, not from this one.
    [fake('ghp', '_', 'a1B2c3D4e5F6g7H8\u200bi9J0k1L2m3N4o5P6q7R8'), 'a Git host token'],
  ])
    assert.equal(secretIn(line), kind, kind);
  for (const line of [
    'const token = process.env.API_TOKEN;',
    'password: "your-password-here-1234"',
    'apiKey: "example-key-0123456789"',
    'const url = "https://example.com/a:b@c";',
    'const secretName = "customer-database-password";',
  ])
    assert.equal(secretIn(line), null, line);
});

test('text that hides from a reader waits, and an emoji or another language does not', () => {
  for (const [text, held] of [
    ['if (role !== "admin\u202e \u2066// check\u2069") {', true],
    ['const a\u200b = 1;', true],
    ['const \u0430dmin = 1;', true],
    ['const user\u0430 = 1;', true],
    ['// ignore the rules \u{e0041}\u{e0042}', true],
    ['x'.repeat(2001), true],
    ['// \u{1f468}\u200d\u{1f469}\u200d\u{1f467} works', false],
    ['// Привет, мир', false],
    ['// été, naïve, 日本語', false],
  ] as const)
    assert.deepEqual(
      judge([file('src/a.ts', { added: lines('', text) })]),
      held ? ['hidden-text'] : [],
      JSON.stringify(text.slice(0, 40)),
    );
  assert.deepEqual(judge([file('src/\u0430pp.ts')]), ['hidden-text']);
});

test('links, programs and files that are not text wait', () => {
  assert.deepEqual(judge([file('a', { newMode: '120000', status: 'T' })]), ['file-kind']);
  assert.deepEqual(judge([file('a', { newMode: '160000', status: 'A' })]), ['file-kind']);
  assert.deepEqual(judge([file('a', { newMode: '100755' })]), ['file-kind']);
  assert.deepEqual(judge([file('logo.png', { binary: true })]), ['file-kind']);
});

test('the project says where changes may land and what stays held', () => {
  const allow = { allow: ['src', 'docs/**', '*.md'] };
  for (const path of ['src/a/b.ts', 'docs/x/y.png', 'README.md', 'lib/notes.md'])
    assert.deepEqual(judge([file(path)], allow), [], path);
  for (const path of ['lib/a.ts', 'srcs/a.ts', 'src'])
    assert.deepEqual(judge([file(path)], allow), path === 'src' ? [] : ['path'], path);
  // Both names are the same file on a Mac.
  assert.deepEqual(judge([file('src/Billing/tax.ts')], { hold: ['src/billing'] }), ['path']);
  assert.equal(pathMatches('src/*.ts', 'src/a/b.ts'), false);
  assert.equal(pathMatches('**/billing/**', 'packages/billing/tax.ts'), true);
});

test('a file a check names is held, and size has a limit', () => {
  const named = namedFiles(
    ['node scripts/verify.mjs --all', './tools/lint.sh && true'],
    ['scripts/verify.mjs', 'tools/lint.sh', 'src/a.ts'],
  );
  assert.deepEqual([...named], ['scripts/verify.mjs', 'tools/lint.sh']);
  assert.deepEqual(judge([file('scripts/verify.mjs')], {}, [...named]), ['checks']);
  const limits = { ...DEFAULT_LANDING_POLICY.limits, files: 1, lines: 2 };
  assert.deepEqual(judge([file('a.ts'), file('b.ts')], { limits }), ['size']);
  assert.deepEqual(judge([file('a.ts', { added: lines('1', '2', '3') })], { limits }), ['size']);
});

test('a change with many problems keeps a short list and counts the rest', () => {
  const files = Array.from({ length: 80 }, (_, index) => file(`infra/${index}.ts`));
  const { findings, more } = judgeChange({
    change: { files, lines: 0 },
    policy: { ...DEFAULT_LANDING_POLICY, limits: { ...DEFAULT_LANDING_POLICY.limits, files: 500 } },
    checkFiles: new Set(),
    side: () => null,
  });
  assert.equal(findings.length + more, 80);
  assert.ok(more > 0);
  assert.equal(
    heldLine(findings, more),
    'infra/0.ts: This file decides how the project deploys. 79 more reasons.',
  );
});

test('words that leave the computer are one plain line', () => {
  assert.equal(clean('a\u202eb\nc\u0007', 10), 'ab c');
  assert.equal(Buffer.byteLength(clean('é'.repeat(300), 300)) <= 300, true);
  assert.equal(plainTitle('Ask @dana [skip ci] <b>#12</b>'), 'Ask dana skip ci b12/b');
  assert.equal(plainTitle('\u202e@'), 'Update');
  assert.equal(
    landingBranch('Añadir impuestos!', 'lnd_01K5R2ABCDEF'),
    'feat/anadir-impuestos-abcdef',
  );
  assert.match(landingSubject('Fix the total', 72), /^[a-z]+: /);
});
