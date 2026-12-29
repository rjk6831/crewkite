import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LANDING_POLICY, type LandingPolicy } from '@crewkite/contracts';
import type { ChangedFile } from './change.ts';
import { clean, findingsIn, heldLine, packageRules, pathMatches, secretIn } from './gate.ts';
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
  checked: string[] = [],
  before: string | null = null,
) =>
  findingsIn({
    change: { files, lines: files.reduce((sum, { added }) => sum + added.length, 0) },
    policy: { ...DEFAULT_LANDING_POLICY, ...policy },
    checks: { files: new Set(checked), whole: true },
    lists: new Set(),
    side: () => before,
    whole: true,
  }).map(({ rule }) => rule);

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
    'src/tools/hammer.ts',
    'src/build/plan.go',
    'src/configure.ts',
    'src/migration-notes.md',
    'scripts/README.md',
    'LICENSE-APACHE-2.0',
    'packages/app/LICENSE-MIT.txt',
    'TODO',
    'docs/robots.txt',
    'assets/logo.svg',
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
      'bunfig.toml',
      'phpunit.xml',
      'phpunit.xml.dist',
      'next.config.js',
      'svelte.config.mjs',
      'webpack.prod.js',
      'angular.json',
      'libs/cart/project.json',
      'BUILD.bazel',
      'src/BUILD',
      'defs.bzl',
      'build.sbt',
      'build.mjs',
      'packages/app/setup.ts',
      'src/setupTests.ts',
      'spec/rails_helper.rb',
      'manage.py',
      'sitecustomize.py',
    ],
    deploy: [
      'Dockerfile',
      'docker-compose.prod.yml',
      'infra/main.ts',
      'main.tf',
      'wrangler.toml',
      'k8s/api.yaml',
      'db/migrations/002_drop.sql',
      'db/migrate/20261225_drop_orders.rb',
      'db/schema.rb',
      'prisma/schema.prisma',
      'drizzle/0001_orders.sql',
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

test('a kind of file no rule knows waits until the project names the kind', () => {
  for (const path of [
    'service.toml',
    'src/data/rates.json',
    'src/feature.yaml',
    'app.ini',
    'bin/run',
    'tool',
    'scripts/check.py',
    'packages/app/tools/gen.ts',
    'config/routes.rb',
    'report.csv',
    'notes.txt',
    'LICENSE.sh',
    'history.json',
    // A name that a document may have proves nothing where the project keeps its programs.
    'scripts/todo',
    'scripts/history',
    'tools/README',
    'packages/app/bin/notice',
    // Nor does a longer name that only starts as one.
    'todo-check',
    'history-report',
    'license-check',
  ])
    assert.deepEqual(judge([file(path)]), ['settings'], path);
  const allow = ['**', 'src/data/*.json', '*.{yaml,csv}', 'scripts/*.py'];
  for (const path of ['src/data/rates.json', 'src/feature.yaml', 'report.csv', 'scripts/check.py'])
    assert.deepEqual(judge([file(path)], { allow }), [], path);
  // A pattern that takes every file names no kind, and one kind is not another.
  for (const path of ['service.toml', 'src/rates.json', 'src/data/run.sh', 'tool'])
    assert.deepEqual(judge([file(path)], { allow }), ['settings'], path);
  assert.deepEqual(judge([file('run.sh')], { allow: ['{*.json,*}'] }), ['settings']);
  // What is known to decide the checks or a deploy waits whatever the project names.
  assert.deepEqual(judge([file('tsconfig.json')], { allow: ['*.json'] }), ['checks']);
  assert.deepEqual(judge([file('compose.yaml')], { allow: ['*.yaml'] }), ['deploy']);
  // A manifest has rules of its own.
  assert.deepEqual(judge([file('go.mod')], { dependencies: 'allow' }), []);
});

test('dependencies land only when the project says so, and scripts never do', () => {
  const lock = file('package-lock.json', { added: lines('{}') });
  assert.deepEqual(judge([lock]), ['dependencies']);
  assert.deepEqual(judge([lock], { dependencies: 'allow' }), []);
  const fields = { name: 'a', version: '1.0.0', scripts: { test: 'node test' } };
  const before = JSON.stringify(fields);
  for (const [change, rules] of [
    [{ description: 'A cart.', keywords: ['cart'], license: 'MIT' }, []],
    [{ scripts: { test: 'true' } }, ['checks']],
    [{ dependencies: { x: '1' } }, ['dependencies']],
    [{ workspaces: ['tools/*'] }, ['dependencies']],
    [{ jest: {} }, ['checks']],
    // An install links a package of the project under its name, where another tool may have been.
    [{ name: 'vitest' }, ['checks']],
    [{ version: '9.0.0' }, ['checks']],
    [{ bin: { vitest: 'src/total.mjs' } }, ['checks']],
    [{ directories: { bin: 'src' } }, ['checks']],
    // These decide which file an import of the package reads, and how.
    [{ main: 'src/other.mjs' }, ['checks']],
    [{ exports: './src/other.mjs' }, ['checks']],
    [{ type: 'module' }, ['checks']],
  ] as const)
    assert.deepEqual(
      packageRules(before, JSON.stringify({ ...fields, ...change })),
      rules,
      JSON.stringify(change),
    );
  assert.deepEqual(packageRules(before, '{'), ['checks']);
});

test('where GitHub is asked about packages, only what CrewKite can match goes on to it', () => {
  const known = { dependencies: 'known', level: 'merge' } as const;
  const asks = (range: string, more: object = {}) =>
    JSON.stringify({ name: 'shop', dependencies: { left: range }, ...more });
  const lock = (version: string, range: string, from = 'left') =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { left: range } },
        'node_modules/left': {
          version,
          resolved: `https://registry.npmjs.org/${from}/-/${from}-${version}.tgz`,
          integrity: `sha512-${Buffer.alloc(64, version).toString('base64')}`,
        },
      },
    });
  /** Each file as it was and as the change has it. */
  const read = (files: Record<string, [string, string]>, whole = true) => {
    const sides = new Map<string, string>();
    const changed = Object.entries(files).map(([path, [old, next]], index) => {
      const [oldOid, newOid] = [`a${index}`, `b${index}`];
      sides.set(oldOid, old).set(newOid, next);
      return file(path, { oldOid, newOid });
    });
    return findingsIn({
      change: { files: changed, lines: 0 },
      policy: { ...DEFAULT_LANDING_POLICY, ...known },
      checks: { files: new Set(), whole: true },
      lists: new Set(),
      side: (oid) => sides.get(oid) ?? null,
      whole,
    }).map(({ rule, path }) => `${rule} ${path}`);
  };
  const manifest: [string, string] = [asks('^1.0.0'), asks('^2.0.0')];
  const locked: [string, string] = [lock('1.0.0', '^1.0.0'), lock('2.0.0', '^2.0.0')];
  assert.deepEqual(read({ 'package.json': manifest, 'package-lock.json': locked }), []);
  // The entry keeps its name, and the address under it is another package's.
  assert.deepEqual(read({ 'package-lock.json': [locked[0], lock('2.0.0', '^1.0.0', 'evil')] }), [
    'dependencies package-lock.json',
  ]);
  // One commit of several may leave its lock file to the next. The whole change may not.
  assert.deepEqual(read({ 'package.json': manifest }, false), []);
  assert.deepEqual(read({ 'package.json': manifest }), ['dependencies package.json']);
  for (const next of [
    asks('github:someone/left'),
    asks('someone/left'),
    asks('npm:evil@2.0.0'),
    asks('file:../left'),
    asks('latest'),
    asks('^1.0.0', { overrides: { deep: '1.0.0' } }),
  ])
    assert.deepEqual(
      read({ 'package.json': [manifest[0], next] }, false),
      ['dependencies package.json'],
      next,
    );
  // No advisory covers a folder in the repository, no other lock file is followed, and nothing is
  // asked below a merge.
  for (const path of ['vendor/a/a.go', 'yarn.lock', 'Cargo.toml', 'pnpm-workspace.yaml'])
    assert.deepEqual(read({ [path]: ['a', 'b'] }), [`dependencies ${path}`]);
  assert.deepEqual(judge([file('package-lock.json')], { ...known, level: 'pull-request' }), [
    'dependencies',
  ]);
});

