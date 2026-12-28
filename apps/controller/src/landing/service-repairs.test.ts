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
    [
      12,
      /Anthropic has 12% left, and the rules keep 20%\. Landing is paused in this project until you resume it\.$/,
    ],
    [null, /Anthropic shows no usage reading, so there is no telling what a repair leaves\.$/],
  ] as const) {
    const w = await landingWorld(t, {
      builder: [writes({ 'src/total.mjs': WRONG }), writes({ 'src/total.mjs': SUM })],
      reviewerLeft: left,
    });
    const landing = await w.work();
    assert.equal(landing.state, 'held');
    assert.match(landing.reason ?? '', reason);
    assert.equal(w.openai.requests.length, 1);
    // What the rules keep is spent, so the project stops. A missing reading says nothing is spent.
    assert.equal(
      w.landing().records.pause(w.project.id)?.by ?? null,
      left === null ? null : 'landing',
    );
  }
});

test('open findings after the crew are repaired once more, then held', { timeout }, async (t) => {
  const open = says('src/total.mjs:1 rounds the wrong way.\n\nFindings: 1');
  const w = await landingWorld(t, {
    builder: [1, 2, 3, 4, 5, 6].map((n) =>
      writes({ 'src/total.mjs': SUM, 'src/round.mjs': `export const ROUND = ${n};\n` }),
    ),
    reviewer: [open],
    policy: { level: 'pull-request', ...limits({ repairs: 1 }) },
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

test('below a merge any provider may review, and one that wrote the change is not called independent', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM }), CLEAN],
    crew: { name: 'Alone', members: [{ role: 'builder' as const, selection: pick('openai') }] },
    policy: { level: 'pull-request', reviewer: 'any' },
  });
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  const [pull] = w.hub().pulls;
  assert.doesNotMatch(pull.body, /wrote none of it/);
});

/** Changes the saved rules in the database, as an earlier version could have left them. */
function plant(w: Awaited<ReturnType<typeof landingWorld>>, patch: object) {
  const row = w.store.db.prepare('SELECT body FROM landing_policies').get()?.body as string;
  w.store.db
    .prepare('UPDATE landing_policies SET body=?')
    .run(JSON.stringify({ ...JSON.parse(row), ...patch }));
}

test('nothing merges on a review by a provider that also wrote the change, whatever was saved', {
  timeout,
}, async (t) => {
  for (const level of ['merge', 'deploy'] as const) {
    const w = await landingWorld(t, {
      builder: [writes({ 'src/total.mjs': SUM }), CLEAN],
      crew: { name: 'Alone', members: [{ role: 'builder' as const, selection: pick('openai') }] },
      policy: { level, workflow: level === 'deploy' ? 'release.yml' : null },
    });
    const refused = w.save({ ...w.policy, reviewer: 'any' });
    assert.equal(refused.reason, 'landing-fixed-rules', level);
    assert.match(refused.next ?? '', /a provider that wrote none of the change/);
    // Rules saved before this one was fixed read as the fixed ones, and so does the window.
    plant(w, { reviewer: 'any' });
    const { data } = w.command('ReadLanding', { projectId: w.project.id });
    assert(data?.kind === 'landing');
    assert.equal(data.policy.reviewer, 'other-family');
    const landing = await w.work();
    assert.equal(landing.state, 'held', level);
    assert.match(landing.reason ?? '', /rules want (?:one|a reviewer) from another provider/);
    assert.deepEqual(w.writes(), []);
  }
});

