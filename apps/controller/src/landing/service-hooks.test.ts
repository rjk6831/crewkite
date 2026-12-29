import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  type LandingGate,
  type LandingPolicy,
  landingLoosens,
  NO_LANDING_HOOKS,
} from '@crewkite/contracts';
import { landingWorld, SUM, writes } from './landing-test-support.ts';

const timeout = 60_000;
const skip = process.platform === 'win32' && 'A hook is a program with a POSIX path.';

/** A world whose hooks are shell scripts the test writes, each noting what it was asked. */
async function hooked(
  t: TestContext,
  scripts: Partial<Record<LandingGate, string>>,
  policy: Partial<LandingPolicy> = {},
) {
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })], policy });
  const folder = join(w.directory, 'mine');
  mkdirSync(folder);
  const file = (gate: LandingGate) => join(folder, `may-${gate}`);
  const hooks: LandingPolicy['hooks'] = { ...NO_LANDING_HOOKS };
  for (const [gate, body] of Object.entries(scripts) as [LandingGate, string][]) {
    writeFileSync(file(gate), `#!/bin/sh\ncp "$1" "$0.asked"\n${body}\n`, { mode: 0o700 });
    hooks[gate] = { path: file(gate), sha256: null };
  }
  const saved = w.save({ ...w.policy, hooks });
  assert.equal(saved.outcome, 'applied', saved.next);
  const asked = (gate: LandingGate) =>
    existsSync(`${file(gate)}.asked`)
      ? JSON.parse(readFileSync(`${file(gate)}.asked`, 'utf8'))
      : null;
  return { w, asked, file, hooks };
}
const DEPLOY = { level: 'deploy', workflow: 'release.yml' } as const;

