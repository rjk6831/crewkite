import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import { CLEAN, git, landingWorld, pick, SUM, says, writes } from './landing-test-support.ts';

const timeout = 60_000;
const limits = (patch: Partial<typeof DEFAULT_LANDING_POLICY.limits>) => ({
  limits: { ...DEFAULT_LANDING_POLICY.limits, ...patch },
});
const WRONG = 'export const total = (items) => items.length * 2;\n';

test('a failed check goes to the fixer with its output, and the fix is reviewed and checked again', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': WRONG }), writes({ 'src/total.mjs': SUM })],
  });
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.repairs, 1);
  assert.match(w.openai.requests[1].prompt, /^> total\(\[1, 2\]\) is 4$/m);
  assert.equal(w.anthropic.requests.length, 2);
  assert.equal(git(w.bare, 'show', 'main:src/total.mjs'), SUM.trim());
});

test('a change the loop cannot repair is held once the repairs are used', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [2, 3, 4, 5, 6].map((factor) =>
      writes({ 'src/total.mjs': `export const total = (items) => items.length * ${factor};\n` }),
    ),
  });
  const landing = await w.work();
  assert.equal(landing.state, 'held');
  assert.equal(landing.repairs, 2);
  assert.match(landing.reason ?? '', /failed\. It used its 2 repairs\.$/);
  assert.equal(w.openai.requests.length, 3);
  assert.deepEqual(w.writes(), []);
});

test('a check that fails on GitHub is repaired on the same pull request', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM }), writes({ 'src/round.mjs': 'export {};\n' })],
  });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const [first] = w.landings();
  w.hub({
    checks: {
      [first.commit as string]: [{ name: 'verify', conclusion: 'failure' }],
      '*': [{ name: 'verify' }],
    },
  });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.repairs, 1);
  assert.equal(w.hub().pulls.length, 1);
  assert.equal(git(w.bare, 'rev-parse', `${landing.commit}^`), first.commit);
  assert.equal(w.writes().at(-1)?.input?.sha, landing.commit);
});

test('a base that moved goes into the change, and an unchanged review carries over', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })] });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const moved = w.pushToMain({ 'src/other.mjs': 'export const OTHER = 1;\n' });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.onto, moved);
  assert.equal(landing.updates, 1);
  assert.equal(landing.repairs, 0);
  assert.equal(w.anthropic.requests.length, 1);
  assert.equal(git(w.bare, 'show', 'main:src/other.mjs'), 'export const OTHER = 1;');
  assert.equal(git(w.bare, 'show', 'main:src/total.mjs'), SUM.trim());
});

test('a base that changes what the change does is reviewed again', { timeout }, async (t) => {
  const tax = { 'src/tax.mjs': 'export const TAX = 20;\n' };
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM, ...tax })] });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  w.pushToMain(tax);
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.repairs, 1);
  assert.equal(w.anthropic.requests.length, 2);
});

test('a base that conflicts is resolved by one fix, and every gate runs again', {
  timeout,
}, async (t) => {
  const both =
    'export const total = (items) => items.reduce((sum, item) => sum + item, 0);\nexport const count = (items) => items.length;\n';
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM }), writes({ 'src/total.mjs': both })],
  });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  w.pushToMain({
    'src/total.mjs':
      'export const total = (items) => items.length + 0;\nexport const count = (items) => items.length;\n',
  });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', `${landing.reason}\n${w.events(landing.id).join('\n')}`);
  assert.equal(landing.repairs, 1);
  assert.equal(git(w.bare, 'show', 'main:src/total.mjs'), both.trim());
});

test('a repair starts no turn on a provider below the floor, or on one that shows no reading', {
  timeout,
}, async (t) => {
  for (const [left, reason] of [
    [12, /OpenAI has 80% left|Anthropic has 12% left, and the rules keep 20%\.$/],
    [null, /Anthropic shows no usage reading/],
  ] as const) {
    const w = await landingWorld(t, {
      builder: [writes({ 'src/total.mjs': WRONG }), writes({ 'src/total.mjs': SUM })],
      reviewerLeft: left,
    });
    const landing = await w.work();
    assert.equal(landing.state, 'held');
    assert.match(landing.reason ?? '', reason);
    assert.equal(w.openai.requests.length, 1);
  }
});

