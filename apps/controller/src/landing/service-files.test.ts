import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { ChatCrew } from '@crewkite/contracts';
import { recipeRun } from '../chat/service-test-support.ts';
import { began, firstHold, sharedFile } from './files.ts';
import { CLEAN, git, landingWorld, pick, says, writes } from './landing-test-support.ts';

const timeout = 60_000;
// Two functions far enough apart that two changes to the file merge without a conflict.
const file = (total: string, tax: string) =>
  `export const total = (items) => ${total};\n\n// Tax is a flat rate here.\n// It is on top of the total.\n\nexport const tax = (sum) => ${tax};\n`;
const SUM = 'items[0] + items[1]';
const START = file(SUM, 'sum * 0.1');
const TOTAL = writes({ 'src/total.mjs': file(`${SUM} + 0`, 'sum * 0.1') });
const TAX = writes({ 'src/total.mjs': file(SUM, 'sum * 0.2') });
const SHIP = writes({ 'src/ship.mjs': 'export const ship = 5;\n' });
const TITLE = 'Sum the order';

const crew: ChatCrew = {
  name: 'Loop crew',
  members: [
    { role: 'orchestrator', selection: pick('openai') },
    { role: 'builder', selection: pick('openai') },
    { role: 'reviewer', selection: pick('anthropic') },
  ],
};
/** The recipe of a loop. Its limit is far above what the pretend models use. */
const LOOP = {
  crew,
  work: { kind: 'request', text: 'Raise the tax.' },
  trigger: { kind: 'interval', everyMinutes: 30 },
  budget: { maxRuns: 9, maxUsedPercent: { openai: 99, anthropic: 99 }, maxWaiting: 3 },
} as const;
const plan = (...files: string[][]) =>
  says(
    `\`\`\`json plan\n${JSON.stringify({
      planId: 'p1',
      goal: 'Do the work.',
      slices: files.map((names, index) => ({
        id: index + 1,
        title: `Part ${index + 1}`,
        brief: `Do part ${index + 1}.`,
        files: names,
        depends: [],
        difficulty: 'medium',
        readOnly: false,
        doneWhen: [],
      })),
    })}\n\`\`\``,
  );

/** One change of the person stands at a read of its pull request. It changed src/total.mjs. */
async function landing(t: TestContext, builder: ReturnType<typeof says>[]) {
  const w = await landingWorld(t, {
    title: TITLE,
    builder: [TOTAL, ...builder],
    reviewer: Array.from({ length: 6 }, () => CLEAN),
    files: { 'src/total.mjs': START },
    policy: { scheduled: true },
  });
  const first = w.ended();
  const here = w.stopAt('pulls/7/reviews');
  w.send('Sum the order.');
  const go = await here;
  assert.deepEqual(w.landings().at(-1)?.files, ['src/total.mjs']);
  return { w, first, go };
}

test('a change to a file that another one changed waits, and its checks run on top of it', {
  timeout,
}, async (t) => {
  const { w, first, go } = await landing(t, [TAX]);
  const other = w.beside('Raise the tax');
  other.send('Raise the tax.');
  await w.until(() => !!other.landing()?.behind);
  const waits = other.landing();
  assert.equal(waits?.behind, `Waiting. “${TITLE}” works on src/total.mjs and goes first.`);
  assert.deepEqual([waits?.step, waits?.commit, waits?.line], ['gate', null, null]);
  assert.equal(other.shown()?.reason, waits?.behind);
  go();
  const one = await first;
  const two = await other.ended();
  assert.equal(one.state, 'landed', one.reason ?? '');
  assert.equal(two.state, 'landed', two.reason ?? '');
  assert.equal(two.behind, null);
  assert.equal(two.onto, one.mergeCommit);
  const main = git(w.bare, 'show', 'main:src/total.mjs');
  assert.equal(`${main}\n`, file(`${SUM} + 0`, 'sum * 0.2'));
});

