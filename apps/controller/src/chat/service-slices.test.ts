import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { AcceptanceAttempt, ChatThreadRead } from '@crewkite/contracts';
import type { ChatScriptStep } from '@crewkite/testkit/chat-adapter';
import { chatFailure } from './adapter.ts';
import {
  acceptCopy,
  act,
  lanePlan,
  pick,
  released,
  textReply,
  turnReaches,
  writes,
} from './service-test-support.ts';

test('a plan stops after one retry when the final review still has no count', {
  timeout: 30000,
}, async (t) => {
  const plan = await lanePlan(t, {
    slices: 1,
    gate: () => '',
    openai: [writes('a.txt', 'one'), textReply('Looks fine.'), textReply('Findings: unknown')],
  });
  await plan.until((read) => read.thread.plan?.phase === 'stopped');
  const read = plan.read();
  assert.deepEqual(
    read.turns.flatMap((turn) => turn.step ?? []),
    ['final-review', 'final-review'],
  );
  assert.match(read.thread.crewChain?.reason ?? '', /did not state its findings/);
});

test('a closing fix runs the merge gate once and a failure stops the plan with its output', {
  timeout: 30000,
}, async (t) => {
  const plan = await lanePlan(t, {
    slices: 1,
    request: 'Fix a.txt only. Leave tests unchanged. Do not commit.',
    gate: () =>
      "if (readFileSync('a.txt', 'utf8') === 'broken') { console.log('total is missing'); process.exitCode = 1; }",
    openai: [
      writes('a.txt', 'one'),
      textReply('The total omits tax.'),
      textReply('Findings: 1'),
      writes('a.txt', 'broken'),
    ],
  });
  await plan.until((read) => read.thread.plan?.phase === 'stopped');
  const read = plan.read();
  assert.deepEqual(
    read.turns.flatMap((turn) => turn.step ?? []),
    ['final-review', 'final-review', 'closing-fix'],
  );
  assert.match(plan.openai.requests.at(-2)?.prompt ?? '', /Return only the missing Findings: N/);
  const repair = plan.openai.requests.at(-1)?.prompt ?? '';
  assert.match(
    repair,
    /Person \[instruction\]:\nFix a\.txt only\. Leave tests unchanged\. Do not commit\.$/,
  );
  assert.match(repair, /The total omits tax/);
  assert.match(repair, /Leave conflicting findings alone/);
  assert.equal(plan.local.requests.length, 0);
  assert.deepEqual(
    plan.runs().map(([trigger, status]) => [trigger, status]),
    [
      ['after-write', 'passed'],
      ['combined', 'passed'],
      ['combined', 'failed'],
    ],
  );
  assert.match(read.messages.at(-1)?.text ?? '', /total is missing/);
});

test("one yes to a project's own settings covers the slices of its thread", {
  timeout: 30000,
}, async (t) => {
  const plan = await lanePlan(t, {
    slices: 2,
    after: true,
    settings: '[mcp_servers.notes]\ncommand = "node"\n',
    gate: () => '',
    openai: [writes('a.txt', 'one')],
    local: [writes('b.txt', 'two'), textReply('Findings: 0')],
  });
  await plan.ended;
  // The first message, the plan and slice 1. A turn that only reads has no use for them.
  const own = ['.codex/config.toml'];
  assert.deepEqual(
    plan.openai.requests.map((request) => request.projectFiles),
    [own, undefined, own],
  );
});

// Claim: each merge runs the checks on the thread copy, so two slices that pass alone and break
// together are caught at the second merge. The plan stops there with the slice named, and the
// slice shows failed on its builder turn, where Retry runs it again. Each run names the slice it
// checked. A plan that stops in the same step that merged runs no check after that merge.
test('the checks after a merge catch a break each slice passed alone and stop the plan naming the slice', {
  timeout: 60000,
}, async (t) => {
  await t.test('two slices that clash', { timeout: 30000 }, async (t) => {
    const plan = await lanePlan(t, {
      slices: 2,
      gate: () =>
        "if (existsSync('a.txt') && existsSync('b.txt')) {\nconsole.log('a.txt and b.txt clash');\nprocess.exitCode = 1;\n}",
      openai: [writes('a.txt', 'one\n')],
      local: [writes('b.txt', 'two\n')],
    });
    assert.equal(
      await plan.ended,
      'Plan stopped after slice 2 merged: node gate.mjs failed. Run slice 2 again from the plan card.',
    );
    const read = plan.read();
    assert.deepEqual(
      [read.thread.plan?.phase, ...(read.thread.plan?.slices.map((slice) => slice.status) ?? [])],
      ['stopped', 'done', 'failed'],
    );
    const built = read.turns.find((turn) => turn.slice === 2 && turn.role === 'assistant');
    assert.equal(read.thread.plan?.slices[1].turnId, built?.id);
    const runs = plan.runs();
    assert.deepEqual(
      runs.filter(([trigger]) => trigger === 'after-write').map(([, status]) => status),
      ['passed', 'passed'],
    );
    assert.deepEqual(
      runs.filter(([trigger]) => trigger === 'combined'),
      [
        ['combined', 'passed', plan.tiny(plan.scratch)],
        ['combined', 'failed', plan.tiny(plan.scratch)],
      ],
    );
    // A lane's runs name its slice, and so do the runs after that slice merged.
    assert.deepEqual(
      (read.thread.checks?.runs ?? []).map((run) => `${run.trigger} ${run.slice}`).sort(),
      ['after-write 1', 'after-write 2', 'combined 1', 'combined 2'],
    );
    // Each lane's own pass lands when that lane finishes, so only the merges are in a fixed order.
    const merges = plan.lines().filter((line) => !line.startsWith('Checks passed in slice'));
    assert.deepEqual(merges, [
      'Slice 1 finished: 1 file merged.',
      'Checks passed after slice 1 merged: node gate.mjs.',
      'Slice 2 finished: 1 file merged.',
      'Plan stopped after slice 2 merged: node gate.mjs failed. Run slice 2 again from the plan card.',
    ]);
    assert.match(read.thread.checks?.runs.at(-1)?.tail ?? '', /a\.txt and b\.txt clash$/);
  });
  await t.test('a plan that stops in the step that merged', { timeout: 30000 }, async (t) => {
    // Slice 2 waits for slice 1 and its provider is not connected, so the step that merges
    // slice 1 also stops the plan when slice 2 cannot start.
    const plan = await lanePlan(t, {
      slices: 2,
      after: true,
      unplugged: true,
      gate: () => '',
      openai: [writes('a.txt', 'one\n')],
    });
    assert.equal(
      await plan.ended,
      'Plan stopped: slice 2 could not start. Connect this provider in Settings or pick another.',
    );
    // A merge check would have started its run within this turn of the event loop.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(plan.runs(), [['after-write', 'passed', plan.tiny(plan.copy(1))]]);
    const read = plan.read();
    assert.deepEqual(
      [read.thread.plan?.phase, ...(read.thread.plan?.slices.map((slice) => slice.status) ?? [])],
      ['stopped', 'done', 'failed'],
    );
    assert.equal(readFileSync(join(plan.scratch, 'a.txt'), 'utf8'), 'one\n');
  });
});

