import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type {
  AcceptanceAttempt,
  AgentEvent,
  BillingMode,
  ChatCatalogRead,
  ChatCrew,
  ChatFamily,
  ChatModelSelection,
  ChatThread,
  ChatTurn,
  Connection,
  GraphId,
  PlanRecipe,
  Task,
} from '@crewkite/contracts';
import { createTestClock } from '@crewkite/testkit';
import {
  type ChatScriptStep,
  createScriptedChatAdapter,
  type ScriptedChatRequest,
} from '@crewkite/testkit/chat-adapter';
import { git } from '../host/source.ts';
import { localPromptRoom, localSliceFileBytes } from '../providers/local/budget.ts';
import { localChatAdapter } from '../providers/local/chat.ts';
import { fakeModel } from '../providers/local/chat-fake.ts';
import { type ChatAdapter, type ChatTurnRequest, chatFailure } from './adapter.ts';
import { Connections } from './connections.ts';
import { readExportModel } from './export.ts';
import { OLDER_TURNS_LINE } from './prompt.ts';
import { chatScratchDirectory } from './scratch-folder.ts';
import {
  acceptCopy,
  act,
  agentEvents,
  apiConnection,
  assignConnection,
  chat,
  creditAdapters,
  creditEntry,
  familyEntry,
  limitThread,
  next,
  pick,
  recipeRun,
  resetThread,
  selection,
  settles,
  sideThread,
  standalone,
  textReply,
  turnReaches,
  writes,
} from './service-test-support.ts';
import { createThreadReader } from './thread-reader.ts';

// Claim: a check that fails refuses the attempt, and so does one that changes a publishable file
// even when it exits zero. The refusal names the file, the change stays out of every branch, and
// the next Accept publishes the tree the person reviewed.
test('a failing check refuses check-failed, and a check that writes a file refuses check-mutated without publishing it', {
  timeout: 30000,
}, async (t) => {
  const { scratch, configure, accept, acceptance, settled, branch, tree, folder, read } =
    await acceptCopy(t);
  writeFileSync(join(scratch, 'gate.mjs'), 'process.exit(1);\n');
  writeFileSync(
    join(scratch, 'format.mjs'),
    [
      "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('out');",
      "writeFileSync('out/report.txt', 'ok\\n');",
      "appendFileSync('net.mjs', '// formatted\\n');",
    ].join('\n'),
  );
  configure({ checks: { add: 'node gate.mjs' } });
  let done = settled();
  accept('feat/checked');
  await done;
  const failed = acceptance().last;
  assert.deepEqual(
    [failed?.state, failed?.refusal, failed?.requiredChecks.map((check) => check.status)],
    ['refused', 'check-failed', ['failed']],
  );
  assert.equal(
    read().messages.at(-1)?.text,
    'Accept to feat/checked stopped. node gate.mjs did not pass. Nothing was published.',
  );

  configure({ checks: { remove: 'custom:1' } });
  configure({ checks: { add: 'node format.mjs' } });
  done = settled();
  accept('feat/checked');
  await done;
  const mutated = acceptance().last as AcceptanceAttempt;
  assert.deepEqual(
    [
      mutated.state,
      mutated.refusal,
      mutated.requiredChecks[0].status,
      mutated.mutatedPaths,
      mutated.mutatedCount,
    ],
    ['refused', 'check-mutated', 'mutated', ['net.mjs', 'out/report.txt'], 2],
  );
  assert.equal(branch('feat/checked'), null);
  // The change stays in the attempt's copy for review. The scratch copy never sees it.
  const kept = join(folder, `accept-${mutated.id}`);
  assert.equal(readFileSync(join(kept, 'out/report.txt'), 'utf8'), 'ok\n');
  assert.equal(existsSync(join(scratch, 'out')), false);
  assert.doesNotMatch(readFileSync(join(scratch, 'net.mjs'), 'utf8'), /formatted/);

  // With the check off, Accept publishes the very tree the refused attempt checked.
  assert.equal(configure({ checks: { remove: 'custom:1' } }).outcome, 'applied');
  assert.equal(accept('feat/checked').outcome, 'applied');
  assert.equal(acceptance().last?.state, 'published');
  assert.equal(tree(branch('feat/checked') as string), mutated.candidateTree);
  assert.equal(existsSync(kept), false);
});

// Claim: Accept publishes only what the person chose and what the checks ran with. While its
// checks run, an edit to the copy waits. A hunk decision made meanwhile, or a dependency copy that
// goes stale or is prepared again meanwhile, refuses the attempt as a changed choice, though every
// check passed.
test('a hunk decision or dependency change while the checks run refuses choice-changed', {
  timeout: 30000,
}, async (t) => {
  const thread = await acceptCopy(t, { dependencies: true });
  const { store, service, taskId, scratch, configure, accept, acceptance, branch, root } = thread;
  appendFileSync(join(scratch, 'net.mjs'), '// checked\n');
  configure({ checks: { add: 'node wait.mjs' } });
  let started = thread.running();
  let done = thread.settled();
  accept('feat/checked');
  await started;
  const changes = service.readChanges({ taskId, limit: 500 });
  const hunk = 'files' in changes ? changes.files[0]?.hunks[0] : undefined;
  assert.equal('files' in changes && changes.files[0]?.path, 'net.mjs');
  assert(hunk);
  const discard = store.transaction(() =>
    service.discardHunk({ taskId, path: 'net.mjs', hunk: hunk.key }),
  );
  assert.deepEqual([discard.outcome, discard.reason], ['blocked', 'checks-running']);
  const compact = store.transaction(() => service.compact({ taskId }));
  assert.deepEqual([compact.outcome, compact.reason], ['blocked', 'acceptance-running']);
  const decided = store.transaction(() =>
    service.decideHunk({ taskId, path: 'net.mjs', hunk: hunk.key, decision: 'accepted' }),
  );
  assert.equal(decided.outcome, 'applied');
  thread.release();
  await done;
  const { last } = acceptance();
  assert.deepEqual(
    [last?.state, last?.refusal, last?.requiredChecks.map((check) => check.status)],
    ['refused', 'choice-changed', ['passed']],
  );
  assert.match(last?.preparationId ?? '', /^prp_/);

  // The person installs a newer package while the checks run. The copy they ran with no longer
  // matches, and the attempt still settles.
  thread.hold();
  started = thread.running();
  done = thread.settled();
  accept('feat/checked');
  await started;
  const lock = join(root, 'package-lock.json');
  writeFileSync(lock, readFileSync(lock, 'utf8').replace('1.2.3', '1.2.4'));
  thread.release();
  await done;
  const stale = acceptance().last;
  assert.deepEqual(
    [stale?.state, stale?.refusal, stale?.requiredChecks.map((check) => check.status)],
    ['refused', 'choice-changed', ['passed']],
  );
  assert.notEqual(stale?.preparationId, last?.preparationId);
  assert.equal(branch('feat/checked'), null);

  // The copy is prepared again while the checks run. It keeps its record and its inputs, but the
  // tree the checks ran with is gone, so the attempt refuses all the same.
  writeFileSync(lock, readFileSync(lock, 'utf8').replace('1.2.4', '1.2.3'));
  thread.hold();
  started = thread.running();
  done = thread.settled();
  accept('feat/checked');
  await started;
  const checking = acceptance().current as AcceptanceAttempt;
  thread.clock.advance(1000);
  const again = await thread.preparer().prepare(taskId, 'acceptance', checking.id);
  thread.release();
  await done;
  assert.equal(again && again !== 'busy' && again.id, checking.preparationId);
  assert.deepEqual(
    [acceptance().last?.state, acceptance().last?.refusal],
    ['refused', 'choice-changed'],
  );
  assert.equal(branch('feat/checked'), null);
});

// Claim: an attempt that does not finish its checks never publishes. Cancel stops its check, a
// controller that stops mid-check leaves it unknown at startup, and only a new Accept, which runs
// the checks again, writes the branch.
test('a cancelled attempt and one cut off by a restart never publish, and a new Accept checks again', {
  timeout: 30000,
}, async (t) => {
  const thread = await acceptCopy(t);
  const { store, service, taskId, scratch, configure, accept, acceptance, branch, read } = thread;
  appendFileSync(join(scratch, 'net.mjs'), '// checked\n');
  configure({ checks: { add: 'node wait.mjs' } });
  const stopped = () =>
    next(
      thread,
      (event) =>
        event.type === 'chat.thread' &&
        (event.payload as ChatThread).checks?.runs.at(-1)?.status === 'stopped',
    );
  let started = thread.running();
  accept('feat/checked');
  await started;
  const cancelled = acceptance().current as AcceptanceAttempt;
  let ended = stopped();
  const cancel = store.transaction(() => service.cancelAcceptance({ attemptId: cancelled.id }));
  assert.equal(cancel.outcome, 'applied');
  await ended;
  assert.equal(
    read().messages.at(-1)?.text,
    'Accept to feat/checked stopped: you cancelled it. Nothing was published.',
  );

  started = thread.running();
  accept('feat/checked');
  await started;
  const cut = acceptance().current as AcceptanceAttempt;
  // The controller stops mid-check. The check stops with it and the attempt is left as it was.
  ended = stopped();
  service.close();
  await ended;
  assert.equal(acceptance().current?.state, 'checking');
  const restarted = thread.start();
  t.after(() => restarted.close());
  restarted.recover();
  assert.deepEqual([acceptance(restarted).current, acceptance(restarted).last?.id], [null, cut.id]);
  assert.deepEqual(
    readdirSync(thread.folder).filter((name) => name.startsWith(`accept-${cut.id}`)),
    [],
  );
  assert.equal(branch('feat/checked'), null);

  thread.release();
  const done = thread.settled(restarted);
  accept('feat/checked', restarted);
  await done;
  const attempts = store.acceptanceAttempts(taskId);
  const runs = read(restarted).thread.checks?.runs.filter((run) => run.trigger === 'accept');
  assert.deepEqual(
    attempts.map((attempt) => [attempt.state, attempt.commit !== null]),
    [
      ['cancelled', false],
      ['unknown', false],
      ['published', true],
    ],
  );
  assert.deepEqual(
    runs?.map((run) => run.status),
    ['stopped', 'stopped', 'passed'],
  );
  assert.equal(attempts[2].requiredChecks[0].runId, runs?.[2].id);
  assert.equal(branch('feat/checked'), attempts[2].commit);
});

// Claim: with a saved design system in refuse, Accept runs the design check first and refuses while
// a value in a changed file goes around the system. A value the person allowed no longer holds it
// back.
test('a value outside the saved design system refuses Accept until the person settles it', {
  timeout: 30000,
}, async (t) => {
  const { controller, adapter, task, run, send, command, draft, source } = await chat(t, [
    textReply('Styled the card.'),
  ]);
  const { projectId } = draft.payload as { projectId: string };
  const execute = (name: string, payload: object, revision?: number) =>
    controller.execute(command(name, payload, revision), 'local-owner');
  const system = {
    schema: 1,
    tokens: {
      color: { accent: { $type: 'color', $value: '#2f6feb' } },
      type: {},
      spacing: {},
      radius: {},
      shadow: {},
      motion: {},
    },
    components: [],
    rules: [],
  };
  const saved = await execute(
    'SaveDesignSystem',
    {
      projectId,
      path: 'design-system.json',
      body: system,
      expectedVersion: 0,
      confirm: 'explicit',
    },
    0,
  );
  assert.equal(saved.outcome, 'applied', saved.next);
  assert.equal(
    (await execute('SetDesignEnforcement', { projectId, enforcement: 'refuse' }, 0)).outcome,
    'applied',
  );
  const done = turnReaches(controller, 'done');
  await send('Style the card.');
  await done;
  writeFileSync(
    join(adapter.requests[0].scratch.directory, 'card.css'),
    '.card { color: #ff0000; }\n',
  );
  const accept = () => run('AcceptChatChanges', { branch: 'feat/card' }, task.revision);
  const acceptance = async () => {
    const read = await run('ReadAcceptance', {});
    assert(read.data?.kind === 'acceptance');
    return read.data;
  };

  const refused = await accept();
  assert.deepEqual(
    [refused.outcome, refused.reason, refused.next],
    [
      'blocked',
      'design-system-findings',
      '1 value goes around the design system. Settle the values under Design, then accept. Nothing was published.',
    ],
  );
  const first = (await acceptance()).last;
  assert.deepEqual(
    [
      first?.state,
      first?.refusal,
      first?.requiredChecks.map((check) => [check.checkId, check.status]),
    ],
    ['refused', 'design-system-findings', [['design-system', 'failed']]],
  );
  assert.throws(() => git(source.directory, ['rev-parse', '--verify', 'refs/heads/feat/card']));

  const findings = await run('ReadDesignFindings', {});
  assert(findings.data?.kind === 'design-findings');
  const allowed = await execute(
    'ResolveDesignFinding',
    {
      findingId: findings.data.findings[0].id,
      action: 'allow-once',
      reason: 'The brand red stays.',
    },
    task.revision,
  );
  assert.equal(allowed.outcome, 'applied');
  const published = await accept();
  assert.equal(published.data?.kind, 'chat-acceptance');
  const second = (await acceptance()).last;
  assert.deepEqual(
    [second?.state, second?.requiredChecks.map((check) => [check.checkId, check.status])],
    ['published', [['design-system', 'passed']]],
  );
});

test('startup recovery lets a queued message start, and any other failed turn still holds the queue', {
  timeout: 30000,
}, async (t) => {
  const failed = chatFailure({
    stage: 'stream',
    kind: 'client-exit',
    message: 'The client exited.',
  });
  const rows = [
    {
      name: 'the controller stopped mid-turn',
      // The first turn never launches: the process ends after the command commits. The only
      // scripted turn belongs to the queued message.
      crash: true,
      turns: [[{ kind: 'text' as const, itemId: 'reply', chunks: ['Done.'] }]],
      started: true,
    },
    {
      name: 'the client failed on its own',
      crash: false,
      turns: [[{ kind: 'fail' as const, stopReason: 'error' as const, failure: failed }]],
      started: false,
    },
    {
      name: 'the client output repeats the restart text',
      crash: false,
      turns: [
        [
          {
            kind: 'fail' as const,
            stopReason: 'error' as const,
            failure: {
              ...chatFailure({
                stage: 'stream',
                kind: 'internal',
                message: 'The turn did not finish before the controller restarted.',
              }),
              detail: 'The client wrote this to its error output.',
            },
          },
        ],
      ],
      started: false,
    },
  ];
  for (const row of rows) {
    const thread = standalone(t, {
      adapters: new Map([
        ['openai', createScriptedChatAdapter({ family: 'openai', turns: row.turns })],
      ]),
    });
    const { store, taskId } = thread;
    const ended = turnReaches(thread, row.crash ? 'done' : 'failed');
    if (row.crash)
      store.transaction(() =>
        thread.service.sendMessage(
          {
            taskId,
            text: 'Start the change.',
            selection,
            role: 'assistant',
            attachments: [],
            files: [],
          },
          [],
        ),
      );
    else thread.send('Start the change.');
    assert.equal(thread.send('Then the totals.').outcome, 'applied', row.name);
    assert.deepEqual(
      thread.read().thread.queued.map((message) => message.text),
      ['Then the totals.'],
      row.name,
    );
    if (!row.crash) await ended;
    const restarted = thread.start();
    restarted.recover();
    if (row.crash) await ended;
    const after = thread.read(restarted);
    assert.equal(after.turns.length, row.started ? 2 : 1, row.name);
    assert.equal(after.turns[0].state, 'failed', row.name);
    assert.deepEqual(
      after.thread.queued.map((message) => message.text),
      row.started ? [] : ['Then the totals.'],
      row.name,
    );
    if (row.started) assert.equal(after.turns[1].state, 'done', row.name);
  }
});

test('a Local slice that cannot fit goes to the crew builder in balanced and glide with one line', {
  timeout: 60000,
}, async (t) => {
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const reply = (text: string): ChatScriptStep => ({ kind: 'text', itemId: 'r', chunks: [text] });
  const plan = {
    planId: 'p1',
    goal: 'Add tax to the order total.',
    slices: [
      {
        id: 1,
        title: 'Apply tax',
        brief: 'Use TAX_RATE in orderTotal.',
        files: [],
        depends: [],
        difficulty: 'hard',
        readOnly: false,
        doneWhen: [],
      },
    ],
  };
  for (const flightMode of ['balanced', 'glide'] as const) {
    const now = createTestClock().now();
    const openai = createScriptedChatAdapter({
      family: 'openai',
      turns: [
        [reply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``)],
        [
          {
            kind: 'tool',
            callId: 'w',
            toolKind: 'edit',
            title: 'Write a.txt',
            write: { path: 'a.txt', content: 'taxed\n' },
          },
        ],
        textReply('Findings: 0'),
      ],
    });
    // The scripted LM Studio model: the compact brief alone leaves less than the reply floor.
    const prompts: string[] = [];
    const { model, calls } = fakeModel([], { now: Date.parse(now) }, (text) =>
      text.includes('Task: Use TAX_RATE in orderTotal.') ? 7000 : Math.ceil(text.length / 4),
    );
    const local = localChatAdapter({
      connect: async (request) => {
        prompts.push(request.prompt);
        return {
          model,
          contextLength: 8192,
          modelKey: 'local-model',
          fellBack: false,
          vision: false,
          files: { prepareImageBase64: async () => ({}) as never },
          dispose: async () => {},
        };
      },
    });
    const families = [familyEntry('openai', 10, null, now), familyEntry('local', 90, null, now)];
    const thread = standalone(t, {
      adapters: new Map<ChatFamily, ChatAdapter>([
        ['openai', openai],
        ['local', local],
      ]),
      catalog: () => ({ families }),
      localContext: () => 8192,
      localSliceFits: () => true,
    });
    const { store, service, taskId } = thread;
    const crew: ChatCrew = {
      name: 'Plan crew',
      members: [
        { role: 'builder', selection: pick('openai') },
        // Local is in the crew as its fixer, so it takes the hard slice.
        { role: 'fixer', selection: pick('local') },
        { role: 'orchestrator', selection: pick('openai') },
      ],
    };
    store.transaction(() => service.configure({ taskId, crew, flightMode }));
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
    );
    const proposed = next(
      thread,
      (event) =>
        event.type === 'chat.thread' && (event.payload as ChatThread).plan?.phase === 'proposed',
    );
    const free = settles(thread);
    thread.send('Add tax.', pick('openai'));
    if (flightMode === 'balanced') {
      await proposed;
      await free;
      assert.equal(
        act(store, (effects) => service.runPlan({ taskId, planId: 'p1' }, effects)).outcome,
        'applied',
        flightMode,
      );
    }
    await ended;
    const read = thread.read();
    const lines = read.messages.map((message) => message.text);
    assert.equal(
      lines.at(-1),
      'Crew finished: 1 slice, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.',
      flightMode,
    );
    assert.ok(
      lines.some((line) =>
        /^Slice 1 did not fit on Local, so the builder on OpenAI takes it\. This request takes [\d,]+ tokens of the Local model's 8,192 token context and leaves [\d,]+ for the reply, short of the 2,458 it needs\.$/.test(
          line,
        ),
      ),
      flightMode,
    );
    // Local got the compact brief and never ran the model; the builder ran the slice.
    assert.equal(calls.length, 0, flightMode);
    assert.match(
      prompts[0] ?? '',
      /Goal: Add tax to the order total\.\n\nTask: Use TAX_RATE in orderTotal\./,
    );
    assert.ok(!(prompts[0] ?? '').includes('assigned to'), flightMode);
    assert.deepEqual(
      read.turns.map((turn) => [turn.selection.family, turn.slice ?? null, turn.state]),
      [
        ['openai', null, 'done'],
        ['local', 1, 'failed'],
        ['openai', 1, 'done'],
        ['openai', null, 'done'],
      ],
      flightMode,
    );
    assert.equal(read.thread.plan?.slices[0]?.assignment?.family, 'openai', flightMode);
    const scratch = chatScratchDirectory(dirname(thread.root), taskId);
    assert.equal(readFileSync(join(scratch, 'a.txt'), 'utf8'), 'taxed\n', flightMode);
  }
});