test('a change may tick a list that a loop works through, and add nothing to it', () => {
  const list = '- [x] one\n- [ ] two\n';
  const read = (after: string | null, path = 'docs/todo.md') =>
    findingsIn({
      change: { files: [file(path)], lines: 1 },
      policy: DEFAULT_LANDING_POLICY,
      checks: { files: new Set(), whole: true },
      lists: new Set(['docs/TODO.md']),
      side: (oid) => (oid.startsWith('a') ? list : after),
      whole: true,
    }).map(({ rule }) => rule);
  assert.deepEqual(read(list.replace('[ ]', '[x]')), []);
  assert.deepEqual(read(`${list}- [ ] three\n`), ['automation']);
  assert.deepEqual(read(null), ['automation']);
  assert.deepEqual(read(`${list}- [ ] three\n`, 'docs/other.md'), []);
});

test('a package that comes or goes waits, wherever dependencies may land', () => {
  const added = JSON.stringify({ name: 'vitest', bin: 'cli.mjs' });
  assert.deepEqual(packageRules(null, added), ['checks']);
  // One with no fields still changes how the files beside it are read.
  assert.deepEqual(packageRules(null, '{}'), ['checks']);
  assert.deepEqual(packageRules(added, null), ['checks']);
  for (const path of [
    'packages/total/package.json',
    'packages/total/package.yaml',
    'package.json5',
    'src/native/binding.gyp',
  ])
    assert.deepEqual(
      judge([file(path, { status: 'A' })], { allow: ['**', '*.json'], dependencies: 'allow' }),
      ['checks'],
      path,
    );
});

