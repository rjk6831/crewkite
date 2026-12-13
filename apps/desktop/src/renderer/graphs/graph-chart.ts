import {
  beforeRun,
  type CatalogGraph,
  type ChatCatalogRead,
  type ChatCheck,
  type ChatCheckRun,
  type ChatCrew,
  type ChatCrewRole,
  type ChatPlanState,
  type ChatTurn,
  dryRunGraph,
  GRAPH_CATALOG,
  type GraphId,
  type GraphPolicy,
  listedEffort,
  MAX_PLAN_SLICES,
  type PlanRecipeGraph,
  resolveGraphPolicy,
  stageChecks,
  withDeclaredChecks,
} from '@crewkite/contracts';
import { graphTurns, localHandOn, plural, ruleWords, stageList } from '../recipes/graph-model.ts';

// A graph drawn as a flow chart, and where a plan stands on it. Every function here is pure and
// knows no DOM. The steps come from a resolved policy (ADR 0062), and the states come only from
// records the thread already holds: the plan card, the turns, and the check runs.

/** A step of a graph. The ones marked per slice run once for each slice of a plan. */
export type GraphStepId =
  | 'plan'
  | 'build'
  | 'slice-checks'
  | 'review'
  | 'fix'
  | 'challenge-slice'
  | 'merge'
  | 'merge-checks'
  | 'final-review'
  | 'challenge'
  | 'closing-fix'
  | 'accept-checks';

export type GraphStep<Id extends string = GraphStepId> = {
  id: Id;
  /** A model turn, a check run, or a step the controller does itself. */
  kind: 'turn' | 'check' | 'effect';
  title: string;
  /** The title the compact chart shows. */
  short: string;
  detail: string;
  perSlice: boolean;
};

type GraphEdge<Id extends string = GraphStepId> = {
  from: Id;
  to: Id;
  back: boolean;
  label: string | null;
};

/** Names in a sentence: "A", "A and B", "A, B and C", or with "or". */
export const listWords = (names: readonly string[], last: 'and' | 'or' = 'and') =>
  names.length === 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} ${last} ${names.at(-1)}`;

/** Who builds, in one sentence per fact: the builders, the rules and the Local fallback. */
function buildDetail(policy: GraphPolicy): string {
  const names = policy.builders.map((builder) => builder.name ?? 'The builder');
  const who =
    names.length === 1 ? `${names[0]} takes each slice.` : `${listWords(names)} build the slices.`;
  const rules = policy.assign
    ? policy.assign.map((rule) => `${ruleWords(rule)}.`)
    : policy.fixer
      ? ['A hard slice goes to the fixer when it runs a model of its own.']
      : [];
  const handOn = localHandOn(policy);
  const fallback = handOn
    ? [`A Local build that outgrows its window goes to ${handOn.name ?? 'the builder'} once.`]
    : [];
  return [who, ...rules, ...fallback].join(' ');
}

function sliceCheckDetail(policy: GraphPolicy | StagedPolicy): string {
  if ('sliceGates' in policy && policy.sliceGates.slice) {
    const { base } = policy.sliceGates.slice;
    const added = policy.checks.slice.filter((command) => !base.includes(command));
    const configured = base.length ? `${stageList(base)} at the slice gate. ` : '';
    return `${configured}A writing slice runs its own declared checks after a build or fix. Declared checks include ${added.join(', ')}.`;
  }
  return `${stageList(policy.checks.slice)}, in the slice's copy after each build and fix.`;
}

function mergeCheckDetail(policy: GraphPolicy | StagedPolicy): string {
  if ('sliceGates' in policy && policy.sliceGates.merge) {
    const { base } = policy.sliceGates.merge;
    const added = policy.checks.merge.filter((command) => !base.includes(command));
    const configured = base.length ? `${stageList(base)} after each merge. ` : '';
    return `${configured}After resolving a conflict, the controller runs the slice's declared checks on what merged. Declared checks include ${added.join(', ')}.`;
  }
  return `${stageList(policy.checks.merge)}, in the thread's copy after each merge.`;
}

/**
 * The steps a policy runs, in the order a slice meets them. A step the policy leaves out is not
 * drawn: no review with no rounds, no fix when nothing can ask for one, no check stage with an
 * empty list. The review and fix counts come from `graphTurns`, as on the Recipes page.
 */
