import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { ChatThreadRead } from '@crewkite/contracts';
import { type ChatScriptStep, createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { createOwnedProjectCommandRunner } from '../commands/owned-runner.ts';
import type { OwnedProjectCommandRunner } from '../commands/project-command.ts';
import type { ChatService, ChatServiceDeps } from './service.ts';
import {
  awayFor,
  familyEntry,
  lanePlan,
  next,
  pick,
  standalone,
  textReply,
  turnReaches,
  writes,
} from './service-test-support.ts';

const GOES_ON = 'CrewKite restarted while you were away. It goes on from the last finished step.';

type Thread = Pick<ReturnType<typeof standalone>, 'store' | 'start' | 'read'>;

/** The controller dies where it stands and another starts on the same home. */
function crash(t: TestContext, on: Thread): ChatService {
  const service = on.start();
  t.after(() => service.close());
  service.recover();
  return service;
}

const until = (on: Thread, ok: (read: ChatThreadRead) => boolean) =>
  ok(on.read()) ? Promise.resolve() : next(on, () => ok(on.read())).then(() => undefined);

/** The next turn reached its provider, which is after the thread shows it as running. */
const answering = (on: Thread) =>
  next(on, (event) => event.type === 'agent.event' && event.payload.type === 'turn.started');

const texts = (on: Thread) => on.read().messages.map(({ text }) => text);

/** One thread on OpenAI, or a crew with a reviewer on Anthropic. */
function nightThread(
  t: TestContext,
  row: {
    openai: ChatScriptStep[][];
    reviews?: ChatScriptStep[][];
    groups?: number[];
    deps?: Partial<ChatServiceDeps>;
  },
) {
  const time = awayFor();
  const present = new Set(row.groups ?? []);
  const signedOut = new Set<string>();
  const timers: { work: () => void; wait: number }[] = [];
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: row.openai,
    groups: row.groups ?? [],
  });
  const anthropic = createScriptedChatAdapter({ family: 'anthropic', turns: row.reviews ?? [] });
  const on = standalone(t, {
    adapters: new Map([
      ['openai', openai],
      ['anthropic', anthropic],
    ] as const),
    catalog: () => ({
      families: [
        familyEntry('openai', 10, null, on.clock.now()),
        familyEntry('anthropic', 50, null, on.clock.now()),
      ],
    }),
    away: time.deps,
    signedOut: (family) => signedOut.has(family),
    groupAbsent: (group) => !present.has(group),
    schedule: (work, wait) => {
      timers.push({ work, wait });
      return () => {};
    },
    ...row.deps,
  });
  time.on(on);
  if (row.reviews)
    on.store.transaction(() =>
      on.service.configure({
        taskId: on.taskId,
        crew: {
          name: 'Tandem',
          members: [
            { role: 'builder', selection: pick('openai') },
            { role: 'reviewer', selection: pick('anthropic') },
          ],
        },
        flightMode: 'glide',
        permissionPolicy: 'allow-all',
      }),
    );
  return { ...on, ...time, openai, anthropic, present, signedOut, timers };
}

const waits: ChatScriptStep[] = [{ kind: 'wait' }];

test('a reply a restart cut off runs again while the person is away, and only then', {
  timeout: 30000,
}, async (t) => {
  for (const gone of [true, false]) {
    const on = nightThread(t, { openai: [waits, textReply('Built.')] });
    if (gone) on.leave(8);
    const open = answering(on);
    on.send('Build it.', pick('openai'));
    await open;
    const service = crash(t, on);
    assert.equal(on.read().turns[0]?.state, 'failed');
    assert.equal(on.openai.requests.length, 1, 'nothing starts before the providers were read');
    const done = turnReaches(on, 'done');
    service.carryOn();
    if (!gone) {
      assert.equal(on.openai.requests.length, 1);
      assert.equal(on.away.record(), null);
      continue;
    }
    await done;
    const [cut, again] = on.read().turns;
    assert.equal(again?.userMessageId, cut?.userMessageId, 'the same message, sent once');
    assert.equal(texts(on).filter((text) => text === GOES_ON).length, 1);
    const record = on.away.record();
    assert.equal(record?.restarts, 1);
    assert.deepEqual(
      record?.carried.map(({ what, turnId, tries, state }) => [what, turnId, tries, state]),
      [['turn', cut?.id, 1, 'going']],
    );
    service.carryOn();
    assert.equal(on.openai.requests.length, 2, 'once is enough');
  }
});