test('a test that is removed, changed, skipped or narrowed waits', () => {
  assert.deepEqual(judge([file('test/a.test.ts', { status: 'D', removed: lines('x') })]), [
    'tests',
  ]);
  const changed = file('test/a.test.ts', {
    removed: lines('assert(x);'),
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
    'raise unittest.SkipTest("later")',
    '__test__ = False',
    'def load_tests(loader, tests, pattern):',
    'func TestMain(m *testing.M) {',
  ])
    assert.deepEqual(
      judge([file('test/b.test.ts', { status: 'A', added: lines(text) })], { tests: 'allow' }),
      ['tests'],
      text,
    );
});

test('a test is known by its name outside a tests folder too', () => {
  for (const path of [
    'src/test.js',
    'shop/tests.py',
    'src/Cart/CartTest.php',
    'src/CartTests.cs',
    'src/cartSpec.js',
    'src/CartIT.java',
    'src/TestCart.java',
    'src/cart_test.go',
    'src/test-cart.mjs',
  ]) {
    assert.deepEqual(judge([file(path, { status: 'D' })], { tests: 'allow' }), ['tests'], path);
    assert.deepEqual(judge([file(path, { removed: lines('assert(x)') })]), ['tests'], path);
  }
  for (const path of ['src/latest.js', 'src/contest.php', 'src/Testimony.java', 'src/audit.cs'])
    assert.deepEqual(judge([file(path, { status: 'D' })]), [], path);
});

test('a test that shares a file with its code waits when it goes or changes', () => {
  for (const text of [
    '    #[test]',
    '#[tokio::test]',
    '#[cfg(test)]',
    'def test_total():',
    'func TestTotal(t *testing.T) {',
    '    @Test',
    '    [Fact]',
    "  it('adds', () => {",
    "test.concurrent('adds', () => {",
    '  it "adds" do',
    '    >>> total([1, 2])',
    'test "adds" {',
    'TEST(Cart, Adds) {',
  ]) {
    const gone = file('src/cart.rs', { removed: lines(text) });
    assert.deepEqual(judge([gone], { tests: 'allow' }), ['tests'], text);
    const renamed = { ...gone, added: lines(text) };
    assert.deepEqual(judge([renamed], { tests: 'allow' }), [], text);
  }
  for (const text of ["if (NAME.test('x')) {", 'const latest = 1;', 'func Tester() {}'])
    assert.deepEqual(judge([file('src/cart.ts', { removed: lines(text) })]), [], text);

  const before = [
    'pub fn total(items: &[u32]) -> u32 {',
    '    items.iter().sum()',
    '}',
    '',
    '#[cfg(test)]',
    'mod tests {',
    '    #[test]',
    '    fn adds() {',
    '        assert_eq!(total(&[1, 2]), 3);',
    '    }',
    '}',
    'pub fn count(items: &[u32]) -> usize { items.len() }',
  ].join('\n');
  const at = (number: number) =>
    file('src/cart.rs', { removed: [{ number, text: 'x' }], added: lines('y') });
  assert.deepEqual(judge([at(9)], {}, [], before), ['tests']);
  assert.deepEqual(judge([at(9)], { tests: 'allow' }, [], before), []);
  for (const number of [2, 12]) assert.deepEqual(judge([at(number)], {}, [], before), []);
});