export function graphSteps(policy: ChartPolicy | StagedPolicy): GraphStep[] {
  const { review: reviews, fix: fixes } = graphTurns(policy, 1);
  const close = !policy.featureLoop && !policy.readOnly;
  const steps: (GraphStep | null)[] = [
    {
      id: 'plan',
      kind: 'turn',
      title: 'Plan',
      short: 'Plan',
      detail: policy.featureLoop
        ? 'The orchestrator plans one writing slice for the feature.'
        : `The orchestrator splits the request into up to ${MAX_PLAN_SLICES} slices.`,
      perSlice: false,
    },
    {
      id: 'build',
      kind: 'turn',
      title: 'Build',
      short: 'Build',
      detail: buildDetail(policy),
      perSlice: true,
    },
    policy.checks.slice?.length === 0
      ? null
      : {
          id: 'slice-checks',
          kind: 'check',
          title: 'Slice checks',
          short: 'Checks',
          detail: sliceCheckDetail(policy),
          perSlice: true,
        },
    reviews === 0
      ? null
      : {
          id: 'review',
          kind: 'turn',
          title: 'Review',
          short: 'Review',
          detail: `Up to ${plural(reviews, 'round', 'rounds')}, after the build and after each fix.`,
          perSlice: true,
        },
    fixes === 0
      ? null
      : {
          id: 'fix',
          kind: 'turn',
          title: 'Fix',
          short: 'Fix',
          detail: `Up to ${plural(fixes, 'fix', 'fixes')} a slice, by ${
            policy.fixBy === 'fixer' ? 'the fixer' : 'the builder that took it'
          }, when a check, a review or a challenge asks.`,
          perSlice: true,
        },
    policy.challenge === 'each-slice'
      ? {
          id: 'challenge-slice',
          kind: 'turn',
          title: 'Challenge',
          short: 'Challenge',
          detail:
            'One read-only turn for each build, before the merge. Its findings go to the fix.',
          perSlice: true,
        }
      : null,
    {
      id: 'merge',
      kind: 'effect',
      title: 'Merge',
      short: 'Merge',
      detail: "The slice merges into the thread's copy in plan order.",
      perSlice: true,
    },
    policy.checks.merge?.length === 0
      ? null
      : {
          id: 'merge-checks',
          kind: 'check',
          title: 'Merge checks',
          short: 'Checks',
          detail: mergeCheckDetail(policy),
          perSlice: true,
        },
    close
      ? {
          id: 'final-review',
          kind: 'turn',
          title: 'Final review',
          short: 'Final',
          detail: policy.final.review.useBuilder
            ? 'The last writing builder reviews the whole change at its own effort.'
            : `Review the whole change against the plan at ${policy.final.review.effort} effort.`,
          perSlice: false,
        }
      : null,
    close && policy.challenge === 'end' && policy.challenger
      ? {
          id: 'challenge',
          kind: 'turn',
          title: 'Challenge',
          short: 'Challenge',
          detail: `Challenge the whole change at ${policy.final.challenge.effort} effort.`,
          perSlice: false,
        }
      : null,
    close
      ? {
          id: 'closing-fix',
          kind: 'turn',
          title: 'Closing fix',
          short: 'Last fix',
          detail: 'The last writing builder fixes any closing findings once at its own effort.',
          perSlice: false,
        }
      : null,
    policy.checks.accept?.length === 0
      ? null
      : {
          id: 'accept-checks',
          kind: 'check',
          title: 'Accept checks',
          short: 'Accept',
          detail: `${stageList(policy.checks.accept)}, when you accept the change.`,
          perSlice: false,
        },
  ];
  return steps.filter((step): step is GraphStep => step !== null);
}

/**
 * The edges between the steps: one forward edge from each step to the next, and the loops a fix
 * makes as back edges. A fix runs the slice's gate again, or its review when it has no gate. The
 * challenge runs once for each build, so a fix never goes back to it, and its findings go forward
 * to the fix as a back edge of their own.
 */
function graphEdges(steps: readonly GraphStep[], policy: GraphPolicy): GraphEdge[] {
  const forward = steps.slice(1).map(
    (step, index): GraphEdge => ({
      from: (steps[index] as GraphStep).id,
      to: step.id,
      back: false,
      label: null,
    }),
  );
  const has = (id: GraphStepId) => steps.some((step) => step.id === id);
  if (!has('fix')) return forward;
  const again = (['slice-checks', 'review'] as const).find(has);
  return [
    ...forward,
    ...(again
      ? [
          {
            from: 'fix',
            to: again,
            back: true,
            label: `Again, up to ${plural(policy.fixLimit, 'time', 'times')}`,
          } as const,
        ]
      : []),
    ...(has('challenge-slice')
      ? [{ from: 'challenge-slice', to: 'fix', back: true, label: 'Findings' } as const]
      : []),
  ];
}

/** Where a step sits, in the chart's own units. */
export type PlacedStep<Id extends string = GraphStepId> = GraphStep<Id> & {
  x: number;
  y: number;
  w: number;
  h: number;
  lines: string[];
  /** A full chart of a plan of several slices keeps a line under the title for the slice count. */
  countLine: boolean;
};
type PlacedEdge<Id extends string = GraphStepId> = GraphEdge<Id> & {
  path: string;
  labelAt: { x: number; y: number } | null;
};
export type GraphLayout<Id extends string = GraphStepId> = {
  size: 'full' | 'compact';
  steps: PlacedStep<Id>[];
  edges: PlacedEdge<Id>[];
  /** The box around the steps that run once per slice, with its label above it. */
  group: { x: number; y: number; w: number; h: number } | null;
  /** The chart draws at this size, so its smallest text stays at 12 px. A narrower column scrolls. */
  width: number;
  height: number;
};

