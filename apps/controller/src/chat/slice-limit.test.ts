// What a plan does when a provider reaches its usage limit in the middle of a slice's step
// (ADR 0089). Every test plays scripted clients through the whole chat service, so the limit
// arrives the way an adapter reports it, after the turn has already written files.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ChatCrew, ChatFamily, ChatModelSelection, ChatThreadRead } from '@crewkite/contracts';
import { createTestClock } from '@crewkite/testkit';
import { type ChatScriptStep, createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { git } from '../host/source.ts';
import { chatFailure } from './adapter.ts';
import { chatScratchDirectory } from './scratch-folder.ts';
import type { ChatServiceDeps } from './service.ts';
import {
  act,
  apiConnection,
  assignConnection,
  awayFor,
  creditEntry,
  familyEntry,
  next,
  pick,
  standalone,
  textReply,
  writes,
} from './service-test-support.ts';

/** The provider refuses to go on, the way a used up window ends a turn that was already working. */
const limit: ChatScriptStep = {
  kind: 'fail',
  stopReason: 'limit',
  failure: chatFailure({
    stage: 'stream',
    kind: 'usage-limit',
    message: 'The weekly limit is reached.',
  }),
};
/** A question only the person answers under Allow edits, so the turn holds until the test does. */
const hold: ChatScriptStep = {
  kind: 'permission',
  requestId: 'hold',
  question: 'May I go on?',
  toolKind: 'other',
};
const clean = textReply('Findings: 0');
const builds = (path: string, text = `${path}\n`) => [
  ...writes(path, text),
  ...textReply('Built.'),
];

type SliceRow = {
  brief?: string;
  files?: string[];
  depends?: number[];
  difficulty?: 'medium' | 'hard';
  readOnly?: boolean;
};
type Member = ChatCrew['members'][number]['role'];
const large = (family: ChatFamily) => ({ ...pick(family), model: `${family}-large` });

/**
 * A plan in Glide, with Allow all and Continue on another provider on. OpenAI plans, and its
 * scripts follow the plan. Anthropic builds unless the row's crew says otherwise. Percents rank
 * the providers: Anthropic 90, OpenAI 40 and Google 30 left, each only when the row gives it a
 * script. Each provider has a second, large model that nothing picks on its own. `check` is the body of a script the project runs as its one check after each writing
 * turn.
 */
async function plan(
  t: TestContext,
  row: {
    clients: Partial<Record<ChatFamily, ChatScriptStep[][]>>;
    slices?: SliceRow[];
    crew?: Partial<Record<Member, ChatFamily | ChatModelSelection>>;
    left?: Partial<Record<ChatFamily, number>>;
    request?: string;
    autoHandoff?: boolean;
    policy?: 'allow-edits';
    check?: string;
    deps?: Partial<ChatServiceDeps>;
    before?: (thread: ReturnType<typeof standalone>) => void;
  },
) {
  const now = createTestClock().now();
  const slices = (row.slices ?? [{}]).map((slice, index) => ({
    id: index + 1,
    title: `Part ${index + 1}`,
    brief: `Do part ${index + 1}.`,
    files: [],
    depends: [],
    difficulty: 'medium',
    readOnly: false,
    doneWhen: row.check && !slice.readOnly ? ['custom:1'] : [],
    ...slice,
  }));
  const planned = textReply(
    `\`\`\`json plan\n${JSON.stringify({ planId: 'p1', goal: 'Split it.', slices })}\n\`\`\``,
  );
  const clients = { ...row.clients, openai: [planned, ...(row.clients.openai ?? [clean])] };
  const adapters = new Map(
    (Object.keys(clients) as ChatFamily[]).map((family) => [
      family,
      {
        ...createScriptedChatAdapter({ family, turns: clients[family] ?? [] }),
        // Each client takes an API connection too, for the row that assigns one.
        connectionModes: ['api' as const],
      },
    ]),
  );
  const left = { anthropic: 90, openai: 40, google: 30, local: 20, ...row.left };
  const families = [...adapters.keys()].map((family) => {
    const entry = familyEntry(family, left[family as keyof typeof left] ?? null, null, now);
    const models = entry.models.flatMap((model) => [
      model,
      { ...model, model: large(family).model },
    ]);
    return { ...entry, models };
  });
  const notices: string[] = [];
  const thread = standalone(t, {
    adapters,
    catalog: () => ({ families }),
    notice: ({ kind }) => notices.push(kind),
    ...row.deps,
  });
  const { store, service, taskId, root } = thread;
  t.after(() => service.close());
  if (row.check) {
    writeFileSync(join(root, 'gate.mjs'), row.check);
    git(root, ['add', '--', 'gate.mjs']);
    git(root, ['commit', '-q', '-m', 'Add the gate.', '--', 'gate.mjs'], undefined, {
      name: 'Fixture',
      email: 'fixture@example.invalid',
      at: '2026-10-15T18:00:00Z',
    });
  }
  const crew = { builder: 'anthropic', orchestrator: 'openai', ...row.crew } as const;
  store.transaction(() =>
    service.configure({
      taskId,
      crew: {
        name: 'Plan crew',
        members: Object.entries(crew).map(([role, chosen]) => ({
          role,
          selection: typeof chosen === 'string' ? pick(chosen) : chosen,
        })),
      } as ChatCrew,
      flightMode: 'glide',
      permissionPolicy: row.policy ?? 'allow-all',
      ...(row.check ? { checks: { add: 'node gate.mjs' } } : {}),
    }),
  );
  // Glide switches it on, so a row that wants it off says so once Glide is on.
  store.transaction(() => service.configure({ taskId, autoHandoff: row.autoHandoff ?? true }));
  row.before?.(thread);
  const until = (ok: (read: ChatThreadRead) => boolean) =>
    ok(thread.read())
      ? Promise.resolve()
      : next(thread, () => ok(thread.read())).then(() => undefined);
  const ended = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Crew (finished|stopped)|Plan (stopped|paused))/.test(
        (event.payload as { text: string }).text,
      ),
  ).then((event) => (event.payload as { text: string }).text);
  const sent = thread.send(row.request ?? 'Split the work.', pick('openai'));
  assert.equal(sent.outcome, 'applied', JSON.stringify(sent));
  const texts = () => thread.read().messages.map((message) => message.text);
  return {
    ...thread,
    families,
    notices,
    ended,
    until,
    requests: (family: ChatFamily) => adapters.get(family)?.requests ?? [],
    /** The slice turns in the order they opened, as slice, role, provider and end. */
    turns: () =>
      thread
        .read()
        .turns.filter((turn) => turn.slice !== undefined)
        .map((turn) => `${turn.slice} ${turn.role} ${turn.selection.family} ${turn.state}`),
    /** The lines that say a slice moved. */
    moves: () => texts().filter((text) => /^Slice \d+ continued on/.test(text)),
    lines: texts,
    /** A file of the thread copy, or null when it is not there. */
    file: (path: string) => {
      const target = join(chatScratchDirectory(dirname(root), taskId), path);
      return existsSync(target) ? readFileSync(target, 'utf8') : null;
    },
    allow: (turnId: string) =>
      act(store, (effects) =>
        service.resolvePermission(
          { taskId, turnId, requestId: 'hold', choice: 'allow-once' },
          effects,
        ),
      ).outcome,
  };
}

