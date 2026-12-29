import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AssemblyLineReadSchema,
  type ChatThread,
  ChatThreadSchema,
  type ChatTurn,
  ChatTurnSchema,
  DEFAULT_LANDING_POLICY,
  type Landing,
  type LandingLevel,
  type LandingPolicy,
  LandingSchema,
  type LineChange,
  landingStation,
} from '@crewkite/contracts';
import { chatFailure } from '../chat/adapter.ts';
import { recipeRun } from '../chat/service-test-support.ts';
import { Store } from '../store/index.ts';
import { CLEAN, landingWorld, pick, SUM, says, writes } from './landing-test-support.ts';
import { assemblyLine, changesOf } from './line.ts';
import { LandingRecords, policyDigest } from './records.ts';

// Claims: the line shows a change at the station its records put it at, a change counts once
// however often it was started again, what the person took off is no longer on it, and a thread
// that cannot land by itself never gets on it.

const timeout = 60_000;
const id = (prefix: string, number: number) => `${prefix}_${String(number).padStart(26, '0')}`;
const at = (day: number, time = '12:00:00') =>
  `2026-10-${String(day).padStart(2, '0')}T${time}.000Z`;
const NOW = at(20);
const shop = id('prj', 1);
const policy: LandingPolicy = { ...DEFAULT_LANDING_POLICY, level: 'merge' };

type World = Awaited<ReturnType<typeof landingWorld>>;
const read = (w: World, days: 1 | 7 | 30 = 7) => {
  const { data } = w.command('ReadAssemblyLine', { days });
  assert(data?.kind === 'assembly-line');
  const { kind: _kind, ...rest } = data;
  const [line, ...others] = AssemblyLineReadSchema.parse(rest).lines;
  assert(line);
  assert.deepEqual(others, []);
  return line;
};
const where = ({ station, state }: LineChange) => `${station} ${state}`;

test('a change goes from station to station, and is counted once it landed', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })] });
  const empty = read(w);
  assert.deepEqual(
    [empty.name, empty.level, empty.changes, empty.done, empty.numbers.entered],
    ['demo-shop', 'merge', [], [], 0],
  );
  const parked = w.parkAt('after');
  const end = w.ended();
  w.send('Sum the order.');
  assert.deepEqual(read(w).changes.map(where), ['build moving']);
  assert.equal(read(w).changes[0]?.line, 'OpenAI is working.');
  await parked;
  const [watched] = read(w).changes;
  assert.equal(watched && where(watched), 'watch moving');
  assert.match(watched?.line ?? '', /^GitHub merged pull request #7 as /);
  assert.equal(watched?.url, 'https://github.com/crew-kite/demo-shop/pull/7');
  assert.deepEqual([read(w).numbers.entered, read(w).numbers.landed], [1, 0]);
  w.release();
  await end;
  const { changes, done, numbers } = read(w);
  assert.deepEqual(changes, []);
  assert.deepEqual(
    done.map(({ title, takenBack, fixes }) => [title, takenBack, fixes]),
    [['Sum the order total', false, 0]],
  );
  const { entered, landed, firstTime, repaired, takenBack, held, stopped, turns } = numbers;
  assert.deepEqual(
    { entered, landed, firstTime, repaired, takenBack, held, stopped, turns },
    {
      entered: 1,
      landed: 1,
      firstTime: 1,
      repaired: 0,
      takenBack: 0,
      held: 0,
      stopped: 0,
      turns: 2,
    },
  );
  assert((numbers.medianMs ?? 0) > 0);
  // The person asks for it back in the morning. That is no second change.
  const undo = await w.undo({ landingId: w.landings()[0]?.id as string, confirm: 'explicit' });
  assert.equal(undo.outcome, 'applied', undo.next);
  const after = read(w);
  assert.deepEqual(
    [after.numbers.landed, after.numbers.firstTime, after.numbers.takenBack, after.numbers.entered],
    [0, 0, 1, 1],
  );
  assert.equal(after.done[0]?.takenBack, true);
});