/** Greedy word wrap by characters. The chart's font is fixed, so a count is close enough. */
export function wrapStepDetail(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > max) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

const FULL = { x: 36, w: 320, gap: 30, top: 16, head: 30, line: 16, pad: 12, wrap: 48 };
// A compact box puts its state icon above the title, so the widest title, Challenge at 12 px, sets
// its width. Longer plans scroll horizontally.
const COMPACT = { x: 12, w: 68, h: 50, gap: 6, top: 26, below: 34 };
const GROUP_PAD = 10;
// Room right of a full chart for its loops and their labels. The longest label is "Again, up to 2
// times" at 12 px, about 130 px wide.
const LABEL_ROOM = 180;

/**
 * The flow chart of a policy, with no DOM. Full size runs top to bottom with each step's detail;
 * compact runs left to right with short titles, for the list of graphs and the thread. Back edges
 * curve to the right of a full chart and below a compact one. `counts` keeps a line in each full
 * step that repeats per slice for how many slices are past it.
 */
export function graphLayout(
  policy: ChartPolicy | StagedPolicy,
  size: 'full' | 'compact',
  counts = false,
): GraphLayout {
  const steps = graphSteps(policy);
  const edges = graphEdges(steps, policy);
  const placed: PlacedStep[] = [];
  if (size === 'full') {
    let y = FULL.top;
    let previous: GraphStep | null = null;
    for (const step of steps) {
      // The group label sits above the first step of a slice, and the box closes after the last.
      if (step.perSlice && !previous?.perSlice) y += 22;
      if (!step.perSlice && previous?.perSlice) y += GROUP_PAD;
      const lines = wrapStepDetail(step.detail, FULL.wrap);
      const countLine = counts && step.perSlice;
      const h = FULL.head + (lines.length + (countLine ? 1 : 0)) * FULL.line + FULL.pad;
      placed.push({ ...step, x: FULL.x, y, w: FULL.w, h, lines, countLine });
      y += h + FULL.gap;
      previous = step;
    }
  } else {
    let x = COMPACT.x;
    let previous: GraphStep | null = null;
    for (const step of steps) {
      if (step.perSlice !== !!previous?.perSlice && previous) x += GROUP_PAD;
      placed.push({
        ...step,
        x,
        y: COMPACT.top,
        w: COMPACT.w,
        h: COMPACT.h,
        lines: [],
        countLine: false,
      });
      x += COMPACT.w + COMPACT.gap;
      previous = step;
    }
  }
  const at = new Map(placed.map((step) => [step.id, step]));
  const slice = placed.filter((step) => step.perSlice);
  const first = slice[0];
  const last = slice.at(-1);
  const group =
    first && last
      ? size === 'full'
        ? {
            x: first.x - GROUP_PAD - 6,
            y: first.y - 22,
            w: first.w + 2 * (GROUP_PAD + 6),
            h: last.y + last.h - first.y + 22 + GROUP_PAD,
          }
        : {
            x: first.x - GROUP_PAD / 2,
            y: first.y - 20,
            w: last.x + last.w - first.x + GROUP_PAD,
            h: first.h + 20 + GROUP_PAD / 2,
          }
      : null;
  // Back edges fan out so two loops never share a curve.
  let depth = 0;
  const placedEdges = edges.map((edge): PlacedEdge => {
    const from = at.get(edge.from) as PlacedStep;
    const to = at.get(edge.to) as PlacedStep;
    if (size === 'full') {
      if (!edge.back) {
        const x = from.x + from.w / 2;
        return { ...edge, path: `M${x} ${from.y + from.h} V${to.y - 2}`, labelAt: null };
      }
      depth += 1;
      const out = from.x + from.w + (group ? GROUP_PAD + 6 : 0) + 18 * depth;
      const y1 = from.y + from.h / 2;
      const y2 = to.y + to.h / 2;
      return {
        ...edge,
        path: `M${from.x + from.w} ${y1} C${out} ${y1} ${out} ${y2} ${to.x + to.w + 2} ${y2}`,
        labelAt: { x: out - 4, y: (y1 + y2) / 2 },
      };
    }
    if (!edge.back) {
      const y = from.y + from.h / 2;
      return { ...edge, path: `M${from.x + from.w} ${y} H${to.x - 2}`, labelAt: null };
    }
    depth += 1;
    const down = from.y + from.h + (group ? GROUP_PAD / 2 : 0) + 10 * depth;
    const x1 = from.x + from.w / 2;
    const x2 = to.x + to.w / 2;
    return {
      ...edge,
      path: `M${x1} ${from.y + from.h} C${x1} ${down} ${x2} ${down} ${x2} ${to.y + to.h + 2}`,
      labelAt: null,
    };
  });
  const right = Math.max(...placed.map((step) => step.x + step.w));
  const bottom = Math.max(...placed.map((step) => step.y + step.h));
  const width = size === 'full' ? right + LABEL_ROOM : right + COMPACT.x;
  return {
    size,
    steps: placed,
    edges: placedEdges,
    group,
    width,
    height: size === 'full' ? bottom + FULL.top : bottom + COMPACT.below,
  };
}

