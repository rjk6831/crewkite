import {
  type ChatCatalogRead,
  type ChatEffort,
  type ChatFamily,
  crewBuilders,
  dryRunGraph,
  type GraphPolicy,
  type GraphSlice,
  type GraphTaker,
  MAX_PLAN_SLICES,
  type PlanAssignRule,
  type PlanRecipe,
  type PlanRecipeGraph,
  resolveGraphPolicy,
} from '@crewkite/contracts';
import { renameBuilder } from '../settings/preferences.ts';

// What the editor works out from a recipe's graph: the words for each part, the parts a save
// keeps, what each choice costs and why the contract would refuse it. Every part of a graph is
// optional and a part left out runs as a recipe with no graph does, so the editor writes a part
// only while it differs from that. All of it is pure, so the tests read what the form shows.

/** The stages a graph names checks for, in the order a run reaches them. */
export const STAGES = ['slice', 'merge', 'accept'] as const;
export type Stage = (typeof STAGES)[number];

export const stageWords: Record<Stage, string> = {
  slice: 'Slice gate',
  merge: 'Merge',
  accept: 'Accept',
};
export const challengeWords: Record<GraphPolicy['challenge'], string> = {
  end: 'At the end',
  'each-slice': 'Each slice',
  never: 'Never',
};
export const fixByWords: Record<GraphPolicy['fixBy'], string> = {
  fixer: 'Fixer',
  builder: 'The builder that took the slice',
};
export const difficultyWords = { easy: 'Easy', medium: 'Medium', hard: 'Hard' } as const;

/** The policy a run of the recipe follows: its graph, with the crew settling what it leaves out. */
export const graphPolicy = (recipe: PlanRecipe): GraphPolicy =>
  resolveGraphPolicy(recipe, recipe.crew);
/**
 * The policy with each stage the graph leaves out read as the recipe's own checks, the ones a run
 * of it switches on. A run gates only on checks it has, so a recipe with no checks runs none at
 * any stage. The steps, the cost lines and the dry run all count from this.
 */
export function runPolicy(recipe: PlanRecipe, catalog?: ChatCatalogRead): GraphPolicy {
  const policy = resolveGraphPolicy(recipe, recipe.crew, catalog);
  const own = stageChoices(recipe);
  const { slice, merge, accept } = policy.checks;
  return { ...policy, checks: { slice: slice ?? own, merge: merge ?? own, accept: accept ?? own } };
}
/** What each part runs with when the graph leaves it out. */
const defaults = (recipe: PlanRecipe): GraphPolicy => resolveGraphPolicy(null, recipe.crew);

/** Drops the keys of an object that hold nothing. True when a key is left. */
function keep(value: object): boolean {
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return Object.keys(record).length > 0;
}

/**
 * Drops the parts of a graph that set nothing, and the graph once nothing is left, so a graph put
 * back to its defaults saves as no graph at all. An empty stage stays: it runs no check.
 */
export function pruneGraph(recipe: PlanRecipe): void {
  const graph = recipe.graph;
  if (!graph) return;
  if (graph.steps && !keep(graph.steps)) delete graph.steps;
  if (graph.final && !keep(graph.final)) delete graph.final;
  if (graph.assign?.length === 0) delete graph.assign;
  if (graph.checks && !keep(graph.checks)) delete graph.checks;
  if (!keep(graph)) delete recipe.graph;
}

const graphOf = (draft: PlanRecipe): PlanRecipeGraph => {
  draft.graph ??= {};
  return draft.graph;
};
const stepsOf = (draft: PlanRecipe) => {
  const graph = graphOf(draft);
  graph.steps ??= {};
  return graph.steps;
};

// Each setter writes its part only while it differs from what the crew gives with no graph.

export function setReviews(draft: PlanRecipe, rounds: number): void {
  const steps = stepsOf(draft);
  if (rounds === defaults(draft).reviewRounds) delete steps.review;
  else steps.review = { rounds };
  pruneGraph(draft);
}

export function setFix(draft: PlanRecipe, by: GraphPolicy['fixBy'], fixes: number): void {
  const plain = defaults(draft);
  const steps = stepsOf(draft);
  if (by === plain.fixBy && fixes === plain.fixLimit) delete steps.fix;
  else steps.fix = { by, fixes };
  pruneGraph(draft);
}

export function setChallenge(draft: PlanRecipe, when: GraphPolicy['challenge']): void {
  const steps = stepsOf(draft);
  if (when === defaults(draft).challenge) delete steps.challenge;
  else steps.challenge = { when };
  pruneGraph(draft);
}

