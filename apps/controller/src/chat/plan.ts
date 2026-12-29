import {
  type BillingMode,
  type ChatCatalogEntry,
  type ChatCrew,
  type ChatFamily,
  type ChatHandoffMode,
  type ChatModelSelection,
  type ChatPlan,
  type ChatPlanAssignment,
  ChatPlanSchema,
  type ChatPlanSlice,
  type ChatPlanState,
  CONNECTION_COPY,
  type GraphBuilder,
  graphGaps,
  MAX_PLAN_FILE_RANGE_LINES,
  type PlanAssignRule,
  type PlanRecipe,
  pickByRules,
  planOrder,
  rankFamilies,
} from '@crewkite/contracts';
import { localPromptRoom, localSliceFileBytes } from '../providers/local/budget.ts';
import type { LocalRangeIssue } from './local-tools.ts';
import { familyName, oneLine } from './prompt.ts';

// The orchestrator proposes a plan and the controller assigns it (ADR 0045). Everything here is a
// pure function of what it is given, so an assignment replays from the recorded inputs.

/** The fence the orchestrator writes its plan in: a `json` block tagged `plan`. */
const PLAN_FENCE = /^[ \t]*```json[ \t]+plan[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm;

/** Local may identify the plan with a leading heading or its runtime frame. */
const LABELED_PLAN_FRAME = /^(?:\*\*Plan\*\*|#{1,6}[ \t]+Plan)[ \t]*\r?\n\s*(?=\{|```json\b)/i;
const JSON_FENCE = /^[ \t]*```json[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm;

type PlanFormat = { local?: boolean; correction?: boolean };
const LOCAL_PLAN_FRAME = /^<\|channel\|>final[ \t]+<\|constrain\|>Plan<\|message\|>\s*/;
const FRAMED_JSON_FENCE = /^```json(?:[ \t]+plan)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/;

/** Whether the orchestrator explicitly proposed a plan or was asked to correct one. */
export function hasPlanBlock(reply: string, format: PlanFormat = {}): boolean {
  return (
    /^[ \t]*```json[ \t]+plan\b/m.test(reply) ||
    (format.local === true &&
      (format.correction === true ||
        LABELED_PLAN_FRAME.test(reply.trimStart()) ||
        LOCAL_PLAN_FRAME.test(reply.trimStart())))
  );
}

/** Read one complete JSON block without guessing which of several examples is the plan. */
function localPlanBody(reply: string, format: PlanFormat): string | undefined {
  if (!format.local) return undefined;
  const clean = reply.trim();
  const blocks = [...clean.matchAll(JSON_FENCE)];
  if (blocks.length !== 1) return undefined;
  const [block] = blocks;
  const whole = block[0].trim() === clean;
  return whole || format.correction ? block[1] : undefined;
}

/** An oversized range gets named by file and slice so the planner can find it in the draft. */
function rangeProblem(value: unknown, path: readonly PropertyKey[]): string | undefined {
  const [root, index, type, offset] = path;
  if (
    root !== 'slices' ||
    typeof index !== 'number' ||
    type !== 'fileRanges' ||
    typeof offset !== 'number' ||
    path.length !== 4
  )
    return undefined;
  const slice = (value as Partial<ChatPlan> | null)?.slices?.[index];
  const range = slice?.fileRanges?.[offset];
  if (
    !range ||
    typeof range.path !== 'string' ||
    !Number.isInteger(range.start) ||
    !Number.isInteger(range.end)
  )
    return undefined;
  const count = range.end - range.start + 1;
  if (count <= MAX_PLAN_FILE_RANGE_LINES) return undefined;
  return `Slice ${slice.id}, ${JSON.stringify(oneLine(range.path))}: lines ${range.start}-${range.end} cover ${count} lines. Use disjoint ranges of at most ${MAX_PLAN_FILE_RANGE_LINES} lines from your reads, or split the work across slices.`;
}

/** The reply proposes a plan. Only the shared schema can validate it. */
export function parsePlan(
  reply: string,
  format: PlanFormat = {},
): { plan: ChatPlan } | { error: string } {
  const leading = reply.trimStart();
  if (format.local) {
    const frame = LOCAL_PLAN_FRAME.exec(leading) ?? LABELED_PLAN_FRAME.exec(leading);
    if (frame) {
      const payload = leading.slice(frame[0].length).trim();
      return parsePlanJson(FRAMED_JSON_FENCE.exec(payload)?.[1] ?? payload, true);
    }
    if (leading.startsWith('<|'))
      return { error: 'The Local planner returned an unrecognized runtime frame.' };
  }
  const blocks = [...reply.matchAll(PLAN_FENCE)];
  // A malformed canonical fence goes back for correction without trying another block.
  const canonical = /^[ \t]*```json[ \t]+plan\b/m.test(reply);
  const body = blocks.at(-1)?.[1] ?? (canonical ? undefined : localPlanBody(reply, format));
  if (body === undefined) return { error: 'The reply has no fenced json block tagged plan.' };
  return parsePlanJson(body, format.local);
}

function parsePlanJson(body: string, local = false): { plan: ChatPlan } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return {
      error:
        `The plan block is not valid JSON. ${error instanceof Error ? error.message : ''}`.trim(),
    };
  }
  return validatePlan(value, local);
}