// Claim: a writing slice merges only when every check it declared passed on its final state in a
// run the controller started (ADR 0066). A gate whose commands the person did not allow leaves the
// check not run, and a switch to Manual during the build leaves no gate to run it, so the slice
// stops and nothing of it reaches the thread copy. A plan stopped by the switch to Manual ends as
// stopped, and Run then refuses in Manual before any turn starts. A plan stored before slices
// declared checks runs as plans did before, on a project with a check on. A plan made in Manual
// that declared none runs in Manual, and Glide refuses it and names the switch.
test('a slice whose declared check did not pass is not merged', { timeout: 90000 }, async (t) => {
  type Plan = Awaited<ReturnType<typeof lanePlan>>;
  const park: ChatScriptStep = { kind: 'permission', requestId: 'park', question: 'Go on?' };
  const run = (plan: Plan, sliceId?: number) =>
    act(plan.store, (effects) =>
      plan.service.runPlan(
        { taskId: plan.taskId, planId: 'p1', ...(sliceId ? { sliceId } : {}) },
        effects,
      ),
    );
  const declared = (status: string) => [{ checkId: 'custom:1', label: 'node gate.mjs', status }];
  const rows: {
    name: string;
    openai: ChatScriptStep[][];
    policy?: 'allow-edits';
    late?: 'before-rule' | 'manual';
    acts: (plan: Plan) => Promise<void>;
    ended: string;
    card: [string, string, unknown];
    merged: boolean;
    after?: (plan: Plan) => void;
  }[] = [
    {
      name: 'a gate the person did not allow',
      openai: [writes('a.txt', 'one\n')],
      policy: 'allow-edits',
      acts: (plan) => plan.answerNext('deny'),
      ended:
        'Plan stopped at slice 1: its done-when check did not pass: node gate.mjs did not run. Run slice 1 again from the plan card.',
      card: ['stopped', 'failed', declared('not-run')],
      merged: false,
      // The brief names a custom check by its ID and number, and never by its command.
      after: (plan) => {
        const brief = plan.openai.requests[1]?.systemContext ?? '';
        assert.match(
          brief,
          /The checks switched on, by id and name: custom:1 \(custom check 1\)\./,
        );
        assert.doesNotMatch(brief, /node gate\.mjs/);
      },
    },
    {
      name: 'a switch to Manual before the build ends',
      openai: [[park, ...writes('a.txt', 'one\n')]],
      policy: 'allow-edits',
      acts: async (plan) => {
        // Allow edits answers the ask as it is raised. The switch lands while the build runs.
        await plan.until((read) => read.turns.some((turn) => turn.state === 'waiting-permission'));
        plan.store.transaction(() =>
          plan.service.configure({ taskId: plan.taskId, flightMode: 'manual' }),
        );
      },
      // The slice stops after its build, before any review or merge.
      ended:
        'Plan stopped at slice 1: its done-when check did not pass: node gate.mjs did not run. Manual runs no checks after a turn. Switch to Balanced or Glide and run slice 1 again from the plan card.',
      card: ['stopped', 'failed', declared('pending')],
      merged: false,
      after: (plan) => {
        // The person's switch stopped it. Nothing failed on its own.
        assert.deepEqual(plan.outcomes, ['stopped']);
        const again = run(plan, 1);
        assert.deepEqual(
          [again.reason, again.next],
          [
            'done-when-manual',
            'Slice 1 declares checks that must pass before it merges, and Manual runs no checks after a turn. Switch the flight mode to Balanced or Glide, then run it.',
          ],
        );
      },
    },
    {
      // A card stored before the rule has no lists, and Glide runs it with no gate on them.
      name: 'a plan stored before slices declared checks',
      openai: [writes('a.txt', 'one\n'), textReply('Findings: 0')],
      late: 'before-rule',
      acts: async (plan) => {
        assert.equal(run(plan).outcome, 'applied');
      },
      ended:
        'Crew finished: 1 slice, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0. Checks: node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
      card: ['finished', 'done', undefined],
      merged: true,
    },
    {
      // The orchestrator planned again in Manual, where its brief asks for no checks, and left
      // the list out. Glide refuses that plan, and Manual runs it.
      name: 'a plan made in Manual with no checks',
      openai: [writes('a.txt', 'one\n')],
      late: 'manual',
      acts: async (plan) => {
        const brief = plan.openai.requests[2]?.systemContext ?? '';
        assert.match(brief, /- doneWhen: leave it empty on every slice\./);
        assert.deepEqual(plan.read().thread.plan?.slices[0]?.doneWhen, []);
        plan.store.transaction(() =>
          plan.service.configure({ taskId: plan.taskId, flightMode: 'glide' }),
        );
        const refused = run(plan);
        assert.deepEqual(
          [refused.reason, refused.next],
          [
            'done-when-changed',
            'Slice 1 was planned in Manual, so it names no check that must pass before it merges, and Glide runs one after each turn. Switch back to Manual, or send the request again for a new plan.',
          ],
        );
        plan.store.transaction(() =>
          plan.service.configure({ taskId: plan.taskId, flightMode: 'manual' }),
        );
        assert.equal(run(plan, 1).outcome, 'applied');
      },
      ended: 'Crew finished: 1 slice, 0 reviews, 0 fixes, no checks ran.',
      card: ['finished', 'done', []],
      merged: true,
    },
  ];
  for (const row of rows)
    await t.test(row.name, { timeout: 30000 }, async (t) => {
      const plan = await lanePlan(t, {
        slices: 1,
        gate: () => '',
        openai: row.openai,
        ...(row.policy ? { policy: row.policy } : {}),
        ...(row.late ? { late: row.late } : {}),
      });
      await row.acts(plan);
      assert.equal(await plan.ended, row.ended);
      const card = plan.read().thread.plan;
      assert.deepEqual([card?.phase, card?.slices[0]?.status, card?.slices[0]?.doneWhen], row.card);
      assert.equal(existsSync(join(plan.scratch, 'a.txt')), row.merged);
      row.after?.(plan);
    });
});