test('each hook is asked right before its gate, with the exact commit, and is on record', {
  timeout,
  skip,
}, async (t) => {
  const { w, asked, file } = await hooked(
    t,
    { push: 'exit 0', merge: 'exit 0', deploy: 'exit 0' },
    DEPLOY,
  );
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  const push = asked('push');
  assert.deepEqual(
    { ...push, record: null },
    {
      version: 1,
      gate: 'push',
      landing: landing.id,
      title: 'Sum the order total',
      project: { name: 'demo-shop', path: w.root },
      repository: { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' },
      base: 'main',
      branch: landing.branch,
      onto: landing.onto,
      commit: landing.commit,
      files: ['src/total.mjs'],
      fileCount: 1,
      pullRequest: null,
      workflow: null,
      takesBack: false,
      nightPass: false,
      record: null,
    },
  );
  assert.match(push.record, /^[a-f0-9]{64}$/);
  const merge = asked('merge');
  assert.deepEqual(
    [merge.gate, merge.commit, merge.pullRequest],
    ['merge', landing.commit, landing.pr?.url],
  );
  const deploy = asked('deploy');
  assert.deepEqual(
    [deploy.gate, deploy.commit, deploy.workflow],
    ['deploy', landing.mergeCommit, 'release.yml'],
  );
  const lines = w.landing().records.events(landing.id);
  for (const gate of ['push', 'merge', 'deploy'] as const) {
    const line = lines.find(({ text }) => text === `Your ${gate} hook let it go on.`);
    const pin = landing.policy.hooks[gate];
    assert.deepEqual(line?.facts, [
      { name: 'hook', value: `${file(gate)}, fingerprint ${pin?.sha256}` },
    ]);
  }
  // Nothing of a question stays behind.
  assert.deepEqual(readdirSync(join(w.directory, 'crewkite', 'landing-hooks')), []);
});

for (const [gate, writesDone, says] of [
  ['push', [], 'Your push hook stopped it: Not before Monday.'],
  ['merge', ['POST'], 'Your merge hook stopped it: Not before Monday.'],
  [
    'deploy',
    ['POST', 'PUT'],
    'The merge is done and the deploy did not start. Your deploy hook stopped it: Not before Monday.',
  ],
] as const)
  test(`a ${gate} hook that says no holds the change there`, { timeout, skip }, async (t) => {
    const { w, asked } = await hooked(
      t,
      { [gate]: 'echo "Asked."\necho "Not before Monday." >&2\nexit 3' },
      DEPLOY,
    );
    const landing = await w.work();
    assert.equal(landing.state, 'held');
    assert.equal(landing.reason, says);
    assert.ok(asked(gate));
    assert.deepEqual(
      w.writes().map(({ method }) => method),
      writesDone,
    );
  });

test('a hook that changed, went away or cannot start stops the change', {
  timeout,
  skip,
}, async (t) => {
  const { w, asked, file } = await hooked(t, { push: 'exit 1' });
  writeFileSync(file('push'), '#!/bin/sh\nexit 0\n');
  const landing = await w.work();
  assert.equal(landing.state, 'held');
  assert.equal(
    landing.reason,
    `Your push hook is not the file you saved these rules with. Look at ${file('push')}, then save the rules again.`,
  );
  assert.equal(asked('push'), null);
  assert.deepEqual(w.writes(), []);
});

test('a pause while a hook is asked ends the landing, whatever the hook then says', {
  timeout,
  skip,
}, async (t) => {
  const { w, asked, file } = await hooked(t, {
    push: 'while [ ! -e "$0.go" ]; do sleep 0.05; done\nexit 0',
  });
  const end = w.ended();
  w.send('Sum the order.');
  await w.until(() => asked('push') !== null);
  w.command('PauseLanding', { projectId: w.project.id });
  const landing = await end;
  assert.equal(landing.reason, 'You paused landing.');
  const before = w.landing().records.events(landing.id).length;
  writeFileSync(`${file('push')}.go`, '');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(w.writes(), []);
  assert.equal(w.landing().records.events(landing.id).length, before);
});

test('a hook is a program outside every folder a model writes in', { timeout, skip }, async (t) => {
  const { w, file, hooks } = await hooked(t, { push: 'exit 0' });
  const save = (path: string, level: LandingPolicy['level'] = 'merge') =>
    w.save({ ...w.policy, level, hooks: { ...hooks, push: { path, sha256: null } } });
  const inside = join(w.root, 'gate');
  writeFileSync(inside, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.match(save(inside).next ?? '', /It lies in a project or in a folder of CrewKite/);
  const plain = join(w.directory, 'mine', 'plain');
  writeFileSync(plain, 'exit 0\n', { mode: 0o600 });
  assert.match(save(plain).next ?? '', /This is no program CrewKite can start/);
  assert.match(save(join(w.directory, 'mine')).next ?? '', /This is no program/);
  chmodSync(plain, 0o722);
  assert.match(save(plain).next ?? '', /Other accounts on this computer can change it/);
  // The rules saved before stand, and switching landing off never needs the program.
  assert.equal(w.landing().records.policy(w.project.id).policy.hooks.push?.path, file('push'));
  assert.equal(save(plain, 'off').outcome, 'applied');
  assert.deepEqual(w.landing().records.policy(w.project.id).policy.hooks, NO_LANDING_HOOKS);
});

test('setting, changing or taking a hook away is a looser rule', () => {
  const hook = { path: '/usr/local/bin/may-push', sha256: 'a'.repeat(64) };
  const none = { level: 'merge', hooks: NO_LANDING_HOOKS };
  const base = {
    remote: 'origin',
    base: 'main',
    repository: null,
    allow: [],
    hold: [],
    checks: [],
    sites: [],
    reviewer: 'any',
    tests: 'hold',
    dependencies: 'hold',
    scheduled: false,
    limits: {
      repairs: 2,
      minutes: 60,
      perDay: 5,
      files: 40,
      lines: 1000,
      usageLeft: 20,
      spotCheck: 0,
    },
    workflow: null,
    scanner: null,
  };
  const rules = (push: typeof hook | null) =>
    ({ ...base, ...none, hooks: { ...NO_LANDING_HOOKS, push } }) as LandingPolicy;
  assert.equal(landingLoosens(rules(hook), rules({ ...hook })), false);
  assert.equal(landingLoosens(rules(null), rules(hook)), true);
  assert.equal(landingLoosens(rules(hook), rules(null)), true);
  assert.equal(landingLoosens(rules(hook), rules({ ...hook, sha256: 'b'.repeat(64) })), true);
});