test('a change gets two repairs at most where it merges, and more only below that', {
  timeout,
}, async (t) => {
  const builder = [2, 3, 4, 5, 6, 7].map((factor) =>
    writes({ 'src/total.mjs': `export const total = (items) => items.length * ${factor};\n` }),
  );
  const w = await landingWorld(t, { builder });
  const refused = w.save({ ...w.policy, ...limits({ repairs: 3 }) });
  assert.equal(refused.reason, 'landing-fixed-rules');
  assert.match(refused.next ?? '', /2 repairs at most/);
  plant(w, limits({ repairs: 3 }));
  assert.equal((await w.work()).repairs, 2);
  assert.equal(w.openai.requests.length, 3);

  const lower = await landingWorld(t, {
    builder,
    policy: { level: 'pull-request', ...limits({ repairs: 3 }) },
  });
  const landing = await lower.work();
  assert.equal(landing.state, 'held');
  assert.equal(landing.repairs, 3);
});

test('the fixes of the crew count toward the two a change gets before it merges', {
  timeout,
}, async (t) => {
  const open = says('src/total.mjs:1 counts every item twice.\n\nFindings: 1');
  const world = (level: 'merge' | 'pull-request') =>
    landingWorld(t, {
      builder: [2, 3, 4, 5, 6].map((factor) =>
        writes({ 'src/total.mjs': `export const total = (items) => items.length * ${factor};\n` }),
      ),
      reviewer: [open, open, CLEAN],
      policy: { level },
    });
  const w = await world('merge');
  const landing = await w.work();
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /failed\. This change already had 2 fixes\.$/);
  assert.deepEqual([landing.repairs, landing.fixes], [0, 2]);
  assert.equal(w.openai.requests.length, 3);

  const lower = await world('pull-request');
  assert.equal((await lower.work()).repairs, 2);
  assert.equal(lower.openai.requests.length, 5);
});

test('a base that conflicts once the repairs are used starts no fix and leaves the copy alone', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM })],
    policy: limits({ repairs: 0 }),
  });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  w.pushToMain({ 'src/total.mjs': 'export const total = (items) => items.length + 0;\n' });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /^main moved and conflicts with this change\. It used its/);
  assert.equal(w.openai.requests.length, 1);
  assert.equal(w.service().landingFacts(w.taskId)?.thread.pendingMerge ?? null, null);
});

/** A plan of two parts, one after the other. Each part gets this many fixes before its clean read. */
async function planned(
  t: Parameters<typeof landingWorld>[0],
  fixes: [number, number],
  options: { good?: boolean; level?: 'merge' | 'pull-request' } = {},
) {
  const part = (id: number, depends: number[]) => ({
    id,
    title: `Part ${id}`,
    brief: `Do part ${id}.`,
    files: [],
    depends,
    difficulty: 'medium',
    readOnly: false,
    doneWhen: [],
  });
  const plan = says(
    `\`\`\`json plan\n${JSON.stringify({
      planId: 'p1',
      goal: 'Sum the order.',
      slices: [part(1, []), part(2, [1])],
    })}\n\`\`\``,
  );
  let factor = 1;
  // The last builder turn before the landing leaves the total right, or no turn ever does.
  const wrong = () =>
    writes({ 'src/total.mjs': `export const total = (items) => items.length * ${++factor};\n` });
  const turns = fixes.flatMap((count) => Array.from({ length: count + 1 }, wrong));
  if (options.good) turns.splice(-1, 1, writes({ 'src/total.mjs': SUM }));
  const w = await landingWorld(t, {
    builder: [plan, ...turns, wrong(), wrong(), wrong()],
    reviewer: [
      ...fixes.flatMap((count) => [
        ...Array.from({ length: count }, () =>
          says('src/total.mjs:1 counts wrong.\n\nFindings: 1'),
        ),
        CLEAN,
      ]),
      ...Array.from({ length: 5 }, () => CLEAN),
    ],
    crew: {
      name: 'Plan crew',
      members: [
        { role: 'orchestrator', selection: pick('openai') },
        { role: 'builder', selection: pick('openai') },
        { role: 'reviewer', selection: pick('anthropic') },
      ],
    },
    policy: { level: options.level ?? 'merge' },
  });
  const landing = await w.work();
  // What the landing asked for: every turn but the plan, its two parts and their own fixes.
  return { w, landing, asked: w.openai.requests.length - 3 - fixes[0] - fixes[1] };
}

