import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFiles } from './runs.ts';

/** What the checks run in a project of these files, in order of name. */
const runs = (files: Record<string, string>, commands: string[] = [], changed: string[] = []) => {
  const found = checkFiles(
    {
      paths: Object.keys(files),
      read: (paths) => new Map(paths.map((path) => [path, files[path]])),
    },
    commands,
    changed,
  );
  assert.equal(found.whole, true);
  return [...found.files].sort();
};
const workflow = (...steps: string[]) => ({
  '.github/workflows/ci.yml': `on: push\njobs:\n  verify:\n    steps:\n${steps.map((step) => `      - ${step}\n`).join('')}`,
});

test('a check names its program with or without the whole file name', () => {
  const files = {
    'scripts/check.mjs': '',
    'tools/check/__main__.py': '',
    'tools/verify.py': '',
    'lib/verify/index.js': '',
    'src/check.mjs': '',
    'ci/run': '',
  };
  for (const [command, path] of [
    ['node scripts/check.mjs --all', 'scripts/check.mjs'],
    ['node scripts/check', 'scripts/check.mjs'],
    ['node ./scripts/check', 'scripts/check.mjs'],
    ['node --import ./scripts/check.mjs --test', 'scripts/check.mjs'],
    ['node --test-reporter=spec scripts/check', 'scripts/check.mjs'],
    ['python -m tools.verify', 'tools/verify.py'],
    ['python3 -m tools.check --all', 'tools/check/__main__.py'],
    ['node lib/verify', 'lib/verify/index.js'],
    ['tsx src/check.mjs', 'src/check.mjs'],
    ['./ci/run && true', 'ci/run'],
    ['cd ci && ./run', 'ci/run'],
    ['node ci/../scripts/check', 'scripts/check.mjs'],
  ])
    assert.deepEqual(runs(files, [command]), [path], command);
  // Code a check only looks at is what the check is there to judge.
  assert.deepEqual(runs(files, ['eslint src/check.mjs', 'npx tsc --noEmit src/check.mjs']), []);
});

test("a workflow's scripts and the project's own actions are what its checks run", () => {
  const files = {
    ...workflow(
      'run: sh scripts/ci.sh',
      'uses: ./actions/build',
      'uses: actions/checkout@v4',
      'run: |\n          ./hack/lint --fix\n          bash "$GITHUB_WORKSPACE/hack/more.sh"',
      `run: node \${{ github.workspace }}/tooling/size.mjs`,
      'working-directory: services/api\n        run: python verify.py',
    ),
    'scripts/ci.sh': 'set -e\n. ./scripts/env.sh\nnode src/index.mjs\n',
    'scripts/env.sh': '',
    'scripts/unused.sh': '',
    'actions/build/action.yml': `runs:\n  using: composite\n  steps:\n    - run: \${{ github.action_path }}/go.sh\n`,
    'actions/build/go.sh': 'cat "$(dirname "$0")/rules.txt"\n',
    'actions/build/rules.txt': '',
    'actions/build/lib/deep.js': '',
    'hack/lint': '',
    'hack/more.sh': '',
    'tooling/size.mjs': "import limits from './limits.json' with { type: 'json' };\n",
    'tooling/limits.json': '',
    'services/api/verify.py': '',
    'services/web/verify.py': '',
    'src/index.mjs': "import './total.mjs';\n",
    'src/total.mjs': '',
  };
  assert.deepEqual(runs(files), [
    'actions/build/action.yml',
    'actions/build/go.sh',
    'actions/build/lib/deep.js',
    'actions/build/rules.txt',
    'hack/lint',
    'hack/more.sh',
    'scripts/ci.sh',
    'scripts/env.sh',
    'services/api/verify.py',
    'src/index.mjs',
    'tooling/limits.json',
    'tooling/size.mjs',
  ]);
});

test('scripts and targets are followed to the files behind them', () => {
  const files = {
    ...workflow('run: npm ci', 'run: npm run verify:all', 'run: make lint', 'run: sh $STEP.sh'),
    'package.json': JSON.stringify({
      scripts: {
        'preverify:all': 'node build/before.js',
        'verify:all': 'npm-run-all check:*',
        'check:types': 'node checks/types',
        postinstall: 'node checks/install.js',
        start: 'node src/server.js',
      },
    }),
    'packages/a/package.json': JSON.stringify({ scripts: { 'check:size': 'node size.js' } }),
    'packages/a/size.js': '',
    Makefile: 'lint:\n\tpython checks/lint.py\n',
    'build/before.js': '',
    'checks/types.js': '',
    'checks/install.js': '',
    'checks/lint.py': '',
    'nightly.sh': '',
    'src/server.js': '',
  };
  assert.deepEqual(runs(files), [
    'build/before.js',
    'checks/install.js',
    'checks/lint.py',
    'checks/types.js',
    'nightly.sh',
    'packages/a/size.js',
  ]);
});