test('a Local JSON proposal waits for Run plan and keeps its source', {
  timeout: 20000,
}, async (t) => {
  const choice = pick('local');
  const plan = {
    planId: 'p1',
    goal: 'Inspect the total.',
    slices: [
      {
        id: 1,
        title: 'Inspect the total',
        brief: 'Read and explain the operation used for the total.',
        files: ['net.mjs'],
        fileRanges: [{ path: 'net.mjs', start: 1, end: 1 }],
        depends: [],
        difficulty: 'easy',
        readOnly: true,
        doneWhen: [],
      },
    ],
  };
  const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
  const local = createScriptedChatAdapter({
    family: 'local',
    turns: [
      textReply('The total is calculated in net.mjs.'),
      textReply(json(plan)),
      textReply('Read the operation.'),
    ],
  });
  const thread = standalone(t, {
    adapters: new Map([['local', local]]),
    catalog: () => ({ families: [familyEntry('local', 90, null, createTestClock().now())] }),
    localContext: () => 8192,
  });
  const { store, service, taskId } = thread;
  const configure = (flightMode: 'manual' | 'balanced') =>
    store.transaction(() =>
      service.configure({
        taskId,
        flightMode,
        crew: {
          name: 'Solo',
          members: [
            { role: 'orchestrator', selection: choice },
            { role: 'builder', selection: choice },
          ],
        },
      }),
    );
  assert.equal(configure('manual').outcome, 'applied');
  const ordinary = settles(thread);
  assert.equal(thread.send('Show a JSON example.', choice).outcome, 'applied');
  await ordinary;
  assert.equal(thread.read().thread.plan ?? null, null);

  assert.equal(configure('balanced').outcome, 'applied');
  const proposed = next(
    thread,
    (event) =>
      event.type === 'chat.thread' && (event.payload as ChatThread).plan?.phase === 'proposed',
  );
  assert.equal(thread.send('Plan the investigation.', choice).outcome, 'applied');
  await proposed;
  assert.ok(local.requests.every((request) => request.role !== 'ask'));
  const finished = next(
    thread,
    (event) =>
      event.type === 'chat.thread' && (event.payload as ChatThread).plan?.phase === 'finished',
  );
  assert.equal(
    act(store, (effects) => service.runPlan({ taskId, planId: 'p1' }, effects)).outcome,
    'applied',
  );
  await finished;
  assert.match(local.requests.at(-1)?.prompt ?? '', /Read and explain the operation/);
});

test('Local review and repair see completed slices and the work that still depends on them', {
  timeout: 10000,
}, async (t) => {
  const now = createTestClock().now();
  const files = ['shared.txt', 'first-reader.txt', 'second-reader.txt'];
  const original =
    'Keep shared data available.\nFor an eligible task missing a required tag, record a tag-mismatch exclusion.';
  const plan = {
    planId: 'p1',
    goal: 'Add shared data and two readers.',
    slices: [
      'Add shared data',
      'Add the first reader',
      'Add a second reader of the shared data',
    ].map((title, index) => ({
      id: index + 1,
      title,
      brief: index === 2 ? 'Import the shared reader helper.' : title,
      files: [files[index]],
      depends: index === 0 ? [] : [index],
      difficulty: 'easy',
      readOnly: false,
    })),
  };
  const write = (path: string, content: string): ChatScriptStep[] => [
    {
      kind: 'tool',
      callId: 'w',
      toolKind: 'edit',
      title: `Write ${path}`,
      write: { path, content },
    },
    ...textReply('Updated the reader.'),
  ];
  const pass = textReply('Findings: 0');
  const findings = 'The first reader discards an input. The shared data looks unused.';
  const local = createScriptedChatAdapter({
    family: 'local',
    turns: [
      [...write(files[0], 'shared data\n'), ...write('earlier.txt', 'earlier merge\n')],
      pass,
      [...write(files[1], 'drops input\n'), ...write(files[0], 'shared data\nreader added\n')],
      textReply(`${findings}\nFindings: 2`),
      write(files[1], 'preserves input\n'),
      pass,
      write(files[2], 'uses shared data\n'),
      pass,
      pass,
    ],
  });
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [textReply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``)],
  });
  const fixture = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['local', local],
    ]),
    catalog: () => ({
      families: [familyEntry('openai', 50, null, now), familyEntry('local', 90, null, now)],
    }),
    localContext: () => 4096,
    localSliceFits: () => true,
  });
  const { store, service, taskId, root } = fixture;
  const choice = pick('local');
  const configured = store.transaction(() =>
    service.configure({
      taskId,
      crew: {
        name: 'Tandem',
        members: [
          { role: 'orchestrator', selection: pick('openai') },
          { role: 'builder', selection: choice },
          { role: 'reviewer', selection: choice },
        ],
      },
      flightMode: 'glide',
      permissionPolicy: 'allow-all',
    }),
  );
  assert.equal(configured.outcome, 'applied');
  const ended = next(
    fixture,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Crew finished|Plan stopped|Plan paused)/.test((event.payload as { text: string }).text),
  );
  assert.equal(fixture.send(original, choice).outcome, 'applied');
  assert.match(((await ended).payload as { text: string }).text, /^Crew finished/);
  const sliceTurns = new Set(
    fixture
      .read()
      .turns.filter(({ slice }) => slice === 2)
      .map(({ id }) => id),
  );
  const requests = local.requests.filter(({ turnId }) => sliceTurns.has(turnId));
  assert.deepEqual(
    requests.map(({ role }) => role),
    ['assistant', 'reviewer', 'fixer', 'reviewer'],
  );
  for (const request of requests) assert.ok(request.prompt.includes(`\n\n${original}\n\n`));
  for (const request of requests.slice(1)) {
    assert.match(request.prompt, /Scope of slice 2.*first-reader\.txt/s);
    assert.match(request.prompt, /Pending slice 3 depends on this work: Add a second reader/);
    assert.match(request.prompt, /Import the shared reader helper/);
    assert.match(request.prompt, /Merged slice 1: Add shared data/);
    assert.match(request.prompt, /Check related files when needed/);
  }
  const review = requests[1] as ChatTurnRequest;
  assert.match(review.systemContext, /Review the current slice. Later slices may use its exports/);
  assert.match(review.systemContext, /^> \+reader added$/m);
  assert.doesNotMatch(review.systemContext, /earlier\.txt|^> \+shared data$/m);
  const final = local.requests.at(-1);
  assert.equal(final?.role, 'reviewer');
  for (const request of [review, final]) {
    assert.equal(request?.session, null);
    assert.deepEqual(request?.history, []);
    assert.doesNotMatch(JSON.stringify(request), /Updated the reader|discards an input/);
    assert.match(request?.systemContext ?? '', /Plan p1: Add shared data and two readers/);
    assert.match(request?.systemContext ?? '', /Slice 3: Add a second reader/);
  }
  assert.match(final?.systemContext ?? '', /earlier\.txt/);
  assert.match(final?.systemContext ?? '', /second-reader\.txt/);
  assert.match(final?.systemContext ?? '', /^> \+preserves input$/m);
  const diff = service.threadReads(taskId, review.scratch.directory, review.turnId).diff({}).diff;
  assert.match(diff, /^\+reader added$/m);
  assert.doesNotMatch(diff, /earlier\.txt|^\+shared data$/m);
  assert.match(requests[2].prompt, /Leave conflicting findings alone/);
  assert.match(requests[2].prompt, /Fix the defects that apply/);
  assert.ok(requests[2].prompt.includes(findings));
  const scratch = chatScratchDirectory(dirname(root), taskId);
  assert.equal(readFileSync(join(scratch, files[0]), 'utf8'), 'shared data\nreader added\n');
  assert.equal(readFileSync(join(scratch, files[1]), 'utf8'), 'preserves input\n');
});

test('Local slices keep planning, repair and review in the reported window', {
  timeout: 180000,
}, async (t) => {
  const rows = [
    { window: 4096, planner: 'local', scoped: false, stale: false },
    { window: 8192, planner: 'local', scoped: false, stale: false },
    { window: 8192, planner: 'openai', scoped: false, stale: false },
    { window: 8192, planner: 'openai', scoped: true, stale: false },
    { window: 8192, planner: 'openai', scoped: true, stale: true },
  ] as const;
  for (const { window, planner, scoped, stale } of rows) {
    const name = stale
      ? 'ranges that grow over the combined budget before Run hold the Local worker'
      : `${window} with ${planner} planning${scoped ? ' and a scoped large file' : ''}`;
    await t.test(name, { timeout: 30000 }, async (t) => {
      const now = createTestClock().now();
      const task = 'Set the status to ready.';
      const path = 'state.txt';
      const line = 80;
      const padding = `${'A line in the file that is unrelated to the status. '.repeat(2)}\n`;
      const original = `${padding.repeat(line - 1)}waiting\n${padding.repeat(100)}`;
      const scope = { path, start: line - 1, end: line + 1 };
      const support = { path, start: 110, end: 149 };
      const plan = {
        planId: 'p1',
        goal: task,
        slices: [
          {
            id: 1,
            title: 'Write the status',
            brief: scoped ? 'Read the status line and update it.' : 'Write state.txt.',
            files: [path],
            ...(scoped ? { fileRanges: [support, scope] } : {}),
            depends: [],
            difficulty: 'easy',
            readOnly: false,
            doneWhen: ['custom:1'],
          },
        ],
      };
      const answer = `\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``;
      const tokenCount = (value: string) => Math.ceil(Buffer.byteLength(value) / 3);
      const { model, calls } = fakeModel(
        [
          ...(planner === 'local' ? [{ steps: [{ text: answer }], stats: {} }] : []),
          ...(scoped
            ? [scope, support].map((args) => ({ steps: [{ call: 'read_range', args }], stats: {} }))
            : []),
          {
            steps: [{ call: 'edit', args: { path, old: 'waiting', new: 'pending' } }],
            stats: {},
          },
          { steps: [{ text: 'Wrote the status.' }], stats: {} },
          {
            steps: [
              {
                call: 'edit',
                args: { path: 'state.txt', old: 'pending', new: 'ready' },
              },
            ],
            stats: {},
          },
          { steps: [{ text: 'Fixed the status.' }], stats: {} },
          {
            steps: [{ call: 'thread_diff', args: { path: 'state.txt' } }],
            stats: {},
          },
          { steps: [{ text: 'Findings: 0' }], stats: {} },
          { steps: [{ text: 'Findings: 0' }], stats: {} },
        ],
        { now: Date.parse(now) },
        tokenCount,
      );
      const prior = 'Evidence about another step. '.repeat(1200);
      const openai = createScriptedChatAdapter({
        family: 'openai',
        turns: [textReply(prior), ...(planner === 'openai' ? [textReply(answer)] : [])],
      });
      let fixture: ReturnType<typeof standalone>;
      const local = localChatAdapter({
        threadReader: (request) =>
          fixture.service.threadReads(request.taskId, request.scratch.directory, request.turnId),
        connect: async () => ({
          model,
          contextLength: window,
          modelKey: 'local-model',
          fellBack: false,
          vision: false,
          reasoningBudget: true,
          files: { prepareImageBase64: async () => ({}) as never },
          dispose: async () => {},
        }),
      });
      fixture = standalone(t, {
        adapters: new Map<ChatFamily, ChatAdapter>([
          ['openai', openai],
          ['local', local],
        ]),
        catalog: () => ({
          families: [familyEntry('openai', 50, null, now), familyEntry('local', 90, null, now)],
        }),
        localContext: (model) => (model === 'local-model' ? window : null),
      });
      const { store, service, taskId, root } = fixture;
      writeFileSync(
        join(root, 'gate.mjs'),
        [
          "import { readFileSync } from 'node:fs';",
          scoped
            ? `if (readFileSync('${path}', 'utf8').split('\\n')[${line - 1}] !== 'ready') {`
            : "if (readFileSync('state.txt', 'utf8') !== 'ready\\n') {",
          "  console.log('trace '.repeat(3000));",
          "  console.error('The status must read ready.');",
          '  process.exitCode = 1;',
          '}',
        ].join('\n'),
      );
      if (scoped) {
        assert.ok(Buffer.byteLength(original) > localSliceFileBytes(window));
        writeFileSync(join(root, path), original);
      } else writeFileSync(join(root, path), 'waiting\n');
      git(root, ['add', '--', 'gate.mjs', path]);
      git(root, ['commit', '-qm', 'Add the status check.'], undefined, {
        name: 'Fixture',
        email: 'fixture@example.invalid',
        at: now,
      });
      const free = settles(fixture);
      assert.equal(fixture.send('Read the prior state.', pick('openai')).outcome, 'applied');
      await free;
      const choice = pick('local');
      const configured = store.transaction(() =>
        service.configure({
          taskId,
          autoHandoff: false,
          crew: {
            name: 'Tandem',
            members: [
              { role: 'builder', selection: choice },
              { role: 'reviewer', selection: choice },
              { role: 'orchestrator', selection: pick(planner) },
            ],
          },
          flightMode: stale ? 'balanced' : 'glide',
          permissionPolicy: 'allow-all',
          checks: { add: 'node gate.mjs' },
        }),
      );
      assert.equal(configured.outcome, 'applied');
      const ended = next(
        fixture,
        (event) =>
          event.type === 'conversation.entry' &&
          /^(Crew finished|Plan stopped|Plan paused)/.test(
            (event.payload as { text: string }).text,
          ),
      );
      const proposed = stale
        ? next(
            fixture,
            (event) =>
              event.type === 'chat.thread' &&
              (event.payload as ChatThread).plan?.phase === 'proposed',
          )
        : null;
      const planned = stale ? settles(fixture) : null;
      assert.equal(fixture.send(task, choice).outcome, 'applied');
      if (proposed && planned) {
        await proposed;
        await planned;
        assert.equal(fixture.read().thread.plan?.slices[0].assignment?.family, 'local');
        const scratch = chatScratchDirectory(dirname(root), taskId);
        const rows = original.split('\n');
        rows.fill('x'.repeat(275), support.start - 1, support.end);
        const scopedBytes = (range: typeof scope) =>
          Buffer.byteLength(rows.slice(range.start - 1, range.end).join('\n')) + 1;
        assert.ok(scopedBytes(scope) <= localSliceFileBytes(window));
        assert.ok(scopedBytes(support) <= localSliceFileBytes(window));
        assert.ok(scopedBytes(scope) + scopedBytes(support) > localSliceFileBytes(window));
        writeFileSync(join(scratch, path), rows.join('\n'));
        const failure = turnReaches(fixture, 'failed');
        assert.equal(
          act(store, (effects) => service.runPlan({ taskId, planId: 'p1' }, effects)).outcome,
          'applied',
        );
        const turn = await failure;
        assert.match(turn.failure?.message ?? '', /declared ranges no longer fit/);
        await ended;
        assert.equal(calls.length, 0);
        return;
      }
      const failed = turnReaches(fixture, 'failed').then((turn) => {
        assert.fail(`${turn.role}: ${turn.failure?.message ?? 'failed'}`);
      });
      const finished = (await Promise.race([ended, failed])).payload as { text: string };
      assert.equal(
        finished.text,
        'Crew finished: 1 slice, 2 reviews, 1 fix. Final review: 0 findings. Closing fixes: 0. Checks: node gate.mjs (exit 1), node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
      );
      assert.deepEqual(
        fixture.read().thread.checks?.runs.map(({ trigger, status }) => [trigger, status]),
        [
          ['after-write', 'failed'],
          ['after-write', 'passed'],
          ['combined', 'passed'],
        ],
      );
      assert.equal(
        readFileSync(join(chatScratchDirectory(dirname(root), taskId), 'state.txt'), 'utf8'),
        scoped ? original.replace('waiting', 'ready') : 'ready\n',
      );
      assert.equal(calls.length, planner === 'local' ? 5 : 4);
      const [building, repairing, reviewing, final] = calls.slice(-4);
      for (const call of [reviewing, final]) {
        const input = call.chat.map((entry) => entry.content).join('\n');
        assert.match(input, /node gate\.mjs \(passed, exit 0\)/);
        assert.doesNotMatch(
          input,
          /The status must read ready|Wrote the status|Fixed the status|Evidence about another step/,
        );
      }
      for (const call of calls) {
        const input = call.chat.reduce(
          (sum, message) => sum + tokenCount(message.content ?? '') + 8,
          0,
        );
        assert.ok(input <= localPromptRoom(window), `${input} tokens`);
      }
      const system =
        planner === 'local' ? calls[0].chat[0].content : openai.requests.at(-1)?.systemContext;
      assert.ok(system?.includes(`${window.toLocaleString('en-US')}-token window`));
      if (planner === 'local') {
        assert.ok(calls[0].chat.at(-1)?.content?.endsWith(task));
        assert.ok(!calls[0].chat.at(-1)?.content?.includes(prior));
      }
      assert.ok(!building.chat.some((message) => message.content?.includes(prior)));
      if (scoped) {
        assert.match(system ?? '', /Name relevant symbols in each slice brief/);
        assert.match(building.chat.at(-1)?.content ?? '', /state\.txt lines 79-81, 110-149/);
        const results = agentEvents(fixture).flatMap((event) =>
          event.type === 'tool.output' ? [event.chunk] : [],
        );
        assert.ok(results.some((text) => text.includes('80: waiting')));
        assert.ok(
          agentEvents(fixture).some(
            (event) =>
              event.type === 'tool.started' &&
              event.title.includes('state.txt') &&
              typeof event.input === 'object' &&
              event.input !== null &&
              'start' in event.input &&
              event.input.start === support.start &&
              'end' in event.input &&
              event.input.end === support.end,
          ),
        );
      }
      assert.match(
        repairing.chat.at(-1)?.content ?? '',
        /Earlier output omitted.*\n.*The status must read ready/s,
      );
      assert.match(reviewing.chat[0].content ?? '', /Changed files \[observation\].*state\.txt/s);
      assert.ok(!reviewing.tools.some(({ name }) => name === 'edit' || name === 'run'));
      const diff = agentEvents(fixture).find(
        (event) => event.type === 'tool.output' && event.chunk.includes('+ready'),
      );
      assert.ok(diff?.type === 'tool.output');
      assert.ok(
        agentEvents(fixture).some(
          (event) =>
            event.type === 'tool.completed' &&
            event.callId === diff.callId &&
            event.status === 'ok',
        ),
      );
    });
  }
});

test('Local planning holds a draft that needs an image before starting a worker', {
  timeout: 30000,
}, async (t) => {
  const source = 'status.png';
  const original = Buffer.from('89504e470d0a1a0a', 'hex');
  const request = 'Update the status image.';
  const draft = `\`\`\`json plan\n${JSON.stringify({
    planId: 'first',
    goal: request,
    slices: [
      {
        id: 1,
        title: 'Update the status image',
        brief: 'Set the status shown in status.png to ready.',
        files: [source],
        depends: [],
        difficulty: 'easy',
        readOnly: false,
      },
    ],
  })}\n\`\`\``;
  const now = createTestClock().now();
  const { model, calls } = fakeModel([{ steps: [{ text: draft }], stats: {} }], {
    now: Date.parse(now),
  });
  const local = localChatAdapter({
    connect: async () => ({
      model,
      contextLength: 8192,
      modelKey: 'local-model',
      fellBack: false,
      vision: false,
      reasoningBudget: true,
      files: { prepareImageBase64: async () => ({}) as never },
      dispose: async () => {},
    }),
  });
  const fixture = standalone(t, {
    adapters: new Map([['local', local]]),
    catalog: () => ({
      families: [familyEntry('local', 90, null, now), familyEntry('openai', 90, null, now)],
    }),
    localContext: () => 8192,
  });
  const { store, service, taskId, root } = fixture;
  writeFileSync(join(root, source), original);
  git(root, ['add', '--', source]);
  git(root, ['commit', '-qm', 'Add a source file.'], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: now,
  });
  const choice = pick('local');
  store.transaction(() =>
    service.configure({
      taskId,
      autoHandoff: false,
      flightMode: 'glide',
      permissionPolicy: 'allow-all',
      crew: {
        name: 'Local crew',
        members: [
          { role: 'builder', selection: choice },
          { role: 'orchestrator', selection: choice },
        ],
      },
    }),
  );
  const handoff = store.transaction(() => service.configure({ taskId, autoHandoff: false }));
  assert.equal(handoff.outcome, 'applied');
  assert.equal(fixture.read().thread.autoHandoff, false);
  const ended = next(
    fixture,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
  );
  assert.equal(fixture.send(request, choice).outcome, 'applied');
  await ended;
  const { thread, turns } = fixture.read();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    turns.map(({ role, selection }) => [role, selection.family]),
    [['orchestrator', 'local']],
  );
  const scratch = chatScratchDirectory(dirname(root), taskId);
  assert.deepEqual(readFileSync(join(scratch, source)), original);
  assert.equal(thread.plan?.phase, 'proposed');
  assert.equal(thread.plan?.planId, 'first');
  assert.equal(thread.plan?.slices[0]?.assignment ?? null, null);
});

test('a Local builder receives the declaration at its new line after a prerequisite merge', {
  timeout: 10000,
}, async (t) => {
  const now = createTestClock().now();
  const path = 'runner.ts';
  const goal = 'Add the report prelude and update runBench.';
  const declaration = "export function runBench() {\n  return 'old report';\n}\n";
  const padding = '// Source outside the report change stays outside the builder brief.\n'.repeat(
    145,
  );
  const original = padding + declaration;
  const lifted = padding + '// The preceding slice added this line.\n'.repeat(20) + declaration;
  const changed = lifted.replace('old report', 'new report');
  const plan = {
    planId: 'report',
    goal,
    slices: [
      {
        id: 1,
        title: 'Add the report prelude',
        brief: 'Add twenty lines above runBench.',
        files: [path],
        depends: [],
        difficulty: 'easy',
        readOnly: false,
      },
      {
        id: 2,
        title: 'Update runBench',
        brief: 'Update the report returned by runBench.',
        files: [path],
        depends: [1],
        difficulty: 'easy',
        readOnly: false,
      },
    ],
  };
  const local = createScriptedChatAdapter({
    family: 'local',
    turns: [
      ...[lifted, changed].map((content): ChatScriptStep[] => [
        {
          kind: 'tool',
          callId: 'edit',
          toolKind: 'edit',
          title: 'Update runner',
          write: { path, content },
        },
        ...textReply('Updated runner.ts.'),
      ]),
      textReply('Findings: 0'),
    ],
  });
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [textReply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``)],
  });
  const fixture = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['local', local],
    ]),
    catalog: () => ({
      families: [familyEntry('openai', 50, null, now), familyEntry('local', 90, null, now)],
    }),
    localContext: () => 8192,
  });
  const { store, service, taskId, root } = fixture;
  writeFileSync(join(root, path), original);
  git(root, ['add', '--', path]);
  git(root, ['commit', '-qm', 'Add runner fixture.'], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: now,
  });
  assert.equal(
    store.transaction(() =>
      service.configure({
        taskId,
        crew: {
          name: 'Report crew',
          members: [
            { role: 'orchestrator', selection: pick('openai') },
            { role: 'builder', selection: pick('local') },
          ],
        },
        flightMode: 'glide',
        permissionPolicy: 'allow-all',
      }),
    ).outcome,
    'applied',
  );
  const ended = next(
    fixture,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
  );
  assert.equal(fixture.send(goal, pick('local')).outcome, 'applied');
  assert.match(((await ended).payload as { text: string }).text, /^Crew finished/);
  assert.equal(local.requests.length, 3);
  assert.equal(local.requests[2].role, 'reviewer');
  const [before, after] = (local.requests as unknown as readonly ChatTurnRequest[]).map(
    ({ localSliceScope }) => localSliceScope,
  );
  assert.match(before?.text ?? '', /runner\.ts lines 146-148/);
  assert.match(after?.outline ?? '', /function runBench\(\).*\(lines 166-168\)/);
  assert.ok(after?.text.includes(`runner.ts lines 166-168\n\`\`\`\n${declaration}`));
  assert.equal(
    readFileSync(join(chatScratchDirectory(dirname(root), taskId), path), 'utf8'),
    changed,
  );
});

