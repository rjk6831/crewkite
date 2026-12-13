import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type ChatCheck,
  type ChatCheckRun,
  ChatCheckRunSchema,
  type ChatCrew,
  type ChatModelSelection,
  type ChatPlanState,
  catalogGraphs,
  dryRunGraph,
  type GraphPolicy,
  type PlanRecipeGraph,
  PlanRecipeGraphSchema,
  resolveGraphPolicy,
} from '@crewkite/contracts';
import { KINDS } from '../recipes/graph-model.ts';
import { catalogPreview } from './catalog-preview.ts';
import {
  catalogPolicy,
  chartPolicy,
  type GraphLayout,
  graphCost,
  graphLayout,
  graphSteps,
  type PlanTurn,
  planStates,
  resolvedGraphSlices,
  stagePolicy,
} from './graph-chart.ts';

const on = { family: 'openai', model: 'large-1', effort: 'default' } as const;
const deep = { family: 'anthropic', model: 'deep-1', effort: 'default' } as const;
const local = { family: 'local', model: 'local-27b', effort: 'default' } as const;

const crewOf = (
  roles: ChatCrew['members'][number]['role'][],
  selection: ChatModelSelection = on,
): ChatCrew => ({ name: 'Crew', members: roles.map((role) => ({ role, selection })) });
const tandem = crewOf(['orchestrator', 'builder', 'reviewer']);
const full = crewOf(['orchestrator', 'builder', 'reviewer', 'fixer', 'challenger']);
const ids = (policy: GraphPolicy) =>
  graphSteps(policy)
    .map((step) => step.id)
    .join(' ');
const backs = (policy: GraphPolicy) =>
  graphLayout(policy, 'compact')
    .edges.filter((edge) => edge.back)
    .map((edge) => `${edge.from}>${edge.to}`)
    .join(' ');

// Every step a layout draws sits inside the chart, no two overlap, the slice box holds exactly the
// steps that run per slice, a loop curves around the boxes inside the chart, and no two edges
// share a key.
function drawable(layout: GraphLayout, name: string) {
  const { steps, group, edges } = layout;
  for (const [index, step] of steps.entries()) {
    assert.ok(step.x >= 0 && step.x + step.w <= layout.width, `${name} ${step.id} x`);
    assert.ok(step.y >= 0 && step.y + step.h <= layout.height, `${name} ${step.id} y`);
    const next = steps[index + 1];
    if (next)
      assert.ok(
        layout.size === 'full' ? next.y >= step.y + step.h : next.x >= step.x + step.w,
        `${name} ${step.id} overlaps ${next.id}`,
      );
    const inside =
      !!group &&
      step.x >= group.x &&
      step.y >= group.y &&
      step.x + step.w <= group.x + group.w &&
      step.y + step.h <= group.y + group.h;
    assert.equal(inside, step.perSlice, `${name} ${step.id} in the slice box`);
  }
  const right = Math.max(...steps.map((step) => step.x + step.w));
  const bottom = Math.max(...steps.map((step) => step.y + step.h));
  for (const edge of edges.filter(({ back }) => back)) {
    const points = (edge.path.match(/-?[\d.]+/g) ?? []).map(Number);
    const xs = points.filter((_, at) => at % 2 === 0);
    const ys = points.filter((_, at) => at % 2 === 1);
    const around =
      layout.size === 'full'
        ? Math.max(...xs) > right && Math.max(...xs) <= layout.width
        : Math.max(...ys) > bottom && Math.max(...ys) <= layout.height;
    assert.ok(around, `${name} loop ${edge.from} to ${edge.to}`);
  }
  const keys = edges.map((edge) => `${edge.from}-${edge.to}-${edge.back}`);
  assert.equal(new Set(keys).size, keys.length, `${name} edge keys`);
}

const check = (command: string, enabled: boolean): ChatCheck => ({
  id: command.replace(/[^a-z]/g, '-'),
  label: command,
  kind: 'custom',
  source: 'custom',
  command,
  resolved: command,
  enabled,
  pin: null,
});

// The cost line states the dry run's own count: the turns of a writing slice that never tries
// Local, the closing turns including count retries, and one more turn when
// some slice can be handed on from Local. The Build step says the same about the hand-on.
function costed(policy: GraphPolicy, name: string): boolean {
  const cost = graphCost(policy);
  const one = dryRunGraph(policy, [{ difficulty: 'medium', readOnly: false, fitsLocal: false }]);
  const row = one.slices[0];
  assert.ok(row, name);
  assert.equal(Number(/^Up to (\d+) turns? for each slice/.exec(cost)?.[1]), row.turns, name);
  assert.equal(
    Number(/and up to (\d+) turns to close/.exec(cost)?.[1]),
    one.turns - row.turns,
    `${name} closing turns`,
  );
  const handOn = dryRunGraph(policy, KINDS).slices.some((slice) => slice.local.fallback);
  assert.equal(cost.includes('outgrows its window takes one more'), handOn, `${name} cost hand-on`);
  const build = graphSteps(policy).find((step) => step.id === 'build')?.detail ?? '';
  assert.equal(build.includes('outgrows its window goes to'), handOn, `${name} build hand-on`);
  return handOn;
}