test('a change waits no longer once the one in front is stopped', { timeout }, async (t) => {
  const { w, first, go } = await landing(t, [TAX]);
  const other = w.beside('Raise the tax');
  other.send('Raise the tax.');
  await w.until(() => !!other.landing()?.behind);
  w.command('StopLanding', { taskId: w.taskId });
  go();
  assert.equal((await first).state, 'stopped');
  const two = await other.ended();
  assert.equal(two.state, 'landed', two.reason ?? '');
});

test('a wait on a file holds nothing after a restart', { timeout }, async (t) => {
  const { w, go } = await landing(t, [TAX]);
  const other = w.beside('Raise the tax');
  other.send('Raise the tax.');
  await w.until(() => !!other.landing()?.behind);
  go();
  await w.restart();
  // The first one goes on at GitHub. The other had no gate behind it, so the person starts it again.
  assert.deepEqual([w.landings()[0]?.state, other.landing()?.state], ['waiting', 'held']);
  assert.equal(other.landing()?.behind, null);
  assert.equal(w.save().outcome, 'applied');
  assert.equal(w.command('StartLanding', { taskId: other.taskId }).outcome, 'applied');
  const two = await other.ended();
  assert.equal(two.state, 'landed', two.reason ?? '');
});

test("a part of a loop's plan waits for its file while the other part is built", {
  timeout,
}, async (t) => {
  const { w, first, go } = await landing(t, [plan(['src/total.mjs'], ['src/ship.mjs']), SHIP, TAX]);
  const loop = w.beside('Raise the tax', crew);
  recipeRun(w.store, loop.taskId, w.now(), LOOP, 'schedule');
  loop.send('Raise the tax.');
  const parts = () => w.service().landingFacts(loop.taskId)?.thread.plan?.slices ?? [];
  // The merge follows the order of the plan, so the second part is built and stands behind.
  await w.until(() => parts()[1]?.lane?.step === 'merge');
  assert.equal(parts()[0]?.status, 'queued');
  const said = w
    .service()
    .readThread({ taskId: loop.taskId, limit: 50 })
    .messages.map((entry) => ('text' in entry ? entry.text : ''));
  const line = `Slice 1 waits. “${TITLE}” works on src/total.mjs and goes first.`;
  assert.equal(said.filter((text) => text === line).length, 1, said.join('\n'));
  go();
  assert.equal((await first).state, 'landed');
  const two = await loop.ended();
  assert.equal(two.state, 'landed', two.reason ?? '');
  assert.deepEqual(two.files, ['src/ship.mjs', 'src/total.mjs']);
});

test("a file a loop's plan never named is held when another change works on it", {
  timeout,
}, async (t) => {
  const both = [...SHIP.slice(0, 1), ...TAX];
  const { w, go } = await landing(t, [plan(['src/ship.mjs']), both]);
  const loop = w.beside('Raise the tax', crew);
  // The loop began first, so it has no reason to wait.
  recipeRun(w.store, loop.taskId, '2026-01-01T00:00:00.000Z', LOOP, 'schedule');
  loop.send('Raise the tax.');
  const held = await loop.ended();
  assert.equal(held.state, 'held');
  assert.equal(
    held.reason,
    `It changed src/total.mjs, which its plan did not name, and “${TITLE}” works on that file.`,
  );
  const first = w.ended();
  go();
  assert.equal((await first).state, 'landed');
});