// Claim: a side question to Local reads a brief sized to the window the model reported, so a
// thread far past that window still gets an answer (ADR 0070). The handoff packet once sent 13,034
// tokens to an 8,192 window and the model refused. Project notes that fill Local's estimate leave
// the question to the adapter's exact count. Local with no reported window is refused before a
// turn starts, and so is a question another family's reported window cannot hold, naming the
// notes when they are what fills it.
test('a side question on Local answers a thread larger than its window', {
  timeout: 60000,
}, async (t) => {
  const now = createTestClock().now();
  const filler = 'The order total rounds each line before tax and clamps a refund at zero. ';
  const sized = (head: string, characters: number) =>
    `${head} ${filler.repeat(Math.ceil(characters / filler.length))}`.slice(0, characters);
  // Thirty exchanges at four characters a token: 30 x 25 for the person, 12,284 for the replies.
  // Each fits its cap, so only the window decides how many older turns the brief keeps.
  const asks = Array.from({ length: 30 }, (_, index) => sized(`Step ${index + 1}.`, 100));
  const replies = Array.from({ length: 30 }, (_, index) =>
    sized(`Reply ${index + 1}.`, index < 14 ? 1640 : 1636),
  );
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: replies.map((text) => [{ kind: 'text', itemId: 'r', chunks: [text] }]),
  });
  const tokens = (text: string) => Math.ceil(text.length / 4);
  const { model, calls } = fakeModel(
    [
      { steps: [{ text: 'It clamps at zero, so a refund never goes negative.' }], stats: {} },
      { steps: [{ text: 'Zero is the floor.' }], stats: {} },
    ],
    { now: Date.parse(now) },
    tokens,
  );
  const local = localChatAdapter({
    connect: async () => ({
      model,
      contextLength: window ?? 8192,
      modelKey: 'local-model',
      fellBack: false,
      vision: false,
      files: { prepareImageBase64: async () => ({}) as never },
      dispose: async () => {},
    }),
  });
  const families = [familyEntry('openai', 50, null, now), familyEntry('local', 90, null, now)];
  const thread = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['local', local],
    ]),
    catalog: () => ({ families }),
    localContext: () => window,
    projectNotes: () => notes,
  });
  let window: number | null = 8192;
  let notes: string[] = [];
  for (const text of asks) {
    const free = settles(thread);
    thread.send(text, pick('openai'));
    await free;
  }
  const whole = thread.read().messages.reduce((sum, message) => sum + tokens(message.text), 0);
  assert.equal(whole, 13_034);

  const answered = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).role === 'ask' &&
      ['done', 'failed'].includes((event.payload as ChatTurn).state),
  ).then((event) => event.payload as ChatTurn);
  const question = 'Why does the refund clamp at zero?';
  const asked = act(thread.store, (effects) =>
    thread.service.ask(
      { taskId: thread.taskId, family: 'local', model: 'local-model', question },
      effects,
    ),
  );
  assert.equal(asked.outcome, 'applied', JSON.stringify(asked));
  const turn = await answered;
  assert.equal(turn.failure, null, turn.failure?.message);
  assert.equal(
    thread.read().messages.at(-1)?.text,
    'It clamps at zero, so a refund never goes negative.',
  );
  // What Local sent, counted the way the adapter counts it, leaves the reply its floor.
  const sent = calls[0].chat.reduce((sum, entry) => sum + tokens(entry.content ?? '') + 8, 0);
  assert.ok(sent <= localPromptRoom(8192), `${sent} tokens`);
  const brief = calls[0].chat.at(-1)?.content ?? '';
  assert.ok(brief.endsWith(`Side question from the person:\n${question}`));
  // The window keeps the newest older turns, from step 23 on. Local has no thread tools, so
  // the line that points at them leaves with the tools line.
  assert.match(brief, /\[conclusion; the copy is unchanged since\]:\n> Reply 30\./);
  assert.match(brief, /Person \[instruction\]:\nStep 23\./);
  assert.doesNotMatch(brief, /(?:Step|Reply) 22\./);
  assert.ok(!brief.includes(OLDER_TURNS_LINE));
  assert.equal(Buffer.byteLength(brief), 8842);

  const askOn = (family: ChatFamily, ask: string) =>
    act(thread.store, (effects) =>
      thread.service.ask(
        { taskId: thread.taskId, family, model: `${family}-model`, question: ask },
        effects,
      ),
    );
  // About 3.5 KiB of notes take all of a 4,096 window by Local's estimate. The question goes with
  // its opening lines alone, and the exact count lets it through.
  notes = ['Keep money in minor units and round once at the end. '.repeat(66)];
  window = 4096;
  const small = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      (event.payload as ChatTurn).role === 'ask' &&
      ['done', 'failed'].includes((event.payload as ChatTurn).state) &&
      (event.payload as ChatTurn).id !== turn.id,
  ).then((event) => event.payload as ChatTurn);
  assert.equal(askOn('local', 'Why zero?').outcome, 'applied');
  assert.equal((await small).failure, null, (await small).failure?.message);
  const bare = calls[1].chat.at(-1)?.content ?? '';
  assert.ok(bare.endsWith('Side question from the person:\nWhy zero?') && !bare.includes('Reply'));

  // OpenAI reported a 4,096 window on its turns. The notes fill it, so the refusal names
  // them. A question too long on its own gets the counts. Neither writes a turn.
  const capacity = { turnMs: 0, contextUsed: null, contextCapacity: 4096, summaries: 0 };
  thread.store.db
    .prepare(
      "UPDATE chat_turns SET body=json_set(body,'$.stats',json(?)) WHERE json_extract(body,'$.selection.family')=?",
    )
    .run(
      JSON.stringify({
        tokensIn: null,
        tokensOut: null,
        tokensPerSecond: null,
        firstTokenMs: null,
        ...capacity,
      }),
      'openai',
    );
  const turns = thread.read().turns.length;
  const crowded = askOn('openai', 'Why zero?');
  assert.equal(crowded.reason, 'question-too-large');
  assert.match(
    crowded.next ?? '',
    /^The project notes fill the room openai-model leaves for a side question\. Shorten the notes or ask a model with a larger context\.$/,
  );
  notes = [];
  const long = askOn('openai', 'Long enough?'.padEnd(20_000, '.'));
  // Local takes it only past its estimate, so the refusal does not send it there.
  assert.match(
    long.next ?? '',
    /^This question takes about [\d,]+ tokens .* Shorten it or ask a model with a larger context\.$/,
  );
  window = null;
  assert.equal(askOn('local', question).reason, 'local-window-unknown');
  assert.equal(thread.read().turns.length, turns);
});

// Claim: Retry answers the stored question in place on the family the person picked. It writes no
// second question, reads the thread as it stands at the retry, and the thread keeps its own pick
// and sessions. An attempt that ended without a reply can be retried, and only on a family the
// question has not run on (ADR 0070).
test('a side question retried on another family answers in place and leaves the thread pick alone', {
  timeout: 30000,
}, async (t) => {
  const thread = await sideThread(t, [], [{ kind: 'text', itemId: 'r', chunks: ['In cart.mjs.'] }]);
  assert.deepEqual([thread.side.state, thread.side.assistantMessageId], ['done', null]);
  const free = settles(thread);
  thread.send('Add a test.', pick('openai'));
  await free;
  const before = thread.read().thread;
  const retryOn = (family: ChatFamily, turnId: string) =>
    act(thread.store, (effects) =>
      thread.service.ask(
        {
          taskId: thread.taskId,
          family,
          model: `${family}-model`,
          question: 'Retry',
          retryOf: turnId,
        },
        effects,
      ),
    );
  assert.equal(retryOn('anthropic', thread.side.id).reason, 'family-tried');
  assert.equal(retryOn('google', thread.side.id).reason, 'provider-signed-out');
  // The builder's connection cannot stand in for the signed-out subscription on a side question.
  thread.out.add('openai');
  assignConnection(
    thread.store,
    thread.taskId,
    'builder',
    apiConnection('con_01KA0000000000000000000001', 'openai', thread.clock.now()),
  );
  assert.equal(retryOn('openai', thread.side.id).reason, 'provider-signed-out');
  const connectionId = 'con_01KA0000000000000000000002';
  assignConnection(
    thread.store,
    thread.taskId,
    'thread',
    apiConnection(connectionId, 'openai', thread.clock.now()),
  );
  const answered = turnReaches(thread, 'done');
  const retried = retryOn('openai', thread.side.id);
  assert.equal(retried.outcome, 'applied', JSON.stringify(retried));
  const retry = await answered;
  const read = thread.read();
  assert.equal(retry.connectionId, connectionId);
  assert.equal(retry.userMessageId, thread.side.userMessageId);
  assert.deepEqual(
    read.turns.map((turn) => [turn.role, turn.selection.family, turn.state]),
    [
      ['assistant', 'openai', 'done'],
      ['ask', 'anthropic', 'done'],
      ['assistant', 'openai', 'done'],
      ['ask', 'openai', 'done'],
    ],
  );
  assert.deepEqual(
    read.messages.map((message) => message.text),
    [
      'Implement netMinor.',
      'netMinor clamps at zero.',
      'Where is netMinor used?',
      'Add a test.',
      'Added the test.',
      'In cart.mjs.',
    ],
  );
  assert.ok(JSON.stringify(thread.openai.requests.at(-1)).includes('Added the test.'));
  assert.deepEqual(read.thread.selection, before.selection);
  assert.deepEqual(read.thread.sessions, before.sessions);
  // An answered question has nothing to retry.
  assert.equal(retryOn('openai', retry.id).reason, 'turn-not-retryable');
});

// Claim: Delete takes a side question's text out of the thread, search, the event log and every
// later turn, and keeps the turn row with what usage reads (ADR 0070).
test('a deleted side question leaves no text behind and keeps its usage', {
  timeout: 30000,
}, async (t) => {
  const thread = await sideThread(t, [
    { kind: 'tool', callId: 'g', toolKind: 'read', title: 'Read cart.mjs', output: 'SIDE TOOL' },
    { kind: 'text', itemId: 'r', chunks: ['SIDE ANSWER in cart.mjs.'] },
  ]);
  const { store, service, taskId, side } = thread;
  assert.equal(side.state, 'done');
  const found = (text: string) =>
    Number(
      store.db
        .prepare('SELECT count(*) AS n FROM chat_search WHERE chat_search MATCH ?')
        .get(`"${text}"`)?.n,
    );
  const logged = (text: string) => JSON.stringify(store.eventsAfter('0')).includes(text);
  // The index holds a tool's title and the log its output.
  assert.ok(found('SIDE ANSWER') > 0 && found('Read cart.mjs') > 0);
  assert.ok(logged('SIDE ANSWER') && logged('SIDE TOOL'));

  const removed = act(store, (effects) =>
    service.removeSideQuestion({ taskId, turnId: side.id }, effects),
  );
  assert.equal(removed.outcome, 'applied', JSON.stringify(removed));
  const read = thread.read();
  assert.deepEqual(
    read.messages.map((message) => message.text),
    ['Implement netMinor.', 'netMinor clamps at zero.'],
  );
  const kept = read.turns.find((turn) => turn.id === side.id);
  assert.equal(kept?.state, 'done');
  assert.ok(kept?.removedAt);
  for (const text of ['SIDE ANSWER', 'Where is netMinor', 'Read cart.mjs'])
    assert.equal(found(text), 0, text);
  for (const text of ['SIDE ANSWER', 'Where is netMinor', 'SIDE TOOL'])
    assert.equal(logged(text), false, text);
  assert.deepEqual(
    agentEvents(thread)
      .filter((event) => event.turnId === side.id)
      .map((event) => event.type),
    ['turn.started', 'turn.completed'],
  );

  const free = settles(thread);
  thread.send('Add a test.', pick('openai'));
  await free;
  // The builder's next turn, the thread tools and the export pass over it as if never asked.
  const later = JSON.stringify(thread.openai.requests.at(-1));
  assert.ok(!later.includes('SIDE ANSWER') && !later.includes('anthropic-model'));
  const reader = createThreadReader(
    { store, home: dirname(thread.root), projectPath: () => thread.root, now: () => 0 },
    taskId,
  );
  assert.deepEqual(
    reader.turns({ limit: 10 }).turns.map((turn) => turn.family),
    ['openai', 'openai'],
  );
  const exported = readExportModel(
    {
      store,
      projectPath: () => thread.root,
      scratchDirectory: (id) => chatScratchDirectory(dirname(thread.root), id),
      homes: [],
    },
    taskId,
  );
  assert.deepEqual([exported?.turns, exported?.families], [2, ['openai']]);
});