/** Check the canonical plan after decoding it from a provider's own response format. */
export function validatePlan(
  value: unknown,
  local = false,
): { plan: ChatPlan } | { error: string } {
  const parsed = ChatPlanSchema.safeParse(value);
  if (parsed.success) return { plan: parsed.data };
  const issues = parsed.error.issues
    .slice(0, 8)
    .map(
      (issue) =>
        (local && issue.code === 'custom' ? rangeProblem(value, issue.path) : undefined) ??
        `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}`,
    );
  return { error: `The plan does not match the schema. ${issues.join('; ')}` };
}

/**
 * Why the plan's done-when lists do not fit the thread's enabled checks, or null (ADR 0066). The
 * words go to the orchestrator on its second try and into the line when that fails too. While the
 * project has a check on, a slice that writes names at least one enabled check, unless `needsOne`
 * is false, as in Manual, where no check runs after a turn. With none on, it names none, and its
 * card says no checks are declared. A slice that only reads runs no gate, so it names none either.
 * A slice with no list counts as one that names none. Its card still gets an empty list, so only
 * a card stored before the rule has a writing slice without one.
 */
export function doneWhenProblem(
  slices: readonly Pick<ChatPlanSlice, 'id' | 'readOnly' | 'doneWhen'>[],
  enabled: readonly string[],
  needsOne = true,
): string | null {
  const on = new Set(enabled);
  const choose = on.size
    ? `Name checks from this list: ${enabled.join(', ')}.`
    : 'The project has no check switched on, so doneWhen stays empty.';
  for (const slice of slices) {
    const named = slice.doneWhen ?? [];
    if (slice.readOnly && named.length)
      return `Slice ${slice.id} only reads, so its doneWhen stays empty.`;
    const unknown = named.filter((check) => !on.has(check));
    if (unknown.length)
      return `Slice ${slice.id} names ${unknown.join(', ')} in doneWhen, and that is no enabled check. ${choose}`;
    if (new Set(named).size !== named.length)
      return `Slice ${slice.id} names a check twice in doneWhen.`;
    if (needsOne && !slice.readOnly && on.size && !named.length)
      return `Slice ${slice.id} changes files and names no check in doneWhen. ${choose}`;
  }
  return null;
}

// A provider the person rules out as a worker, such as "don't use Google" or "no OpenAI for this".
// The negation leads straight to the name, with at most a use verb, its object, a preposition and
// an article between, and the name ends the clause or takes a word like model, provider or crew.
// "Without breaking the Google sign-in button" and "no local changes" name a provider as a subject
// of the work, so they rule nothing out.
const PROVIDER = '(openai|gpt|anthropic|google|gemini|local(?: ai| models?)?|lm studio)';
const NEGATION = "(?:do not|don't|don’t|dont|never|no|not|without|avoid|skip|exclude|except)";
const VERB =
  '(?:use|using|run|running|route|routing|send|sending|put|putting|involve|involving|assign|assigning)';