const CUT = 'An earlier turn started this step and stopped at a usage limit.';
const move = (slice: number, to: string, from: string) =>
  `Slice ${slice} continued on ${to} from ${from}. Reason: usage limit reached.`;

// Claim: a build that reaches its provider's limit halfway is finished by the next provider in the
// same slice copy. The first provider's edits stay, the brief names the files they are in, both
// providers' files merge, and the plan goes on to its end with no failure notice. The thread keeps
// the provider the person picked for it.
test('the next provider finishes a build that a limit cut short', { timeout: 60000 }, async (t) => {
  const run = await plan(t, {
    clients: {
      anthropic: [[...writes('one.mjs', 'export const one = 1;\n'), limit]],
      openai: [builds('two.mjs'), clean],
    },
  });
  assert.match(await run.ended, /^Crew finished: 1 slice/);
  assert.deepEqual(run.turns(), ['1 assistant anthropic failed', '1 assistant openai done']);
  assert.deepEqual(run.moves(), [move(1, 'OpenAI', 'Anthropic')]);
  assert.deepEqual(
    [run.file('one.mjs'), run.file('two.mjs')],
    ['export const one = 1;\n', 'two.mjs\n'],
  );
  const [cut] = run.requests('anthropic');
  const taken = run.requests('openai')[1];
  assert.equal(taken?.scratch.directory, cut?.scratch.directory);
  assert(taken?.prompt.includes(CUT), taken?.prompt);
  assert(taken.prompt.includes('Files it changed:\n> one.mjs\n'), taken.prompt);
  assert(taken.prompt.includes('Do part 1.'), taken.prompt);
  assert(!cut?.prompt.includes(CUT), cut?.prompt);
  const { thread } = run.read();
  assert.deepEqual([thread.plan?.phase, thread.plan?.slices[0]?.status], ['finished', 'done']);
  assert.deepEqual(run.notices, ['finished']);
});