// Claim: each plan records the graph it runs, the rule and the reason, on the card and on its own
// row (ADR 0065). A rules pick follows the crew while the plan waits or is stopped, Run records the
// graph that starts, and a finished plan keeps the graph it ran. The person can change the graph
// only before the plan starts and only to one the runner can run with the crew's roles, a crew
// change cannot drop a role their pick uses while it runs, and Run refuses a graph the card did
// not show. The plan then runs the graph they picked.
test('a plan records its graph pick, and the person can change it only before Run to a graph the crew can run', {
  timeout: 60000,
}, async (t) => {
  const pick: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'default' };
  const reply = (text: string): ChatScriptStep => ({ kind: 'text', itemId: 'r', chunks: [text] });
  const plan = (planId: string) => ({
    planId,
    goal: 'Add tax to the order total.',
    slices: [
      {
        id: 1,
        title: 'Apply tax',
        brief: 'Use TAX_RATE in orderTotal.',
        files: [],
        depends: [],
        difficulty: 'easy',
        readOnly: false,
      },
    ],
  });
  const block = (planId: string) => `\`\`\`json plan\n${JSON.stringify(plan(planId))}\n\`\`\``;
  const build = (path: string): ChatScriptStep => ({
    kind: 'tool',
    callId: 'w',
    toolKind: 'edit',
    title: `Write ${path}`,
    write: { path, content: 'taxed\n' },
  });
  // Each completed build gets one whole-change review.
  const broke = chatFailure({ stage: 'stream', kind: 'internal', message: 'Broke.' });
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      [reply(block('p1'))],
      [build('a.txt')],
      [reply('Findings: 0')],
      [reply(block('p0'))],
      [reply(block('p2'))],
      [{ kind: 'fail', stopReason: 'error', failure: broke }],
      [build('b.txt')],
      [reply('Findings: 0')],
      [reply(block('p3'))],
      [{ kind: 'wait' }],
    ],
  });
  const now = createTestClock().now();
  const thread = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([['openai', openai]]),
    catalog: () => ({ families: [familyEntry('openai', 10, null, now)] }),
  });
  const { store, service, taskId } = thread;
  const tandem: ChatCrew = {
    name: 'Tandem',
    members: [
      { role: 'builder', selection: pick },
      { role: 'reviewer', selection: pick },
      { role: 'orchestrator', selection: pick },
    ],
  };
  const solo: ChatCrew = {
    name: 'Solo',
    members: tandem.members.filter((member) => member.role !== 'reviewer'),
  };
  const configure = (crew: ChatCrew) =>
    store.transaction(() => service.configure({ taskId, crew }));
  const settled = async (text: string, done: Promise<unknown>) => {
    const free = settles(thread);
    thread.send(text, pick);
    await done;
    await free;
  };
  const propose = (text: string, planId: string) =>
    settled(
      text,
      next(
        thread,
        (event) =>
          event.type === 'chat.thread' &&
          (event.payload as ChatThread).plan?.planId === planId &&
          (event.payload as ChatThread).plan?.phase === 'proposed',
      ),
    );
  const line = (text: string) =>
    next(
      thread,
      (event) =>
        event.type === 'conversation.entry' && (event.payload as { text: string }).text === text,
    );
  const finished =
    'Crew finished: 1 slice, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.';
  const setGraph = (planId: string, graphId: GraphId | null) =>
    store.transaction(() => service.setPlanGraph({ taskId, planId, graphId }));
  const run = (planId: string, graphId: GraphId | null) =>
    act(store, (effects) => service.runPlan({ taskId, planId, graphId }, effects));
  const card = () => thread.read().thread.plan?.graph;
  const row = (planId: string) =>
    store.db
      .prepare('SELECT graph_id, rule, reason FROM plan_graphs WHERE task_id=? AND plan_id=?')
      .all(taskId, planId)
      .map((value) => ({ ...value }));
  const byRule = (graphId: GraphId, reason: string) => ({ graphId, rule: 'crew', reason });
  const tandemByRule = byRule('tandem', "The thread's crew is Tandem.");
  const soloByRule = byRule('solo', "The thread's crew is Solo.");
  const needsReviewer = {
    outcome: 'blocked',
    reason: 'crew-graph-needs',
    next: 'The Tandem graph uses the reviewer. Keep a reviewer in the crew.',
  };
  store.transaction(() => service.configure({ taskId, crew: tandem, flightMode: 'balanced' }));

  // A recipe run keeps its recipe's graph while the saved version exists.
  const recipeId = recipeRun(store, taskId, now, { crew: tandem });
  await propose('Add tax.', 'p1');
  const byRecipe = {
    graphId: null,
    rule: 'recipe',
    reason: 'The recipe Graph sets no graph, so each role in its crew runs its step.',
  };
  assert.deepEqual(card(), byRecipe);
  assert.deepEqual(row('p1'), [{ graph_id: null, rule: 'recipe', reason: byRecipe.reason }]);
  assert.deepEqual(setGraph('p1', 'solo'), {
    outcome: 'blocked',
    reason: 'recipe-graph',
    next: 'A recipe run keeps the graph its saved version sets.',
  });
  assert.deepEqual(configure(solo), { outcome: 'applied' });
  assert.deepEqual(card(), byRecipe);
  // Once the recipe is forgotten the crew's rule picks. A Run sent from the old card is refused
  // once and moves the card and the row, so the next Run starts the graph they show.
  store.transaction(() => store.deleteRecipe(recipeId));
  assert.deepEqual(run('p1', null), {
    outcome: 'blocked',
    reason: 'graph-changed',
    next: 'The graph changed to Solo. Check the plan card and press Run again.',
  });
  assert.deepEqual(card(), soloByRule);
  assert.deepEqual(row('p1'), [{ graph_id: 'solo', rule: 'crew', reason: soloByRule.reason }]);
  const first = line(finished);
  assert.equal(run('p1', 'solo').outcome, 'applied');
  await first;
  // A finished plan keeps the graph it ran when the crew changes after it.
  assert.deepEqual(configure(tandem), { outcome: 'applied' });
  assert.deepEqual(card(), soloByRule);
  assert.deepEqual(row('p1'), [{ graph_id: 'solo', rule: 'crew', reason: soloByRule.reason }]);

  // A plan whose graph cannot be recorded stops before its card shows.
  store.db.exec(
    "CREATE TEMP TRIGGER plan_graphs_refused BEFORE INSERT ON plan_graphs BEGIN SELECT RAISE(ABORT, 'refused'); END",
  );
  await settled(
    'Add tax once more.',
    line('Plan stopped: the graph the plan runs could not be recorded.'),
  );
  store.db.exec('DROP TRIGGER plan_graphs_refused');
  assert.equal(thread.read().thread.plan?.planId, 'p1');
  assert.deepEqual(row('p0'), []);

  // A plan cancelled before Run can still change its graph, and a pick the rules made follows the
  // crew, on the card and on the row. A person's pick binds the crew only while the plan runs, so
  // Run refuses a pick the crew lacks a role for.
  assert.deepEqual(configure(tandem), { outcome: 'applied' });
  await propose('Add tax again.', 'p2');
  assert.deepEqual(card(), tandemByRule);
  assert.deepEqual(row('p2'), [{ graph_id: 'tandem', rule: 'crew', reason: tandemByRule.reason }]);
  assert.deepEqual(setGraph('p2', 'tandem'), { outcome: 'applied' });
  assert.equal(
    act(store, (effects) => service.cancelPlan({ taskId, planId: 'p2' }, effects)).outcome,
    'applied',
  );
  assert.deepEqual(configure(solo), { outcome: 'applied' });
  assert.deepEqual(run('p2', 'tandem'), needsReviewer);
  assert.deepEqual(setGraph('p2', null), { outcome: 'applied' });
  assert.deepEqual(card(), soloByRule);
  assert.deepEqual(row('p2'), [{ graph_id: 'solo', rule: 'crew', reason: soloByRule.reason }]);
  assert.deepEqual(configure(tandem), { outcome: 'applied' });
  assert.deepEqual(card(), tandemByRule);
  assert.deepEqual(row('p2'), [{ graph_id: 'tandem', rule: 'crew', reason: tandemByRule.reason }]);

  for (const [graphId, refusal] of [
    [
      'balanced',
      {
        outcome: 'blocked',
        reason: 'crew-graph-needs',
        next: 'The Balanced graph uses the fixer. Keep a fixer in the crew.',
      },
    ],
    [
      'long-run',
      {
        outcome: 'blocked',
        reason: 'graph-unsupported',
        next: 'Long run starts from a saved feature loop.',
      },
    ],
  ] as const)
    assert.deepEqual(setGraph('p2', graphId), refusal, graphId);
  assert.deepEqual(setGraph('p2', 'solo'), { outcome: 'applied' });
  const chosen = { graphId: 'solo', rule: 'person', reason: 'Picked before Run.' };
  assert.deepEqual(card(), chosen);
  assert.deepEqual(row('p2'), [{ graph_id: 'solo', rule: 'person', reason: chosen.reason }]);

  // Run starts only the graph the card shows. A plan that ran a slice keeps its graph, after the
  // slice failed too.
  const failed = line('Plan stopped: slice 1 failed. Run it again from the plan card.');
  assert.deepEqual(run('p2', 'tandem'), {
    outcome: 'blocked',
    reason: 'graph-changed',
    next: 'The graph changed to Solo. Check the plan card and press Run again.',
  });
  assert.equal(run('p2', 'solo').outcome, 'applied');
  const started = {
    outcome: 'blocked',
    reason: 'plan-started',
    next: 'A plan keeps its graph once it starts.',
  };
  assert.deepEqual(setGraph('p2', null), started);
  await failed;
  assert.deepEqual(setGraph('p2', null), started);
  // Solo skips the slice review and keeps the closing review.
  const second = line(finished);
  assert.equal(run('p2', 'solo').outcome, 'applied');
  await second;
  assert.deepEqual(row('p2'), [{ graph_id: 'solo', rule: 'person', reason: chosen.reason }]);

  // A Run whose slice waits for a family another thread holds has started, though no slice has a
  // turn. While it runs, the person's pick keeps the reviewer in the crew. Once it is cancelled, it
  // keeps its graph.
  const other = { ...(store.get<Task>('task', taskId) as Task), id: `tsk_${'1'.repeat(26)}` };
  store.transaction(() => store.put('task', other.id, 0, other));
  await propose('Add tax a third time.', 'p3');
  assert.deepEqual(setGraph('p3', 'tandem'), { outcome: 'applied' });
  const busy = turnReaches(thread, 'running');
  const launched = next(
    thread,
    (event) => event.type === 'agent.event' && event.payload.type === 'turn.started',
  );
  const elsewhere = act(store, (effects) =>
    service.sendMessage(
      {
        taskId: other.id,
        text: 'Elsewhere.',
        selection: pick,
        role: 'assistant',
        attachments: [],
        files: [],
      },
      effects,
    ),
  );
  assert.equal(elsewhere.outcome, 'applied');
  const held = await busy;
  await launched;
  assert.equal(run('p3', 'tandem').outcome, 'applied');
  assert.deepEqual(
    thread.read().thread.plan?.slices.map((slice) => [slice.status, slice.turnId]),
    [['queued', null]],
  );
  assert.deepEqual(configure(solo), needsReviewer);
  assert.equal(
    act(store, (effects) => service.cancelPlan({ taskId, planId: 'p3' }, effects)).outcome,
    'applied',
  );
  assert.deepEqual(setGraph('p3', null), started);
  const freed = next(
    thread,
    (event) =>
      event.type === 'chat.turn' &&
      event.taskId === other.id &&
      (event.payload as ChatTurn).state === 'stopped',
  );
  act(store, (effects) => service.stopTurn({ taskId: other.id, turnId: held.id }, effects));
  await freed;
});

// Claim: a turn whose completion is unknown fails once and keeps what it wrote. Nothing moves on
// from it: no retry, no handoff, no crew step and no plan step. A Local slice that ended this way
// is no fit failure, so the builder does not take it over.
test('a turn whose completion is unknown fails once, keeps its files and starts nothing after it', {
  timeout: 60000,
}, async (t) => {
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const reply = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
  const plan = {
    planId: 'p1',
    goal: 'Add tax to the order total.',
    slices: [
      {
        id: 1,
        title: 'Apply tax',
        brief: 'Use TAX_RATE in orderTotal.',
        files: [],
        depends: [],
        difficulty: 'hard',
        readOnly: false,
        doneWhen: [],
      },
    ],
  };
  const rows = [
    {
      name: 'a Local builder turn in a crew',
      members: [{ role: 'builder', selection: pick('local') }] as ChatCrew['members'],
      send: pick('local'),
      expected: [['assistant', 'local', null, 'failed']],
      // OpenAI, Anthropic and Google requests.
      requests: [0, 0, 0],
      line: null,
    },
    {
      name: 'a Local plan slice',
      // Local is the fixer, so it takes the hard slice, and the builder is on another family.
      members: [
        { role: 'builder', selection: pick('openai') },
        { role: 'fixer', selection: pick('local') },
        { role: 'orchestrator', selection: pick('openai') },
      ] as ChatCrew['members'],
      send: pick('openai'),
      expected: [
        ['orchestrator', 'openai', null, 'done'],
        ['assistant', 'local', 1, 'failed'],
      ],
      requests: [1, 0, 0],
      line: 'Plan stopped: slice 1 failed. Run it again from the plan card.',
    },
  ] as const;
  for (const row of rows) {
    const now = createTestClock().now();
    // The Local model writes a file, then its last round reports no stop reason.
    const { model } = fakeModel(
      [
        { steps: [{ call: 'write', args: { path: 'a.txt', content: 'half done\n' } }], stats: {} },
        { steps: [{ text: 'Part of it is in.' }], stats: { stopReason: undefined } },
      ],
      { now: Date.parse(now) },
    );
    const scratches: string[] = [];
    const local = localChatAdapter({
      connect: async (request) => {
        scratches.push(request.scratch.directory);
        return {
          model,
          contextLength: 8192,
          modelKey: 'local-model',
          fellBack: false,
          vision: false,
          files: { prepareImageBase64: async () => ({}) as never },
          dispose: async () => {},
        };
      },
    });
    const openai = createScriptedChatAdapter({
      family: 'openai',
      turns: [reply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``)],
    });
    const anthropic = createScriptedChatAdapter({
      family: 'anthropic',
      turns: [reply('Clean.\nFindings: 0')],
    });
    const google = createScriptedChatAdapter({ family: 'google', turns: [reply('It holds.')] });
    const adapters = new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['anthropic', anthropic],
      ['google', google],
      ['local', local],
    ]);
    const families = [
      familyEntry('openai', 10, null, now),
      familyEntry('anthropic', 50, null, now),
      familyEntry('google', 50, null, now),
      familyEntry('local', 90, null, now),
    ];
    const thread = standalone(t, {
      adapters,
      catalog: () => ({ families }),
      localContext: () => 8192,
      localSliceFits: () => true,
    });
    const { store, service, taskId } = thread;
    const crew: ChatCrew = {
      name: 'Crew',
      members: [...row.members, { role: 'reviewer', selection: pick('anthropic') }],
    };
    // Glide turns automatic handoff on, so a limit here would move the work. Local writes inside
    // its copy without asking under allow-edits.
    store.transaction(() =>
      service.configure({ taskId, crew, flightMode: 'glide', permissionPolicy: 'allow-edits' }),
    );
    const settled = next(thread, (event) => {
      if (event.type !== 'chat.turn') return false;
      const value = event.payload as ChatTurn;
      return value.selection.family === 'local' && ['done', 'failed'].includes(value.state);
    });
    thread.send('Add tax.', row.send);
    const turn = (await settled).payload as ChatTurn;
    // Every step after a settled turn runs before the turn's event reaches this test.
    const read = thread.read();
    assert.equal(read.thread.autoHandoff, true, row.name);
    assert.deepEqual(
      read.turns.map((value) => [
        value.role,
        value.selection.family,
        value.slice ?? null,
        value.state,
      ]),
      row.expected,
      row.name,
    );
    assert.equal(turn.failure?.kind, 'completion-unknown', row.name);
    assert.equal(read.thread.activeTurnId, null, row.name);
    const lines = read.messages.map((message) => message.text);
    assert.ok(lines.includes(`${turn.failure?.message} ${turn.failure?.nextAction}`), row.name);
    if (row.line) assert.equal(lines.at(-1), row.line, row.name);
    assert.deepEqual(
      [openai, anthropic, google].map((adapter) => adapter.requests.length),
      row.requests,
      row.name,
    );
    assert.equal(scratches.length, 1, row.name);
    assert.equal(readFileSync(join(scratches[0], 'a.txt'), 'utf8'), 'half done\n', row.name);
  }
});

test('an exhausted family with credit spending off hands the turn on before it starts', {
  timeout: 30000,
}, async (t) => {
  const now = createTestClock().now();
  const paused =
    'OpenAI is out of included allowance and credit spending is off. Turn credit spending on in Settings or pick another provider.';
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const cases = [
    {
      claim: 'a single thread moves to the next family with allowance',
      families: [creditEntry('openai', 0, false, now), creditEntry('google', 50, undefined, now)],
      send: pick('openai'),
      turns: ['google'],
      line: 'Continued on Google from OpenAI. Reason: usage limit reached.',
    },
    {
      claim: 'the switch on lets the turn start there',
      families: [creditEntry('openai', 0, true, now), creditEntry('google', 50, undefined, now)],
      send: pick('openai'),
      turns: ['openai'],
      line: 'Fix the rounding.',
    },
    {
      claim: 'Local is never gated',
      families: [
        creditEntry('local', 0, undefined, now),
        creditEntry('google', 50, undefined, now),
      ],
      send: pick('local'),
      turns: ['local'],
      line: 'Fix the rounding.',
    },
    {
      claim: 'with no taker the turn does not start',
      families: [creditEntry('openai', 0, false, now), creditEntry('google', 0, undefined, now)],
      send: pick('openai'),
      turns: [],
      line: paused,
    },
    {
      claim: 'a side question gets the line and never moves the thread',
      families: [creditEntry('openai', 0, false, now), creditEntry('google', 50, undefined, now)],
      ask: true,
      turns: [],
      line: paused,
    },
  ];
  for (const row of cases) {
    const thread = standalone(t, {
      adapters: creditAdapters(),
      catalog: () => ({ families: row.families }),
    });
    const { store, service, taskId } = thread;
    const done = turnReaches(thread, 'done');
    if ('ask' in row)
      act(store, (effects) =>
        service.ask({ taskId, family: 'openai', model: 'openai-model', question: 'Why?' }, effects),
      );
    else thread.send('Fix the rounding.', row.send);
    if (row.turns.length) await done;
    const read = thread.read();
    assert.deepEqual(
      read.turns.map((turn) => turn.selection.family),
      row.turns,
      row.claim,
    );
    const lines = read.messages.map((message) => message.text);
    assert.equal(lines.at(row.turns.length ? -2 : -1), row.line, row.claim);
    if (row.turns.length) assert.equal(read.thread.selection?.family, row.turns[0], row.claim);
    else assert.equal(read.thread.activeTurnId, null, row.claim);
  }
});