test('a change that was held and landed later is one change, and not right the first time', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [
      writes({ 'src/total.mjs': 'export const total = () => 0;\n' }),
      writes({ 'src/total.mjs': SUM }),
    ],
    reviewer: [CLEAN, CLEAN],
    policy: { limits: { ...DEFAULT_LANDING_POLICY.limits, repairs: 0 } },
  });
  assert.equal((await w.work()).state, 'held');
  const held = read(w);
  assert.deepEqual(held.changes.map(where), ['checks waiting']);
  assert.equal(held.changes[0]?.line, w.landings()[0]?.reason);
  assert.deepEqual([held.numbers.held, held.numbers.landed], [1, 0]);
  assert.equal((await w.work('Count every item.')).state, 'landed');
  const { changes, done, numbers } = read(w);
  assert.deepEqual([changes, done.length], [[], 1]);
  assert.deepEqual(
    [numbers.entered, numbers.landed, numbers.firstTime, numbers.repaired, numbers.held],
    [1, 1, 0, 1, 0],
  );
  assert.equal(numbers.turns, 4);
});

test('a repair shows as a fix, and a change the person keeps out leaves the line', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [
      writes({ 'src/total.mjs': 'export const total = () => 0;\n' }),
      says('I changed nothing.'),
    ],
    reviewer: [CLEAN, CLEAN],
    policy: { limits: { ...DEFAULT_LANDING_POLICY.limits, repairs: 1 } },
  });
  const seen = new Set<string>();
  const end = w.ended();
  w.send('Sum the order.');
  await w.until(() => {
    for (const change of read(w).changes) seen.add(where(change));
    return w.landings()[0]?.state === 'held';
  });
  await end;
  assert(seen.has('build moving') && seen.has('fix moving'), [...seen].join(', '));
  assert.equal(read(w).changes[0]?.fixes, 1);
  assert.equal(w.command('StopLanding', { taskId: w.taskId }).outcome, 'applied');
  const { changes, numbers } = read(w);
  assert.deepEqual([changes, numbers.held, numbers.stopped], [[], 0, 1]);
});

test('a change that waits for another stands in the queue, and the other at the merge', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [
      writes({ 'src/ship.mjs': 'export const ship = 5;\n' }),
      writes({ 'src/tax.mjs': 'export const tax = 7;\n' }),
    ],
    reviewer: [CLEAN, CLEAN],
    files: { 'src/total.mjs': SUM },
  });
  const other = w.beside('Add the tax');
  const first = w.ended();
  const here = w.stopAt('pulls/7/reviews');
  w.send('Add shipping.');
  const go = await here;
  other.send('Add the tax.');
  await w.until(() => !!other.landing()?.line);
  const line = () =>
    read(w).changes.map((change) => [change.title, where(change), change.line.slice(-41)]);
  assert.deepEqual(line(), [
    [
      'Sum the order total',
      'merge moving',
      'It waits for the checks GitHub requires.'.padStart(41),
    ],
    ['Add the tax', 'queue moving', 'Another change of this project goes first.'.slice(-41)],
  ]);
  go();
  await Promise.all([first, other.ended()]);
  assert.deepEqual([read(w).numbers.entered, read(w).numbers.firstTime], [2, 2]);
});

test('a landing stands where its step is, and at the merge once its turn came', () => {
  const step = (name: Landing['step'], line: Landing['line'] = null) =>
    landingStation({ state: 'waiting', step: name, line }, false);
  assert.deepEqual(
    (['gate', 'accept', 'push', 'open', 'checks', 'merge', 'after', 'deploy', 'back'] as const).map(
      (name) => step(name),
    ),
    ['checks', 'checks', 'queue', 'queue', 'queue', 'merge', 'watch', 'deploy', 'watch'],
  );
  assert.equal(step('checks', { since: NOW, turn: null }), 'queue');
  assert.equal(step('checks', { since: NOW, turn: NOW }), 'merge');
  const repair = { state: 'repairing', step: 'gate', line: null } as const;
  assert.deepEqual(
    [landingStation(repair, true), landingStation(repair, false)],
    ['fix', 'review'],
  );
});

