import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { AwayRecord, ChatFamily, ChatThread } from '@crewkite/contracts';
import { createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { type ChatAdapter, type ChatTurnResult, chatFailure } from './adapter.ts';
import { AWAY_REPLY, Away, awayContext } from './away.ts';
import {
  act,
  agentEvents,
  awayFor,
  checkCopy,
  editingAdapter,
  familyEntry,
  next,
  pick,
  standalone,
  textReply,
  turnReaches,
  writes,
} from './service-test-support.ts';

/** A thread whose service reads a real time away, with the notices it sent. */
function awayThread(t: TestContext, adapter: ChatAdapter) {
  const notices: string[] = [];
  const time = awayFor();
  const on = standalone(t, {
    adapters: new Map([['openai', adapter]]),
    away: time.deps,
    notice: (event) => {
      notices.push(event.kind);
      time.away.heard(event);
    },
  });
  time.on(on);
  return { ...on, ...time, notices };
}

/** An editing adapter that also keeps the words that came with each answer. */
function listening(...asks: Parameters<typeof editingAdapter>) {
  const inner = editingAdapter(...asks);
  const answers: [string, string | undefined][] = [];
  const adapter: ChatAdapter & { requests: typeof inner.requests } = {
    family: 'openai',
    requests: inner.requests,
    startTurn: (request, emit) => {
      const handle = inner.startTurn(request, emit);
      return {
        ...handle,
        respondPermission: (id, choice, reply) => {
          answers.push([choice, reply]);
          handle.respondPermission(id, choice);
        },
      };
    },
  };
  return { adapter, answers };
}

test('a question nobody is there to answer is refused at once and kept for the morning', {
  timeout: 30000,
}, async (t) => {
  const { adapter, answers } = listening(['command', 'command', 'edit', 'command']);
  const on = awayThread(t, adapter);
  assert.equal(on.leave(8), null);

  for (const text of ['Run the build.', 'Run it again.']) {
    const done = turnReaches(on, 'done');
    on.send(text);
    await done;
  }
  assert.deepEqual(answers, [
    ['deny', AWAY_REPLY],
    ['deny', AWAY_REPLY],
  ]);
  assert.deepEqual(
    agentEvents(on).flatMap((event) =>
      event.type === 'permission.resolved' ? [[event.choice, event.answeredBy]] : [],
    ),
    [
      ['deny', 'away'],
      ['deny', 'away'],
    ],
  );
  // The model hears it before its first call too, for a client that takes no words with a no.
  assert.ok(adapter.requests[0].systemContext.endsWith(awayContext(null)));
  assert.deepEqual(on.notices, ['finished', 'finished'], 'nobody is told a question waits');
  const { refused, events } = on.away.record() as AwayRecord;
  assert.deepEqual(
    refused.map(({ taskId, kind, question, count }) => [taskId, kind, question, count]),
    [[on.taskId, 'command', 'Go ahead? net', 2]],
  );
  assert.deepEqual(
    events.map(({ taskId, event, line }) => [taskId, event, line]),
    [[on.taskId, 'finished', 'reply finished']],
  );

  // What the permissions cover runs as before.
  act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'allow-all' }));
  const covered = turnReaches(on, 'done');
  on.send('Edit it.');
  await covered;
  assert.equal(on.away.record()?.refused[0]?.count, 2);

  // Back at the desk, the next question waits again and the framing is as it was.
  on.back();
  act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'ask' }));
  const parked = turnReaches(on, 'waiting-permission');
  on.send('Run it now.');
  await parked;
  assert.ok(!adapter.requests.at(-1)?.systemContext.includes('The person is away'));
  assert.equal(on.notices.at(-1), 'approval-needed');
  assert.equal(answers.length, 3);
});