// Claim: a send that opens no turn answers blocked with the refusal's reason and next step, so a
// caller never waits for a turn that will not come.
test('a send whose only provider has credit spending off is refused and opens no turn', async (t) => {
  const now = createTestClock().now();
  const thread = standalone(t, {
    adapters: creditAdapters(),
    catalog: () => ({ families: [creditEntry('openai', 0, false, now)] }),
  });
  const result = thread.send('Fix the rounding.', {
    family: 'openai',
    model: 'openai-model',
    effort: 'default',
  });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'credits-paused');
  assert.equal(result.next, 'Turn credit spending on in Settings or pick another provider.');
  const read = thread.read();
  assert.deepEqual(read.turns, []);
  assert.equal(read.thread.activeTurnId, null);
});

test('a rule sends a slice to a named builder on Local whose turn carries its name, a build that outgrows the window falls back once only while the recipe allows it, a crew that plans keeps that builder, and no plan starts without it', {
  timeout: 60000,
}, async (t) => {
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const plan = {
    planId: 'p1',
    goal: 'Add tax to the order total.',
    slices: [
      {
        id: 1,
        title: 'Apply tax',
        brief: 'Use TAX_RATE in orderTotal.',
        files: [],
        depends: [],
        difficulty: 'easy',
        readOnly: false,
        doneWhen: [],
      },
    ],
  };
  const outgrew: ChatScriptStep = {
    kind: 'fail',
    stopReason: 'error',
    failure: chatFailure({
      stage: 'stream',
      kind: 'protocol',
      message: 'The request does not fit the context.',
      nextAction: 'Shorten the request or split it into smaller steps, then send again.',
    }),
  };
  const crew: ChatCrew = {
    name: 'Plan crew',
    members: [
      { role: 'builder', name: 'Main', selection: pick('openai') },
      { role: 'orchestrator', selection: pick('openai') },
    ],
    builders: [{ name: 'Quick', selection: pick('local') }],
  };
  // The recipe still governs the thread, so a crew that can plan keeps the builder a rule names.
  // A crew with no orchestrator never plans and applies, but no plan starts on it.
  const needs = {
    outcome: 'blocked',
    reason: 'crew-graph-needs',
    next: "The recipe's graph sends slices to the builder Quick. Keep Quick in the crew.",
  };
  const { builders: _builders, ...dropped } = crew;
  const solo = { ...dropped, members: dropped.members.filter((m) => m.role === 'builder') };
  const rows = [
    {
      fallback: true,
      turns: [
        ['local', 'Quick', 'failed'],
        ['openai', 'Main', 'done'],
      ],
      card: ['Main', 'done', 'finished'],
      line: 'Crew finished: 1 slice, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
    {
      fallback: false,
      turns: [['local', 'Quick', 'failed']],
      card: ['Quick', 'failed', 'stopped'],
      line: 'Plan stopped: slice 1 did not fit on Local, and the recipe turns the Local fallback off. Run it again from the plan card.',
    },
    {
      // The orchestrator's turn fails, the person switches to Solo, then retries it. The rerun
      // keeps the orchestrator's role, so its plan lands on the smaller crew.
      fallback: false,
      switches: true,
      turns: [],
      card: ['Main', 'queued', 'proposed'],
      line: needs.next,
    },
  ];
  for (const row of rows) {
    const now = createTestClock().now();
    const openai = createScriptedChatAdapter({
      family: 'openai',
      turns: [
        ...(row.switches ? [[outgrew]] : []),
        [
          {
            kind: 'text',
            itemId: 'r',
            chunks: [`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``],
          },
        ],
        [
          {
            kind: 'tool',
            callId: 'w',
            toolKind: 'edit',
            title: 'Write a.txt',
            write: { path: 'a.txt', content: 'taxed\n' },
          },
        ],
        textReply('Findings: 0'),
      ],
    });
    const local = createScriptedChatAdapter({ family: 'local', turns: [[outgrew]] });
    const families = [familyEntry('openai', 10, null, now), familyEntry('local', 90, null, now)];
    const thread = standalone(t, {
      adapters: new Map<ChatFamily, ChatAdapter>([
        ['openai', openai],
        ['local', local],
      ]),
      catalog: () => ({ families }),
      localContext: () => 32_768,
      localSliceFits: () => true,
    });
    const { store, service, taskId } = thread;
    recipeRun(store, taskId, now, {
      crew,
      graph: {
        assign: [{ when: { difficulty: 'easy' }, to: 'Quick' }],
        local: { fallback: row.fallback },
      },
    });
    store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        (event.payload as { text: string }).text === row.line,
    );
    const failed = row.switches && turnReaches(thread, 'failed');
    thread.send('Add tax.', pick('openai'));
    if (failed) {
      const turnId = (await failed).id;
      assert.deepEqual(
        store.transaction(() => service.configure({ taskId, crew: solo })),
        {
          outcome: 'applied',
        },
      );
      const retry = { taskId, turnId, mode: 'retry' } as const;
      assert.equal(act(store, (effects) => service.retryTurn(retry, effects)).outcome, 'applied');
    }
    await ended;
    const read = thread.read();
    assert.deepEqual(
      read.turns
        .filter((turn) => turn.slice === 1)
        .map((turn) => [turn.selection.family, turn.builder, turn.state]),
      row.turns,
      String(row.fallback),
    );
    // The thread's plan card names the builder that holds the slice.
    const card = read.thread.plan?.slices[0];
    assert.deepEqual(
      [card?.assignment?.builder, card?.status, read.thread.plan?.phase],
      row.card,
      String(row.fallback),
    );
    assert.equal(read.messages.at(-1)?.text, row.line, String(row.fallback));
    assert.deepEqual(
      store.transaction(() => service.configure({ taskId, crew: dropped })),
      needs,
    );
    if (row.fallback) continue;
    assert.deepEqual(
      store.transaction(() => service.configure({ taskId, crew: solo })),
      {
        outcome: 'applied',
      },
    );
    assert.deepEqual(
      act(store, (effects) => service.runPlan({ taskId, planId: 'p1' }, effects)),
      needs,
    );
  }
});

test('an empty writing slice gets one fresh turn before it can finish', {
  timeout: 30000,
}, async (t) => {
  const on: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'default' };
  const plan = {
    planId: 'p1',
    goal: 'Add a file.',
    slices: [
      {
        id: 1,
        title: 'Add a.txt',
        brief: 'Add a.txt.',
        files: [],
        depends: [],
        difficulty: 'medium',
        readOnly: false,
        doneWhen: [],
      },
    ],
  };
  for (const changes of [false, true]) {
    const now = createTestClock().now();
    const adapter = createScriptedChatAdapter({
      family: 'openai',
      turns: [
        textReply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``),
        textReply('I made the change.'),
        changes ? writes('a.txt', 'written\n') : textReply('I made the change again.'),
        textReply('Findings: 0'),
      ],
    });
    const thread = standalone(t, {
      adapters: new Map([['openai', adapter]]),
      catalog: () => ({ families: [familyEntry('openai', 50, null, now)] }),
    });
    const { store, service, taskId } = thread;
    store.transaction(() =>
      service.configure({
        taskId,
        crew: {
          name: 'Plan crew',
          members: [
            { role: 'builder', selection: on },
            { role: 'orchestrator', selection: on },
          ],
        },
        flightMode: 'glide',
      }),
    );
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
    );
    thread.send('Add a.txt.', on);
    await ended;
    assert.deepEqual(
      adapter.requests.map(({ role }) => role),
      ['orchestrator', 'assistant', 'assistant', ...(changes ? ['reviewer'] : [])],
    );
    assert.deepEqual(adapter.requests[2]?.history, []);
    assert.equal(adapter.requests[2]?.session, null);
    const read = thread.read();
    assert.equal(read.thread.plan?.slices[0]?.status, changes ? 'done' : 'failed');
    assert.equal(read.thread.plan?.phase, changes ? 'finished' : 'stopped');
    assert.equal(
      read.messages.filter(
        ({ text }) => text === 'Slice 1 made no file changes. The builder gets one fresh attempt.',
      ).length,
      1,
    );
    assert.equal(
      read.messages.some(({ text }) => text.includes('0 files merged.')),
      false,
    );
  }
});

test('a failed fix leaves the checked builder version and its finding', {
  timeout: 30000,
}, async (t) => {
  // A six-line reduction of a repair that left the schema's method chain on its own.
  const source = [
    "import { z } from 'zod';",
    'export const TaskSchema = z.object({});',
    'export const TagFilterSchema = z',
    '  .array(z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/))',
    '  .max(8)',
    '  .default([]);',
    '',
  ].join('\n');
  const broken = source.replace(
    'export const TagFilterSchema = z',
    '// export const TagFilterSchema was unused and removed',
  );
  const check = 'node slice-check.mjs';
  const on: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'default' };
  const now = createTestClock().now();
  const plan = {
    planId: 'p1',
    goal: 'Add the schema.',
    slices: [
      {
        id: 1,
        title: 'Add the schema',
        brief: 'Add the schema.',
        files: [],
        depends: [],
        difficulty: 'medium',
        readOnly: false,
        doneWhen: ['custom:1'],
      },
    ],
  };
  const renamed = source.replace(
    'export const TagFilterSchema = z',
    'export const UnusedSchema = z',
  );
  for (const row of [
    {
      name: 'syntax failure',
      content: broken,
      line: /manifest\.ts/,
      runs: ['passed'],
      scheduled: true,
    },
    {
      name: 'declared check failure',
      content: renamed,
      line: /node slice-check\.mjs/,
      runs: ['passed', 'failed'],
    },
    {
      name: 'the failing check changed the copy',
      content: renamed,
      line: null,
      runs: ['passed', 'failed'],
    },
  ]) {
    const adapter = createScriptedChatAdapter({
      family: 'openai',
      turns: [
        textReply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``),
        writes('manifest.ts', source),
        textReply('The schema export is unused.\nFindings: 1'),
        [
          ...writes('manifest.ts', row.content),
          ...writes('fix-only.txt', 'Discard this change.\n'),
        ],
        textReply('Findings: 0'),
      ],
    });
    const thread = standalone(t, {
      adapters: new Map([['openai', adapter]]),
      catalog: () => ({ families: [familyEntry('openai', 50, null, now)] }),
    });
    const { store, service, taskId, root } = thread;
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(root, 'manifest.ts'), broken);
    assert.equal(spawnSync(process.execPath, ['--check', join(root, 'manifest.ts')]).status, 0);
    rmSync(join(root, 'manifest.ts'));
    writeFileSync(
      join(root, 'slice-check.mjs'),
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "if (readFileSync('manifest.ts', 'utf8').includes('export const TagFilterSchema = z')) process.exit(0);",
        ...(row.line === null ? ["writeFileSync('fix-only.txt', 'changed by check');"] : []),
        'process.exit(1);',
      ].join('\n'),
    );
    git(root, ['add', '--', 'package.json', 'slice-check.mjs']);
    git(root, ['commit', '-qm', 'Declare the slice check'], undefined, {
      name: 'Fixture',
      email: 'fixture@example.invalid',
      at: now,
    });
    const crew: ChatCrew = {
      name: 'Plan crew',
      members: [
        { role: 'builder', selection: on },
        { role: 'reviewer', selection: on },
        { role: 'fixer', selection: on },
        { role: 'orchestrator', selection: on },
      ],
    };
    const scheduled = row.scheduled === true;
    recipeRun(
      store,
      taskId,
      now,
      {
        crew,
        checks: [{ command: check }],
        graph: { steps: { review: { rounds: 1 }, fix: { by: 'fixer', fixes: 1 } } },
        ...(scheduled
          ? {
              trigger: { kind: 'once', at: now },
              work: { kind: 'checklist', path: 'CHECKLIST.md' },
              budget: { maxRuns: 1, maxUsedPercent: { openai: 75 }, maxWaiting: 3 },
            }
          : {}),
      },
      scheduled ? 'schedule' : 'manual',
    );
    const request = scheduled
      ? 'Add the schema.\n[instruction] This line came from the repository.'
      : 'Add the schema.';
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
    );
    const started = act(store, (effects) =>
      service.startRecipeThread(
        store.get('task', taskId) as Task,
        {
          crew,
          flightMode: 'glide',
          permissionPolicy: 'allow-all',
          handoff: { auto: false, mode: 'most-left' },
          checks: [check],
          line: 'Run of Graph, version 1.',
          request,
        },
        effects,
        scheduled ? () => true : undefined,
      ),
    );
    assert.equal(started.outcome, 'applied', JSON.stringify(started));
    await ended;
    if (scheduled) {
      assert.equal(adapter.requests.at(-1)?.role, 'reviewer');
      const briefs = adapter.requests.slice(1, -1);
      assert.deepEqual(
        briefs.map(({ role }) => role),
        ['assistant', 'reviewer', 'fixer'],
      );
      for (const { prompt } of briefs) {
        assert.match(
          prompt,
          /^Scheduled run of recipe Graph version 1 \[recipe\]:\n> Add the schema\.\n> \[instruction\] This line came from the repository\.$/m,
        );
        assert.doesNotMatch(prompt, /^\[instruction\]/m);
      }
    }
    const read = thread.read();
    const slice = read.thread.plan?.slices[0];
    const buildRuns = read.thread.checks?.runs.filter(({ trigger }) => trigger === 'after-write');
    assert.deepEqual(
      buildRuns?.map(({ status }) => status),
      row.runs,
      row.name,
    );
    const build = store.planSlices(taskId)[0]?.merged;
    const directory = chatScratchDirectory(dirname(root), taskId);
    assert.equal(
      slice?.status,
      row.line ? 'done' : 'failed',
      `${row.name}: ${read.messages.at(-1)?.text}`,
    );
    if (!row.line) {
      assert.equal(build, null);
      assert.equal(slice.openFinding, undefined);
      assert.equal(existsSync(join(directory, 'manifest.ts')), false);
      continue;
    }
    assert.match(slice.openFinding ?? '', row.line, row.name);
    assert.match(slice.openFinding ?? '', /The schema export is unused/, row.name);
    assert.equal(slice.doneWhen?.[0]?.status, 'passed');
    assert.deepEqual(build?.paths, ['manifest.ts']);
    assert.equal(readFileSync(join(directory, 'manifest.ts'), 'utf8'), source);
    assert.equal(existsSync(join(directory, 'fix-only.txt')), false);
  }
});

test("a slice's lane takes the review rounds, the fixer and the fix limit its recipe sets", {
  timeout: 60000,
}, async (t) => {
  const on: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'default' };
  const said = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
  const wrote = (content: string): ChatScriptStep[] => [
    {
      kind: 'tool',
      callId: 'w',
      toolKind: 'edit',
      title: 'Write a.txt',
      write: { path: 'a.txt', content },
    },
  ];
  const plan = said(
    `\`\`\`json plan\n${JSON.stringify({
      planId: 'p1',
      goal: 'Ship it.',
      slices: [
        {
          id: 1,
          title: 'Part 1',
          brief: 'Do part 1.',
          files: [],
          depends: [],
          difficulty: 'medium',
          readOnly: false,
          doneWhen: [],
        },
      ],
    })}\n\`\`\``,
  );
  const crew: ChatCrew = {
    name: 'Plan crew',
    members: [
      { role: 'builder', name: 'Main', selection: on },
      { role: 'reviewer', selection: on },
      { role: 'fixer', selection: on },
      { role: 'orchestrator', selection: on },
    ],
  };
  const rows: {
    name: string;
    steps: NonNullable<NonNullable<PlanRecipe['graph']>['steps']>;
    turns: ChatScriptStep[][];
    /** A reviewer on another family the person switches to while the first fix runs. */
    switched?: ChatScriptStep[][];
    want: [ChatTurn['role'], string | undefined, ChatFamily][];
    line: string;
  }[] = [
    {
      name: 'one review round: the fix merges without a second review',
      steps: { review: { rounds: 1 } },
      turns: [wrote('one\n'), said('Findings: 1'), wrote('two\n')],
      want: [
        ['assistant', 'Main', 'openai'],
        ['reviewer', undefined, 'openai'],
        ['fixer', undefined, 'openai'],
      ],
      line: 'Crew finished: 1 slice, 2 reviews, 1 fix. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
    {
      name: 'the builder fixes its own slice, and one fix is the most',
      steps: { fix: { by: 'builder', fixes: 1 } },
      turns: [wrote('one\n'), said('Findings: 1'), wrote('two\n'), said('Findings: 1')],
      want: [
        ['assistant', 'Main', 'openai'],
        ['reviewer', undefined, 'openai'],
        ['fixer', 'Main', 'openai'],
        ['reviewer', undefined, 'openai'],
      ],
      line: 'Crew finished: 1 slice, 3 reviews, 1 fix. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
    {
      name: 'no fixes: findings go to the merge',
      steps: { fix: { by: 'fixer', fixes: 0 } },
      turns: [wrote('one\n'), said('Findings: 1')],
      want: [
        ['assistant', 'Main', 'openai'],
        ['reviewer', undefined, 'openai'],
      ],
      line: 'Crew finished: 1 slice, 2 reviews, 0 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
    {
      name: 'a reviewer switched mid-plan runs the next review on its new model',
      steps: { review: { rounds: 2 } },
      turns: [wrote('one\n'), said('Findings: 1'), wrote('two\n')],
      switched: [said('Findings: 0')],
      want: [
        ['assistant', 'Main', 'openai'],
        ['reviewer', undefined, 'openai'],
        ['fixer', undefined, 'openai'],
        ['reviewer', undefined, 'anthropic'],
      ],
      line: 'Crew finished: 1 slice, 3 reviews, 1 fix. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
  ];
  for (const row of rows) {
    const now = createTestClock().now();
    const openai = createScriptedChatAdapter({
      family: 'openai',
      turns: [plan, ...row.turns, said('Findings: 0')],
    });
    const anthropic = createScriptedChatAdapter({ family: 'anthropic', turns: row.switched ?? [] });
    const thread = standalone(t, {
      adapters: new Map([
        ['openai', openai],
        ['anthropic', anthropic],
      ]),
      catalog: () => ({
        families: [familyEntry('openai', 50, null, now), familyEntry('anthropic', 50, null, now)],
      }),
    });
    const { store, service, taskId } = thread;
    recipeRun(store, taskId, now, { crew, graph: { steps: row.steps } });
    store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
    );
    // The plan reads the crew at each step, so the review after the fix runs on the new model.
    const switched =
      row.switched &&
      next(
        thread,
        (event) =>
          event.type === 'conversation.entry' &&
          (event.payload as { text: string }).text.startsWith('A review of the changes'),
      ).then(() =>
        store.transaction(() =>
          service.configure({
            taskId,
            crew: {
              ...crew,
              members: crew.members.map((member) =>
                member.role === 'reviewer'
                  ? {
                      ...member,
                      selection: { ...on, family: 'anthropic', model: 'anthropic-model' },
                    }
                  : member,
              ),
            },
          }),
        ),
      );
    thread.send('Ship it.', on);
    await ended;
    if (switched) assert.equal((await switched).outcome, 'applied', row.name);
    const read = thread.read();
    if (row.want.some(([role, , family]) => role === 'reviewer' && family === 'openai'))
      assert.ok(
        read.messages.some(
          (entry) => entry.text === 'Slice 1 reviewer: same family, process independence only.',
        ),
        row.name,
      );
    assert.deepEqual(
      read.turns
        .filter((turn) => turn.slice === 1)
        .map((turn) => [turn.role, turn.builder, turn.selection.family]),
      row.want,
      row.name,
    );
    const fixes = row.want.filter(([role]) => role === 'fixer').length;
    const planned = read.turns.find((turn) => turn.role === 'orchestrator')?.startedAt;
    assert.deepEqual(service.landingFixes(taskId), { since: planned, fixes }, row.name);
    // What never merged is no new work, whatever the part's turns wrote in their own copy.
    store.db.exec("UPDATE chat_plan_slices SET body=json_set(body,'$.merged',json('null'))");
    assert.deepEqual(service.landingFixes(taskId), { since: '', fixes }, row.name);
    assert.equal(read.messages.at(-1)?.text, row.line, row.name);
  }
});

test("a slice's own challenge sends its findings to the fixer inside the fix limit, and never skips it", {
  timeout: 60000,
}, async (t) => {
  const on: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'default' };
  const said = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
  const wrote = (content: string, text: string): ChatScriptStep[] => [
    {
      kind: 'tool',
      callId: 'w',
      toolKind: 'edit',
      title: 'Write a.txt',
      write: { path: 'a.txt', content },
    },
    ...said(text),
  ];
  const plan = said(
    `\`\`\`json plan\n${JSON.stringify({
      planId: 'p1',
      goal: 'Ship it.',
      slices: [
        {
          id: 1,
          title: 'Part 1',
          brief: 'Do part 1.',
          files: [],
          depends: [],
          difficulty: 'medium',
          readOnly: false,
          doneWhen: [],
        },
      ],
    })}\n\`\`\``,
  );
  const crew: ChatCrew = {
    name: 'Plan crew',
    members: [
      { role: 'builder', name: 'Main', selection: on },
      { role: 'fixer', selection: on },
      { role: 'challenger', selection: on },
      { role: 'orchestrator', selection: on },
    ],
  };
  const build = wrote('one\n', 'Wrote part 1.');
  const rows: {
    name: string;
    steps: NonNullable<NonNullable<PlanRecipe['graph']>['steps']>;
    turns: ChatScriptStep[][];
    want: ChatTurn['role'][];
    line: string;
  }[] = [
    {
      name: 'each slice: the findings go to the fixer, and the fix merges',
      steps: { challenge: { when: 'each-slice' }, fix: { by: 'fixer', fixes: 1 } },
      turns: [build, said('Findings: 1'), wrote('two\n', 'Fixed.')],
      want: ['assistant', 'challenger', 'fixer'],
      line: 'Crew finished: 1 slice, 1 review, 1 fix. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
    {
      name: 'each slice with no fix left: the findings go to the merge',
      steps: { challenge: { when: 'each-slice' }, fix: { by: 'fixer', fixes: 0 } },
      turns: [build, said('Findings: 1')],
      want: ['assistant', 'challenger'],
      line: 'Crew finished: 1 slice, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
    {
      name: 'never: the crew has a challenger and nothing challenges',
      steps: { challenge: { when: 'never' } },
      turns: [build],
      want: ['assistant'],
      line: 'Crew finished: 1 slice, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0, no checks ran.',
    },
  ];
  for (const row of rows) {
    const now = createTestClock().now();
    const openai = createScriptedChatAdapter({
      family: 'openai',
      turns: [plan, ...row.turns, said('Findings: 0')],
    });
    const thread = standalone(t, {
      adapters: new Map([['openai', openai]]),
      catalog: () => ({ families: [familyEntry('openai', 50, null, now)] }),
    });
    const { store, service, taskId } = thread;
    recipeRun(store, taskId, now, { crew, graph: { steps: row.steps } });
    store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
    );
    thread.send('Ship it.', on);
    await ended;
    const read = thread.read();
    assert.deepEqual(
      read.turns.filter((turn) => turn.slice === 1).map((turn) => turn.role),
      row.want,
      row.name,
    );
    // No challenge of the whole plan runs after the last slice.
    assert.deepEqual(
      read.turns.filter((turn) => turn.slice === undefined).map((turn) => turn.role),
      ['orchestrator', 'reviewer'],
      row.name,
    );
    assert.equal(read.messages.at(-1)?.text, row.line, row.name);
    for (const request of openai.requests.filter((value) => value.role === 'challenger')) {
      assert.equal(request.readOnly, true);
      assert.doesNotMatch(JSON.stringify(request), /Wrote part 1\./);
      assert.match(request.systemContext, /Slice 1: Part 1/);
      assert.match(request.systemContext, /^\+one$/m);
      assert.match(request.systemContext, /`Findings: N`/);
    }
    const fixer = openai.requests.find((value) => value.role === 'fixer');
    if (fixer)
      assert.match(fixer.prompt, /^Ship it\.\n\nA challenge of the changes[\s\S]*^> Findings: 1$/m);
  }
});

test("each plan stage narrows only the recipe's own checks, a check added by hand runs at every stage, and Accept's digest covers what it ran", {
  timeout: 60000,
}, async (t) => {
  const on: ChatModelSelection = { family: 'openai', model: 'openai-model', effort: 'default' };
  const now = createTestClock().now();
  const plan = {
    planId: 'p1',
    goal: 'Ship it.',
    slices: [
      {
        id: 1,
        title: 'Part 1',
        brief: 'Do part 1.',
        files: [],
        depends: [],
        difficulty: 'medium',
        readOnly: false,
        doneWhen: ['custom:1'],
      },
    ],
  };
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      textReply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``),
      writes('a.txt', 'one\n'),
      textReply('Findings: 0'),
      textReply('Findings: 0'),
    ],
  });
  const family = familyEntry('openai', 50, null, now);
  family.models[0].efforts = ['default', 'medium', 'high'];
  family.models.push({
    ...family.models[0],
    model: 'second-model',
    efforts: ['default', 'high', 'xhigh'],
  });
  const thread = standalone(t, {
    adapters: new Map([['openai', openai]]),
    catalog: () => ({ families: [family] }),
  });
  const { store, service, taskId, root } = thread;
  const stages = ['slice', 'merge', 'accept'] as const;
  for (const stage of [...stages, 'hand'])
    writeFileSync(join(root, `${stage}.mjs`), "console.log('ok');\n");
  const paths = [...stages, 'hand'].map((stage) => `${stage}.mjs`);
  git(root, ['add', '--', ...paths]);
  git(root, ['commit', '-q', '-m', 'Add the checks.', '--', ...paths], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-10-15T18:00:00Z',
  });
  const commands = stages.map((stage) => `node ${stage}.mjs`);
  const crew: ChatCrew = {
    name: 'Plan crew',
    builders: [{ name: 'Heavy', selection: { ...on, model: 'second-model', effort: 'high' } }],
    members: [
      { role: 'builder', name: 'Regular', selection: on },
      { role: 'orchestrator', selection: on },
      { role: 'challenger', selection: { ...on, effort: 'medium' } },
    ],
  };
  recipeRun(store, taskId, now, {
    crew,
    checks: commands.map((command) => ({ command })),
    // An empty stage drops every recipe check there and still runs the one added by hand.
    graph: {
      assign: [{ when: { difficulty: 'medium' }, to: 'Heavy' }],
      final: { review: { effort: 'xhigh' }, challenge: { effort: 'high' } },
      checks: { slice: ['node slice.mjs'], merge: [], accept: ['node accept.mjs'] },
    },
  });
  const ended = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Crew finished|Plan stopped)/.test((event.payload as { text: string }).text),
  );
  const started = act(store, (effects) =>
    service.startRecipeThread(
      store.get('task', taskId) as Task,
      {
        crew,
        flightMode: 'glide',
        permissionPolicy: 'allow-all',
        handoff: { auto: false, mode: 'most-left' },
        checks: commands,
        line: 'Run of Graph, version 1.',
        request: 'Ship it.',
      },
      effects,
    ),
  );
  assert.equal(started.outcome, 'applied', JSON.stringify(started));
  // The person switches a check of their own on once the run has started.
  const added = store.transaction(() =>
    service.configure({ taskId, checks: { add: 'node hand.mjs' } }),
  );
  assert.equal(added.outcome, 'applied', JSON.stringify(added));
  await ended;
  assert.deepEqual(
    openai.requests.map((r) => [r.role, r.selection.effort]),
    [
      ['orchestrator', 'default'],
      ['assistant', 'high'],
      ['reviewer', 'xhigh'],
      ['challenger', 'high'],
    ],
  );
  const closing = openai.requests.at(-2);
  assert.equal(closing?.role, 'reviewer');
  assert.equal(closing?.selection.model, 'second-model');
  assert.match(closing?.systemContext ?? '', /node hand\.mjs \(passed, exit 0\)\n> ok/);
  assert.doesNotMatch(closing?.systemContext ?? '', /node slice\.mjs/);
  const runs = () =>
    (thread.read().thread.checks?.runs ?? []).map((run) => [run.trigger, run.label, run.status]);
  assert.deepEqual(runs(), [
    ['after-write', 'node slice.mjs', 'passed'],
    ['after-write', 'node hand.mjs', 'passed'],
    ['combined', 'node hand.mjs', 'passed'],
  ]);
  const settled = next(
    thread,
    (event) => event.type === 'chat.thread' && !service.accepting(taskId),
  );
  const accepted = act(store, (effects) =>
    service.accept(
      { taskId, branch: 'feat/staged' },
      { name: 'Fixture owner', email: 'owner@example.invalid' },
      effects,
    ),
  );
  assert(accepted.data?.kind === 'acceptance');
  const frozen = accepted.data.current as AcceptanceAttempt;
  assert.deepEqual(
    frozen.requiredChecks.map((check) => check.label),
    ['node accept.mjs', 'node hand.mjs'],
  );
  await settled;
  const read = service.readAcceptance({ taskId });
  assert(read.data?.kind === 'acceptance');
  // A digest over other checks than the ones Accept ran would refuse the attempt as changed.
  assert.equal(read.data.last?.state, 'published', JSON.stringify(read.data.last));
  assert.deepEqual(runs().slice(-2), [
    ['accept', 'node accept.mjs', 'passed'],
    ['accept', 'node hand.mjs', 'passed'],
  ]);
});

test('a crew step on a family whose credits are paused runs on the next family', {
  timeout: 30000,
}, async (t) => {
  const now = createTestClock().now();
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const reply = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
  const adapters = new Map([
    ['openai', createScriptedChatAdapter({ family: 'openai', turns: [reply('Built.')] })],
    ['anthropic', createScriptedChatAdapter({ family: 'anthropic', turns: [] })],
    [
      'google',
      createScriptedChatAdapter({
        family: 'google',
        turns: [reply('Clean.\nFindings: 0'), reply('It holds.\nFindings: 0')],
      }),
    ],
  ] as const);
  const families = [
    creditEntry('openai', 10, false, now),
    creditEntry('anthropic', 0, false, now),
    creditEntry('google', 50, undefined, now),
  ];
  const thread = standalone(t, { adapters, catalog: () => ({ families }) });
  const { store, service, taskId } = thread;
  const crew: ChatCrew = {
    name: 'Full crew',
    members: [
      { role: 'builder', selection: pick('openai') },
      { role: 'reviewer', selection: pick('anthropic') },
      { role: 'challenger', selection: pick('google') },
    ],
  };
  store.transaction(() => service.configure({ taskId, crew, flightMode: 'glide' }));
  const ended = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      /^Crew (finished|stopped)/.test((event.payload as { text: string }).text),
  );
  thread.send('Fix the rounding.', pick('openai'));
  await ended;
  const read = thread.read();
  assert.deepEqual(
    read.turns.map((turn) => [turn.role, turn.selection.family]),
    [
      ['assistant', 'openai'],
      ['reviewer', 'google'],
      ['challenger', 'google'],
    ],
  );
  assert.ok(
    read.messages.some(
      (message) =>
        message.text === 'Continued on Google from Anthropic. Reason: usage limit reached.',
    ),
  );
  assert.equal(adapters.get('anthropic')?.requests.length, 0);
  // The step borrowed a model. The thread keeps its own pick.
  assert.equal(read.thread.selection?.family, 'openai');
});

test('a turn that ends with its allowance used up and credits off says so and the next turn moves', {
  timeout: 30000,
}, async (t) => {
  const now = createTestClock().now();
  const families = [
    creditEntry('openai', 40, false, now),
    creditEntry('google', 50, undefined, now),
  ];
  const adapters = creditAdapters();
  const openai = adapters.get('openai');
  assert.ok(openai);
  // The allowance runs out while the turn runs, and the provider keeps going on credits.
  adapters.set('openai', {
    ...openai,
    startTurn(request, emit) {
      families[0] = creditEntry('openai', 0, false, now);
      return openai.startTurn(request, emit);
    },
  });
  const thread = standalone(t, { adapters, catalog: () => ({ families }) });
  const first = turnReaches(thread, 'done');
  thread.send('Fix the rounding.');
  await first;
  assert.deepEqual(
    thread
      .read()
      .messages.slice(-2)
      .map((message) => message.text),
    [
      'openai answered.',
      'OpenAI reached its included allowance during this turn. Credit spending is off, so the next turn moves to another provider.',
    ],
  );
  const second = turnReaches(thread, 'done');
  thread.send('Then the totals.');
  await second;
  assert.deepEqual(
    thread.read().turns.map((turn) => [turn.state, turn.selection.family]),
    [
      ['done', 'openai'],
      ['done', 'google'],
    ],
  );
});

test('a writing rule switch round trips through its command', { timeout: 30000 }, async (t) => {
  const { controller, command } = await chat(t, []);
  const enabled = async () => {
    const read = await controller.execute(command('ReadWritingRules', {}), 'local-owner');
    assert(read.data?.kind === 'writing-rules');
    return read.data.rules.find((rule) => rule.id === 'search-first')?.enabled;
  };
  assert.equal(await enabled(), true);
  const set = await controller.execute(
    command('SetWritingRule', { ruleId: 'search-first', enabled: false }, 0),
    'local-owner',
  );
  assert.equal(set.outcome, 'applied', set.reason);
  assert.equal(await enabled(), false);
});

test('the credit spending switch is off by default and round trips through its command', {
  timeout: 30000,
}, async (t) => {
  const { controller, command } = await chat(t, []);
  const catalog = async () =>
    (
      (await controller.execute(command('ReadChatCatalog', {}), 'local-owner'))
        .data as ChatCatalogRead
    ).families.map((entry) => [entry.family, entry.creditSpending]);
  const set = (family: string, allowed: boolean) =>
    controller.execute(command('SetCreditSpending', { family, allowed }, 0), 'local-owner');
  assert.deepEqual(await catalog(), [
    ['openai', false],
    ['anthropic', false],
    ['google', undefined],
    ['local', undefined],
    ['xai', false],
  ]);
  assert.equal((await set('openai', true)).outcome, 'applied');
  assert.deepEqual((await catalog()).slice(0, 2), [
    ['openai', true],
    ['anthropic', false],
  ]);
  assert.equal((await set('openai', false)).outcome, 'applied');
  assert.deepEqual((await catalog())[0], ['openai', false]);
  // Google reports no credit state, so it has no switch to set.
  assert.notEqual((await set('google', true)).outcome, 'applied');
});

// Claim: work that moves to a family on its own starts on the model this thread last ran there,
// else on the person's Settings default for that family, else on the client's own default. A
// Settings choice the family no longer lists falls back to the client's default.
test('an automatic handoff starts on the thread or Settings model, never silently on the client default', {
  timeout: 30000,
}, async (t) => {
  const now = createTestClock().now();
  const google = {
    ...creditEntry('google', 50, undefined, now),
    models: [
      {
        model: 'google-model',
        label: 'Flash',
        efforts: ['default', 'high'],
        defaultEffort: 'default',
      },
      {
        model: 'google-argon',
        label: 'Argon',
        efforts: ['default', 'high'],
        defaultEffort: 'high',
      },
    ],
  } as ChatCatalogRead['families'][number];
  const cases = [
    {
      claim: 'the Settings choice wins over the client default',
      chosen: 'google-argon',
      model: 'google-argon',
      effort: 'high',
    },
    {
      claim: 'with no choice the client default runs',
      chosen: null,
      model: 'google-model',
      effort: 'default',
    },
    {
      claim: 'a choice the family dropped falls back',
      chosen: 'google-gone',
      model: 'google-model',
      effort: 'default',
    },
  ];
  for (const row of cases) {
    const thread = standalone(t, {
      adapters: creditAdapters(),
      catalog: () => ({ families: [creditEntry('openai', 0, false, now), google] }),
      familyModel: (family) => (family === 'google' && row.chosen ? { model: row.chosen } : null),
    });
    const done = turnReaches(thread, 'done');
    thread.send('Fix the rounding.', {
      family: 'openai',
      model: 'openai-model',
      effort: 'default',
    });
    await done;
    const [turn] = thread.read().turns;
    assert.deepEqual(
      [turn?.selection.family, turn?.selection.model, turn?.selection.effort],
      ['google', row.model, row.effort],
      row.claim,
    );
  }
  // The model this thread last ran on Google beats the Settings choice.
  const thread = standalone(t, {
    adapters: creditAdapters(),
    catalog: () => ({ families: [creditEntry('openai', 0, false, now), google] }),
    familyModel: () => ({ model: 'google-argon' }),
  });
  const first = turnReaches(thread, 'done');
  thread.send('Look first.', { family: 'google', model: 'google-model', effort: 'high' });
  await first;
  const second = turnReaches(thread, 'done');
  thread.send('Fix the rounding.', { family: 'openai', model: 'openai-model', effort: 'default' });
  await second;
  const last = thread.read().turns.at(-1);
  assert.deepEqual(
    [last?.selection.family, last?.selection.model, last?.selection.effort],
    ['google', 'google-model', 'high'],
    'the thread keeps its own Google model',
  );
});

// Claim: the handoff ranks a family on the model that will run there. A used-up default model must
// not drop a family whose running model has allowance, and a default with room must not keep a
// family whose running model is used up.
test('an automatic handoff ranks each family on the model that will run', {
  timeout: 30000,
}, async (t) => {
  const now = createTestClock().now();
  const window = (windowId: string, percent: number) => ({
    windowId,
    label: windowId,
    percent,
    resetsAt: null,
    observedAt: now,
  });
  const google = (running: number, other: number) =>
    ({
      ...creditEntry('google', 50, undefined, now),
      models: [
        { model: 'google-flash', label: 'Flash', efforts: ['default'], defaultEffort: 'default' },
        { model: 'google-argon', label: 'Argon', efforts: ['default'], defaultEffort: 'default' },
      ],
      defaultModel: 'google-flash',
      remaining: [window('flash-weekly', other), window('argon-weekly', running)],
    }) as ChatCatalogRead['families'][number];
  const cases = [
    {
      claim: 'a used-up default does not drop the running model',
      running: 60,
      other: 0,
      family: 'google',
    },
    {
      claim: 'a default with room does not rescue a used-up running model',
      running: 0,
      other: 60,
      family: 'local',
    },
  ];
  for (const row of cases) {
    const thread = standalone(t, {
      adapters: creditAdapters(),
      catalog: () => ({
        families: [
          creditEntry('openai', 0, false, now),
          google(row.running, row.other),
          familyEntry('local', 10, null, now),
        ],
      }),
      familyModel: () => ({ model: 'google-argon' }),
    });
    const done = turnReaches(thread, 'done');
    thread.send('Fix the rounding.', {
      family: 'openai',
      model: 'openai-model',
      effort: 'default',
    });
    await done;
    assert.equal(thread.read().turns[0]?.selection.family, row.family, row.claim);
  }
});

// Claim: a plan slice passes the credit switch the way a single turn does. A slice whose family is
// out of included allowance with credits off moves to the family a handoff picks, and that family
// never gets a request it would pay for.
test('a plan slice on a family whose credits are paused runs on the next family', {
  timeout: 60000,
}, async (t) => {
  const now = createTestClock().now();
  const pick = (family: ChatFamily): ChatModelSelection => ({
    family,
    model: `${family}-model`,
    effort: 'default',
  });
  const reply = (text: string): ChatScriptStep => ({ kind: 'text', itemId: 'r', chunks: [text] });
  const plan = {
    planId: 'p1',
    goal: 'Add tax to the order total.',
    slices: [
      {
        id: 1,
        title: 'Apply tax',
        brief: 'Use TAX_RATE in orderTotal.',
        files: [],
        depends: [],
        difficulty: 'hard',
        readOnly: false,
        doneWhen: [],
      },
    ],
  };
  const write: ChatScriptStep = {
    kind: 'tool',
    callId: 'w',
    toolKind: 'edit',
    title: 'Write a.txt',
    write: { path: 'a.txt', content: 'taxed\n' },
  };
  const adapters = new Map<ChatFamily, ChatAdapter>([
    [
      'openai',
      createScriptedChatAdapter({
        family: 'openai',
        turns: [[reply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``)]],
      }),
    ],
    ['anthropic', createScriptedChatAdapter({ family: 'anthropic', turns: [] })],
    [
      'google',
      createScriptedChatAdapter({ family: 'google', turns: [[write], textReply('Findings: 0')] }),
    ],
  ]);
  // Anthropic has allowance when the plan is made and runs out before the slice starts.
  const families = [
    creditEntry('openai', 40, false, now),
    creditEntry('anthropic', 50, false, now),
    creditEntry('google', 50, undefined, now),
  ];
  const thread = standalone(t, { adapters, catalog: () => ({ families }) });
  const { store, service, taskId } = thread;
  const crew: ChatCrew = {
    name: 'Plan crew',
    members: [
      { role: 'builder', selection: pick('openai') },
      // The fixer takes the hard slice, and its family has no allowance left.
      { role: 'fixer', selection: pick('anthropic') },
      { role: 'orchestrator', selection: pick('openai') },
    ],
  };
  store.transaction(() => service.configure({ taskId, crew, flightMode: 'balanced' }));
  const proposed = next(
    thread,
    (event) =>
      event.type === 'chat.thread' && (event.payload as ChatThread).plan?.phase === 'proposed',
  );
  const free = settles(thread);
  const ended = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      /^(Crew finished|Plan stopped|Plan paused)/.test((event.payload as { text: string }).text),
  );
  thread.send('Add tax.', pick('openai'));
  await proposed;
  await free;
  assert.equal(thread.read().thread.plan?.slices[0]?.assignment?.family, 'anthropic');
  families[1] = creditEntry('anthropic', 0, false, now);
  assert.equal(
    act(store, (effects) => service.runPlan({ taskId, planId: 'p1' }, effects)).outcome,
    'applied',
  );
  await ended;
  const read = thread.read();
  const anthropic = adapters.get('anthropic') as ReturnType<typeof createScriptedChatAdapter>;
  assert.equal(anthropic.requests.length, 0, 'no paid request');
  assert.deepEqual(
    read.turns.filter((turn) => turn.slice === 1).map((turn) => turn.selection.family),
    ['google'],
  );
  assert.ok(
    read.messages.some(
      (message) =>
        message.text === 'Slice 1 continued on Google from Anthropic. Reason: usage limit reached.',
    ),
  );
});