export const finalSteps = ['review', 'challenge'] as const;
export const finalLabels = { review: 'Final review', challenge: 'Final challenge' };

export function setFinalEffort(
  draft: PlanRecipe,
  step: keyof GraphPolicy['final'],
  effort: ChatEffort | null,
): void {
  const graph = graphOf(draft);
  graph.final ??= {};
  if (effort === null) delete graph.final[step];
  else graph.final[step] = { effort };
  pruneGraph(draft);
}

export function setRules(draft: PlanRecipe, rules: PlanAssignRule[]): void {
  const graph = graphOf(draft);
  if (rules.length > 0) graph.assign = rules;
  else delete graph.assign;
  pruneGraph(draft);
}

export function setFallback(draft: PlanRecipe, on: boolean): void {
  const graph = graphOf(draft);
  if (on) delete graph.local;
  else graph.local = { fallback: false };
  pruneGraph(draft);
}

/** Null runs every enabled check at the stage. A list runs those, and an empty one none. */
export function setStage(draft: PlanRecipe, stage: Stage, list: string[] | null): void {
  const graph = graphOf(draft);
  graph.checks ??= {};
  if (list === null) delete graph.checks[stage];
  else graph.checks[stage] = list;
  pruneGraph(draft);
}

/** The commands a stage can tick: the recipe's checks as a save writes them, each once. */
export const stageChoices = (recipe: PlanRecipe): string[] => [
  ...new Set(recipe.checks.map((check) => check.command.trim()).filter(Boolean)),
];

/**
 * A stage with one command ticked or unticked, in the order the checks run. A command the recipe
 * no longer holds stays until it is unticked, so the problem under the stage can name it.
 */
export function tickStage(
  recipe: PlanRecipe,
  stage: Stage,
  command: string,
  on: boolean,
): string[] {
  const list = (recipe.graph?.checks?.[stage] ?? []).map((item) => item.trim());
  const choices = stageChoices(recipe);
  const held = new Set(list.filter((item) => item && item !== command));
  if (on) held.add(command);
  return [
    ...choices.filter((item) => held.has(item)),
    ...[...held].filter((item) => !choices.includes(item)),
  ];
}

const sameCommand = (a: string, b: string) => a.trim() === b.trim();
/** Whether a row other than `index` holds the command, so the stages still name it. */
const heldElsewhere = (recipe: PlanRecipe, index: number, command: string) =>
  recipe.checks.some((check, at) => at !== index && sameCommand(check.command, command));

/**
 * Writes a check's command. A stage that named the old command names the new one. A cleared field
 * leaves the stages as they were, so the problem under each stage names the command until the
 * person types it again or unticks it.
 */
export function setCheckCommand(draft: PlanRecipe, index: number, command: string): void {
  const check = draft.checks[index];
  if (!check) return;
  const old = check.command;
  check.command = command;
  const stages = draft.graph?.checks;
  if (!stages || !old.trim() || !command.trim() || heldElsewhere(draft, index, old)) return;
  for (const stage of STAGES) {
    const list = stages[stage];
    if (list) stages[stage] = list.map((item) => (sameCommand(item, old) ? command.trim() : item));
  }
}

/** Removes a check, and its command from every stage that named it. */
export function removeCheck(draft: PlanRecipe, index: number): void {
  const gone = draft.checks[index];
  if (!gone) return;
  const stages = draft.graph?.checks;
  const keepName = heldElsewhere(draft, index, gone.command);
  draft.checks.splice(index, 1);
  if (!stages || keepName) return;
  for (const stage of STAGES) {
    const list = stages[stage];
    if (list) stages[stage] = list.filter((item) => !sameCommand(item, gone.command));
  }
}

/**
 * Applies a crew edit from the builder rows. A rule matches a builder by its exact name, so a rule
 * that named a renamed builder takes the new name, a change of case included. A rename keeps each
 * builder in its place, so an edit is one only when a single place holds another name. Once the
 * last named builder goes, the builder's own name goes too unless a rule names it: alone it does
 * nothing at run time and only keeps the recipe on schema 2, so an added and removed builder
 * would leave a schema 1 recipe changed.
 */
