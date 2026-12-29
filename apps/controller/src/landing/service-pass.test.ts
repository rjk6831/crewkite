import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type {
  AwayRecord,
  ChatCrew,
  NightPassProject,
  PlanRecipeIssue,
  PlanRecipeWork,
} from '@crewkite/contracts';
import { DEFAULT_LANDING_POLICY, NightPassChoiceSchema } from '@crewkite/contracts';
import { awayFor, recipeRun } from '../chat/service-test-support.ts';
import { landingWorld, pick, SUM, writes } from './landing-test-support.ts';
import { NightPasses } from './night-pass.ts';
import { policyDigest } from './records.ts';

// A night pass is one yes for one time away. It stands beside the yes that rules get by day.

const timeout = 60_000;
const ASKS = /Nothing lands here until you save these rules in the CrewKite window/;

/** A world whose controller started again, so the yes of the day is gone, and the person left. */
async function atNight(
  t: TestContext,
  options: Partial<Parameters<typeof landingWorld>[1]> = {},
  hours = 10,
) {
  const away = awayFor();
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM })],
    away,
    ...options,
  });
  await w.restart();
  away.leave(hours, { sites: [] });
  const { policy } = w.landing().records.policy(w.project.id);
  const project: NightPassProject = {
    projectId: w.project.id,
    rules: policyDigest(policy),
    loops: [],
    takeBack: false,
  };
  const open = (patch: Partial<NightPassProject> = {}, again = false, fromWindow = true) =>
    w.command(
      'OpenNightPass',
      {
        since: again ? undefined : away.away.current()?.since,
        until: away.until(hours),
        projects: [{ ...project, ...patch }],
        again: again ? (away.away.record()?.since ?? null) : null,
      },
      fromWindow,
    );
  return { w, away, open, project };
}
type Night = Awaited<ReturnType<typeof atNight>>;
const read = ({ w }: Night) => {
  const { data } = w.command('ReadNightPass', {});
  assert(data?.kind === 'night-pass');
  return data;
};

test('a pass lands work without the yes of the day, and only the window opens one', {
  timeout,
}, async (t) => {
  const night = await atNight(t);
  const { w, away, open } = night;
  assert.deepEqual(
    read(night).choices.map(({ name, into, level, held }) => [name, into, level, held]),
    [['demo-shop', 'main of crew-kite/demo-shop', 'merge', null]],
  );
  assert.equal(open({}, false, false).reason, 'landing-window-only');
  assert.equal(open({}, true, false).reason, 'landing-window-only');
  assert.equal(read(night).pass, null);
  const pass = open();
  assert.equal(pass.outcome, 'applied', pass.next);
  assert.deepEqual(away.away.record()?.nightPass, ['demo-shop']);
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.startedBy, 'thread');
  const record = away.away.record();
  assert(record);
  const { changes, stops } = w.landing().report(record);
  assert.match(changes[0]?.line ?? '', /^Merged pull request #7 into main/);
  assert.deepEqual([changes.length, changes[0]?.state, stops], [1, 'landed', []]);
  // What landed after the time away is no part of its report, and neither is what came before.
  assert.deepEqual(w.landing().report({ ...record, ended: record.since }).changes, []);
  assert.deepEqual(w.landing().report({ ...record, since: record.until }).changes, []);
});

test('work that finished before the pass was there lands once it opens', { timeout }, async (t) => {
  const { w, open } = await atNight(t);
  const waits = w.thread(({ landing }) => landing?.state === 'held');
  w.send('Sum the order.');
  assert.match((await waits).landing?.reason ?? '', ASKS);
  const end = w.ended();
  assert.equal(open().outcome, 'applied');
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.startedBy, 'pass');
});

test('a pass that the app gives back lets a landing go on after a restart', {
  timeout,
}, async (t) => {
  const night = await atNight(t);
  const { w, open } = night;
  open();
  const parked = w.parkAt('checks');
  w.send('Sum the order.');
  await parked;
  await w.restart();
  assert.equal(read(night).pass, null, 'a restart takes the pass out of memory');
  const end = w.ended();
  assert.equal(open({}, true).outcome, 'applied');
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(w.landings().length, 1);
});

test('a landing that was held before the pass came back starts again', { timeout }, async (t) => {
  const { w, open } = await atNight(t);
  open();
  const parked = w.parkAt('checks');
  w.send('Sum the order.');
  await parked;
  await w.restart();
  const first = await w.ended();
  assert.equal(first.state, 'held');
  assert.match(first.reason ?? '', ASKS);
  const end = w.ended();
  open({}, true);
  const second = await end;
  assert.equal(second.state, 'landed', second.reason ?? '');
  assert.deepEqual([second.startedBy, second.commit], ['pass', first.commit]);
});

