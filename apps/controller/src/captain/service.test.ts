import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import {
  type CaptainRead,
  CaptainReadSchema,
  type CaptainTurn,
  type ChatCatalogEntry,
  type ChatFamily,
  type Task,
} from '@crewkite/contracts';
import { createTestClock, createTestIds } from '@crewkite/testkit';
import { type ChatScriptStep, createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { chatFailure } from '../chat/adapter.ts';
import {
  act,
  familyEntry,
  next,
  pick,
  standalone,
  textReply,
  turnReaches,
} from '../chat/service-test-support.ts';
import { setup } from '../store/controller-fixture.ts';
import { Captain } from './service.ts';

// Claims: Captain is off until the person turns it on with a model, a question runs one read-only
// turn with no tools and nothing it writes happens before a click, a click sends through the
// thread's own path, and a limit, a floor or a restart ends in words with no second provider.

const NOW = createTestClock().now();
const LATER = new Date(Date.parse(NOW) + 3_600_000).toISOString();
const EARLIER = new Date(Date.parse(NOW) - 3_600_000).toISOString();

/** A thread on Google beside a Captain on OpenAI, both on the real chat service and store. */
function fixture(t: TestContext, turns: ChatScriptStep[][], left: number | null = 80) {
  const families: ChatCatalogEntry[] = [
    familyEntry('openai', left, LATER, NOW),
    familyEntry('google', 90, LATER, NOW),
    { ...familyEntry('anthropic', 90, LATER, NOW), connected: false },
  ];
  const captainAdapter = createScriptedChatAdapter({ family: 'openai', turns });
  const threadAdapter = createScriptedChatAdapter({
    family: 'google',
    turns: [textReply('The export works.'), textReply('Tested.')],
  });
  const thread = standalone(t, {
    adapters: new Map<ChatFamily, never>([
      ['openai', captainAdapter as never],
      ['google', threadAdapter as never],
    ]),
    catalog: () => ({ families }),
  });
  const { store, service, clock, taskId } = thread;
  const ids = createTestIds(clock.now(), 90_000n);
  const reads: ChatFamily[] = [];
  const open = () =>
    new Captain({
      store,
      now: clock.now,
      id: () => `cpt_${ids('msg').slice(4)}`,
      timeZone: 'America/New_York',
      families: () => families,
      select: (selection) => (selection.model === 'gone' ? null : selection),
      localContext: () => null,
      turn: (input) => service.oneTurn({ ...input, projectId: null, role: 'ask' }),
      send: (id, text, effects) =>
        service.sendMessage(
          { taskId: id, text, role: 'assistant', attachments: [], files: [] },
          effects,
        ),
      changed: (turnId) =>
        store.append({
          protocol: 1,
          id: ids('evt'),
          at: clock.now(),
          taskId: null,
          revision: 0,
          type: 'captain.changed',
          payload: { turnId },
        }),
      settled: (family) => reads.push(family),
    });
  const captain = open();
  const set = (payload: object) => act(store, (effects) => captain.set(payload, effects));
  const read = (): CaptainRead => CaptainReadSchema.parse(captain.read());
  const last = () => read().turns.at(-1) as CaptainTurn;
  const settled = () =>
    next({ store }, (event) => event.type === 'captain.changed' && last().state !== 'running');
  const start = (text: string) => act(store, (effects) => captain.ask({ text }, effects));
  /** Asks and waits for the answer to settle. */
  const ask = async (text: string) => {
    const done = settled();
    assert.equal(start(text).outcome, 'applied');
    await done;
    return last();
  };
  const click = (answer: object, index = 0) =>
    act(store, (effects) =>
      captain.answerSuggestion({ turnId: last().id, index, answer } as never, effects),
    );
  /** One finished turn in the thread, on Google. */
  const work = async (text: string) => {
    const done = turnReaches({ store }, 'done');
    assert.equal(thread.send(text, pick('google')).outcome, 'applied');
    await done;
  };
  const on = () => set({ on: true, selection: pick('openai') });
  return {
    ...thread,
    captain,
    open,
    families,
    requests: captainAdapter.requests,
    threadRequests: threadAdapter.requests,
    reads,
    set,
    read,
    last,
    settled,
    start,
    ask,
    click,
    work,
    on,
    taskId,
  };
}

const suggests = (...suggestions: object[]) =>
  textReply(`The export is done.\n\n\`\`\`json\n${JSON.stringify({ suggestions })}\n\`\`\``);
const addTest = { kind: 'message', thread: 'T1', text: 'Add a test.', why: 'It has none.' };

test('Captain is off with nothing read until the person turns it on with a model', async (t) => {
  const { read, set, start, requests } = fixture(t, [textReply('Hello.')]);
  assert.deepEqual(read(), {
    settings: { on: false, selection: null, keep: 10, hidden: [] },
    board: null,
    turns: [],
    unsent: [],
    hold: null,
  });
  assert.equal(start('Hello?').reason, 'captain-off');
  assert.equal(set({ on: true }).reason, 'captain-needs-model');
  assert.equal(
    set({ on: true, selection: { ...pick('openai'), model: 'gone' } }).reason,
    'captain-model-unavailable',
  );
  assert.equal(read().settings.on, false);
  assert.equal(set({ on: true, selection: pick('openai') }).outcome, 'applied');
  assert.deepEqual(read().board?.projects.length, 1);
  // Each field changes alone, so a floor keeps the model.
  set({ keep: 25 });
  assert.deepEqual(read().settings.selection, pick('openai'));
  assert.equal(requests.length, 0, 'turning it on runs nothing');
});

test('a question runs one read-only turn with no tools, and a suggestion waits for a click', async (t) => {
  const fx = fixture(t, [suggests(addTest)]);
  await fx.work('Fix the export.');
  fx.on();
  const turn = await fx.ask('What is left?');
  assert.deepEqual(
    [turn.state, turn.answer, turn.note, turn.sent?.threads],
    ['done', 'The export is done.', null, 1],
  );
  const [request] = fx.requests as unknown as Record<string, unknown>[];
  assert.deepEqual(
    [
      request.readOnly,
      request.permissionPolicy,
      request.threadTools,
      request.subagents,
      request.creditSpending,
      request.mcp,
    ],
    [true, 'ask', false, false, undefined, undefined],
  );
  assert.match(String(request.prompt), /> The person: Fix the export\./);
  assert.deepEqual(fx.reads, ['openai']);
  assert.equal(fx.threadRequests.length, 1, 'nothing was sent to the thread');

  // The click sends the text as the person left it, on the thread's own provider.
  const done = turnReaches(fx, 'done');
  assert.equal(fx.click({ kind: 'send', text: 'Add two tests.' }).outcome, 'applied');
  await done;
  const read = fx.read();
  assert.match(fx.threadRequests[1].prompt, /Add two tests\.$/);
  assert.equal(fx.threadRequests[1].selection.family, 'google');
  assert.deepEqual(
    [read.turns[0].suggestions[0].state, fx.requests.length],
    ['used', 1],
    'the thread ran the message and Captain ran nothing',
  );
  assert.equal(
    fx.click({ kind: 'send', text: 'Add two tests.' }).reason,
    'captain-suggestion-closed',
  );
});

test('a message to a thread that moved on is held until the person sends it anyway', async (t) => {
  const fx = fixture(t, [suggests(addTest, { kind: 'open', thread: 'T1', why: 'Read it.' })]);
  await fx.work('Fix the export.');
  fx.on();
  await fx.ask('What is left?');
  await fx.work('Test it too.');
  assert.equal(fx.click({ kind: 'send', text: 'Add a test.' }).reason, 'captain-thread-moved');
  assert.equal(fx.last().suggestions[0].state, 'open');
  assert.equal(fx.threadRequests.length, 2);
  assert.equal(fx.click({ kind: 'used' }).reason, 'captain-suggestion-kind');
  assert.equal(fx.click({ kind: 'send', text: 'x' }, 1).reason, 'captain-suggestion-kind');
  assert.equal(fx.click({ kind: 'dismiss' }, 1).outcome, 'applied');
  const done = turnReaches(fx, 'done');
  assert.equal(fx.click({ kind: 'send', text: 'Add a test.', anyway: true }).outcome, 'applied');
  await done;
  assert.deepEqual(
    fx.last().suggestions.map(({ state }) => state),
    ['used', 'dismissed'],
  );
});

test('a suggestion about a thread or a project that is gone opens nothing and can still be dismissed', async (t) => {
  const fx = fixture(t, [
    suggests(
      addTest,
      { kind: 'open', thread: 'T1', why: 'Read it.' },
      { kind: 'start', project: 'P1', title: 'Docs', text: 'Write the docs.', why: 'None yet.' },
    ),
  ]);
  await fx.work('Fix the export.');
  fx.on();
  await fx.ask('What is left?');
  assert.equal(fx.last().suggestions.length, 3);
  fx.store.db.exec('PRAGMA foreign_keys=OFF');
  fx.store.db.exec("DELETE FROM entities WHERE kind IN ('task','project')");
  assert.deepEqual(
    [
      fx.click({ kind: 'send', text: 'Add a test.', anyway: true }).reason,
      fx.click({ kind: 'used' }, 1).reason,
      fx.click({ kind: 'used' }, 2).reason,
    ],
    ['task-not-found', 'task-not-found', 'project-not-found'],
  );
  assert.equal(fx.threadRequests.length, 1, 'nothing was sent');
  assert.equal(fx.click({ kind: 'dismiss' }).outcome, 'applied');
});

test('a past question goes out again only while every project it covered is still read', async (t) => {
  const fx = fixture(t, [
    suggests({ kind: 'open', thread: 'T1', why: 'Read it.' }),
    textReply('Nothing else runs.'),
    textReply('Still nothing.'),
    textReply('All of it.'),
    textReply('Gone.'),
  ]);
  const vault = 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  fx.store.transaction(() =>
    fx.store.put('project', vault, 0, { id: vault, name: 'vault', revision: 0 }),
  );
  await fx.work('Fix the export.');
  const { projectId, title } = fx.store.get<Task>('task', fx.taskId) as Task;
  const hide = (hidden: boolean) =>
    assert.equal(fx.set({ project: { projectId, hidden } }).outcome, 'applied');
  const prompt = () => String((fx.requests.at(-1) as unknown as { prompt: string }).prompt);
  fx.on();
  const covered = await fx.ask('Is the export safe?');
  assert.equal(fx.last().suggestions[0].title, title);
  assert.deepEqual(fx.read().unsent, []);

  // The first turn named the project's thread in its question, its answer and its suggestion.
  hide(true);
  assert.deepEqual(fx.read().unsent, [covered.id]);
  const apart = await fx.ask('What else runs?');
  assert.doesNotMatch(prompt(), /export/i);
  assert.ok(!prompt().includes(title));
  await fx.ask('And now?');
  assert.doesNotMatch(prompt(), /export/i);
  assert.match(prompt(), /Person: What else runs\?\nYou: Nothing else runs\./);

  // Reading the project again brings the first turn back.
  hide(false);
  assert.deepEqual(fx.read().unsent, []);
  await fx.ask('And with everything?');
  assert.match(prompt(), /Person: Is the export safe\?/);

  // A removed project counts as one that is off.
  fx.store.db.exec('PRAGMA foreign_keys=OFF');
  fx.store.db.prepare("DELETE FROM entities WHERE kind='project' AND id=?").run(projectId);
  assert.ok(fx.read().unsent.includes(covered.id) && !fx.read().unsent.includes(apart.id));
  await fx.ask('And after that?');
  assert.doesNotMatch(prompt(), /export/i);
});

test('a project turned off while Captain answers keeps that answer out of later questions', async (t) => {
  const fx = fixture(t, [[{ kind: 'wait' }], textReply('Nothing runs.')]);
  await fx.work('Fix the export.');
  const { projectId } = fx.store.get<Task>('task', fx.taskId) as Task;
  fx.on();
  const done = fx.settled();
  assert.equal(fx.start('Is the export safe?').outcome, 'applied');
  while (!fx.requests.length) await new Promise((resolve) => setImmediate(resolve));
  const { id } = fx.last();
  fx.set({ project: { projectId, hidden: true } });
  act(fx.store, (effects) => fx.captain.stop({ turnId: id }, effects));
  await done;
  assert.deepEqual(fx.read().unsent, [id]);
  await new Promise((resolve) => setImmediate(resolve));
  await fx.ask('What runs?');
  assert.doesNotMatch(String((fx.requests[1] as unknown as { prompt: string }).prompt), /export/i);
});

test('Captain starts nothing at its floor or on a provider that is not ready, and never holds on an unknown reading', (t) => {
  // Rows: percent left, the floor, when the window resets, then the hold it gives.
  const rows: [number | null, number, string | null, RegExp | null][] = [
    [11, 10, LATER, null],
    [10.9, 10, LATER, /^OpenAI is at 10% left and Captain leaves the last 10%/],
    [4, 10, LATER, /at 4% left/],
    [4, 0, LATER, null],
    [null, 10, null, null],
    [4, 10, EARLIER, null],
  ];
  for (const [left, keep, resetsAt, hold] of rows) {
    const fx = fixture(t, [textReply('Hello.')], left);
    fx.families[0].remaining[0].resetsAt = resetsAt;
    fx.on();
    fx.set({ keep });
    const line = fx.read().hold;
    if (!hold) assert.equal(line, null, `${left}% at ${keep}`);
    else {
      assert.match(line ?? '', hold);
      assert.equal(fx.start('Hello?').reason, 'captain-held');
      assert.equal(fx.read().turns.length, 0, 'a held question is not kept');
    }
  }
  const fx = fixture(t, []);
  fx.set({ on: true, selection: pick('anthropic') });
  assert.match(fx.read().hold ?? '', /^Anthropic is not connected\./);
  fx.set({ selection: { ...pick('local') } });
  assert.match(fx.read().hold ?? '', /^Local is not connected\./);
});

test('a usage limit ends the question with its reset and tries no other provider', async (t) => {
  const failure = chatFailure({
    stage: 'stream',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.',
    resetsAt: LATER,
  });
  const fx = fixture(t, [[{ kind: 'fail', stopReason: 'limit', failure }]]);
  await fx.work('Fix the export.');
  fx.on();
  const turn = await fx.ask('What is left?');
  assert.deepEqual([turn.state, turn.resetsAt], ['limit', LATER]);
  assert.match(turn.note ?? '', /^OpenAI reached its usage limit\./);
  assert.deepEqual([fx.requests.length, fx.threadRequests.length], [1, 1]);
  assert.deepEqual(fx.read().settings.selection, pick('openai'));
});

test('one question runs at a time, Stop ends it, and a restart or Clear leaves none running', async (t) => {
  const fx = fixture(t, [[{ kind: 'wait' }]]);
  fx.on();
  const done = fx.settled();
  assert.equal(fx.start('Wait.').outcome, 'applied');
  assert.equal(fx.start('Again.').reason, 'captain-busy');
  assert.equal(act(fx.store, () => fx.captain.clear()).reason, 'captain-busy');
  const { id } = fx.last();
  while (!fx.requests.length) await new Promise((resolve) => setImmediate(resolve));
  // Another controller on this home finds the row open with no turn behind it.
  const other = fx.open();
  assert.equal(act(fx.store, (effects) => other.stop({ turnId: id }, effects)).outcome, 'blocked');
  assert.equal(
    act(fx.store, (effects) => fx.captain.stop({ turnId: id }, effects)).outcome,
    'applied',
  );
  await done;
  assert.deepEqual([fx.last().state, fx.last().note], ['stopped', 'You stopped this answer.']);

  fx.store.db
    .prepare("UPDATE captain_turns SET body=json_set(body,'$.state','running') WHERE id=?")
    .run(id);
  fx.store.transaction(() => other.recover());
  assert.match(fx.last().note ?? '', /closed before Captain answered/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(act(fx.store, () => fx.captain.clear()).outcome, 'applied');
  assert.deepEqual(fx.read().turns, []);
  assert.equal(fx.read().settings.on, true, 'Clear keeps the settings');
});

test('the controller runs Captain commands with no task, and keeps the answer it gave a held question', async (t) => {
  const adapter = createScriptedChatAdapter({ family: 'openai', turns: [textReply('Quiet.')] });
  const { controller, command } = await setup(t, {
    chatAdapters: new Map([['openai', adapter]]),
  });
  const run = (sent: unknown) => controller.execute(sent as never, 'local-owner');
  const on = await run(command('SetCaptain', { on: true, selection: pick('openai') }, 0));
  assert.deepEqual(on.data, { kind: 'captain-changed', turnId: null });
  const settings = await run(command('ReadCaptainSettings', {}));
  assert.equal(settings.data?.kind === 'captain-settings' && settings.data.settings.on, true);
  // The fixture has no connected provider, so the question is held with the reason.
  const asked = command('AskCaptain', { text: 'Where do things stand?' }, 0);
  const first = await run(asked);
  assert.equal(first.reason, 'captain-held');
  assert.deepEqual(await run(asked), first);
  const read = await run(command('ReadCaptain', {}));
  assert.ok(read.data?.kind === 'captain');
  assert.match(read.data.hold ?? '', /^OpenAI is not connected/);
  assert.equal(adapter.requests.length, 0);
});