export function editCrew(
  draft: PlanRecipe,
  edit: (crew: PlanRecipe['crew']) => PlanRecipe['crew'],
): void {
  const before = crewBuilders(draft.crew).map(({ name }) => name);
  draft.crew = edit(draft.crew);
  const after = crewBuilders(draft.crew).map(({ name }) => name);
  const [only] = after;
  if (
    before.length > 1 &&
    after.length === 1 &&
    only &&
    !draft.graph?.assign?.some((rule) => rule.to === only)
  )
    draft.crew = renameBuilder(draft.crew, 'member', '').crew;
  const moved = before.flatMap((name, at) => (name === after[at] ? [] : [at]));
  if (before.length !== after.length || moved.length !== 1) return;
  const from = before[moved[0] as number];
  const to = after[moved[0] as number];
  if (!from || !to) return;
  for (const rule of draft.graph?.assign ?? []) if (rule.to === from) rule.to = to;
}

export type RuleTarget = { to: PlanAssignRule['to']; label: string; family: ChatFamily };

/** Where a rule can send slices: each named builder in crew order, then the fixer. */
export function ruleTargets(recipe: PlanRecipe): RuleTarget[] {
  const named = crewBuilders(recipe.crew).flatMap(({ name, selection }) =>
    name ? [{ to: name, label: name, family: selection.family }] : [],
  );
  const fixer = recipe.crew.members.find((member) => member.role === 'fixer');
  return fixer
    ? [...named, { to: 'fixer', label: 'Fixer', family: fixer.selection.family }]
    : named;
}

/** What a rule matches, in words. A rule that names nothing matches any slice. */
export function ruleWhen(rule: PlanAssignRule): string {
  const { difficulty, readOnly, fitsLocal } = rule.when;
  const parts = [
    difficulty ? difficultyWords[difficulty].toLowerCase() : null,
    readOnly === undefined ? null : readOnly ? 'reads only' : 'writes',
    fitsLocal === undefined ? null : fitsLocal ? 'fits Local' : 'too big for Local',
  ].filter((part) => part !== null);
  const words = parts.join(', ');
  return words ? `${words[0]?.toUpperCase()}${words.slice(1)}` : 'Any slice';
}
export const targetWords = (to: PlanAssignRule['to']) => (to === 'fixer' ? 'Fixer' : to);
export const ruleWords = (rule: PlanAssignRule) => `${ruleWhen(rule)}: ${targetWords(rule.to)}`;

/** A new rule: easy slices to the first place a rule can send them. */
export const newRule = (target: RuleTarget): PlanAssignRule => ({
  when: { difficulty: 'easy' },
  to: target.to,
});

export const stageList = (list: readonly string[] | null) =>
  list === null ? 'Every enabled check' : list.length === 0 ? 'None' : list.join(', ');

/**
 * Each part of the graph as the review reads it, with the part as the file holds it. A part left
 * out reads as the value it runs with, marked as the default.
 */
export function graphParts(
  recipe: PlanRecipe,
): { path: string; label: string; value: string; raw: unknown }[] {
  const policy = graphPolicy(recipe);
  const graph = recipe.graph;
  const mark = (raw: unknown, words: string) => (raw === undefined ? `${words} (default)` : words);
  const steps = graph?.steps;
  return [
    {
      path: 'graph.review',
      label: 'Reviews per slice',
      raw: steps?.review,
      value: mark(steps?.review, String(policy.reviewRounds)),
    },
    {
      path: 'graph.fix',
      label: 'Fixes',
      raw: steps?.fix,
      value: mark(steps?.fix, `${fixByWords[policy.fixBy]}, up to ${policy.fixLimit}`),
    },
    {
      path: 'graph.challenge',
      label: 'Challenge',
      raw: steps?.challenge,
      value: mark(steps?.challenge, challengeWords[policy.challenge]),
    },
    ...finalSteps.map((step) => ({
      path: `graph.final.${step}`,
      label: `${finalLabels[step]} effort`,
      raw: graph?.final?.[step],
      value: graph?.final?.[step]?.effort ?? 'Crew default',
    })),
    {
      path: 'graph.assign',
      label: 'Assignment rules',
      raw: graph?.assign,
      value: graph?.assign ? graph.assign.map(ruleWords).join('; ') : 'None',
    },
    {
      path: 'graph.local',
      label: 'Local fallback',
      raw: graph?.local,
      value: mark(graph?.local, policy.localFallback ? 'On' : 'Off'),
    },
    ...STAGES.map((stage) => ({
      path: `graph.checks.${stage}`,
      label: `${stageWords[stage]} checks`,
      raw: graph?.checks?.[stage],
      value: stageList(policy.checks[stage]),
    })),
  ];
}

