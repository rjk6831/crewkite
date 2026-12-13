import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, type TestContext, test } from 'node:test';
import { ChatCrewSchema, ChatTurnSchema } from '@crewkite/contracts';
import { main } from './cli.ts';
import {
  crewRecord,
  crewSetup,
  insidePlanProblem,
  parseCrew,
  SCRIPTED_CREW,
  scriptedLimits,
  scriptedSecondAccounts,
  secondAccountsProblem,
  withScriptedLimits,
} from './crew.ts';
import { TaskSchema } from './manifest.ts';
import { RunReportSchema, renderComparison, renderMarkdown } from './report.ts';
import { runBench } from './runner.ts';
import { oraclePlan } from './scripted.ts';
import { createWorkDirectory } from './workspace.ts';

// A small repository stands in for any project: a base where a.txt is wrong and a solution commit
// that fixes it. Four tasks read it. The scripted limits hit them in turn: none, OpenAI account 1
// only, both first sign-ins, and the reviewer step on every first sign-in.

type Cleanup = Pick<TestContext, 'after'>;

function repository(t: Cleanup) {
  const directory = mkdtempSync(join(tmpdir(), 'bench-crew-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, 'project');
  const run = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        project,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  mkdirSync(project, { recursive: true });
  run('init', '-q');
  writeFileSync(join(project, 'a.txt'), 'wrong\n');
  writeFileSync(
    join(project, 'check.mjs'),
    "import { readFileSync } from 'node:fs';\nprocess.exit(readFileSync('a.txt', 'utf8') === 'right\\n' ? 0 : 1);\n",
  );
  run('add', '-A');
  run('commit', '-q', '-m', 'base');
  const base = run('rev-parse', 'HEAD');
  writeFileSync(join(project, 'a.txt'), 'right\n');
  run('add', '-A');
  run('commit', '-q', '-m', 'solution');
  const solution = run('rev-parse', 'HEAD');
  const tasks = ['no-limit', 'one-account-capped', 'both-capped', 'reviewer-capped'].map((id) =>
    TaskSchema.parse({
      id,
      title: `Fixture task ${id}`,
      repository: project,
      base,
      solution,
      text: 'Make a.txt hold the word right on one line.',
      difficulty: 'easy',
      tags: ['fixture'],
      checks: [{ name: 'a', command: 'node', args: ['check.mjs'] }],
    }),
  );
  return { directory, project, tasks };
}

async function crewRun(
  t: Cleanup,
  configuration: 'crew' | 'crew-two-accounts',
  options: { only?: string; confirm?: (question: string) => Promise<boolean> } = {},
): Promise<ReturnType<typeof RunReportSchema.parse>> {
  const { project, tasks } = repository(t);
  const work = createWorkDirectory();
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const report = await runBench({
    self: project,
    workDirectory: work,
    selection: SCRIPTED_CREW.members[0]?.selection ?? assert.fail('the crew has a builder'),
    crew: crewSetup(SCRIPTED_CREW, configuration),
    tasks: options.only ? tasks.filter((task) => task.id === options.only) : tasks,
    ...(options.confirm ? { confirm: options.confirm } : {}),
    scripted: oraclePlan(project),
    scriptedCapped: scriptedLimits((task) => tasks.indexOf(task)),
    timeoutMs: 120_000,
    runId: `fixture-${configuration}`,
    configuration,
    now: Date.now,
  });
  return RunReportSchema.parse(JSON.parse(JSON.stringify(report)));
}

const accounts = (report: Awaited<ReturnType<typeof crewRun>>, taskId: string) =>
  report.results
    .find((result) => result.taskId === taskId)
    ?.crew?.turns.map((turn) => `${turn.role} ${turn.family} ${turn.account} ${turn.stopReason}`);

describe('a crew with one account per provider', () => {
  let report: Awaited<ReturnType<typeof crewRun>>;
  const cleanups: (() => void)[] = [];
  before(async () => {
    report = await crewRun({ after: (fn) => void cleanups.push(fn as () => void) }, 'crew');
  });
  after(() => {
    for (const fn of cleanups) fn();
  });

  test('hands a capped builder to the next provider and records the account of every turn', () => {
    assert.equal(report.mode, 'scripted');
    assert.equal(report.crew?.secondAccounts, false);
    assert.deepEqual(accounts(report, 'no-limit'), [
      'assistant openai 1 done',
      'reviewer anthropic 1 done',
    ]);
    // OpenAI account 1 is at its limit, so the controller moves the message to Anthropic on its own.
    assert.deepEqual(accounts(report, 'one-account-capped'), [
      'assistant openai 1 limit',
      'assistant anthropic 1 done',
      'reviewer anthropic 1 done',
    ]);
    const moved = report.results.find((result) => result.taskId === 'one-account-capped');
    assert.equal(moved?.outcome, 'passed');
    assert.deepEqual(moved?.crew?.handoffs, [
      {
        afterSequence: 0,
        from: { family: 'openai', account: 1 },
        to: { family: 'anthropic', account: 1 },
        how: 'automatic',
      },
    ]);
    assert.deepEqual(moved?.crew?.choices, []);
    assert.equal(moved?.stalls?.length, 1);
    assert.equal(moved?.stalls?.[0]?.end, 'resumed');
    assert.equal(moved?.spendUsd, 0);
  });

  test('leaves a task unsolved when every provider is at its limit, and its stall stays open', () => {
    const stuck = report.results.find((result) => result.taskId === 'both-capped');
    assert.equal(stuck?.outcome, 'failed');
    assert.deepEqual(stuck?.crew?.choices, []);
    assert.equal(stuck?.crew?.turns.at(-1)?.stopReason, 'limit');
    assert.equal(stuck?.stalls?.at(-1)?.end, 'run-ended');
  });

  test('checks the work when the builder finished and a later step stopped at a limit', () => {
    const task = report.results.find((result) => result.taskId === 'reviewer-capped');
    assert.deepEqual(accounts(report, 'reviewer-capped'), [
      'assistant openai 1 done',
      'reviewer anthropic 1 limit',
      'reviewer openai 1 limit',
    ]);
    assert.equal(task?.turn.state, 'failed');
    assert.equal(task?.outcome, 'passed');
  });
});

test('a live run asks before Continue on set 2 and sends it only on a yes, recorded as the person', async (t) => {
  const questions: string[] = [];
  const asked = (answer: boolean) => async (question: string) => {
    questions.push(question);
    return answer;
  };
  const yes = await crewRun(t, 'crew-two-accounts', { only: 'both-capped', confirm: asked(true) });
  const no = await crewRun(t, 'crew-two-accounts', { only: 'both-capped', confirm: asked(false) });
  assert.equal(questions.length, 2);
  assert.match(
    questions[0] ?? '',
    /both-capped: every provider in set 1 is at a limit\. Continue on set 2\?/,
  );
  assert.match(yes.crew?.choiceRule ?? '', /Continue on set 2/);

  const sent = yes.results[0];
  assert.equal(sent?.outcome, 'passed');
  assert.deepEqual(sent?.crew?.choices, [
    { kind: 'continue-on-set', set: 2, afterSequence: 1, source: 'person' },
  ]);
  assert.equal(sent?.crew?.handoffs.at(-1)?.how, 'person');

  // No answer moves nothing: the task ends at the limit and the stall stays open.
  const held = no.results[0];
  assert.equal(held?.outcome, 'failed');
  assert.deepEqual(held?.crew?.choices, []);
  assert.equal(held?.stalls?.at(-1)?.end, 'run-ended');
});

test('a scripted run answers set 2 for the person once and says so in the file, the table and the comparison', async (t) => {
  const report = await crewRun(t, 'crew-two-accounts');
  assert.match(report.crew?.choiceRule ?? '', /scripted run answers yes/);
  const task = report.results.find((result) => result.taskId === 'both-capped');
  assert.deepEqual(accounts(report, 'both-capped'), [
    'assistant openai 1 limit',
    'assistant anthropic 1 limit',
    'assistant anthropic 2 done',
    'reviewer anthropic 2 done',
  ]);
  assert.equal(task?.outcome, 'passed');
  assert.deepEqual(task?.crew?.choices, [
    { kind: 'continue-on-set', set: 2, afterSequence: 1, source: 'scripted-click' },
  ]);
  assert.deepEqual(
    task?.crew?.handoffs.map((move) => [move.from.account, move.to.account, move.how]),
    [
      [1, 1, 'automatic'],
      [1, 2, 'scripted-click'],
    ],
  );
  const clicked = report.results.flatMap((result) =>
    result.crew?.choices.length ? [result.taskId] : [],
  );
  assert.ok(clicked.includes('both-capped'));
  assert.match(renderMarkdown(report), /Crew scripted crew\. Mode scripted/);
  assert.match(renderMarkdown(report), /answered by the scripted run/);
  assert.match(
    renderComparison([report]),
    new RegExp(`\\(scripted\\) \\(${clicked.length} scripted set 2 clicks\\)`),
  );
});

test('a dry run lists each launch with its accounts and starts nothing', async (t) => {
  const { directory, tasks } = repository(t);
  const folder = join(directory, 'tasks');
  mkdirSync(folder);
  for (const task of tasks) writeFileSync(join(folder, `${task.id}.json`), JSON.stringify(task));
  const lines: string[] = [];
  // A run makes its work folder under the temporary directory, so a fresh one shows if it did.
  const scratch = mkdtempSync(join(tmpdir(), 'bench-dry-'));
  const priorTmp = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  t.after(() => {
    if (priorTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmp;
    rmSync(scratch, { recursive: true, force: true });
  });
  const status = await main(
    [
      '--configuration',
      'crew-two-accounts',
      '--scripted',
      '--dry-run',
      '--tasks',
      'no-limit,not-a-task',
      '--tasks-dir',
      folder,
    ],
    (line) => lines.push(line),
  );
  assert.equal(status, 0);
  const text = lines.join('\n');
  assert.match(text, /Nothing was started/);
  assert.match(
    text,
    /builder\s+openai scripted-openai default\. Set 1: OpenAI account 1, the first sign-in, set 2: OpenAI account 2/,
  );
  assert.match(text, /no-limit: builder on OpenAI account 1, reviewer on Anthropic account 1/);
  assert.match(text, /Left out before the run: not-a-task \(unknown-task\)/);
  // No work folder was made, so no controller, home or client was started either.
  assert.deepEqual(readdirSync(scratch), []);
});

test('a recipe needs its roles and a second account needs a provider that takes one', () => {
  const withOrchestrator = JSON.stringify({
    ...SCRIPTED_CREW,
    members: [
      ...SCRIPTED_CREW.members,
      { role: 'orchestrator', selection: { family: 'openai', model: 'm', effort: 'default' } },
    ],
  });
  assert.throws(
    () => parseCrew(JSON.stringify({ ...SCRIPTED_CREW, graph: {} })),
    /needs an orchestrator/,
  );
  assert.throws(
    () =>
      parseCrew(
        JSON.stringify({
          ...JSON.parse(withOrchestrator),
          graph: { steps: { challenge: { when: 'end' } } },
        }),
      ),
    /needs its role/,
  );
  const google = ChatCrewSchema.parse({
    name: 'google only',
    members: [{ role: 'builder', selection: { family: 'google', model: 'm' } }],
  });
  assert.throws(() => crewSetup(google, 'crew-two-accounts'), /no provider that takes a second/);
});

test('a home without a ready second account, or with credit spending on, is refused before the run', () => {
  const [openai, anthropic] = scriptedSecondAccounts('2026-12-12T00:00:00.000Z');
  assert.ok(openai && anthropic);
  const both = ['openai', 'anthropic'] as const;
  const cases = [
    { name: 'both second accounts ready', connections: [openai, anthropic], problem: null },
    {
      name: 'one second account missing',
      connections: [openai],
      problem: /No ready second account for Anthropic/,
    },
    {
      name: 'a second account that needs attention',
      connections: [openai, { ...anthropic, readiness: 'needs-attention' as const }],
      problem: /No ready second account for Anthropic/,
    },
    {
      name: 'a second account whose client reports an API key',
      connections: [{ ...openai, observedMode: 'api' as const }, anthropic],
      problem: /No ready second account for OpenAI/,
    },
  ];
  for (const item of cases) {
    const found = secondAccountsProblem({ connections: item.connections }, both);
    if (item.problem) assert.match(found ?? '', item.problem, item.name);
    else assert.equal(found, null, item.name);
  }
  // Spend beyond the plan is zero only while no account may spend credits.
  const catalog = (creditSpending: boolean) => ({
    families: [{ family: 'openai' as const, creditSpending }],
  });
  assert.equal(insidePlanProblem(catalog(false), { connections: [openai] }), null);
  assert.match(insidePlanProblem(catalog(true), { connections: [] }) ?? '', /OpenAI/);
  assert.match(
    insidePlanProblem(catalog(false), { connections: [{ ...anthropic, creditSpending: true }] }) ??
      '',
    /Anthropic account 2/,
  );
});

test('a live run refuses a home the environment does not name, before it starts anything', async (t) => {
  const { directory } = repository(t);
  const crew = join(directory, 'crew.json');
  writeFileSync(crew, JSON.stringify(SCRIPTED_CREW));
  const home = join(directory, 'home');
  mkdirSync(home);
  const prior = process.env.CREWKITE_HOME;
  const written: unknown[] = [];
  const error = console.error;
  console.error = (...line: unknown[]) => void written.push(line[0]);
  t.after(() => {
    console.error = error;
    if (prior === undefined) delete process.env.CREWKITE_HOME;
    else process.env.CREWKITE_HOME = prior;
  });
  for (const named of [undefined, join(directory, 'other')]) {
    if (named === undefined) delete process.env.CREWKITE_HOME;
    else process.env.CREWKITE_HOME = named;
    const status = await main([
      '--configuration',
      'crew',
      '--crew',
      crew,
      '--home',
      home,
      '--tasks',
      'all',
    ]);
    assert.equal(status, 2);
  }
  assert.equal(written.length, 2);
  for (const line of written)
    assert.match(String(line), /Set CREWKITE_HOME to .*home for this run/);
});

test('a recipe assigns the writing lane and records its review and closing challenge', async (t) => {
  const { project, tasks } = repository(t);
  const work = createWorkDirectory();
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const [builder, reviewer] = SCRIPTED_CREW.members;
  assert.ok(builder && reviewer);
  const crew = parseCrew(
    JSON.stringify({
      name: 'Tiered',
      members: [
        { role: 'orchestrator', selection: builder.selection },
        { ...builder, name: 'Regular' },
        reviewer,
        { role: 'challenger', selection: builder.selection },
      ],
      builders: [{ name: 'Heavy', selection: reviewer.selection }],
      graph: { assign: [{ when: { difficulty: 'easy' }, to: 'Heavy' }] },
    }),
  );
  const report = RunReportSchema.parse(
    await runBench({
      self: project,
      workDirectory: work,
      selection: builder.selection,
      crew: crewSetup(crew, 'crew'),
      tasks: tasks.slice(0, 1),
      scripted: oraclePlan(project),
      timeoutMs: 15000,
      runId: 'recipe',
      now: Date.now,
    }),
  );
  const result = report.results[0];
  assert.equal(result?.outcome, 'passed', JSON.stringify(result));
  assert.deepEqual(
    result.crew?.turns.map(({ role, slice, family, step, findings }) => [
      role,
      slice,
      family,
      step,
      findings,
    ]),
    [
      ['orchestrator', undefined, 'openai', 'orchestrator', null],
      ['assistant', 1, 'anthropic', 'assistant', null],
      ['reviewer', 1, 'anthropic', 'reviewer', 0],
      ['reviewer', undefined, 'anthropic', 'final-review', 0],
      ['challenger', undefined, 'openai', 'end-challenge', 0],
    ],
  );
  assert.equal(result.tokensIn, 5000);
  assert.equal(result.tokensOut, 1000);
});

test('Solo counts gate fixes and a failed visible check cannot pass on grading alone', async (t) => {
  const { project, tasks } = repository(t);
  const item = tasks[0];
  assert.ok(item);
  const visible = {
    ...item,
    visibleChecks: ['node check.mjs'],
    checks: [{ name: 'grade', command: 'node', args: ['-e', 'process.exit(0)'] }],
  };
  assert.throws(() => TaskSchema.parse({ ...visible, hidden: ['check.mjs'] }), /hidden paths/);
  const report = await runBench({
    self: project,
    workDirectory: createWorkDirectory(),
    selection: { family: 'openai', model: 'scripted-openai', effort: 'default' },
    tasks: [
      TaskSchema.parse({ ...visible, id: 'fixed' }),
      TaskSchema.parse(visible),
      TaskSchema.parse({ ...visible, id: 'capped-fix' }),
    ],
    scripted: withScriptedLimits(
      (task, role, route) => ({
        ...(role === 'fixer' && task.id === 'fixed'
          ? oraclePlan(project)(task, 'assistant', route)
          : { steps: [{ kind: 'text', itemId: 'reply', chunks: ['No change.'] }] }),
        tokens: { in: 20, out: 10 },
      }),
      (task, _route, role) => task.id === 'capped-fix' && role === 'fixer',
    ),
    timeoutMs: 30000,
    runId: 'checks',
    now: Date.now,
  });
  assert.deepEqual(
    report.results.map((row) => [row.outcome, row.checks[0]?.passed]),
    [
      ['passed', true],
      ['failed', true],
      ['failed', true],
    ],
    JSON.stringify(report.results),
  );
  assert.equal(report.results[0]?.tokensIn, 40);
  assert.equal(report.results[0]?.tokensOut, 20);
});

test('read-only lanes contribute tokens and overlapping turns count once toward elapsed time', () => {
  const lane = (sequence: number, role: 'ask' | 'assistant', start: number, end: number) =>
    ChatTurnSchema.parse({
      id: `trn_${String(sequence).padStart(26, '0')}`,
      taskId: `tsk_${'0'.repeat(26)}`,
      userMessageId: `msg_${'0'.repeat(26)}`,
      assistantMessageId: null,
      failure: null,
      sequence,
      role,
      slice: sequence + 1,
      selection: { family: 'openai', model: 'model-a', effort: 'medium' },
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(end).toISOString(),
      state: 'done',
      tokens: { input: 10, output: 4, cacheRead: null, cacheWrite: null },
      spend: null,
    });
  const result = crewRecord(
    [lane(0, 'assistant', 0, 100), lane(1, 'ask', 50, 125), lane(2, 'assistant', 250, 300)],
    [],
    new Date(300).toISOString(),
    [],
  );
  assert.equal(result.crew.turns.length, 3);
  assert.equal(result.tokensIn, 30);
  assert.equal(result.wallMs, 175);
  const skew = crewRecord(
    [lane(0, 'assistant', 100, 200), lane(1, 'ask', 0, 150)],
    [],
    new Date(200).toISOString(),
    [],
  );
  assert.equal(skew.wallMs, 200);
  assert.deepEqual(
    skew.crew.turns.map((turn) => turn.sequence),
    [0, 1],
  );
});