test('a loop may tick its item while another change works on the same list', {
  timeout,
}, async (t) => {
  // Each run ticks its item, and the two items stand far enough apart to merge.
  const list = (ship: string, print: string) =>
    `# Shop\n\n- [${ship}] Ship the order\n\n## Later\n\nThese can wait.\n\n- [${print}] Print the order\n`;
  const w = await landingWorld(t, {
    title: 'Print the order',
    builder: [
      writes({ 'TODO.md': list(' ', 'x') }),
      plan(['src/ship.mjs']),
      writes({ 'src/ship.mjs': 'export const ship = 5;\n', 'TODO.md': list('x', ' ') }),
    ],
    reviewer: Array.from({ length: 6 }, () => CLEAN),
    files: { 'src/total.mjs': START, 'TODO.md': list(' ', ' ') },
    policy: { scheduled: true },
  });
  const first = w.ended();
  const here = w.stopAt('pulls/7/reviews');
  w.send('Print the order.');
  const go = await here;
  const loop = w.beside('Ship the order', crew);
  // The loop began first, and its plan does not name the list it works through.
  const work = { kind: 'checklist', path: 'TODO.md' } as const;
  recipeRun(w.store, loop.taskId, '2026-01-01T00:00:00.000Z', { ...LOOP, work }, 'schedule');
  loop.send('Ship the order.');
  await w.until(() => loop.landing()?.files?.includes('TODO.md') === true);
  go();
  assert.equal((await first).state, 'landed');
  const two = await loop.ended();
  assert.equal(two.state, 'landed', two.reason ?? '');
  assert.equal(`${git(w.bare, 'show', 'main:TODO.md')}\n`, list('x', 'x'));
});

test('a part that names no file waits for every earlier change, and only for those', {
  timeout,
}, async (t) => {
  const { w, first, go } = await landing(t, []);
  const loop = w.beside('Raise the tax', crew);
  recipeRun(w.store, loop.taskId, w.now(), LOOP, 'schedule');
  const held = (files: string[] | null) => w.landing().filesHeld(loop.taskId, files);
  assert.deepEqual(held(null), { taskId: w.taskId, title: TITLE, path: null });
  assert.equal(held(['src/total.mjs'])?.path, 'src/total.mjs');
  assert.equal(held(['src/ship.mjs']), null);
  // The person's own thread works beside it, whatever it writes.
  assert.equal(w.landing().filesHeld(w.taskId, null), null);

  // A run that has not named its files yet may write any of them. One that asks the person
  // something holds none, or it would stop everything behind it for a night.
  const run = w.store.recipeRunOf(loop.taskId);
  assert.ok(run);
  const mine = w.beside('Print the order');
  const later = { id: `rrn_0${'2'.repeat(25)}`, taskId: mine.taskId, startedAt: w.now() };
  w.store.transaction(() => w.store.putRecipeRun({ ...run, ...later }));
  const waits = () => w.landing().filesHeld(mine.taskId, ['src/print.mjs'])?.title;
  assert.equal(waits(), 'Raise the tax');
  w.store.transaction(() => w.store.updateRecipeRun({ ...run, state: 'asked' }));
  assert.equal(waits(), undefined);
  // Where nothing merges by itself, nothing waits.
  assert.equal(w.save({ ...w.policy, level: 'pull-request' }).outcome, 'applied');
  assert.equal(held(null), null);
  go();
  await first;
});

test('two names are one file by folder, by case and by accent', () => {
  for (const [files, named, shared] of [
    [['src/a.mjs'], ['src/a.mjs'], 'src/a.mjs'],
    [['src/a.mjs'], ['src/b.mjs'], null],
    [['src/deep/a.mjs'], ['src/'], 'src/deep/a.mjs'],
    [['src'], ['src/a.mjs'], 'src'],
    [['source/a.mjs'], ['src'], null],
    [['SRC/A.mjs'], ['src/a.mjs'], 'SRC/A.mjs'],
    [['caf\u00e9.md'], ['cafe\u0301.md'], 'caf\u00e9.md'],
  ] as const)
    assert.equal(sharedFile(files, named), shared, `${files} ${named}`);
  const one = { taskId: 'a', title: 'One', since: '1', files: ['x'] };
  assert.deepEqual(firstHold([one], ['x']), { taskId: 'a', title: 'One', path: 'x' });
  assert.deepEqual(firstHold([one], null), { taskId: 'a', title: 'One', path: null });
  assert.equal(firstHold([one], ['y']), null);
  assert.equal(firstHold([], null), null);
  const two = { taskId: 'b', since: '1' };
  assert.deepEqual([began(one, two), began(two, one)], [true, false]);
});