test("the chart draws the plan's graph: the steps, loops and gates it runs and the dry run's cost", () => {
  // Claim: the chart shows exactly the steps and loops the resolved policy runs, a step the policy
  // leaves out is not drawn, a full chart keeps a count line on each step that runs per slice, and
  // every count and Local line agrees with dryRunGraph.
  const runnable = catalogGraphs().filter((entry) => !entry.unsupported && !entry.featureLoopOnly);
  assert.deepEqual(
    runnable.map((entry) => entry.id),
    ['solo', 'tandem', 'balanced'],
  );
  const shapes = Object.fromEntries(
    runnable.map((entry) => {
      const policy = catalogPolicy(entry);
      for (const size of ['full', 'compact'] as const)
        drawable(graphLayout(policy, size), `${entry.id} ${size}`);
      const counted = graphLayout(policy, 'full', true);
      drawable(counted, `${entry.id} counted`);
      assert.equal(costed(policy, entry.id), false, `${entry.id} hand-on`);
      const build = graphSteps(policy).find((step) => step.id === 'build')?.detail;
      return [
        entry.id,
        {
          steps: ids(policy),
          back: backs(policy),
          counts: counted.steps
            .filter((step) => step.countLine)
            .map((step) => step.id)
            .join(' '),
          build,
        },
      ];
    }),
  );
  assert.deepEqual(shapes, {
    solo: {
      steps:
        'plan build slice-checks fix merge merge-checks final-review closing-fix accept-checks',
      back: 'fix>slice-checks',
      counts: 'build slice-checks fix merge merge-checks',
      build: 'The builder takes each slice.',
    },
    tandem: {
      steps:
        'plan build slice-checks review fix merge merge-checks final-review closing-fix accept-checks',
      back: 'fix>slice-checks',
      counts: 'build slice-checks review fix merge merge-checks',
      build: 'The builder takes each slice.',
    },
    balanced: {
      steps:
        'plan build slice-checks review fix merge merge-checks final-review challenge closing-fix accept-checks',
      back: 'fix>slice-checks',
      counts: 'build slice-checks review fix merge merge-checks',
      build:
        'The builder takes each slice. A hard slice goes to the fixer when it runs a model of its own.',
    },
  });

  const reads = stagePolicy(resolveGraphPolicy(null, full), [], [], [{ id: 1, readOnly: true }]);
  assert.deepEqual(
    graphSteps(reads)
      .filter((step) => !step.perSlice)
      .map((step) => step.id),
    ['plan'],
  );

  // A recipe with three named builders, rules to two of them and to the fixer, its own checks per
  // stage with none after a merge, and a challenge of each slice. The challenge runs once for each
  // build, so a fix goes back to the gate and never to the challenge.
  const named: ChatCrew = {
    name: 'Split crew',
    members: [
      { role: 'orchestrator', selection: on },
      { role: 'builder', name: 'Main', selection: on },
      { role: 'reviewer', selection: on },
      { role: 'fixer', selection: on },
      { role: 'challenger', selection: on },
    ],
    builders: [
      { name: 'Quick', selection: local },
      { name: 'Deep', selection: deep },
    ],
  } as ChatCrew;
  const graph = PlanRecipeGraphSchema.parse({
    steps: {
      review: { rounds: 1 },
      fix: { by: 'builder', fixes: 1 },
      challenge: { when: 'each-slice' },
    },
    assign: [
      { when: { difficulty: 'hard' }, to: 'Deep' },
      { when: { difficulty: 'easy', readOnly: false, fitsLocal: true }, to: 'Quick' },
      { when: { readOnly: true }, to: 'fixer' },
    ],
    checks: { slice: ['pnpm lint'], merge: [], accept: ['pnpm test', 'pnpm lint'] },
  });
  const recipe = resolveGraphPolicy({ graph }, named);
  const layout = graphLayout(recipe, 'full');
  drawable(layout, 'recipe full');
  drawable(graphLayout(recipe, 'compact'), 'recipe compact');
  assert.equal(costed(recipe, 'recipe'), true, 'recipe hand-on');
  assert.deepEqual(
    layout.steps.map((step) => [step.id, step.detail]),
    [
      ['plan', 'The orchestrator splits the request into up to 8 slices.'],
      [
        'build',
        'Main, Quick and Deep build the slices. Hard: Deep. Easy, writes, fits Local: Quick. Reads only: Fixer. A Local build that outgrows its window goes to Main once.',
      ],
      ['slice-checks', "pnpm lint, in the slice's copy after each build and fix."],
      ['review', 'Up to 1 round, after the build and after each fix.'],
      [
        'fix',
        'Up to 1 fix a slice, by the builder that took it, when a check, a review or a challenge asks.',
      ],
      [
        'challenge-slice',
        'One read-only turn for each build, before the merge. Its findings go to the fix.',
      ],
      ['merge', "The slice merges into the thread's copy in plan order."],
      ['final-review', 'Review the whole change against the plan at default effort.'],
      [
        'closing-fix',
        'The last writing builder fixes any closing findings once at its own effort.',
      ],
      ['accept-checks', 'pnpm test, pnpm lint, when you accept the change.'],
    ],
  );
  assert.deepEqual(
    layout.edges.filter((edge) => edge.back).map((edge) => [edge.from, edge.to, edge.label]),
    [
      ['fix', 'slice-checks', 'Again, up to 1 time'],
      ['challenge-slice', 'fix', 'Findings'],
    ],
  );

  // Rows for one rule each: empty check lists draw no gate and the fix loops back to the review,
  // zero fixes draw no fix and no loop, a challenge alone takes the loop back to the fix, and the
  // Local lines follow the dry run.
  const rows: [string, GraphPolicy, string, string, boolean][] = [
    [
      'no checks at any stage',
      resolveGraphPolicy({ graph: { checks: { slice: [], merge: [], accept: [] } } }, tandem),
      'plan build review fix merge final-review closing-fix',
      'fix>review',
      false,
    ],
    [
      'zero fixes',
      resolveGraphPolicy({ graph: { steps: { fix: { by: 'builder', fixes: 0 } } } }, tandem),
      'plan build slice-checks review merge merge-checks final-review closing-fix accept-checks',
      '',
      false,
    ],
    [
      'a challenge of each slice with no gate and no review',
      resolveGraphPolicy(
        { graph: { steps: { challenge: { when: 'each-slice' } }, checks: { slice: [] } } },
        crewOf(['orchestrator', 'builder', 'challenger']),
      ),
      'plan build fix challenge-slice merge merge-checks final-review closing-fix accept-checks',
      'challenge-slice>fix',
      false,
    ],
    [
      'a fixer on Local takes hard slices, and the builder takes them on',
      resolveGraphPolicy(null, {
        name: 'Local fixer',
        members: [
          { role: 'orchestrator', selection: on },
          { role: 'builder', selection: on },
          { role: 'fixer', selection: local },
        ],
      }),
      'plan build slice-checks fix merge merge-checks final-review closing-fix accept-checks',
      'fix>slice-checks',
      true,
    ],
    [
      'a builder member on Local has no one to hand on to',
      resolveGraphPolicy(null, crewOf(['orchestrator', 'builder'], local)),
      'plan build slice-checks fix merge merge-checks final-review closing-fix accept-checks',
      'fix>slice-checks',
      false,
    ],
    [
      'the fallback turned off',
      resolveGraphPolicy({ graph: { ...graph, local: { fallback: false } } }, named),
      'plan build slice-checks review fix challenge-slice merge final-review closing-fix accept-checks',
      'fix>slice-checks challenge-slice>fix',
      false,
    ],
  ];
  for (const [name, policy, steps, back, handOn] of rows) {
    assert.equal(ids(policy), steps, name);
    assert.equal(backs(policy), back, `${name} loops`);
    for (const size of ['full', 'compact'] as const)
      drawable(graphLayout(policy, size), `${name} ${size}`);
    assert.equal(costed(policy, name), handOn, `${name} hand-on`);
  }

  // The plan's graph is the one the runner runs: the person's pick, the recipe run's graph, or
  // the live crew's steps for a pick the rules made. A finished plan keeps the graph it ran.
  const pick = (rule: 'person' | 'recipe' | 'crew', graphId: 'tandem' | 'balanced' | null) => ({
    rule,
    graphId,
    reason: 'Picked.',
  });
  const shape = (policy: GraphPolicy) => `${ids(policy)} | ${graphCost(policy)}`;
  const localFixer: ChatCrew = {
    name: 'Local fixer',
    members: [...tandem.members, { role: 'fixer', selection: local }],
  };
  const policies: [string, Parameters<typeof chartPolicy>, string][] = [
    [
      "a person's pick runs on the thread's crew, here with its fixer on Local",
      [{ phase: 'proposed', graph: pick('person', 'tandem') }, localFixer, null],
      `${ids(resolveGraphPolicy(null, tandem))} | Up to 10 turns for each slice that writes and up to 3 turns to close, including retries. A Local build that outgrows its window takes one more. The plan and any conflict resolve come on top.`,
    ],
    [
      'a recipe pick',
      [{ phase: 'running', graph: pick('recipe', null) }, named, graph],
      shape(recipe),
    ],
    [
      'a crew pick follows the live crew',
      [{ phase: 'running', graph: pick('crew', 'balanced') }, tandem, null],
      shape(resolveGraphPolicy(null, tandem)),
    ],
    [
      'a finished plan keeps the catalog graph it ran',
      [{ phase: 'finished', graph: pick('crew', 'balanced') }, tandem, null],
      shape(resolveGraphPolicy(null, full)),
    ],
  ];
  for (const [name, input, expected] of policies)
    assert.equal(shape(chartPolicy(...input)), expected, name);

  // A plan's gates are the checks the controller runs at each stage of the thread, by the stage
  // rule in contracts, fed the thread's checks, the stage lists and the recipe's own commands. A
  // stage that runs nothing has no gate, and a stage the recipe leaves out runs every check.
  const staged = stagePolicy(
    resolveGraphPolicy(
      { graph: PlanRecipeGraphSchema.parse({ checks: { slice: ['pnpm lint'], merge: [] } }) },
      tandem,
    ),
    [check('pnpm lint', true), check('pnpm test', true)],
    ['pnpm  lint', 'pnpm test'],
  );
  assert.deepEqual(
    [ids(staged), staged.checks],
    [
      'plan build slice-checks review fix merge final-review closing-fix accept-checks',
      { slice: ['pnpm lint'], merge: [], accept: ['pnpm lint', 'pnpm test'] },
    ],
    'the gates a recipe plan draws',
  );
});