test('a fix on one part of a plan leaves the landing one more', { timeout }, async (t) => {
  const { landing, asked } = await planned(t, [1, 0]);
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /failed\. This change already had 2 fixes\.$/);
  assert.deepEqual([landing.repairs, landing.fixes, asked], [1, 2, 1]);
});

test('fixes on two parts of a plan leave the landing none', { timeout }, async (t) => {
  const { landing, asked } = await planned(t, [1, 1]);
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /failed\. This change already had 2 fixes\.$/);
  assert.deepEqual([landing.repairs, landing.fixes, asked], [0, 2, 0]);

  const passes = await planned(t, [1, 1], { good: true });
  assert.equal(passes.landing.state, 'landed', passes.landing.reason ?? '');
  assert.deepEqual([passes.landing.repairs, passes.landing.fixes], [0, 2]);
});

test('a plan that took three fixes waits for the person, who can still land it', {
  timeout,
}, async (t) => {
  const { w, landing, asked } = await planned(t, [1, 2], { good: true });
  assert.equal(landing.state, 'held');
  assert.equal(
    landing.reason,
    'This change took 3 fixes, and one that merges by itself gets 2 at most.',
  );
  assert.deepEqual([landing.repairs, landing.fixes, asked], [0, 3, 0]);
  assert.deepEqual(w.writes(), []);
  const end = w.ended();
  assert.equal(w.command('StartLanding', { taskId: w.taskId }).outcome, 'applied');
  assert.equal((await end).state, 'landed');

  const lower = await planned(t, [1, 2], { good: true, level: 'pull-request' });
  assert.equal(lower.landing.state, 'landed', lower.landing.reason ?? '');
});

/** Changes that never pass, in threads of their own, with no repair allowed. */
async function failing(t: Parameters<typeof landingWorld>[0], good: number[] = []) {
  const w = await landingWorld(t, {
    builder: [1, 2, 3, 4, 5].map((turn) =>
      writes({ 'src/total.mjs': good.includes(turn) ? SUM : `${WRONG}// ${turn}\n` }),
    ),
    reviewer: [CLEAN, CLEAN, CLEAN, CLEAN, CLEAN],
    policy: limits({ repairs: 0 }),
  });
  let turn = 0;
  /** The next thread's change, to its end. */
  const next = async () => {
    const other = w.beside(`Change ${++turn}`);
    other.send('Sum the order.');
    return other.ended();
  };
  const paused = () => {
    const { data } = w.command('ReadLanding', { projectId: w.project.id });
    assert(data?.kind === 'landing');
    return data.paused?.reason ?? null;
  };
  return { w, next, paused };
}

test('three changes in a row that do not pass stop the project, and resuming starts a new count', {
  timeout,
}, async (t) => {
  const { w, next, paused } = await failing(t);
  assert.equal((await next()).streak, 'failed');
  assert.equal((await next()).streak, 'failed');
  assert.equal(paused(), null);
  const third = await next();
  assert.deepEqual([third.state, third.streak], ['held', 'stop']);
  assert.match(
    paused() ?? '',
    /^3 changes in a row did not pass, so landing is paused in this project\. The last: .+The rules allow no repair\.$/,
  );
  assert.match(w.notices.at(-1)?.line ?? '', /3 changes in a row did not pass/);
  assert.equal(w.command('ResumeLanding', { projectId: w.project.id }).outcome, 'applied');
  assert.equal((await next()).streak, 'failed');
  assert.equal(paused(), null);
});

test('a change that lands ends the row of failed ones', { timeout }, async (t) => {
  const { next, paused } = await failing(t, [3]);
  await next();
  await next();
  const third = await next();
  assert.equal(third.state, 'landed', third.reason ?? '');
  assert.equal((await next()).streak, 'failed');
  assert.equal(paused(), null);
});