// Claim: Accept publishes nothing while a slice's merged work has a declared check that did not
// pass on what merged (ADR 0066). After a resolve turn the merge is the slice's final state, so a
// check there that the person denied, that passed while it was switched off, or that a restart cut
// short leaves the slice failed and Accept refused. A later lane of that slice that passes its gate
// and does not merge changes nothing Accept reads. A clean merge whose checks fail holds Accept,
// even when a setting changed while they ran. A merge whose checks pass, or a discard of the files
// the slice changed, lifts the refusal. A resolve turn that fails after it wrote leaves its writes
// as the plan's own, so Run plan builds on them and Accept then goes through. Once a new plan takes
// the card, those writes still hold Accept, and the refusal names the earlier plan.
test('Accept refuses an unrun declared check', { timeout: 240000 }, async (t) => {
  type Plan = Awaited<ReturnType<typeof lanePlan>>;
  /**
   * A gate body that waits on the thread copy, when `when` holds there, until the row releases
   * it, then runs `then`. The row changes a setting meanwhile, so the result is held.
   */
  const holds =
    (when: string, then = '') =>
    (home: string) =>
      [`if (!process.cwd().includes('slices') && ${when}) {`, released(home, 15), then, '}'].join(
        '\n',
      );
  /** Wait for the checks on the thread copy to start, change a setting, then let them end. */
  const meanwhile = async (plan: Plan, change: Parameters<Plan['service']['configure']>[0]) => {
    await plan.until(
      (read) =>
        !!read.thread.checks?.runs.some(
          (run) => run.status === 'running' && run.trigger === 'combined',
        ),
    );
    const changed = plan.store.transaction(() => plan.service.configure(change));
    assert.equal(changed.outcome, 'applied');
    writeFileSync(join(dirname(plan.root), 'release'), '');
  };
  const resolveWrote =
    "Slice 2's resolve turn wrote net.mjs into the thread copy, and its done-when check did not run on it. Run slice 2 again, or discard that file.";
  const changedWhile =
    'Plan stopped after slice 2 merged: the checks or their permissions changed while they ran';
  const resolveFails: ChatScriptStep = {
    kind: 'fail',
    stopReason: 'error',
    failure: chatFailure({ stage: 'stream', kind: 'internal', message: 'Broke.' }),
  };
  const unrun =
    'Plan stopped after slice 2 merged: its done-when check did not pass: node gate.mjs did not run on what merged. Run slice 2 again from the plan card.';
  const held = (checks: string, files: string) =>
    `Slice 2 merged, and its done-when check did not pass: node gate.mjs ${checks} on what merged. Nothing was published. Run slice 2 again from the plan card, or discard the files it changed: ${files}.`;
  const accept = (plan: Plan, on = plan.service) =>
    act(plan.store, (effects) =>
      on.accept(
        { taskId: plan.taskId, branch: 'feat/unverified' },
        { name: 'Fixture owner', email: 'owner@example.invalid' },
        effects,
      ),
    );
  /** Accept goes ahead: its own check asks once under Allow edits, and the branch is written. */
  const publishes = async (plan: Plan) => {
    const started = accept(plan);
    assert.equal(started.outcome, 'applied', JSON.stringify(started));
    const accepting = () => plan.service.accepting(plan.taskId);
    await plan.until((read) => !!read.thread.checks?.ask || !accepting());
    if (plan.read().thread.checks?.ask) assert.equal(plan.answer('allow'), 'applied');
    await plan.until(() => !accepting());
    const read = plan.service.readAcceptance({ taskId: plan.taskId });
    assert(read.data?.kind === 'acceptance');
    assert.equal(read.data.last?.state, 'published', JSON.stringify(read.data.last));
  };
  /** Run slice 2 again from the card, answer its gate, and return the line the run ends on. */
  const runAgain = async (plan: Plan, merges: boolean, before?: () => void) => {
    const ended = plan.closing();
    const again = act(plan.store, (effects) =>
      plan.service.runPlan({ taskId: plan.taskId, planId: 'p1', sliceId: 2 }, effects),
    );
    assert.equal(again.outcome, 'applied', JSON.stringify(again));
    await plan.answerNext('allow', before);
    if (merges) await plan.answerNext('allow');
    return ended;
  };
  const rows: {
    name: string;
    gate?: (home: string) => string;
    resolve?: ChatScriptStep[];
    next?: ChatScriptStep[][];
    acts: (plan: Plan) => Promise<void>;
  }[] = [
    {
      name: 'a later lane that passes and does not merge, until a discard',
      acts: async (plan) => {
        await plan.answerNext('deny');
        assert.equal(await plan.ended, unrun);
        assert.equal(accept(plan).next, held('did not run', 'net.mjs'));
        // The person edits the thread copy while the new gate waits, so the merge refuses.
        const edit = () => writeFileSync(join(plan.scratch, 'notes.txt'), 'mine\n');
        assert.match(await runAgain(plan, false, edit), /the thread copy changed outside the plan/);
        assert.equal(accept(plan).next, held('did not run', 'net.mjs'));
        // Discarding the file the slice merged lifts the refusal for good.
        const discarded = act(plan.store, () =>
          plan.service.discardChange({ taskId: plan.taskId, path: 'net.mjs' }),
        );
        assert.equal(discarded.outcome, 'applied', JSON.stringify(discarded));
        await publishes(plan);
      },
    },
    {
      name: 'a later lane whose merge passes',
      acts: async (plan) => {
        await plan.answerNext('deny');
        assert.equal(await plan.ended, unrun);
        assert.equal(accept(plan).next, held('did not run', 'net.mjs'));
        assert.match(await runAgain(plan, true), /^Crew finished/);
        await publishes(plan);
      },
    },
    {
      name: 'a later lane whose checks fail on what merged',
      // The check fails on the thread copy once slice 2's second lane merged c.txt into it.
      gate: () =>
        "if (existsSync('c.txt') && !process.cwd().includes('slices')) {\nconsole.log('c.txt breaks the thread copy');\nprocess.exitCode = 1;\n}",
      acts: async (plan) => {
        await plan.answerNext('deny');
        assert.equal(await plan.ended, unrun);
        assert.equal(
          await runAgain(plan, true),
          'Plan stopped after slice 2 merged: node gate.mjs failed. Run slice 2 again from the plan card.',
        );
        assert.equal(accept(plan).next, held('failed', 'c.txt'));
      },
    },
    {
      // The same failure, while a flight mode change holds the result. The failure still stands.
      name: 'a later lane whose checks fail on what merged while a setting changes',
      gate: holds(
        "existsSync('c.txt')",
        "console.log('c.txt breaks the thread copy');\nprocess.exitCode = 1;",
      ),
      acts: async (plan) => {
        await plan.answerNext('deny');
        assert.equal(await plan.ended, unrun);
        const line = runAgain(plan, true);
        await meanwhile(plan, { taskId: plan.taskId, flightMode: 'balanced' });
        assert.equal(await line, `${changedWhile}, and node gate.mjs failed.`);
        assert.equal(accept(plan).next, held('failed', 'c.txt'));
      },
    },
    {
      // The check passes on what the resolve turn merged, but it was switched off while it ran,
      // so that pass verifies nothing.
      name: 'a declared check switched off while it runs on what the resolve turn merged',
      gate: holds("existsSync('net.mjs') && readFileSync('net.mjs', 'utf8') === 'one\\ntwo\\n'"),
      acts: async (plan) => {
        await plan.answerNext('allow');
        await meanwhile(plan, {
          taskId: plan.taskId,
          checks: { switch: { id: 'custom:1', enabled: false } },
        });
        assert.equal(await plan.ended, `${changedWhile}.`);
        assert.equal(plan.read().thread.plan?.slices[1]?.status, 'failed');
        assert.equal(accept(plan).next, held('did not run', 'net.mjs'));
        // Run refuses while the check the slice declared stays off.
        const again = act(plan.store, (effects) =>
          plan.service.runPlan({ taskId: plan.taskId, planId: 'p1', sliceId: 2 }, effects),
        );
        assert.deepEqual(
          [again.reason, again.next],
          [
            'done-when-changed',
            'Slice 2 must pass node gate.mjs before it merges, and that check is switched off now. Switch it on, or send the request again for a new plan.',
          ],
        );
      },
    },
    {
      // What the resolve turn wrote holds Accept, with the declared check switched off too, since
      // no check passed on it. Its edits are the plan's own, so Run plan builds slice 2 on them.
      name: 'a resolve turn that fails after it wrote',
      resolve: [...writes('net.mjs', 'one\ntwo\n'), resolveFails],
      acts: async (plan) => {
        assert.equal(await plan.ended, 'Plan stopped: the orchestrator could not resolve slice 2.');
        const check = (enabled: boolean) =>
          plan.store.transaction(() =>
            plan.service.configure({
              taskId: plan.taskId,
              checks: { switch: { id: 'custom:1', enabled } },
            }),
          );
        assert.equal(check(false).outcome, 'applied');
        assert.equal(accept(plan).next, resolveWrote);
        assert.equal(check(true).outcome, 'applied');
        const ended = plan.closing();
        const again = act(plan.store, (effects) =>
          plan.service.runPlan({ taskId: plan.taskId, planId: 'p1' }, effects),
        );
        assert.equal(again.outcome, 'applied', JSON.stringify(again));
        await plan.answerNext('allow');
        await plan.answerNext('allow');
        assert.match(await ended, /^Crew finished/);
        assert.equal(readFileSync(join(plan.scratch, 'c.txt'), 'utf8'), 'three\n');
        await publishes(plan);
      },
    },
    {
      // A new plan takes the card. What the earlier plan's resolve turn wrote still holds Accept,
      // and only a discard settles it, since no Run of that plan is left.
      name: 'a resolve turn of an earlier plan that wrote',
      resolve: [...writes('net.mjs', 'one\ntwo\n'), resolveFails],
      next: [
        textReply(
          `\`\`\`json plan\n${JSON.stringify({
            planId: 'p2',
            goal: 'Read it again.',
            slices: [
              {
                id: 1,
                title: 'Read',
                brief: 'Read the cart.',
                files: [],
                depends: [],
                difficulty: 'medium',
                readOnly: true,
              },
            ],
          })}\n\`\`\``,
        ),
      ],
      acts: async (plan) => {
        assert.equal(await plan.ended, 'Plan stopped: the orchestrator could not resolve slice 2.');
        await plan.until((read) => !read.thread.activeTurnId);
        // Balanced sends the message to the orchestrator, and its plan waits for Run plan.
        plan.store.transaction(() =>
          plan.service.configure({ taskId: plan.taskId, flightMode: 'balanced' }),
        );
        const proposed = plan.until((read) => read.thread.plan?.planId === 'p2');
        assert.equal(plan.send('Read the cart again.', pick('openai')).outcome, 'applied');
        await proposed;
        assert.equal(
          accept(plan).next,
          'A resolve turn of slice 2 of an earlier plan wrote net.mjs into the thread copy, and its done-when check did not run on it. Discard that file.',
        );
      },
    },
    {
      name: 'a restart while the checks after the resolve turn wait',
      acts: async (plan) => {
        await plan.until((read) => !!read.thread.checks?.ask);
        const restarted = plan.start();
        t.after(() => restarted.close());
        restarted.recover();
        const read = plan.read(restarted);
        assert.equal(read.messages.at(-1)?.text, 'Plan stopped: restarted.');
        assert.deepEqual(
          [
            read.thread.plan?.phase,
            ...(read.thread.plan?.slices.map((slice) => slice.status) ?? []),
          ],
          ['stopped', 'done', 'failed'],
        );
        assert.equal(accept(plan, restarted).next, held('did not run', 'net.mjs'));
      },
    },
  ];
  for (const row of rows)
    await t.test(row.name, { timeout: 45000 }, async (t) => {
      const plan = await lanePlan(t, {
        slices: 2,
        policy: 'allow-edits',
        gate: row.gate ?? (() => ''),
        openai: [
          writes('net.mjs', 'one\n'),
          row.resolve ?? writes('net.mjs', 'one\ntwo\n'),
          ...(row.next ?? []),
        ],
        local: [writes('net.mjs', 'two\n'), writes('c.txt', 'three\n'), textReply('Findings: 0')],
      });
      t.after(() => plan.service.close());
      // Both gates and the checks after slice 1 merged pass. The row takes it from the resolve.
      for (let ask = 0; ask < 3; ask += 1) await plan.answerNext('allow');
      await row.acts(plan);
    });
});

