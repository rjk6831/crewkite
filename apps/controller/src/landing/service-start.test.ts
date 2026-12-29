import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCrew, Task } from '@crewkite/contracts';
import { createTestIds, DEMO_TIME } from '@crewkite/testkit';
import { CLEAN, git, landingWorld, pick, SUM, says, writes } from './landing-test-support.ts';

// Where a loop's next run starts. The checkout of the person never moves, so a run that started
// from it would not see what the runs before it merged.

const timeout = 60_000;
const PLAN = says(
  `\`\`\`json plan\n${JSON.stringify({
    planId: 'p1',
    goal: 'Count an order.',
    slices: [
      {
        id: 1,
        title: 'Count an order',
        brief: 'Count an order at the price.',
        files: [],
        depends: [],
        difficulty: 'medium',
        readOnly: false,
        doneWhen: [],
      },
    ],
  })}\n\`\`\``,
);
const CREW: ChatCrew = {
  name: 'List crew',
  members: [
    { role: 'orchestrator', selection: pick('openai') },
    { role: 'builder', selection: pick('openai') },
    { role: 'reviewer', selection: pick('anthropic') },
  ],
};

test('where changes merge on their own, a run starts from the newest commit of the base', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })] });
  const start = () => w.landing().startsFrom(w.project.id);
  const own = git(w.root, 'rev-parse', 'HEAD');
  assert.equal(await start(), null, 'the base holds nothing new');
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.deepEqual(await Promise.all([start(), start()]), [w.main(), w.main()]);
  assert.deepEqual(w.landing().threadLanding(landing.taskId), {
    running: false,
    merged: landing.mergeCommit,
  });
  // Someone else's work counts too.
  const theirs = w.pushToMain({ 'src/other.mjs': 'export const other = 1;\n' });
  assert.equal(await start(), theirs);
  assert.equal(git(w.root, 'show', `${theirs}:src/total.mjs`), SUM.trim());
  assert.equal(git(w.root, 'rev-parse', 'HEAD'), own);
  assert.equal(git(w.root, 'for-each-ref', 'refs/crewkite/fetched'), '');

  w.command('PauseLanding', { projectId: w.project.id });
  assert.equal(await start(), null, 'nothing merges while landing is paused');
  w.command('ResumeLanding', { projectId: w.project.id });
  assert.equal(await start(), theirs);
  // Below a merge the person takes changes in, and pulls them when they want to.
  assert.equal(w.save({ ...w.policy, level: 'pull-request' }).outcome, 'applied');
  assert.equal(await start(), null);
  assert.equal(w.save().outcome, 'applied');
  assert.equal(await start(), theirs);
  git(w.root, 'remote', 'set-url', 'origin', 'https://github.com/someone/else.git');
  assert.equal(await start(), null, 'the remote is not the one of the rules');
});

test('the second run of a list builds on the first, and both land behind the checkout', {
  timeout,
}, async (t) => {
  const PRICE = 'export const PRICE = 3;\n';
  const w = await landingWorld(t, {
    title: 'Name the price',
    files: {
      'verify.mjs': `import { existsSync } from 'node:fs';
for (const file of ['./src/price.mjs', './src/order.mjs']) if (existsSync(file)) await import(file);
`,
    },
    builder: [
      writes({ 'src/price.mjs': PRICE }),
      PLAN,
      writes({
        'src/order.mjs':
          "import { PRICE } from './price.mjs';\nexport const order = (count) => count * PRICE;\n",
      }),
    ],
    reviewer: [CLEAN, CLEAN],
  });
  const own = git(w.root, 'rev-parse', 'HEAD');
  const first = await w.work('Name the price.');
  assert.equal(first.state, 'landed', first.reason ?? '');
  const tip = await w.landing().startsFrom(w.project.id);
  assert.equal(tip, w.main());
  // As the loop starts it: a thread of its own, at the commit it was told.
  const next: Task = {
    ...(w.store.get<Task>('task', w.taskId) as Task),
    id: createTestIds(DEMO_TIME, 1n << 32n)('tsk'),
    revision: 0,
  };
  w.store.transaction(() => w.store.put('task', next.id, 0, next));
  const started = w.act((effects) =>
    w.service().startRecipeThread(
      next,
      {
        crew: CREW,
        flightMode: 'glide',
        permissionPolicy: 'allow-all',
        handoff: { auto: false, mode: 'most-left' },
        checks: [],
        line: 'Run of a list.',
        request: 'Count an order at that price.',
        base: tip as string,
      },
      effects,
    ),
  );
  assert.equal(started.outcome, 'applied', started.next);
  const landing = () => w.landing().records.ofThread(next.id).at(-1);
  await w.until(() => ['landed', 'held', 'stopped'].includes(landing()?.state ?? ''));
  assert.equal(landing()?.state, 'landed', landing()?.reason ?? '');
  assert.equal(landing()?.repairs, 0);
  assert.equal(git(w.bare, 'show', 'main:src/price.mjs'), PRICE.trim());
  assert.match(git(w.bare, 'show', 'main:src/order.mjs'), /count \* PRICE/);
  assert.equal(git(w.root, 'rev-parse', 'HEAD'), own);
  assert.equal(git(w.root, 'status', '--porcelain'), '');
});
