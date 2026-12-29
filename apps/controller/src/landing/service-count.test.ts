import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatFailureSchema, type ChatRole } from '@crewkite/contracts';
import type { ChatScriptStep } from '@crewkite/testkit/chat-adapter';
import { CLEAN, landingWorld, pick, says, writes } from './landing-test-support.ts';

const timeout = 60_000;
let factor = 1;
/** Every call leaves the total wrong in a new way, so the check fails each time. */
const wrong = () =>
  writes({ 'src/total.mjs': `export const total = (items) => items.length * ${++factor};\n` });
const cutOff: ChatScriptStep[] = [
  { kind: 'text', itemId: 'reply', chunks: ['I start with the total.'] },
  {
    kind: 'fail',
    stopReason: 'error',
    failure: ChatFailureSchema.parse({
      stage: 'stream',
      kind: 'client-exit',
      message: 'The client stopped.',
      nextAction: 'Try again.',
    }),
  },
];

type World = Awaited<ReturnType<typeof landingWorld>>;

/** A landing that asked for two fixes. The first finished and the second was cut off. */
async function halfFixed(
  t: Parameters<typeof landingWorld>[0],
  builder: ChatScriptStep[][],
  reviewer: ChatScriptStep[][] = [],
) {
  const w = await landingWorld(t, {
    builder: [wrong(), wrong(), cutOff, ...builder],
    reviewer: [CLEAN, CLEAN, ...reviewer, CLEAN],
  });
  const first = await w.work();
  assert.equal(first.state, 'held', first.reason ?? '');
  assert.equal(first.fixes, 2);
  assert.equal(w.service().landingFixes(w.taskId).fixes, 1);
  return w;
}