// Claim: a build that reached the limit before it wrote anything starts over. The next provider
// gets a fresh copy and the original brief, with nothing about an earlier turn.
test('a build with nothing written starts over on the next provider', {
  timeout: 60000,
}, async (t) => {
  const run = await plan(t, {
    clients: { anthropic: [[limit]], openai: [builds('two.mjs'), clean] },
  });
  assert.match(await run.ended, /^Crew finished: 1 slice/);
  const taken = run.requests('openai')[1]?.prompt ?? '';
  assert(taken.includes('Do part 1.') && !taken.includes(CUT), taken);
  assert.deepEqual(run.moves(), [move(1, 'OpenAI', 'Anthropic')]);
});

// Claim: nothing moves that the person ruled out. With Continue on another provider off the slice
// fails with the line it always had. A provider the message rules out takes no step, a turn on an
// API connection stays where the person put it, and a second provider at zero is no taker. Each of
// those stops the plan with a line that says how to go on, posts the limit and starts no turn.
test('a cut step stays where it is when the person ruled the move out', {
  timeout: 90000,
}, async (t) => {
  const cut = { anthropic: [[...writes('one.mjs', 'one\n'), limit]] };
  const own = 'Plan stopped: slice 1 failed. Run it again from the plan card.';
  const none =
    'Plan stopped: slice 1 reached a usage limit, and no other provider can take it. Run it again from the plan card.';
  const rows: [string, Partial<Parameters<typeof plan>[1]>, string][] = [
    ['automatic handoff is off', { autoHandoff: false }, own],
    ['the message rules OpenAI out', { request: "Split the work. Don't use OpenAI." }, none],
    [
      'the builder runs on an API connection',
      {
        before: ({ store, taskId, clock }) =>
          assignConnection(
            store,
            taskId,
            'builder',
            apiConnection(`con_${'2'.repeat(26)}`, 'anthropic', clock.now()),
          ),
      },
      own,
    ],
  ];
  for (const [name, row, line] of rows)
    await t.test(name, async (t) => {
      const run = await plan(t, { clients: cut, ...row });
      assert.equal(await run.ended, line);
      assert.deepEqual(run.turns(), ['1 assistant anthropic failed']);
      assert.deepEqual(run.moves(), []);
      assert.equal(run.requests('openai').length, 1);
      assert.equal(run.read().thread.plan?.slices[0]?.status, 'failed');
      assert.deepEqual(run.notices, ['limit']);
    });
});

