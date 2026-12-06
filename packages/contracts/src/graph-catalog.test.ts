import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCrew, ChatCrewRole } from './chat.ts';
import { catalogGraphs, graphLine, selectGraph } from './graph-catalog.ts';
import { resolveGraphPolicy } from './graph-policy.ts';
import { graphGaps, PlanRecipeGraphSchema } from './recipes.ts';

const on = { family: 'openai', model: 'openai-model', effort: 'default' } as const;
const crewOf = (name: string, roles: readonly ChatCrewRole[]): ChatCrew => ({
  name,
  members: roles.map((role) => ({ role, selection: on })),
});

test('a recipe run keeps its recipe, and a plan with no recipe runs the catalog graph that matches its crew as before', () => {
  // The presets as a thread plans with them. Solo and Tandem plan once they gain an orchestrator.
  const plans: ChatCrewRole[] = ['orchestrator', 'builder'];
  for (const [crew, line] of [
    [crewOf('Solo', plans), "Graph: Solo. The thread's crew is Solo."],
    [crewOf('Tandem', [...plans, 'reviewer']), "Graph: Tandem. The thread's crew is Tandem."],
    [
      crewOf('Full crew', [...plans, 'reviewer', 'fixer', 'challenger']),
      "Graph: Balanced. The thread's crew is Full crew.",
    ],
    [
      crewOf('Night shift', [...plans, 'reviewer']),
      "Graph: Tandem. The thread's crew, Night shift, has the roles Tandem uses.",
    ],
    [
      crewOf('Critics', [...plans, 'reviewer', 'challenger']),
      'Graph: Crew. No catalog graph has the roles of the crew Critics, so each of its roles runs its step.',
    ],
  ] as const)
    assert.equal(graphLine(selectGraph({ recipe: null, crew })), line, crew.name);
  // Every crew that can plan, by the review, fix and challenge roles it has. A catalog pick
  // resolves to exactly the policy the crew runs with no graph, and no pick is one the runner
  // cannot run.
  const optional: ChatCrewRole[] = ['reviewer', 'fixer', 'challenger'];
  for (let mask = 0; mask < 8; mask++) {
    const crew = crewOf('Any', [...plans, ...optional.filter((_, bit) => mask & (1 << bit))]);
    const pick = selectGraph({ recipe: null, crew });
    const entry = catalogGraphs().find((graph) => graph.id === pick.graphId);
    if (!entry) {
      assert.equal(pick.rule, 'crew-steps', crew.members.map((m) => m.role).join());
      continue;
    }
    assert.equal(entry.unsupported, null, entry.id);
    assert.deepEqual(
      resolveGraphPolicy({ graph: entry.graph }, crew),
      resolveGraphPolicy(null, crew),
      entry.id,
    );
  }
  // A recipe run follows its saved version whatever the crew, with a graph or with none.
  const full = crewOf('Full crew', [...plans, 'reviewer', 'fixer', 'challenger']);
  for (const [recipe, line] of [
    [{ name: 'Nightly', graph: {} }, 'Graph: Recipe. The recipe Nightly sets its own graph.'],
    [
      { name: 'Nightly' },
      'Graph: Recipe. The recipe Nightly sets no graph, so each role in its crew runs its step.',
    ],
  ] as const)
    assert.equal(graphLine(selectGraph({ recipe, crew: full })), line);
  assert.equal(
    graphLine(selectGraph({ recipe: null, crew: null })),
    'Graph: Crew. The thread has no crew.',
  );
});

test('each catalog graph is a valid recipe graph that needs exactly the roles it lists', () => {
  const graphs = catalogGraphs();
  assert.deepEqual(
    graphs.map((graph) => [graph.id, graph.unsupported?.needs ?? null]),
    [
      ['solo', null],
      ['pipeline', 'stage-gates'],
      ['tandem', null],
      ['balanced', null],
      ['fan-out-review', 'parallel-reviewers'],
      ['long-run', null],
    ],
  );
  const loop = selectGraph({ recipe: { name: 'Night run', feature: 'first' }, crew: null });
  assert.equal(loop.graphId, 'long-run');
  assert.equal(loop.rule, 'feature-loop');
  for (const graph of graphs) {
    assert.deepEqual(PlanRecipeGraphSchema.parse(graph.graph), graph.graph, graph.id);
    // The roles a bare crew lacks are the graph's step roles, and with the listed roles none lack.
    const bare = crewOf(graph.name, ['orchestrator', 'builder']);
    assert.deepEqual(
      [...bare.members.map((m) => m.role), ...graphGaps(graph.graph, bare).steps].sort(),
      [...graph.roles].sort(),
      graph.id,
    );
    assert.deepEqual(graphGaps(graph.graph, crewOf(graph.name, graph.roles)).steps, [], graph.id);
  }
});
