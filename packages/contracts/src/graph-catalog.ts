import {
  type ChatCrew,
  type ChatCrewRole,
  type ChatPlanState,
  type GraphId,
  GraphIdSchema,
  type GraphPick,
} from './chat.ts';
import type { CrewPresetName } from './crews.ts';
import { MAX_LANE_FIXES, MAX_LANE_ROUNDS } from './plan-lanes.ts';
import type { PlanRecipeGraph } from './recipes.ts';

// The graphs CrewKite ships, and the rules that pick one for a plan (ADR 0065). A graph is data
// the runner obeys, the same schema 2 graph a recipe holds, and nothing here runs code (ADR 0002).
// The catalog is locked: a person picks a graph and cannot edit one. Some patterns need a step the
// runner does not have yet. Those entries say what is missing, the selector never picks them and
// the controller refuses them, so no plan runs a shape it only looks like.

/** A step the runner lacks that a catalog graph needs. */
export type GraphGap = 'stage-gates' | 'parallel-reviewers' | 'feature-list';

export type CatalogGraph = {
  id: GraphId;
  name: string;
  /** The crew roles the graph needs. Every plan needs an orchestrator and a builder. */
  roles: readonly ChatCrewRole[];
  /** The crew preset that plans with exactly these roles, once it has an orchestrator. */
  preset: CrewPresetName | null;
  /** What the runner obeys. For a graph the runner cannot run, the part schema 2 can hold. */
  graph: PlanRecipeGraph;
  /** What the runner cannot do yet that the graph needs, or null when it runs the graph whole. */
  unsupported: { needs: GraphGap; reason: string } | null;
  featureLoopOnly?: true;
};

/** One build, no review and no challenge: the runner's steps for a crew with no other roles. */
const alone: PlanRecipeGraph = {
  steps: {
    review: { rounds: 0 },
    fix: { by: 'builder', fixes: MAX_LANE_FIXES },
    challenge: { when: 'never' },
  },
};

export const GRAPH_CATALOG: Readonly<Record<GraphId, CatalogGraph>> = {
  solo: {
    id: 'solo',
    name: 'Solo',
    roles: ['orchestrator', 'builder'],
    preset: 'Solo',
    graph: alone,
    unsupported: null,
  },
  pipeline: {
    id: 'pipeline',
    name: 'Pipeline',
    roles: ['orchestrator', 'builder'],
    preset: null,
    graph: alone,
    unsupported: {
      needs: 'stage-gates',
      reason:
        'The runner has no fixed stages. The orchestrator splits each request into slices when it plans, and a graph cannot name a stage or the checks that close it.',
    },
  },
  tandem: {
    id: 'tandem',
    name: 'Tandem',
    roles: ['orchestrator', 'builder', 'reviewer'],
    preset: 'Tandem',
    graph: {
      steps: {
        review: { rounds: MAX_LANE_ROUNDS },
        fix: { by: 'builder', fixes: MAX_LANE_FIXES },
        challenge: { when: 'never' },
      },
    },
    unsupported: null,
  },
  balanced: {
    id: 'balanced',
    name: 'Balanced',
    roles: ['orchestrator', 'builder', 'reviewer', 'fixer', 'challenger'],
    preset: 'Full crew',
    graph: {
      steps: {
        review: { rounds: MAX_LANE_ROUNDS },
        fix: { by: 'fixer', fixes: MAX_LANE_FIXES },
        challenge: { when: 'end' },
      },
    },
    unsupported: null,
  },
  'fan-out-review': {
    id: 'fan-out-review',
    name: 'Fan-out review',
    roles: ['orchestrator', 'builder', 'reviewer', 'fixer'],
    preset: null,
    graph: {
      steps: {
        review: { rounds: 1 },
        fix: { by: 'fixer', fixes: MAX_LANE_FIXES },
        challenge: { when: 'never' },
      },
    },
    unsupported: {
      needs: 'parallel-reviewers',
      reason:
        'A crew holds one reviewer, and a slice gets one review at a time. The runner cannot run three reviewers on one slice at once or merge what they find.',
    },
  },
  'long-run': {
    id: 'long-run',
    name: 'Long run',
    roles: ['orchestrator', 'builder'],
    preset: null,
    graph: alone,
    featureLoopOnly: true,
    unsupported: null,
  },
};