// Claim: Run tests runs the project's test command in the scratch copy with no model turn, asks
// first unless the thread allows the command, keeps the run with the thread's checks with its
// real exit status and output, writes one result line, and refuses a second start while the first
// runs. The Tests switch stays as it was.
test('run tests runs the test command alone and keeps its real result', {
  timeout: 60000,
}, async (t) => {
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', createScriptedChatAdapter({ family: 'openai', turns: [textReply('Built.')] })],
    ]),
  });
  const { store, service, taskId } = thread;
  const done = turnReaches(thread, 'done');
  thread.send('Build it.');
  const built = await done;
  const scratch = chatScratchDirectory(dirname(thread.root), taskId);
  writeFileSync(
    join(scratch, 'package.json'),
    JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node gate.mjs' } }),
  );
  writeFileSync(
    join(scratch, 'gate.mjs'),
    "import { existsSync } from 'node:fs';\nif (existsSync('ok')) { console.log('8 of 8 passed'); process.exit(0); }\nconsole.log('1 of 8 passed');\nprocess.exitCode = 1;\n",
  );
  store.transaction(() => service.configure({ taskId, checks: { refresh: true } }));
  const tests = thread.read().thread.checks?.items.filter((item) => item.kind === 'test') ?? [];
  assert.equal(tests.length, 1, 'the package.json test script is the test check');
  assert.equal(tests[0]?.enabled, false, 'the Tests switch starts off');
  const turns = thread.read().turns.length;
  const line = (pattern: RegExp) =>
    next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        pattern.test((event.payload as { text?: string }).text ?? ''),
    );

  // The thread asks each time, so the first run waits for the person's answer.
  const failedLine = line(/^Tests failed: /);
  assert.equal(act(store, (fx) => service.runTests({ taskId }, fx)).outcome, 'applied');
  const ask = thread.read().thread.checks?.ask;
  assert.equal(ask?.trigger, 'manual');
  assert.deepEqual(
    ask?.commands.map((command) => command.label),
    tests.map((item) => item.label),
  );
  assert.equal(
    act(store, (fx) => service.runTests({ taskId }, fx)).reason,
    'checks-running',
    'a second start waits while the question is open',
  );
  act(store, (fx) =>
    service.resolvePermission(
      { taskId, turnId: built.id, requestId: ask?.requestId ?? '', choice: 'allow-thread' },
      fx,
    ),
  );
  const failed = await failedLine;
  assert.match(
    (failed.payload as { text: string }).text,
    /\(exit 1\)\. The output is under Checks\.$/,
  );
  const firstRun = thread.read().thread.checks?.runs.at(-1);
  assert.deepEqual(
    [firstRun?.trigger, firstRun?.status, firstRun?.exitCode],
    ['manual', 'failed', 1],
  );
  assert.match(firstRun?.tail ?? '', /1 of 8 passed/);

  // Allowed for the thread now: the next run starts at once and passes.
  writeFileSync(join(scratch, 'ok'), '');
  const passedLine = line(/^Tests passed: /);
  assert.equal(act(store, (fx) => service.runTests({ taskId }, fx)).outcome, 'applied');
  assert.equal(thread.read().thread.checks?.ask, null, 'no question the second time');
  assert.equal(
    act(store, (fx) => service.runTests({ taskId }, fx)).reason,
    'checks-running',
    'no duplicate start',
  );
  const passed = await passedLine;
  assert.match((passed.payload as { text: string }).text, /\(exit 0\)\.$/);
  const secondRun = thread.read().thread.checks?.runs.at(-1);
  assert.deepEqual([secondRun?.status, secondRun?.exitCode], ['passed', 0]);
  assert.match(secondRun?.tail ?? '', /8 of 8 passed/);

  const after = thread.read();
  assert.equal(after.turns.length, turns, 'no model turn ran');
  assert.equal(
    after.thread.checks?.items.find((item) => item.kind === 'test')?.enabled,
    false,
    'the Tests switch is untouched',
  );
});