// Claim: a slice never moves back to a provider it ran out on. A second limit passes the step to a
// third provider with the edits of both, and a later step set to a model that ran out goes straight
// there without asking it again. Another slice still starts on its own provider.
test('a slice never goes back to a provider that ran out on it', { timeout: 60000 }, async (t) => {
  const run = await plan(t, {
    slices: [{}, { depends: [1] }],
    crew: { reviewer: 'google' },
    clients: {
      anthropic: [
        [...writes('one.mjs', 'one\n'), limit],
        // Slice 2 starts here and finishes here.
        builds('four.mjs'),
      ],
      openai: [[...writes('two.mjs', 'two\n'), limit], clean],
      google: [
        builds('three.mjs'),
        textReply('two.mjs has no export.\nFindings: 1'),
        builds('two.mjs', 'export const two = 2;\n'),
        clean,
      ],
    },
  });
  assert.match(await run.ended, /^Crew finished: 2 slices/);
  assert.deepEqual(run.turns(), [
    '1 assistant anthropic failed',
    '1 assistant openai failed',
    '1 assistant google done',
    '1 reviewer google done',
    // The slice's own builder would fix it, and that provider ran out on this slice.
    '1 fixer google done',
    '1 reviewer google done',
    '2 assistant anthropic done',
    '2 reviewer google done',
  ]);
  assert.deepEqual(run.moves(), [
    move(1, 'OpenAI', 'Anthropic'),
    move(1, 'Google', 'OpenAI'),
    move(1, 'Google', 'Anthropic'),
  ]);
  const [third, , fix] = run.requests('google').map((request) => request.prompt);
  assert(third?.includes('Files it changed:\n> one.mjs\n> two.mjs\n'), third);
  assert(fix?.includes('two.mjs has no export.') && !fix.includes(CUT), fix);
  assert.deepEqual(['one.mjs', 'two.mjs', 'three.mjs', 'four.mjs'].map(run.file), [
    'one\n',
    'export const two = 2;\n',
    'three.mjs\n',
    'four.mjs\n',
  ]);
});

// Claim: a limit counts against the model that reached it. No move takes the slice back to that
// provider, but a later step the crew gives to another model there still opens on it, since a
// provider can meter one model on its own. When that model is out too, the step moves on.
test('a later step on another model of a provider that ran out still opens there', {
  timeout: 60000,
}, async (t) => {
  for (const out of [false, true])
    await t.test(out ? 'that model is out too' : 'that model has allowance', async (t) => {
      const run = await plan(t, {
        crew: { reviewer: large('anthropic') },
        clients: {
          anthropic: [[limit], out ? [limit] : clean],
          openai: [builds('one.mjs'), clean],
        },
      });
      assert.match(await run.ended, /^Crew finished: 1 slice/);
      assert.deepEqual(
        run
          .read()
          .turns.filter((turn) => turn.slice === 1)
          .map((turn) => `${turn.role} ${turn.selection.model} ${turn.state}`),
        [
          'assistant anthropic-model failed',
          'assistant openai-model done',
          ...(out
            ? ['reviewer anthropic-large failed', 'reviewer openai-model done']
            : ['reviewer anthropic-large done']),
        ],
      );
      const moved = move(1, 'OpenAI', 'Anthropic');
      assert.deepEqual(run.moves(), out ? [moved, moved] : [moved]);
    });
});

// Claim: a review and a fix that a limit cut short run again on the next provider from what they
// first had. The review reads the slice as it stands. The fix gets the review's findings and the
// files the earlier fix had changed.
test('a cut review and a cut fix keep the findings they work from', {
  timeout: 60000,
}, async (t) => {
  const run = await plan(t, {
    crew: { reviewer: 'openai', fixer: 'google' },
    left: { openai: 80, google: 70 },
    clients: {
      anthropic: [
        builds('one.mjs'),
        // OpenAI ran out on the first review, then Google on the fix.
        textReply('one.mjs drops the last row.\nFindings: 1'),
        builds('three.mjs'),
        clean,
      ],
      openai: [[limit], clean],
      google: [[...writes('two.mjs', 'half\n'), limit]],
    },
  });
  assert.match(await run.ended, /^Crew finished: 1 slice/);
  assert.deepEqual(run.turns(), [
    '1 assistant anthropic done',
    '1 reviewer openai failed',
    '1 reviewer anthropic done',
    '1 fixer google failed',
    '1 fixer anthropic done',
    '1 reviewer anthropic done',
  ]);
  assert.equal(run.service.landingFixes(run.taskId).fixes, 1);
  const [, review, fix] = run.requests('anthropic').map((request) => request.prompt);
  assert.equal(review, run.requests('openai')[1]?.prompt);
  assert(fix?.includes('> one.mjs drops the last row.'), fix);
  assert(fix.includes(`${CUT}`) && fix.includes('Files it changed:\n> two.mjs\n'), fix);
  assert.deepEqual([run.file('two.mjs'), run.file('three.mjs')], ['half\n', 'three.mjs\n']);
});