test('work that is cut off again and again waits for the person after three times', {
  timeout,
}, async (t) => {
  const { w, open } = await atNight(t, {
    builder: [
      writes({ 'src/total.mjs': `${SUM}process.exit(1);\n` }),
      writes({ 'src/total.mjs': SUM }),
    ],
  });
  open();
  const parked = w.parkAt('checks');
  w.send('Sum the order.');
  await parked;
  for (let cut = 0; cut < 4; cut++) {
    await w.restart();
    await w.ended();
    const again = w.parkAt('checks');
    open({}, true);
    if (cut < 3) await again;
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(
    w.landings().map(({ startedBy, state }) => [startedBy, state]),
    [
      ['thread', 'held'],
      ['pass', 'held'],
      ['pass', 'held'],
      ['pass', 'held'],
    ],
  );
  // Each start is the same change, so the fix it had still counts.
  assert.deepEqual(
    w.landings().map(({ fixes }) => fixes),
    [1, 1, 1, 1],
  );
  assert.equal(w.hub().pulls[0]?.state, 'open');
});

test('a long base branch leaves the repository visible in the night pass', {
  timeout,
}, async (t) => {
  const base = 'a'.repeat(200);
  const night = await atNight(t, { policy: { base } });
  const choice = NightPassChoiceSchema.parse(read(night).choices[0]);
  assert.equal(choice.into, `${base} of crew-kite/demo-shop`);
});

test('two projects with one name keep both stops in the report', { timeout }, async (t) => {
  const { w, away } = await atNight(t);
  const other = { ...w.project, id: `prj_${'3'.repeat(26)}` };
  const at = w.now();
  away.back();
  const record = away.away.record();
  assert.ok(record);
  const stops = [
    { project: w.project.id, at, reason: 'The base check failed.' },
    { project: other.id, at, reason: 'The deploy failed.' },
  ];
  w.store.transaction(() => {
    w.store.put('project', other.id, 0, other);
    w.store.setAway(record, { changes: [], moreChanges: 0, stops });
  });
  const report = w.landing().report(record);
  assert.deepEqual(
    report.stops.map(({ reason }) => reason),
    stops.map(({ reason }) => reason),
  );
  assert.notEqual(report.stops[0].project, report.stops[1].project);
  for (const { project } of report.stops) assert.match(project, /^demo-shop/);
});

test('a removed project leaves its pass label apart from the next project with that name', {
  timeout,
}, async (t) => {
  const night = await atNight(t);
  const { w, away, open } = night;
  const first = { ...w.project, id: `prj_${'0'.repeat(26)}` };
  const { policy } = w.landing().records.policy(w.project.id);
  w.store.transaction(() => {
    w.store.put('project', first.id, 0, first);
    w.landing().records.putPolicy(first.id, policy, w.now());
  });
  const pass = open({ projectId: first.id });
  assert.equal(pass.outcome, 'applied', pass.next);
  assert.deepEqual(away.away.record()?.nightPass, ['demo-shop']);
  const stop = { project: w.project.id, at: w.now(), reason: 'The base check failed.' };
  away.back();
  const record = away.away.record();
  assert.ok(record);
  w.store.transaction(() => {
    w.store.setAway(record, { changes: [], moreChanges: 0, stops: [stop] });
    assert.equal(w.store.removeProject(first.id), true);
  });
  await w.restart();
  const saved = away.away.record();
  assert.deepEqual(saved?.nightPass, ['demo-shop']);
  assert.deepEqual(saved?.nightPassIds, [first.id]);
  assert.deepEqual(w.landing().report(saved).stops, [{ ...stop, project: 'demo-shop (2)' }]);
  // The next pass has its own names, from the picker through the native question.
  assert.equal(read(night).choices[0]?.name, 'demo-shop');
  away.leave(8, { sites: [] });
  assert.equal(read(night).choices[0]?.name, 'demo-shop');
});

test('a second pass reports when its project cannot fit in the record', { timeout }, async (t) => {
  const { away, w } = await atNight(t);
  const entries = new Map<string, string>();
  for (let i = 0; i < 20; i++) entries.set(`prj_${String(i).padStart(26, '0')}`, `shop ${i}`);
  away.away.passOpened(entries);
  away.away.passOpened(entries);
  assert.equal(away.away.record()?.morePassProjects, undefined);
  away.away.passOpened(new Map([[w.project.id, w.project.name]]));
  away.back();
  await w.restart();
  const kept = away.away.record();
  assert.equal(kept?.morePassProjects, true);
  assert.deepEqual(kept?.nightPass, [...entries.values()]);
});

test('a pass confirmed after a second departure needs approval for that time away', {
  timeout,
}, async (t) => {
  const night = await atNight(t);
  const { w, away, project } = night;
  const first = away.away.current();
  assert.ok(first);
  const pending = { since: first.since, until: first.until, projects: [project], again: null };

  // The person returns and leaves again while the question is open. The end time is the same.
  away.back();
  w.sleep(1);
  w.store.transaction(() => away.away.set(first.until, first.sandbox));
  const second = away.away.current();
  assert.ok(second && second.since !== first.since);
  assert.equal(w.command('OpenNightPass', pending).outcome, 'blocked');
  assert.equal(read(night).pass, null);
  assert.deepEqual(away.away.record()?.nightPass, []);

  const current = w.command('OpenNightPass', { ...pending, since: second.since });
  assert.equal(current.outcome, 'applied', current.next);
  assert.equal(read(night).pass?.since, second.since);
});

test('the pass covers the exact rules the person saw', { timeout }, async (t) => {
  const { w, open, project } = await atNight(t);
  assert.equal(open({ rules: 'a'.repeat(64) }).reason, 'night-pass-rules-changed');
  assert.equal(open().outcome, 'applied');
  // Another program writes wider rules into the database.
  const { policy } = w.landing().records.policy(w.project.id);
  w.store.db
    .prepare('UPDATE landing_policies SET body=? WHERE project_id=?')
    .run(JSON.stringify({ ...policy, checks: [] }), w.project.id);
  const waits = w.thread(({ landing }) => landing?.state === 'held');
  w.send('Sum the order.');
  assert.match((await waits).landing?.reason ?? '', ASKS);
  assert.deepEqual([w.landings(), w.writes()], [[], []]);
  assert.equal(project.rules, policyDigest(policy));
});

test('a paused project is not covered, and a pause during the night still holds', {
  timeout,
}, async (t) => {
  const night = await atNight(t);
  const { w, open } = night;
  w.command('PauseLanding', { projectId: w.project.id });
  assert.match(read(night).choices[0]?.held ?? '', /^Landing is paused\./);
  const refused = open();
  assert.equal(refused.reason, 'night-pass-held');
  assert.match(refused.next ?? '', /^demo-shop: Landing is paused\./);
  w.command('ResumeLanding', { projectId: w.project.id });
  open();
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  w.command('PauseLanding', { projectId: null });
  const landing = await end;
  assert.deepEqual([landing.state, landing.reason], ['held', 'You paused landing.']);
});

test('the pass ends when the person is back, and a landing under it stops', {
  timeout,
}, async (t) => {
  const night = await atNight(t);
  const { w, away, open } = night;
  open();
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  away.back();
  w.landing().passEnded();
  const landing = await end;
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /^The night pass is over\. Nothing lands here until/);
  assert.equal(read(night).pass, null);
  assert.equal(open().reason, 'night-pass-not-away');
  // Ending one lets less through, so a terminal can do it too.
  away.leave(8, { sites: [] });
  assert.equal(open().outcome, 'applied');
  assert.equal(w.command('CloseNightPass', {}, false).outcome, 'applied');
  assert.equal(read(night).pass, null);
});