const OBJECT = '(?:this|it|that|anything|any of (?:this|it)|any work|work|slices?|tasks?)';
const PREP = '(?:on|to|with|through|via|for)';
const ARTICLE = '(?:the|a|an|any)';
const LIST = String.raw`(?:\s*(?:,\s*(?:(?:or|and|nor)\s+)?|\s(?:or|and|nor)\s+)(?:${ARTICLE}\s+)?${PROVIDER.replace('(', '(?:')})*`;
const CLAUSE_END = String.raw`(?=\s*(?:[.,;:!?)\n]|$)|\s+(?:models?|providers?|crew|roles?|at all|for (?:this|it|that|now|anything)|here|either|but|so|because|since|then)\b)`;
const RULED_OUT = new RegExp(
  String.raw`\b${NEGATION}\s+(?:${VERB}\s+)?(?:${OBJECT}\s+)?(?:${PREP}\s+)?(?:${ARTICLE}\s+)?${PROVIDER}\b(${LIST})${CLAUSE_END}`,
  'gi',
);
const LISTED = new RegExp(PROVIDER, 'gi');
const RULED_OUT_FAMILY: Record<string, ChatFamily> = {
  openai: 'openai',
  gpt: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  gemini: 'google',
  'lm studio': 'local',
};

/** The families the person's message rules out for this plan, in the order it names them. */
export function ruledOut(message: string): ChatFamily[] {
  const found = new Set<ChatFamily>();
  const add = (name: string) => found.add(RULED_OUT_FAMILY[name.toLowerCase()] ?? 'local');
  for (const match of message.matchAll(RULED_OUT)) {
    add(match[1] ?? '');
    // A list after the first name, as in "Google or OpenAI", rules out each name in it.
    for (const more of (match[2] ?? '').matchAll(LISTED)) add(more[1] ?? '');
  }
  return [...found];
}

/**
 * Why `crew` cannot run a graph, or null: the first role or rule target the graph uses that the
 * crew lacks, as one line for the person. `owner` names the graph in that line: a recipe's, or a
 * catalog graph picked before Run (ADR 0065). The runner never skips a field it was given
 * (ADR 0062), so a plan does not start without them.
 */
export function graphMissing(
  graph: PlanRecipe['graph'],
  crew: ChatCrew,
  owner = "The recipe's graph",
): string | null {
  const { steps, rules } = graphGaps(graph, crew);
  const role = steps[0] ?? (rules.includes('fixer') ? 'fixer' : undefined);
  if (role) return `${owner} uses the ${role}. Keep a ${role} in the crew.`;
  const builder = rules[0];
  return builder
    ? `${owner} sends slices to the builder ${builder}. Keep ${builder} in the crew.`
    : null;
}

/** What the controller knows about one named file of a slice, read from the scratch copy. */
export type PlanFile = { bytes: number; image: boolean };

/**
 * A role a slice's turns run as on its assigned family. Its build runs as the assistant, or as an
 * ask when the slice only reads, whichever crew member takes it. Its fix runs as the fixer there
 * when the crew has no fixer of its own.
 */
export type SliceRole = 'assistant' | 'ask' | 'fixer';
type BudgetRefusal = 'budget-reached' | 'budget-cap-reached';
/**
 * The connection the person assigned for a role on a family, and whether it can run now, or null
 * for the family's own route. `refusal` says the connection cannot run because its monthly budget
 * or the cap over every API connection is used up (ADR 0076).
 */
export type AssignedRoute = {
  billingMode: BillingMode;
  ready: boolean;
  refusal?: BudgetRefusal;
} | null;