// Claim: a stop while a resolve turn is open keeps what it wrote as the plan's own (ADR 0066).
// Slice 3 waited to merge behind slice 2's resolve turn, so it merges at the stop on the copy the
// resolve turn wrote. A write that lands before the stopped turn settles counts too, and so does
// one that lands before a quit or a crash ends the turn. Accept refuses what the resolve turn
// wrote. Run plan then builds slice 2 again on that copy and merges it, and Accept
// goes through.
test("a stop during a resolve turn keeps its writes as the plan's own", {
  timeout: 150000,
}, async (t) => {
  const rows: {
    name: string;
    resolve: ChatScriptStep[];
    late: [string, string];
    end?: 'quit' | 'crash';
  }[] = [
    {
      name: 'the stopped turn settles',
      resolve: [...writes('net.mjs', 'one\ntwo\n'), { kind: 'wait' }],
      // The stop reaches the client after the plan stopped. This file stands in for a last
      // write of the resolve turn before it ends.
      late: ['late.txt', 'late\n'],
    },
    {
      // The resolve turn had written nothing when the plan stopped. Its write lands after the
      // stop, and the person quits before the turn settles. The quit ends it as stopped.
      name: 'a quit before the stopped turn settles',
      resolve: [{ kind: 'wait' }],
      late: ['net.mjs', 'one\ntwo\n'],
      end: 'quit',
    },
    {
      // The same, but the controller dies, so recovery after the restart ends the turn.
      name: 'a crash before the stopped turn settles',
      resolve: [{ kind: 'wait' }],
      late: ['net.mjs', 'one\ntwo\n'],
      end: 'crash',
    },
  ];
  for (const row of rows)
    await t.test(row.name, { timeout: 45000 }, async (t) => {
      const plan = await lanePlan(t, {
        slices: 3,
        gate: () => '',
        openai: [writes('net.mjs', 'one\n'), row.resolve],
        local: [
          writes('net.mjs', 'two\n'),
          writes('c.txt', 'three\n'),
          writes('d.txt', 'four\n'),
          textReply('Findings: 0'),
        ],
      });
      t.after(() => plan.service.close());
      await plan.until((read) => {
        const [, second, third] = read.thread.plan?.slices ?? [];
        return (
          third?.lane?.step === 'merge' &&
          second?.lane?.step === 'resolve' &&
          !second.lane.pending &&
          (!!row.end || readFileSync(join(plan.scratch, 'net.mjs'), 'utf8') === 'one\ntwo\n')
        );
      });
      const stopped = act(plan.store, (effects) =>
        plan.service.cancelPlan({ taskId: plan.taskId, planId: 'p1' }, effects),
      );
      assert.equal(stopped.outcome, 'applied', JSON.stringify(stopped));
      writeFileSync(join(plan.scratch, row.late[0]), row.late[1]);
      let on = plan.service;
      if (row.end) {
        const closed = plan.service.close();
        if (row.end === 'quit') await closed;
        on = plan.start();
        t.after(() => on.close());
        on.recover();
      }
      assert.equal(await plan.ended, 'Plan stopped: you cancelled it.');
      await plan.until((read) => !read.thread.activeTurnId);
      const statuses = () => plan.read(on).thread.plan?.slices.map((slice) => slice.status);
      assert.deepEqual(statuses(), ['done', 'blocked', 'done']);
      // No check passed on what the resolve turn wrote, so Accept refuses it.
      const accept = () =>
        act(plan.store, (effects) =>
          on.accept(
            { taskId: plan.taskId, branch: 'feat/unverified' },
            { name: 'Fixture owner', email: 'owner@example.invalid' },
            effects,
          ),
        );
      const refused = accept();
      assert.deepEqual(
        [refused.reason, refused.next],
        [
          'done-when-unmet',
          "Slice 2's resolve turn wrote net.mjs into the thread copy, and its done-when check did not run on it. Run slice 2 again, or discard that file.",
        ],
      );
      const ended = plan.closing();
      const again = act(plan.store, (effects) =>
        on.runPlan({ taskId: plan.taskId, planId: 'p1' }, effects),
      );
      assert.equal(again.outcome, 'applied', JSON.stringify(again));
      assert.match(await ended, /^Crew finished/);
      assert.deepEqual(statuses(), ['done', 'done', 'done']);
      assert.deepEqual(
        ['net.mjs', 'c.txt', 'd.txt'].map((path) => readFileSync(join(plan.scratch, path), 'utf8')),
        ['one\ntwo\n', 'three\n', 'four\n'],
      );
      // The rerun merged on what the resolve turn wrote and its check passed there.
      assert.equal(accept().outcome, 'applied');
      await plan.until(() => !on.accepting(plan.taskId));
      const read = on.readAcceptance({ taskId: plan.taskId });
      assert(read.data?.kind === 'acceptance');
      assert.equal(read.data.last?.state, 'published', JSON.stringify(read.data.last));
    });
});