// The catalog drawn with no particular crew: each role the graph needs, on a stand-in model. A
// chart reads only which roles exist, so the model never shows.
const SEAT = { family: 'openai', model: 'any', effort: 'default' } as const;
const crewOf = (roles: readonly ChatCrewRole[]): ChatCrew => ({
  name: 'Catalog',
  members: roles.map((role) => ({ role, selection: SEAT })),
});

/** The policy a catalog graph resolves to on a crew with exactly the roles it lists. */
export const catalogPolicy = (entry: Pick<CatalogGraph, 'graph' | 'roles'>): GraphPolicy =>
  resolveGraphPolicy({ graph: entry.graph }, crewOf(entry.roles));

/** What each catalog graph the runner runs does, in one sentence. */
export const catalogWords: Partial<Record<GraphId, string>> = {
  solo: 'One builder takes each slice and fixes what its checks find.',
  tandem: 'A builder and a reviewer. The builder fixes what the review finds.',
  balanced: 'A builder, a reviewer and a fixer on each slice, and one challenge at the end.',
};

type ChartPolicy = GraphPolicy & { featureLoop?: true; readOnly?: boolean };

/**
 * A catalog pick or recipe uses its own graph. A crew pick uses the same steps the crew would run
 * without a catalog pick (ADR 0065). The runner reads the crew live, and a finished crew pick
 * keeps the catalog graph it matched when it ran.
 */
export function chartPolicy(
  plan: Pick<ChatPlanState, 'graph' | 'phase'> & Partial<Pick<ChatPlanState, 'slices'>>,
  crew: ChatCrew,
  recipe: PlanRecipeGraph | null,
  catalog?: ChatCatalogRead,
): ChartPolicy {
  const pick = plan.graph;
  if (pick?.rule === 'feature-loop')
    return {
      ...resolveGraphPolicy({ graph: GRAPH_CATALOG['long-run'].graph }, crew, catalog),
      featureLoop: true,
    };
  if (pick?.rule === 'person' && pick.graphId)
    return resolveGraphPolicy({ graph: GRAPH_CATALOG[pick.graphId].graph }, crew, catalog);
  if (pick?.rule === 'recipe' && recipe) {
    const policy = resolveGraphPolicy({ graph: recipe }, crew, catalog);
    const writer = plan.slices?.findLast((row) => !row.readOnly)?.assignment;
    if (writer && !policy.reviewer && !policy.final.review.useBuilder)
      policy.final.review.effort = listedEffort(
        { ...writer, effort: 'default' },
        policy.final.review.effort,
        catalog,
      );
    return policy;
  }
  // Only a rules pick names a catalog graph without a person behind it.
  if (!crew.tiered && plan.phase === 'finished' && pick?.graphId)
    return catalogPolicy(GRAPH_CATALOG[pick.graphId]);
  return resolveGraphPolicy(null, crew, catalog);
}

type SliceStage = 'slice' | 'merge';
type BySlice = { base: string[]; bySlice: ReadonlyMap<number, string[]> };

export type StagedPolicy = ChartPolicy & {
  checks: Record<keyof GraphPolicy['checks'], string[]>;
  /** A live chart draws the union. Each slice's verdict uses only its own commands. */
  sliceGates: Partial<Record<SliceStage, BySlice>>;
};

function commandsForSlice(policy: StagedPolicy, stage: SliceStage, id: number): readonly string[] {
  const gate = policy.sliceGates[stage];
  return gate?.bySlice.get(id) ?? gate?.base ?? policy.checks[stage];
}

/**
 * The policy with each check stage narrowed to the checks the controller runs there on this
 * thread: the thread's enabled checks, by the stage rule in contracts. A check the person switched
 * on runs at every stage, and a stage that runs nothing has no gate to draw. `own` are the commands
 * of the recipe the run follows, or none outside a recipe run.
 */
export function stagePolicy(
  policy: ChartPolicy,
  items: readonly ChatCheck[],
  own: readonly string[],
  slices: readonly Pick<Slice, 'id' | 'readOnly' | 'doneWhen'>[] = [],
  resolved: readonly number[] = [],
): StagedPolicy {
  const at = (stage: keyof GraphPolicy['checks'], declared: readonly string[] = []) =>
    stageChecks(items, withDeclaredChecks({ commands: policy.checks[stage], own }, declared)).map(
      (item) => item.command,
    );
  const declared = slices.flatMap(({ id, readOnly, doneWhen }) => {
    if (readOnly || !doneWhen?.length) return [];
    const ids = new Set(doneWhen.map((check) => check.checkId));
    const commands = items
      .filter((item) => item.enabled && ids.has(item.id))
      .map((item) => item.command);
    return [{ id, commands }];
  });
  const sliceGates: StagedPolicy['sliceGates'] = {};
  const aggregate = (stage: SliceStage) => {
    const base = at(stage);
    const bySlice = new Map<number, string[]>();
    for (const { id, commands } of declared) {
      if (stage === 'merge' && !resolved.includes(id)) continue;
      const active = at(stage, commands);
      if (active.length > base.length) bySlice.set(id, active);
    }
    if (!bySlice.size) return base;
    sliceGates[stage] = { base, bySlice };
    return [...new Set([...base, ...Array.from(bySlice.values()).flat()])];
  };
  return {
    ...policy,
    readOnly: slices.length > 0 && slices.every((slice) => slice.readOnly),
    checks: { slice: aggregate('slice'), merge: aggregate('merge'), accept: at('accept') },
    sliceGates,
  };
}