test('catalog previews draw fixed gates, parallel reviews and a feature loop', () => {
  const transitions = {
    'stage-gates': [
      'first-stage>first-gate',
      'first-gate>second-stage',
      'second-stage>second-gate',
    ],
    'parallel-reviewers': [
      'build>security',
      'build>style',
      'build>tests',
      'security>report',
      'style>report',
      'tests>report',
    ],
    'feature-list': [
      'features>next',
      'next>work',
      'work>checks',
      'checks>progress',
      'progress>next (repeat)',
    ],
  };
  for (const entry of catalogGraphs()) {
    const needs = entry.featureLoopOnly ? 'feature-list' : entry.unsupported?.needs;
    if (!needs) continue;
    for (const size of ['full', 'compact'] as const) {
      const chart = catalogPreview(needs, size);
      assert.deepEqual(
        chart.edges.map(({ from, to, back }) => `${from}>${to}${back ? ' (repeat)' : ''}`),
        transitions[needs],
        `${entry.name} at ${size} size`,
      );
      for (const step of chart.steps) {
        assert.ok(step.x + step.w <= chart.width && step.y + step.h <= chart.height);
      }
      if (needs === 'parallel-reviewers') {
        const reviewers = chart.steps.filter(({ id }) =>
          ['security', 'style', 'tests'].includes(id),
        );
        const along = size === 'full' ? 'y' : 'x';
        const across = size === 'full' ? 'x' : 'y';
        assert.equal(new Set(reviewers.map((step) => step[along])).size, 1);
        assert.equal(new Set(reviewers.map((step) => step[across])).size, 3);
      }
    }
  }
});

const turn = (n: number) => `trn_0${String(n).padStart(25, '0')}`;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 9, minute)).toISOString();
let minted = 0;
const run = (
  trigger: ChatCheckRun['trigger'],
  status: ChatCheckRun['status'],
  minute: number,
  slice?: number,
  command = 'npm test',
): ChatCheckRun =>
  ChatCheckRunSchema.parse({
    id: `chk_${String(++minted).padStart(32, '0')}`,
    checkId: check(command, true).id,
    label: command,
    command,
    trigger,
    ...(slice === undefined ? {} : { slice }),
    status,
    reason: null,
    startedAt: at(minute),
    durationMs: status === 'running' ? null : 1000,
    exitCode: null,
    tail: '',
    stdout: null,
    stderr: null,
  });
type Slice = ChatPlanState['slices'][number];
const slice = (id: number, status: Slice['status'], extra: Partial<Slice> = {}): Slice => ({
  id,
  title: `Slice ${id}`,
  difficulty: 'medium',
  depends: [],
  readOnly: false,
  status,
  assignment: null,
  candidates: [],
  turnId: status === 'queued' || status === 'not-run' ? null : turn(10 * id),
  ...extra,
});
const plan = (phase: ChatPlanState['phase'], slices: Slice[], started = true): ChatPlanState => ({
  planId: 'net-minor',
  orchestratorTurnId: turn(5),
  goal: 'Add netMinor',
  phase,
  slices,
  started,
});
const t = (
  n: number,
  role: PlanTurn['role'],
  sliceId?: number,
  state: PlanTurn['state'] = 'done',
  step?: PlanTurn['step'],
): PlanTurn => ({
  id: turn(n),
  role,
  state,
  sequence: n,
  startedAt: at(n),
  ...(sliceId === undefined ? {} : { slice: sliceId }),
  ...(step ? { step } : {}),
});
const orch = t(5, 'orchestrator');
const lane = (step: NonNullable<Slice['lane']>['step'], build: number, fixes = 0) => ({
  step,
  pending: false,
  rounds: 1,
  fixes,
  build: turn(build),
});
// One enabled check, so every stage of a crew's own graph has a gate.
const CHECKED = [check('npm test', true)];
const TWO = [check('lint', true), check('types', true)];
const EACH = PlanRecipeGraphSchema.parse({ steps: { challenge: { when: 'each-slice' } } });

test('a slice gate shows the checks declared for that slice', () => {
  const lint = check('lint', true);
  const types = check('types', true);
  const disabled = check('disabled', false);
  const doneWhen = (item: ChatCheck) => ({
    checkId: item.id,
    label: item.label,
    status: 'passed' as const,
  });
  const live = plan('finished', [
    slice(1, 'done', { doneWhen: [doneWhen(lint), doneWhen(disabled)] }),
    slice(2, 'done', { doneWhen: [doneWhen(types)] }),
  ]);
  for (const recipeSlice of [[], [lint.command]]) {
    const graph = { checks: { slice: recipeSlice, merge: [] } };
    const policy = stagePolicy(
      resolveGraphPolicy({ graph }, tandem),
      [lint, types, disabled],
      [lint.command, types.command, disabled.command],
      live.slices,
    );
    const steps = graphLayout(policy, 'full').steps;
    const gate = steps.find(({ id }) => id === 'slice-checks');
    assert.ok(gate);
    assert.ok(gate.detail.includes(types.command));
    assert.ok(!gate.detail.includes(disabled.command));
    assert.deepEqual(policy.checks.merge, []);

    const records = {
      plan: live,
      policy,
      turns: [orch, t(10, 'assistant', 1), t(20, 'assistant', 2)],
      runs: [
        run('after-write', 'passed', 11, 1, lint.command),
        run('after-write', 'passed', 21, 2, types.command),
      ],
      manual: false,
    };
    const getGate = (read: typeof records) => planStates(steps, read)?.['slice-checks'];
    assert.equal(getGate(records)?.state, recipeSlice.length ? 'unkept' : 'passed');
    const missingDeclared = {
      ...records,
      runs: [run('after-write', 'passed', 21, 2, lint.command)],
    };
    assert.equal(getGate(missingDeclared)?.state, 'unkept');
    const held = plan('stopped', [
      slice(1, 'done', { doneWhen: [doneWhen(lint)] }),
      slice(2, 'failed', { doneWhen: [{ ...doneWhen(types), status: 'pending' }] }),
    ]);
    const passedLint = recipeSlice.length
      ? [run('after-write', 'passed', 21, 2, lint.command)]
      : [];
    assert.equal(
      getGate({ ...records, plan: held, runs: [...records.runs, ...passedLint] })?.state,
      'failed',
    );
    const afterFix = {
      ...records,
      plan: held,
      turns: [...records.turns, t(22, 'reviewer', 2), t(23, 'fixer', 2)],
      runs: [...records.runs, ...passedLint],
    };
    assert.equal(getGate(afterFix)?.state, 'unkept');
  }
});