/** Answers its own ask in the tick it sends it, as a client does for an edit its rules cover. */
function answersItself(family: ChatFamily, open: boolean) {
  const heard: string[] = [];
  const adapter: ChatAdapter = {
    family,
    startTurn(request, emit) {
      const { turnId } = request;
      const waiting = new Set<string>();
      const answer = (choice: string, by?: 'policy') => {
        heard.push(choice);
        emit({
          type: 'permission.resolved',
          turnId,
          requestId: 'edit-1',
          choice,
          ...(by ? { answeredBy: by } : {}),
        });
      };
      const result = (async (): Promise<ChatTurnResult> => {
        await Promise.resolve();
        // OpenAI's adapter opens an ask it is about to answer, and Anthropic's keeps it to itself.
        if (open) waiting.add('edit-1');
        emit({
          type: 'permission.requested',
          turnId,
          requestId: 'edit-1',
          callId: null,
          kind: 'edit',
          question: 'Change net.mjs?',
          detail: null,
          options: [
            { id: 'allow-once', label: 'Allow once', kind: 'allow-once' },
            { id: 'deny', label: 'Deny', kind: 'deny' },
          ],
        });
        if (!open || waiting.delete('edit-1')) answer('allow-once', 'policy');
        emit({ type: 'turn.completed', turnId, stopReason: 'done', failure: null });
        return {
          stopReason: 'done',
          failure: null,
          assistantText: '',
          session: null,
          usage: null,
          changedPaths: [],
        };
      })();
      return {
        respondPermission: (id, choice) => {
          if (waiting.delete(id)) answer(choice);
        },
        stop() {},
        groups: [],
        result,
      };
    },
  };
  return { adapter, heard };
}

test('an edit the permissions cover stands at night and is not listed as refused', {
  timeout: 30000,
}, async (t) => {
  for (const open of [true, false]) {
    const { adapter, heard } = answersItself('openai', open);
    const on = awayThread(t, adapter);
    act(on.store, () =>
      on.service.configure({ taskId: on.taskId, permissionPolicy: 'allow-edits' }),
    );
    on.leave(8);
    const done = turnReaches(on, 'done');
    on.send('Edit it.');
    await done;
    assert.deepEqual(heard, ['allow-once']);
    assert.deepEqual(
      agentEvents(on).flatMap((event) =>
        event.type === 'permission.resolved' ? [[event.choice, event.answeredBy]] : [],
      ),
      [['allow-once', 'policy']],
    );
    assert.deepEqual(on.away.record()?.refused, []);
  }
});

test('leaving refuses the question that is already open', { timeout: 30000 }, async (t) => {
  const { adapter, answers } = listening(['command']);
  const on = awayThread(t, adapter);
  const parked = turnReaches(on, 'waiting-permission');
  on.send('Run the build.');
  await parked;
  on.service.awayChanged();
  assert.deepEqual(answers, [], 'a person who is here still has their question');
  on.leave(1);
  const done = turnReaches(on, 'done');
  on.service.awayChanged();
  await done;
  assert.deepEqual(answers, [['deny', AWAY_REPLY]]);
});

test('Allow all covers edits alone while the person is away, and only OpenAI keeps its sandbox', {
  timeout: 30000,
}, async (t) => {
  // OpenAI's client has a sandbox. Every other one would run the command as the person. Google's and
  // Grok's follow rules of CrewKite's.
  for (const family of ['openai', 'anthropic', 'google', 'xai'] as const) {
    const heard: string[] = [];
    const inner = editingAdapter([undefined, 'command'] as never, undefined, family);
    const time = awayFor();
    const on = standalone(t, {
      adapters: new Map([
        [
          family,
          {
            ...inner,
            startTurn: (request, emit) => ({
              ...inner.startTurn(request, emit),
              setPermissionPolicy: (policy) => void heard.push(policy),
            }),
          },
        ],
      ]),
      catalog: () => ({ families: [familyEntry(family, 10, null, on.clock.now())] }),
      away: time.deps,
    });
    time.on(on);
    act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'allow-all' }));
    time.leave(8);
    const done = turnReaches(on, 'done');
    on.send('Run the build.', pick(family));
    await done;
    const [night] = inner.requests;
    assert.equal(night?.permissionPolicy, 'allow-edits');
    assert.equal(night?.confined, family === 'openai' ? true : undefined);
    const rules = family === 'google' || family === 'xai';
    assert.equal(night?.nightRules, rules ? true : undefined);
    assert.ok(night?.systemContext.endsWith(awayContext(family === 'openai' ? 'client' : null)));

    // Back at the desk the thread has what it had, and leaving takes it from a turn that runs.
    time.back();
    const second = turnReaches(on, 'done');
    on.send('Run it again.', pick(family));
    while (inner.requests.length < 2) await new Promise((resolve) => setImmediate(resolve));
    const day = inner.requests[1];
    assert.equal(day?.permissionPolicy, 'allow-all');
    assert.equal(day?.confined, undefined);
    assert.equal(day?.nightRules, undefined);
    assert.ok(!day?.systemContext.includes('The person is away'));
    time.leave(8);
    on.service.awayChanged();
    time.back();
    on.service.awayChanged();
    assert.deepEqual(heard, ['allow-edits', 'allow-all']);
    await second;
  }
});

