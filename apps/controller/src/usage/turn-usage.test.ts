import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type ChatTurn,
  ChatTurnSchema,
  type ChatTurnTokens,
  type Connection,
  type TurnUsage,
} from '@crewkite/contracts';
import { BRACKET_MS } from '../chat/analytics.ts';
import { Store } from '../store/index.ts';
import { type TurnUsageFacts, TurnUsageLog, type UsageKey } from './turn-usage.ts';

const id = (prefix: string, number: number) => `${prefix}_${String(number).padStart(26, '0')}`;
const projectId = id('prj', 1);
const taskId = id('tsk', 1);
const routeId = id('rte', 1);
const RESET = '2026-12-05T15:00:00.000Z';
/** Minutes after 10:00 on the fixture day. */
const at = (minutes: number) =>
  new Date(Date.parse('2026-12-05T10:00:00.000Z') + minutes * 60_000).toISOString();

/**
 * The turn usage log on a real store with one project, one thread and one Anthropic route, on a
 * clock the test moves. `reading` journals one of Anthropic's windows, five-hour unless named, as
 * the provider reported it. `turn` and `end` write a chat turn row the way the service writes it.
 */
function usageLog(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-turn-usage-'));
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  store.transaction(() => {
    store.put('project', projectId, 0, { id: projectId, name: 'demo-shop', revision: 0 });
    store.put('task', taskId, 0, {
      id: taskId,
      projectId,
      title: 'Usage',
      outcome: 'Measure the turns',
      criteria: ['The pairs match the readings'],
      state: 'draft',
      waitingReason: null,
      revision: 0,
      runId: null,
      next: null,
    });
    store.put('route', routeId, 0, { id: routeId, family: 'anthropic' });
  });
  const clock = { now: at(0) };
  const log = new TurnUsageLog({ store, now: () => clock.now });
  let events = 0;
  const reading = (time: string, value: number, windowId = 'five-hour') =>
    store.transaction(() =>
      store.append({
        protocol: 1,
        id: id('evt', ++events),
        at: time,
        taskId: null,
        revision: 0,
        type: 'usage.observed',
        payload: {
          routeId,
          windowId,
          kind: 'rolling',
          semantics: { scope: 'provider' },
          remaining: { value, unit: 'percent' },
          resetsAt: RESET,
          observedAt: time,
          source: 'provider',
          confidence: 'reported',
        },
      } as never),
    );
  let sequence = 0;
  const write = (turn: ChatTurn) =>
    store.db
      .prepare(
        'INSERT INTO chat_turns(id,task_id,sequence,body) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
      )
      .run(turn.id, taskId, turn.sequence, JSON.stringify(turn));
  const turn = (startedAt: string, extra: Partial<ChatTurn> = {}) => {
    sequence += 1;
    const value = ChatTurnSchema.parse({
      id: id('trn', sequence),
      taskId,
      sequence,
      role: 'assistant',
      selection: { family: 'anthropic', model: 'anthropic-model', effort: 'default' },
      userMessageId: id('msg', sequence),
      assistantMessageId: null,
      state: 'running',
      startedAt,
      endedAt: null,
      failure: null,
      ...extra,
    });
    write(value);
    return value;
  };
  const end = (
    value: ChatTurn,
    endedAt: string,
    tokens: ChatTurnTokens,
    state: ChatTurn['state'] = 'done',
  ) => write({ ...value, state, endedAt, tokens });
  const row = (turnId: string) => {
    const found = store.db.prepare('SELECT body FROM turn_usage WHERE turn_id=?').get(turnId);
    return found && (JSON.parse(found.body as string) as TurnUsage);
  };
  return { store, clock, log, reading, turn, end, row };
}

const facts = (anchor: string, change: Partial<TurnUsageFacts> = {}): TurnUsageFacts => ({
  graph: 'solo',
  flight: 'glide',
  unit: 'send',
  anchor,
  recipeId: null,
  recipeHash: null,
  ...change,
});