test('merge checks include the declared checks after the current attempt resolves a conflict', () => {
  const declared = check('types', true);
  const doneWhen = [{ checkId: declared.id, label: declared.label, status: 'passed' as const }];
  const live = plan('finished', [
    slice(1, 'done', { doneWhen, turnId: turn(13) }),
    slice(2, 'done', { doneWhen }),
  ]);
  const graph = { checks: { merge: [] } };
  const turns = [
    orch,
    t(10, 'assistant', 1),
    t(12, 'fixer', 1, 'done', 'resolve'),
    t(13, 'assistant', 1),
    t(20, 'assistant', 2),
    t(22, 'fixer', 2, 'done', 'resolve'),
  ];
  const policy = stagePolicy(
    resolveGraphPolicy({ graph }, tandem),
    [declared],
    [declared.command],
    live.slices,
    resolvedGraphSlices(live, turns),
  );
  const steps = graphLayout(policy, 'full').steps;
  assert.ok(steps.find(({ id }) => id === 'merge-checks')?.detail.includes(declared.command));
  const getStates = (runs: ChatCheckRun[], plan = live) =>
    planStates(steps, { plan, policy, turns, runs, manual: false });
  assert.equal(getStates([])?.['merge-checks'].state, 'unkept');
  const kept = [
    run('after-write', 'passed', 14, 1, declared.command),
    run('after-write', 'passed', 21, 2, declared.command),
    run('combined', 'passed', 23, 2, declared.command),
  ];
  assert.deepEqual(getStates(kept)?.['merge-checks'], {
    state: 'passed',
    progress: null,
    turnId: null,
    work: true,
  });
  const held = plan('stopped', [
    slice(1, 'done', { doneWhen, turnId: turn(13) }),
    slice(2, 'failed', {
      doneWhen: [{ checkId: declared.id, label: declared.label, status: 'pending' }],
    }),
  ]);
  const heldStates = getStates(kept, held);
  assert.equal(heldStates?.['merge-checks'].state, 'failed');
  assert.equal(heldStates?.['slice-checks'].state, 'passed');
});

test('a running feature uses Long run steps and needs a verified merge', () => {
  const declared = CHECKED[0];
  assert.ok(declared);
  const doneWhen = [{ checkId: declared.id, label: declared.label, status: 'passed' as const }];
  const live: ChatPlanState = {
    ...plan('running', [slice(1, 'done', { doneWhen })]),
    graph: {
      rule: 'feature-loop',
      graphId: 'long-run',
      reason: 'The saved loop selected a feature.',
    },
  };
  const policy = stagePolicy(chartPolicy(live, full, null), CHECKED, [], live.slices);
  const steps = graphSteps(policy);
  assert.equal(ids(policy), 'plan build slice-checks fix merge merge-checks accept-checks');
  assert.equal(policy.fixBy, 'builder');
  assert.equal(steps[0]?.detail, 'The orchestrator plans one writing slice for the feature.');
  const held: ChatPlanState = {
    ...live,
    phase: 'stopped',
    slices: [slice(1, 'failed', { doneWhen })],
  };
  const states = (plan: ChatPlanState) =>
    planStates(steps, {
      plan,
      policy,
      turns: [orch, t(10, 'assistant', 1)],
      runs: [run('after-write', 'passed', 11, 1), run('combined', 'passed', 12, 1)],
      manual: false,
    });
  assert.equal(states(live)?.['merge-checks'].state, 'running');
  assert.equal(states({ ...live, phase: 'stopped' })?.['merge-checks'].state, 'stopped');
  assert.equal(states({ ...live, phase: 'finished' })?.['merge-checks'].state, 'passed');
  assert.equal(states(held)?.['slice-checks'].state, 'passed');
  assert.equal(states(held)?.['merge-checks'].state, 'failed');
});