/** A store with one project and rows written straight into it. */
function opened(t: TestContext, level: LandingLevel = 'merge') {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-line-'));
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  const records = new LandingRecords(store);
  store.transaction(() => {
    store.put('project', shop, 0, { id: shop, name: 'demo-shop', revision: 0 });
    records.putPolicy(shop, { ...policy, level }, at(1));
  });
  const thread = (number: number, turn: Partial<ChatTurn>, body: Partial<ChatThread> = {}) => {
    const taskId = id('tsk', number);
    store.transaction(() =>
      store.put('task', taskId, 0, {
        id: taskId,
        projectId: shop,
        title: `Thread ${number}`,
        outcome: 'Change it',
        criteria: ['It changes'],
        state: 'draft',
        waitingReason: null,
        revision: 0,
        runId: null,
        next: null,
      }),
    );
    const saved = { taskId, scratchReady: true, base: null, selection: null, ...body };
    store.db
      .prepare('INSERT INTO chat_threads(task_id,body) VALUES (?,?)')
      .run(taskId, JSON.stringify(ChatThreadSchema.parse({ flightMode: 'glide', ...saved })));
    const newest = ChatTurnSchema.parse({
      id: id('trn', number),
      taskId,
      sequence: 0,
      role: 'assistant',
      selection: { family: 'openai', model: 'fixture-model' },
      userMessageId: id('msg', number),
      assistantMessageId: null,
      state: 'done',
      stopReason: 'done',
      startedAt: at(20, '09:00:00'),
      endedAt: at(20, '09:30:00'),
      failure: null,
      ...turn,
    });
    store.db
      .prepare('INSERT INTO chat_turns(id,task_id,sequence,body) VALUES (?,?,?,?)')
      .run(newest.id, taskId, 0, JSON.stringify(newest));
    return taskId;
  };
  const landing = (number: number, taskId: string, patch: Partial<Landing>) => {
    const row = LandingSchema.parse({
      id: id('lnd', number),
      taskId,
      projectId: shop,
      title: `Thread ${number}`,
      policy,
      policyDigest: policyDigest(policy),
      startedBy: 'thread',
      state: 'landed',
      step: 'after',
      startedAt: at(20, '09:30:00'),
      updatedAt: at(20, '10:00:00'),
      until: at(21),
      repairs: 0,
      updates: 0,
      branch: null,
      onto: null,
      commit: null,
      pr: null,
      mergeCommit: null,
      run: null,
      reason: null,
      ending: null,
      findings: [],
      undo: null,
      ...patch,
    });
    store.transaction(() => records.put(row, 'It came to an end.'));
    return row;
  };
  const line = (days: 1 | 7 | 30 = 7) =>
    AssemblyLineReadSchema.parse(
      assemblyLine({ store, records, unconfirmed: () => null }, days, NOW),
    ).lines[0];
  return { landing, line, records, store, thread };
}

const EXIT = chatFailure({ stage: 'stream', kind: 'client-exit', message: 'The client closed.' });
const OPEN = { state: 'running', stopReason: undefined, endedAt: null } as const;