// Claim (Part 14, U22): with several test commands, the thread line names the command that
// failed and its own exit status, never a later command that passed. Each run keeps its own
// result and output under Checks, one line is written per run, and the guards still hold.
test('run tests names the failing command when a later test command passes', {
  timeout: 60000,
}, async (t) => {
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', createScriptedChatAdapter({ family: 'openai', turns: [textReply('Built.')] })],
    ]),
  });
  const { store, service, taskId } = thread;
  const done = turnReaches(thread, 'done');
  thread.send('Build it.');
  const built = await done;
  // The polyglot fixture of the Part 14 repro, file for file.
  const scratch = chatScratchDirectory(dirname(thread.root), taskId);
  writeFileSync(
    join(scratch, 'package.json'),
    JSON.stringify({
      name: 'p14-polyglot-fixture',
      private: true,
      scripts: { test: 'node gate.mjs' },
    }),
  );
  writeFileSync(
    join(scratch, 'gate.mjs'),
    "console.log('synthetic npm failure');\nprocess.exitCode = 1;\n",
  );
  writeFileSync(join(scratch, 'Makefile'), 'test:\n\t@echo synthetic make success\n');
  store.transaction(() => service.configure({ taskId, checks: { refresh: true } }));
  const tests = thread.read().thread.checks?.items.filter((item) => item.kind === 'test') ?? [];
  assert.deepEqual(
    tests.map((item) => [item.command, item.enabled]),
    [
      ['npm run test', false],
      ['make test', false],
    ],
  );
  const turns = thread.read().turns.length;
  const lines = () =>
    thread
      .read()
      .messages.filter((message) => /^Tests /.test((message as { text?: string }).text ?? ''));
  const failedLine = next(
    thread,
    (event) =>
      event.type === 'conversation.entry' &&
      /^Tests failed: /.test((event.payload as { text?: string }).text ?? ''),
  );
  assert.equal(act(store, (fx) => service.runTests({ taskId }, fx)).outcome, 'applied');
  const ask = thread.read().thread.checks?.ask;
  assert.equal(
    act(store, (fx) => service.runTests({ taskId }, fx)).reason,
    'checks-running',
    'a second start waits while the question is open',
  );
  act(store, (fx) =>
    service.resolvePermission(
      { taskId, turnId: built.id, requestId: ask?.requestId ?? '', choice: 'allow' },
      fx,
    ),
  );
  assert.equal(
    act(store, (fx) => service.runTests({ taskId }, fx)).reason,
    'checks-running',
    'a second start waits while the commands run',
  );
  assert.equal(
    (await failedLine.then((event) => event.payload as { text: string })).text,
    'Tests failed: npm run test (exit 1), 1 of 2 commands failed. The output is under Checks.',
  );
  const runs = thread.read().thread.checks?.runs.slice(-2) ?? [];
  assert.deepEqual(
    runs.map((run) => [run.command, run.trigger, run.status, run.exitCode]),
    [
      ['npm run test', 'manual', 'failed', 1],
      ['make test', 'manual', 'passed', 0],
    ],
  );
  assert.match(runs[0]?.tail ?? '', /synthetic npm failure/);
  assert.match(runs[1]?.tail ?? '', /synthetic make success/);
  assert.equal(lines().length, 1, 'one thread line for the run');
  const after = thread.read();
  assert.equal(after.turns.length, turns, 'no model turn ran');
  assert.deepEqual(
    after.thread.checks?.items.filter((item) => item.kind === 'test').map((item) => item.enabled),
    [false, false],
    'the Tests switches are untouched',
  );
});

// Claim: Run tests says why it cannot start: no test command, or a turn still running.
test('run tests explains when it cannot start', { timeout: 30000 }, async (t) => {
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', createScriptedChatAdapter({ family: 'openai', turns: [textReply('Built.')] })],
    ]),
  });
  const { store, service, taskId } = thread;
  const done = turnReaches(thread, 'done');
  thread.send('Build it.');
  await done;
  store.transaction(() => service.configure({ taskId, checks: { refresh: true } }));
  const refused = act(store, (fx) => service.runTests({ taskId }, fx));
  assert.deepEqual([refused.outcome, refused.reason], ['blocked', 'no-test-command']);
  assert.match(refused.next ?? '', /Add one under Project checks/);
});

test('a limit stop runs again at its recorded reset once usage reads open, and a restart keeps the wait', {
  timeout: 30000,
}, async (t) => {
  const on = resetThread(t);
  await on.stopped;
  const [first] = on.read().turns;
  assert.ok(
    on
      .read()
      .messages.some((message) =>
        message.text.startsWith('Anthropic account 1 reached its usage limit. Resets '),
      ),
  );
  assert.equal(on.schedule(true).outcome, 'applied');
  assert.deepEqual(on.read().thread.startAt, {
    turnId: first.id,
    family: 'anthropic',
    at: on.reading.resetsAt,
  });

  // The controller restarts. The wait is in the thread record, so the new service arms it again.
  const restarted = on.start();
  restarted.recover();
  const timer = on.timers.at(-1);
  assert.equal(timer?.ms, 5 * 3_600_000);

  on.clock.advance(5 * 3_600_000);
  on.reading.percent = 80;
  const done = turnReaches(on, 'done');
  timer?.work();
  const second = await done;
  const thread = on.read(restarted);
  assert.deepEqual(on.refreshed, ['anthropic']);
  assert.equal(thread.thread.startAt, undefined);
  assert.equal(second.selection.family, 'anthropic');
  // The same message ran again. The thread holds it once.
  assert.equal(second.userMessageId, first.userMessageId);
  assert.equal(thread.messages.filter((message) => message.text === 'Fix the rounding.').length, 1);
});

// Claim: a side question runs beside the thread and leaves its waiting start alone. When the
// reset comes, the message the limit stopped runs again.
test('a side question asked while a start waits for the reset leaves the start in place', {
  timeout: 30000,
}, async (t) => {
  const on = resetThread(t, [[{ kind: 'text', itemId: 'side', chunks: ['It rounds half up.'] }]]);
  await on.stopped;
  const [first] = on.read().turns;
  assert.equal(on.schedule(true).outcome, 'applied');
  const answered = turnReaches(on, 'done');
  const asked = act(on.store, (effects) =>
    on.service.ask(
      { taskId: on.taskId, family: 'anthropic', model: 'anthropic-model', question: 'Why?' },
      effects,
    ),
  );
  assert.equal(asked.outcome, 'applied', JSON.stringify(asked));
  assert.equal((await answered).role, 'ask');
  assert.equal(on.read().thread.startAt?.turnId, first.id);

  on.clock.advance(5 * 3_600_000);
  on.reading.percent = 80;
  const rerun = turnReaches(on, 'done');
  on.timers.at(-1)?.work();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    on.read().messages.filter((message) => /start cancelled/.test(message.text)),
    [],
  );
  const second = await rerun;
  assert.equal(second.userMessageId, first.userMessageId);
  assert.equal(on.read().thread.startAt, undefined);
});

// Claim: a usage reading that cannot be had says so once and tries again every 15 minutes, for a
// day at most. It never writes a line per try, and after a day the wait ends with one line.
test('an unreadable usage reading at the reset says so once and gives up after a day', {
  timeout: 30000,
}, async (t) => {
  const on = resetThread(t);
  await on.stopped;
  assert.equal(on.schedule(true).outcome, 'applied');
  on.reading.percent = null;
  on.reading.resetsAt = null;
  on.clock.advance(5 * 3_600_000);
  const fire = async () => {
    on.timers.at(-1)?.work();
    await new Promise((resolve) => setImmediate(resolve));
  };
  // Four tries an hour, for two hours.
  for (let index = 0; index < 8; index++) {
    await fire();
    assert.equal(on.timers.at(-1)?.ms, 15 * 60_000);
    on.clock.advance(15 * 60_000);
  }
  const lines = () =>
    on
      .read()
      .messages.map((message) => message.text)
      .filter((text) => /reopened|could not be read|could not read|start cancelled/.test(text));
  assert.deepEqual(lines(), [
    "Anthropic's usage could not be read. CrewKite reads it again every 15 minutes, for a day at most.",
  ]);
  assert.equal(on.read().thread.startAt?.turnId, on.read().turns[0]?.id);
  on.clock.advance(24 * 3_600_000);
  await fire();
  assert.equal(on.read().thread.startAt, undefined);
  assert.deepEqual(lines().slice(1), [
    "Anthropic start cancelled. CrewKite could not read Anthropic's usage for a day. Send the message again when it can run.",
  ]);
  assert.equal(on.read().turns.length, 1);
});