export type PlanInputs = {
  /** The catalog at proposal time. Only connected families with allowance left take a slice. */
  families: readonly ChatCatalogEntry[];
  mode: ChatHandoffMode;
  now: number;
  /** The crew builder. Every slice runs on it unless a rule below moves it. */
  builder: ChatModelSelection;
  /**
   * The crew's builders in order, the builder member first, when the crew names them. Absent: the
   * builder member alone, with no name.
   */
  builders?: readonly GraphBuilder[];
  /** The crew fixer, or null when the crew has none. A hard slice runs on it. */
  fixer: ChatModelSelection | null;
  /**
   * The recipe's assignment rules in order, or null to assign as a recipe without them does: the
   * first rule that matches picks the taker, and a slice no rule matches goes to the builder
   * member. The fit check, the allowance ranking and the handoff rule apply after either.
   */
  assign?: readonly PlanAssignRule[] | null;
  /**
   * Continue on another provider. When no model of the crew can take a slice, the handoff rule
   * may move it to the family the thread's mode ranks first.
   */
  autoHandoff: boolean;
  /** Families the person's message ruled out. No slice runs on one, crew member or not. */
  excluded: readonly ChatFamily[];
  /** The loaded Local model's context length, or null when Local has none to offer. */
  localContext: number | null;
  localContextFor?: (model: string) => number | null;
  /**
   * Whether files of these sizes fit a Local prompt of this context. The controller passes the
   * Local budget rule, which leaves the outline and the summary their share of the room.
   */
  localSliceFits: (
    files: readonly { path: string; bytes: number }[],
    contextLength: number,
    hasImage: boolean,
  ) => boolean;
  /** Each named file, by scratch path. A file the slice will create counts as empty text. */
  files: Readonly<Record<string, PlanFile>>;
  /** File sizes with declared ranges measured on the copy. Null means a range could not be read. */
  scopedFiles?: ReadonlyMap<number, ScopedSources>;
  /** Evidence the controller can fit on Local for a slice that names files without ranges. */
  localScope?: (
    slice: ChatPlanSlice,
    contextLength: number,
  ) => { files: readonly SourceSize[] } | null;
  /**
   * The connection assigned for a role on a family. A crew member on an API connection takes a
   * slice while that connection can run, whatever the family's allowance, since the catalog reads
   * only the family's own route. A second subscription account takes one while it can run and its
   * own windows show allowance. A slice moved out of the crew never lands on an API connection.
   * Absent: no role has one.
   */
  assigned?: (family: ChatFamily, role: SliceRole) => AssignedRoute;
  /**
   * Whether landing this role on this family would put the thread on the sibling of an account it
   * ran on (ADR 0075). The handoff rule skips such a family. Absent: never.
   */
  sibling?: (family: ChatFamily, role: SliceRole) => boolean;
};

export type PlanSliceRow = ChatPlanState['slices'][number];

type SourceSize = { path: string; bytes: number };
export type ScopedSources = { files: SourceSize[] } | { range: LocalRangeIssue } | null;
export function rangeIssue({ path, span, lines }: LocalRangeIssue): string {
  const name = path.length <= 80 ? path : `...${path.slice(-77)}`;
  const location = span ? ` lines ${span.start}-${span.end}` : '';
  return lines === undefined
    ? `Local could not read the declared range in ${JSON.stringify(name)}${location}`
    : `${JSON.stringify(name)}${location} goes past the file's ${lines} lines`;
}

export type PlanAssigned = { rows: PlanSliceRow[]; unassigned: Record<number, string> };

/** What a budget refusal says has run out, on the slice's line and the plan's stop (ADR 0076). */
export function budgetOut(family: ChatFamily, refusal: BudgetRefusal) {
  return refusal === 'budget-reached'
    ? `${familyName[family]}'s API connection reached its monthly budget`
    : 'API connections reached their monthly cap';
}
const BUDGET_CHOICES = `${CONNECTION_COPY.raiseBudget}, ${CONNECTION_COPY.waitForNextMonth.toLowerCase()} or ${CONNECTION_COPY.chooseByHand.toLowerCase()}`;

/** Why a plan stops at a slice a budget holds, for the plan's stop line. */
export function budgetHeld(sliceId: number, family: ChatFamily, refusal: BudgetRefusal) {
  return `slice ${sliceId} is held, since ${budgetOut(family, refusal)}. ${BUDGET_CHOICES}`;
}

