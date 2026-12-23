import {
  type ChatCatalogRead,
  type ChatCrew,
  type ChatCrewRole,
  type ChatEffort,
  type ChatModelSelection,
  type ChatPlanSlice,
  crewBuilders,
} from './chat.ts';
import { MAX_LANE_FIXES, MAX_LANE_ROUNDS } from './plan-lanes.ts';
import type { PlanAssignRule, PlanRecipe } from './recipes.ts';

// The graph a plan runs, resolved once when the plan starts. A recipe's graph sets what it names
// and the crew settles the rest, so the runner asks this object and never looks a role up by
// name. Everything here is a pure function of its arguments. The desktop runs the dry run with no
// model call, so nothing here may import from outside this package.

/** A builder in crew order. `name` is null for the builder of a crew that names no builders. */
export type GraphBuilder = { name: string | null; selection: ChatModelSelection };

/** The checks of each stage by command. Null runs every enabled check, as schema 1 does. */
export type GraphChecks = {
  slice: readonly string[] | null;
  merge: readonly string[] | null;
  accept: readonly string[] | null;
};

export type GraphPolicy = {
  /** The builder member first, then the named builders in crew order. Never empty. */
  builders: readonly GraphBuilder[];
  fixer: ChatModelSelection | null;
  reviewer: ChatModelSelection | null;
  challenger: ChatModelSelection | null;
  final: { review: { effort: ChatEffort; useBuilder?: true }; challenge: { effort: ChatEffort } };
  /** The most reviews one writing slice gets. */
  reviewRounds: number;
  /** Who runs a slice's fixes: the crew's fixer, or the builder that took the slice. */
  fixBy: 'fixer' | 'builder';
  /** The most fixes one slice takes, whatever asked for them. */
  fixLimit: number;
  challenge: 'end' | 'each-slice' | 'never';
  /** The assignment rules in order, or null to assign as a schema 1 recipe does. */
  assign: readonly PlanAssignRule[] | null;
  /** Whether a Local build that outgrows the window goes to the builder member once. */
  localFallback: boolean;
  checks: GraphChecks;
};

const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'];

// A preview without a catalog can show the requested effort only.
export function listedEffort(
  selection: ChatModelSelection,
  wanted: ChatEffort,
  catalog?: ChatCatalogRead,
) {
  const model = catalog?.families
    .find((entry) => entry.family === selection.family)
    ?.models.find((entry) => entry.model === selection.model);
  if (!model || wanted === 'default' || model.efforts.includes(wanted)) return wanted;
  const ceiling = wanted === 'xhigh' ? levels.length - 1 : levels.indexOf(wanted);
  return (
    levels.findLast((level, index) => index <= ceiling && model.efforts.includes(level)) ??
    model.defaultEffort
  );
}

export function tieredCrew(crew: ChatCrew, catalog: ChatCatalogRead): ChatCrew {
  const builder = crew.members.find((m) => m.role === 'builder');
  if (!builder) throw new Error('The tiered crew needs a builder.');
  const reviewer = crew.members.find((m) => m.role === 'reviewer');
  const members = crew.members.map((member) => {
    const { selection, role } = member;
    const independent =
      reviewer &&
      new Set([builder.selection.family, reviewer.selection.family, selection.family]).size === 3;
    const wanted = role === 'challenger' ? (independent ? 'xhigh' : 'high') : 'medium';
    return {
      ...member,
      ...(role === 'builder' ? { name: 'Regular' } : {}),
      selection: { ...selection, effort: listedEffort(selection, wanted, catalog) },
    };
  });
  const selection = builder.selection;
  return {
    name: 'Full crew tiered',
    tiered: true,
    members,
    builders: [
      {
        name: 'Heavy',
        selection: { ...selection, effort: listedEffort(selection, 'high', catalog) },
      },
    ],
  };
}

/**
 * The policy a plan runs. With no recipe, or a recipe with no graph, every value reproduces the
 * plan runner as it stood before graphs: each default names the code in
 * apps/controller/src/chat/plan-runner.ts or plan.ts that it mirrors.
 */