test('work that waits to go on is still there after another restart, or says the time was over', {
  timeout: 30000,
}, async (t) => {
  for (const back of [false, true]) {
    const on = nightThread(t, { openai: [waits, textReply('Built.'), textReply('And that.')] });
    on.leave(8);
    const open = answering(on);
    on.send('Build it.', pick('openai'));
    await open;
    on.send('Then do this.', pick('openai'));
    // CrewKite goes down twice more before it was ready to go on.
    for (let restarts = 0; restarts < 2; restarts += 1) crash(t, on);
    if (back) on.back();
    const service = crash(t, on);
    assert.equal(service.carries, true);
    assert.equal(on.openai.requests.length, 1, 'the queue waits behind the work');
    const second = until(
      on,
      (read) => read.turns.at(-1)?.state === 'done' && !read.thread.queued.length,
    );
    service.carryOn();
    await second;
    const [entry] = on.away.record()?.carried ?? [];
    assert.deepEqual([entry?.state, entry?.tries], [back ? 'held' : 'going', 1]);
    assert.equal(on.openai.requests.length, back ? 2 : 3);
    assert.match(on.openai.requests.at(-1)?.prompt ?? '', /Then do this\./);
    assert.equal(texts(on).filter((text) => text === GOES_ON).length, back ? 0 : 1);
  }
});

test('a review a restart cut off runs again and the crew finishes', {
  timeout: 30000,
}, async (t) => {
  const on = nightThread(t, {
    openai: [writes('net.mjs', 'export const net = 1;\n')],
    reviews: [waits, textReply('Looks right.\nFindings: 0')],
  });
  on.leave(8);
  on.send('Change it.', pick('openai'));
  await until(
    on,
    (read) => read.turns.at(-1)?.role === 'reviewer' && read.turns.at(-1)?.state === 'running',
  );
  crash(t, on);
  const service = crash(t, on);
  assert.equal(on.read().thread.crewChain?.step, 'stopped');
  service.carryOn();
  await until(on, (read) => read.thread.crewChain?.step === 'finished');
  assert.equal(on.openai.requests.length, 1, 'the builder is not asked again');
  assert.equal(on.anthropic.requests.length, 2);
  assert.match(texts(on).at(-1) ?? '', /^Crew finished/);
});

test('checks a restart cut off run again before the review', { timeout: 30000 }, async (t) => {
  let launches = 0;
  const first = Promise.withResolvers<void>();
  const real = createOwnedProjectCommandRunner({ deadlineMs: 20_000 });
  // The first check never ends, as when CrewKite goes down under it.
  const checkRunner: OwnedProjectCommandRunner = {
    launch: (request, lifecycle) => {
      launches += 1;
      if (launches > 1) return real.launch(request, lifecycle);
      first.resolve();
      const none = async function* () {};
      return { stdout: none(), stderr: none(), terminal: new Promise(() => {}), stop: () => {} };
    },
  };
  const on = nightThread(t, {
    openai: [textReply('Ready.'), writes('net.mjs', 'export const net = 1;\n')],
    reviews: [textReply('Findings: 0'), textReply('Looks right.\nFindings: 0')],
    deps: { checkRunner },
  });
  on.send('Get ready.', pick('openai'));
  await until(on, (read) => read.thread.crewChain?.step === 'finished');
  on.store.transaction(() =>
    on.service.configure({ taskId: on.taskId, checks: { add: 'node --version' } }),
  );
  on.leave(8);
  on.send('Change it.', pick('openai'));
  await first.promise;
  const service = crash(t, on);
  service.carryOn();
  await until(on, (read) => read.turns.length === 4 && read.thread.crewChain?.step === 'finished');
  assert.equal(launches, 2);
  assert.equal(on.openai.requests.length, 2, 'the builder is not asked again');
  assert.equal(on.read().thread.checks?.runs.at(-1)?.status, 'passed');
});