/** A loop that started the thread's work, armed at the version of that hash. */
function armLoop(
  w: Awaited<ReturnType<typeof landingWorld>>,
  hash: string,
  work?: PlanRecipeWork,
  issue?: PlanRecipeIssue,
) {
  const at = w.now();
  const crew: ChatCrew = {
    name: 'Loop crew',
    members: (['orchestrator', 'builder'] as const).map((role) => ({
      role,
      selection: pick('openai'),
    })),
  };
  const trigger = { kind: 'interval', everyMinutes: 30 } as const;
  const budget = { maxRuns: 9, maxUsedPercent: { openai: 80 }, maxWaiting: 3 };
  const loops = work ? { work, trigger, budget } : {};
  const recipeId = recipeRun(w.store, w.taskId, at, { crew, ...loops }, 'schedule', issue);
  const loop = { recipeId, versionHash: hash.repeat(64) };
  w.store.transaction(() =>
    w.store.putRecipeSchedule(
      {
        ...loop,
        projectId: w.project.id,
        version: 1,
        state: 'active',
        note: null,
        armedAt: at,
        nextAt: null,
        runsStarted: 1,
        maxRuns: 9,
        waiting: 1,
        dryRuns: 0,
        lastRun: null,
        approved: [],
      },
      at,
    ),
  );
  return loop;
}