test('only threads that can land by themselves are on the line', (t) => {
  const { line, store, thread } = opened(t);
  thread(1, { ...OPEN, role: 'assistant' });
  thread(2, { ...OPEN, role: 'reviewer' });
  thread(3, { ...OPEN, role: 'fixer' });
  thread(4, { ...OPEN, role: 'assistant' }, { flightMode: 'manual' });
  thread(5, { ...OPEN, role: 'advisor' });
  const report = thread(6, { ...OPEN, role: 'orchestrator' });
  recipeRun(store, report, at(20), {
    crew: {
      name: 'One',
      members: [
        { role: 'builder', selection: pick('openai') },
        { role: 'orchestrator', selection: pick('openai') },
      ],
    },
  });
  const run = store.recipeRunOf(report);
  assert(run);
  store.transaction(() => store.updateRecipeRun({ ...run, shape: 'report' }));
  thread(
    7,
    { ...OPEN, role: 'assistant' },
    {
      landing: {
        id: null,
        state: 'stopped',
        level: 'merge',
        at: at(20, '08:00:00'),
        reason: 'You keep this thread out of landing.',
        commit: null,
        url: null,
      },
    },
  );
  thread(8, {});
  assert.deepEqual(
    line()?.changes.map((change) => [change.title, where(change)]),
    [
      ['Thread 3', 'fix moving'],
      ['Thread 2', 'review moving'],
      ['Thread 1', 'build moving'],
    ],
  );
});

test('work that stopped waits for the person, for as long as the days that are shown', (t) => {
  const { line, thread } = opened(t);
  const failed = { state: 'failed', stopReason: 'error' } as const;
  thread(1, { ...failed, failure: EXIT });
  thread(2, { ...OPEN, state: 'waiting-permission', startedAt: at(2), role: 'reviewer' });
  thread(3, {
    ...failed,
    startedAt: at(16),
    endedAt: at(16),
    failure: EXIT,
  });
  const titles = (days: 1 | 7 | 30) =>
    line(days)?.changes.map((change) => [change.title, where(change)]);
  // The open question stays however old it is.
  assert.deepEqual(titles(1), [
    ['Thread 2', 'review waiting'],
    ['Thread 1', 'build waiting'],
  ]);
  assert.equal(titles(7)?.length, 3);
  assert.match(line()?.changes[1]?.line ?? '', /The client closed\./);
});

test('a held change is off the line once the person accepted it by hand or took it back', (t) => {
  const { landing, line, thread } = opened(t);
  const held = { state: 'held', step: 'gate', reason: 'A file is outside the paths.' } as const;
  const shown = (number: number) => ({
    id: id('lnd', number),
    state: 'held' as const,
    level: 'merge' as const,
    at: at(20, '10:00:00'),
    reason: held.reason,
    commit: null,
    url: null,
  });
  landing(1, thread(1, {}, { landing: shown(1) }), held);
  landing(
    2,
    thread(
      2,
      {},
      {
        landing: shown(2),
        lastAcceptance: {
          branch: 'main',
          at: at(20, '11:00:00'),
          fileCount: 1,
          commit: 'a'.repeat(40),
        },
      },
    ),
    held,
  );
  assert.deepEqual(
    line()?.changes.map(({ title, line: says }) => [title, says]),
    [['Thread 1', held.reason]],
  );
  assert.deepEqual([line()?.numbers.held, line()?.numbers.stopped], [1, 1]);
  // One that merged and was taken back left the line as well, and it is listed as that.
  landing(3, thread(3, {}, { landing: shown(3) }), {
    ...held,
    mergeCommit: 'c'.repeat(40),
    undo: { branch: 'crewkite/revert', url: null },
  });
  assert.equal(line()?.changes.length, 1);
  assert.deepEqual(
    line()?.done.map(({ title, takenBack }) => [title, takenBack]),
    [['Thread 3', true]],
  );
});