test('what the settings of a test or lint tool load is what the checks run', () => {
  const files = {
    'vitest.config.ts': `import { local } from './src/vitest-plugin';
export default { test: { setupFiles: ['./src/testing/prepare.ts'], globalSetup: 'src/testing/once' },
  plugins: [local()] };
`,
    'src/vitest-plugin.ts': '',
    'src/testing/prepare.ts': "import './fake-clock.ts';\n",
    'src/testing/fake-clock.ts': '',
    'src/testing/once.ts': '',
    'src/testing/unused.ts': '',
    'packages/a/.eslintrc.cjs': `const rules = require('./src/rules');
module.exports = { plugins: ['local'], extends: './src/base.js', processor: "local/js" };
`,
    'packages/a/src/rules.js': '',
    'packages/a/src/base.js': '',
    'packages/b/package.json': JSON.stringify({
      name: 'b',
      jest: { setupFilesAfterEnv: ['<rootDir>/src/jest-setup.js'], testRunner: './src/runner.js' },
      mocha: { require: ['src/hooks.js'] },
    }),
    'packages/b/src/jest-setup.js': '',
    'packages/b/src/runner.js': '',
    'packages/b/src/hooks.js': '',
    'pytest.ini': '[pytest]\naddopts = -p src.plugin --strict\n',
    'src/plugin.py': '',
    'conftest.py': 'pytest_plugins = ["src.fixtures"]\n',
    'src/fixtures.py': '',
    // What the settings only name as the code under test is not theirs.
    'src/total.ts': '',
    'src/index.ts': "import './total.ts';\n",
  };
  assert.deepEqual(runs(files), [
    'packages/a/src/base.js',
    'packages/a/src/rules.js',
    'packages/b/src/hooks.js',
    'packages/b/src/jest-setup.js',
    'packages/b/src/runner.js',
    'src/fixtures.py',
    'src/plugin.py',
    'src/testing/once.ts',
    'src/testing/prepare.ts',
    'src/vitest-plugin.ts',
  ]);
});

test('a loop, an option, a module and a task crate name what a check runs', () => {
  const files = {
    'src/ci/a.mjs': '',
    'src/ci/b.mjs': '',
    'src/ci/notes.md': '',
    'src/reporter.mjs': '',
    'src/lint/no-any.js': '',
    'src/lint/no-eval.js': '',
    'src/hooks.py': '',
    'src/lib.rs': '',
    'xtask/src/main.rs': '',
    'xtask/src/check.rs': '',
  };
  for (const [command, paths] of [
    ['for f in src/ci/*.mjs; do node "$f"; done', ['src/ci/a.mjs', 'src/ci/b.mjs']],
    [
      'for f in src/ci/*.mjs\ndo\n  node --check "$f" && node "$f" --all\ndone',
      ['src/ci/a.mjs', 'src/ci/b.mjs'],
    ],
    // A loop that only looks at the files runs none of them.
    ['for f in src/ci/*.mjs; do wc -l "$f"; done', []],
    ['vitest run --reporter ./src/reporter.mjs', ['src/reporter.mjs']],
    ['eslint --rulesdir src/lint src', ['src/lint/no-any.js', 'src/lint/no-eval.js']],
    ['pytest -q -p src.hooks', ['src/hooks.py']],
    ['cargo xtask check', ['xtask/src/check.rs', 'xtask/src/main.rs']],
    ['cargo test', []],
  ] as const)
    assert.deepEqual(runs(files, [command]), paths, command);
});