// Claim: a turn's row holds the reading that stood at its start, the first reading of that window
// after its end and the tokens its client reported. Its pair stands only when those two readings
// bracket the turn alone. Another turn on the provider between them, no reading at the start, or
// a closing reading later than the bracket limit loses it, and a lost pair counts no percent. A
// pair that stood before the provider was signed out counts none either, and no percent per token
// is fitted from it: the next account may be another one. For the same reason a stop judges only
// readings from after the sign-out. A row ages out after 90 days, from its start when it never
// ended.
test('a turn records its readings and tokens, and its pair stands only when it ran alone', (t) => {
  const tokens = { input: 1000, output: 200, cacheRead: 300, cacheWrite: null };
  const rows = [
    ['alone', 'stands', 80, 3],
    ['overlapped', 'lost', 80, null],
    ['no start reading', 'lost', null, null],
    ['late closing reading', 'lost', 80, null],
    ['signed out since', 'stands', 80, null],
  ] as const;
  for (const [name, pair, before, percent] of rows) {
    const f = usageLog(t);
    if (name !== 'no start reading') f.reading(at(-1), 80);
    const turn = f.turn(at(0));
    f.log.opened(turn, projectId, facts(turn.id));
    // A turn in another thread on the same account runs inside the bracket.
    if (name === 'overlapped') f.end(f.turn(at(1)), at(2), tokens);
    f.clock.now = at(2);
    f.end(turn, at(2), tokens);
    f.log.settled(turn.id);
    const closing = name === 'late closing reading' ? at(2 + BRACKET_MS / 60_000 + 1) : at(3);
    f.clock.now = closing;
    f.reading(closing, 77);
    f.log.sweep();
    if (name === 'signed out since') {
      f.store.transaction(() => f.store.markSignedOut('anthropic', at(4)));
      assert.equal(f.store.readingFloor('anthropic'), at(4), name);
    }
    const row = f.row(turn.id);
    assert.deepEqual(
      [row?.pair, row?.before?.value ?? null, row?.tokens],
      [pair, before, tokens],
      name,
    );
    assert.deepEqual(
      f.log.samples({
        family: 'anthropic',
        model: 'anthropic-model',
        effort: 'default',
        graph: 'solo',
        flight: 'glide',
        unit: 'send',
      }).samples,
      [{ tokens: 1500, percent }],
      name,
    );
    assert.equal(
      f.log.rate('anthropic', 'anthropic-model').window,
      name === 'alone' ? 'five-hour' : null,
      name,
    );
    if (name === 'alone')
      assert.deepEqual(
        [row?.window, row?.before, row?.after, row?.startedAt, row?.endedAt],
        [
          'five-hour',
          { value: 80, at: at(-1), resetsAt: RESET },
          { value: 77, at: at(3), resetsAt: RESET },
          at(0),
          at(2),
        ],
      );
  }
  // A turn that never settles, as when its thread goes mid-turn, leaves a row with no end. It
  // ages from its start and goes after 90 days like any other.
  const f = usageLog(t);
  const unsettled = f.turn(at(0));
  f.log.opened(unsettled, projectId, facts(unsettled.id));
  f.clock.now = at(91 * 24 * 60);
  f.log.sweep();
  assert.equal(f.row(unsettled.id), undefined);
});

// Claim: a deleted thread's usage rows still hold the first sign-in's reading floor, and a turn on
// a second account never moves it: that turn spends none of the first sign-in's window.
test('a deleted thread keeps its newest provider turn end for usage stops', (t) => {
  const f = usageLog(t);
  const turn = f.turn(at(0));
  f.log.opened(turn, projectId, facts(turn.id));
  f.clock.now = at(2);
  f.end(turn, at(2), { input: 100, output: 0, cacheRead: null, cacheWrite: null });
  f.log.settled(turn.id);
  const second = 'con_01KA0000000000000000000002';
  f.store.transaction(() =>
    f.store.putConnection(
      {
        connectionId: second,
        family: 'anthropic',
        backend: 'native-client',
        billingMode: 'subscription',
        profileId: 'account-two',
        keepConnected: true,
        readiness: 'ready',
        proofGeneration: 1,
        observedMode: 'subscription',
        observedAt: at(0),
      },
      at(0),
    ),
  );
  const elsewhere = f.turn(at(3), { connectionId: second });
  f.log.opened(elsewhere, projectId, facts(elsewhere.id));
  f.clock.now = at(5);
  f.end(elsewhere, at(5), { input: 100, output: 0, cacheRead: null, cacheWrite: null });
  f.log.settled(elsewhere.id);
  assert.equal(
    f.store.transaction(() => f.store.removeTask(taskId)),
    true,
  );

  assert.equal(f.store.lastTurnEnd('anthropic'), at(2));
  assert.equal(f.store.readingFloor('anthropic'), at(2));
  assert.equal(f.store.lastTurnEnd('anthropic', turn.id), null);
  assert.equal(f.store.lastTurnEnd('openai'), null);
});

