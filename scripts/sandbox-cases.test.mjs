import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { outcomeOf, SANDBOX_CASES, sandboxOutcomes, sandboxRequired } from './sandbox-cases.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('the list names every test that a missing sandbox tool skips', () => {
  const found = {};
  for (const path of globSync('apps/**/*.test.ts', {
    cwd: root,
    exclude: ['**/node_modules/**'],
  })) {
    const text = readFileSync(`${root}/${path}`, 'utf8');
    const uses = text.split('skip: missing').length - 1;
    if (!uses) continue;
    const names = [...text.matchAll(/^test\('([^']+)', \{\n\s+skip: missing,/gm)].map(
      ([, name]) => name,
    );
    assert.equal(names.length, uses, `${path} skips a test this check cannot read`);
    found[path.replaceAll('\\', '/')] = names;
  }
  assert.deepEqual(found, SANDBOX_CASES);
});

test('a sandbox test counts only when it ran and passed, in the files of this run', () => {
  const [[file, [name]], [other]] = Object.entries(SANDBOX_CASES);
  const outcome = (event) =>
    sandboxOutcomes([file], new Map([[file, new Map(event ? [[name, outcomeOf(event)]] : [])]]));
  assert.deepEqual(outcome({ details: { passed: true } }), [{ file, name, outcome: 'passed' }]);
  assert.equal(outcome({ details: { passed: true }, skip: 'no socat' })[0].outcome, 'skipped');
  assert.equal(outcome({ details: { passed: true }, skip: true })[0].outcome, 'skipped');
  assert.equal(outcome({ details: { passed: true }, todo: true })[0].outcome, 'todo');
  assert.equal(outcome({ details: { passed: false } })[0].outcome, 'failed');
  assert.equal(outcome(null)[0].outcome, 'not run');
  assert.deepEqual(sandboxOutcomes([], new Map()), []);
  assert.ok(sandboxOutcomes([other], new Map()).every((entry) => entry.outcome === 'not run'));
  const bridge = 'apps/controller/src/host/sandbox-bridge.test.ts';
  assert.equal(sandboxOutcomes([bridge], new Map(), 'linux').length, 1);
  assert.deepEqual(sandboxOutcomes([bridge], new Map(), 'darwin'), []);
  assert.equal(sandboxRequired({ CREWKITE_SANDBOX_TESTS: 'required' }), true);
  assert.equal(sandboxRequired({}), false);
});

test('a run that has to prove the sandbox stops where its tools are missing', {
  skip: process.platform !== 'linux' && 'only Linux needs tools of its own',
}, () => {
  const load = (env) =>
    spawnSync(
      process.execPath,
      ['-e', "import('./apps/controller/src/host/sandbox-test-support.ts')"],
      { cwd: root, env: { PATH: '/nowhere', HOME: root, ...env }, encoding: 'utf8' },
    );
  const required = load({ CREWKITE_SANDBOX_TESTS: 'required' });
  assert.notEqual(required.status, 0);
  assert.match(required.stderr, /has to test the real sandbox and cannot: .*bubblewrap/);
  const free = load({});
  assert.equal(free.status, 0, free.stderr);
});