test('a package of the project is followed by the names a check calls it', () => {
  const files = {
    'packages/check/package.json': JSON.stringify({ name: '@acme/check', bin: 'src/index.js' }),
    'packages/check/src/index.js': "import './rules.js';\n",
    'packages/check/src/rules.js': '',
    'packages/size/package.json': JSON.stringify({
      name: 'acme-size',
      bin: { 'size-it': './dist/cli.js', 'size-all': 'src/all.js' },
    }),
    'packages/size/src/cli.ts': '',
    'packages/size/src/all.js': '',
    'packages/lint/package.json': JSON.stringify({
      name: '@acme/lint',
      main: './dist/index.js',
      exports: {
        '.': { types: './dist/index.d.ts', import: './dist/index.js' },
        './*': './src/rules/*.ts',
      },
    }),
    'packages/lint/src/index.ts': '',
    'packages/lint/src/rules/no-any.ts': '',
    'packages/lint/src/other.ts': '',
    'packages/plugin/package.json': JSON.stringify({ name: 'eslint-plugin-acme' }),
    'packages/plugin/index.js': '',
    'packages/config/package.json': JSON.stringify({ name: 'eslint-config-acme' }),
    'packages/config/index.js': '',
    'packages/preset/package.json': JSON.stringify({ name: '@acme/preset' }),
    'packages/preset/jest-preset.js': '',
    'packages/more/package.json': JSON.stringify({
      name: 'more',
      directories: { bin: 'commands' },
    }),
    'packages/more/commands/more-checks': '',
    'packages/bare/package.json': JSON.stringify({ bin: 'run.js' }),
    'packages/bare/run.js': '',
    'packages/shop/package.json': JSON.stringify({ name: '@acme/shop', main: 'src/shop.ts' }),
    'packages/shop/src/shop.ts': '',
  };
  const check = ['packages/check/src/index.js'];
  const lint = ['packages/lint/src/index.ts', 'packages/lint/src/rules/no-any.ts'];
  const acme = ['packages/config/index.js', 'packages/plugin/index.js'];
  for (const [command, paths] of [
    ['check --all', check],
    ['npx check', check],
    ['pnpm exec check --all', check],
    ['CI=1 yarn check', check],
    ['npx @acme/check@latest', check],
    ['./node_modules/.bin/check src', check],
    ['node node_modules/@acme/check/src/rules.js', ['packages/check/src/rules.js']],
    ['size-it && size-all', ['packages/size/src/all.js', 'packages/size/src/cli.ts']],
    ['more-checks', ['packages/more/commands/more-checks']],
    ['pnpm -w check --all', check],
    ['npm exec -w packages/shop check', check],
    ['$(npm bin)/check src', check],
    ['node_modules\\.bin\\check.cmd src', check],
    ['node packages/check --all', check],
    ['cd packages/check && node .', check],
    ['node packages/bare', ['packages/bare/run.js']],
    ['npx --yes ./packages/check', check],
    ['node --import @acme/lint --test', lint],
    ['eslint --plugin acme src', acme],
    // A package under test is what the checks judge.
    ['pnpm --filter @acme/check test', []],
    ['pnpm --filter=@acme/shop build', []],
    ['npm -w @acme/check test', []],
    ['prettier --check packages/shop', []],
    ['echo checked', []],
  ] as const)
    assert.deepEqual(
      runs(files, [command]).filter((path) => !path.endsWith('package.json')),
      paths,
      command,
    );
  for (const [setting, paths] of [
    ["import rules from '@acme/lint';", lint],
    ["export default { plugins: ['acme'] };", acme],
    ["export default [...compat.extends('other', 'acme')];", acme],
    [
      "export default { reporters: [['dot', {}], ['@acme/check/src/rules', {}]] };",
      ['packages/check/src/rules.js'],
    ],
    ["export default { preset: '@acme/preset' };", ['packages/preset/jest-preset.js']],
    ["import check from '../packages/check';", []],
    ["import check from './packages/check';", check],
    ["export default { extends: ['plugin:@acme/lint/recommended'] };", lint],
    ["import { other } from '@acme/lint/src/other';", ['packages/lint/src/other.ts']],
    ["import { total } from 'elsewhere';", []],
  ] as const)
    assert.deepEqual(
      runs({ ...files, 'eslint.config.mjs': setting }).filter((path) => !path.endsWith('.json')),
      paths,
      setting,
    );
  // A list in YAML, a file that is one name, and a field of package.json that is one.
  for (const [path, text] of [
    ['.eslintrc.yml', 'root: true\nextends:\n  - other\n  - acme\nrules: {}\n'],
    ['.prettierrc', '"acme"\n'],
    ['package.json', '{ "prettier": "acme" }'],
  ])
    assert.deepEqual(runs({ ...files, [path]: text }), acme, path);
  // A script of the project may start it as a child, by itself or in a whole command.
  for (const [script, paths] of [
    ["spawnSync('check', ['--all']); // size-it later", check],
    ["execSync('npx check src');", check],
    ['execSync("cd packages/shop && CI=1 check src");', check],
    ['await $`pnpm -w check src`;', check],
    ["spawnSync('node', ['--import', '@acme/lint', '--test']);", lint],
    [
      "spawnSync('node', ['--import', 'eslint-plugin-acme', '--test']);",
      ['packages/plugin/index.js'],
    ],
    ["execSync('pnpm --filter @acme/check test');", []],
    ["console.log('nothing here'); // check it later", []],
    ["import { rules } from '@acme/check';", []],
  ] as const)
    assert.deepEqual(
      runs({ ...files, 'scripts/all.mjs': `${script}\n` }, ['node scripts/all.mjs']),
      [...paths, 'scripts/all.mjs'],
      script,
    );
  for (const [path, text] of [
    ['scripts/all.py', 'run("""\ncheck src\n""", shell=True)\n'],
    ['scripts/all.rb', 'puts %x(check src)\n'],
  ])
    assert.deepEqual(runs({ ...files, [path]: text }, [`sh -c "./${path}"`]), [...check, path]);
});