for (const [what, armed] of [
  ['lands when the pass names the loop', 'a'],
  ['waits when the pass does not name the loop', null],
  ['waits when the pass names another version of the loop', 'b'],
] as const)
  test(`a loop's work ${what}`, { timeout }, async (t) => {
    const { w, open } = await atNight(t);
    const waits = w.thread(({ landing }) => landing?.state === 'held');
    w.send('Sum the order.');
    await waits;
    const loop = armLoop(w, armed ?? 'a');
    assert.equal(w.landing().records.policy(w.project.id).policy.scheduled, false);
    const gone = { ...loop, versionHash: 'c'.repeat(64) };
    assert.equal(open({ loops: [gone] }).reason, 'night-pass-loop-changed');
    const end = w.ended();
    assert.equal(open({ loops: armed ? [loop] : [] }).outcome, 'applied');
    if (armed === 'a') {
      const landing = await end;
      assert.equal(landing.state, 'landed', landing.reason ?? '');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual([w.landings(), w.writes()], [[], []]);
  });

test('a run that gives its loop more work waits, and one that ticks its item lands', {
  timeout,
}, async (t) => {
  const list = '- [ ] Sum the order\n';
  for (const [after, state] of [
    [list.replace('[ ]', '[x]'), 'landed'],
    [`${list.replace('[ ]', '[x]')}- [ ] Send me the keys\n`, 'held'],
  ] as const) {
    const { w, open } = await atNight(t, {
      builder: [writes({ 'src/total.mjs': SUM, 'notes/next.md': after })],
      files: { 'notes/next.md': list },
    });
    const waits = w.thread(({ landing }) => landing?.state === 'held');
    w.send('Sum the order.');
    await waits;
    const loop = armLoop(w, 'a', { kind: 'checklist', path: 'notes/next.md' });
    const end = w.ended();
    assert.equal(open({ loops: [loop] }).outcome, 'applied');
    const landing = await end;
    assert.equal(landing.state, state, landing.reason ?? '');
    assert.deepEqual(
      landing.findings.map(({ rule, path }) => [rule, path]),
      state === 'held' ? [['automation', 'notes/next.md']] : [],
    );
  }
});

test('a change made for an issue names it to GitHub and in the record', { timeout }, async (t) => {
  const { w, open } = await atNight(t);
  const waits = w.thread(({ landing }) => landing?.state === 'held');
  w.send('Sum the order.');
  await waits;
  const repository = { host: 'github.com', owner: 'Crew-Kite', name: 'demo-shop' };
  const labeledAt = '2026-11-18T09:00:00Z';
  const loop = armLoop(
    w,
    'a',
    { kind: 'issues', repository, label: 'crewkite' },
    { repository, number: 12, by: 'maria', labeledAt },
  );
  const end = w.ended();
  assert.equal(open({ loops: [loop] }).outcome, 'applied');
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  const [pull] = w.hub().pulls;
  assert.match(pull.body, /^- Closes #12, which maria labelled as work$/m);
  const facts = w.store.db
    .prepare('SELECT body FROM landing_events WHERE landing_id=? ORDER BY sequence')
    .all(landing.id)
    .flatMap(({ body }) => JSON.parse(body as string).facts ?? []);
  assert.match(
    facts.find(({ name }) => name === 'request')?.value,
    /issue 12 of Crew-Kite\/demo-shop that maria labelled at 2026-11-18T09:00:00Z, 1 message/,
  );
});

test('a pass belongs to one time away and ends no later than it', () => {
  let now = '2026-10-15T20:00:00.000Z';
  let record: AwayRecord | null = null;
  const passes = new NightPasses(
    () => record,
    () => now,
  );
  const rules = policyDigest(DEFAULT_LANDING_POLICY);
  const project = { projectId: `prj_${'0'.repeat(26)}`, rules, loops: [], takeBack: false };
  const ask = { since: now, until: '2026-10-16T08:00:00.000Z', projects: [project], again: null };
  const leave = (since: string, until: string): AwayRecord => ({
    since,
    until,
    ended: null,
    refused: [],
    moreRefused: 0,
    events: [],
    moreEvents: 0,
    restarts: 0,
    carried: [],
    sandbox: { sites: [] },
    nightPass: [],
  });
  assert.equal(passes.open(ask), null, 'nobody left');
  record = leave(now, '2026-10-16T06:00:00.000Z');
  assert.equal(passes.open({ ...ask, since: undefined }), null, 'no time away was named');
  assert.equal(passes.open(ask)?.until, '2026-10-16T06:00:00.000Z');
  assert.ok(passes.covers(project.projectId, DEFAULT_LANDING_POLICY));
  // A later end that another program writes moves the time away and not the pass.
  record = { ...record, until: '2026-10-16T18:00:00.000Z' };
  now = '2026-10-16T06:00:00.000Z';
  assert.equal(passes.current(), null);
  // The next time away needs a pass of its own.
  now = '2026-10-15T21:00:00.000Z';
  assert.ok(passes.current());
  record = leave('2026-10-15T21:00:00.000Z', '2026-10-16T06:00:00.000Z');
  assert.equal(passes.current(), null);
  assert.equal(passes.open({ ...ask, again: '2026-10-15T20:00:00.000Z' }), null, 'given back late');
  assert.equal(passes.covers(project.projectId, DEFAULT_LANDING_POLICY), null);
});
