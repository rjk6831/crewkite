import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { createTestClock } from '@crewkite/testkit';
import { type ChatScriptStep, createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { SavedCrews, soloReview } from './saved-crews.ts';
import {
  familyEntry,
  next,
  pick,
  standalone,
  textReply,
  turnReaches,
  writes,
} from './service-test-support.ts';

const builder = pick('openai');
const build = writes('total.mjs', 'export const total = 2;\n');
const fix = writes('total.mjs', 'export const total = 3;\n');

function closingThread(t: TestContext, turns: ChatScriptStep[][], crew = false) {
  const adapter = createScriptedChatAdapter({ family: 'openai', turns });
  const family = familyEntry('openai', 90, null, createTestClock().now());
  family.models[0].efforts = ['default', 'max', 'xhigh', 'high'];
  const thread = standalone(t, {
    adapters: new Map([['openai', adapter]]),
    catalog: () => ({ families: [family] }),
  });
  const { service, store, taskId } = thread;
  const configure = (patch: object) =>
    store.transaction(() => service.configure({ taskId, ...patch }));
  const result = configure({
    crew: {
      name: crew ? 'Full crew' : 'Solo',
      members: [
        { role: 'builder', selection: builder },
        ...(crew
          ? [
              { role: 'reviewer', selection: builder },
              { role: 'challenger', selection: builder },
            ]
          : []),
      ],
    },
    flightMode: 'glide',
    permissionPolicy: 'allow-all',
  });
  assert.equal(result.outcome, 'applied');
  const run = async () => {
    const ended = next(
      thread,
      (event) =>
        event.type === 'conversation.entry' &&
        /^(Solo|Crew) (finished|stopped)/.test((event.payload as { text: string }).text),
    );
    assert.equal(thread.send('Include tax.', builder).outcome, 'applied');
    return ((await ended).payload as { text: string }).text;
  };
  const manual = async (text: string) => {
    configure({ flightMode: 'manual' });
    const done = turnReaches(thread, 'done');
    assert.equal(thread.send(text, builder).outcome, 'applied');
    await done;
    assert.equal(thread.read().thread.activeTurnId, null);
  };
  return { ...thread, configure, run, manual, family, requests: adapter.requests };
}

test('Solo reviews a real edit at xhigh, fixes it on the builder and checks the result', async (t) => {
  const thread = closingThread(t, [
    textReply('Read it.'),
    build,
    textReply('Tax is missing.\nFindings: 1'),
    fix,
  ]);
  assert.equal(soloReview(thread.store.db), true);
  await thread.manual('Read the project.');
  writeFileSync(
    join(thread.requests[0].scratch.directory, 'gate.mjs'),
    "import { total } from './total.mjs';\nconsole.log('total', total);\nprocess.exitCode = total >= 2 ? 0 : 1;\n",
  );
  const configured = thread.configure({ flightMode: 'glide', checks: { add: 'node gate.mjs' } });
  assert.equal(configured.outcome, 'applied');
  const finish = await thread.run();
  assert.equal(
    finish,
    'Solo finished: 1 review round, 1 fix. Checks: node gate.mjs (exit 0), node gate.mjs (exit 0). Log in the thread.',
  );
  const read = thread.read();
  assert.deepEqual(
    read.turns.slice(1).map((turn) => [turn.role, turn.step]),
    [
      ['assistant', undefined],
      ['reviewer', 'final-review'],
      ['fixer', 'closing-fix'],
    ],
  );
  const [, , review, repair] = thread.requests;
  assert.equal(review.readOnly, true);
  assert.match(review.systemContext, /total 2/);
  assert.deepEqual(review.selection, { ...builder, effort: 'xhigh' });
  assert.deepEqual(repair.selection, builder);
  assert.match(repair.prompt, /Person \[instruction\]:\nInclude tax\.$/);
  assert.match(repair.prompt, /Tax is missing/);
  assert.deepEqual(
    read.thread.checks?.runs.map((run) => [run.command, run.exitCode, run.tail]),
    [
      ['node gate.mjs', 0, 'total 2'],
      ['node gate.mjs', 0, 'total 3'],
    ],
  );
});

test('a failing Solo check sends its output to the builder before the closing review', async (t) => {
  const thread = closingThread(t, [textReply('Ready.'), build, fix, textReply('Findings: 0')]);
  await thread.manual('Read the project.');
  writeFileSync(
    join(thread.requests[0].scratch.directory, 'gate.mjs'),
    "import {total} from './total.mjs';console.log('observed',total);process.exitCode=total===3?0:1;",
  );
  thread.configure({ flightMode: 'glide', checks: { add: 'node gate.mjs' } });
  const end = await thread.run();
  assert.match(end, /Solo finished.*exit 1.*exit 0/);
  assert.deepEqual(
    thread.requests.slice(1).map((turn) => turn.role),
    ['assistant', 'fixer', 'reviewer'],
  );
  assert.match(thread.requests[2].prompt, /observed 2/);
  assert.match(thread.requests[3].systemContext, /observed 3/);
});

test('Solo stops with the review when both gate fixes are spent', async (t) => {
  const thread = closingThread(t, [
    textReply('Ready.'),
    build,
    build,
    fix,
    textReply('Tax is missing.\nFindings: 1'),
  ]);
  await thread.manual('Read the project.');
  writeFileSync(
    join(thread.requests[0].scratch.directory, 'gate.mjs'),
    "import {total} from './total.mjs';process.exitCode=total===3?0:1;",
  );
  thread.configure({ flightMode: 'glide', checks: { add: 'node gate.mjs' } });
  assert.match(await thread.run(), /stopped: the review found issues after the last allowed fix/);
  assert.deepEqual(
    thread.requests.slice(1).map((turn) => turn.role),
    ['assistant', 'fixer', 'fixer', 'reviewer'],
  );
});

test('Solo skips review in Manual, with review off and on a write that changes no bytes', async (t) => {
  const thread = closingThread(t, [build, fix, fix]);
  await thread.manual('Set the total.');
  thread.configure({ flightMode: 'glide' });
  for (const enabled of [false, true]) {
    thread.store.transaction(() =>
      new SavedCrews(thread.store.db, createTestClock().now).setSoloReview(enabled),
    );
    assert.equal(await thread.run(), 'Solo finished, no checks ran.');
  }
  assert.deepEqual(
    thread.requests.map((request) => request.role),
    ['assistant', 'assistant', 'assistant'],
  );
});

test('a challenge retries only the count and sends the original finding through one fix', async (t) => {
  const thread = closingThread(
    t,
    [build, textReply('Findings: 0'), textReply('Tax is missing.'), textReply('Findings: 1'), fix],
    true,
  );
  const finish = await thread.run();
  assert.equal(
    finish,
    'Crew finished: 1 review round, 1 fix. Challenge: 1 finding, no checks ran.',
  );
  assert.deepEqual(
    thread.requests.map((request) => request.role),
    ['assistant', 'reviewer', 'challenger', 'challenger', 'fixer'],
  );
  const [, , , retry, repair] = thread.requests;
  assert.equal(retry.readOnly, true);
  assert.match(retry.prompt, /only.*Findings: N/i);
  assert.match(repair.prompt, /Tax is missing/);
  assert.equal(thread.read().turns.at(-1)?.step, 'closing-fix');
  const warning = 'same family, process independence only';
  assert.deepEqual(
    thread
      .read()
      .messages.map((line) => line.text)
      .filter((text) => text.includes(warning)),
    [`reviewer: ${warning}.`, `challenger: ${warning}.`],
  );
});

test('a Solo review without a count stops after one retry', async (t) => {
  const thread = closingThread(t, [
    build,
    textReply('Findings: 0\nBut the total is still wrong.'),
    textReply('Findings: none'),
  ]);
  thread.family.models[0].efforts = ['high', 'default', 'medium'];
  assert.match(await thread.run(), /stopped: .*findings/i);
  assert.equal(thread.requests[1].selection.effort, 'high');
  assert.deepEqual(
    thread.requests.map((request) => request.role),
    ['assistant', 'reviewer', 'reviewer'],
  );
  assert.equal(thread.read().thread.crewChain?.step, 'stopped');
});