const modeName: Record<ChatHandoffMode, string> = {
  'most-left': 'Most allowance left',
  'resets-first': 'Resets soonest',
  'even-spend': 'Even spend',
  'local-first': 'Local first',
};

const MAX_CANDIDATES = 4;
const count = (value: number) => value.toLocaleString('en-US');

/**
 * The card rows for a plan: each slice in plan order, queued, with its assignment and the models
 * the person may pick from before it runs. Slices stay inside the crew: the builder takes every
 * slice, the fixer takes a hard one, and Local takes one only as a member of the crew.
 */
export function assignPlan(plan: ChatPlan, inputs: PlanInputs): PlanAssigned {
  const order = planOrder(plan.slices) ?? plan.slices.map((slice) => slice.id);
  const assigned = new Map(
    order.map((id) => {
      const slice = plan.slices.find((value) => value.id === id) as ChatPlanSlice;
      return [id, assignSlice(slice, inputs)] as const;
    }),
  );
  const unassigned: Record<number, string> = {};
  const rows = plan.slices.map((slice): PlanSliceRow => {
    const row = assigned.get(slice.id);
    const { assignment = null, candidates = [], missing } = row ?? {};
    if (!assignment && missing) unassigned[slice.id] = missing;
    return {
      id: slice.id,
      title: slice.title,
      difficulty: slice.difficulty,
      depends: slice.depends,
      readOnly: slice.readOnly,
      status: 'queued',
      assignment,
      candidates,
      turnId: null,
    };
  });
  return { rows, unassigned };
}

type Member = {
  role: 'Builder' | 'Fixer';
  /** The builder's name on a crew that names its builders. Null for the fixer. */
  name: string | null;
  selection: ChatModelSelection;
  why: string;
};