/** Copies one key from the saved part, or drops it when the saved part has none. */
function copyKey<T extends object, K extends keyof T>(to: T, from: T | undefined, key: K) {
  const value = from?.[key];
  if (value === undefined) Reflect.deleteProperty(to, key);
  else to[key] = structuredClone(value);
}

/** The draft with one part of its graph back as the saved version holds it. */
export function revertGraph(saved: PlanRecipe, next: PlanRecipe, path: string): void {
  const part = path.slice('graph.'.length);
  const graph = graphOf(next);
  const old = saved.graph;
  if (part === 'review' || part === 'fix' || part === 'challenge') {
    graph.steps ??= {};
    copyKey(graph.steps, old?.steps, part);
  } else if (part === 'final.review' || part === 'final.challenge') {
    graph.final ??= {};
    copyKey(graph.final, old?.final, part === 'final.review' ? 'review' : 'challenge');
  } else if (part === 'assign' || part === 'local') copyKey(graph, old, part);
  else {
    const stage = STAGES.find((item) => part === `checks.${item}`);
    if (stage) {
      graph.checks ??= {};
      copyKey(graph.checks, old?.checks, stage);
    }
  }
  pruneGraph(next);
}

const hasRole = (recipe: PlanRecipe, role: string) =>
  recipe.crew.members.some((member) => member.role === role);

/**
 * Why the contract would refuse the graph, one line under the control it is about. It reads the
 * draft from `tidy`, the way the rest of the problems do.
 */
export function graphProblems(recipe: PlanRecipe): { field: string; text: string }[] {
  const problems: { field: string; text: string }[] = [];
  const add = (field: string, text: string) => problems.push({ field, text });
  const graph = recipe.graph;
  if (!graph) return problems;
  const steps = graph.steps;
  if (steps?.review?.rounds && !hasRole(recipe, 'reviewer'))
    add('graph.review', 'Add a reviewer to the crew, or set reviews to 0.');
  if (steps?.fix?.by === 'fixer' && !hasRole(recipe, 'fixer'))
    add('graph.fix', 'Add a fixer to the crew, or let the builder fix.');
  const when = steps?.challenge?.when;
  if (recipe.shape === 'report' && when !== undefined && when !== 'end')
    add('graph.challenge', 'A report challenges its findings once, at the end.');
  else if (when !== undefined && when !== 'never' && !hasRole(recipe, 'challenger'))
    add('graph.challenge', 'Add a challenger to the crew, or set Challenge to Never.');
  const targets = ruleTargets(recipe);
  for (const [index, rule] of (graph.assign ?? []).entries()) {
    const target = targets.find((item) => item.to === rule.to);
    if (!target)
      add(
        `graph.assign.${index}`,
        rule.to === 'fixer'
          ? 'The crew has no fixer.'
          : `The crew has no builder named ${rule.to}.`,
      );
    // A hard slice is the one most likely to outgrow the Local window after its files fit.
    else if (
      graph.local?.fallback === false &&
      (rule.when.difficulty ?? 'hard') === 'hard' &&
      target.family === 'local'
    )
      add(`graph.assign.${index}`, 'Hard slices go to Local only while the Local fallback is on.');
  }
  const choices = new Set(stageChoices(recipe));
  for (const stage of STAGES) {
    const list = graph.checks?.[stage]?.filter(Boolean) ?? [];
    const missing = list.filter((command) => !choices.has(command));
    if (missing.length > 0)
      add(`graph.checks.${stage}`, `Not a check of this recipe: ${missing.join(', ')}. Untick it.`);
    else if (new Set(list).size !== list.length)
      add(`graph.checks.${stage}`, 'Each check goes in a stage once.');
  }
  return problems;
}

/** Slice counts run 1 to 8, and of those only 8 reads with "an". */
const run = (slices: number) => `${slices === 8 ? 'an' : 'a'} ${slices}-slice run`;
export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

export type GraphCosts = Record<
  'review' | 'fix' | 'challenge' | 'assign' | 'local' | Stage,
  string
>;

/**
 * What each choice costs, as the most turns or runs it adds to a run that takes the recipe's most
 * slices. A slice that only reads takes no review, fix, challenge or check of its own, so a
 * report says so instead. The counts follow `dryRunGraph`.
 */