/** The catalog in the order every client lists it. */
export const catalogGraphs = (): CatalogGraph[] =>
  GraphIdSchema.options.map((id) => GRAPH_CATALOG[id]);

/** What the selector reads, all of it held by the controller when a plan starts. */
export type GraphFacts = {
  /** The saved recipe version a recipe run started the thread from, or null for any other thread. */
  recipe: { name: string; graph?: PlanRecipeGraph; feature?: string } | null;
  /** The thread's crew as it stands when the plan starts, or null when it has none. */
  crew: Pick<ChatCrew, 'name' | 'members'> | null;
};

/** The roles whose steps a graph turns on. The orchestrator and the builder run in every plan. */
const STEP_ROLES: readonly ChatCrewRole[] = ['reviewer', 'fixer', 'challenger'];
const stepRoles = (roles: readonly ChatCrewRole[]) =>
  STEP_ROLES.filter((role) => roles.includes(role)).join();

/**
 * The graph a plan runs and why. The rules run in order and the first that fires decides:
 *
 * 1. feature-loop: a saved feature run starts Long run with its selected feature.
 * 2. recipe: a recipe run follows its saved version. A version with a graph runs that graph, and
 *    one with none runs each role of its crew, as a recipe always has. Either way the plan card
 *    offers no other graph.
 * 3. crew: the catalog graph the runner can run whose review, fix and challenge roles are exactly
 *    the crew's. Each such graph resolves to the policy the crew runs with no graph at all, so a
 *    thread runs as it did before graphs had names.
 * 4. crew-steps: no catalog graph has the crew's roles, so each role the crew has runs its step.
 *
 * A graph the runner cannot run is never picked. The pick reads only the recipe and the crew. A
 * rule over the checks or the providers connected would make the same crew run differently from
 * one plan to the next, so none exists until a graph needs one.
 */
export function selectGraph(facts: GraphFacts): GraphPick {
  const { recipe, crew } = facts;
  if (recipe?.feature)
    return {
      graphId: 'long-run',
      rule: 'feature-loop',
      reason: `The saved loop selected feature ${recipe.feature}.`,
    };
  if (recipe)
    return {
      graphId: null,
      rule: 'recipe',
      reason: recipe.graph
        ? `The recipe ${recipe.name} sets its own graph.`
        : `The recipe ${recipe.name} sets no graph, so each role in its crew runs its step.`,
    };
  if (!crew) return { graphId: null, rule: 'crew-steps', reason: 'The thread has no crew.' };
  const roles = stepRoles(crew.members.map((member) => member.role));
  const match = catalogGraphs().find(
    (entry) => !entry.unsupported && !entry.featureLoopOnly && stepRoles(entry.roles) === roles,
  );
  if (match)
    return {
      graphId: match.id,
      rule: 'crew',
      reason:
        crew.name === match.preset
          ? `The thread's crew is ${crew.name}.`
          : `The thread's crew, ${crew.name}, has the roles ${match.name} uses.`,
    };
  return {
    graphId: null,
    rule: 'crew-steps',
    reason: `No catalog graph has the roles of the crew ${crew.name}, so each of its roles runs its step.`,
  };
}

/** The name of the graph a pick runs: a catalog graph's, or Recipe or Crew where none runs. */
export function graphName(pick: GraphPick): string {
  if (pick.graphId !== null) return GRAPH_CATALOG[pick.graphId].name;
  return pick.rule === 'recipe' ? 'Recipe' : 'Crew';
}

/** The pick as one line, for the plan card and the command line. */
export const graphLine = (pick: GraphPick): string => `Graph: ${graphName(pick)}. ${pick.reason}`;

/**
 * Whether the plan has not started: it waits for Run, or it was cancelled before Run. Its graph can
 * still change. Every path that runs a plan marks it started. A plan stored before that mark counts
 * as not started while it is stopped and no slice has a turn.
 */
export const beforeRun = (plan: Pick<ChatPlanState, 'phase' | 'slices' | 'started'>): boolean =>
  plan.phase === 'proposed' ||
  (plan.phase === 'stopped' &&
    !plan.started &&
    plan.slices.every((slice) => slice.turnId === null));
