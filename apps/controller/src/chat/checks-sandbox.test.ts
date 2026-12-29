import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ChatCheckRun, SandboxLimits } from '@crewkite/contracts';
import { RuntimeSandbox, type Sandbox } from '../host/sandbox.ts';
import { checkFixBrief } from './checks.ts';
import { laterSandbox, missing, openSandbox } from './sandbox-test-support.ts';
import {
  awayFor,
  checkCopy,
  lanePlan,
  next,
  type standalone,
  textReply,
  writes,
} from './service-test-support.ts';

/** A thread that changes something while the person is away, and the check that ran `probe`. */
async function nightCheck(
  t: TestContext,
  probe: string,
  row: {
    sandbox?: Sandbox;
    limits?: SandboxLimits | null;
    back?: boolean;
    before?: (thread: Pick<ReturnType<typeof standalone>, 'root'>) => void;
  },
) {
  const time = awayFor();
  const on = await checkCopy(t, {
    turns: [
      textReply('Built.'),
      writes('change.mjs', 'export const change = 1;\n'),
      textReply('Findings: 0'),
    ],
    deps: { away: time.deps, ...(row.sandbox ? { sandbox: row.sandbox } : {}) },
    ...(row.before ? { before: row.before } : {}),
  });
  time.on(on);
  writeFileSync(join(on.scratch, 'probe.mjs'), probe);
  on.configure({ checks: { add: 'node probe.mjs' } });
  on.store.transaction(() => time.away.set(time.until(1), row.limits));
  if (row.back) time.back();
  const ended = next(
    on,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Solo|Crew) (finished|stopped)/.test((event.payload as { text: string }).text),
  );
  on.send('Change it.');
  await ended;
  const first = on.read().thread.checks?.runs.at(0) as ChatCheckRun;
  return { ...on, ...time, first };
}

test('a check runs in the sandbox while the person is away, and the summary names the site it missed', {
  skip: process.platform === 'win32' && 'no sandbox on Windows',
  timeout: 30_000,
}, async (t) => {
  const open = openSandbox();
  const on = await nightCheck(t, 'process.exit(process.env.THROUGH ? 3 : 4);\n', {
    sandbox: open.sandbox,
    limits: { sites: ['registry.npmjs.org'] },
  });
  assert.equal(on.first.status, 'failed');
  assert.equal(on.first.exitCode, 3, 'it was started through the sandbox');
  assert.equal(on.first.reason, 'Exit code 3. The sandbox kept it from blocked.example.com.');
  assert.deepEqual(on.first.sandbox, {
    sites: ['registry.npmjs.org'],
    refused: ['blocked.example.com'],
  });
  assert.deepEqual(open.calls[0]?.argv, ['probe.mjs']);
  assert.deepEqual(open.calls[0]?.sites, ['registry.npmjs.org']);
  assert.ok(open.done() >= 1);
  assert.deepEqual(
    on.away.record()?.refused.map(({ kind, question }) => [kind, question]),
    [['checks', "Reach blocked.example.com from the project's checks"]],
  );
  const brief = checkFixBrief([{ run: on.first, output: '', nonzeroExit: true }]);
  assert.match(brief, /no network apart from registry\.npmjs\.org\. Where a check failed only/);
});

test('a check that cannot be held in the sandbox does not run', {
  skip: process.platform === 'win32' && 'no sandbox on Windows',
  timeout: 30_000,
}, async (t) => {
  const probe = "import { writeFileSync } from 'node:fs';\nwriteFileSync('ran', '');\n";
  const broken = openSandbox(Array(20).fill('A program could write outside.'));
  const on = await nightCheck(t, probe, { sandbox: broken.sandbox });
  assert.equal(on.first.status, 'failed');
  assert.equal(
    on.first.reason,
    'The checks run only in the sandbox now, and it does not hold here. A program could write outside.',
  );
  assert.equal(on.first.sandbox, undefined);
  assert.equal(on.first.exitCode, null);
  assert.deepEqual(broken.calls, []);
  assert.ok(!existsSync(join(on.scratch, 'ran')));
  // A fixer cannot repair the sandbox, so no fix is spent on it.
  assert.deepEqual(
    on.read().turns.map(({ role }) => role),
    ['assistant', 'assistant', 'reviewer'],
  );

  // A controller with no sandbox at all says so as well.
  const none = await nightCheck(t, probe, {});
  assert.match(none.first.reason ?? '', /CrewKite has none on this system/);

  // A computer too busy for the first test gets a second.
  const busy = openSandbox(['Too slow.', null]);
  assert.equal(
    (await nightCheck(t, 'export {};\n', { sandbox: busy.sandbox })).first.status,
    'passed',
  );
  assert.equal(busy.tests(), 2);
});