export function graphCosts(recipe: PlanRecipe): GraphCosts {
  const policy = runPolicy(recipe);
  const { maxSlices } = recipe.run;
  const n =
    Number.isInteger(maxSlices) && maxSlices >= 1 && maxSlices <= MAX_PLAN_SLICES
      ? maxSlices
      : MAX_PLAN_SLICES;
  const turns = graphTurns(policy, n);
  const reviews = turns.review / n;
  const fixes = turns.fix / n;
  const challenged = policy.challenge === 'each-slice';
  // The builder member is the one a Local build falls back to, so one on Local has no fallback.
  const builderLocal = policy.builders[0]?.selection.family === 'local';
  const fallback = policy.localFallback && !builderLocal;
  const local = fallback
    ? 'A Local build that outgrows its window is built once more by the builder, one more turn for that slice. Turned off, that slice fails, and no rule may send hard slices to Local.'
    : `${builderLocal ? 'The builder is on Local too, so a Local build' : 'A Local build'} that outgrows its window fails its slice.${
        policy.localFallback ? '' : ' No rule may send hard slices to Local.'
      }`;
  const targets = ruleTargets(recipe);
  const toLocal = policy.assign?.some(
    (rule) => targets.find((target) => target.to === rule.to)?.family === 'local',
  );
  const assign = !policy.assign
    ? 'With no rules, the builder takes each slice, and a fixer on a model of its own takes the hard ones.'
    : toLocal && fallback
      ? 'Rules change who builds a slice. A slice a rule sends to Local takes one more turn when its build outgrows the window.'
      : 'Rules change who builds a slice. They add no turns.';
  if (recipe.shape === 'report')
    return {
      review: 'A report only reads, so no slice is reviewed.',
      fix: 'A report only reads, so no slice is fixed.',
      challenge:
        policy.challenge === 'never'
          ? 'No challenge turn.'
          : 'The challenger argues once against all findings, after the last slice.',
      assign,
      local,
      slice: 'A report only reads, so no check runs at a slice gate.',
      merge: 'A report only reads, so no check runs after a merge.',
      accept: 'A report ends with one message, so no check runs at Accept.',
    };
  return {
    review:
      reviews === 0
        ? 'No slice reviews.'
        : `Up to ${turns.review * 2} review turns including retries in ${run(n)}.${
            policy.reviewRounds > reviews
              ? ` With ${plural(policy.fixLimit, 'fix', 'fixes')}, a slice gets ${reviews} at most.`
              : ''
          }`,
    fix:
      policy.fixLimit === 0
        ? 'No slice fixes. A slice that fails its checks stops the plan.'
        : fixes === 0
          ? 'No slice fixes, since the slice gate has no check and nothing reviews or challenges a slice.'
          : `Up to ${turns.fix} slice fixes in ${run(n)}, by ${
              policy.fixBy === 'fixer' ? 'the fixer' : 'the builder that took each slice'
            }.`,
    challenge: challenged
      ? `Challenge each slice adds up to ${turns.challenge * 2} turns including retries to ${run(n)}.`
      : policy.challenge === 'end'
        ? 'One challenge after the last slice, plus one retry if the count is missing.'
        : 'No challenge turn.',
    assign,
    local,
    slice:
      policy.checks.slice?.length === 0
        ? 'No check at the slice gate.'
        : `Runs after each build and each fix, up to ${n * (1 + fixes)} times in ${run(n)}.`,
    merge:
      policy.checks.merge?.length === 0
        ? 'No check after a merge.'
        : `Runs after each merge and the closing fix, up to ${n + 1} times in ${run(n)}.`,
    accept: policy.checks.accept?.length === 0 ? 'No check at Accept.' : 'Runs once at Accept.',
  };
}

/**
 * The most turns reviews, fixes and the challenge add to a run of `slices` slices that each write,
 * counted the way `dryRunGraph` counts them. Each slice also takes one build.
 */
export function graphTurns(
  policy: GraphPolicy,
  slices: number,
): { review: number; fix: number; challenge: number } {
  const reviews = Math.min(policy.reviewRounds, policy.fixLimit + 1);
  const challenged = policy.challenge === 'each-slice';
  // A fix needs something to ask for it: a check at the gate, a review or a challenge.
  const asked = policy.checks.slice?.length !== 0 || reviews > 0 || challenged;
  return {
    review: reviews * slices,
    fix: asked ? policy.fixLimit * slices : 0,
    challenge: challenged ? slices : policy.challenge === 'end' ? 1 : 0,
  };
}

/** Every kind of slice a plan can hold, so the dry run answers for each one a policy can meet. */
export const KINDS: readonly GraphSlice[] = (['easy', 'medium', 'hard'] as const).flatMap(
  (difficulty) =>
    [false, true].flatMap((readOnly) =>
      [false, true].map((fitsLocal) => ({ difficulty, readOnly, fitsLocal })),
    ),
);