// Claim: a fix the checks asked for keeps their output. When a limit cuts the fix short, the next
// provider reads the same failure, and the slice merges only once the check passes.
test('a cut fix passes the failing check on', { timeout: 90000 }, async (t) => {
  const run = await plan(t, {
    check: [
      "import { existsSync } from 'node:fs';",
      "if (!existsSync('fixed.txt')) {",
      "  console.log('gate: fixed.txt is missing');",
      '  process.exit(1);',
      '}',
    ].join('\n'),
    clients: {
      anthropic: [builds('one.mjs'), [...writes('part.txt', 'half\n'), limit]],
      openai: [builds('fixed.txt'), clean],
    },
  });
  assert.match(await run.ended, /^Crew finished: 1 slice/);
  assert.deepEqual(run.turns(), [
    '1 assistant anthropic done',
    '1 fixer anthropic failed',
    '1 fixer openai done',
  ]);
  assert.equal(run.service.landingFixes(run.taskId).fixes, 1);
  const [, first] = run.requests('anthropic').map((request) => request.prompt);
  const second = run.requests('openai')[1]?.prompt ?? '';
  assert(first?.includes('gate: fixed.txt is missing'), first);
  assert(second.includes('gate: fixed.txt is missing'), second);
  assert(second.includes('Files it changed:\n> part.txt\n'), second);
  assert.deepEqual([run.file('part.txt'), run.file('fixed.txt')], ['half\n', 'fixed.txt\n']);
});

// Claim: a part of a plan is new work for a landing only once it merged with files in it. What
// stays in the part's own copy is no proof, whatever its turns wrote there.
test('a part that never merged starts no new count of fixes', { timeout: 90000 }, async (t) => {
  for (const merges of [false, true]) {
    const run = await plan(t, {
      check: `process.exit(${merges ? 0 : 1});`,
      clients: {
        anthropic: [
          builds('one.mjs'),
          ...(merges ? [clean] : [builds('two.mjs'), builds('three.mjs')]),
        ],
        openai: [clean, clean],
      },
    });
    assert.match(await run.ended, merges ? /^Crew finished: 1 slice/ : /^Plan stopped/);
    const planned = run.read().turns.find((turn) => turn.role === 'orchestrator')?.startedAt;
    assert(planned);
    const count = run.service.landingFixes(run.taskId);
    assert.equal(count.since, merges ? planned : '');
    assert.equal(count.fixes > 0, !merges);
  }
});

// Claim: a merge that a limit cut short is finished by the next provider, and everything both
// turns wrote into the thread copy counts as the slice's work, so its checks and Accept cover it.
test('the next provider finishes a merge that a limit cut short', { timeout: 60000 }, async (t) => {
  const run = await plan(t, {
    slices: [{}, { difficulty: 'hard' }],
    crew: { fixer: 'google' },
    clients: {
      anthropic: [builds('net.mjs', 'one\n'), builds('net.mjs', 'one\ntwo\n'), clean],
      google: [builds('net.mjs', 'two\n'), clean],
      openai: [[...writes('moved.mjs', 'moved\n'), ...writes('net.mjs', '<<<<\n'), limit], clean],
    },
  });
  assert.match(await run.ended, /^Crew finished: 2 slices/);
  assert.deepEqual(run.turns().slice(2), ['2 fixer openai failed', '2 fixer anthropic done']);
  assert.equal(run.service.landingFixes(run.taskId).fixes, 1);
  assert.deepEqual(run.moves(), [move(2, 'Anthropic', 'OpenAI')]);
  const taken = run.requests('anthropic')[1]?.prompt ?? '';
  assert(taken.includes('An earlier turn started this merge and stopped at a usage limit.'), taken);
  assert.deepEqual([run.file('net.mjs'), run.file('moved.mjs')], ['one\ntwo\n', 'moved\n']);
  const record = run.store
    .planSlices(run.taskId, run.read().thread.plan?.orchestratorTurnId)
    .find((value) => value.sliceId === 2);
  assert.deepEqual(record?.merged?.paths.toSorted(), ['moved.mjs', 'net.mjs']);
  assert.equal(record.merged.resolveOnly, undefined);
});