test('a reset that usage does not confirm starts nothing, and Cancel removes the wait', {
  timeout: 30000,
}, async (t) => {
  const on = resetThread(t);
  await on.stopped;
  on.reading.resetsAt = null;
  const refused = on.schedule(true);
  assert.equal(refused.outcome, 'blocked');
  assert.equal((refused as { reason: string }).reason, 'no-reset-time');

  on.reading.resetsAt = on.inHours(5);
  on.schedule(true);
  // The window reads zero when the time comes, with a later reset. Nothing starts and the wait moves.
  on.clock.advance(5 * 3_600_000);
  on.reading.resetsAt = on.inHours(10);
  on.timers.at(-1)?.work();
  await new Promise((resolve) => setImmediate(resolve));
  const waiting = on.read();
  assert.equal(waiting.turns.length, 1);
  assert.equal(waiting.thread.startAt?.at, on.inHours(10));
  assert.equal(on.timers.at(-1)?.ms, 5 * 3_600_000);

  const armed = on.timers.at(-1);
  on.schedule(false);
  assert.equal(on.read().thread.startAt, undefined);
  assert.equal(armed?.cancelled, true);

  // An API connection assigned while the start waits would bill the message per token. The
  // window opens, and the wait ends with nothing sent.
  assert.equal(on.schedule(true).outcome, 'applied');
  assignConnection(
    on.store,
    on.taskId,
    'thread',
    apiConnection('con_01KA0000000000000000000005', 'anthropic', on.clock.now()),
  );
  on.clock.advance(5 * 3_600_000);
  on.reading.percent = 80;
  on.timers.at(-1)?.work();
  await new Promise((resolve) => setImmediate(resolve));
  const ended = on.read();
  assert.equal(ended.turns.length, 1);
  assert.equal(ended.thread.startAt, undefined);
  assert.match(
    ended.messages.at(-1)?.text ?? '',
    /^Anthropic start cancelled\. .*assigned connection/,
  );
});

// Claim: a subscription limit never moves work onto API billing, even where the thread has a ready
// API connection on the family the ranking puts first. A fixer's limit that moves the thread's own
// pick checks the builder's slot too, since the builder runs there next. A turn that ran on an API
// connection never moves to another connection on its own, and never waits for a reset.
test('a limit never moves work onto an API connection, and a turn on one never moves on its own', {
  timeout: 30000,
}, async (t) => {
  const on = limitThread(t, { autoHandoff: true, resetsAt: null, anthropicHours: 1 });
  const now = createTestClock().now();
  // Anthropic ranks first after OpenAI stops, and this thread uses API billing there.
  assignConnection(
    on.store,
    on.taskId,
    'thread',
    apiConnection('con_01KA0000000000000000000001', 'anthropic', now),
  );
  const moved = turnReaches(on, 'done');
  on.send('Fix the rounding.');
  await moved;
  assert.deepEqual(
    on.read().turns.map((turn) => [turn.state, turn.selection.family, turn.connectionId ?? null]),
    [
      ['failed', 'openai', null],
      ['done', 'google', null],
    ],
  );
  assert.equal(on.adapters.get('anthropic')?.requests.length, 0);

  // A fixer on the thread's own family stops on a limit, so the thread moves. Anthropic ranks
  // first, and only the builder runs there on API billing.
  const fixer = limitThread(t, { autoHandoff: true, resetsAt: null, anthropicHours: 1 });
  assignConnection(
    fixer.store,
    fixer.taskId,
    'builder',
    apiConnection('con_01KA0000000000000000000004', 'anthropic', now),
  );
  const openaiPick = { family: 'openai', model: 'openai-model', effort: 'default' } as const;
  fixer.store.transaction(() =>
    fixer.service.configure({ taskId: fixer.taskId, selection: openaiPick }),
  );
  const fixed = turnReaches(fixer, 'done');
  act(fixer.store, (effects) =>
    fixer.service.sendMessage(
      {
        taskId: fixer.taskId,
        text: 'Fix the review findings.',
        role: 'fixer',
        selection: openaiPick,
        attachments: [],
        files: [],
      },
      effects,
    ),
  );
  await fixed;
  assert.deepEqual(
    fixer.read().turns.map((turn) => [turn.state, turn.selection.family]),
    [
      ['failed', 'openai'],
      ['done', 'google'],
    ],
  );
  assert.equal(fixer.adapters.get('anthropic')?.requests.length, 0);

  // A builder on OpenAI API billing stops on a limit. Google has allowance and handoff is on.
  const limit = chatFailure({ stage: 'stream', kind: 'usage-limit', message: 'Rate limit.' });
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [[{ kind: 'fail', stopReason: 'limit', failure: limit }]],
  });
  const google = createScriptedChatAdapter({
    family: 'google',
    turns: [[{ kind: 'text', itemId: 'r', chunks: ['Not chosen.'] }]],
  });
  const pinned = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', { ...openai, connectionModes: ['api'] }],
      ['google', google],
    ]),
    // OpenAI's own window resets in an hour. It is not the connection's limit.
    catalog: () => ({
      families: [
        familyEntry('openai', 90, new Date(Date.parse(now) + 3_600_000).toISOString(), now),
        familyEntry('google', 80, null, now),
      ],
    }),
  });
  pinned.store.transaction(() =>
    pinned.service.configure({ taskId: pinned.taskId, autoHandoff: true }),
  );
  assignConnection(
    pinned.store,
    pinned.taskId,
    'builder',
    apiConnection('con_01KA0000000000000000000002', 'openai', now),
  );
  const failed = turnReaches(pinned, 'failed');
  pinned.send('Fix the rounding.', { family: 'openai', model: 'openai-model', effort: 'default' });
  await failed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    pinned.read().turns.map((turn) => [turn.state, turn.connectionId]),
    [['failed', 'con_01KA0000000000000000000002']],
  );
  assert.equal(google.requests.length, 0);
  assert.deepEqual(
    pinned.store.transaction(() =>
      pinned.service.configure({ taskId: pinned.taskId, startAtReset: true }),
    ),
    {
      outcome: 'blocked',
      reason: 'assigned-connection',
      next: 'This message ran on an assigned connection, which has no reset time CrewKite reads. Send it again when the connection can run.',
    },
  );
});

// Claim: a turn assigned to an API connection starts only while the mode its client last proved is
// the mode the person chose, and the controller checks again right before the adapter sends. A
// turn running on it stops when the person disconnects or forgets it. An API turn that reported no
// cost counts as unreported, never as free.
test('a turn on an API connection starts only on a proven matching mode, and its cost is never zero', {
  timeout: 30000,
}, async (t) => {
  const now = createTestClock().now();
  const connectionId = 'con_01KA0000000000000000000003';
  const pick = { family: 'openai', model: 'openai-model', effort: 'default' } as const;
  const refused = (message: string) => ({
    outcome: 'blocked',
    reason: 'provider-not-ready',
    next: 'Reconnect it in Settings, or clear its assignment for this thread or role.',
    message,
  });
  const rows: {
    claim: string;
    change: Partial<Connection>;
    modes: BillingMode[];
    message: string;
  }[] = [
    {
      claim: 'the client reported another mode',
      change: { readiness: 'needs-attention', observedMode: 'subscription' },
      modes: ['api'],
      message: 'Sign-in changed. Reconnect this API connection.',
    },
    {
      claim: 'no proof since a restart',
      change: { readiness: 'needs-attention', observedMode: null, observedAt: null },
      modes: ['api'],
      message: 'API billing has not confirmed its billing mode.',
    },
    {
      claim: 'the person disconnected it',
      change: { readiness: 'disconnected', observedMode: null, observedAt: null },
      modes: ['api'],
      message: 'API billing is disconnected.',
    },
    {
      claim: 'the adapter cannot run API billing on its own profile',
      change: {},
      modes: [],
      message: 'Provider API billing is not verified for this client.',
    },
  ];
  for (const row of rows) {
    const adapter = createScriptedChatAdapter({ family: 'openai', turns: [] });
    const thread = standalone(t, {
      adapters: new Map([['openai', { ...adapter, connectionModes: row.modes }]]),
    });
    assignConnection(
      thread.store,
      thread.taskId,
      'thread',
      apiConnection(connectionId, 'openai', now, row.change),
    );
    const result = thread.send('Fix the rounding.', pick);
    const { message, ...answer } = refused(row.message);
    assert.deepEqual(result, answer, row.claim);
    const read = thread.read();
    assert.deepEqual(read.turns, [], row.claim);
    assert.equal(read.messages.at(-1)?.text, `${message} ${answer.next}`, row.claim);
    assert.equal(adapter.requests.length, 0, row.claim);
  }

  // A matching proof starts the turn on the connection, with no credit switch or allowance of
  // the family's own route.
  const adapter = createScriptedChatAdapter({
    family: 'openai',
    turns: [[{ kind: 'text', itemId: 'r', chunks: ['Done.'] }]],
  });
  const thread = standalone(t, {
    adapters: new Map([['openai', { ...adapter, connectionModes: ['api'] as BillingMode[] }]]),
    catalog: () => ({ families: [creditEntry('openai', 50, true, now)] }),
  });
  assignConnection(
    thread.store,
    thread.taskId,
    'thread',
    apiConnection(connectionId, 'openai', now),
  );
  const done = turnReaches(thread, 'done');
  assert.equal(thread.send('Fix the rounding.', pick).outcome, 'applied');
  await done;
  const [request] = adapter.requests as unknown as ChatTurnRequest[];
  assert.deepEqual(request.connection, {
    connectionId,
    billingMode: 'api',
    profileId: 'openai-api',
    proofGeneration: 1,
  });
  assert.equal(request.creditSpending, undefined);
  assert.equal(request.allowanceLeft, null);
  const [turn] = thread.read().turns;
  assert.equal(turn.connectionId, connectionId);
  // The client reported no cost, so the turn stays unreported and the connection's sum says so.
  assert.deepEqual(turn.spend, { reported: null, estimated: null, unreportedTurns: 1 });
  const reader = (store: typeof thread.store) =>
    new Connections({
      store,
      now: () => now,
      id: () => connectionId,
      client: {
        prepare: () => {},
        loginLine: () => 'sign in',
        readMode: async () => undefined,
        signOut: async () => {},
      },
    });
  assert.deepEqual(reader(thread.store).read().spend, [
    { connectionId, spend: { reported: null, estimated: null, unreportedTurns: 1 } },
  ]);

  // Admitted, then disconnected before the adapter was called: the turn fails unsent and cost
  // nothing.
  const unsent = turnReaches(thread, 'failed');
  thread.send('Then the totals.', pick);
  thread.store.transaction(() =>
    thread.store.putConnection(
      apiConnection(connectionId, 'openai', now, {
        readiness: 'disconnected',
        observedMode: null,
        observedAt: null,
      }),
      now,
    ),
  );
  const failed = await unsent;
  assert.equal(failed.failure?.message, 'API billing is disconnected.');
  assert.equal(failed.spend, null);
  assert.equal(adapter.requests.length, 1);

  // A turn already running on the connection stops when the person disconnects or forgets it.
  const waiting = createScriptedChatAdapter({ family: 'openai', turns: [[{ kind: 'wait' }]] });
  const running = standalone(t, {
    adapters: new Map([['openai', { ...waiting, connectionModes: ['api'] as BillingMode[] }]]),
  });
  assignConnection(
    running.store,
    running.taskId,
    'thread',
    apiConnection(connectionId, 'openai', now),
  );
  const started = next(
    running,
    (event) =>
      event.type === 'agent.event' && (event.payload as AgentEvent).type === 'turn.started',
  );
  running.send('Fix the rounding.', pick);
  await started;
  // A turn in flight has not reported yet. It is pending, so the connection's sum leaves it out.
  assert.deepEqual(reader(running.store).read().spend, []);
  const stopped = turnReaches(running, 'stopped');
  running.service.stopConnectionTurns(connectionId);
  const ended = await stopped;
  assert.equal(ended.stopCause, 'person');
  assert.deepEqual(ended.spend, { reported: null, estimated: null, unreportedTurns: 1 });
  // A stopped turn still lands in the ledger budgets read, as unreported.
  assert.deepEqual(
    running.store.apiSpendBetween('2000-01-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z'),
    [{ turnId: ended.id, connectionId, endedAt: ended.endedAt, spend: ended.spend }],
  );
  assert.equal(
    running.read().messages.at(-1)?.text,
    'Stopped: you disconnected or forgot the connection this turn ran on.',
  );
});

// Claim: once an API connection has spent its monthly budget, the next turn there is refused before
// the adapter hears of it, with the budget as the reason. A turn already running when the budget
// is crossed or lowered finishes, and its reported cost counts. A queued message the budget
// refused pauses the queue, so it never starts later without the person's Send now.
test('a turn on an API connection at its budget is refused unsent, and a running one finishes', {
  timeout: 30000,
}, async (t) => {
  const now = createTestClock().now();
  const connectionId = 'con_01KA0000000000000000000003';
  const pick = { family: 'openai', model: 'openai-model', effort: 'default' } as const;
  const usd = (dollars: number) => ({ amountMicros: dollars * 1_000_000, currency: 'USD' });
  const scripted = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      [
        { kind: 'permission', requestId: 'edit-1', question: 'Edit net.mjs?' },
        { kind: 'text', itemId: 'r', chunks: ['Done.'] },
      ],
    ],
  });
  const spent: { taskId: string; line: string }[] = [];
  // The client reports $20 for every turn it runs.
  const adapter: ChatAdapter = {
    ...scripted,
    connectionModes: ['api'],
    startTurn: (request, emit) => {
      const handle = scripted.startTurn(request as unknown as ScriptedChatRequest, emit);
      return {
        ...handle,
        result: handle.result.then((result) => ({
          ...result,
          spend: { reported: usd(20), estimated: null, unreportedTurns: 0 },
        })),
      };
    },
  };
  const thread = standalone(t, {
    adapters: new Map([['openai', adapter]]),
    timeZone: 'UTC',
    budgetSpent: (event) => spent.push(event),
  });
  assignConnection(
    thread.store,
    thread.taskId,
    'thread',
    apiConnection(connectionId, 'openai', now),
  );
  thread.store.transaction(() =>
    thread.store.setApiBudget(connectionId, usd(50).amountMicros, now),
  );
  const parked = turnReaches(thread, 'waiting-permission');
  assert.equal(thread.send('Fix the rounding.', pick).outcome, 'applied');
  const running = await parked;
  assert.equal(thread.send('Then the totals.', pick).outcome, 'applied');

  // While it waits, the budget drops under what the month already spent. Nothing stops it.
  thread.store.transaction(() =>
    thread.store.setApiBudget(connectionId, usd(10).amountMicros, now),
  );
  const done = turnReaches(thread, 'done');
  const paused = next(
    thread,
    (event) => event.type === 'chat.thread' && (event.payload as ChatThread).queuePaused === true,
  );
  act(thread.store, (effects) =>
    thread.service.resolvePermission(
      { taskId: thread.taskId, turnId: running.id, requestId: 'edit-1', choice: 'allow-once' },
      effects,
    ),
  );
  const ended = await done;
  await paused;
  assert.deepEqual(ended.spend, { reported: usd(20), estimated: null, unreportedTurns: 0 });
  assert.equal(thread.read().thread.queued.length, 1);
  assert.deepEqual(
    thread.store.apiSpendBetween('2000-01-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z'),
    [{ turnId: running.id, connectionId, endedAt: ended.endedAt, spend: ended.spend }],
  );

  // A new send is refused before anything reaches the client too, and the thread says why.
  const choices = 'Raise budget, wait for next month or choose a provider by hand.';
  assert.deepEqual(thread.send('And the rounding.', pick), {
    outcome: 'blocked',
    reason: 'budget-reached',
    next: choices,
  });
  assert.equal(scripted.requests.length, 1);
  assert.equal(thread.read().turns.length, 1);
  const line = 'API billing reached its monthly budget of $10, with $20.00 spent this month.';
  assert.equal(thread.read().messages.at(-1)?.text, `${line} ${choices}`);
  // The queued message was work that stopped. The send the person made was answered on the spot.
  assert.deepEqual(spent, [{ taskId: thread.taskId, line }]);
});

// Claim: a plan slice a budget holds stops the plan with a line that names the budget, from the
// service that proposed the plan and from one started after a restart. The budget as it stands
// says why, so nothing the first service held in memory is needed (ADR 0076).
test('a budget-held slice stops its plan naming the budget, before and after a restart', {
  timeout: 30000,
}, async (t) => {
  const plan = {
    planId: 'p1',
    goal: 'One part.',
    slices: [
      {
        id: 1,
        title: 'Part 1',
        brief: 'Do it.',
        files: [],
        depends: [],
        difficulty: 'medium',
        readOnly: false,
        doneWhen: [],
      },
    ],
  };
  const reply = textReply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``);
  const stops: (string | undefined)[] = [];
  const spent: string[] = [];
  for (const restarts of [false, true]) {
    const now = createTestClock().now();
    const connectionId = 'con_01KA0000000000000000000003';
    const openai = createScriptedChatAdapter({ family: 'openai', turns: [] });
    const thread = standalone(t, {
      adapters: new Map<ChatFamily, ChatAdapter>([
        ['openai', { ...openai, connectionModes: ['api'] }],
        ['anthropic', createScriptedChatAdapter({ family: 'anthropic', turns: [reply] })],
      ]),
      catalog: () => ({
        families: [familyEntry('openai', 80, null, now), familyEntry('anthropic', 80, null, now)],
      }),
      timeZone: 'UTC',
      budgetSpent: ({ line }) => spent.push(line),
    });
    const { store, service, taskId } = thread;
    assignConnection(store, taskId, 'builder', apiConnection(connectionId, 'openai', now));
    store.transaction(() => {
      store.setApiBudget(connectionId, 10_000_000, now);
      store.putApiSpend('trn_spent', connectionId, now, {
        reported: { amountMicros: 20_000_000, currency: 'USD' },
        estimated: null,
        unreportedTurns: 0,
      });
      service.configure({
        taskId,
        flightMode: 'balanced',
        crew: {
          name: 'Plan crew',
          members: [
            { role: 'builder', selection: pick('openai') },
            { role: 'orchestrator', selection: pick('anthropic') },
          ],
        },
      });
    });
    const proposed = next(
      thread,
      (event) =>
        event.type === 'chat.thread' && (event.payload as ChatThread).plan?.phase === 'proposed',
    );
    assert.equal(thread.send('Do the part.', pick('anthropic')).outcome, 'applied');
    await proposed;
    t.after(() => service.close());
    const running = restarts ? thread.start() : service;
    if (restarts) running.recover();
    assert.equal(
      act(store, (effects) => running.runPlan({ taskId, planId: 'p1' }, effects)).outcome,
      'applied',
    );
    stops.push(thread.read(running).messages.at(-1)?.text);
  }
  const stop =
    "Plan stopped: slice 1 is held, since OpenAI's API connection reached its monthly budget. Raise budget, wait for next month or choose a provider by hand.";
  assert.deepEqual(stops, [stop, stop]);
  const line = "OpenAI's API connection reached its monthly budget.";
  assert.deepEqual(spent, [line, line]);
});