/**
 * What a graph costs, as the most turns one slice that writes can take. The count is the dry
 * run's, the one the Recipes page shows, for the costliest slice the policy can meet.
 */
export function graphCost(policy: GraphPolicy): string {
  const sample = dryRunGraph(policy, [{ difficulty: 'medium', readOnly: false, fitsLocal: false }]);
  const each = sample.slices[0]?.turns ?? 0;
  const closing = sample.turns - each;
  return `Up to ${plural(each, 'turn', 'turns')} for each slice that writes and up to ${closing} turns to close, including retries.${localHandOn(policy) ? ' A Local build that outgrows its window takes one more.' : ''} The plan and any conflict resolve come on top.`;
}

/**
 * Where a step stands. done: the step's turn ended. The chart holds no count of what a review or
 * a challenge found, so a turn that ended reads done, and only a gate or a merge reads passed.
 * stopped: the plan stopped before the step ran for every slice. manual: the thread is in Manual,
 * where the runner runs no review, challenge or gate. unkept: the thread holds no run of the gate
 * for the slice, though the slice went past it.
 */
export type StepState =
  | 'waiting'
  | 'running'
  | 'done'
  | 'passed'
  | 'failed'
  | 'stopped'
  | 'skipped'
  | 'manual'
  | 'unkept';

export const stateWords: Record<StepState, string> = {
  waiting: 'Waiting',
  running: 'Running',
  done: 'Done',
  passed: 'Passed',
  failed: 'Failed',
  stopped: 'Stopped',
  skipped: 'Skipped',
  manual: 'Off in Manual',
  unkept: 'No kept run',
};

/** Where a step stands, and the place that shows its work. */
export type StepStatus = {
  state: StepState;
  /** For a step that runs per slice in a plan of more than one: how many slices are past it. */
  progress: string | null;
  /** The turn of the step to show: a running one, else the newest. */
  turnId: string | null;
  /** The step has a check result or a merge the Work tab shows. */
  work: boolean;
};

/** What the state mapping reads of a turn. */
export type PlanTurn = Pick<
  ChatTurn,
  'id' | 'role' | 'state' | 'sequence' | 'startedAt' | 'slice' | 'step'
>;

/** What a plan's states are read from: the plan card and the records the thread holds. */
type PlanRecords = {
  plan: ChatPlanState;
  /** The policy the chart draws, from `chartPolicy` and `stagePolicy`. */
  policy: StagedPolicy;
  turns: readonly PlanTurn[];
  runs: readonly ChatCheckRun[];
  manual: boolean;
};

type Slice = ChatPlanState['slices'][number];

/**
 * `seen` marks a state read from a record, and `past` a slice that has gone past the step. `lost`
 * marks a step a failed slice never reached, when no record says where it failed. `out` marks a
 * slice that sits out the current Run, so its Failed is from an earlier one.
 */
type Mark = {
  state: StepState;
  turn: PlanTurn | null;
  seen: boolean;
  past: boolean;
  lost?: true;
  out?: true;
};

const BUILDS: ReadonlySet<ChatTurn['role']> = new Set(['assistant', 'ask']);
const OPEN: ReadonlySet<ChatTurn['state']> = new Set(['queued', 'running', 'waiting-permission']);
const TRIGGER: Partial<Record<GraphStepId, ChatCheckRun['trigger']>> = {
  'slice-checks': 'after-write',
  'merge-checks': 'combined',
  'accept-checks': 'accept',
};
/** The steps Manual runs none of: the runner moves a slice from its build straight to its merge. */
const OFF_IN_MANUAL: ReadonlySet<GraphStepId> = new Set([
  'slice-checks',
  'review',
  'fix',
  'challenge-slice',
  'merge-checks',
  'challenge',
]);
const LANE_STEP: Record<NonNullable<Slice['lane']>['step'], GraphStepId> = {
  build: 'build',
  review: 'review',
  fix: 'fix',
  challenge: 'challenge-slice',
  merge: 'merge',
  resolve: 'merge',
};
const PAST: ReadonlySet<StepState> = new Set(['done', 'passed', 'skipped', 'unkept']);

const turnState = (turn: PlanTurn): StepState =>
  OPEN.has(turn.state)
    ? 'running'
    : turn.state === 'done'
      ? 'done'
      : turn.state === 'stopped'
        ? 'stopped'
        : 'failed';

