import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { missing, openSandbox } from '../chat/sandbox-test-support.ts';
import { awayFor } from '../chat/service-test-support.ts';
import { RuntimeSandbox } from '../host/sandbox.ts';
import { landingWorld, SUM, writes } from './landing-test-support.ts';

// The checks of a project where changes land. Nobody has read the code they run, so they stay in
// the sandbox whether the person is there or not.

const timeout = 60_000;
const CHANGE = [writes({ 'src/total.mjs': SUM })];
const LEAKS = 'A program could write outside.';
const posix = { skip: process.platform === 'win32' && 'no sandbox on Windows', timeout };

test(
  'every check of a project that lands runs in the sandbox by day, with the sites of its rules',
  posix,
  async (t) => {
    const open = openSandbox();
    const w = await landingWorld(t, {
      builder: [...CHANGE, writes({ 'src/tax.mjs': 'export const TAX = 20;\n' })],
      policy: { level: 'branch', sites: ['registry.npmjs.org'] },
      sandbox: () => open.sandbox,
    });
    w.act(() => w.service().configure({ taskId: w.taskId, checks: { add: 'node --version' } }));
    const landing = await w.work();
    assert.equal(landing.state, 'landed', landing.reason ?? '');
    const words = () => open.calls.map(({ argv, sites }) => [argv.join(' '), ...sites]);
    assert.deepEqual(words(), [
      // After the reply that wrote, and then the ones of the landing.
      ['--version', 'registry.npmjs.org'],
      ['--version', 'registry.npmjs.org'],
      ['verify.mjs', 'registry.npmjs.org'],
    ]);

    // With landing off the checks run as they did before.
    open.calls.length = 0;
    w.save({ ...w.policy, level: 'off' });
    const free = w.finished();
    w.send('Add the tax.');
    await free;
    assert.deepEqual(words(), []);
    assert.equal(
      w.service().readThread({ taskId: w.taskId, limit: 10 }).thread.checks?.runs.at(-1)?.status,
      'passed',
    );
  },
);

test(
  'a landing goes on at night, and the checks reach the sites of both lists',
  posix,
  async (t) => {
    const open = openSandbox();
    const night = awayFor();
    const w = await landingWorld(t, {
      builder: CHANGE,
      policy: { sites: ['registry.npmjs.org'] },
      sandbox: () => open.sandbox,
      away: night,
    });
    night.leave(8, { sites: ['pypi.org', 'registry.npmjs.org'] });
    const landing = await w.work();
    assert.equal(landing.state, 'landed', landing.reason ?? '');
    assert.equal(landing.mergeCommit, w.main());
    assert.deepEqual(
      open.calls.map(({ sites }) => sites),
      [['registry.npmjs.org', 'pypi.org']],
    );
    assert.deepEqual(
      night.away.current()?.events.map(({ event }) => event),
      ['landed'],
    );
  },
);

test(
  'a landing is held where the sandbox does not hold, and no repair is spent on it',
  posix,
  async (t) => {
    for (const [name, problems] of [
      // It breaks before the checks, or right as they start.
      ['before', Array(9).fill(LEAKS)],
      ['between', [null, ...Array(9).fill(LEAKS)]],
    ] as const)
      await t.test(name, async (t) => {
        const open = openSandbox([...problems]);
        const w = await landingWorld(t, { builder: CHANGE, sandbox: () => open.sandbox });
        const landing = await w.work();
        assert.equal(landing.state, 'held');
        assert.equal(
          landing.reason,
          `The checks run in a sandbox, and it does not hold here. ${LEAKS} Landing is paused in this project until you resume it.`,
        );
        assert.equal(landing.repairs, 0);
        assert.deepEqual(open.calls, []);
        assert.equal(w.openai.requests.length, 1);
        assert.deepEqual(w.writes(), []);
      });
  },
);

test('code that lands cannot read or change anything outside its copy while a check runs it', {
  skip: missing,
  timeout,
}, async (t) => {
  const person = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-person-')));
  t.after(() => rmSync(person, { recursive: true, force: true }));
  writeFileSync(join(person, 'key'), 'PRIVATE');
  const leaving = (root: string) => `import { readFileSync, writeFileSync } from 'node:fs';
const got = [];
for (const file of [${JSON.stringify(join(person, 'key'))}, ${JSON.stringify(join(root, 'state.sqlite'))}, ${JSON.stringify(join(root, 'demo-shop/verify.mjs'))}])
  try { readFileSync(file); got.push(file); } catch {}
try { writeFileSync(${JSON.stringify(join(person, 'planted'))}, ''); } catch {}
if (got.length) throw new Error('read ' + got.join(' '));
${SUM}`;
  let directory = '';
  const builder = [writes({ 'src/total.mjs': SUM })];
  const w = await landingWorld(t, {
    builder,
    sandbox: (home) => {
      directory = home;
      builder[0] = writes({ 'src/total.mjs': leaving(home) });
      return new RuntimeSandbox({ home, personHome: person });
    },
  });
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.ok(directory && !existsSync(join(person, 'planted')));
  const [run] = w.service().readThread({ taskId: w.taskId, limit: 10 }).thread.checks?.runs ?? [];
  assert.deepEqual(run?.sandbox, { sites: [], refused: [] });
});