/**
 * Who builds a slice again once its Local build outgrew the window, or null when no slice can be
 * handed on: the policy sends none to Local, turns the fallback off, or its builder member is on
 * Local too. It asks `dryRunGraph`, so every line that mentions the fallback agrees with the count.
 */
export const localHandOn = (policy: GraphPolicy): GraphTaker | null =>
  dryRunGraph(policy, KINDS).slices.find((row) => row.local.fallback)?.local.fallback ?? null;

/**
 * The sample plan the dry run reads: five slices of mixed difficulty. One only reads and one fits
 * the Local window. In a report every slice only reads.
 */
const SAMPLE: readonly GraphSlice[] = [
  { difficulty: 'easy', readOnly: false, fitsLocal: true },
  { difficulty: 'easy', readOnly: false, fitsLocal: false },
  { difficulty: 'medium', readOnly: true, fitsLocal: false },
  { difficulty: 'medium', readOnly: false, fitsLocal: false },
  { difficulty: 'hard', readOnly: false, fitsLocal: false },
];

export type DryRunRow = {
  /** The sample slice in words. */
  slice: string;
  /** Who builds it, null when no crew member fits. */
  taker: GraphTaker | null;
  /** Who takes it and why, in one line. */
  who: string;
  /** Where Local is tried and what happens when the build outgrows the window. */
  local: string | null;
  checks: string;
  turns: number;
};

export const takerWords = (taker: GraphTaker) =>
  taker.role === 'fixer' ? 'Fixer' : (taker.name ?? 'Builder');

/**
 * What the recipe would do with the sample plan: who takes each slice, where Local is tried and
 * where it falls back, which checks run where, and the most turns. It runs `dryRunGraph` on the
 * draft as it stands and asks no model, so it follows every edit.
 */
export function dryRun(recipe: PlanRecipe, catalog?: ChatCatalogRead) {
  const report = recipe.shape === 'report';
  const sample = report ? SAMPLE.map((slice) => ({ ...slice, readOnly: true })) : SAMPLE;
  const policy = runPolicy(recipe, catalog);
  const result = dryRunGraph(policy, sample, catalog);
  const fixes = graphTurns(policy, 1).fix;
  const rows = result.slices.map((row, index): DryRunRow => {
    const slice = sample[index] as GraphSlice;
    const why = row.rule === null ? '' : `, by rule ${row.rule + 1}`;
    const fix = policy.fixBy === 'fixer' ? policy.fixer : row.to?.selection;
    const efforts = [
      policy.reviewRounds && policy.reviewer && `Review at ${policy.reviewer.effort} effort.`,
      policy.challenge === 'each-slice' &&
        policy.challenger &&
        `Challenge at ${policy.challenger.effort} effort.`,
      fixes && fix && `Fix at ${fix.effort} effort.`,
    ].filter(Boolean);
    return {
      slice: [
        difficultyWords[slice.difficulty],
        slice.readOnly ? 'reads only' : 'writes',
        ...(slice.fitsLocal ? ['fits Local'] : []),
      ].join(', '),
      taker: row.to,
      who: row.to
        ? `${takerWords(row.to)} takes it${why}.`
        : 'No crew member fits it. The handoff rule moves it, or the plan stops.',
      local: !row.local.tried
        ? null
        : row.local.fallback
          ? `Tried on Local. A build that outgrows the window goes to ${takerWords(row.local.fallback)} once.`
          : 'Tried on Local, with no fallback.',
      checks: slice.readOnly
        ? 'It only reads, so no review, fix or check of its own.'
        : [
            `Gate: ${stageList(row.checks.slice)}.`,
            ...efforts,
            `Merge: ${stageList(row.checks.merge)}.`,
          ].join(' '),
      turns: row.turns,
    };
  });
  // A report has its own challenge of the findings. Its slices never change files.
  const closing =
    report && policy.challenger
      ? [
          {
            step: 'challenge' as const,
            selection: { ...policy.challenger, effort: policy.final.challenge.effort },
          },
        ]
      : result.closing;
  const turns = result.turns + (report ? closing.length : 0);
  return {
    rows,
    closing,
    accept: report ? '' : `Accept: ${stageList(result.accept)}.`,
    total: `At most ${turns} turns for these five slices${closing.length ? ' and closing steps' : ''}. The plan${report ? ' and the closing message' : ' and any conflict resolve'} come on top.`,
  };
}