// Claim: a slice writes only onto the copy it was planned against (ADR 0066). An edit in the thread
// copy outside the plan while slice 2 builds refuses its merge, marks it for a new run with the
// reason, and keeps slice 1, which merged and passed its checks. Run on slice 2, the step the line
// names, builds it on the copy as it stands and merges it.
test('a moved base refuses the write and keeps the verified slices', {
  timeout: 30000,
}, async (t) => {
  const plan = await lanePlan(t, {
    slices: 2,
    after: true,
    policy: 'allow-edits',
    gate: () => '',
    openai: [writes('a.txt', 'one\n')],
    local: [writes('b.txt', 'two\n'), writes('b.txt', 'two\n'), textReply('Findings: 0')],
  });
  await plan.answerNext('allow');
  await plan.answerNext('allow');
  // Slice 2's gate: the person edits the thread copy before it ends.
  await plan.answerNext('allow', () => writeFileSync(join(plan.scratch, 'notes.txt'), 'mine\n'));
  const next = 'Run slice 2 again from the plan card to build it on the copy as it stands';
  assert.equal(
    await plan.ended,
    `Plan stopped: slice 2 did not merge: the thread copy changed outside the plan. ${next}.`,
  );
  const card = plan.read().thread.plan;
  assert.deepEqual(
    [card?.phase, ...(card?.slices.map((slice) => [slice.status, slice.replan]) ?? [])],
    [
      'stopped',
      ['done', undefined],
      ['failed', `The thread copy changed outside the plan. ${next}.`],
    ],
  );
  assert.equal(readFileSync(join(plan.scratch, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(join(plan.scratch, 'b.txt')), false);
  const finished = plan.closing();
  const again = act(plan.store, (effects) =>
    plan.service.runPlan({ taskId: plan.taskId, planId: 'p1', sliceId: 2 }, effects),
  );
  assert.equal(again.outcome, 'applied', JSON.stringify(again));
  await plan.answerNext('allow');
  await plan.answerNext('allow');
  assert.match(await finished, /^Crew finished/);
  assert.deepEqual(
    plan.read().thread.plan?.slices.map((slice) => [slice.status, slice.replan]),
    [
      ['done', undefined],
      ['done', undefined],
    ],
  );
  for (const [path, text] of [
    ['a.txt', 'one\n'],
    ['b.txt', 'two\n'],
    ['notes.txt', 'mine\n'],
  ])
    assert.equal(readFileSync(join(plan.scratch, path), 'utf8'), text);
});

// Claim: slices that run at once each gate in their own copy with their own preparation of the
// dependencies. Neither lane reads the other's copy or its prepared tree. A grant one lane's turn
// adds while the other lane's checks run leaves those checks standing.
test('two slices in parallel gate in their own copies with their own dependency preparations', {
  timeout: 30000,
}, async (t) => {
  const plan = await lanePlan(t, {
    slices: 2,
    policy: 'allow-edits',
    // The check holds until the test releases it, so slice 2's question lands while it runs.
    gate: (home) => released(home, 20),
    openai: [writes('a.txt', 'one\n')],
    local: [
      [
        { kind: 'permission', requestId: 'p-cmd', question: 'Run the tests?' },
        { kind: 'tool', callId: 'c-cmd', toolKind: 'command', title: 'npm test' },
        ...writes('b.txt', 'two\n'),
      ],
      textReply('Findings: 0'),
    ],
  });
  // The thread allows edits only, so the checks ask once and Allow for this thread covers the rest.
  await plan.until((read) => !!read.thread.checks?.ask);
  assert.equal(plan.answer('allow-thread'), 'applied');
  const asking = (read: ChatThreadRead) =>
    read.turns.find((turn) => turn.slice === 2 && turn.state === 'waiting-permission');
  await plan.until(
    (read) => !!asking(read) && !!read.thread.checks?.runs.some((run) => run.status === 'running'),
  );
  const granted = act(plan.store, (effects) =>
    plan.service.resolvePermission(
      {
        taskId: plan.taskId,
        turnId: asking(plan.read())?.id ?? '',
        requestId: 'p-cmd',
        choice: 'allow-thread',
      },
      effects,
    ),
  );
  assert.equal(granted.outcome, 'applied');
  assert.deepEqual(plan.read().thread.grants, [{ kind: 'command', route: 'local' }]);
  writeFileSync(join(dirname(plan.root), 'release'), '');
  assert.equal(
    await plan.ended,
    'Crew finished: 2 slices, 1 review, 0 fixes. Final review: 0 findings. Closing fixes: 0. Checks: node gate.mjs (exit 0), node gate.mjs (exit 0), node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
    plan.lines().join('\n'),
  );
  const runs = plan.runs();
  assert.deepEqual(
    runs
      .filter(([trigger]) => trigger === 'after-write')
      .map(([, status, where]) => [status, where])
      .sort(),
    [
      ['passed', plan.tiny(plan.copy(1))],
      ['passed', plan.tiny(plan.copy(2))],
    ].sort(),
  );
  const lanes = plan.lanes();
  assert.deepEqual(
    lanes.map(([key, state]) => [key, state]),
    [
      ['1', 'prepared'],
      ['2', 'prepared'],
    ],
  );
  assert.notEqual(lanes[0][3], lanes[1][3]);
  assert.deepEqual(
    [1, 2].map((id) => ['a.txt', 'b.txt'].filter((name) => existsSync(join(plan.copy(id), name)))),
    [['a.txt'], ['b.txt']],
  );
});

// Claim: a slice's checks run only outside Manual and in a current preparation of the slice's own
// copy. A lockfile the builder or a fixer rewrote in the slice, or one that moved in the project
// while the checks' question waited, stops the plan with the preparation line. A switch to Manual
// while the question waited stops it too. No check runs after that, no further fix starts and
// nothing of the slice merges.
test('a stale slice preparation or a switch to Manual stops that slice with its line and starts no repair', {
  timeout: 120000,
}, async (t) => {
  const moved = JSON.stringify({
    lockfileVersion: 3,
    packages: { '': {}, 'node_modules/tiny': { version: '1.2.4' } },
  });
  const stale =
    'Plan stopped at slice 1: the checks could not run. Dependencies need preparation. The lockfile changed.';
  type Plan = Awaited<ReturnType<typeof lanePlan>>;
  const rows: {
    name: string;
    policy?: 'allow-edits';
    gate?: (home: string) => string;
    openai: ChatScriptStep[][];
    local?: ChatScriptStep[][];
    waits?: (plan: Plan) => void;
    line: string;
    runs: string[];
    lane: (string | null)[];
  }[] = [
    {
      name: 'the builder rewrites the lockfile',
      openai: [writes('package-lock.json', moved)],
      line: stale,
      runs: [],
      lane: ['stale', 'stale-lockfile'],
    },
    {
      name: 'a fixer rewrites the lockfile',
      // The check fails once, so the fixer runs. The gate after the fix finds the slice's own
      // lockfile moved since the build's preparation.
      gate: (home) =>
        `const marker = ${JSON.stringify(join(home, 'gate-ran'))};\nif (!existsSync(marker)) {\nwriteFileSync(marker, 'x');\nprocess.exitCode = 1;\n}`,
      openai: [writes('a.txt', 'one\n')],
      local: [writes('package-lock.json', moved)],
      line: stale,
      runs: ['failed'],
      lane: ['stale', 'stale-lockfile'],
    },
    {
      name: 'the project lockfile moves while the question waits',
      policy: 'allow-edits',
      openai: [writes('a.txt', 'one\n')],
      waits: (plan) => writeFileSync(join(plan.root, 'package-lock.json'), moved),
      line: stale,
      runs: [],
      lane: ['stale', 'stale-lockfile'],
    },
    {
      name: 'a switch to Manual while the question waits',
      policy: 'allow-edits',
      openai: [writes('a.txt', 'one\n')],
      waits: (plan) =>
        plan.store.transaction(() =>
          plan.service.configure({ taskId: plan.taskId, flightMode: 'manual' }),
        ),
      line: 'Plan stopped at slice 1: the thread is in manual mode.',
      runs: [],
      lane: ['prepared', null],
    },
  ];
  for (const row of rows)
    await t.test(row.name, { timeout: 30000 }, async (t) => {
      const plan = await lanePlan(t, {
        slices: 1,
        gate: row.gate ?? (() => ''),
        openai: row.openai,
        local: row.local,
        ...(row.policy ? { policy: row.policy } : {}),
      });
      if (row.waits) {
        await plan.until((read) => !!read.thread.checks?.ask);
        row.waits(plan);
        assert.equal(plan.answer('allow'), 'applied');
      }
      assert.equal(await plan.ended, row.line);
      const read = plan.read();
      assert.deepEqual(
        [read.thread.plan?.phase, ...(read.thread.plan?.slices.map((slice) => slice.status) ?? [])],
        ['stopped', 'failed'],
      );
      assert.deepEqual(
        plan.runs().map(([, status]) => status),
        row.runs,
      );
      assert.equal(plan.local.requests.length, row.local?.length ?? 0);
      assert.deepEqual(
        plan.lanes().map(([key, state, reason]) => [key, state, reason]),
        [['1', ...row.lane]],
      );
      assert.notEqual(readFileSync(join(plan.scratch, 'package-lock.json'), 'utf8'), moved);
      assert.equal(existsSync(join(plan.scratch, 'a.txt')), false);
    });
});

// Claim: with a check on, Accept freezes the candidate, runs the check in a copy of exactly that
// tree, never in the scratch copy, and publishes the frozen tree once the check passes. The thread
// is held meanwhile: a plan cannot start, and a message waits and starts once the branch is written.
test('accept runs the required checks in a copy of the frozen tree and publishes it when they pass', {
  timeout: 30000,
}, async (t) => {
  const slice = (id: number) => ({
    id,
    title: `Part ${id}`,
    brief: `Do part ${id}.`,
    files: [],
    depends: [],
    difficulty: 'medium',
    readOnly: false,
    doneWhen: [],
  });
  const plan = { planId: 'p1', goal: 'Split it.', slices: [slice(1), slice(2)] };
  const thread = await acceptCopy(t, {
    plan: true,
    turns: [textReply(`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``), textReply('Next.')],
  });
  const { store, service, taskId, scratch, configure, accept, acceptance, settled, branch } =
    thread;
  const { tree, folder, read, send } = thread;
  assert.equal(read().thread.plan?.phase, 'proposed');
  writeFileSync(join(scratch, 'where.mjs'), 'console.log(process.cwd());\n');
  appendFileSync(join(scratch, 'net.mjs'), '// checked\n');
  configure({ checks: { add: 'node where.mjs' } });
  const done = settled();
  const answered = turnReaches(thread, 'done');
  const started = accept('feat/checked');
  assert.equal(send('Next step.').outcome, 'applied');
  assert.equal(read().thread.queued.length, 1);
  const planned = act(store, (effects) => service.runPlan({ taskId, planId: 'p1' }, effects));
  assert.deepEqual([planned.outcome, planned.reason], ['blocked', 'turn-running']);
  assert(started.data?.kind === 'acceptance');
  const frozen = started.data.current as AcceptanceAttempt;
  assert.deepEqual(
    [frozen.state, frozen.requiredChecks.map((check) => [check.checkId, check.status])],
    ['checking', [['custom:1', 'pending']]],
  );
  assert.equal(branch('feat/checked'), null);
  await done;
  const { current, last } = acceptance();
  const run = read().thread.checks?.runs.at(-1);
  assert.equal(current, null);
  assert.deepEqual(
    [last?.id, last?.state, last?.requiredChecks],
    [
      frozen.id,
      'published',
      [{ checkId: 'custom:1', label: 'node where.mjs', runId: run?.id, status: 'passed' }],
    ],
  );
  // The check ran in the attempt's own copy, which goes once the branch is written.
  assert.deepEqual([run?.trigger, run?.tail], ['accept', join(folder, `accept-${frozen.id}`)]);
  assert.deepEqual(
    readdirSync(folder).filter((name) => name.startsWith('accept-')),
    [],
  );
  const commit = branch('feat/checked') as string;
  assert.equal(last?.commit, commit);
  assert.equal(tree(commit), frozen.candidateTree);
  assert.equal(read().thread.base, commit);
  await answered;
  assert.deepEqual(
    read()
      .messages.slice(-3)
      .map((message) => message.text),
    ['Accepted 3 files to branch feat/checked.', 'Next step.', 'Next.'],
  );
  assert.equal(read().thread.queued.length, 0);
});