function assignSlice(
  slice: ChatPlanSlice,
  inputs: PlanInputs,
): {
  assignment: ChatPlanAssignment | null;
  candidates: ChatPlanAssignment[];
  missing: string | null;
} {
  const { fixer, mode, now } = inputs;
  const builders = inputs.builders ?? [{ name: null, selection: inputs.builder }];
  const builder = (builders[0] as GraphBuilder).selection;
  // Every builder of the crew counts as the crew: a crew family ranks on its model, and the
  // handoff rule moves a slice out of all of them.
  const crew = [...builders.map((value) => value.selection), ...(fixer ? [fixer] : [])];
  // A crew family ranks on the model the crew runs there.
  const modelFor = (entry: ChatCatalogEntry) =>
    crew.find((member) => member.family === entry.family)?.model ?? entry.defaultModel;
  const rank = (entries: readonly ChatCatalogEntry[], exclude: ChatFamily[] = []) =>
    rankFamilies(entries, exclude, modelFor, mode, now);
  const ranked = rank(inputs.families);
  const declared = !!slice.fileRanges?.length;
  const scoped = inputs.scopedFiles?.get(slice.id);
  const files = declared
    ? scoped && 'files' in scoped
      ? scoped.files
      : null
    : slice.files.map((path) => ({ path, bytes: inputs.files[path]?.bytes ?? 0 }));
  const measured = new Map<number, readonly SourceSize[] | null>();
  const localFiles = (window: number) => {
    if (declared || !inputs.localScope) return files;
    if (!measured.has(window))
      measured.set(window, inputs.localScope(slice, window)?.files ?? null);
    return measured.get(window) ?? null;
  };
  const image = slice.files.some((path) => inputs.files[path]?.image === true);
  const context = inputs.localContext;
  const fits = (window: number | null) => {
    if (window === null || image) return false;
    const source = localFiles(window);
    return source !== null && inputs.localSliceFits(source, window, false);
  };
  const head = `Slice ${slice.id} (${slice.difficulty}) assigned to`;
  const label = (selection: { family: ChatFamily; model: string }) =>
    inputs.families
      .find((entry) => entry.family === selection.family)
      ?.models.find((model) => model.model === selection.model)?.label ?? selection.model;
  const named = (selection: { family: ChatFamily; model: string }) =>
    `${familyName[selection.family]} (${label(selection)})`;
  const build: SliceRole = slice.readOnly ? 'ask' : 'assistant';
  const assigned = (member: Member) => inputs.assigned?.(member.selection.family, build) ?? null;
  const blockedBy = (member: Member): string | null => {
    const { selection } = member;
    const entry = inputs.families.find((value) => value.family === selection.family);
    const name = familyName[selection.family];
    if (inputs.excluded.includes(selection.family)) return `your message rules out ${name}`;
    const route = assigned(member);
    if (route && !route.ready) return `${name}'s assigned connection is not ready`;
    if (route?.billingMode === 'api') {
      if (selection.family !== 'local' || (!declared && !inputs.localScope)) return null;
    } else {
      if (!entry?.connected) return `${name} is not connected`;
      if (!ranked.includes(entry)) return `${name} has no allowance left`;
    }
    if (selection.family !== 'local') return null;
    const selectedContext = inputs.localContextFor
      ? inputs.localContextFor(selection.model)
      : context;
    if (selectedContext === null) return 'Local reports no context length';
    if (image) return 'Local takes no image file';
    if (fits(selectedContext)) return null;
    if (declared && files === null)
      return scoped && 'range' in scoped
        ? rangeIssue(scoped.range)
        : 'Local could not read a complete declared file range';
    if (declared)
      return `the scoped source does not fit Local's ${count(localSliceFileBytes(selectedContext))}-byte slice budget`;
    if (inputs.localScope)
      return `the scoped source could not be read within Local's ${count(localSliceFileBytes(selectedContext))}-byte slice budget`;
    return `the files do not fit Local's ${count(localPromptRoom(selectedContext))} token room`;
  };
  const pick = (member: Member): ChatPlanAssignment => ({
    family: member.selection.family,
    model: member.selection.model,
    reason: `${head} ${named(member.selection)}: ${member.why}.`,
    ...(member.name === null ? {} : { builder: member.name }),
  });
  const name = (builders[0] as GraphBuilder).name;
  const member: Member = {
    role: 'Builder',
    name,
    selection: builder,
    why: `${name ?? 'Builder'}, the crew's model`,
  };
  // The fixer takes a hard slice when the crew has its own fixer model. Otherwise the builder.
  const ownFixer = fixer && !sameModel(fixer, builder) ? fixer : null;
  const order: Member[] = inputs.assign
    ? ruled(slice, inputs.assign, fits(context), member, builders, fixer)
    : slice.difficulty === 'hard' && ownFixer
      ? [{ role: 'Fixer', name: null, selection: ownFixer, why: 'Fixer, hard slice' }, member]
      : [
          member,
          ...(ownFixer
            ? [
                {
                  role: 'Fixer',
                  name: null,
                  selection: ownFixer,
                  why: "Fixer, the crew's other model",
                } as Member,
              ]
            : []),
        ];
  const rankedMembers = order.map((member) => ({ member, block: blockedBy(member) }));
  const open = rankedMembers.filter(({ block }) => !block).map(({ member }) => member);
  // A member ranked ahead of the first one that can run, whose API connection is out of money,
  // holds the slice where it is. Giving it to the next member or another provider would move
  // work off that connection on its own (ADR 0076). The members that can run stay on the card
  // for the person to pick.
  const firstOpen = rankedMembers.findIndex(({ block }) => !block);
  const ahead = firstOpen < 0 ? order : order.slice(0, firstOpen);
  const spent = ahead.find((value) => assigned(value)?.refusal);
  const refusal = spent && assigned(spent)?.refusal;
  if (spent && refusal)
    return {
      assignment: null,
      candidates: open.map(pick),
      missing: `Slice ${slice.id} (${slice.difficulty}) is held: ${budgetOut(spent.selection.family, refusal)}. ${BUDGET_CHOICES}.`,
    };
  const [first] = rankedMembers;
  const chosen = open[0];
  if (chosen) {
    const why =
      chosen === first?.member
        ? chosen.why
        : `${chosen.name ?? chosen.role}, since ${first?.block}`;
    const assignment = pick({ ...chosen, why });
    const candidates = open.map((member) => (member === chosen ? assignment : pick(member)));
    return { assignment, candidates, missing: null };
  }
  // No model of the crew can take it. The handoff rule may move it when the thread allows that.
  const out = rankedMembers.map(({ block }) => block).join(', and ');
  if (!inputs.autoHandoff) {
    return {
      assignment: null,
      candidates: [],
      missing: `Slice ${slice.id} (${slice.difficulty}) has no model in the crew to run on: ${out}. Continue on another provider is off.`,
    };
  }
  // The handoff rule moves a slice for a limit or a missing provider, so it never lands where its
  // build, or its fix when the crew has no fixer, would run on API billing (ADR 0056).
  const away: SliceRole[] = fixer ? [build] : [build, 'fixer'];
  const others = rank(inputs.families, [
    ...crew.map((member) => member.family),
    ...inputs.excluded,
  ]).filter(
    (entry) =>
      (entry.family !== 'local' || fits(context)) &&
      modelOf(entry) !== null &&
      !away.some((role) => inputs.assigned?.(entry.family, role)?.billingMode === 'api') &&
      !away.some((role) => inputs.sibling?.(entry.family, role)),
  );
  const top = others[0];
  if (!top)
    return {
      assignment: null,
      candidates: [],
      missing: `Slice ${slice.id} (${slice.difficulty}) has no model to run on: ${out}, and no other connected provider has allowance left.`,
    };
  // Two families tie when the ranking keeps whichever comes first. The hint picks between them
  // and never adds a family the ranking left out.
  const ties = (a: ChatCatalogEntry, b: ChatCatalogEntry) =>
    rank([a, b])[0] === a && rank([b, a])[0] === b;
  const hint = others.find((entry) => entry.family === slice.hint?.family);
  const entry = hint && hint !== top && ties(top, hint) ? hint : top;
  const by = modeName[mode];
  const moved = (value: ChatCatalogEntry, index: number): ChatPlanAssignment => {
    const selection = { family: value.family, model: modelOf(value) as string };
    return {
      ...selection,
      reason: `${head} ${named(selection)}: Continue on another provider, since ${out}. Ranked ${index + 1} of ${others.length} by ${by}.${value === entry && entry !== top ? ' The plan hint broke a tie.' : ''}`,
    };
  };
  const assignment = moved(entry, others.indexOf(entry));
  const candidates = others
    .slice(0, MAX_CANDIDATES)
    .map((value, index) => (value === entry ? assignment : moved(value, index)));
  return { assignment, candidates, missing: null };
}