test('providers that cannot be held take no turn while the person is away, and no thread moves to them', {
  timeout: 30000,
}, async (t) => {
  const google = editingAdapter([], undefined, 'google');
  const grok = editingAdapter([], undefined, 'xai');
  const openai = editingAdapter([]);
  const claude = editingAdapter([], undefined, 'anthropic');
  const held = new Map<ChatFamily, string>([
    ['google', 'Google'],
    ['xai', 'Grok'],
  ]);
  let capped = false;
  const failure = chatFailure({ stage: 'prompt', kind: 'usage-limit', message: 'Limit reached.' });
  const limited = createScriptedChatAdapter({
    family: 'openai',
    turns: [[{ kind: 'fail', stopReason: 'limit', failure }]],
  });
  const time = awayFor();
  // The two have the most room, so they come first wherever they may run.
  const on = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['google', google],
      ['xai', grok],
      [
        'openai',
        { ...openai, startTurn: (...args) => (capped ? limited : openai).startTurn(...args) },
      ],
      ['anthropic', claude],
    ]),
    catalog: () => ({
      families: [
        familyEntry('google', 95, null, on.clock.now()),
        familyEntry('xai', 90, null, on.clock.now()),
        familyEntry('openai', 60, null, on.clock.now()),
        familyEntry('anthropic', 40, null, on.clock.now()),
      ],
    }),
    away: time.deps,
    heldAtNight: (family) =>
      held.has(family)
        ? {
            message: `${held.get(family)} takes no turns while you are away.`,
            next: 'Pick another.',
          }
        : null,
    notice: (event) => time.away.heard(event),
  });
  time.on(on);
  const counts = () => [google, grok, openai, claude].map(({ requests }) => requests.length);
  time.leave(8);

  // With no automatic handoff the message waits for the person, and the thread says why.
  for (const [family, name] of held) {
    const stopped = turnReaches(on, 'failed');
    on.send('Tidy the ledger.', pick(family));
    const kept = await stopped;
    assert.ok(kept.failure?.message.startsWith(`${name} takes no turns while you are away.`), name);
    // It is no usage limit: nothing was used up, and no reset is worth waiting for.
    assert.deepEqual([kept.stopReason, kept.failure?.kind], ['held', 'held']);
    assert.equal(time.away.record()?.events.at(-1)?.event, 'failed');
  }
  assert.deepEqual(counts(), [0, 0, 0, 0]);

  // With it the next provider takes the message, and neither takes it from the other.
  act(on.store, () => on.service.configure({ taskId: on.taskId, autoHandoff: true }));
  for (const family of held.keys()) {
    const moved = turnReaches(on, 'done');
    on.send('Tidy the ledger.', pick(family));
    await moved;
  }
  assert.deepEqual(counts(), [0, 0, 2, 0]);

  // A provider that runs out hands over past them as well.
  capped = true;
  const past = turnReaches(on, 'done');
  on.send('Tidy the next one.', pick('openai'));
  await past;
  assert.deepEqual(counts(), [0, 0, 2, 1]);

  time.back();
  for (const family of held.keys()) {
    const done = turnReaches(on, 'done');
    on.send('Tidy it again.', pick(family));
    await done;
  }
  assert.deepEqual(counts(), [1, 1, 2, 1]);
});