// Claim: a step waits in its lane while the provider that would take it runs another slice, writes
// nothing until it opens, and the plan keeps running. A step moved by the credit switch waits the
// same way. It used to pause the whole plan.
test('a step waits for a busy taker', { timeout: 90000 }, async (t) => {
  for (const credits of [false, true])
    await t.test(credits ? 'after the credit switch' : 'after a limit', async (t) => {
      const now = createTestClock().now();
      let out = false;
      const run = await plan(t, {
        slices: [{ difficulty: 'hard' }, {}],
        crew: { fixer: 'openai' },
        policy: 'allow-edits',
        clients: {
          anthropic: [credits ? builds('never.mjs') : [...writes('one.mjs', 'one\n'), limit]],
          openai: [
            [...writes('two.mjs', 'two\n'), hold, ...textReply('Built.')],
            builds('three.mjs'),
            clean,
          ],
        },
        ...(credits
          ? {
              deps: {
                catalog: () => ({
                  families: [
                    creditEntry('openai', 40, false, now),
                    creditEntry('anthropic', out ? 0 : 90, false, now),
                  ],
                }),
                // Anthropic runs out after the plan is made and before its slice starts.
                observe: (event) => {
                  if (event.kind === 'plan-proposed') out = true;
                },
              },
            }
          : {}),
      });
      await run.until(
        (read) =>
          read.turns.some((turn) => turn.state === 'waiting-permission') &&
          !read.turns.some((turn) => turn.selection.family === 'anthropic' && !turn.endedAt),
      );
      for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
      const waiting = run.read();
      assert.equal(waiting.thread.plan?.phase, 'running');
      assert.deepEqual(run.moves(), []);
      const held = waiting.turns.find((turn) => turn.state === 'waiting-permission');
      assert.equal(run.allow(held?.id ?? ''), 'applied');
      assert.match(await run.ended, /^Crew finished: 2 slices/);
      assert.deepEqual(run.moves(), [move(2, 'OpenAI', 'Anthropic')]);
      assert.equal(run.requests('anthropic').length, credits ? 0 : 1);
    });
});

// Claim: Local takes a cut build only when its window holds the slice's files, and a slice Local
// then outgrows never comes back to it or to the provider that ran out.
test('Local takes a cut build only when it fits, and once', { timeout: 60000 }, async (t) => {
  const outgrown: ChatScriptStep = {
    kind: 'fail',
    stopReason: 'error',
    failure: chatFailure({
      stage: 'stream',
      kind: 'protocol',
      message: 'The work outgrew the window.',
      nextAction: 'Shorten the request or split it into smaller steps, then send again.',
    }),
  };
  for (const fits of [false, true])
    await t.test(fits ? 'it fits and outgrows the window' : 'it does not fit', async (t) => {
      const run = await plan(t, {
        slices: [{ files: ['net.mjs'] }],
        left: { local: 80 },
        clients: {
          anthropic: [[...writes('one.mjs', 'one\n'), limit]],
          openai: [builds('two.mjs'), clean],
          local: [[outgrown]],
        },
        deps: { localContext: () => 32_768, localSliceFits: () => fits },
      });
      assert.match(await run.ended, /^Crew finished: 1 slice/);
      assert.deepEqual(run.turns(), [
        '1 assistant anthropic failed',
        ...(fits ? ['1 assistant local failed'] : []),
        '1 assistant openai done',
      ]);
      // A slice handed on from Local starts over, so only its last builder's file is there.
      assert.deepEqual(
        [run.file('one.mjs'), run.file('two.mjs')],
        [fits ? null : 'one\n', 'two.mjs\n'],
      );
    });
});