/** Sends to a role and resolves once its turn is over. */
async function tell(w: World, role: ChatRole, text: string) {
  const family = role === 'reviewer' ? 'anthropic' : 'openai';
  const count = () => w[family].requests.length;
  const before = count();
  const sent = w.act((after) =>
    role === 'ask'
      ? w.service().ask({ taskId: w.taskId, family, question: text }, after)
      : w
          .service()
          .sendMessage(
            { taskId: w.taskId, text, role, attachments: [], files: [], selection: pick(family) },
            after,
          ),
  );
  assert.equal(sent.outcome, 'applied', sent.next);
  const over = () =>
    count() > before &&
    !w.service().landingFacts(w.taskId)?.busy &&
    !w.store.db
      .prepare(
        "SELECT 1 FROM chat_turns WHERE json_extract(body,'$.state') IN ('queued','running')",
      )
      .get();
  while (!over()) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** The person asks something in the thread. Its turn ends, and the change tries to land again. */
async function again(w: World, text = 'What does the total return now?') {
  const asked = w.openai.requests.length;
  const next = await w.work(text);
  return { next, fixes: w.openai.requests.length - asked - 1 };
}

for (const [name, act, builder, reviewer] of [
  ['a question in the thread', () => {}, [], []],
  [
    'a side question',
    (w: World) => tell(w, 'ask', 'What does it do?'),
    [says('It counts the items.')],
    [],
  ],
  [
    'a message to the reviewer',
    (w: World) => tell(w, 'reviewer', 'How does it read?'),
    [],
    [says('It reads fine to me.')],
  ],
  [
    'a turn that was cut off',
    (w: World) => tell(w, 'assistant', 'Explain the total to me.'),
    [cutOff],
    [],
  ],
] as [string, (w: World) => unknown, ChatScriptStep[][], ChatScriptStep[][]][])
  test(`${name} gives a change no new fixes`, { timeout }, async (t) => {
    const w = await halfFixed(t, [...builder, says('It returns the count.'), wrong()], reviewer);
    await act(w);
    const { next, fixes } = await again(w);
    assert.equal(next.state, 'held');
    assert.match(next.reason ?? '', /failed\. This change already had 2 fixes\.$/);
    assert.deepEqual([next.fixes, next.repairs, fixes], [2, 0, 0]);
  });

test('Continue on a fix that was cut off finishes that fix and no new work', {
  timeout,
}, async (t) => {
  const w = await halfFixed(t, [wrong()]);
  const turn = w.service().landingFacts(w.taskId)?.newest;
  assert.equal(turn?.role, 'fixer');
  const end = w.ended();
  const went = w.act((after) =>
    w
      .service()
      .retryTurn({ taskId: w.taskId, turnId: turn?.id as string, mode: 'continue' }, after),
  );
  assert.equal(went.outcome, 'applied', went.next);
  const next = await end;
  assert.equal(next.state, 'held');
  assert.match(next.reason ?? '', /failed\. This change already had 2 fixes\.$/);
  assert.equal(w.service().landingFixes(w.taskId).fixes, 2);
});

/** Lets CrewKite list the thread's copy only on the calls `reads` allows. */
function listing(
  t: Parameters<typeof landingWorld>[0],
  w: World,
  reads: (call: number) => boolean,
) {
  const service = w.service() as unknown as { readCopy: (...on: unknown[]) => object };
  const real = service.readCopy.bind(service);
  let call = 0;
  const mock = t.mock.method(service, 'readCopy', (...on: unknown[]) =>
    reads(++call) ? real(...on) : { files: null, stamp: null, digests: new Map() },
  );
  return () => mock.mock.restore();
}

for (const [name, reads] of [
  ['before', (call: number) => call > 1],
  ['after', (call: number) => call === 1],
] as const)
  test(`a turn whose copy could not be read ${name} it gives a change no new fixes`, {
    timeout,
  }, async (t) => {
    const w = await halfFixed(t, [wrong(), wrong()]);
    const turns = () => w.service().readThread({ taskId: w.taskId, limit: 50 }).turns;
    const restore = listing(t, w, reads);
    // The landing that follows reads the copy again.
    const settled = w.service() as unknown as { advanceCrew: (id: string) => boolean };
    const advance = settled.advanceCrew.bind(settled);
    t.mock.method(settled, 'advanceCrew', (id: string) => {
      restore();
      return advance(id);
    });
    const { next, fixes } = await again(w, 'Use cents for the total.');
    assert.equal(turns().at(-1)?.changed, undefined);
    assert.equal(next.state, 'held');
    assert.deepEqual([next.fixes, next.repairs, fixes], [2, 0, 0], next.reason ?? '');
  });

test('a turn from before CrewKite kept what changed starts no new count', {
  timeout,
}, async (t) => {
  const w = await halfFixed(t, [wrong(), wrong(), wrong()]);
  await again(w, 'Use cents for the total.');
  const count = () => w.service().landingFixes(w.taskId);
  const { turns } = w.service().readThread({ taskId: w.taskId, limit: 50 });
  const asked = turns.findLast((turn) => turn.role === 'assistant');
  assert.equal(asked?.changed, true);
  assert.deepEqual(count(), { since: asked?.startedAt, fixes: 2 });
  w.store.db.exec("UPDATE chat_turns SET body=json_remove(body,'$.changed')");
  assert.deepEqual(count(), { since: '', fixes: 3 });
});

test('new work gets its own two fixes, and so does a landing I start', { timeout }, async (t) => {
  const w = await halfFixed(t, [wrong(), wrong(), wrong(), wrong(), wrong()]);
  const { next, fixes } = await again(w, 'Use cents for the total.');
  assert.equal(next.state, 'held');
  assert.deepEqual([next.fixes, next.repairs, fixes], [2, 2, 2]);

  const mine = await halfFixed(t, [
    says('It returns the count.'),
    wrong(),
    wrong(),
    says('It returns the count.'),
  ]);
  assert.equal((await again(mine)).fixes, 0);
  const end = mine.ended();
  assert.equal(mine.command('StartLanding', { taskId: mine.taskId }).outcome, 'applied');
  const own = await end;
  assert.deepEqual([own.startedBy, own.fixes], ['person', 2], own.reason ?? '');
  // What starts by itself after that still counts every fix.
  const after = await again(mine);
  assert.deepEqual([after.next.state, after.fixes], ['held', 0]);
  assert.equal(
    after.next.reason,
    'This change took 3 fixes, and one that merges by itself gets 2 at most.',
  );
});