// Claim: a forecast reads only past work of the same provider, model, effort, graph and flight
// mode, one sample per slice. A slice's turns on one model add up to one sample whatever role ran
// them. A slice with a turn still open is no sample yet, and one with a turn that failed or was
// stopped is none, on any model and after its thread is deleted. A percent counts only on the
// window the forecast names, the one the newest measured sample was read on.
test('a forecast counts only finished samples of the same provider, model, effort, graph and flight mode', (t) => {
  const f = usageLog(t);
  const key: UsageKey = {
    family: 'anthropic',
    model: 'anthropic-model',
    effort: 'high',
    graph: 'solo',
    flight: 'glide',
    unit: 'slice',
  };
  let minute = 0;
  /** One turn of the slice anchored on `anchor`, recorded as the service records it. */
  const ran = (
    anchor: string | null,
    spent: number | null,
    change: Partial<
      Pick<TurnUsage, 'role' | 'family' | 'model' | 'effort' | 'graph' | 'flight' | 'unit'>
    > = {},
    state: ChatTurn['state'] = 'done',
  ) => {
    const turn = f.turn(at(minute), {
      role: change.role ?? 'assistant',
      selection: {
        family: change.family ?? 'anthropic',
        model: change.model ?? key.model,
        effort: change.effort ?? key.effort,
      },
    });
    f.log.opened(
      turn,
      projectId,
      facts(anchor ?? turn.id, {
        graph: change.graph ?? key.graph,
        flight: change.flight ?? key.flight,
        unit: change.unit ?? key.unit,
      }),
    );
    if (spent !== null) {
      f.end(
        turn,
        at(minute + 1),
        { input: spent, output: 0, cacheRead: null, cacheWrite: null },
        state,
      );
      f.log.settled(turn.id);
    }
    minute += 2;
    return turn.id;
  };
  const first = ran(null, 100);
  ran(first, 50, { role: 'reviewer' });
  ran(null, 200);
  const open = ran(null, 300);
  ran(open, null, { role: 'fixer' });
  const failed = ran(null, 400);
  ran(failed, 100, { role: 'reviewer' }, 'failed');
  ran(null, 500, {}, 'stopped');
  // The review on another model failed, so the slice did not do its work on this one either.
  const reviewed = ran(null, 600);
  ran(reviewed, 100, { role: 'reviewer', model: 'anthropic-other' }, 'failed');
  // The thread of a failed slice is deleted with its turns. The row still says how it ended.
  const deleted = ran(null, 700, {}, 'failed');
  f.store.db.prepare('DELETE FROM chat_turns WHERE id=?').run(deleted);
  ran(null, 1000, { model: 'anthropic-other' });
  ran(null, 1000, { effort: 'low' });
  ran(null, 1000, { graph: 'crew-steps' });
  ran(null, 1000, { flight: 'manual' });
  ran(null, 1000, { unit: 'send' });
  ran(null, 1000, { family: 'openai' });
  assert.deepEqual(f.log.samples(key), {
    samples: [
      { tokens: 200, percent: null },
      { tokens: 150, percent: null },
    ],
    window: null,
  });

  // Two slices that stood alone: the older one on the weekly window, the newer one on five-hour.
  const w = usageLog(t);
  const measured = (start: number, windowId: string, before: number, after: number) => {
    w.clock.now = at(start);
    w.reading(at(start), before, windowId);
    const turn = w.turn(at(start + 1), {
      selection: { family: 'anthropic', model: key.model, effort: key.effort },
    });
    w.clock.now = at(start + 1);
    w.log.opened(turn, projectId, facts(turn.id, { unit: 'slice' }));
    w.clock.now = at(start + 2);
    w.end(turn, at(start + 2), { input: 100, output: 0, cacheRead: null, cacheWrite: null });
    w.log.settled(turn.id);
    w.clock.now = at(start + 3);
    w.reading(at(start + 3), after, windowId);
    w.log.sweep();
  };
  measured(0, 'weekly', 40, 39);
  measured(30, 'five-hour', 30, 10);
  assert.deepEqual(w.log.samples(key), {
    samples: [
      { tokens: 100, percent: 20 },
      { tokens: 100, percent: null },
    ],
    window: 'five-hour',
  });
});