/**
 * Who may take a slice under a recipe's assignment rules, in order: the taker the first matching
 * rule names, then the builder member. A slice no rule matches goes to the builder member alone.
 * A rule never adds a model outside the crew, so the fit check and the ranking still decide
 * between these two.
 */
function ruled(
  slice: ChatPlanSlice,
  rules: readonly PlanAssignRule[],
  fitsLocal: boolean,
  first: Member,
  builders: readonly GraphBuilder[],
  fixer: ChatModelSelection | null,
): Member[] {
  const picked = pickByRules({ ...slice, fitsLocal }, { assign: rules });
  if (!picked) return [first];
  const why = `${picked.to === 'fixer' ? 'Fixer' : picked.to}, rule ${picked.rule + 1}`;
  const named = builders.find((value) => value.name === picked.to);
  const taker: Member | null =
    picked.to === 'fixer'
      ? fixer && { role: 'Fixer', name: null, selection: fixer, why }
      : named
        ? { role: 'Builder', name: named.name, selection: named.selection, why }
        : null;
  if (!taker) return [first];
  if (taker.role === 'Builder' && taker.name === first.name) return [{ ...first, why }];
  return sameModel(taker.selection, first.selection) ? [taker] : [taker, first];
}

const sameModel = (a: ChatModelSelection, b: ChatModelSelection) =>
  a.family === b.family && a.model === b.model;

/** A family's default or first model, for a slice the handoff rule moves out of the crew. */
function modelOf(entry: ChatCatalogEntry): string | null {
  return entry.defaultModel ?? entry.models[0]?.model ?? null;
}