test('a plan a restart cut off keeps the slices that were done', { timeout: 60000 }, async (t) => {
  const time = awayFor();
  const plan = await lanePlan(t, {
    slices: 2,
    after: true,
    gate: () => '',
    openai: [writes('a.txt', 'one\n')],
    local: [waits, writes('b.txt', 'two\n'), waits, textReply('Findings: 0')],
    deps: { away: time.deps },
  });
  time.on(plan);
  time.leave(8);
  await plan.until((read) =>
    read.turns.some((turn) => turn.slice === 2 && turn.state === 'running'),
  );
  const service = crash(t, plan);
  assert.deepEqual(
    plan.read().thread.plan?.slices.map(({ status }) => status),
    ['done', 'not-run'],
  );
  assert.equal(plan.outcomes.at(-1), 'paused', 'a plan that goes on has not failed');
  service.carryOn();
  // Every slice is done and CrewKite goes down again in the final review, twice in a row.
  while (plan.local.requests.length < 3) await new Promise((resolve) => setTimeout(resolve, 10));
  crash(t, plan);
  const again = crash(t, plan);
  assert.equal(plan.read().thread.plan?.phase, 'stopped');
  again.carryOn();
  await plan.until((read) => read.thread.plan?.phase === 'finished');
  const built = plan.read().turns.filter((turn) => turn.role === 'assistant' && turn.slice);
  assert.deepEqual(
    built.map(({ slice, state }) => [slice, state]),
    [
      [1, 'done'],
      [2, 'failed'],
      [2, 'done'],
    ],
  );
  assert.equal(plan.outcomes.at(-1), 'finished');
});

test('a person who is back first finds the thread stopped, and what waited behind it goes ahead', {
  timeout: 30000,
}, async (t) => {
  const on = nightThread(t, { openai: [waits, textReply('And the other thing.')] });
  on.leave(8);
  const open = answering(on);
  on.send('Build it.', pick('openai'));
  await open;
  on.send('Then do this.', pick('openai'));
  const service = crash(t, on);
  on.store.transaction(() => on.away.set(null));
  assert.equal(on.openai.requests.length, 1, 'the queue waits until it is settled');
  const done = turnReaches(on, 'done');
  service.carryOn();
  await done;
  assert.equal(on.openai.requests.length, 2);
  assert.match(on.openai.requests[1]?.prompt ?? '', /Then do this\./);
  assert.ok(texts(on).some((text) => /did not go on\. The time away was over/.test(text)));
  assert.equal(on.away.record()?.carried[0]?.state, 'held');
});

test('work that brings CrewKite down stops after three tries', { timeout: 30000 }, async (t) => {
  const on = nightThread(t, { openai: [waits] });
  on.leave(8);
  let open = answering(on);
  on.send('Build it.', pick('openai'));
  await open;
  for (let tries = 1; tries <= 3; tries += 1) {
    const service = crash(t, on);
    open = answering(on);
    service.carryOn();
    await open;
    assert.equal(on.openai.requests.length, tries + 1);
  }
  crash(t, on).carryOn();
  assert.equal(on.openai.requests.length, 4);
  const record = on.away.record();
  assert.equal(record?.restarts, 4);
  assert.equal(record?.carried[0]?.state, 'held', 'the page no longer says it went on');
  assert.deepEqual(
    record?.events.map(({ event, line }) => [event, line]),
    [['failed', 'CrewKite restarted and the work stopped.']],
  );
});

test('the work waits for a process from before the restart, and says when it cannot go on', {
  timeout: 30000,
}, async (t) => {
  const on = nightThread(t, { openai: [waits, textReply('Built.')], groups: [4242] });
  on.leave(8);
  const open = answering(on);
  on.send('Build it.', pick('openai'));
  await open;
  const service = crash(t, on);
  service.carryOn();
  assert.equal(on.openai.requests.length, 1);
  assert.equal(on.timers.at(-1)?.wait, 60_000);
  on.present.clear();
  on.signedOut.add('openai');
  on.timers.at(-1)?.work();
  assert.equal(on.openai.requests.length, 1);
  assert.match(
    texts(on).at(-1) ?? '',
    /^CrewKite restarted while you were away and did not go on\. OpenAI is signed out/,
  );
  assert.ok(
    !texts(on).includes(GOES_ON),
    'a start that was refused leaves no line that it went on',
  );
  const [held] = on.away.record()?.carried ?? [];
  assert.equal(held?.state, 'held');
  assert.equal(on.away.record()?.events.at(-1)?.event, 'failed');
});