// Claim: each route keeps its own samples (ADR 0075). A second account's turn is paired on that
// account's own readings, its forecast reads only its own rows, and the first sign-in's reads none
// of them. Another account's turn inside the bracket spends none of this account's allowance, so
// the pair still stands. A second account with no history, such as one forgotten and added
// again, reads none and never the first sign-in's, and a turn on an API connection records
// nothing.
test('a second account forecasts from its own samples and never from the first sign-in', (t) => {
  const f = usageLog(t);
  const connection = (connectionId: string, change: Partial<Connection> = {}): Connection => ({
    connectionId,
    family: 'anthropic',
    backend: 'native-client',
    billingMode: 'subscription',
    profileId: `account-${connectionId.slice(-2)}`,
    keepConnected: true,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'subscription',
    observedAt: at(0),
    identity: 'two@example.test',
    ...change,
  });
  const two = connection(id('con', 2));
  const idle = connection(id('con', 3), { identity: 'three@example.test' });
  const api = connection(id('con', 4), { billingMode: 'api', observedMode: 'api' });
  const accountReading = (time: string, percent: number) =>
    f.store.transaction(() =>
      f.store.putConnectionUsage(
        two.connectionId,
        [
          {
            windowId: 'five-hour',
            label: 'Five-hour',
            percent,
            resetsAt: RESET,
            observedAt: time,
            scope: 'provider',
          },
        ],
        time,
      ),
    );
  f.store.transaction(() => {
    for (const value of [two, idle, api]) f.store.putConnection(value, at(0));
  });
  const ran = (start: number, tokens: number, connectionId?: string) => {
    f.clock.now = at(start);
    const turn = f.turn(at(start), connectionId ? { connectionId } : {});
    f.log.opened(turn, projectId, facts(turn.id));
    f.clock.now = at(start + 2);
    f.end(turn, at(start + 2), { input: tokens, output: 0, cacheRead: null, cacheWrite: null });
    f.log.settled(turn.id);
    return turn.id;
  };
  f.reading(at(-1), 80);
  ran(0, 100);
  f.reading(at(3), 70);
  f.log.sweep();
  accountReading(at(9), 50);
  ran(10, 300, two.connectionId);
  // The first sign-in runs a turn inside account 2's bracket.
  f.end(f.turn(at(11)), at(12), { input: 1, output: 0, cacheRead: null, cacheWrite: null });
  f.clock.now = at(13);
  accountReading(at(13), 45);
  f.log.sweep();
  const apiTurn = ran(20, 900, api.connectionId);
  assert.equal(f.row(apiTurn), undefined);

  const key: UsageKey = {
    family: 'anthropic',
    model: 'anthropic-model',
    effort: 'default',
    graph: 'solo',
    flight: 'glide',
    unit: 'send',
  };
  const rows = [
    ['first sign-in', null, [{ tokens: 100, percent: 10 }]],
    ['account 2', two, [{ tokens: 300, percent: 5 }]],
    ['account 3, no history', idle, []],
  ] as const;
  for (const [name, route, samples] of rows) {
    assert.deepEqual(f.log.samples(key, route).samples, samples, name);
    assert.equal(
      f.log.rate('anthropic', key.model, route).window,
      samples[0]?.percent ? 'five-hour' : null,
      name,
    );
  }
});

// Claim: a second account's sign-in epoch moves on only when its client reports another identity
// than the one before (ADR 0075), and its forecast then counts no percent from the turns before.
// The same identity in another case keeps the epoch. The row's account names the connection and
// the epoch, never the identity, since rows reach the results export.
test('a second account signed in to another identity counts no percent from the account before', (t) => {
  const f = usageLog(t);
  const two: Connection = {
    connectionId: id('con', 2),
    family: 'anthropic',
    backend: 'native-client',
    billingMode: 'subscription',
    profileId: 'account-02',
    keepConnected: true,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'subscription',
    observedAt: at(0),
  };
  const signedIn = (identity: string) =>
    f.store.transaction(() => f.store.putConnection({ ...two, identity }, f.clock.now));
  const reading = (time: string, percent: number) =>
    f.store.transaction(() =>
      f.store.putConnectionUsage(
        two.connectionId,
        [{ windowId: 'five-hour', label: 'Five-hour', percent, resetsAt: RESET, observedAt: time }],
        time,
      ),
    );
  const ran = (start: number, tokens: number) => {
    reading(at(start - 1), 80);
    f.clock.now = at(start);
    const turn = f.turn(at(start), { connectionId: two.connectionId });
    f.log.opened(turn, projectId, facts(turn.id));
    f.clock.now = at(start + 2);
    f.end(turn, at(start + 2), { input: tokens, output: 0, cacheRead: null, cacheWrite: null });
    f.log.settled(turn.id);
    reading(at(start + 3), 70);
    f.log.sweep();
    return f.row(turn.id)?.account;
  };
  const key: UsageKey = {
    family: 'anthropic',
    model: 'anthropic-model',
    effort: 'default',
    graph: 'solo',
    flight: 'glide',
    unit: 'send',
  };
  const forecast = () => [
    f.log.samples(key, two).samples,
    f.log.rate('anthropic', key.model, two).window,
  ];

  signedIn('two@example.test');
  assert.equal(ran(0, 100), `${two.connectionId}#0`);
  signedIn('TWO@example.test');
  assert.deepEqual(forecast(), [[{ tokens: 100, percent: 10 }], 'five-hour']);

  signedIn('other@example.test');
  assert.deepEqual(forecast(), [[{ tokens: 100, percent: null }], null]);
  assert.equal(ran(10, 200), `${two.connectionId}#1`);
  assert.deepEqual(forecast(), [
    [
      { tokens: 200, percent: 10 },
      { tokens: 100, percent: null },
    ],
    'five-hour',
  ]);

  // The other account's reading arrives after a turn that started on the one before.
  reading(at(19), 80);
  f.clock.now = at(20);
  const crossed = f.turn(at(20), { connectionId: two.connectionId });
  f.log.opened(crossed, projectId, facts(crossed.id));
  signedIn('third@example.test');
  f.clock.now = at(22);
  f.end(crossed, at(22), { input: 300, output: 0, cacheRead: null, cacheWrite: null });
  reading(at(23), 70);
  f.log.settled(crossed.id);
  assert.equal(f.row(crossed.id)?.pair, 'lost');
});