test("each step's state comes from the plan card and the newest attempt at each slice", () => {
  // Claim: a step reads failed, running, stopped, waiting, done, passed, skipped, off in Manual or
  // No kept run from the plan card, the turns and the check runs since the plan's own turn and
  // since each slice's newest build. A turn step that ended reads done, since the chart cannot see
  // what a review found. A gate reads its newest execution, runs once it is due, and passes only
  // with a kept run of each command it runs. A turn step a slice can still loop back to waits. A
  // slice that failed with no record of where is counted failed on the steps it never reached and
  // pins Failed on none. A slice that never ran never counts as past a step, and its Failed ranks
  // below a step that runs now. A side question counts for nothing. The end challenge is the
  // newest marked turn since the last slice, and Manual does not hide one. Accept reads
  // nothing while the plan runs, and otherwise only the runs since the plan's newest slice turn.
  type Row = {
    name: string;
    crew?: ChatCrew;
    graph?: PlanRecipeGraph;
    items?: ChatCheck[];
    plan: ChatPlanState;
    turns: PlanTurn[];
    runs?: ChatCheckRun[];
    manual?: boolean;
    expect: string;
    links?: Record<string, number | null>;
    /** The steps that link to the Work tab. */
    work?: string;
  };
  const rows: Row[] = [
    {
      name: 'the closing steps link to the latest marked turns, including a count retry',
      crew: full,
      plan: plan('running', [slice(1, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(20, 'reviewer', undefined, 'done', 'final-review'),
        t(21, 'reviewer', undefined, 'done', 'final-review'),
        t(22, 'challenger', undefined, 'done', 'end-challenge'),
        t(23, 'fixer', undefined, 'running', 'closing-fix'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks passed | final-review done | challenge done | closing-fix running | accept-checks waiting',
      links: { 'final-review': 21, challenge: 22, 'closing-fix': 23 },
    },
    {
      name: 'running, with an earlier plan on the thread and a read-only slice',
      crew: full,
      plan: plan('running', [
        slice(1, 'done'),
        slice(2, 'running', { lane: lane('review', 20), turnId: turn(21) }),
        slice(3, 'done', { readOnly: true }),
      ]),
      turns: [
        t(2, 'reviewer', 1),
        t(3, 'challenger', undefined, 'done', 'end-challenge'),
        orch,
        t(10, 'assistant', 1),
        t(20, 'assistant', 2),
        t(21, 'reviewer', 2, 'running'),
        t(22, 'reviewer', 1),
        t(23, 'fixer', 1),
        t(24, 'reviewer', 1),
        t(30, 'ask', 3),
      ],
      runs: [
        run('accept', 'passed', 3),
        run('after-write', 'passed', 10, 1),
        run('after-write', 'passed', 20, 2),
        run('combined', 'passed', 25, 1),
      ],
      expect:
        'plan done | build done (3 of 3 slices past this step) | slice-checks passed (2 of 2 slices past this step) | review running (1 of 2 slices past this step) | fix waiting (1 of 2 slices past this step) | merge waiting (1 of 2 slices past this step) | merge-checks waiting (1 of 2 slices past this step) | final-review waiting | challenge waiting | closing-fix waiting | accept-checks waiting',
      links: { plan: 5, build: 30, review: 21, fix: 23, challenge: null },
      work: 'slice-checks merge merge-checks',
    },
    {
      name: "the slice's checks running after its build",
      plan: plan('running', [slice(1, 'running', { lane: lane('build', 10) })]),
      turns: [orch, t(10, 'assistant', 1)],
      runs: [run('after-write', 'running', 11, 1)],
      expect:
        'plan done | build done | slice-checks running | review waiting | fix waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      work: 'slice-checks',
    },
    {
      name: 'a slice gate that is due and has saved no run yet is running, and a slice that reads has none',
      plan: plan('running', [
        slice(1, 'running', { lane: lane('build', 10) }),
        slice(2, 'running', { lane: lane('build', 20), readOnly: true }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(20, 'ask', 2)],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks running | review waiting | fix waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      work: '',
    },
    {
      name: 'a fix whose gate is due is running, though the gate after the build passed',
      plan: plan('running', [slice(1, 'running', { lane: lane('fix', 10, 1), turnId: turn(12) })]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(12, 'fixer', 1)],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build done | slice-checks running | review done | fix done | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      work: 'slice-checks',
    },
    {
      name: "a slice's failed gate outranks another slice's gate that is due",
      plan: plan('running', [
        slice(1, 'running', { lane: lane('build', 10) }),
        slice(2, 'running', { lane: lane('fix', 20, 1), turnId: turn(22) }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(20, 'assistant', 2), t(22, 'fixer', 2, 'running')],
      runs: [run('after-write', 'failed', 21, 2)],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks failed (0 of 2 slices past this step) | review waiting (0 of 2 slices past this step) | fix running (0 of 2 slices past this step) | merge waiting (0 of 2 slices past this step) | merge-checks waiting (0 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks waiting',
    },
    {
      name: 'a challenge of each slice running, with a fix still to come',
      crew: full,
      graph: EACH,
      plan: plan('running', [
        slice(1, 'running', { lane: lane('challenge', 10), turnId: turn(12) }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(12, 'challenger', 1, 'running')],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix waiting | challenge-slice running | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { 'challenge-slice': 12 },
    },
    {
      name: 'a challenge of each slice waiting to open again after its fix',
      crew: full,
      graph: EACH,
      plan: plan('running', [
        slice(1, 'running', {
          lane: { ...lane('challenge', 10, 1), pending: true },
          turnId: turn(13),
        }),
      ]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(12, 'challenger', 1),
        t(13, 'fixer', 1),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('after-write', 'passed', 14, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix done | challenge-slice waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { 'challenge-slice': 12, fix: 13 },
    },
    {
      name: 'a review waiting for permission is running, after a gate whose runs aged out',
      plan: plan('running', [slice(1, 'running', { lane: lane('review', 10), turnId: turn(11) })]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1, 'waiting-permission')],
      expect:
        'plan done | build done | slice-checks unkept | review running | fix waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { review: 11 },
    },
    {
      name: 'one slice run again from the card while another stopped in its review',
      plan: plan('running', [
        slice(1, 'running', { lane: lane('review', 10), turnId: turn(11) }),
        slice(2, 'not-run', { turnId: turn(21) }),
      ]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1, 'running'),
        t(20, 'assistant', 2),
        t(21, 'reviewer', 2, 'stopped'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('after-write', 'passed', 20, 2)],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks passed (2 of 2 slices past this step) | review running (0 of 2 slices past this step) | fix waiting (0 of 2 slices past this step) | merge waiting (0 of 2 slices past this step) | merge-checks waiting (0 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks waiting',
    },
    {
      name: 'stopped after slice 1, with three slices never run',
      crew: full,
      plan: plan('stopped', [
        slice(1, 'done'),
        slice(2, 'not-run'),
        slice(3, 'not-run'),
        slice(4, 'not-run'),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      expect:
        'plan done | build stopped (1 of 4 slices past this step) | slice-checks stopped (1 of 4 slices past this step) | review stopped (1 of 4 slices past this step) | fix stopped (1 of 4 slices past this step, 1 skipped) | merge stopped (1 of 4 slices past this step) | merge-checks stopped (1 of 4 slices past this step) | final-review stopped | challenge stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: 'a slice queued again after a retry has no attempt yet',
      plan: plan('running', [
        slice(1, 'queued'),
        slice(2, 'running', { lane: lane('build', 20), turnId: turn(20) }),
      ]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(12, 'fixer', 1, 'failed'),
        t(20, 'assistant', 2, 'running'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'failed', 13, 1)],
      expect:
        'plan done | build running (0 of 2 slices past this step) | slice-checks waiting (0 of 2 slices past this step) | review waiting (0 of 2 slices past this step) | fix waiting (0 of 2 slices past this step) | merge waiting (0 of 2 slices past this step) | merge-checks waiting (0 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { review: null, fix: null },
    },
    {
      name: 'a retried slice whose new build waits to open shows none of its last attempt',
      plan: plan('running', [
        slice(1, 'running', { lane: { ...lane('build', 10), pending: true }, turnId: null }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(12, 'fixer', 1, 'failed')],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build waiting | slice-checks waiting | review waiting | fix waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { build: null, review: null, fix: null },
      work: '',
    },
    {
      name: 'slice checks that failed and passed after the fix read from the newest run, and the merge waits',
      plan: plan('running', [
        slice(1, 'running', { lane: lane('merge', 10, 1), turnId: turn(12) }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(12, 'fixer', 1)],
      runs: [run('after-write', 'failed', 10, 1), run('after-write', 'passed', 13, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix done | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
    },
    {
      name: 'a gate whose failing run left the kept window reads No kept run',
      items: TWO,
      plan: plan('stopped', [slice(1, 'failed', { turnId: turn(12) })]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'fixer', 1), t(12, 'fixer', 1)],
      runs: [run('after-write', 'passed', 13, 1, 'types')],
      expect:
        'plan done | build done | slice-checks unkept | review skipped | fix done | merge stopped (0 of 1 slice past this step, 1 failed) | merge-checks stopped (0 of 1 slice past this step, 1 failed) | final-review stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: "one slice's gate missing a run while another slice's gate passed, and its review can still come",
      items: TWO,
      plan: plan('running', [
        slice(1, 'running', { lane: lane('fix', 10, 1), turnId: turn(12) }),
        slice(2, 'running', { lane: lane('merge', 20) }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(12, 'fixer', 1, 'running'), t(20, 'assistant', 2)],
      runs: [
        run('after-write', 'passed', 11, 1, 'types'),
        run('after-write', 'passed', 21, 2, 'lint'),
        run('after-write', 'passed', 22, 2, 'types'),
      ],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks unkept (2 of 2 slices past this step) | review waiting (1 of 2 slices past this step, 1 skipped) | fix running (1 of 2 slices past this step, 1 skipped) | merge waiting (0 of 2 slices past this step) | merge-checks waiting (0 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks waiting',
    },
    {
      name: 'merge checks missing the run of one command read No kept run',
      items: TWO,
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [
        run('after-write', 'passed', 10, 1, 'lint'),
        run('after-write', 'passed', 10, 1, 'types'),
        run('combined', 'passed', 12, 1, 'types'),
      ],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks unkept | final-review skipped | closing-fix skipped | accept-checks waiting',
    },
    {
      name: 'a check that failed and was switched off before the next gate leaves no Failed',
      items: [check('lint', false), check('types', true)],
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(12, 'fixer', 1)],
      runs: [
        run('after-write', 'failed', 11, 1, 'lint'),
        run('after-write', 'passed', 11, 1, 'types'),
        run('after-write', 'passed', 13, 1, 'types'),
        run('combined', 'passed', 14, 1, 'types'),
      ],
      expect:
        'plan done | build done | slice-checks passed | review skipped | fix done | merge passed | merge-checks passed | final-review skipped | closing-fix skipped | accept-checks waiting',
    },
    {
      name: 'a review that ended without its findings fails the slice at no step',
      plan: plan('stopped', [slice(1, 'failed', { turnId: turn(11) })]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix stopped (0 of 1 slice past this step, 1 failed) | merge stopped (0 of 1 slice past this step, 1 failed) | merge-checks stopped (0 of 1 slice past this step, 1 failed) | final-review stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: 'switched to Manual while the slice gate ran, which fails the slice',
      plan: plan('stopped', [slice(1, 'failed')]),
      turns: [orch, t(10, 'assistant', 1)],
      runs: [run('after-write', 'passed', 11, 1)],
      manual: true,
      expect:
        'plan done | build done | slice-checks passed | review manual | fix manual | merge stopped (0 of 1 slice past this step, 1 failed) | merge-checks manual | final-review manual | closing-fix manual | accept-checks stopped',
    },
    {
      name: 'switched to Manual while running, after the first slice had its review, with no gate due',
      crew: full,
      plan: plan('running', [
        slice(1, 'done'),
        slice(2, 'done'),
        slice(3, 'running', { lane: lane('build', 30), turnId: turn(30) }),
      ]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(20, 'assistant', 2),
        t(30, 'assistant', 3),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      manual: true,
      expect:
        'plan done | build done (3 of 3 slices past this step) | slice-checks passed (2 of 3 slices past this step) | review done (2 of 3 slices past this step) | fix manual | merge waiting (2 of 3 slices past this step) | merge-checks passed (2 of 3 slices past this step) | final-review manual | challenge manual | closing-fix manual | accept-checks waiting',
    },
    {
      name: 'switched to Manual while the end challenge runs, which still reads running',
      crew: full,
      plan: plan('running', [slice(1, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(20, 'challenger', undefined, 'running', 'end-challenge'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      manual: true,
      expect:
        'plan done | build done | slice-checks passed | review done | fix manual | merge passed | merge-checks passed | final-review manual | challenge running | closing-fix manual | accept-checks waiting',
      links: { challenge: 20 },
    },
    {
      name: 'a slice retried after its resolve failed merges with no resolve of its own',
      plan: plan('finished', [slice(1, 'done', { turnId: turn(20) })]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'fixer', 1, 'failed', 'resolve'),
        t(20, 'assistant', 1),
      ],
      runs: [run('after-write', 'passed', 20, 1), run('combined', 'passed', 22, 1)],
      expect:
        'plan done | build done | slice-checks passed | review skipped | fix skipped | merge passed | merge-checks passed | final-review skipped | closing-fix skipped | accept-checks waiting',
      links: { merge: null },
    },
    {
      name: 'a second Accept that passed after one failed',
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [
        run('after-write', 'passed', 10, 1),
        run('combined', 'passed', 12, 1),
        run('accept', 'failed', 30),
        run('accept', 'passed', 40),
      ],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks passed | final-review skipped | closing-fix skipped | accept-checks passed',
    },
    {
      name: 'an Accept missing the run of one command reads No kept run',
      items: TWO,
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [run('accept', 'passed', 30, undefined, 'lint')],
      expect:
        'plan done | build done | slice-checks unkept | review done | fix skipped | merge passed | merge-checks unkept | final-review skipped | closing-fix skipped | accept-checks unkept',
    },
    {
      name: 'an Accept from before a slice ran again from the card reads No kept run during that run',
      plan: plan('running', [
        slice(1, 'done'),
        slice(2, 'running', { lane: lane('build', 20), turnId: turn(20) }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(20, 'assistant', 2, 'running')],
      runs: [run('accept', 'passed', 15)],
      expect:
        'plan done | build running (1 of 2 slices past this step) | slice-checks waiting (1 of 2 slices past this step) | review waiting (1 of 2 slices past this step) | fix waiting (1 of 2 slices past this step, 1 skipped) | merge waiting (1 of 2 slices past this step) | merge-checks waiting (1 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks unkept',
    },
    {
      name: 'an Accept from before a slice ran again from the card reads No kept run after that run',
      plan: plan('finished', [slice(1, 'done'), slice(2, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(20, 'assistant', 2),
        t(21, 'reviewer', 2),
      ],
      runs: [run('accept', 'passed', 15)],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks unkept (2 of 2 slices past this step) | review done (2 of 2 slices past this step) | fix skipped (2 of 2 slices past this step) | merge passed (2 of 2 slices past this step) | merge-checks unkept (2 of 2 slices past this step) | final-review skipped | closing-fix skipped | accept-checks unkept',
    },
    {
      name: 'a Local build handed on waits queued for a busy family',
      plan: plan('running', [slice(1, 'queued')]),
      turns: [orch, t(10, 'assistant', 1, 'failed')],
      expect:
        'plan done | build waiting | slice-checks waiting | review waiting | fix waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { build: null },
    },
    {
      name: 'finished in Manual, with checks on and none run',
      crew: full,
      plan: plan('finished', [slice(1, 'done'), slice(2, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(20, 'assistant', 2)],
      manual: true,
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks unkept (2 of 2 slices past this step) | review skipped (2 of 2 slices past this step) | fix skipped (2 of 2 slices past this step) | merge passed (2 of 2 slices past this step) | merge-checks unkept (2 of 2 slices past this step) | final-review skipped | challenge skipped | closing-fix skipped | accept-checks waiting',
    },
    {
      name: 'a finished plan reads what it ran, though the thread is in Manual now',
      plan: plan('finished', [slice(1, 'done'), slice(2, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(12, 'fixer', 1),
        t(13, 'reviewer', 1),
        t(20, 'assistant', 2),
      ],
      runs: [run('after-write', 'passed', 12, 1), run('combined', 'passed', 14, 1)],
      manual: true,
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks unkept (2 of 2 slices past this step) | review done (2 of 2 slices past this step, 1 skipped) | fix done (2 of 2 slices past this step, 1 skipped) | merge passed (2 of 2 slices past this step) | merge-checks unkept (2 of 2 slices past this step) | final-review skipped | closing-fix skipped | accept-checks waiting',
    },
    {
      name: 'finished with no run of its gates on the thread',
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      expect:
        'plan done | build done | slice-checks unkept | review done | fix skipped | merge passed | merge-checks unkept | final-review skipped | closing-fix skipped | accept-checks waiting',
    },
    {
      name: 'finished with every check off and no end challenge',
      crew: full,
      items: [],
      plan: plan('finished', [slice(1, 'done'), slice(2, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(20, 'assistant', 2)],
      expect:
        'plan done | build done (2 of 2 slices past this step) | review done (2 of 2 slices past this step, 1 skipped) | fix skipped (2 of 2 slices past this step) | merge passed (2 of 2 slices past this step) | final-review skipped | challenge skipped | closing-fix skipped',
      work: 'merge',
    },
    {
      name: 'one slice waiting to merge while the fix of another waits to open',
      plan: plan('running', [
        slice(1, 'running', { lane: lane('merge', 10) }),
        slice(2, 'running', { lane: { ...lane('fix', 20), pending: true } }),
      ]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(20, 'assistant', 2),
        t(21, 'reviewer', 2),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('after-write', 'passed', 20, 2)],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks passed (2 of 2 slices past this step) | review done (2 of 2 slices past this step) | fix waiting (1 of 2 slices past this step, 1 skipped) | merge waiting (0 of 2 slices past this step) | merge-checks waiting (0 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { fix: null, merge: null },
      work: 'slice-checks',
    },
    {
      name: 'a conflict being resolved runs the merge, and its turn is no fix',
      plan: plan('running', [
        slice(1, 'blocked', { lane: lane('resolve', 10, 1), turnId: turn(14) }),
      ]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(12, 'fixer', 1),
        t(13, 'reviewer', 1),
        t(14, 'fixer', 1, 'running', 'resolve'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('after-write', 'passed', 12, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix done | merge running | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { merge: 14, fix: 12 },
      work: 'slice-checks merge',
    },
    {
      name: 'a resolve waiting to open leaves the merge waiting and the fix behind it skipped',
      plan: plan('running', [
        slice(1, 'blocked', {
          lane: { ...lane('resolve', 10), pending: true },
          turnId: turn(11),
        }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { merge: null, fix: null },
    },
    {
      name: 'a resolve after a build with no fix merged the slice',
      crew: full,
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'fixer', 1, 'done', 'resolve')],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      expect:
        'plan done | build done | slice-checks passed | review skipped | fix skipped | merge passed | merge-checks passed | final-review skipped | challenge skipped | closing-fix skipped | accept-checks waiting',
      links: { merge: 11, fix: null },
    },
    {
      name: 'a resolve that failed leaves the merge failed',
      plan: plan('stopped', [slice(1, 'blocked', { turnId: turn(11) })]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'fixer', 1, 'failed', 'resolve')],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build done | slice-checks passed | review skipped | fix skipped | merge failed | merge-checks stopped | final-review stopped | closing-fix stopped | accept-checks stopped',
      links: { merge: 11, fix: null },
    },
    {
      name: 'a last fix stays a fix when no conflict came',
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(12, 'fixer', 1)],
      runs: [run('after-write', 'passed', 12, 1), run('combined', 'passed', 14, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix done | merge passed | merge-checks passed | final-review skipped | closing-fix skipped | accept-checks waiting',
      links: { merge: null, fix: 12 },
    },
    {
      name: 'merge checks that ended with no result',
      plan: plan('stopped', [slice(1, 'failed')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'unknown', 12, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks failed | final-review stopped | closing-fix stopped | accept-checks stopped',
      work: 'slice-checks merge merge-checks',
    },
    {
      name: 'stopped by the person while the slice gate ran',
      plan: plan('stopped', [slice(1, 'not-run', { turnId: turn(10) })]),
      turns: [orch, t(10, 'assistant', 1)],
      runs: [run('after-write', 'stopped', 11, 1)],
      expect:
        'plan done | build done | slice-checks stopped | review stopped | fix stopped | merge stopped | merge-checks stopped | final-review stopped | closing-fix stopped | accept-checks stopped',
      work: 'slice-checks',
    },
    {
      name: 'a failed check outranks a stopped one in the same gate',
      items: TWO,
      plan: plan('stopped', [slice(1, 'not-run', { turnId: turn(10) })]),
      turns: [orch, t(10, 'assistant', 1)],
      runs: [
        run('after-write', 'failed', 11, 1, 'lint'),
        run('after-write', 'stopped', 11, 1, 'types'),
      ],
      expect:
        'plan done | build done | slice-checks failed | review stopped | fix stopped | merge stopped | merge-checks stopped | final-review stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: 'a slice run again from the card outranks the Failed of a slice that sits it out',
      plan: plan('running', [
        slice(1, 'not-run', { turnId: turn(10) }),
        slice(2, 'running', { lane: lane('build', 20), turnId: turn(20) }),
      ]),
      turns: [orch, t(10, 'assistant', 1, 'failed'), t(20, 'assistant', 2, 'running')],
      expect:
        'plan done | build running (0 of 2 slices past this step) | slice-checks waiting (0 of 2 slices past this step) | review waiting (0 of 2 slices past this step) | fix waiting (0 of 2 slices past this step) | merge waiting (0 of 2 slices past this step) | merge-checks waiting (0 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks waiting',
    },
    {
      name: 'stopped by the person while the merge checks ran',
      plan: plan('stopped', [slice(1, 'done'), slice(2, 'not-run')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1)],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'stopped', 12, 1)],
      expect:
        'plan done | build stopped (1 of 2 slices past this step) | slice-checks stopped (1 of 2 slices past this step) | review stopped (1 of 2 slices past this step) | fix stopped (1 of 2 slices past this step, 1 skipped) | merge stopped (1 of 2 slices past this step) | merge-checks stopped (0 of 2 slices past this step) | final-review stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: 'a retry after the merge checks failed counts only the new build',
      plan: plan('stopped', [slice(1, 'failed', { turnId: turn(20) })]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(20, 'assistant', 1, 'failed')],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'failed', 12, 1)],
      expect:
        'plan done | build failed | slice-checks stopped | review stopped | fix stopped | merge stopped | merge-checks stopped | final-review stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: 'a retried slice at its build',
      plan: plan('running', [slice(1, 'running', { lane: lane('build', 20), turnId: turn(20) })]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(12, 'fixer', 1, 'failed'),
        t(20, 'assistant', 1, 'running'),
      ],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build running | slice-checks waiting | review waiting | fix waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
      links: { build: 20, fix: null },
    },
    {
      name: 'the gate failed after a review and two fixes',
      plan: plan('stopped', [slice(1, 'failed', { turnId: turn(14) })]),
      // The thread lists turns in any order. The chart sorts them.
      turns: [
        t(14, 'fixer', 1),
        t(12, 'fixer', 1),
        orch,
        t(13, 'reviewer', 1),
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
      ],
      runs: [run('after-write', 'failed', 15, 1)],
      expect:
        'plan done | build done | slice-checks failed | review done | fix done | merge stopped | merge-checks stopped | final-review stopped | closing-fix stopped | accept-checks stopped',
      links: { fix: 14 },
    },
    {
      name: 'stopped by the person during the review',
      plan: plan('stopped', [slice(1, 'not-run', { turnId: turn(11) })]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1, 'stopped')],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build done | slice-checks passed | review stopped | fix stopped | merge stopped | merge-checks stopped | final-review stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: 'a review that could not start',
      plan: plan('stopped', [slice(1, 'failed')]),
      turns: [orch, t(10, 'assistant', 1)],
      runs: [run('after-write', 'passed', 10, 1)],
      expect:
        'plan done | build done | slice-checks passed | review stopped (0 of 1 slice past this step, 1 failed) | fix stopped (0 of 1 slice past this step, 1 failed) | merge stopped (0 of 1 slice past this step, 1 failed) | merge-checks stopped (0 of 1 slice past this step, 1 failed) | final-review stopped | closing-fix stopped | accept-checks stopped',
    },
    {
      name: 'a plan whose own turn is not read has no states',
      crew: full,
      plan: plan('running', [slice(1, 'queued')]),
      turns: [t(2, 'reviewer', 1), t(3, 'challenger')],
      runs: [run('accept', 'passed', 3)],
      expect: 'no states',
    },
    {
      name: 'cancelled before Run, so it can still run, with an Accept of other work after it',
      plan: plan('stopped', [slice(1, 'queued'), slice(2, 'queued')], false),
      turns: [orch, t(20, 'assistant')],
      runs: [run('accept', 'passed', 25)],
      expect:
        'plan done | build waiting | slice-checks waiting | review waiting | fix waiting | merge waiting | merge-checks waiting | final-review waiting | closing-fix waiting | accept-checks waiting',
    },
    {
      name: 'stopped after Run and before any slice started, then a build and a challenge of the person',
      crew: full,
      plan: plan('stopped', [slice(1, 'queued'), slice(2, 'queued')]),
      turns: [orch, t(20, 'assistant'), t(21, 'challenger')],
      expect:
        'plan done | build stopped (0 of 2 slices past this step) | slice-checks stopped (0 of 2 slices past this step) | review stopped (0 of 2 slices past this step) | fix stopped (0 of 2 slices past this step) | merge stopped (0 of 2 slices past this step) | merge-checks stopped (0 of 2 slices past this step) | final-review stopped | challenge stopped | closing-fix stopped | accept-checks stopped',
      links: { challenge: null },
    },
    {
      name: 'the end challenge stopped by the person',
      crew: full,
      plan: plan('stopped', [slice(1, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(40, 'challenger', undefined, 'stopped', 'end-challenge'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks passed | final-review stopped | challenge stopped | closing-fix stopped | accept-checks stopped',
      links: { challenge: 40 },
    },
    {
      name: 'a build, challenge and fix of the person after the plan leave its challenge and Accept as they were',
      crew: full,
      plan: plan('finished', [slice(1, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(30, 'assistant'),
        t(31, 'challenger'),
        t(32, 'fixer'),
      ],
      runs: [run('accept', 'passed', 20)],
      expect:
        'plan done | build done | slice-checks unkept | review done | fix skipped | merge passed | merge-checks unkept | final-review skipped | challenge skipped | closing-fix skipped | accept-checks passed',
      links: { challenge: null },
    },
    {
      name: 'a slice run again after an Accept and a side question makes the Accept stale, and the end challenge runs',
      crew: full,
      plan: plan('running', [slice(1, 'done'), slice(2, 'done', { turnId: turn(50) })]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(20, 'assistant', 2, 'failed'),
        t(22, 'reviewer', undefined, 'done', 'final-review'),
        t(24, 'fixer', undefined, 'done', 'closing-fix'),
        t(40, 'ask'),
        t(50, 'assistant', 2),
        t(51, 'reviewer', 2),
        t(60, 'challenger', undefined, 'running', 'end-challenge'),
      ],
      runs: [
        run('after-write', 'passed', 10, 1),
        run('combined', 'passed', 12, 1),
        run('accept', 'passed', 30),
        run('after-write', 'passed', 50, 2),
        run('combined', 'passed', 52, 2),
      ],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks passed (2 of 2 slices past this step) | review done (2 of 2 slices past this step) | fix skipped (2 of 2 slices past this step) | merge passed (2 of 2 slices past this step) | merge-checks passed (2 of 2 slices past this step) | final-review waiting | challenge running | closing-fix waiting | accept-checks unkept',
      links: { challenge: 60 },
    },
    {
      name: 'a new slice attempt leaves earlier closing turns and a manual challenge out of the chart',
      crew: full,
      plan: plan('running', [
        slice(1, 'done'),
        slice(2, 'running', { lane: lane('build', 50), turnId: turn(50) }),
      ]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(20, 'assistant', 2, 'failed'),
        t(22, 'reviewer', undefined, 'done', 'final-review'),
        t(23, 'challenger', undefined, 'done', 'end-challenge'),
        t(24, 'fixer', undefined, 'done', 'closing-fix'),
        t(40, 'ask'),
        t(41, 'challenger'),
        t(50, 'assistant', 2, 'running'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      expect:
        'plan done | build running (1 of 2 slices past this step) | slice-checks waiting (1 of 2 slices past this step) | review waiting (1 of 2 slices past this step) | fix waiting (1 of 2 slices past this step, 1 skipped) | merge waiting (1 of 2 slices past this step) | merge-checks waiting (1 of 2 slices past this step) | final-review waiting | challenge waiting | closing-fix waiting | accept-checks waiting',
      links: { 'final-review': null, challenge: null, 'closing-fix': null },
    },
    {
      name: 'a side question asked while the review ran leaves the end challenge after it',
      crew: full,
      plan: plan('running', [slice(1, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(12, 'ask'),
        t(13, 'challenger', undefined, 'running', 'end-challenge'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks passed | final-review waiting | challenge running | closing-fix waiting | accept-checks waiting',
      links: { challenge: 13 },
    },
    {
      name: "a challenge the person asks for after a finished plan leaves the plan's challenge and Accept",
      crew: full,
      plan: plan('finished', [slice(1, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(60, 'challenger', undefined, 'done', 'end-challenge'),
        t(70, 'challenger', undefined, 'failed'),
      ],
      runs: [
        run('after-write', 'passed', 10, 1),
        run('combined', 'passed', 12, 1),
        run('accept', 'passed', 65),
      ],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks passed | final-review skipped | challenge done | closing-fix skipped | accept-checks passed',
      links: { challenge: 60 },
    },
    {
      name: 'a challenge the person asks for after a plan finished in Manual is no end challenge',
      crew: full,
      plan: plan('finished', [slice(1, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(70, 'challenger', undefined, 'running')],
      runs: [run('accept', 'passed', 65)],
      expect:
        'plan done | build done | slice-checks unkept | review skipped | fix skipped | merge passed | merge-checks unkept | final-review skipped | challenge skipped | closing-fix skipped | accept-checks passed',
      links: { challenge: null },
    },
    {
      name: 'an end challenge retried after it stopped reads the retry',
      crew: full,
      plan: plan('stopped', [slice(1, 'done')]),
      turns: [
        orch,
        t(10, 'assistant', 1),
        t(11, 'reviewer', 1),
        t(60, 'challenger', undefined, 'stopped', 'end-challenge'),
        t(61, 'challenger', undefined, 'running', 'end-challenge'),
      ],
      runs: [run('after-write', 'passed', 10, 1), run('combined', 'passed', 12, 1)],
      expect:
        'plan done | build done | slice-checks passed | review done | fix skipped | merge passed | merge-checks passed | final-review stopped | challenge running | closing-fix stopped | accept-checks stopped',
      links: { challenge: 61 },
    },
    {
      name: 'an Accept reads nothing while a slice waits to run again',
      plan: plan('running', [
        slice(1, 'done'),
        slice(2, 'queued', { lane: { ...lane('build', 20), pending: true, build: null } }),
      ]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(20, 'assistant', 2, 'failed')],
      runs: [run('accept', 'passed', 30)],
      expect:
        'plan done | build waiting (1 of 2 slices past this step) | slice-checks waiting (1 of 2 slices past this step) | review waiting (1 of 2 slices past this step) | fix waiting (1 of 2 slices past this step, 1 skipped) | merge waiting (1 of 2 slices past this step) | merge-checks waiting (1 of 2 slices past this step) | final-review waiting | closing-fix waiting | accept-checks unkept',
    },
    {
      name: 'a crew that lost its reviewer mid-run skipped the review of one slice',
      crew: full,
      plan: plan('finished', [slice(1, 'done'), slice(2, 'done')]),
      turns: [orch, t(10, 'assistant', 1), t(11, 'reviewer', 1), t(20, 'assistant', 2)],
      runs: [
        run('after-write', 'passed', 10, 1),
        run('combined', 'passed', 12, 1),
        run('after-write', 'passed', 20, 2),
        run('combined', 'passed', 22, 2),
      ],
      expect:
        'plan done | build done (2 of 2 slices past this step) | slice-checks passed (2 of 2 slices past this step) | review done (2 of 2 slices past this step, 1 skipped) | fix skipped (2 of 2 slices past this step) | merge passed (2 of 2 slices past this step) | merge-checks passed (2 of 2 slices past this step) | final-review skipped | challenge skipped | closing-fix skipped | accept-checks waiting',
    },
  ];
  for (const row of rows) {
    const policy = stagePolicy(
      resolveGraphPolicy(row.graph ? { graph: row.graph } : null, row.crew ?? tandem),
      row.items ?? CHECKED,
      [],
    );
    const { steps } = graphLayout(policy, 'compact');
    const found = planStates(steps, {
      plan: row.plan,
      policy,
      turns: row.turns,
      runs: row.runs ?? [],
      manual: row.manual ?? false,
    });
    const line = found
      ? steps
          .map(({ id }) => {
            const { state, progress } = found[id];
            return `${id} ${state}${progress ? ` (${progress})` : ''}`;
          })
          .join(' | ')
      : 'no states';
    assert.equal(line, row.expect, row.name);
    if (!found) continue;
    if (row.work !== undefined)
      assert.equal(
        steps
          .filter(({ id }) => found[id].work)
          .map(({ id }) => id)
          .join(' '),
        row.work,
        `${row.name}: Work links`,
      );
    for (const [id, n] of Object.entries(row.links ?? {}))
      assert.equal(
        found[id as keyof typeof found].turnId,
        n === null ? null : turn(n),
        `${row.name}: ${id} link`,
      );
  }
});
