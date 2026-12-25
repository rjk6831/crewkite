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

test('a new file that takes the place a check looks at first counts', () => {
  const files = { 'scripts/check/index.js': '' };
  assert.deepEqual(runs(files, ['node scripts/check'], ['scripts/check.js']), ['scripts/check.js']);
});

test('checks that run more files than one landing follows are not known whole', () => {
  const steps = Array.from({ length: 450 }, (_, index) => `ci/${index}.sh`);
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