/**
 * A gate's state from the newest run of each of its checks: running while one runs, failed when
 * one failed or ended with no result, stopped when one was stopped, and passed when every command
 * the stage runs has a run and all of them passed. The thread keeps the newest nine runs, so a
 * gate missing the run of one of its commands reads No kept run: that run may have failed.
 */
function gateState(runs: readonly ChatCheckRun[], commands: readonly string[]): StepState | null {
  const newest = [...new Map(runs.map((run) => [run.checkId, run])).values()];
  if (newest.length === 0) return null;
  const has = (...statuses: ChatCheckRun['status'][]) =>
    newest.some((run) => statuses.includes(run.status));
  const whole = commands.every((command) => newest.some((run) => run.command === command));
  return has('running')
    ? 'running'
    : has('failed', 'unknown')
      ? 'failed'
      : has('stopped')
        ? 'stopped'
        : whole
          ? 'passed'
          : 'unkept';
}

const STAGE = { 'slice-checks': 'slice', 'merge-checks': 'merge' } as const;

function sliceAttempt(slice: Slice, turns: readonly PlanTurn[]) {
  if (slice.turnId === null) return { build: null, attempt: [] };
  const own = turns.filter((turn) => turn.slice === slice.id);
  const build = own.findLast((turn) => BUILDS.has(turn.role)) ?? null;
  return { build, attempt: build ? own.filter((turn) => turn.sequence >= build.sequence) : [] };
}

/** Declared merge checks apply only when this attempt finished a resolve turn. */
export function resolvedGraphSlices(plan: ChatPlanState, turns: readonly PlanTurn[]): number[] {
  const orchestrator = turns.find((turn) => turn.id === plan.orchestratorTurnId);
  if (!orchestrator) return [];
  const later = turns
    .filter((turn) => turn.sequence > orchestrator.sequence)
    .sort((a, b) => a.sequence - b.sequence);
  return plan.slices.flatMap((slice) => {
    const { attempt } = sliceAttempt(slice, later);
    const resolve = attempt.findLast((turn) => turn.step === 'resolve');
    return resolve?.state === 'done' ? [slice.id] : [];
  });
}

/**
 * Where one slice stands on each step it runs. Everything comes from its newest attempt: the turns
 * from its newest build on and the check runs since that build started. A retry or a Local build
 * handed on clears the slice's turn, so until the new build opens the slice has no attempt and
 * every step waits.
 */