export function resolveGraphPolicy(
  recipe: Pick<PlanRecipe, 'graph'> | null,
  crew: ChatCrew,
  catalog?: ChatCatalogRead,
): GraphPolicy {
  const graph = recipe?.graph;
  const steps = graph?.steps;
  const has = (role: ChatCrewRole) => crew.members.some((member) => member.role === role);
  const member = (role: ChatCrewRole) =>
    crew.members.find((m) => m.role === role)?.selection ?? null;
  const fixer = member('fixer');
  const challenger = member('challenger');
  const reviewer = member('reviewer');
  const final = (selection: ChatModelSelection | null, effort?: ChatEffort) => ({
    effort:
      selection && effort
        ? listedEffort(selection, effort, catalog)
        : (selection?.effort ?? effort ?? 'default'),
  });
  const heavy = crew.tiered && crew.builders?.some((b) => b.name === 'Heavy');
  return {
    // assignPlan hands assignSlice the builder member, and a crew without graphs has no other.
    builders: crewBuilders(crew),
    fixer,
    reviewer,
    challenger,
    final: {
      review:
        !reviewer && !graph?.final?.review && !crew.tiered
          ? { effort: member('builder')?.effort ?? 'default', useBuilder: true }
          : final(reviewer, graph?.final?.review?.effort ?? (crew.tiered ? 'xhigh' : undefined)),
      challenge: final(challenger, graph?.final?.challenge?.effort),
    },
    // `chained`: a writing slice is reviewed when the crew has a reviewer, after its build and
    // after each fix, so at most MAX_FIXES + 1 rounds.
    reviewRounds: steps?.review?.rounds ?? (has('reviewer') ? MAX_LANE_ROUNDS : 0),
    // laneSelection: the crew's fixer runs a fix, and a crew with none fixes on the slice's model.
    fixBy: steps?.fix?.by ?? (fixer ? 'fixer' : 'builder'),
    // MAX_FIXES, which gateEnded and the review step both count against.
    fixLimit: steps?.fix?.fixes ?? MAX_LANE_FIXES,
    // close and challengeReport: one challenge after the last slice, and a crew with no
    // challenger finishes there.
    challenge: steps?.challenge?.when ?? (has('challenger') ? 'end' : 'never'),
    // Null keeps assignSlice as it is: the builder takes a slice, and a fixer on its own model
    // takes a hard one.
    assign: graph?.assign ?? (heavy ? [{ when: { difficulty: 'hard' }, to: 'Heavy' }] : null),
    // handOn: a Local build that failed for its window goes to the builder member once.
    localFallback: graph?.local?.fallback ?? true,
    // One enabled set runs at the slice gate, after each merge and at Accept.
    checks: {
      slice: graph?.checks?.slice ?? null,
      merge: graph?.checks?.merge ?? null,
      accept: graph?.checks?.accept ?? null,
    },
  };
}

/** What a rule reads about a slice. `fitsLocal` is the plan-time fit check on the Local window. */
export type GraphSlice = Pick<ChatPlanSlice, 'difficulty' | 'readOnly'> & { fitsLocal: boolean };

/**
 * The first rule that matches the slice, by its index from 0, and where it sends the slice. Null
 * when the policy has no rules or none matches, and the caller assigns by its default.
 */
export function pickByRules(
  slice: GraphSlice,
  policy: Pick<GraphPolicy, 'assign'>,
): { to: PlanAssignRule['to']; rule: number } | null {
  const rules = policy.assign ?? [];
  const rule = rules.findIndex(
    ({ when }) =>
      (when.difficulty ?? slice.difficulty) === slice.difficulty &&
      (when.readOnly ?? slice.readOnly) === slice.readOnly &&
      (when.fitsLocal ?? slice.fitsLocal) === slice.fitsLocal,
  );
  const match = rules[rule];
  return match ? { to: match.to, rule } : null;
}

/** A crew member a slice's build runs on. `name` is null for the fixer and an unnamed builder. */
export type GraphTaker = {
  role: 'builder' | 'fixer';
  name: string | null;
  selection: ChatModelSelection;
};

export type GraphDryRunSlice = {
  /**
   * Who builds the slice. Null when the fit check leaves no crew member, and the handoff rule
   * moves the slice or the plan stops.
   */
  to: GraphTaker | null;
  /** The rule that matched, from 0, or null where the default decided. */
  rule: number | null;
  /** Whether the build runs on Local, and who builds it again once if it outgrows the window. */
  local: { tried: boolean; fallback: GraphTaker | null };
  /** The checks of the slice's gate and of its merge. A slice that only reads runs neither. */
  checks: { slice: readonly string[] | null; merge: readonly string[] | null };
  /** The most turns the slice can take. */
  turns: number;
};