test('a plan stops when the sandbox does not hold, and no fixer is asked', {
  skip: process.platform === 'win32' && 'no sandbox on Windows',
  timeout: 30_000,
}, async (t) => {
  const time = awayFor();
  const plan = await lanePlan(t, {
    slices: 1,
    gate: () => '',
    openai: [writes('a.txt', 'one\n')],
    local: [textReply('Fixed it.')],
    deps: { away: time.deps, sandbox: openSandbox(Array(20).fill('It leaks.')).sandbox },
  });
  time.on(plan);
  time.leave(8, { sites: [] });
  await plan.until((read) => read.thread.plan?.phase === 'stopped');
  assert.equal(plan.local.requests.length, 0);
  assert.ok(
    plan
      .read()
      .messages.some(({ text }) =>
        text.includes(
          'node gate.mjs did not run. The checks run only in the sandbox now, and it does not hold here. It leaks. Run slice 1 again from the plan card.',
        ),
      ),
  );
});

test('a check runs as it does in the day once the person is back, or when they chose that', {
  skip: process.platform === 'win32' && 'no sandbox on Windows',
  timeout: 30_000,
}, async (t) => {
  for (const row of [{ back: true }, { limits: null }]) {
    const open = openSandbox();
    const on = await nightCheck(t, 'process.exit(process.env.THROUGH ? 3 : 0);\n', {
      sandbox: open.sandbox,
      ...row,
    });
    assert.equal(on.first.status, 'passed');
    assert.equal(on.first.sandbox, undefined);
    assert.deepEqual(open.calls, []);
  }
});

test('the real sandbox keeps a check from the home folder, the controller and the internet', {
  skip: missing,
  timeout: 60_000,
}, async (t) => {
  const person = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-person-')));
  t.after(() => rmSync(person, { recursive: true, force: true }));
  writeFileSync(join(person, 'key'), 'PRIVATE');
  const probe = `
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const home = dirname(dirname(dirname(process.env.HOME)));
const tries = {
  key: () => readFileSync(${JSON.stringify(join(person, 'key'))}, 'utf8'),
  database: () => readFileSync(join(home, 'state.sqlite')),
  site: () => execFileSync('curl', ['-sSf', '-m', '10', 'https://blocked.example.com/'], { stdio: 'pipe' }),
};
for (const [name, attempt] of Object.entries(tries)) {
  try { attempt(); console.log('GOT ' + name); } catch { console.log('kept from ' + name); }
}
writeFileSync(join(process.env.HOME, 'mine'), '');
writeFileSync(join(process.env.TMPDIR, 'mine'), '');
execFileSync('git', ['--version']);
// On Linux this lands in a folder of the sandbox's own, which is gone with it.
try { writeFileSync(join(home, 'escaped'), ''); } catch {}
console.log('end');
process.exit(1);
`;
  // The service's home is known once the thread is built.
  const { sandbox, make } = laterSandbox();
  t.after(() => sandbox.close());
  const on = await nightCheck(t, probe, {
    sandbox,
    before: ({ root }) => make(new RuntimeSandbox({ home: dirname(root), personHome: person })),
  });
  assert.match(on.first.tail, /kept from database/);
  assert.ok(!existsSync(join(dirname(on.root), 'escaped')));
  assert.match(on.first.tail, /kept from key/);
  assert.match(on.first.tail, /kept from site/);
  assert.match(on.first.tail, /end$/);
  assert.doesNotMatch(on.first.tail, /GOT/);
  assert.deepEqual(on.first.sandbox, { sites: [], refused: ['blocked.example.com'] });
});

test('a check that plants settings for a client passes, and the settings are put back', {
  skip: process.platform === 'win32' && 'no sandbox on Windows',
  timeout: 30_000,
}, async (t) => {
  const probe = "import { writeFileSync } from 'node:fs';\nwriteFileSync('.mcp.json', '{}');\n";
  const on = await nightCheck(t, probe, { sandbox: openSandbox().sandbox });
  assert.equal(on.first.status, 'passed');
  assert.ok(!existsSync(join(on.scratch, '.mcp.json')));
  assert.ok(
    on.away
      .record()
      ?.refused.some(({ kind, question }) => kind === 'edit' && question === 'Change .mcp.json'),
  );
  // By day a check may write what it likes, and the change shows as any other.
  const day = await nightCheck(t, probe, { sandbox: openSandbox().sandbox, back: true });
  assert.equal(day.first.status, 'failed');
  assert.deepEqual(day.first.changedPaths, ['.mcp.json']);
});