function sliceMarks(
  slice: Slice,
  order: readonly GraphStepId[],
  records: PlanRecords,
  turns: readonly PlanTurn[],
  runs: readonly ChatCheckRun[],
  settled: boolean,
): Map<GraphStepId, Mark> {
  const { build, attempt } = sliceAttempt(slice, turns);
  const checked = build
    ? runs.filter((run) => run.slice === slice.id && run.startedAt >= build.startedAt)
    : [];
  // The runner marks the turn that resolves a merge conflict. It counts toward the merge.
  const resolve = attempt.filter((turn) => turn.step === 'resolve').at(-1) ?? null;
  // The runner sets a resolve lane only on a slice it has blocked.
  const resolving = slice.lane?.step === 'resolve';
  const newest = (match: (turn: PlanTurn) => boolean) => {
    const turn = attempt.filter(match).at(-1);
    return turn ? { state: turnState(turn), turn } : null;
  };
  // A declared gate verifies the latest write. If a fix's gate never starts, the build's runs
  // cover earlier work. Legacy cards still show their last recorded execution.
  const gate = (id: keyof typeof STAGE): Omit<Mark, 'seen' | 'past'> | null => {
    const mine = checked.filter((run) => run.trigger === TRIGGER[id]);
    const last = mine.at(-1)?.startedAt ?? '';
    const wrote =
      attempt.findLast(
        (turn) =>
          (BUILDS.has(turn.role) || turn.role === 'fixer') &&
          (slice.doneWhen?.length
            ? id === 'merge-checks' || turn.step !== 'resolve'
            : turn.startedAt <= last),
      )?.startedAt ?? '';
    const state = gateState(
      mine.filter((run) => run.startedAt >= wrote),
      commandsForSlice(records.policy, STAGE[id], slice.id),
    );
    // A change in settings can hold a run that passed. The current gate takes its verdict from
    // the slice, since the held run verified nothing. A later review or merge leaves the older
    // slice gate's verdict alone. A feature finishes only after its merge verification is saved.
    if (
      id === 'merge-checks' &&
      records.plan.graph?.rule === 'feature-loop' &&
      state === 'passed'
    ) {
      if (slice.status === 'failed') return { state: 'failed', turn: null };
      const phase = records.plan.phase;
      if (phase !== 'finished')
        return { state: phase === 'running' ? 'running' : 'stopped', turn: null };
    }
    if (
      state === 'passed' &&
      slice.status === 'failed' &&
      slice.doneWhen?.some((check) => check.status !== 'passed')
    ) {
      const current =
        id === 'merge-checks'
          ? resolve?.state === 'done'
          : !resolve &&
            !checked.some((run) => run.trigger === 'combined') &&
            !attempt.some(
              (turn) =>
                turn.startedAt >= last && (turn.role === 'reviewer' || turn.role === 'challenger'),
            );
      if (current) return { state: 'failed' as const, turn: null };
    }
    return state && { state, turn: null };
  };
  const lane = slice.lane;
  const due =
    !records.manual &&
    !!lane &&
    !lane.pending &&
    (lane.step === 'build' || lane.step === 'fix') &&
    attempt.find((turn) => turn.id === slice.turnId)?.state === 'done';
  const record: Partial<Record<GraphStepId, Omit<Mark, 'seen' | 'past'> | null>> = {
    build: build && { state: turnState(build), turn: build },
    'slice-checks': gate('slice-checks'),
    review: newest((turn) => turn.role === 'reviewer'),
    fix: newest((turn) => turn.role === 'fixer' && turn.step !== 'resolve'),
    'challenge-slice': newest((turn) => turn.role === 'challenger'),
    merge:
      slice.status === 'done'
        ? { state: 'passed', turn: resolve }
        : resolving
          ? { state: 'running', turn: resolve }
          : slice.status === 'blocked'
            ? { state: 'failed', turn: resolve }
            : null,
    'merge-checks': gate('merge-checks'),
  };
  // A lane waits at a step whose turn has not opened, often behind a busy family. A lane at the
  // merge waits its turn behind earlier slices, since a merge itself takes no time to watch.
  if (lane && (lane.pending || lane.step === 'merge')) {
    const id = LANE_STEP[lane.step];
    record[id] = { state: 'waiting', turn: record[id]?.turn ?? null };
  }
  const seen = order.map((id) => record[id] ?? null);
  const lastSeen = seen.findLastIndex((mark) => mark !== null);
  // A slice loops. A gate can send it to a fix before its review, and a challenge back to a fix.
  // While its lane is at a step that loops, a turn step to the left of the newest record can
  // still come, so only the merge or the end of the slice passes it for sure. A lane that loops
  // has not merged, so the only steps to its left are turns and the slice gate.
  const looping = !!lane && lane.step !== 'merge' && lane.step !== 'resolve';
  const marks = new Map<GraphStepId, Mark>();
  for (const [at, id] of order.entries()) {
    const mark = seen[at];
    const gone = slice.status === 'done' || (at < lastSeen && !(looping && !TRIGGER[id]));
    if (mark)
      marks.set(id, {
        ...mark,
        seen: true,
        past: PAST.has(mark.state),
        ...(slice.status === 'not-run' ? { out: true as const } : {}),
      });
    else if (records.manual && OFF_IN_MANUAL.has(id))
      marks.set(id, { state: 'manual', turn: null, seen: false, past: gone });
    else if (gone)
      // The slice went past this step: a gate whose runs the thread does not hold, a turn it did
      // not need.
      marks.set(id, {
        state: TRIGGER[id] ? 'unkept' : id === 'merge' ? 'passed' : 'skipped',
        turn: null,
        seen: false,
        past: true,
      });
    else
      marks.set(id, {
        state: settled ? 'stopped' : 'waiting',
        turn: null,
        seen: false,
        past: false,
      });
  }
  // The slice gate runs once a build or fix ends and before the lane moves on, so a lane still at
  // that step with its turn done is in its gate. Only a slice that writes, on a graph whose slice
  // stage has commands, has the step. Until the gate saves a run, the Work tab has nothing to show
  // for it. A lane at a build or fix that is not pending belongs to a running slice.
  if (due && marks.has('slice-checks'))
    marks.set('slice-checks', {
      state: 'running',
      turn: null,
      seen: !!record['slice-checks'],
      past: false,
    });
  // A slice can fail with no record of where: a review that could not start, or one that ended
  // without stating its findings. The chart cannot tell which step that was, so it marks none of
  // them failed and counts the slice as failed on each step it never reached.
  // A step that stopped leaves its slice not run, so a failed slice never holds a stopped record.
  if (slice.status === 'failed' && !seen.some((mark) => mark?.state === 'failed'))
    for (const [id, mark] of marks) if (!mark.past) marks.set(id, { ...mark, lost: true });
  return marks;
}

/**
 * One step's state across the slices it runs for. A step has done marks or passed marks, never
 * both: turns end done, and gates and the merge pass. A Failed from a slice that sits out the
 * current Run ranks below a step that runs now.
 */
function across(marks: readonly Mark[]): StepState {
  const has = (state: StepState) => marks.some((mark) => mark.state === state);
  if (marks.some((mark) => mark.state === 'failed' && !mark.out)) return 'failed';
  for (const state of ['running', 'failed', 'stopped', 'waiting', 'unkept'] as const)
    if (has(state)) return state;
  const ended = marks.find((mark) => mark.state === 'passed' || mark.state === 'done');
  return ended?.state ?? (has('manual') ? 'manual' : 'skipped');
}