test('open findings after the crew are repaired once more, then held', { timeout }, async (t) => {
  const open = says('src/total.mjs:1 rounds the wrong way.\n\nFindings: 1');
  const w = await landingWorld(t, {
    builder: [1, 2, 3, 4, 5, 6].map((n) =>
      writes({ 'src/total.mjs': SUM, 'src/round.mjs': `export const ROUND = ${n};\n` }),
    ),
    reviewer: [open],
    policy: limits({ repairs: 1 }),
  });
  const landing = await w.work();
  assert.equal(landing.state, 'held');
  assert.equal(landing.repairs, 1);
  assert.match(landing.reason ?? '', /^The review left 1 open finding\. It used its 1 repair\.$/);
  assert.deepEqual(w.writes(), []);
});

test('praise with no count of findings starts nothing, and a landing asks for one review more', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM })],
    reviewer: [says('Looks good to me.')],
  });
  const stopped = w.thread(({ crewChain }) => crewChain?.step === 'stopped');
  w.send('Sum the order.');
  await stopped;
  assert.deepEqual(w.landings(), []);
  const asked = w.anthropic.requests.length;
  const end = w.ended();
  assert.equal(w.command('StartLanding', { taskId: w.taskId }).outcome, 'applied');
  const landing = await end;
  assert.equal(landing.state, 'held');
  assert.equal(landing.repairs, 1);
  // The review, and the crew's one request for the missing count.
  assert.equal(w.anthropic.requests.length, asked + 2);
  assert.match(landing.reason ?? '', /did not end with a count of findings/);
  assert.deepEqual(w.writes(), []);
});

test('a change the rules keep for the person spends no review first', { timeout }, async (t) => {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM, Dockerfile: 'FROM scratch\n' })],
    reviewer: [says('Looks good to me.')],
  });
  const stopped = w.thread(({ crewChain }) => crewChain?.step === 'stopped');
  w.send('Sum the order.');
  await stopped;
  const asked = w.anthropic.requests.length;
  const end = w.ended();
  assert.equal(w.command('StartLanding', { taskId: w.taskId }).outcome, 'applied');
  const landing = await end;
  assert.deepEqual(
    landing.findings.map(({ rule }) => rule),
    ['deploy'],
  );
  assert.equal(landing.repairs, 0);
  assert.equal(w.anthropic.requests.length, asked);
});

test('time and the count of merges per day both end a landing', { timeout }, async (t) => {
  const slow = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM })],
    policy: limits({ minutes: 5 }),
  });
  slow.hub({ checks: { '*': [{ name: 'verify', status: 'in_progress', conclusion: null }] } });
  const late = await slow.work();
  assert.equal(late.state, 'held');
  assert.equal(late.reason, 'It took longer than 5 minutes.');

  const w = await landingWorld(t, {
    builder: [
      writes({ 'src/total.mjs': SUM }),
      writes({ 'src/tax.mjs': 'export const TAX = 20;\n' }),
    ],
    reviewer: [CLEAN],
    policy: limits({ perDay: 1 }),
  });
  assert.equal((await w.work()).state, 'landed');
  const second = await w.work('Add the tax.');
  assert.equal(second.state, 'held');
  assert.equal(second.reason, '1 landing merged today, which is the limit.');
  assert.equal(w.writes().filter(({ method }) => method === 'PUT').length, 1);
});

test("a landing's repair never starts another landing with a clock and repairs of its own", {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [2, 3, 4, 5, 6].map((factor) =>
      writes({ 'src/total.mjs': `export const total = (items) => items.length * ${factor};\n` }),
    ),
    policy: limits({ repairs: 1, minutes: 5 }),
  });
  const repairing = w.thread(
    ({ crewChain, activeTurnId }) => !!crewChain?.landing && !!activeTurnId,
  );
  const end = w.ended();
  w.send('Sum the order.');
  await repairing;
  const free = w.thread(({ crewChain }) => crewChain?.step === 'finished');
  w.pass(6);
  const landing = await end;
  assert.equal(landing.state, 'held');
  assert.equal(landing.reason, 'It took longer than 5 minutes.');
  await free;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(w.landings().length, 1);
  assert.equal(w.openai.requests.length, 2);

  // The person's next message is work of its own, and so is a landing they start.
  const next = await w.work('Count twice.');
  assert.notEqual(next.id, landing.id);
});

test('a reviewer that wrote the change is not called independent after the base moved', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM }), CLEAN],
    crew: { name: 'Alone', members: [{ role: 'builder' as const, selection: pick('openai') }] },
    policy: { reviewer: 'any' },
  });
  const moved = w.pushToMain({ 'src/other.mjs': 'export const OTHER = 1;\n' });
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.onto, moved);
  const [pull] = w.hub().pulls;
  assert.doesNotMatch(pull.body, /wrote none of it/);
});