// Claim: a slice set to a provider CrewKite cannot hold at night never reaches it while the person is
// away (ADR 0090). It opens on the next provider with the reason, and with Continue on another
// provider off the plan stops with that reason and starts no turn.
test('a slice set to a provider that cannot be held moves on while the person is away', {
  timeout: 60000,
}, async (t) => {
  for (const autoHandoff of [true, false])
    await t.test(autoHandoff ? 'to the next provider' : 'or waits for the person', async (t) => {
      const time = awayFor();
      const run = await plan(t, {
        crew: { builder: 'xai' },
        clients: { xai: [builds('grok.mjs')], anthropic: [builds('one.mjs'), clean] },
        autoHandoff,
        deps: {
          away: time.deps,
          heldAtNight: (family) =>
            family === 'xai'
              ? { message: 'Grok takes no turns while you are away.', next: 'Pick another.' }
              : null,
        },
        before: (thread) => {
          time.on(thread);
          time.leave(8);
        },
      });
      const line = await run.ended;
      assert.equal(run.requests('xai').length, 0);
      if (autoHandoff) {
        assert.match(line, /^Crew finished: 1 slice/);
        assert.deepEqual(run.turns(), ['1 assistant anthropic done']);
        assert.deepEqual(run.moves(), [
          'Slice 1 continued on Anthropic from Grok. Reason: CrewKite held Grok back while the person is away.',
        ]);
      } else {
        assert.match(line, /^Plan stopped: Grok takes no turns while you are away\./);
        assert.deepEqual(run.turns(), ['1 assistant xai failed']);
      }
    });
});

// Claim: a slice set to Google opens on the next provider while the person is away, when the project
// has a hook that Google's client would run by itself.
test("a project's own hook moves a Google slice on while the person is away", {
  timeout: 60000,
}, async (t) => {
  const time = awayFor();
  const run = await plan(t, {
    crew: { builder: 'google' },
    clients: { google: [builds('google.mjs')], anthropic: [builds('one.mjs'), clean] },
    autoHandoff: true,
    deps: { away: time.deps },
    before: (thread) => {
      mkdirSync(join(thread.root, '.agents'));
      writeFileSync(join(thread.root, '.agents/hooks.json'), '{}');
      git(thread.root, ['add', '--', '.agents']);
      git(thread.root, ['commit', '-q', '-m', 'Add a hook.', '--', '.agents'], undefined, {
        name: 'Fixture',
        email: 'fixture@example.invalid',
        at: '2026-10-15T18:00:00Z',
      });
      time.on(thread);
      time.leave(8);
    },
  });
  assert.match(await run.ended, /^Crew finished: 1 slice/);
  assert.equal(run.requests('google').length, 0);
  assert.deepEqual(run.turns(), ['1 assistant anthropic done']);
  assert.deepEqual(run.moves(), [
    'Slice 1 continued on Anthropic from Google. Reason: CrewKite held Google back while the person is away.',
  ]);
});

// Claim: a client that starts but does not take CrewKite's rules ends its slice's step as held. The
// step moves on like at a limit, and the plan never says that an allowance ran out.
test('a slice whose client refuses the rules at night goes to the next provider', {
  timeout: 60000,
}, async (t) => {
  const refuses: ChatScriptStep = {
    kind: 'fail',
    stopReason: 'held',
    failure: chatFailure({ stage: 'launch', kind: 'held', message: 'Grok did not start.' }),
  };
  for (const autoHandoff of [true, false])
    await t.test(autoHandoff ? 'to the next provider' : 'or waits for the person', async (t) => {
      const run = await plan(t, {
        crew: { builder: 'xai' },
        clients: { xai: [[refuses]], anthropic: [builds('one.mjs'), clean] },
        autoHandoff,
      });
      const line = await run.ended;
      if (autoHandoff) {
        assert.match(line, /^Crew finished: 1 slice/);
        assert.deepEqual(run.turns(), ['1 assistant xai failed', '1 assistant anthropic done']);
      } else assert.match(line, /^Plan stopped: Grok did not start\./);
      assert.doesNotMatch([line, ...run.moves()].join('\n'), /usage limit|provider limit/);
      assert.ok(!run.notices.includes('limit'));
    });
});