export type GraphDryRun = {
  slices: GraphDryRunSlice[];
  closing: { step: 'review' | 'challenge' | 'fix'; selection: ChatModelSelection }[];
  accept: readonly string[] | null;
  /**
   * Includes one count retry per reader and one closing fix. The plan itself, a resolve after a
   * merge conflict and a report's closing message come on top.
   */
  turns: number;
};

const sameModel = (a: ChatModelSelection, b: ChatModelSelection) =>
  a.family === b.family && a.model === b.model;

/**
 * What the policy does with sample slices, for the editor's dry run. It knows nothing of
 * connections or allowance, so it shows the crew's own choice. A slice that only reads gets no
 * review, fix or challenge of its own, as in a plan.
 */
export function dryRunGraph(
  policy: GraphPolicy,
  slices: readonly GraphSlice[],
  catalog?: ChatCatalogRead,
): GraphDryRun {
  const builders = policy.builders.map((builder): GraphTaker => ({ role: 'builder', ...builder }));
  const first = builders[0] as GraphTaker;
  const fixer: GraphTaker | null = policy.fixer && {
    role: 'fixer',
    name: null,
    selection: policy.fixer,
  };
  const target = (to: PlanAssignRule['to']) =>
    to === 'fixer' ? fixer : (builders.find((builder) => builder.name === to) ?? null);
  const rows = slices.map((slice): GraphDryRunSlice => {
    const picked = pickByRules(slice, policy);
    // Without rules a fixer on a model of its own takes a hard slice, and each is the other's
    // next choice. A rule's pick falls back to the builder member.
    const own = fixer && !sameModel(fixer.selection, first.selection) ? fixer : null;
    const order = picked
      ? [target(picked.to), first]
      : policy.assign
        ? [first]
        : slice.difficulty === 'hard' && own
          ? [own, first]
          : [first, own];
    // The fit check passes over a member on Local when the slice's files do not fit its window.
    const to =
      order.find((member) => member && (member.selection.family !== 'local' || slice.fitsLocal)) ??
      null;
    const tried = to?.selection.family === 'local';
    const fallback =
      tried && policy.localFallback && first.selection.family !== 'local' ? first : null;
    const writes = !slice.readOnly;
    // A writing slice gets one fresh build if the first attempt changes no files.
    const builds = writes ? 2 : 1;
    const reviews = writes ? Math.min(policy.reviewRounds, policy.fixLimit + 1) : 0;
    const challenge = writes && policy.challenge === 'each-slice' ? 1 : 0;
    // A fix needs something to ask for it: a gate that runs a check, a review or a challenge.
    const asked = policy.checks.slice?.length !== 0 || reviews > 0 || challenge > 0;
    const fixes = writes && asked ? policy.fixLimit : 0;
    return {
      to,
      rule: picked?.rule ?? null,
      local: { tried, fallback },
      checks: writes
        ? { slice: policy.checks.slice, merge: policy.checks.merge }
        : { slice: [], merge: [] },
      // A build that outgrew Local is one turn before the slice starts over on the fallback.
      turns: (fallback ? 1 : 0) + builds + 2 * reviews + fixes + 2 * challenge,
    };
  });
  const closing: GraphDryRun['closing'] = [];
  const last = rows.findLast((_, index) => !slices[index].readOnly);
  if (last) {
    const builder = last.to?.selection ?? first.selection;
    const review = policy.reviewer ?? builder;
    closing.push({
      step: 'review',
      selection: {
        ...review,
        effort: policy.final.review.useBuilder
          ? builder.effort
          : listedEffort(review, policy.final.review.effort, catalog),
      },
    });
    if (policy.challenge === 'end' && policy.challenger)
      closing.push({
        step: 'challenge',
        selection: { ...policy.challenger, effort: policy.final.challenge.effort },
      });
    closing.push({ step: 'fix', selection: builder });
  }
  return {
    slices: rows,
    closing,
    accept: policy.checks.accept,
    turns: rows.reduce(
      (sum, row) => sum + row.turns,
      closing.reduce((sum, step) => sum + (step.step === 'fix' ? 1 : 2), 0),
    ),
  };
}