test('the numbers add up what the turns reported and say how many reported nothing', (t) => {
  const { landing, line, thread } = opened(t);
  const spent = (micros: number) => ({
    reported: { amountMicros: micros, currency: 'USD' },
    estimated: null,
    unreportedTurns: 0,
  });
  const stats = (tokensIn: number, tokensOut: number) => ({
    tokensIn,
    tokensOut,
    tokensPerSecond: null,
    firstTokenMs: null,
    turnMs: 1000,
    contextUsed: null,
    contextCapacity: null,
    summaries: 0,
  });
  landing(1, thread(1, { stats: stats(1000, 200), spend: spent(1_500_000) }), {});
  landing(
    2,
    thread(2, { role: 'fixer', startedAt: at(20, '08:00:00'), stats: stats(500, 100) }),
    {},
  );
  landing(3, thread(3, { startedAt: at(20, '07:00:00') }), {});
  // It ended before the days that are shown, and only an older read counts it.
  landing(4, thread(4, { startedAt: at(2, '07:00:00') }), { startedAt: at(2), updatedAt: at(2) });
  const numbers = line()?.numbers;
  assert.deepEqual(numbers, {
    entered: 3,
    landed: 3,
    firstTime: 2,
    repaired: 1,
    takenBack: 0,
    held: 0,
    picked: 0,
    unread: 0,
    stopped: 0,
    medianMs: 2 * 3_600_000,
    turns: 3,
    tokensIn: 1500,
    tokensOut: 300,
    tokensInTurns: 2,
    tokensOutTurns: 2,
    spend: spent(1_500_000),
  });
  assert.equal(line(30)?.numbers.landed, 4);
});

test('a fix that went on with another provider counts as one', (t) => {
  const { landing, line, store, thread } = opened(t);
  const cut = { role: 'fixer', state: 'stopped', stopReason: 'limit' } as const;
  const again = (taskId: string, number: number, turn: object) => {
    const [first] = store.db.prepare('SELECT body FROM chat_turns WHERE task_id=?').all(taskId);
    const { failure: _failure, ...before } = JSON.parse(first?.body as string);
    const next = ChatTurnSchema.parse({
      ...{ ...before, id: id('trn', number), sequence: 1, failure: null },
      ...{ role: 'fixer', startedAt: at(20, '09:20:00'), ...turn },
    });
    store.db
      .prepare('INSERT INTO chat_turns(id,task_id,sequence,body) VALUES (?,?,?,?)')
      .run(next.id, taskId, 1, JSON.stringify(next));
  };
  const landed = thread(1, cut);
  again(landed, 11, { state: 'done', stopReason: 'done' });
  landing(1, landed, {});
  const works = thread(2, cut);
  again(works, 12, OPEN);
  const shown = line();
  assert.deepEqual(
    shown?.done.map(({ fixes }) => fixes),
    [1],
  );
  assert.deepEqual(
    shown?.changes.map(({ station, fixes }) => [station, fixes]),
    [['fix', 1]],
  );
  // Both turns still count as turns, since both used the plan.
  assert.equal(shown?.numbers.turns, 2);
});

test('a thread that lands twice makes two changes, and the turns go to the right one', (t) => {
  const { landing, records, thread } = opened(t);
  const taskId = thread(1, {});
  const merged = { mergeCommit: 'b'.repeat(40) };
  const undone = { ...merged, undo: { branch: 'crewkite/revert', url: null } };
  landing(1, taskId, undone);
  landing(2, taskId, { state: 'held', startedAt: at(20, '10:30:00') });
  landing(3, taskId, { ...merged, startedAt: at(20, '11:00:00') });
  const changes = changesOf(records.ofThread(taskId), (landing) => records.endOf(landing));
  assert.deepEqual(
    changes.map(({ landings, last, after }) => [landings.length, last.id, after]),
    [
      [1, id('lnd', 1), null],
      [2, id('lnd', 3), at(20, '10:00:00')],
    ],
  );
});

test('a project with landing off has no line, unless something landed there in this time', (t) => {
  const { landing, line, thread } = opened(t, 'off');
  assert.equal(line(), undefined);
  thread(1, { ...OPEN });
  landing(2, thread(2, {}), {});
  const shown = line();
  assert.deepEqual([shown?.level, shown?.changes, shown?.done.length], ['off', [], 1]);
});