test('a short name that a package gives its own files leads to them', () => {
  const files = {
    'package.json': JSON.stringify({
      imports: {
        '#lint': './src/lint.js',
        '#rules/*': { types: './types/*.d.ts', default: './dist/rules/*.js' },
        '#shared': '@acme/shared',
        '#self': '#self',
      },
    }),
    'src/lint.js': '',
    'src/rules/no-any.ts': '',
    'src/rules/other.ts': '',
    'packages/shared/package.json': '{ "name": "@acme/shared", "main": "all.js" }',
    'packages/shared/all.js': '',
  };
  for (const [name, paths] of [
    ['#lint', ['src/lint.js']],
    ['#rules/no-any', ['src/rules/no-any.ts']],
    ['#shared', ['packages/shared/all.js']],
    ['#self', []],
    ['#lint/other', []],
  ] as const) {
    assert.deepEqual(runs({ ...files, 'eslint.config.mjs': `import it from '${name}';\n` }), paths);
    assert.deepEqual(runs(files, [`node --import "${name}" --test`]), paths);
  }
});

test('a recipe that hides its command still names what it runs', () => {
  const files = {
    'package.json': '{ "scripts": { "verify": "node src/verify.mjs" } }',
    'packages/check/package.json': '{ "name": "acme-check", "bin": "src/index.js" }',
    'packages/check/src/index.js': '',
    'src/gate.mjs': '',
    'src/gate.sh': '',
    'src/verify.mjs': '',
  };
  for (const [recipe, path] of [
    ['@node src/gate.mjs', 'src/gate.mjs'],
    ['@./src/gate.sh', 'src/gate.sh'],
    ['@npm run verify', 'src/verify.mjs'],
    ['@acme-check src', 'packages/check/src/index.js'],
  ])
    assert.deepEqual(runs({ ...files, Makefile: `test:\n\t${recipe}\n` }), [path], recipe);
});

test('a new file that takes the place a check looks at first counts', () => {
  const files = { 'scripts/check/index.js': '' };
  assert.deepEqual(runs(files, ['node scripts/check'], ['scripts/check.js']), ['scripts/check.js']);
});

test('a file of marks that nothing closes is read in a moment', () => {
  const size = 256 * 1024;
  for (const [path, mark] of [
    ['scripts/check.mjs', '\\"'],
    ['scripts/check.mjs', '\\`'],
    ['scripts/check.mjs', '${'],
    ['scripts/check.sh', 'pytest '],
    ['eslint.config.mjs', 'extends: "\\"'],
  ]) {
    const start = performance.now();
    runs({ [path]: mark.repeat(size / mark.length) }, [`sh -c "./${path}"`]);
    assert.ok(performance.now() - start < 3000, `${path} of ${mark}`);
  }
});

test('checks that run more files than one landing follows are not known whole', () => {
  const steps = Array.from({ length: 1050 }, (_, index) => `ci/${index}.sh`);
  const files: Record<string, string> = {
    ...workflow('run: sh ci/all.sh'),
    'ci/all.sh': steps.map((step) => `sh ${step}`).join('\n'),
    ...Object.fromEntries(steps.map((step) => [step, ''])),
  };
  const found = checkFiles(
    {
      paths: Object.keys(files),
      read: (paths) => new Map(paths.map((path) => [path, files[path]])),
    },
    [],
    [],
  );
  assert.equal(found.whole, false);
});