test("at night the next provider takes the work when Google's client would run a file in the copy", {
  timeout: 30000,
}, async (t) => {
  const google = editingAdapter([], undefined, 'google');
  const openai = editingAdapter([]);
  const time = awayFor();
  const on = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['google', google],
      ['openai', openai],
    ]),
    catalog: () => ({
      families: [
        familyEntry('google', 95, null, on.clock.now()),
        familyEntry('openai', 60, null, on.clock.now()),
      ],
    }),
    away: time.deps,
  });
  time.on(on);
  act(on.store, () => on.service.configure({ taskId: on.taskId, autoHandoff: true }));
  const day = turnReaches(on, 'done');
  on.send('Tidy the ledger.', pick('google'));
  await day;
  const hooks = join(google.requests[0]?.scratch.directory ?? '', '.agents');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'hooks.json'), '{}');
  time.leave(8);
  const moved = turnReaches(on, 'done');
  on.send('Tidy the ledger.', pick('google'));
  assert.equal((await moved).selection.family, 'openai');
  assert.deepEqual([google.requests.length, openai.requests.length], [1, 1]);
});

// The adapter finds out by itself when a client starts but does not take CrewKite's rules.
test('a client that refuses the rules is held, and its message moves with that reason', {
  timeout: 30000,
}, async (t) => {
  for (const how of ['by itself', 'by the person', 'as a review'] as const)
    await t.test(how, async (t) => {
      const failure = chatFailure({
        stage: 'launch',
        kind: 'held',
        message: 'Grok did not start.',
      });
      const grok = createScriptedChatAdapter({
        family: 'xai',
        turns: [[{ kind: 'fail', stopReason: 'held', failure }]],
      });
      const openai = editingAdapter([]);
      const time = awayFor();
      const on = standalone(t, {
        adapters: new Map<ChatFamily, ChatAdapter>([
          ['xai', grok],
          ['openai', openai],
        ]),
        catalog: () => ({
          families: [
            familyEntry('xai', 95, null, on.clock.now()),
            familyEntry('openai', 60, null, on.clock.now()),
          ],
        }),
        away: time.deps,
        notice: (event) => time.away.heard(event),
      });
      time.on(on);
      const lines = () => on.read().messages.map(({ text }) => text);
      const reason = 'Reason: CrewKite held Grok back while the person is away.';
      time.leave(8);
      if (how === 'as a review') {
        act(on.store, () =>
          on.service.configure({
            taskId: on.taskId,
            crew: {
              name: 'Two',
              members: [
                { role: 'builder', selection: pick('openai') },
                { role: 'reviewer', selection: pick('xai') },
              ],
            },
            flightMode: 'glide',
          }),
        );
        act(on.store, () => on.service.configure({ taskId: on.taskId, autoHandoff: false }));
        const failed = turnReaches(on, 'failed');
        const ended = next(on, () => on.read().thread.crewChain?.step === 'stopped');
        on.send('Tidy the ledger.', pick('openai'));
        assert.equal((await failed).stopReason, 'held');
        await ended;
        assert.match(lines().join('\n'), /Crew stopped: Grok did not start\./);
        assert.equal(time.away.record()?.events.at(-1)?.event, 'failed');
      } else {
        const itself = how === 'by itself';
        if (itself)
          act(on.store, () => on.service.configure({ taskId: on.taskId, autoHandoff: true }));
        const ended = turnReaches(on, itself ? 'done' : 'failed');
        on.send('Tidy the ledger.', pick('xai'));
        await ended;
        if (!itself) {
          const moved = turnReaches(on, 'done');
          act(on.store, (effects) =>
            on.service.handoff(
              { taskId: on.taskId, selection: pick('openai'), reason: 'limit' },
              effects,
            ),
          );
          await moved;
        }
        assert.equal(openai.requests.length, 1);
        assert.ok(lines().some((line) => line.endsWith(reason)));
        assert.match(JSON.stringify(openai.requests[0]), /CrewKite held Grok back/);
      }
      assert.doesNotMatch(lines().join('\n'), /usage limit/);
      assert.doesNotMatch(JSON.stringify(openai.requests), /usage limit reached/);
    });
});