test('a line that ends the program as a success waits, since its checks may come after', () => {
  for (const text of [
    'process.exit(0);',
    'process.exit();',
    'process.exitCode = 0;',
    'sys.exit(0)',
    'raise SystemExit(0)',
    'os._exit(0)',
    'os.Exit(0)',
    'System.exit(0);',
    'std::process::exit(0);',
    'exit 0',
    'exit(0);',
    'Deno.exit(0)',
  ])
    assert.deepEqual(judge([file('src/a.ts', { added: lines(text) })]), ['checks'], text);
  for (const text of ['process.exit(1);', 'sys.exit(main())', 'await page.exit(0);', 'onExit(0)'])
    assert.deepEqual(judge([file('src/a.ts', { added: lines(text) })]), [], text);
  assert.deepEqual(judge([file('docs/cli.md', { added: lines('It ends with exit 0.') })]), []);
  // A build runs the code in this kind of document.
  assert.deepEqual(judge([file('docs/cli.mdx', { added: lines('process.exit(0)') })]), ['checks']);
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
    // The Greek omicron and capital rho stand for o and P here.
    ['const pr\u03bfxy = 1;', true],
    ['const \u03a1ath = 1;', true],
    ['// ignore the rules \u{e0041}\u{e0042}', true],
    ['x'.repeat(2001), true],
    // Both end a comment for JavaScript, so what follows them runs.
    ['// a note\u2028drop();', true],
    ['// a note\rdrop();', true],
    ['const a\ufe01 = 1;', true],
    ['const a\ufe0f = 1;', true],
    ['const five = 5\ufe0f;', true],
    ['const a\u2800 = 1;', true],
    ['const a = "\ue000";', true],
    ['const a = 1;\r', false],
    ['\tconst a = 1;', false],
    ['// \u2764\ufe0f and \u0031\ufe0f\u20e3', false],
    ['// \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', false],
    ['// \u{1f468}\u200d\u{1f469}\u200d\u{1f467} works', false],
    ['// Привет, мир', false],
    ['// καλημέρα', false],
    // These Greek letters look like no Latin one.
    ['const \u0394t = \u03c0r2 + 2\u03bcm;', false],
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
  for (const path of ['src/a/b.ts', 'docs/x/y.svg', 'README.md', 'lib/notes.md'])
    assert.deepEqual(judge([file(path)], allow), [], path);
  for (const path of ['lib/a.ts', 'srcs/a.ts'])
    assert.deepEqual(judge([file(path)], allow), ['path'], path);
  // Both names are the same file on a Mac.
  assert.deepEqual(judge([file('src/Billing/tax.ts')], { hold: ['src/billing'] }), ['path']);
  assert.equal(pathMatches('src/*.ts', 'src/a/b.ts'), false);
  assert.equal(pathMatches('**/billing/**', 'packages/billing/tax.ts'), true);
});

test('what a check runs is held whatever it is, and a named test or manifest keeps its own rule', () => {
  assert.deepEqual(judge([file('src/verify.mjs')], {}, ['src/verify.mjs']), ['checks']);
  // On a Mac this is the same file.
  assert.deepEqual(judge([file('src/Verify.mjs')], {}, ['src/verify.mjs']), ['checks']);
  assert.deepEqual(judge([file('verify.sh')], { allow: ['*.sh'] }, ['verify.sh']), ['checks']);
  const test = file('src/a.test.ts', { added: lines('assert(y);') });
  assert.deepEqual(judge([test], {}, ['src/a.test.ts']), []);
  assert.deepEqual(judge([file('test/run.mjs')], {}, ['test/run.mjs']), ['checks']);
  assert.deepEqual(judge([file('yarn.lock')], { dependencies: 'allow' }, ['yarn.lock']), []);
  const unread = { files: new Set<string>(), whole: false };
  assert.deepEqual(
    findingsIn({
      change: { files: [], lines: 0 },
      policy: DEFAULT_LANDING_POLICY,
      checks: unread,
      lists: new Set(),
      side: () => null,
      whole: true,
    }).map(({ rule }) => rule),
    ['checks'],
  );
});

test('size has a limit', () => {
  const limits = { ...DEFAULT_LANDING_POLICY.limits, files: 1, lines: 2 };
  assert.deepEqual(judge([file('a.ts'), file('b.ts')], { limits }), ['size']);
  assert.deepEqual(judge([file('a.ts', { added: lines('1', '2', '3') })], { limits }), ['size']);
});

test('a held change is one line with the rest counted', () => {
  const finding = { rule: 'deploy' as const, path: 'infra/0.ts', detail: 'It deploys.' };
  assert.equal(heldLine([finding], 0), 'infra/0.ts: It deploys.');
  assert.equal(heldLine([finding, finding], 78), 'infra/0.ts: It deploys. 79 more reasons.');
});

test('words that leave the computer are one plain line', () => {
  assert.equal(clean('a\u202eb\nc\u0007', 10), 'ab c');
  assert.equal(Buffer.byteLength(clean('é'.repeat(300), 300)) <= 300, true);
  assert.equal(plainTitle('Ask @dana [skip ci] <b>#12</b>'), 'Ask dana skip ci b12/b');
  assert.equal(plainTitle('\u202e@'), 'Update');
  assert.equal(
    plainTitle('Closes https://github.com/acme/shop/issues/3 and fixes GH-4'),
    'Closes and fixes 4',
  );
  assert.equal(
    landingBranch('Añadir impuestos!', 'lnd_01K5R2ABCDEF'),
    'feat/anadir-impuestos-abcdef',
  );
  assert.match(landingSubject('Fix the total', 72), /^[a-z]+: /);
});