/**
 * Where a plan stands on each step of its graph. A step that runs per slice reads failed when a
 * slice failed there, running while one runs there, stopped when the plan stopped before some
 * slice reached it, and waiting while one has yet to. Only once every slice is past it does it
 * read done or passed, or No kept run for a gate with no run the thread holds. Its count says how
 * many slices are past it, how many skipped it and how many failed before it with no record of
 * where. Only the turns and check runs since the plan's own turn count, so an earlier plan on the
 * thread adds nothing. A plan whose own turn is not among the turns has no states: null.
 */
export function planStates(
  steps: readonly Pick<GraphStep, 'id' | 'kind' | 'perSlice'>[],
  read: PlanRecords,
): Record<GraphStepId, StepStatus> | null {
  const { plan } = read;
  const own = read.turns.find((turn) => turn.id === plan.orchestratorTurnId);
  if (!own) return null;
  // A finished plan ran in the mode it had then. Manual now says nothing about it.
  const manual = read.manual && plan.phase !== 'finished';
  const records = { ...read, manual };
  const turns = read.turns
    .filter((turn) => turn.sequence > own.sequence)
    .sort((a, b) => a.sequence - b.sequence);
  const runs = read.runs.filter((run) => run.startedAt >= own.startedAt);
  // A plan cancelled before Run can still run, so its steps wait the way a proposed plan's do.
  const started = !beforeRun(plan);
  const settled = started && plan.phase !== 'running';
  const order = steps.filter((step) => step.perSlice).map((step) => step.id);
  const per = plan.slices.map((slice) => {
    // A slice that only reads takes no review, fix, check or merge of its own.
    const own = slice.readOnly
      ? ['build' as const]
      : order.filter((step) => {
          if (step !== 'slice-checks' && step !== 'merge-checks') return true;
          return commandsForSlice(records.policy, STAGE[step], slice.id).length > 0;
        });
    return sliceMarks(slice, own, records, turns, runs, settled);
  });
  // A closing turn from before a slice reran belongs to a different diff.
  const closing = plan.slices.some(
    (slice) => slice.status === 'queued' || slice.status === 'running',
  )
    ? []
    : turns.slice(turns.findLastIndex((turn) => turn.slice !== undefined) + 1);
  const result = {} as Record<GraphStepId, StepStatus>;
  for (const step of steps) {
    const status: StepStatus = { state: 'waiting', progress: null, turnId: null, work: false };
    result[step.id] = status;
    if (step.id === 'plan') {
      status.state = 'done';
      status.turnId = plan.orchestratorTurnId;
    } else if (step.perSlice) {
      const marks = per.flatMap((slice) => slice.get(step.id) ?? []);
      status.state = marks.length > 0 ? across(marks) : 'skipped';
      const past = marks.filter((mark) => mark.past).length;
      const skipped = marks.filter((mark) => mark.state === 'skipped').length;
      const lost = marks.filter((mark) => mark.lost).length;
      if (started && (marks.length > 1 || lost > 0) && status.state !== 'manual')
        status.progress = `${past} of ${plural(marks.length, 'slice', 'slices')} past this step${
          skipped > 0 && status.state !== 'skipped' ? `, ${skipped} skipped` : ''
        }${lost > 0 ? `, ${lost} failed` : ''}`;
      const shown = marks.flatMap(({ turn }) => turn ?? []).sort((a, b) => a.sequence - b.sequence);
      status.turnId = (shown.find((turn) => OPEN.has(turn.state)) ?? shown.at(-1))?.id ?? null;
      // The Work tab shows a gate's runs and a slice's merge, so a gate with no run has nothing there.
      status.work =
        step.kind !== 'turn' &&
        marks.some((mark) => (mark.seen && mark.state !== 'waiting') || mark.state === 'passed');
    } else if (step.id === 'challenge' || step.id === 'final-review' || step.id === 'closing-fix') {
      // A turn sent by hand has no closing mark, even when the role matches.
      const mark = step.id === 'challenge' ? 'end-challenge' : step.id;
      const last = closing.findLast((turn) => turn.step === mark);
      status.turnId = last?.id ?? null;
      status.state = last
        ? turnState(last)
        : manual
          ? 'manual'
          : plan.phase === 'finished'
            ? 'skipped'
            : settled
              ? 'stopped'
              : 'waiting';
    } else {
      // Accept follows a finished plan, so its checks wait there and read nothing while the plan
      // runs again. A run does not record which Accept it belongs to, so Accept reads the newest
      // run of each check since the newest slice turn or closing fix. An earlier Accept checked
      // other work. A side question or a turn sent by hand leaves the Accept current.
      const accepts = started ? runs.filter((run) => run.trigger === 'accept') : [];
      const since = (
        turns.findLast((turn) => turn.slice !== undefined || turn.step === 'closing-fix') ?? own
      ).startedAt;
      const found =
        plan.phase === 'running'
          ? null
          : gateState(
              accepts.filter((run) => run.startedAt >= since),
              records.policy.checks.accept,
            );
      status.state =
        found ??
        (accepts.length > 0
          ? 'unkept'
          : settled && plan.phase === 'stopped'
            ? 'stopped'
            : 'waiting');
      status.work = found !== null;
    }
  }
  return result;
}