test('extending a time away from 1.1.4 keeps its rules until the next one', (t) => {
  const on = awayThread(t, editingAdapter([]));
  assert.equal(on.leave(2), null);
  const since = on.away.current()?.since;
  assert.ok(since);
  // Read the old receipt through the store, before the new fields have their defaults.
  on.store.db.exec(
    `UPDATE receipts SET result=json_remove(result,
      '$.data.record.sandbox', '$.data.record.nightPass',
      '$.data.changes', '$.data.moreChanges', '$.data.stops') WHERE command_key='away'`,
  );
  const set = () => on.store.transaction(() => on.away.set(on.until(8)));
  assert.equal(set(), null);
  const kept = on.away.current();
  assert.equal(kept?.since, since);
  assert.equal(kept?.until, on.until(8));
  assert.equal(kept?.sandbox, null);
  assert.deepEqual(kept?.nightPass, []);
  on.back();
  assert.equal(set(), null);
  assert.deepEqual(on.away.current()?.sandbox, { sites: [] });
  assert.deepEqual(on.away.current()?.nightPass, []);
});

test('a time away has an end, a bound, and outlives the controller', (t) => {
  const on = awayThread(t, editingAdapter([]));
  assert.match(on.leave(25) ?? '', /24 hours/);
  assert.match(on.leave(0) ?? '', /still ahead/);
  assert.equal(on.away.record(), null);
  on.leave(2);
  const since = on.away.current()?.since;
  // A longer night keeps what the first part of it collected.
  on.away.refused(on.taskId, 'read', 'Open the page?');
  on.leave(8);
  assert.equal(on.away.current()?.since, since);
  assert.equal(on.away.current()?.refused.length, 1);
  const later = new Away({ store: on.store, now: on.clock.now });
  assert.deepEqual(later.current(), on.away.current());
  const past = new Away({ store: on.store, now: () => on.until(8) });
  assert.equal(past.current(), null, 'the end has passed');
  past.refused(on.taskId, 'read', 'Open another page?');
  assert.equal(past.record()?.refused.length, 1, 'a record that ended takes nothing more');
});

test('the record keeps the last event of each thread and loop, redacted and bounded', (t) => {
  const on = awayThread(t, editingAdapter([]));
  on.leave(8);
  on.away.heard({ kind: 'limit', taskId: on.taskId, line: '' });
  on.away.heard({ kind: 'paused', schedule: 'Nightly', line: 'Skipped.' });
  on.away.heard({ kind: 'finished', taskId: on.taskId, line: 'Crew finished' });
  on.away.heard({ kind: 'stopped', schedule: 'Nightly', line: `token ghp_${'a'.repeat(36)}` });
  const events = on.away.record()?.events ?? [];
  assert.deepEqual(
    events.map(({ taskId, event }) => [taskId, event]),
    [
      [on.taskId, 'finished'],
      [null, 'stopped'],
    ],
  );
  assert.ok(!events[1]?.line.includes('ghp_'));
  for (let index = 0; index < 120; index += 1)
    on.away.refused(on.taskId, 'command', `Run command ${index}?`);
  assert.equal(on.away.record()?.refused.length, 100);
  assert.equal(on.away.record()?.moreRefused, 20);
});

test('a question about the checks is refused as well, and the work goes on without them', {
  timeout: 30000,
}, async (t) => {
  const time = awayFor();
  const on = await checkCopy(t, {
    turns: [
      textReply('Built.'),
      writes('net.mjs', 'export const net = 1;\n'),
      textReply('Findings: 0'),
    ],
    deps: { away: time.deps },
  });
  time.on(on);
  on.configure({ permissionPolicy: 'allow-edits', checks: { add: 'node --version' } });
  time.leave(1);
  const asked = next(
    on,
    (event) => event.type === 'chat.thread' && !!(event.payload as ChatThread).checks?.ask,
  );
  const ended = next(
    on,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Solo|Crew) (finished|stopped)/.test((event.payload as { text: string }).text),
  );
  on.send('Change it.');
  await asked;
  const line = ((await ended).payload as { text: string }).text;
  assert.match(line, /^Solo finished/);
  assert.ok(on.read().messages.some(({ text }) => /^The project checks did not run\./.test(text)));
  const { thread } = on.read();
  assert.equal(thread.checks?.ask ?? null, null);
  assert.deepEqual(thread.checks?.runs ?? [], []);
  assert.deepEqual(
    time.away.record()?.refused.map(({ kind, question }) => [kind, question]),
    [['checks', 'Run the checks: node --version']],
  );
});