test('a weekly preview pair needs two readings on the same sign-in', (t) => {
  for (const mode of ['idle', 'prompt', 'sign-out']) {
    const f = usageLog(t);
    const update = (observedAt: string) =>
      f.store.transaction(() =>
        f.store.putXaiSetup({
          ...f.store.xaiSetup(),
          enabled: true,
          acknowledged: true,
          connected: true,
          usage: { remainingPercent: 44, resetsAt: RESET, observedAt },
        }),
      );
    update(at(-1));
    const turn = f.turn(at(0), { selection: { family: 'xai', model: 'model', effort: 'default' } });
    f.log.opened(turn, projectId, facts(turn.id));
    f.clock.now = at(2);
    if (mode === 'prompt')
      f.log.afterPrompt(turn.id, { observedAt: at(1), remainingPercent: 43, resetsAt: RESET });
    f.end(turn, at(2), { input: 100, output: 10, cacheRead: null, cacheWrite: null });
    f.log.settled(turn.id);
    if (mode === 'prompt') {
      assert.equal(f.row(turn.id)?.pair, 'stands');
      assert.equal(f.row(turn.id)?.after?.value, 43);
      continue;
    }
    assert.equal(f.row(turn.id)?.pair, 'open');
    if (mode === 'sign-out') f.store.transaction(() => f.store.signedOutUsage('xai', at(3)));
    f.clock.now = at(5);
    update(at(5));
    f.log.sweep();
    assert.equal(f.row(turn.id)?.pair, mode === 'sign-out' ? 'lost' : 'stands');
  }
});

test('consecutive preview turns can share a billing reading while another prompt costs the pair', (t) => {
  for (const mode of ['alone', 'missing', 'overlap', 'increase']) {
    const f = usageLog(t);
    const selection = { family: 'xai', model: 'model', effort: 'default' } as const;
    const tokens = { input: 100, output: 10, cacheRead: null, cacheWrite: null };
    const report = (minute: number, remainingPercent: number) => {
      const usage = { observedAt: at(minute), remainingPercent, resetsAt: RESET };
      f.store.transaction(() =>
        f.store.putXaiSetup({
          ...f.store.xaiSetup(),
          enabled: true,
          acknowledged: true,
          connected: true,
          usage,
        }),
      );
      return usage;
    };
    if (mode !== 'missing') report(-1, mode === 'increase' ? 2 : 44);
    for (const minute of [0, 2, 4]) {
      f.clock.now = at(minute);
      const turn = f.turn(f.clock.now, { selection });
      f.log.opened(turn, projectId, facts(turn.id));
      if (mode === 'overlap' && minute === 0)
        f.end(f.turn(at(0.2), { selection }), at(0.8), tokens);
      f.log.afterPrompt(turn.id, report(minute + 1, 43 - minute));
      f.clock.now = at(minute + 1.01);
      f.end(turn, f.clock.now, tokens);
      f.log.settled(turn.id);
      const lost = minute === 0 && mode !== 'alone';
      assert.equal(f.row(turn.id)?.pair, lost ? 'lost' : 'stands', `${mode} at ${minute}`);
    }
  }
});
