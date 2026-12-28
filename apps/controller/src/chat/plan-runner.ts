import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { moveOver } from '@crewkite/client/private-path';
import {
  beforeRun,
  type ChatCatalogRead,
  type ChatCheck,
  type ChatCheckRun,
  type ChatCrew,
  type ChatCrewChain,
  type ChatFamily,
  type ChatModelSelection,
  type ChatPlan,
  type ChatPlanSlice,
  type ChatPlanSliceRecord,
  type ChatPlanState,
  type ChatQueuedMessage,
  type ChatRole,
  type ChatThread,
  type ChatTurn,
  type Command,
  type CommandResult,
  GRAPH_CATALOG,
  type GraphPick,
  type GraphPolicy,
  graphName,
  listedEffort,
  type PlanRecipe,
  type PlanRecipeRun,
  resolveGraphPolicy,
  selectGraph,
  type Task,
  type WebhookEventKind,
  withDeclaredChecks,
  writesScratch,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { z } from 'zod';
import type { CandidateHash } from '../host/source.ts';
import { type FileWait, waitLine } from '../landing/files.ts';
import { localEvidenceBytes } from '../providers/local/budget.ts';
import { isLocalFitFailure } from '../providers/local/chat.ts';
import {
  type PlanEnding,
  type PlanEvent,
  type PlanEventBody,
  stepTurn,
} from '../recipes/events.ts';
import { featureCommands, verifiedFeature } from '../recipes/feature-checks.ts';
import { NO_SECOND_ACCOUNT } from './account-routes.ts';
import { listChanges, readScratchCandidates } from './changes.ts';
import { checkEvidence, retryFindings } from './check-evidence.ts';
import {
  type CheckStage,
  type ChecksOutcome,
  checkFixBrief,
  enabledChecks,
  stageChecks,
} from './checks.ts';
import { detectType } from './files.ts';
import { measureLocalFileRanges } from './local-tools.ts';
import {
  type AssignedRoute,
  assignPlan,
  budgetHeld,
  budgetOut,
  doneWhenProblem,
  graphMissing,
  hasPlanBlock,
  type PlanFile,
  type PlanInputs,
  parsePlan,
  rangeIssue,
  ruledOut,
  type ScopedSources,
  type SliceRole,
} from './plan.ts';
import {
  checkpointLane,
  copyTree,
  type LaneCheckpoint,
  laneCopy,
  laneFolder,
  listedConflicts,
  order,
  prepareLaneCopy,
  type Replay,
  readySlices,
  recordStep,
  replayLane,
  resolveBrief,
  unrecordedPaths,
} from './plan-lanes.ts';
import {
  familyName,
  fixerBrief,
  type HandoffReason,
  handoffReason,
  localSliceBrief,
  localSliceReviewContext,
  oneLine,
  planRetryText,
  reportBrief,
  reportChallengeBrief,
  resumedBrief,
  resumedResolveBrief,
  sliceBrief,
} from './prompt.ts';
import { localSliceScopePrompt, resolveLocalSliceScope } from './repo-map.ts';
import { SliceSyntaxError } from './slice-syntax.ts';
import {
  NO_TAKER_WHY,
  openEffectsLine,
  type StopFacts,
  type StopKept as UsageStopAnswer,
} from './usage-stop.ts';

type Payload<C extends Command['command']> = Extract<Command, { command: C }>['payload'];
type Effects = (() => void)[];
type Message = Pick<ChatQueuedMessage, 'text' | 'role' | 'selection' | 'attachments' | 'files'> & {
  /** CrewKite wrote the text, so the next brief quotes it as CrewKite's. */
  by?: 'crewkite';
};
type Slice = ChatPlanState['slices'][number];
/** A thread a report recipe's run started. `going` says that run has not ended yet. */
type ReportThread = { going: boolean };
type Lane = NonNullable<Slice['lane']>;
type CheckedLane = {
  checkpoint?: LaneCheckpoint;
  base: string;
  tree: string;
  declaredChecks: string;
  doneWhen: NonNullable<Slice['doneWhen']>;
};
/** The thread copy just before a resolve turn can write to it. */
type ResolveStart = { base: string; files: CandidateHash[] };
/**
 * What usage limits did to one slice of a running plan (ADR 0089). `spent` holds each route and
 * model that ran out on it, and a step set to one of them passes it on. `passed` holds each provider the slice no longer moves to: one that
 * ran out, and Local once the slice outgrew it. `open` is the step the limit cut short, until a
 * turn finishes it.
 */
type SliceLimits = { spent: Set<string>; passed: Set<ChatFamily>; open: CutStep | null };
/**
 * A step that ended on a limit. `from` is the provider that ran out. `paths` are the files the
 * step had changed in the slice's copy by then, and none means that it starts over. A resolve step
 * keeps the thread copy as it stood before its first turn.
 */
type CutStep = {
  from: ChatFamily;
  /** CrewKite held the provider back while the person was away, and no limit was reached. */
  held: boolean;
  paths: string[];
  resolveStart?: ResolveStart | undefined;
};

/**
 * A plan with more slices than a recipe run allows fails the way one with more than the schema's
 * limit does, with the same words, so the orchestrator hears it once and tries again.
 */
function withinCap(
  parsed: ReturnType<typeof parsePlan>,
  cap: number | undefined,
): ReturnType<typeof parsePlan> {
  if (cap === undefined || 'error' in parsed || parsed.plan.slices.length <= cap) return parsed;
  const over = z.array(z.unknown()).max(cap).safeParse(parsed.plan.slices);
  return {
    error: `The plan does not match the schema. slices: ${over.error?.issues[0]?.message ?? ''}`,
  };
}

/**
 * A thread that reports only reads, so a plan with a slice that writes fails the way one over the
 * cap does, and the orchestrator hears it once and tries again.
 */
function onlyReads(parsed: ReturnType<typeof parsePlan>, report: ReportThread | null) {
  if (!report || 'error' in parsed || parsed.plan.slices.every((slice) => slice.readOnly))
    return parsed;
  return { error: writes(report) };
}

/**
 * A plan whose slices do not declare their checks the way the thread's enabled checks ask fails
 * the way one over the cap does (ADR 0066), and the orchestrator hears why once.
 */
function declares(parsed: ReturnType<typeof parsePlan>, thread: ChatThread) {
  if ('error' in parsed) return parsed;
  const problem = doneWhenProblem(
    parsed.plan.slices,
    enabledChecks(thread).map((check) => check.id),
    thread.flightMode !== 'manual',
  );
  return problem ? { error: problem } : parsed;
}

/** A feature runs one writing slice, with the checks its saved declaration names. */
function featurePlan(
  parsed: ReturnType<typeof parsePlan>,
  thread: ChatThread,
  feature: NonNullable<PlanRecipeRun['feature']>,
): ReturnType<typeof parsePlan> {
  if ('error' in parsed) return parsed;
  const [slice] = parsed.plan.slices;
  if (!slice || slice.readOnly || parsed.plan.slices.length !== 1)
    return { error: 'A feature needs one writing slice.' };
  const checks = featureCommands(feature, thread);
  if (!checks) return { error: 'Enable every check declared for this feature.' };
  return {
    plan: { ...parsed.plan, slices: [{ ...slice, doneWhen: checks.map((check) => check.id) }] },
  };
}

/** Why a thread that reports refuses a slice that writes, while its run is going and after. */
/** What CrewKite said when it kept this turn from its provider while the person was away. */
const heldLine = ({ stopReason, failure }: ChatTurn) =>
  stopReason === 'held' && failure ? `${failure.message} ${failure.nextAction}` : undefined;

const writes = (report: ReportThread) =>
  report.going
    ? 'A report run only reads. The plan has a slice that writes.'
    : 'This thread reports and only reads. Start a new thread to change files.';

/**
 * True when the person sent a message that waits in the thread. A queued Ask is a read-only side
 * question, so it leaves a crew chain or a plan running and starts once they end.
 */
export function sentMessage(thread: ChatThread): boolean {
  return thread.queued.some((message) => message.role !== 'ask');
}

/**
 * How a plan's checks ended. `held` says nothing may go on, for `cause`: a process may still
 * write the copy, the dependency copy is not ready, or the checks, their permissions or the
 * dependencies moved while they ran.
 */
export type PlanChecks =
  | ChecksOutcome
  | Readonly<{ outcome: 'held'; cause: string; runs: ChecksOutcome['runs']; brief: null }>;

/** What the runner needs from the chat service. Every call runs inside the caller's transaction. */
export type PlanHost = {
  transaction: <T>(work: () => T) => T;
  call: (work: () => void) => void;
  catalog: (taskId: string) => ChatCatalogRead;
  now: () => string;
  task: (taskId: string) => Task | undefined;
  thread: (taskId: string) => ChatThread;
  putThread: (task: Task, thread: ChatThread) => ChatThread;
  line: (task: Task, text: string) => void;
  /**
   * Tell the notice listener how the plan ended, once the line that says so is written. `line` is
   * that line, or empty when the thread shows none, such as a plan that waits for the person.
   */
  notice: (kind: WebhookEventKind, task: Task, line: string) => void;
  /** Hears each fact the plan decides, inside the transaction that writes it. */
  observe?: (event: PlanEvent) => void;
  turn: (turnId: string) => ChatTurn | undefined;
  turns: (taskId: string) => ChatTurn[];
  /** The text of a turn's reply, and of the message it answered. */
  reply: (turn: ChatTurn) => string | undefined;
  message: (turn: ChatTurn) => string | undefined;
  correction: (turn: ChatTurn) => boolean;
  /** Send a message. With `say`, a refusal that wrote no line of its own writes `next` as one. */
  begin: (
    task: Task,
    thread: ChatThread,
    input: Message,
    effects: Effects,
    say?: boolean,
  ) => CommandResult;
  /**
   * Open a turn in a slice's lane. It leaves the thread's pick, its handoff and its sessions
   * alone. Returns the new turn's ID, or the refusal. `line` goes into the thread just before the
   * turn's brief, so it reads ahead of the turn's output, and only when the turn opens.
   */
  beginLane: (
    task: Task,
    thread: ChatThread,
    /**
     * `builder` names the builder whose turn it is, on a crew that names its builders. `step`
     * marks the turn that resolves a merge conflict.
     */
    input: Message & { slice: number; builder?: string; step?: 'resolve' },
    effects: Effects,
    line?: string,
  ) => string | CommandResult;
  /** Start a crew step on the thread copy. A fix step answers `brief`. */
  crewStep: (
    task: Task,
    thread: ChatThread,
    chain: ChatCrewChain,
    effects: Effects,
    brief?: string,
  ) => void;
  /** The `Findings: N` count a review states, or null. */
  findings: (review: string) => number | null;
  /** The message every crew review answers. */
  reviewBrief: string;
  /** The message a slice's challenge answers. */
  challengeBrief: string;
  /**
   * Whether a turn is open on the route a turn of this role on this family would run on, in any
   * thread, this one included. A route is the assigned connection, else the family (ADR 0075).
   * With `slice`, the route that slice resolves on its own set (ADR 0077).
   */
  familyBusy: (taskId: string, family: ChatFamily, role: ChatRole, slice?: number) => boolean;
  /** The route a turn of this role on this family runs on, so two slices on one route take turns. */
  routeOf: (taskId: string, family: ChatFamily, role: ChatRole, slice?: number) => string;
  /** Whether the home holds a second account to put work on set 2. Absent means none. */
  hasSecondAccount?: () => boolean;
  /**
   * Whether landing this role on this family would put the thread on the sibling of an account it
   * ran on. The plan's handoff rule skips such a family. Absent means never.
   */
  sibling?: (taskId: string, family: ChatFamily, role: ChatRole) => boolean;
  /**
   * The family is out of included allowance and its credit switch is off, so a turn of this role
   * there would spend credits the person did not allow. Absent means never.
   */
  creditsPaused?: (
    taskId: string,
    selection: ChatModelSelection,
    role: ChatRole,
    slice?: number,
  ) => boolean;
  /**
   * Where an automatic handoff would move this role's work off `from`, or null. It passes over
   * every provider in `except` too.
   */
  nextFamily?: (
    taskId: string,
    from: ChatFamily,
    role: ChatRole,
    facts?: StopFacts,
    except?: readonly ChatFamily[],
  ) => ChatModelSelection | null;
  /** Whether the turn ran on an API connection, which no automatic move leaves (ADR 0056). */
  onApi?: (turn: ChatTurn) => boolean;
  /**
   * The connection the person assigned for this role on this family, and whether it can run now,
   * or null for the family's own route. Absent means no role has one.
   */
  assigned?: (taskId: string, family: ChatFamily, role: SliceRole) => AssignedRoute;
  /** The most slices a plan on this thread may hold, when a recipe run set one. */
  sliceCap?: (taskId: string) => number | undefined;
  feature?: (taskId: string) => NonNullable<PlanRecipeRun['feature']> | undefined;
  recordFeatureVerification?: (
    taskId: string,
    verification: NonNullable<NonNullable<PlanRecipeRun['feature']>['verified']>,
    changedFiles: number,
  ) => boolean;
  /** The saved recipe version a recipe run started the thread from, or null for any other thread. */
  recipe?: (taskId: string) => PlanRecipePart | null;
  /** Record the graph a plan runs and why, on the plan's own row. */
  recordGraph: (task: Task, plan: ChatPlanState) => void;
  /**
   * Whether a report recipe's run started the thread, whatever the run's state, or null. Every
   * plan on such a thread is a report plan. The one answer every report rule reads.
   */
  reportThread?: (taskId: string) => ReportThread | null;
  /** A budget holds a slice, and the slice does not move to another provider. */
  budgetSpent?: (taskId: string, line: string) => void;
  /** The change that has to end before a part of the thread's plan writes `files`. */
  filesHeld?: (taskId: string, files: readonly string[] | null) => FileWait | null;
  /**
   * The line of a turn a schedule's limit or the time away kept back unsent, or undefined. The
   * stop it causes carries that line, since the provider never saw the turn.
   */
  keptBack?: (turnId: string) => string | undefined;
  /** Whether this provider takes no turn in this slice now, because the person is away. */
  heldAway?: (taskId: string, family: ChatFamily, role: ChatRole, slice: number) => boolean;
  /**
   * The usage stop's answer for a step about to open, from the current reading (ADR 0069): the
   * action and why when the reading is at or below the stop, or null. `limited` says the provider
   * itself reported its limit, which is past any stop whatever the reading says. Absent means no
   * stops.
   */
  usageStop?: (
    taskId: string,
    selection: ChatModelSelection,
    role: ChatRole,
    builder: string | undefined,
    slice: number,
    limited?: boolean,
  ) => UsageStopAnswer | null;
  /**
   * Whose usage stop a step on `family` runs under, as the stop names it, or null when none
   * applies. A plan holds a provider for that member only.
   */
  stopScope?: (
    taskId: string,
    family: ChatFamily,
    role: ChatRole,
    facts: StopFacts,
  ) => string | null;
  /** What the usage stop decided for a turn it kept back at launch, or undefined. */
  stoppedBy?: (turnId: string) => UsageStopAnswer | undefined;
  /** Why a stop's handoff may not move this slice now, or null when it may. */
  stopHandoffBlocked?: (taskId: string, slice: number) => string | null;
  /** The kinds of the thread's writes with no settled result, for the handoff's line. */
  openEffects?: (taskId: string) => string[];
  /** Ask the running turn to stop. Its settle finishes the rest. */
  stopActive: (taskId: string, effects: Effects) => void;
  /**
   * Ask one open turn of the thread to stop, after the caller's transaction commits. `why` is the
   * plan's reason, which the turn's stop line repeats.
   */
  stopTurn: (taskId: string, turnId: string, why: string) => void;
  /** Whether the plan can take the copy from earlier turns, a crew chain or Accept. */
  free: (task: Task) => boolean;
  /** The task IDs of threads whose plan runs. */
  planThreads: () => string[];
  /** Start what waits in each thread's queue, once the thread is free. */
  wakeQueues: () => void;
  projectPath: (task: Task) => string | undefined;
  scratchDirectory: (taskId: string) => string;
  /**
   * The gate after a slice's builder or fixer turn, in the slice's own copy with its own
   * dependency copy. It asks like any run. `stage` says which enabled checks the gate runs.
   */
  runLaneChecks: (
    taskId: string,
    slice: number,
    directory: string,
    stage: CheckStage,
  ) => Promise<PlanChecks>;
  /**
   * The project checks on the thread copy after slice `slice` merged into it. They ask like any
   * run. `stage` says which enabled checks run.
   */
  runCombinedChecks: (
    taskId: string,
    directory: string,
    slice: number,
    stage: CheckStage,
  ) => Promise<PlanChecks>;
  /** End the plan's runs, and the question before them. Only the plan calls it. */
  stopCombinedChecks: (taskId: string) => boolean;
  /**
   * The records of the thread's writing slices: one plan's, named by its orchestrator turn, or
   * with none named every plan's.
   */
  sliceRecords: (taskId: string, orchestratorTurnId?: string) => ChatPlanSliceRecord[];
  putSliceRecord: (record: ChatPlanSliceRecord) => void;
  /** The loaded Local model's context length, or null. */
  localContext: (model?: string) => number | null;
  localSliceFits: PlanInputs['localSliceFits'];
};

const blocked = (reason: string, next?: string): CommandResult => ({
  outcome: 'blocked',
  reason,
  ...(next ? { next } : {}),
});
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const OPEN = new Set<ChatTurn['state']>(['queued', 'running', 'waiting-permission']);

/**
 * What a plan reads of its recipe: the name, the graph, and the checks the recipe holds by command.
 * A catalog graph a person picked before Run reads the same way, with no checks of its own.
 */
type PlanRecipePart = Pick<PlanRecipe, 'name' | 'graph' | 'checks'> & {
  catalog?: true;
  feature?: string;
};

/**
 * The catalog graph a person picked on the plan's card, as the plan reads it, or null. A graph the
 * rules picked is left to the crew: for a plan with no recipe it resolves to the crew's own policy
 * (ADR 0065), and the crew is read live, so a step follows a crew change as it always has.
 */
function chosenGraph(plan: Pick<ChatPlanState, 'graph'> | null | undefined): PlanRecipePart | null {
  const pick = plan?.graph;
  if (pick?.rule !== 'person' || pick.graphId === null) return null;
  const entry = GRAPH_CATALOG[pick.graphId];
  return { name: entry.name, graph: entry.graph, checks: [], catalog: true };
}

/** The refusal when the plan's graph pick cannot be written to its row. */
const notRecorded = () => blocked('graph-not-recorded', 'The graph pick could not be recorded.');

/** Why the crew cannot run the graph the plan reads, or null. */
const graphNeeds = (part: PlanRecipePart | null, crew: ChatCrew) =>
  graphMissing(part?.graph, crew, part?.catalog ? `The ${part.name} graph` : undefined);

/**
 * The graph a plan runs (ADR 0062) with the thread's crew as it stands, and the crew members the
 * graph does not name. Each lookup resolves it again, so a crew change reaches the next step.
 */
type PlanPolicy = GraphPolicy & {
  orchestrator: ChatModelSelection | null;
  reviewer: ChatModelSelection | null;
  challenger: ChatModelSelection | null;
};

/** A thread with no crew has no member to run a step on, so every lookup finds none. */
const NO_CREW: ChatCrew = { name: 'No crew', members: [] };

function planPolicy(recipe: PlanRecipePart | null, crew: ChatCrew): PlanPolicy {
  const member = (role: string) =>
    crew.members.find((entry) => entry.role === role)?.selection ?? null;
  return {
    ...resolveGraphPolicy(recipe, crew),
    orchestrator: member('orchestrator'),
    reviewer: member('reviewer'),
    challenger: member('challenger'),
  };
}

/**
 * Runs an orchestrator plan (ADR 0045). The orchestrator turn replaces the builder turn and the
 * controller assigns each slice. Slices whose dependencies are done start together, each in its
 * own scratch copy with its own review chain, and at most one turn runs per family. Each writing
 * turn of a slice passes its gate in the slice's copy before anything else runs there. A finished
 * slice replays onto the thread copy in plan order, and the project checks run on the merged copy
 * before the next slice merges. A final review covers the whole change. The challenger runs
 * after that review on an end challenge, or before each writing
 * slice merges when the recipe challenges each slice. A report run has no writing slice: after the
 * last one the challenger argues against the findings and the orchestrator writes the report, both
 * read only.
 */
export class PlanRunner {
  private readonly host: PlanHost;
  /** Threads whose plan has every slice done while the challenge runs on the thread copy. */
  private readonly closing = new Set<string>();
  /**
   * The checks of each thread's plan, one event after another: a slice's gate, or the checks of
   * the thread copy after a merge. They share the thread's one question, so they never overlap.
   */
  private readonly checking = new Map<string, Promise<void>>();
  /**
   * The thread copy's checks after a merge, by thread. No other slice merges and the plan does not
   * close until they end. The mark tells a stopped plan's late result from the current one.
   */
  private readonly combining = new Map<string, symbol>();
  /**
   * The checks' output for a slice's fix, by the turn whose gate sent it, then by the fix turn
   * that works from it, until that turn is done.
   */
  private readonly briefs = new Map<string, ChecksOutcome>();
  private readonly emptyBuilds = new Map<string, Set<number>>();
  private readonly checkedLanes = new Map<string, Map<number, CheckedLane>>();
  private readonly resolveStarts = new Map<string, ResolveStart>();
  /** What usage limits did to each slice of a running plan, by thread and slice. */
  private readonly limits = new Map<string, Map<number, SliceLimits>>();
  /** The model and effort a Retry picked for a slice, by task and slice, until the slice starts. */
  private readonly retried = new Map<string, ChatModelSelection>();
  /** The thread each waiting slice was told of, by task and slice, so it hears of it once. */
  private readonly waitsFor = new Map<string, string>();
  /**
   * The recipe of each thread's running plan, as it stood when the plan started, so a recipe
   * forgotten meanwhile changes no plan halfway through. The crew is read live: a person may swap
   * a member mid-plan, such as a reviewer that hit its limit, and the next step runs on the new
   * one. The entry goes when the plan ends.
   */
  private readonly recipes = new Map<string, { planId: string; recipe: PlanRecipePart | null }>();
  /**
   * What a usage stop holds in each running plan, keyed by provider and whose stop tripped, with
   * why, and the plans a stop drains (ADR 0069). No step of that member opens on a held provider,
   * and other members and providers go on. A drained plan opens no step at all. The plan ends
   * paused or stopped once nothing else moves. Each held slice writes its line once. All of it
   * goes when the plan ends or a stop changes.
   */
  private readonly stopHeld = new Map<string, Map<string, string>>();
  private readonly stopDrained = new Map<string, string>();
  private readonly stopLined = new Map<string, Set<number>>();

  constructor(host: PlanHost) {
    this.host = host;
  }

  /**
   * A message from the person goes to the orchestrator when the crew has one and the thread runs
   * on its own. Manual keeps the builder, since nothing would run the plan.
   */
  route<M extends Message>(thread: ChatThread, message: M): M {
    const orchestrator = this.policy(thread).orchestrator;
    if (message.role !== 'assistant' || !orchestrator || thread.flightMode === 'manual')
      return message;
    return { ...message, role: 'orchestrator', selection: orchestrator };
  }

  // The last writing builder can be a named model with a different effort range.
  closingSelection(
    thread: ChatThread,
    step: 'review' | 'challenge',
    selection: ChatModelSelection,
  ): ChatModelSelection {
    const recipe = this.recipe(thread);
    if (!recipe?.graph?.final?.[step] && !(step === 'review' && thread.crew?.tiered))
      return selection;
    const policy = resolveGraphPolicy(recipe, thread.crew ?? NO_CREW);
    return {
      ...selection,
      effort: listedEffort(selection, policy.final[step].effort, this.host.catalog(thread.taskId)),
    };
  }

  /** The plan's recipe with the crew as it stands now. */
  private policy(thread: ChatThread): PlanPolicy {
    return planPolicy(this.recipe(thread), thread.crew ?? NO_CREW);
  }

  /**
   * The recipe of the thread's running plan as it started, or for any other thread the one its
   * plan runs with now: the recipe run's, else the catalog graph a person picked for the thread's
   * current plan.
   */
  private recipe(thread: ChatThread): PlanRecipePart | null {
    const kept = this.recipes.get(thread.taskId);
    if (kept && thread.plan?.phase === 'running' && kept.planId === thread.plan.planId)
      return kept.recipe;
    return this.savedRecipe(thread.taskId) ?? chosenGraph(thread.plan);
  }

  private savedRecipe(taskId: string): PlanRecipePart | null {
    const recipe = this.host.recipe?.(taskId) ?? null;
    const feature = this.host.feature?.(taskId);
    return feature
      ? {
          name: recipe?.name ?? 'Long run',
          feature: feature.id,
          graph: GRAPH_CATALOG['long-run'].graph,
          checks: feature.checks.map((command) => ({ command })),
        }
      : recipe;
  }

  /**
   * The models the slices the thread's plan has not run take part in, each with the slices it runs
   * in: the slice's builder, and the reviewer, the fixer and the challenger when the graph runs
   * their steps on each slice. The usage forecast counts on them (ADR 0069).
   */
  plannedSelections(taskId: string): { selection: ChatModelSelection; slices: number[] }[] {
    const thread = this.host.thread(taskId);
    const plan = thread.plan;
    if (!plan) return [];
    const policy = this.policy(thread);
    const counts = new Map<string, { selection: ChatModelSelection; slices: number[] }>();
    for (const slice of plan.slices) {
      if (slice.status === 'done' || !slice.assignment) continue;
      const steps = [
        this.selection(taskId, thread, slice.assignment),
        ...(slice.readOnly
          ? []
          : [
              policy.reviewRounds > 0 ? policy.reviewer : null,
              policy.fixBy === 'fixer' && policy.fixLimit > 0 ? policy.fixer : null,
              policy.challenge === 'each-slice' ? policy.challenger : null,
            ]),
      ];
      const seen = new Set<string>();
      for (const selection of steps) {
        if (!selection) continue;
        const key = `${selection.family} ${selection.model} ${selection.effort}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = counts.get(key) ?? { selection, slices: [] };
        entry.slices.push(slice.id);
        counts.set(key, entry);
      }
    }
    return [...counts.values()];
  }

  /** `plan` starts on the thread: it keeps the recipe it starts with until it ends. */
  private started(thread: ChatThread, plan: ChatPlanState) {
    this.forgetStops(thread.taskId);
    this.limits.delete(thread.taskId);
    this.recipes.set(thread.taskId, {
      planId: plan.planId,
      recipe: this.savedRecipe(thread.taskId) ?? chosenGraph(plan),
    });
  }

  /**
   * Why a stop's handoff may not move slice `id` now, or null. The slice recorded the base commit
   * and the copy it stands on, and a slice moved after either changed outside the plan would build
   * on what it never planned (ADR 0066). A slice with no record, as on a plan stored before
   * records, moves. While a merge runs or a resolve turn writes the thread copy, the plan itself is
   * changing the copy and rebases every record after, so only the commit is compared. A copy that
   * cannot be read is refused at the slice's merge.
   */
  baseMoved(task: Task, thread: ChatThread, id: number): string | null {
    const record = thread.plan && this.sliceRecord(task.id, thread.plan, id);
    const root = this.host.projectPath(task);
    if (!record || !root || !thread.base) return null;
    if (record.base.commit !== thread.base)
      return moved(
        id,
        `the thread's base moved from ${short(record.base.commit)} to ${short(thread.base)} outside the plan`,
      )[1];
    const resolving = thread.plan?.slices.some(
      (slice) => slice.lane?.step === 'resolve' && !slice.lane.pending,
    );
    if (resolving || this.combining.has(task.id)) return null;
    try {
      if (copyTree(root, thread.base, this.host.scratchDirectory(task.id)) !== record.base.tree)
        return moved(id, 'the thread copy changed outside the plan')[1];
    } catch {
      return null;
    }
    return null;
  }

  /**
   * Why the thread cannot switch to `crew`, or null, which clears it. A running plan keeps the
   * graph it started with, a recipe's or the person's, even once the recipe is forgotten.
   * Otherwise, when `plans` says the crew can plan, the recipe run's graph binds it. A person's
   * pick on a plan that is not running binds nothing: Run refuses with the role the pick needs.
   */
  crewLacks(thread: ChatThread, crew: ChatCrew | null, plans: boolean): string | null {
    if (thread.plan?.phase === 'running') return graphNeeds(this.recipe(thread), crew ?? NO_CREW);
    if (!plans || !crew) return null;
    return graphNeeds(this.savedRecipe(thread.taskId), crew);
  }

  /**
   * The graph the plan runs if it starts now: the person's pick, or the rules' pick for the
   * thread's crew as it stands.
   */
  private pickFor(thread: ChatThread, plan: ChatPlanState): GraphPick {
    if (plan.graph?.rule === 'person') return plan.graph;
    return selectGraph({
      recipe: this.savedRecipe(thread.taskId),
      crew: thread.crew ?? null,
    });
  }

  /**
   * The thread with the pick of a plan that is waiting or stopped brought up to date, after a
   * change such as a new crew, so the card shows what the next Run starts. A pick the rules made is
   * made again, on the card and on the plan's row. A person's pick stays, and a finished plan keeps
   * the graph it ran. Refused when the row cannot be written.
   */
  repick(task: Task, thread: ChatThread): ChatThread | CommandResult {
    const plan = thread.plan;
    if (!plan?.graph || plan.graph.rule === 'person') return thread;
    if (plan.phase === 'running' || plan.phase === 'finished') return thread;
    const pick = this.pickFor(thread, plan);
    if (JSON.stringify(pick) === JSON.stringify(plan.graph)) return thread;
    const next = { ...plan, graph: pick };
    if (!this.record(task, next)) return notRecorded();
    return { ...thread, plan: next };
  }

  /** Write the plan's graph pick to its row. False when the store refused it. */
  private record(task: Task, plan: ChatPlanState): boolean {
    try {
      this.host.recordGraph(task, plan);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Which enabled checks one stage of the thread's plans runs: the slice gate, the merge or
   * Accept. Accept reads its own stage here.
   */
  checkStage(thread: ChatThread, stage: keyof GraphPolicy['checks']): CheckStage {
    return {
      commands: this.policy(thread).checks[stage],
      own: this.recipe(thread)?.checks.map((check) => check.command) ?? [],
    };
  }

  /** A running plan holds the thread: a message waits in the queue until the plan ends. */
  holds(thread: ChatThread): boolean {
    return thread.plan?.phase === 'running';
  }

  /**
   * The scratch copy a lane turn works in, made fresh for a slice's builder turn. A build that
   * finishes what a limit cut short keeps the copy with the edits in it (ADR 0089). Null for a turn
   * that runs in the thread copy, which includes the orchestrator's resolve turn.
   */
  laneScratch(task: Task, turn: ChatTurn): string | null {
    if (turn.slice === undefined) return null;
    const thread = this.host.thread(task.id);
    const slice = thread.plan && find(thread.plan, turn.slice);
    const own = slice?.turnId === turn.id ? slice.lane : undefined;
    const root = this.host.projectPath(task);
    if (!root || !thread.base) throw Error('The project is no longer registered.');
    const threadScratch = this.host.scratchDirectory(task.id);
    const cut = this.limits.get(task.id)?.get(turn.slice)?.open;
    if (own?.step === 'resolve') {
      const start = cut?.resolveStart ?? {
        base: thread.base,
        files: readScratchCandidates(root, threadScratch, thread.base).candidates,
      };
      this.resolveStarts.set(turn.id, start);
      return null;
    }
    const folder = laneFolder(threadScratch, turn.slice);
    const feature = this.host.feature?.(task.id);
    const owner = join(folder, 'writer-turn');
    if (own?.step === 'build' && feature && existsSync(laneCopy(folder))) {
      const marker = lstatSync(owner, { throwIfNoEntry: false });
      const prior =
        marker?.isFile() && marker.size <= 30
          ? this.host.turn(readFileSync(owner, 'utf8'))
          : undefined;
      // The folder records who owned this copy. A retry interrupted before launch never owned it.
      if (!prior || prior.taskId !== task.id || prior.slice !== turn.slice)
        moveOver(folder, `${folder}-${turn.id}`);
      else if (prior.stopReason === 'limit' || prior.stopReason === 'held')
        moveOver(folder, `${folder}-${prior.id}`);
    }
    const fresh = own?.step === 'build' && !cut?.paths.length;
    if (fresh || !existsSync(laneCopy(folder)))
      prepareLaneCopy({
        root,
        base: thread.base,
        threadScratch,
        folder,
      });
    const copy = laneCopy(folder);
    if (feature && (turn.role === 'assistant' || turn.role === 'fixer'))
      writeFileSync(owner, turn.id, { mode: 0o600 });
    return copy;
  }

  /** Read scope after the lane copy includes every prerequisite merge. */
  laneScope(turn: ChatTurn, copy: string) {
    if (turn.slice === undefined || turn.selection.family !== 'local') return;
    const plan = this.host.thread(turn.taskId).plan;
    if (!plan) return;
    const slice = find(plan, turn.slice);
    if (slice?.turnId !== turn.id || slice.lane?.step !== 'build') return;
    const brief = this.source(turn.taskId, plan)?.slices.find((row) => row.id === turn.slice);
    if (!brief) return;
    const context = this.host.localContext(turn.selection.model);
    if (brief.fileRanges?.length) {
      const measured = scopedFileSizes(copy, brief);
      const why = measured && 'range' in measured ? ` ${rangeIssue(measured.range)}.` : '';
      if (
        !measured ||
        'range' in measured ||
        context === null ||
        !this.host.localSliceFits(measured.files, context, false)
      )
        throw Error(
          `The declared ranges no longer fit the Local slice.${why} Ask for a new plan or retry this slice on another provider.`,
        );
      return;
    }
    if (context === null || !brief.files.length) return;
    const scope = resolveLocalSliceScope(copy, brief, context);
    if (!scope || !this.host.localSliceFits(scope.files, context, false))
      throw Error(
        'The files no longer fit the Local slice. Ask for a narrower plan or retry this slice on another provider.',
      );
    return {
      ...localSliceScopePrompt(scope),
      paths: scope.files.map((file) => file.path),
      retryEmpty: this.freshBuild(turn),
    };
  }

  /** The replacement for an empty build starts without the earlier attempt in its history. */
  freshBuild(turn: ChatTurn): boolean {
    return (
      turn.role === 'assistant' &&
      turn.slice !== undefined &&
      (this.emptyBuilds.get(turn.taskId)?.has(turn.slice) ?? false)
    );
  }

  /** After any turn settles and the crew chain has moved: read a plan, or move a lane on. */
  settled(turnId: string) {
    this.work((effects) => {
      const turn = this.host.turn(turnId);
      const task = turn && this.host.task(turn.taskId);
      if (!turn || !task) return;
      const thread = this.host.thread(task.id);
      if (this.isReportTurn(turn)) return this.reported(task, thread, turn);
      if (turn.role === 'orchestrator') return this.propose(task, thread, turn, effects);
      const plan = thread.plan;
      if (turn.slice === undefined || plan?.phase !== 'running') return;
      const slice = find(plan, turn.slice);
      if (!slice?.lane || slice.turnId !== turn.id) return;
      if (this.step(task, thread, plan, slice, turn, effects)) this.pump(task, effects);
    });
    this.resolveStarts.delete(turnId);
  }

  /**
   * A resolve turn that a stop left open kept writing the thread copy for the plan until it
   * ended. The card names it as the turn of a blocked slice in a plan that no longer runs. Its
   * slice records move to the copy as the turn left it (ADR 0066). True when `turnId` was such a
   * turn. The controller calls this as it records the turn's end, whether the turn ended on its
   * own, at a quit or in recovery after a crash, so nothing between the stop and the end is lost.
   */
  stoppedResolve(turnId: string): boolean {
    const turn = this.host.turn(turnId);
    const task = turn && this.host.task(turn.taskId);
    if (!turn || !task || turn.slice === undefined) return false;
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    const slice = plan && find(plan, turn.slice);
    if (
      !plan ||
      plan.phase === 'running' ||
      slice?.status !== 'blocked' ||
      slice.turnId !== turn.id
    )
      return false;
    this.resolveStarts.delete(turnId);
    this.rebase(task, thread, plan, slice);
    return true;
  }

  /** Move every running plan on. A family that freed in another thread may let a lane start. */
  wake() {
    for (const taskId of this.host.planThreads())
      this.work((effects) => {
        const task = this.host.task(taskId);
        if (task) this.pump(task, effects);
      });
  }

  /**
   * The chain finished after the last slice. True when the plan wrote the closing line, or in a
   * report run opened the turn that writes it.
   */
  finished(task: Task, effects: Effects): boolean {
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    if (plan?.phase !== 'running' || !ended(plan)) return false;
    if (this.host.reportThread?.(task.id)) this.report(task, thread, plan, effects);
    else this.finish(task, thread, plan);
    return true;
  }

  /**
   * Whether the turn is its plan's report turn: an orchestrator turn that answers the message the
   * plan wrote to ask for the report. That message exists only once every slice is done and the
   * challenge has ended. A rerun after a limit, Continue on the limit card, the start at reset,
   * Retry and Regenerate answer the same message, so the turn is the report turn on whichever
   * provider it runs. A continuation answers a message of its own, which then names it.
   */
  isReportTurn(turn: ChatTurn): boolean {
    const messageId = this.host.thread(turn.taskId).plan?.report?.messageId;
    return turn.role === 'orchestrator' && !!messageId && turn.userMessageId === messageId;
  }

  /**
   * A turn just opened that runs `earlier`, a report turn, again after its plan ended: Retry,
   * Regenerate, a continuation, Continue on the limit card or the start at reset. The plan runs
   * again from its report and ends the way the new turn ends, with its line and notice. The run's
   * row has ended and stays as it is.
   */
  reportRerun(task: Task, earlier: ChatTurn, effects: Effects) {
    if (!this.isReportTurn(earlier)) return;
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    const turn = thread.activeTurnId ? this.host.turn(thread.activeTurnId) : undefined;
    if (!plan || plan.phase === 'running' || turn?.role !== 'orchestrator') return;
    // A continuation answers a message of its own, so the plan names that one from now on.
    const report = { messageId: turn.userMessageId };
    this.host.putThread(task, {
      ...thread,
      plan: { ...plan, phase: 'running', started: true, report },
    });
    this.started(thread, plan);
    this.observe(task, { kind: 'plan-started' });
    this.reportStep(task, plan, turn);
    // The report closes the plan, so nothing may start the challenge again meanwhile.
    effects.push(() => {
      if (this.host.thread(task.id).plan?.phase === 'running') this.closing.add(task.id);
    });
  }

  /**
   * Stop the plan: every running slice stops and shows not run, a blocked slice stays blocked,
   * and a finished slice keeps its merge. `line` writes the reason; a stopped chain has already
   * written its own. `outcome` is what the stop means for the work, when the person did not cause
   * it: a failure or a usage limit. A cancel, a restart or a pause has none. `ending` is how the
   * plan ended for its listener, when this writes the line.
   */
  halt(
    task: Task,
    cause: string,
    line = false,
    outcome?: 'failed' | 'limit',
    ending: PlanEnding = outcome ? 'failed' : 'stopped',
  ) {
    let thread = this.host.thread(task.id);
    if (thread.plan?.phase !== 'running') return;
    const resolving = thread.plan.slices.find(
      (slice) => slice.lane?.step === 'resolve' && !slice.lane.pending,
    );
    for (const slice of thread.plan.slices) {
      if (slice.lane && !slice.lane.pending && slice.turnId && this.open(slice.turnId))
        this.host.stopTurn(task.id, slice.turnId, cause);
      if (slice.turnId) this.briefs.delete(slice.turnId);
    }
    // The open check stops. A check event still waiting its turn finds the plan stopped and runs
    // nothing.
    if (this.checking.has(task.id)) this.host.stopCombinedChecks(task.id);
    this.closing.delete(task.id);
    this.combining.delete(task.id);
    // A resolve turn wrote the thread copy for the plan, so whatever it wrote before this stop is
    // no outside change for the slices not done, those that merge below included (ADR 0066).
    if (resolving) this.rebase(task, thread, thread.plan, resolving);
    // A slice whose chain finished and only waited for its turn to merge keeps its work: it
    // merges now, in plan order, ahead of the stop.
    for (const id of order(thread.plan)) {
      const slice = find(thread.plan as ChatPlanState, id);
      if (slice?.status === 'running' && slice.lane?.step === 'merge')
        thread = this.merge(task, thread, slice, true).thread;
    }
    const plan = thread.plan as ChatPlanState;
    // A slice whose merged work has a declared check with no pass on it, as when the checks after
    // its resolve turn never ended, shows failed with where its checks stand on what merged, so
    // Run takes it again (ADR 0066).
    const unverified = new Map(
      this.host
        .sliceRecords(task.id, plan.orchestratorTurnId)
        .flatMap((record) =>
          record.merged?.doneWhen.some((check) => check.status !== 'passed')
            ? [[record.sliceId, record.merged.doneWhen] as const]
            : [],
        ),
    );
    const slices = plan.slices.map(({ lane: _lane, ...slice }) =>
      slice.status === 'queued' || slice.status === 'running'
        ? { ...slice, status: 'not-run' as const }
        : slice.status === 'done' && unverified.has(slice.id)
          ? { ...slice, status: 'failed' as const, doneWhen: unverified.get(slice.id) }
          : slice,
    );
    this.host.putThread(task, { ...thread, plan: { ...plan, phase: 'stopped', slices } });
    this.recipes.delete(task.id);
    this.emptyBuilds.delete(task.id);
    this.checkedLanes.delete(task.id);
    this.forgetStops(task.id);
    this.limits.delete(task.id);
    if (!line) return;
    const text = `Plan stopped: ${cause}.`;
    this.host.line(task, text);
    this.ended(task, ending, text);
    if (outcome) this.host.notice(outcome, task, text);
  }

  /**
   * Stop every running plan after a restart. Called with the IDs of threads whose plan runs, and
   * those of them that go on by themselves in a moment, whose plan is only paused.
   */
  recoverThreads(taskIds: readonly string[], carried: ReadonlySet<string> = new Set()) {
    for (const taskId of taskIds) {
      this.closing.delete(taskId);
      this.combining.delete(taskId);
      const task = this.host.task(taskId);
      // Nobody stopped the work. When it does not go on by itself, it ended as failed.
      const ending = carried.has(taskId) ? 'paused' : 'failed';
      if (task) this.halt(task, 'restarted', true, undefined, ending);
    }
  }

  /**
   * Retry under a failed slice turn runs that slice again, on the model the person picked, the
   * crew builder unless they picked another. In Balanced and Glide the plan goes on from there:
   * the slices not done queue behind it. Manual runs the one slice.
   */
  retrySlice(
    task: Task,
    turn: ChatTurn,
    picked: ChatModelSelection | undefined,
    effects: Effects,
  ): CommandResult {
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    const slice = plan && turn.slice !== undefined ? find(plan, turn.slice) : undefined;
    if (!plan || !slice)
      return blocked('plan-not-found', 'Refresh the thread and use the plan card shown.');
    // The slice's own builder runs it again, or the builder member when the slice had none.
    const builders = this.policy(thread).builders;
    const taker = builders.find((value) => value.name === slice.assignment?.builder) ?? builders[0];
    const builder = taker?.selection;
    const selection = picked ?? builder;
    if (!selection) return blocked('selection-unavailable', 'Pick a provider and model.');
    const listed = this.host
      .catalog(task.id)
      .families.find((entry) => entry.family === selection.family && entry.connected)
      ?.models.some((model) => model.model === selection.model);
    if (!listed)
      return blocked('selection-unavailable', 'Pick a model a connected provider lists.');
    const own = selection.family === builder?.family && selection.model === builder.model;
    const name = own ? (taker?.name ?? null) : null;
    const reason = `Slice ${slice.id} (${slice.difficulty}) assigned to ${familyName[selection.family]} (${selection.model}): ${own ? `${name ?? 'Builder'}, the crew's model` : 'picked on Retry'}.`;
    return this.run({ taskId: task.id, planId: plan.planId, sliceId: slice.id }, effects, {
      assignment: {
        family: selection.family,
        model: selection.model,
        reason,
        ...(name === null ? {} : { builder: name }),
      },
      selection,
    });
  }

  /** Run a proposed plan, or one slice of it. */
  run(
    payload: Payload<'RunChatPlan'>,
    effects: Effects,
    retry?: { assignment: NonNullable<Slice['assignment']>; selection: ChatModelSelection },
  ): CommandResult {
    const task = this.host.task(payload.taskId);
    if (!task) return blocked('task-not-found');
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    if (!plan || plan.planId !== payload.planId)
      return blocked('plan-not-found', 'Refresh the thread and use the plan card shown.');
    if (plan.phase === 'running') return blocked('plan-running', 'Stop the plan first.');
    // A card stored before plans carried the report mark may hold a slice that writes.
    const reporting = this.host.reportThread?.(task.id) ?? null;
    if (reporting && plan.slices.some((slice) => !slice.readOnly && slice.status !== 'done'))
      return blocked('report-reads', writes(reporting));
    if (thread.activeTurnId || !this.host.free(task))
      return blocked(
        'turn-running',
        'Wait for the current reply or crew step to finish, then run the plan.',
      );
    const done = new Set(plan.slices.filter((s) => s.status === 'done').map((s) => s.id));
    const one = payload.sliceId === undefined ? undefined : find(plan, payload.sliceId);
    if (payload.sliceId !== undefined) {
      const ready =
        one &&
        (one.status === 'failed' ||
          one.status === 'not-run' ||
          one.status === 'blocked' ||
          (one.status === 'queued' && plan.phase === 'proposed'));
      if (!one || !ready)
        return blocked(
          'slice-not-runnable',
          'Only a slice that failed, is blocked or has not run can run.',
        );
      if (!one.depends.every((id) => done.has(id)))
        return blocked('slice-waiting', 'Run the slices it depends on first.');
    } else if (plan.phase === 'finished')
      return blocked('plan-finished', 'Every slice of this plan is done.');
    // The runner never skips a step or rule the graph names, so a plan whose crew lacks the role
    // or builder does not start.
    const missing = graphNeeds(this.recipe(thread), thread.crew ?? NO_CREW);
    if (missing) return blocked('crew-graph-needs', missing);
    // The graph a plan starts with is the one the card showed, so Run never starts another. A
    // card whose pick moved shows the new one from now on, so the next Run starts it. Two picks
    // with no catalog graph differ by their rule.
    const graph = this.pickFor(thread, plan);
    const moved =
      !!plan.graph && (plan.graph.rule !== graph.rule || plan.graph.graphId !== graph.graphId);
    if (payload.graphId !== undefined && (moved || payload.graphId !== graph.graphId)) {
      if (moved) {
        const shown = { ...plan, graph };
        if (!this.record(task, shown)) return notRecorded();
        this.host.putThread(task, { ...thread, plan: shown });
      }
      return blocked(
        'graph-changed',
        `The graph changed to ${graphName(graph)}. Check the plan card and press Run again.`,
      );
    }
    const undeclared = this.undeclared(thread, plan);
    if (undeclared) return blocked('done-when-changed', undeclared);
    const unchecked = this.uncheckedInManual(thread, plan, one);
    if (unchecked) return blocked('done-when-manual', unchecked);
    const changes: Record<number, Partial<Slice>> = {};
    const picked: string[] = [];
    for (const override of payload.overrides ?? []) {
      const slice = find(plan, override.sliceId);
      const candidate = slice?.candidates.find(
        (value) => value.family === override.family && value.model === override.model,
      );
      if (!slice || !candidate || slice.status === 'done')
        return blocked('override-not-ranked', 'Pick a family the card lists for that slice.');
      if (
        slice.assignment?.family === candidate.family &&
        slice.assignment.model === candidate.model
      )
        continue;
      const reason = `Slice ${slice.id} (${slice.difficulty}) assigned to ${familyName[candidate.family]}: picked on the plan card.`;
      changes[slice.id] = { assignment: { ...candidate, reason } };
      picked.push(reason);
    }
    // The card and the row hold the graph each Run starts. A refusal here leaves nothing behind.
    if (!this.record(task, { ...plan, graph })) return notRecorded();
    if (retry && one) {
      changes[one.id] = { assignment: retry.assignment };
      this.retried.set(`${task.id}:${one.id}`, retry.selection);
    }
    // One slice runs alone, so every other slice that is not done waits as not run. A retry in
    // Balanced or Glide goes on with the plan, so the rest queue behind it. A blocked slice runs
    // again from a fresh copy.
    const continues = !!retry && thread.flightMode !== 'manual';
    for (const slice of plan.slices)
      if (slice.status !== 'done') {
        const runs = !one || slice.id === one.id || continues;
        changes[slice.id] = {
          ...changes[slice.id],
          status: runs ? 'queued' : 'not-run',
          ...(runs
            ? {
                turnId: null,
                lane: undefined,
                conflicts: undefined,
                replan: undefined,
                openFinding: undefined,
                ...(slice.doneWhen
                  ? { doneWhen: slice.doneWhen.map((check) => ({ ...check, status: 'pending' })) }
                  : {}),
              }
            : {}),
        };
      }
    // Every plan on a thread that reports is a report plan, a card stored without the mark too. It
    // names no report message until it writes a new one.
    const report = reporting ? { report: { messageId: null } } : {};
    const unread = this.recordRun(task, thread, plan, changes, !!retry || !!one);
    if (unread) return blocked('scratch-unreadable', unread);
    this.put(task, thread, { ...plan, ...report, graph, started: true, phase: 'running' }, changes);
    this.started(thread, plan);
    this.observe(task, { kind: 'plan-started' });
    for (const reason of picked) this.host.line(task, reason);
    this.pump(task, effects);
    return { outcome: 'applied' };
  }

  /**
   * Change the graph of a plan before the plan starts: a catalog graph the runner can run and the
   * crew has the roles for, or with null the graph the rules pick. A recipe run keeps its recipe's
   * graph, and a plan that has started keeps the graph it started with.
   */
  setGraph(payload: Payload<'SetChatPlanGraph'>): CommandResult {
    const task = this.host.task(payload.taskId);
    if (!task) return blocked('task-not-found');
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    if (!plan || plan.planId !== payload.planId)
      return blocked('plan-not-found', 'Refresh the thread and use the plan card shown.');
    if (!beforeRun(plan)) return blocked('plan-started', 'A plan keeps its graph once it starts.');
    if (this.savedRecipe(task.id))
      return blocked('recipe-graph', 'A recipe run keeps the graph its saved version sets.');
    const crew = thread.crew ?? NO_CREW;
    let pick: GraphPick = selectGraph({ recipe: null, crew: thread.crew ?? null });
    if (payload.graphId !== null) {
      const entry = GRAPH_CATALOG[payload.graphId];
      if (entry.unsupported) return blocked('graph-unsupported', entry.unsupported.reason);
      if (entry.featureLoopOnly)
        return blocked('graph-unsupported', 'Long run starts from a saved feature loop.');
      const missing = graphMissing(entry.graph, crew, `The ${entry.name} graph`);
      if (missing) return blocked('crew-graph-needs', missing);
      pick = { graphId: entry.id, rule: 'person', reason: 'Picked before Run.' };
    }
    const next = { ...plan, graph: pick };
    if (!this.record(task, next)) return notRecorded();
    this.host.putThread(task, { ...thread, plan: next });
    return { outcome: 'applied' };
  }

  /**
   * Put one slice of a proposed plan on an account set, or with null back on the thread's
   * (ADR 0077). Only the card of the thread's current plan takes it: the model picks `planId` and
   * can repeat one, so the orchestrator turn must match too. Set 2 needs a second account on the
   * home, the rule AssignAccountSet holds the thread to: a provider with one account lends it to
   * set 2. A plan that has started keeps every slice's set.
   */
  setSliceSet(payload: Payload<'SetChatPlanSliceSet'>): CommandResult {
    const task = this.host.task(payload.taskId);
    if (!task) return blocked('task-not-found');
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    if (
      !plan ||
      plan.planId !== payload.planId ||
      plan.orchestratorTurnId !== payload.orchestratorTurnId
    )
      return blocked('plan-not-found', 'Refresh the thread and use the plan card shown.');
    if (!beforeRun(plan))
      return blocked('plan-started', 'A slice keeps its account set once the plan starts.');
    const slice = find(plan, payload.sliceId);
    if (!slice)
      return blocked('slice-not-found', 'Refresh the thread and use the plan card shown.');
    if (payload.accountSet === 2 && !this.host.hasSecondAccount?.())
      return blocked(...NO_SECOND_ACCOUNT);
    const { accountSet: _set, ...rest } = slice;
    const next = payload.accountSet === null ? rest : { ...rest, accountSet: payload.accountSet };
    this.host.putThread(task, {
      ...thread,
      plan: {
        ...plan,
        slices: plan.slices.map((value) => (value.id === slice.id ? next : value)),
      },
    });
    return { outcome: 'applied' };
  }

  /** Cancel a proposed plan, or stop a running one. */
  cancel(payload: Payload<'CancelChatPlan'>, effects: Effects): CommandResult {
    const task = this.host.task(payload.taskId);
    if (!task) return blocked('task-not-found');
    const thread = this.host.thread(task.id);
    const plan = thread.plan;
    if (!plan || plan.planId !== payload.planId)
      return blocked('plan-not-found', 'Refresh the thread and use the plan card shown.');
    if (plan.phase === 'proposed') {
      const slices = plan.slices.map((slice) => ({ ...slice, status: 'not-run' as const }));
      this.host.putThread(task, { ...thread, plan: { ...plan, phase: 'stopped', slices } });
      this.host.line(task, 'Plan cancelled.');
      this.ended(task, 'stopped', 'Plan cancelled.');
      return { outcome: 'applied' };
    }
    if (plan.phase !== 'running') return blocked('plan-not-running', 'The plan is not running.');
    this.halt(task, 'you cancelled it', true);
    if (thread.activeTurnId) this.host.stopActive(task.id, effects);
    return { outcome: 'applied' };
  }

  /** Run `work` in one transaction, then its effects. A failure leaves the card as it was. */
  private work(work: (effects: Effects) => void) {
    const effects: Effects = [];
    try {
      this.host.transaction(() => work(effects));
    } catch {
      // The card keeps its state, and each slice can still run from it.
      return;
    }
    for (const effect of effects) this.host.call(effect);
  }

  /** Read the orchestrator's plan: send a bad one back once, then assign and show the card. */
  private propose(task: Task, thread: ChatThread, turn: ChatTurn, effects: Effects) {
    if (turn.state !== 'done') return;
    // The card the thread still shows belongs to an earlier plan, and its pick binds that plan
    // alone.
    const policy = this.policy({ ...thread, plan: null });
    const builder = policy.builders[0]?.selection;
    if (!builder) return;
    const reply = this.host.reply(turn) ?? '';
    const correction = this.host.correction(turn);
    const format = { local: turn.selection.family === 'local', correction };
    // A thread that reports always plans, so a reply with no plan block goes back like a refused
    // plan.
    const report = this.host.reportThread?.(task.id) ?? null;
    const feature = this.host.feature?.(task.id);
    // A turn can end done with nothing written, as when the person denied a read it asked for.
    // That answers nothing. Regenerate runs a done turn with no reply again, so the line names it.
    if (!report && !reply.trim()) {
      const text =
        'The orchestrator ended its turn without a plan or a reply. Regenerate runs it again.';
      this.host.line(task, text);
      this.ended(task, 'failed', text);
      this.host.notice('failed', task, text);
      return;
    }
    // A reply with no plan block answered the person directly, as the brief asks for a question
    // or a request that changes no file. Nothing more runs, so that reply ends the work.
    const proposed = parsePlan(reply, format);
    if (!report && !feature && 'error' in proposed && !hasPlanBlock(reply, format)) {
      this.ended(task, 'finished', '');
      return this.host.notice('finished', task, '');
    }
    const parsed = declares(
      onlyReads(
        feature
          ? featurePlan(proposed, thread, feature)
          : withinCap(proposed, this.host.sliceCap?.(task.id)),
        report,
      ),
      thread,
    );
    if ('error' in parsed) {
      if (!format.local && this.correctDraft(task, thread, turn, parsed.error, effects)) return;
      const text = `Plan stopped: the plan did not pass validation. ${parsed.error}`;
      this.host.line(task, text);
      this.ended(task, 'failed', text);
      this.host.notice('failed', task, text);
      return;
    }
    const plan = parsed.plan;
    const scratch = this.host.scratchDirectory(task.id);
    const files = this.files(task.id, plan);
    const scope = new Map(
      plan.slices
        .filter((slice) => slice.fileRanges?.length)
        .map((slice) => [slice.id, scopedFileSizes(scratch, slice, files)] as const),
    );
    const { rows, unassigned } = assignPlan(plan, {
      families: this.host.catalog(task.id).families,
      mode: thread.handoffMode,
      now: Date.parse(this.host.now()),
      builder,
      builders: policy.builders,
      fixer: policy.fixer,
      assign: policy.assign,
      autoHandoff: thread.autoHandoff,
      // The message the orchestrator answered, or on its retry the request it quotes.
      excluded: ruledOut(this.host.message(turn) ?? ''),
      localContext: this.host.localContext(),
      localContextFor: (model) => this.host.localContext(model),
      localSliceFits: this.host.localSliceFits,
      files,
      scopedFiles: scope,
      localScope: (slice, context) => resolveLocalSliceScope(scratch, slice, context),
      assigned: (family, role) => this.host.assigned?.(task.id, family, role) ?? null,
      sibling: (family, role) => this.host.sibling?.(task.id, family, role) ?? false,
    });
    const slices = rows.map((row) => this.declaredRow(thread, plan, row));
    // The person may switch to a smaller crew while the orchestrator plans, or before a rerun of
    // its turn. A crew that lacks a role or builder the graph uses leaves the card waiting, and Run
    // refuses with the same line until the crew has it again. A new plan starts with no pick of
    // the person's, so only a recipe's graph can be missing a role here.
    const recipe = this.savedRecipe(task.id);
    const crew = thread.crew ?? NO_CREW;
    const missing = graphMissing(recipe?.graph, crew);
    const localOnly =
      !feature &&
      !report &&
      turn.selection.family === 'local' &&
      !thread.autoHandoff &&
      crew.members.every(({ selection }) => selection.family === 'local') &&
      (crew.builders ?? []).every(({ selection }) => selection.family === 'local');
    const held = localOnly && rows.some((row) => !row.assignment);
    const glides = thread.flightMode === 'glide' && !missing && !held;
    let state: ChatPlanState = {
      planId: plan.planId,
      orchestratorTurnId: turn.id,
      goal: plan.goal,
      phase: glides ? 'running' : 'proposed',
      ...(glides ? { started: true } : {}),
      slices,
      ...(report ? { report: { messageId: null } } : {}),
      graph: selectGraph({ recipe, crew: thread.crew ?? null }),
      ...(thread.flightMode === 'manual' ? { manual: true as const } : {}),
    };
    // A plan whose graph has no record would run with nothing to say what it ran, so it stops.
    if (!this.record(task, state)) {
      const text = 'Plan stopped: the graph the plan runs could not be recorded.';
      this.host.line(task, text);
      this.ended(task, 'failed', text);
      this.host.notice('failed', task, text);
      return;
    }
    // Glide runs the plan now, so its slices record what they stand on now. A copy that cannot be
    // read leaves the plan waiting for Run plan, with a line that says why it did not start.
    const queued = Object.fromEntries(
      slices.map((slice) => [slice.id, { status: 'queued' as const }]),
    );
    const unread =
      state.phase === 'running' ? this.recordRun(task, thread, state, queued, false) : null;
    if (unread) state = { ...state, phase: 'proposed', started: false };
    const shown = { ...thread, plan: state };
    this.host.putThread(task, shown);
    if (unread)
      this.host.line(task, `The plan did not start. ${unread} Choose Run plan to try again.`);
    if (state.phase === 'running') this.started(thread, state);
    const waits = state.phase === 'proposed';
    this.observe(task, {
      kind: 'plan-proposed',
      orchestratorTurnId: turn.id,
      slices: slices.length,
      waits,
    });
    if (!held)
      this.observe(task, waits ? { kind: 'asked', question: 'plan' } : { kind: 'plan-started' });
    // The plan card shows each assignment and its reason, so only a slice with no model to run
    // on gets a line of its own.
    for (const slice of slices) {
      const why = unassigned[slice.id];
      if (!slice.assignment && why) this.host.line(task, why);
    }
    if (missing) this.host.line(task, missing);
    if (held) {
      const text = 'Plan stopped. At least one slice has no Local worker. Ask for a narrower plan.';
      this.host.line(task, text);
      this.ended(task, 'failed', text);
      this.host.notice('failed', task, text);
    } else if (state.phase === 'running') this.pump(task, effects);
    // Balanced and Manual wait for Run plan. Each orchestrator turn proposes one plan.
    else this.host.notice('approval-needed', task, 'waiting for approval');
  }

  private correctDraft(
    task: Task,
    thread: ChatThread,
    turn: ChatTurn,
    reason: string,
    effects: Effects,
  ): boolean {
    if (this.host.correction(turn) || sentMessage(thread) || thread.activeTurnId) return false;
    const again = this.host.begin(
      task,
      thread,
      {
        text: planRetryText(reason, this.host.message(turn) ?? ''),
        role: 'orchestrator',
        selection: turn.selection,
        attachments: [],
        files: [],
        by: 'crewkite',
      },
      effects,
    );
    return again.outcome === 'applied';
  }

  /**
   * A lane's turn settled: move the lane to its next step. False when the plan stopped, or when
   * the thread copy's checks run first. A step that reached a usage limit waits in its lane for the
   * next provider when one can take it. Any other failed or stopped step stops the plan, as one
   * slice may be what the others wait on.
   */
  private step(
    task: Task,
    thread: ChatThread,
    plan: ChatPlanState,
    slice: Slice,
    turn: ChatTurn,
    effects: Effects,
  ) {
    const lane = slice.lane as Lane;
    const id = slice.id;
    // A step a usage stop kept back was never sent. It waits in its lane for what the stop says.
    // A handoff is decided again when the step opens. Any other answer holds the slice, and the
    // kept-back turn's line already says why.
    const kept = turn.state === 'done' ? undefined : this.host.stoppedBy?.(turn.id);
    if (kept) {
      this.put(task, thread, plan, { [id]: { lane: { ...lane, pending: true } } });
      this.holdOnStop(task.id, kept);
      if (kept.action !== 'handoff' || kept.unknown) this.lined(task.id).add(id);
      return true;
    }
    if (turn.state !== 'done' && this.handOn(task, thread, plan, slice, turn)) return true;
    if (turn.state !== 'done' && this.passOn(task, thread, plan, slice, turn)) return true;
    if (turn.state !== 'done') {
      const stopped = turn.state === 'stopped';
      // A Local build that outgrew the window, with the recipe's fallback off, stops here.
      const unfit =
        !this.policy(thread).localFallback && lane.step === 'build' && outgrewLocal(turn);
      const status = lane.step === 'resolve' ? 'blocked' : stopped ? 'not-run' : 'failed';
      // A resolve turn wrote the thread copy for the plan, so its edits are no outside change.
      if (lane.step === 'resolve') this.rebase(task, thread, plan, slice);
      this.put(task, thread, plan, { [id]: { status, lane: undefined } });
      // A turn the client ended on its own is a failure. Any other stop was asked for.
      const limited = turn.stopReason
        ? turn.stopReason === 'limit'
        : turn.state === 'failed' && turn.failure?.kind === 'usage-limit';
      // A step a schedule's limit kept back says so in the plan's own line.
      const held = heldLine(turn);
      const kept = held ?? (limited ? this.host.keptBack?.(turn.id) : undefined);
      const feature = limited && !kept ? this.host.feature?.(task.id) : undefined;
      if (feature) {
        const effects = openEffectsLine(this.host.openEffects?.(task.id) ?? []);
        if (effects) this.host.line(task, effects);
        this.halt(
          task,
          `feature ${feature.id} reached a provider limit. The unverified draft stays isolated. Retry from the plan card starts a fresh copy`,
          true,
          'limit',
          'stopped',
        );
        return false;
      }
      this.halt(
        task,
        stopped
          ? turn.stopCause === 'client'
            ? 'the provider ended the turn'
            : 'you stopped the reply'
          : kept
            ? `${kept} Run it again from the plan card`
            : lane.step === 'resolve'
              ? `the orchestrator could not resolve slice ${id}`
              : unfit
                ? `slice ${id} did not fit on Local, and the recipe turns the Local fallback off. Run it again from the plan card`
                : limited && thread.autoHandoff && !this.host.onApi?.(turn)
                  ? noTaker(id)
                  : `slice ${id} failed. Run it again from the plan card`,
        true,
        stopped
          ? turn.stopCause === 'client'
            ? 'failed'
            : undefined
          : limited
            ? 'limit'
            : 'failed',
      );
      return false;
    }
    // The step is finished, whichever provider finished it, so nothing of it is left to pass on.
    this.briefs.delete(turn.id);
    const limits = this.limits.get(task.id)?.get(id);
    if (limits) limits.open = null;
    const next = (change: Partial<Lane>) => ({ [id]: { lane: { ...lane, ...change } } });
    if (lane.step === 'resolve') {
      // The slice's clean paths go in only now, beside the conflicts the orchestrator merged.
      const merged = this.merge(task, thread, slice, false, true);
      if (merged.thread.plan?.phase !== 'running') return false;
      // What the orchestrator merged is the slice's final state now, so its declared checks run on
      // the thread copy whatever the merge stage names (ADR 0066). One switched off since has no
      // run there, which fails the slice.
      const declared = !!this.sliceRecord(task.id, plan, id)?.doneWhen.length;
      if (!merged.changed || !(declared || this.checksOn(merged.thread, 'merge'))) return true;
      effects.push(() => this.combine(task.id, id, declared));
      return false;
    }
    // A slice owns its builder and fixer edits. An edit made only during a review stays out.
    const writer = !slice.readOnly && (lane.step === 'build' || lane.step === 'fix');
    let tree: string;
    try {
      const root = this.host.projectPath(task);
      if (!root || !thread.base) throw Error('The project is no longer registered.');
      const version = recordStep({
        root,
        base: thread.base,
        folder: laneFolder(this.host.scratchDirectory(task.id), id),
        writer,
        syntax: writer,
      });
      tree = version.tree;
      if (writer && !version.paths && !this.keptFeaturePaths(task, thread, plan, id).length) {
        if (lane.step === 'build') return this.emptyBuild(task, thread, slice);
        throw new SliceSyntaxError('The repair left the slice with no file changes.');
      }
      if (lane.step === 'build') {
        const attempts = this.emptyBuilds.get(task.id);
        attempts?.delete(id);
        if (attempts?.size === 0) this.emptyBuilds.delete(task.id);
      }
    } catch (error) {
      const why =
        error instanceof Error ? error.message : 'The slice could not record its changes.';
      if (
        lane.step === 'fix' &&
        error instanceof SliceSyntaxError &&
        this.keepCheckedLane(task, thread, slice, turn, why)
      )
        return true;
      return this.failWrite(task, thread, id, why);
    }
    if (lane.step === 'build' || lane.step === 'fix') {
      // Only the controller's checks may verify a writer's new tree.
      const pending = this.verdicts(task.id, plan, id, null);
      if (writer && this.gated(thread, id)) {
        if (pending) this.put(task, thread, plan, { [id]: pending });
        const step = lane.step;
        effects.push(() => this.gate(task.id, id, turn.id, step, tree));
        return true;
      }
      // A slice that declared a check no gate runs now, as in Manual or with the check switched
      // off, can never merge, so it stops before its review and challenge (ADR 0066).
      if (pending?.doneWhen?.length) {
        this.put(task, thread, plan, { [id]: { ...pending, status: 'failed', lane: undefined } });
        // A switch to Manual is the person's own doing, so it posts no failure.
        const failed = thread.flightMode !== 'manual';
        this.stopAt(task, `at slice ${id}`, unmetCause(thread, id, pending.doneWhen), failed);
        return false;
      }
      // A crew with no reviewer gets a fix only from the gate. With the checks switched off
      // since, that fix merges.
      if (writer) {
        const problem = this.saveCheckedLane(task, thread, slice, tree);
        if (problem) return this.failWrite(task, thread, id, problem);
      }
      const fixes = lane.fixes + (lane.step === 'fix' ? 1 : 0);
      const onward = { ...this.onward(thread, slice, lane), fixes };
      this.put(task, thread, plan, { [id]: { ...pending, lane: { ...lane, ...onward } } });
      return true;
    }
    // A review or a challenge states its findings, and they go to the fixer while fixes remain.
    const findings = this.host.findings(this.host.reply(turn) ?? '');
    if (findings === null) {
      if (!this.countRetry(turn)) {
        this.put(task, thread, plan, next({ pending: true }));
        return true;
      }
      this.put(task, thread, plan, { [id]: { status: 'failed', lane: undefined } });
      this.halt(task, `the ${lane.step} of slice ${id} did not state its findings`, true, 'failed');
      return false;
    }
    const fix = findings > 0 && lane.fixes < this.policy(thread).fixLimit;
    if (lane.step === 'challenge') {
      this.put(task, thread, plan, next(fix ? { step: 'fix', pending: true } : merge));
      return true;
    }
    const rounds = lane.rounds + 1;
    this.put(
      task,
      thread,
      plan,
      next(
        fix
          ? { step: 'fix', pending: true, rounds }
          : { ...this.challengeOrMerge(thread, slice, lane), rounds },
      ),
    );
    return true;
  }

  /** The retry answers only with a number. Keep the first reply for the fixer. */
  private countRetry(turn: ChatTurn): ChatTurn | undefined {
    const previous = this.host
      .turns(turn.taskId)
      .findLast(
        (other) =>
          other.slice === turn.slice && other.sequence < turn.sequence && other.state === 'done',
      );
    return previous?.role === turn.role ? previous : undefined;
  }

  private findingText(turn: ChatTurn): string {
    return this.host.reply(this.countRetry(turn) ?? turn) ?? '';
  }

  private emptyBuild(task: Task, thread: ChatThread, slice: Slice): boolean {
    const id = slice.id;
    const tried = this.emptyBuilds.get(task.id) ?? new Set<number>();
    if (tried.has(id))
      return this.failWrite(
        task,
        thread,
        id,
        'The builder made no file changes in either attempt.',
      );
    tried.add(id);
    this.emptyBuilds.set(task.id, tried);
    this.host.line(task, `Slice ${id} made no file changes. The builder gets one fresh attempt.`);
    this.put(task, thread, thread.plan as ChatPlanState, {
      [id]: { lane: { ...(slice.lane as Lane), pending: true } },
    });
    return true;
  }

  private failWrite(task: Task, thread: ChatThread, id: number, why: string): false {
    this.put(task, thread, thread.plan as ChatPlanState, {
      [id]: { status: 'failed', lane: undefined },
    });
    this.halt(task, `slice ${id} could not finish. ${why.replace(/\.$/, '')}`, true, 'failed');
    return false;
  }

  private saveCheckedLane(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    tree: string,
  ): string | null {
    const root = this.host.projectPath(task);
    if (!root || !thread.base) return 'The project is no longer registered.';
    const folder = laneFolder(this.host.scratchDirectory(task.id), slice.id);
    try {
      const checkpoint =
        this.policy(thread).fixLimit > 0
          ? checkpointLane({ root, base: thread.base, folder, tree })
          : undefined;
      const checked = this.checkedLanes.get(task.id) ?? new Map<number, CheckedLane>();
      const prior = checked.get(slice.id);
      const record = this.sliceRecord(task.id, thread.plan as ChatPlanState, slice.id);
      checked.set(slice.id, {
        ...(checkpoint ? { checkpoint } : {}),
        base: thread.base,
        tree,
        declaredChecks: hashCanonical(this.declared(thread, slice.id)),
        doneWhen: record?.doneWhen ?? [],
      });
      this.checkedLanes.set(task.id, checked);
      if (prior?.checkpoint) rmSync(prior.checkpoint.copy, { recursive: true, force: true });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'The checked slice could not be saved.';
    }
  }

  private keepCheckedLane(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    turn: ChatTurn,
    why: string,
  ): boolean {
    const checked = this.checkedLanes.get(task.id)?.get(slice.id);
    if (!checked?.checkpoint || checked.base !== thread.base) return false;
    const plan = thread.plan as ChatPlanState;
    const record = this.sliceRecord(task.id, plan, slice.id);
    const declared = this.declared(thread, slice.id);
    if (
      (record?.doneWhen.length ?? 0) !== declared.length ||
      hashCanonical(declared) !== checked.declaredChecks ||
      checked.doneWhen.some(({ status }) => status !== 'passed') ||
      (declared.length > 0 && thread.flightMode === 'manual')
    )
      return false;
    if (record)
      this.host.putSliceRecord({
        ...record,
        doneWhen: checked.doneWhen,
        updatedAt: this.host.now(),
      });
    const lane = slice.lane as Lane;
    const build = lane.build ? this.host.turn(lane.build) : undefined;
    const review = this.host
      .turns(task.id)
      .findLast(
        (previous) =>
          previous.slice === slice.id &&
          (previous.role === 'reviewer' || previous.role === 'challenger') &&
          build &&
          previous.sequence > build.sequence &&
          previous.sequence < turn.sequence,
      );
    const quoted = oneLine(review ? this.findingText(review) : '').trim();
    const openFinding =
      `The fix was discarded. ${why}${quoted ? ` Finding still open: ${quoted}` : ''}`
        .slice(0, 400)
        .toWellFormed();
    this.host.line(task, `Slice ${slice.id} kept its last checked version. ${openFinding}`);
    this.put(task, thread, plan, {
      [slice.id]: {
        ...(record ? { doneWhen: checked.doneWhen } : {}),
        openFinding,
        lane: { ...lane, ...merge, fixes: lane.fixes + 1 },
      },
    });
    return true;
  }

  /** A Long run retry can recheck its own earlier merge on the current copy. */
  private keptFeaturePaths(
    task: Task,
    thread: ChatThread,
    plan: ChatPlanState,
    id: number,
  ): string[] {
    if (!this.host.feature?.(task.id)) return [];
    const retained = this.sliceRecord(task.id, plan, id)?.merged?.paths;
    if (!retained?.length) return [];
    const root = this.host.projectPath(task);
    if (!root || !thread.base) return [];
    const copy = listChanges(root, this.host.scratchDirectory(task.id), thread.base);
    const changed = new Set(copy.entries.filter(({ link }) => !link).map(({ path }) => path));
    return retained.filter((path) => changed.has(path));
  }

  /**
   * A Local slice whose work did not fit the window goes to the crew's builder member, once, when
   * the crew runs on its own and the policy keeps the Local fallback on. A slice a rule sent to a
   * named builder on Local goes there too. The slice starts over from a fresh copy, and no limit
   * moves it back to Local. True when it was handed on.
   */
  private handOn(
    task: Task,
    thread: ChatThread,
    plan: ChatPlanState,
    slice: Slice,
    turn: ChatTurn,
  ) {
    const policy = this.policy(thread);
    const member = policy.builders[0];
    const builder = member?.selection;
    if (
      !policy.localFallback ||
      slice.lane?.step !== 'build' ||
      !outgrewLocal(turn) ||
      thread.flightMode === 'manual' ||
      sentMessage(thread) ||
      !builder ||
      builder.family === 'local'
    )
      return false;
    const limits = this.limitsOf(task.id, slice.id);
    limits.passed.add('local');
    limits.open = null;
    const name = familyName[builder.family];
    this.put(task, thread, plan, {
      [slice.id]: {
        status: 'queued',
        turnId: null,
        lane: undefined,
        assignment: {
          family: builder.family,
          model: builder.model,
          reason: `Slice ${slice.id} (${slice.difficulty}) assigned to ${name}: it did not fit Local's context.`,
          ...(member.name === null ? {} : { builder: member.name }),
        },
      },
    });
    this.host.line(
      task,
      `Slice ${slice.id} did not fit on Local, so the builder on ${name} takes it. ${turn.failure?.message ?? ''}`.trim(),
    );
    return true;
  }

  /**
   * A slice's step ended on its provider's usage limit (ADR 0089). The step keeps its place in the
   * lane and opens again on the next provider, with the slice's copy as the limit left it. A usage
   * stop that covers the step is asked first, since a limit is past any stop: it pauses, stops or
   * hands off as the person set it. Without one the step moves only when Continue on another
   * provider is on and a provider can take it. False when the slice fails instead. A step a
   * schedule's limit kept back, a Long run feature (ADR 0065) and a turn on an API connection
   * (ADR 0056) never move.
   */
  private passOn(
    task: Task,
    thread: ChatThread,
    plan: ChatPlanState,
    slice: Slice,
    turn: ChatTurn,
  ): boolean {
    const held = turn.stopReason === 'held';
    if (turn.state !== 'failed' || !(held || turn.stopReason === 'limit')) return false;
    if (this.host.feature?.(task.id) || this.host.onApi?.(turn)) return false;
    if (!held && this.host.keptBack?.(turn.id)) return false;
    const lane = slice.lane as Lane;
    const id = slice.id;
    const { role, facts } = this.stepStop(thread, slice, lane);
    const { selection } = turn;
    const limits = this.limitsOf(task.id, id);
    limits.spent.add(this.modelKey(task.id, selection, role, id));
    limits.passed.add(selection.family);
    limits.open = {
      from: selection.family,
      held,
      paths: this.cutPaths(task, thread, slice),
      resolveStart: this.resolveStarts.get(turn.id) ?? limits.open?.resolveStart,
    };
    // A step CrewKite held back used no allowance, so no usage stop has a say.
    const over = held
      ? undefined
      : this.host.usageStop?.(task.id, selection, role, facts.builder, id, true);
    if (over) this.holdOnStop(task.id, over);
    else if (!thread.autoHandoff || !this.taker(task, thread, slice, selection.family))
      return false;
    // A resolve turn wrote the thread copy for the plan, so its edits are no outside change.
    if (lane.step === 'resolve') this.rebase(task, thread, plan, slice);
    this.put(task, thread, plan, { [id]: { lane: { ...lane, pending: true } } });
    return true;
  }

  private limitsOf(taskId: string, id: number): SliceLimits {
    const slices = this.limits.get(taskId) ?? new Map<number, SliceLimits>();
    this.limits.set(taskId, slices);
    const limits = slices.get(id) ?? { spent: new Set(), passed: new Set(), open: null };
    slices.set(id, limits);
    return limits;
  }

  /** A limit counts against one model on one sign-in. Another model there can have its own window. */
  private modelKey(taskId: string, selection: ChatModelSelection, role: ChatRole, id: number) {
    return `${this.host.routeOf(taskId, selection.family, role, id)} ${selection.model}`;
  }

  /** Whether this model ran out while it worked on slice `id` in this run of the plan. */
  private ranOut(taskId: string, selection: ChatModelSelection, role: ChatRole, id: number) {
    const spent = this.limits.get(taskId)?.get(id)?.spent;
    return !!spent?.has(this.modelKey(taskId, selection, role, id));
  }

  /** The files an unfinished build or fix changed in the slice's copy, or none when it cannot be read. */
  private cutPaths(task: Task, thread: ChatThread, slice: Slice): string[] {
    const root = this.host.projectPath(task);
    const step = slice.lane?.step;
    if (slice.readOnly || (step !== 'build' && step !== 'fix') || !root || !thread.base) return [];
    try {
      const folder = laneFolder(this.host.scratchDirectory(task.id), slice.id);
      return unrecordedPaths({ root, base: thread.base, folder });
    } catch {
      return [];
    }
  }

  /**
   * The provider that takes a slice's pending step off `from`, or null: the one automatic handoff
   * would pick, in the thread's handoff order and inside the lane's account set. It passes over
   * each provider the slice ran out on, each one the person's message rules out, each one a usage
   * stop holds for the step's member, and Local for a build its window cannot hold.
   */
  private taker(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    from: ChatFamily,
  ): ChatModelSelection | null {
    const plan = thread.plan as ChatPlanState;
    const lane = slice.lane as Lane;
    const { role, facts } = this.stepStop(thread, slice, lane);
    const asked = this.host.turn(plan.orchestratorTurnId);
    const except = new Set<ChatFamily>([
      ...(this.limits.get(task.id)?.get(slice.id)?.passed ?? []),
      ...ruledOut((asked && this.host.message(asked)) ?? ''),
    ]);
    for (;;) {
      const next = this.host.nextFamily?.(task.id, from, role, facts, [...except]) ?? null;
      if (!next || except.has(next.family)) return null;
      const outgrown =
        next.family === 'local' &&
        lane.step === 'build' &&
        !this.fitsLocal(task, plan, slice.id, next.model);
      if (!outgrown && this.heldWhy(task.id, next.family, role, facts) === undefined) return next;
      except.add(next.family);
    }
  }

  /** Whether a Local model's window holds the files slice `id` names, as its build would read them. */
  private fitsLocal(task: Task, plan: ChatPlanState, id: number, model: string): boolean {
    const brief = this.source(task.id, plan)?.slices.find((row) => row.id === id);
    const context = this.host.localContext(model);
    if (!brief || context === null) return false;
    const threadScratch = this.host.scratchDirectory(task.id);
    const resumes = !!this.limits.get(task.id)?.get(id)?.open?.paths.length;
    const copy = resumes ? laneCopy(laneFolder(threadScratch, id)) : threadScratch;
    const sizes = scopedFileSizes(copy, brief);
    if (!sizes || 'range' in sizes) return false;
    const files = brief.fileRanges?.length
      ? sizes.files
      : resolveLocalSliceScope(copy, brief, context)?.files;
    return !!files && this.host.localSliceFits(files, context, false);
  }

  /**
   * Move the plan as far as it goes now: merge finished slices in plan order, open every lane
   * step whose family is free, start every ready slice, and close the plan after the last one. A
   * merge that changed the thread copy starts its checks, and nothing else merges and the plan
   * does not close until they end.
   */
  private pump(task: Task, effects: Effects) {
    let thread = this.host.thread(task.id);
    // After the last slice the crew chain moves the plan on.
    if (thread.plan?.phase !== 'running' || this.closing.has(task.id)) return;
    // A message from the person waits in the queue while the plan runs, like any other message,
    // and starts once the plan has ended.
    const done = new Set(thread.plan.slices.filter((s) => s.status === 'done').map((s) => s.id));
    const homeless = thread.plan.slices.find(
      (s) => s.status === 'queued' && !s.assignment && s.depends.every((dep) => done.has(dep)),
    );
    if (homeless) return this.halt(task, this.homeless(task, thread, homeless), true, 'failed');
    let checking = this.combining.has(task.id);
    if (!checking)
      for (const id of order(thread.plan)) {
        const slice = find(thread.plan, id) as Slice;
        if (slice.status === 'done') continue;
        if (slice.status !== 'running' || slice.lane?.step !== 'merge') break;
        const merged = this.merge(task, thread, slice);
        thread = merged.thread;
        if (thread.plan?.phase !== 'running') return;
        if (find(thread.plan, id)?.status !== 'done') break;
        if (merged.changed && this.checksOn(thread, 'merge')) {
          checking = true;
          effects.push(() => this.combine(task.id, id));
          break;
        }
      }
    for (const slice of thread.plan.slices) {
      if (!slice.lane?.pending) continue;
      const selection = this.laneSelection(task.id, thread, slice, slice.lane.step);
      if (!selection) {
        this.halt(
          task,
          `slice ${slice.id} has no ${slice.lane.step === 'resolve' ? 'orchestrator' : 'model'} to run on`,
          true,
          'failed',
        );
        return;
      }
      const { role } = this.stepStop(thread, slice, slice.lane);
      // A model that ran out on this slice passes the step on, so its provider need not be free.
      if (
        !this.ranOut(task.id, selection, role, slice.id) &&
        this.host.familyBusy(task.id, selection.family, role, slice.id)
      )
        continue;
      thread = this.openStep(task, thread, slice, selection, effects);
      if (thread.plan?.phase !== 'running') return;
    }
    // Each slice runs in its own copy, so two builders on different families build at once. Two
    // on one family take turns: one turn runs per family across the app, so the second slice
    // waits for the family to free.
    const buildRole = (slice: Slice) => (slice.readOnly ? 'ask' : 'assistant');
    const routeOf = (slice: Slice) =>
      slice.assignment
        ? this.host.routeOf(task.id, slice.assignment.family, buildRole(slice), slice.id)
        : undefined;
    const busy = new Set(
      thread.plan.slices.flatMap((slice) => {
        const route = routeOf(slice);
        return slice.assignment &&
          route !== undefined &&
          this.host.familyBusy(task.id, slice.assignment.family, buildRole(slice), slice.id)
          ? [route]
          : [];
      }),
    );
    for (const slice of this.stopDrained.has(task.id)
      ? []
      : readySlices(thread.plan, busy, routeOf, (slice) => this.waitsForFiles(task, slice))) {
      thread = this.startSlice(task, thread, slice, effects);
      if (thread.plan?.phase !== 'running') return;
    }
    const plan = thread.plan;
    if (checking) return;
    if (ended(plan)) return this.close(task, thread, plan, effects);
    const moving = plan.slices.some(
      (slice) =>
        !this.stopWaits(task.id, thread, slice) &&
        (slice.status === 'running' ||
          (slice.status === 'blocked' && slice.lane) ||
          (slice.status === 'queued' &&
            slice.depends.every((dep) => find(plan, dep)?.status === 'done'))),
    );
    if (moving) return;
    const left = plan.slices.filter((slice) => slice.status !== 'done').length;
    if (this.stopEnd(task, left)) return;
    this.halt(task, `${plural(left, 'slice has', 'slices have')} not run`);
    const text = `Plan paused: ${plural(left, 'slice has', 'slices have')} not run. Run ${left === 1 ? 'it' : 'them'} from the plan card.`;
    this.host.line(task, text);
    this.ended(task, 'paused', text);
  }

  /** The files a slice's brief names, or those of every slice that writes. Null when one names none. */
  names(taskId: string, id?: number): string[] | null {
    const { plan } = this.host.thread(taskId);
    const parts = plan && this.source(taskId, plan)?.slices;
    const writes = parts?.filter((part) => !part.readOnly && (id ?? part.id) === part.id);
    return writes?.length && writes.every(({ files }) => files.length)
      ? writes.flatMap(({ files }) => files)
      : null;
  }

  /**
   * Whether another change of the project holds a file this slice would write. The slice stays
   * queued, and the thread hears once which change it waits for. `wake` looks again when one ends.
   */
  private waitsForFiles(task: Task, slice: Slice): boolean {
    const key = `${task.id}:${slice.id}`;
    const held = slice.readOnly
      ? null
      : this.host.filesHeld?.(task.id, this.names(task.id, slice.id));
    if (!held) {
      this.waitsFor.delete(key);
      return false;
    }
    if (this.waitsFor.get(key) !== held.taskId) {
      this.waitsFor.set(key, held.taskId);
      this.host.line(task, `Slice ${slice.id} waits. ${waitLine(held)}`);
    }
    return true;
  }

  /**
   * Why a slice with no assignment stops the plan. A crew member whose assigned API connection is
   * out of budget holds it (ADR 0076). That is read from the budget as it stands, so the line
   * names the budget after a restart too. It reads every builder and the fixer, which can be more
   * members than the slice's ranked order, so a slice that a rule routed elsewhere can name a
   * budget that was not the reason it was held.
   */
  private homeless(task: Task, thread: ChatThread, slice: Slice): string {
    const { builders, fixer } = this.policy(thread);
    const role: SliceRole = slice.readOnly ? 'ask' : 'assistant';
    for (const { family } of [
      ...builders.map((value) => value.selection),
      ...(fixer ? [fixer] : []),
    ]) {
      const refusal = this.host.assigned?.(task.id, family, role)?.refusal;
      if (!refusal) continue;
      this.host.budgetSpent?.(task.id, `${budgetOut(family, refusal)}.`);
      return budgetHeld(slice.id, family, refusal);
    }
    return `slice ${slice.id} has no family to run on`;
  }

  /** Open a slice's builder turn in its own scratch copy. */
  private startSlice(task: Task, thread: ChatThread, slice: Slice, effects: Effects): ChatThread {
    const plan = thread.plan as ChatPlanState;
    if (!slice.assignment) {
      this.put(task, thread, plan, { [slice.id]: { status: 'failed' } });
      this.halt(task, this.homeless(task, thread, slice), true, 'failed');
      return this.host.thread(task.id);
    }
    this.checkedLanes.get(task.id)?.delete(slice.id);
    const lane: Lane = { step: 'build', pending: true, rounds: 0, fixes: 0, build: null };
    const saved = this.put(task, thread, plan, { [slice.id]: { status: 'running', lane } });
    // A Retry keeps the effort the person picked with the model.
    const key = `${task.id}:${slice.id}`;
    const chosen = this.retried.get(key);
    this.retried.delete(key);
    const selection =
      chosen && chosen.family === slice.assignment.family && chosen.model === slice.assignment.model
        ? chosen
        : this.selection(task.id, saved, slice.assignment);
    return this.openStep(task, saved, { ...slice, status: 'running', lane }, selection, effects);
  }

  /** The role a lane's step runs as, and what picks its usage stop beside the role. */
  private stepStop(
    thread: ChatThread,
    slice: Slice,
    lane: Lane,
  ): { role: ChatRole; facts: StopFacts } {
    // A read-only slice runs as an ask, the read-only role every adapter enforces. The resolve
    // turn writes the thread copy, so it runs as a fixer on the orchestrator's model.
    const role =
      lane.step === 'build'
        ? slice.readOnly
          ? 'ask'
          : 'assistant'
        : lane.step === 'review'
          ? 'reviewer'
          : lane.step === 'challenge'
            ? 'challenger'
            : 'fixer';
    // The slice's builder runs its build, and its fixes when the crew's fixer does not.
    const builder =
      lane.step === 'build' || (lane.step === 'fix' && !this.fixerFixes(thread))
        ? slice.assignment?.builder
        : undefined;
    return { role, facts: { slice: slice.id, ...(builder === undefined ? {} : { builder }) } };
  }

  /** Open the turn of a lane's pending step. */
  private openStep(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    chosen: ChatModelSelection,
    effects: Effects,
  ): ChatThread {
    const lane = slice.lane as Lane;
    const { role, facts } = this.stepStop(thread, slice, lane);
    const selection = this.opensOn(task, thread, slice, chosen);
    if (!selection) return this.host.thread(task.id);
    const plan = thread.plan as ChatPlanState;
    const id = slice.id;
    const source = this.source(task.id, plan);
    const brief = source?.slices.find((value) => value.id === id);
    const evidence =
      selection.family === 'local'
        ? localEvidenceBytes(this.host.localContext(selection.model) ?? 4096)
        : undefined;
    // What a limit cut short in this step, if one did, and the turn the step works from. A turn a
    // limit ended or a usage stop kept back left no reply, so it is never that turn.
    const cut = this.limits.get(task.id)?.get(id)?.open;
    const last = this.host
      .turns(task.id)
      .findLast((turn) => turn.slice === id && turn.state === 'done');
    let checked: ChecksOutcome | undefined;
    let text: string;
    if (lane.step === 'build') {
      if (!source || !brief || !slice.assignment) {
        this.put(task, thread, plan, { [id]: { status: 'failed', lane: undefined } });
        this.halt(task, `the orchestrator's reply for slice ${id} is gone`, true, 'failed');
        return this.host.thread(task.id);
      }
      // Local gets the compact brief, since its window has to hold the files as well.
      const report = !!this.host.reportThread?.(task.id);
      text =
        evidence !== undefined
          ? localSliceBrief(source, brief, report)
          : sliceBrief(source, brief, slice.assignment.reason, report);
      if (cut?.paths.length) text = `${resumedBrief(cut.paths)}\n\n${text}`;
      else if (this.emptyBuilds.get(task.id)?.has(id))
        text = `The last attempt left no file changes. Make the required edits in this fresh copy.\n\n${text}`;
    } else if (lane.step === 'review' || lane.step === 'challenge') {
      text =
        last?.role === role
          ? retryFindings(this.host.reply(last) ?? '')
          : lane.step === 'review'
            ? this.host.reviewBrief
            : this.host.challengeBrief;
    } else if (lane.step === 'fix') {
      // A fix the slice's gate sent works from the checks' output. One a review or a challenge
      // sent works from that reply.
      checked = slice.turnId ? this.briefs.get(slice.turnId) : undefined;
      text =
        (evidence !== undefined && checked?.failures
          ? checkFixBrief(checked.failures, evidence)
          : checked?.brief) ??
        fixerBrief(
          last ? this.findingText(last) : '',
          last?.role === 'challenger' ? 'challenge' : 'review',
          evidence,
        );
      if (cut?.paths.length) text = `${resumedBrief(cut.paths)}\n\n${text}`;
    } else {
      text = resolveBrief({
        slice,
        brief: brief?.brief ?? null,
        folder: laneFolder(this.host.scratchDirectory(task.id), id),
        conflicts: slice.conflicts ?? [],
        checkpoint: slice.openFinding
          ? this.checkedLanes.get(task.id)?.get(id)?.checkpoint
          : undefined,
      });
      if (cut) text = `${resumedResolveBrief}\n\n${text}`;
    }
    if (
      evidence !== undefined &&
      source &&
      brief &&
      lane.step !== 'build' &&
      lane.step !== 'resolve'
    ) {
      text = `${text}\n\n${localSliceReviewContext(source, brief, plan, Math.floor(evidence / 3))}`;
    }
    const sameFamily =
      (lane.step === 'review' || lane.step === 'challenge') &&
      !text.startsWith('Return only the missing') &&
      lane.build &&
      this.host.turn(lane.build)?.selection.family === selection.family;
    const started = this.host.beginLane(
      task,
      thread,
      {
        text,
        role,
        selection,
        attachments: [],
        files: [],
        slice: id,
        ...(facts.builder === undefined ? {} : { builder: facts.builder }),
        ...(lane.step === 'resolve' ? { step: 'resolve' as const } : {}),
      },
      effects,
      lane.step === 'build'
        ? `Slice ${id} started on ${familyName[selection.family]} (${selection.model}).`
        : sameFamily
          ? `Slice ${id} ${role}: same family, process independence only.`
          : undefined,
    );
    const after = this.host.thread(task.id);
    if (typeof started !== 'string') {
      const status = lane.step === 'resolve' ? 'blocked' : 'failed';
      this.put(task, after, plan, { [id]: { status, lane: undefined } });
      this.halt(
        task,
        `slice ${id} could not start.${started.next ? ` ${started.next}` : ''}`.replace(/\.$/, ''),
        true,
        'failed',
      );
      return this.host.thread(task.id);
    }
    // A fix keeps the checks' output it works from until it is done, so a fix that ends on a limit
    // passes the same output on.
    if (slice.turnId) this.briefs.delete(slice.turnId);
    if (checked) this.briefs.set(started, checked);
    const build = lane.step === 'build' ? started : lane.build;
    const saved = this.put(task, after, after.plan as ChatPlanState, {
      [id]: { turnId: started, lane: { ...lane, pending: false, build } },
    });
    this.observe(task, {
      kind: 'step-started',
      slice: id,
      step: lane.step,
      anchorTurnId: build ?? started,
      role: LANE_ROLE[lane.step],
      ...stepTurn(this.host.turn(started) ?? { id: started, selection }),
    });
    return saved;
  }

  /**
   * Replay a finished slice onto the thread copy. A conflict blocks it for the orchestrator, or,
   * while the plan stops, for the card to run again, and a blocked slice writes nothing until
   * its resolve turn ends done. `resolved` replays after that turn. `changed` says the thread copy
   * holds something new, which its checks then read.
   */
  private merge(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    stopping = false,
    resolved = false,
  ): { thread: ChatThread; changed: boolean } {
    const plan = thread.plan as ChatPlanState;
    const lane = slice.lane as Lane;
    const id = slice.id;
    const root = this.host.projectPath(task);
    const folder = laneFolder(this.host.scratchDirectory(task.id), id);
    const anchor = lane.build ?? slice.turnId;
    // A merge runs no turn, so it opens and ends in this one call.
    const step = (outcome?: 'done' | 'failed') => {
      if (!anchor) return;
      const merged = { slice: id, step: 'merge', anchorTurnId: anchor, ...NO_TURN } as const;
      this.observe(
        task,
        outcome
          ? { kind: 'step-ended', ...merged, ...NO_RECORD, outcome }
          : { kind: 'step-started', ...merged },
      );
    };
    step();
    // A slice merges only on its record (ADR 0066): every declared check passed on its final state,
    // and the thread stands where the plan left it. A resolve turn wrote the thread copy for the
    // plan, so that replay is checked by the checks after it.
    const record = slice.readOnly || resolved ? undefined : this.sliceRecord(task.id, plan, id);
    const unmet = record?.doneWhen.filter((check) => check.status !== 'passed') ?? [];
    const refuse = (cause: string, replan?: string) => {
      step('failed');
      return this.refuse(task, thread, id, cause, stopping, replan);
    };
    if (unmet.length) return refuse(unmetCause(thread, id, unmet));
    if (record && thread.base && record.base.commit !== thread.base)
      return refuse(
        ...moved(
          id,
          `the thread's base moved from ${short(record.base.commit)} to ${short(thread.base)} outside the plan`,
        ),
      );
    let replay: Replay;
    let kept: string[] = [];
    try {
      if (!root || !thread.base) throw Error('The project is no longer registered.');
      const resolveStart = resolved && slice.turnId ? this.resolveStarts.get(slice.turnId) : null;
      if (resolveStart && resolveStart.base !== thread.base)
        return refuse(...moved(id, 'the thread base changed during the resolve turn'));
      const checked = this.checkedLanes.get(task.id)?.get(id);
      const checkpoint = slice.openFinding ? checked?.checkpoint : undefined;
      if ((slice.openFinding && !checkpoint) || (record?.doneWhen.length && !checked))
        return refuse(
          'its last checked version is no longer available. Run it again from the plan card',
        );
      kept = this.keptFeaturePaths(task, thread, plan, id);
      replay = slice.readOnly
        ? {
            applied: [],
            conflicts: [],
            dropped: [],
            skipped: [],
            paths: [],
            stale: false,
            tree: '',
          }
        : replayLane({
            root,
            base: thread.base,
            threadScratch: this.host.scratchDirectory(task.id),
            folder,
            resolved,
            ...(resolveStart ? { resolveStart: resolveStart.files } : {}),
            ...(record ? { expected: record.base.tree } : {}),
            ...(checkpoint ? { checkpoint } : {}),
            ...(checked?.doneWhen.length ? { expectedLane: checked.tree } : {}),
          });
    } catch (error) {
      if (resolved) this.rebase(task, thread, plan, slice);
      const failed = this.put(task, thread, plan, { [id]: { status: 'failed', lane: undefined } });
      step('failed');
      const why = error instanceof Error ? ` ${error.message}` : '';
      if (stopping) return { thread: failed, changed: false };
      this.halt(task, `slice ${id} could not merge.${why}`.replace(/\.$/, ''), true, 'failed');
      return { thread: this.host.thread(task.id), changed: false };
    }
    if (replay.stale) return refuse(...moved(id, 'the thread copy changed outside the plan'));
    const { applied, conflicts, dropped, skipped } = replay;
    if (!conflicts.length) {
      if (!slice.readOnly && !replay.paths.length && !kept.length)
        return refuse(
          resolved
            ? 'the resolve turn left no file changes. Run it again from the plan card'
            : 'the slice has no file changes. Run it again from the plan card',
        );
      const card =
        slice.readOnly || !thread.base
          ? null
          : this.merged(
              task.id,
              plan,
              id,
              { commit: thread.base, tree: replay.tree },
              replay.paths.length ? replay.paths : kept,
              resolved,
            );
      const saved = this.put(task, thread, plan, {
        [id]: {
          status: 'done',
          turnId: lane.build,
          lane: undefined,
          conflicts: undefined,
          ...card,
        },
      });
      step('done');
      const checked = this.checkedLanes.get(task.id);
      checked?.delete(id);
      if (checked?.size === 0) this.checkedLanes.delete(task.id);
      const named = (paths: readonly string[]) =>
        `${listedConflicts(paths).join(', ')}${paths.length > listedConflicts(paths).length ? ' and more' : ''}`;
      const left = [
        dropped.length
          ? ` Left out ${plural(dropped.length, 'path', 'paths')} the review chain changed outside the slice's own changes: ${named(dropped)}.`
          : '',
        skipped.length
          ? ` Left out ${plural(skipped.length, 'path', 'paths')} the replay could not write safely in the thread copy: ${named(skipped)}.`
          : '',
      ].join('');
      this.host.line(
        task,
        slice.readOnly
          ? `Slice ${id} finished. No files changed.`
          : resolved
            ? `Slice ${id} finished: the orchestrator merged it in the thread copy.${left}`
            : `Slice ${id} finished: ${plural(applied.length, 'file', 'files')} merged.${left}`,
      );
      return { thread: saved, changed: applied.length > 0 || kept.length > 0 || resolved };
    }
    const saved = this.put(task, thread, plan, {
      [id]: {
        status: 'blocked',
        conflicts: listedConflicts(conflicts),
        lane: stopping ? undefined : { ...lane, step: 'resolve', pending: true },
      },
    });
    // A conflict leaves the merge undone. The resolve step, when it runs, merges again.
    step('failed');
    const named = listedConflicts(conflicts).join(', ');
    const more = conflicts.length > listedConflicts(conflicts).length ? ' and more' : '';
    this.host.line(
      task,
      `Slice ${id} blocked: ${plural(conflicts.length, 'file conflicts', 'files conflict')} with the thread copy: ${named}${more}. ${stopping ? 'Run it again from the plan card.' : 'The orchestrator gets one turn to resolve it.'}`,
    );
    return { thread: saved, changed: false };
  }

  /**
   * Refuse a slice's merge (ADR 0066). Nothing of it reaches the thread copy, and it shows failed,
   * where Retry runs it again. `replan` is the card's reason when the base moved. A refusal while
   * the plan stops writes its own line; otherwise the stop's line says it.
   */
  private refuse(
    task: Task,
    thread: ChatThread,
    id: number,
    cause: string,
    stopping: boolean,
    replan?: string,
  ): { thread: ChatThread; changed: boolean } {
    const failed = this.put(task, thread, thread.plan as ChatPlanState, {
      [id]: { status: 'failed', lane: undefined, ...(replan ? { replan } : {}) },
    });
    if (stopping) {
      this.host.line(task, `Slice ${id} did not merge: ${cause}.`);
      return { thread: failed, changed: false };
    }
    this.halt(task, `slice ${id} did not merge: ${cause}`, true, 'failed');
    return { thread: this.host.thread(task.id), changed: false };
  }

  /**
   * After slice `id` merged, the copy as that merge left it is what every slice of the plan that
   * is not done stands on, the merged slice too, since the change is the plan's own (ADR 0066).
   * The slice's record keeps where its declared checks stand on what merged and the paths it
   * changed. After a resolve turn that is what the orchestrator merged, so no declared check has
   * run on it yet. Returns the card change for the slice, or null when it has no record.
   */
  private merged(
    taskId: string,
    plan: ChatPlanState,
    id: number,
    base: ChatPlanSliceRecord['base'],
    paths: string[],
    resolved: boolean,
  ): Partial<Slice> | null {
    const updatedAt = this.host.now();
    let own: ChatPlanSliceRecord | null = null;
    for (const record of this.host.sliceRecords(taskId, plan.orchestratorTurnId)) {
      if (record.sliceId === id) {
        // Long run must recover as unverified if the controller quits before its merged gate.
        const needsMergedGate = resolved || !!this.host.feature?.(taskId);
        const doneWhen = needsMergedGate ? pending(record) : record.doneWhen;
        own = { ...record, doneWhen, base, merged: { doneWhen, paths }, updatedAt };
        this.host.putSliceRecord(own);
      } else if (find(plan, record.sliceId)?.status !== 'done')
        this.host.putSliceRecord({ ...record, base, updatedAt });
    }
    return own && { doneWhen: own.doneWhen };
  }

  /**
   * Where each check slice `id` declared stands on its latest state: pending with no runs yet, or
   * as the controller's own runs on that state ended. A declared check missing from the runs did
   * not run. `onMerged` marks runs on what the slice merged, the only ones Accept reads. Returns
   * the card change, or null when the slice declared nothing.
   */
  private verdicts(
    taskId: string,
    plan: ChatPlanState,
    id: number,
    runs: readonly ChatCheckRun[] | null,
    onMerged = false,
  ): Partial<Slice> | null {
    const record = this.sliceRecord(taskId, plan, id);
    if (!record?.doneWhen.length) return null;
    const doneWhen = runs
      ? record.doneWhen.map((check) => {
          const run = runs.findLast((value) => value.checkId === check.checkId);
          const status = !run ? 'not-run' : run.status === 'passed' ? 'passed' : 'failed';
          return { ...check, status } as const;
        })
      : pending(record);
    const merged = onMerged && record.merged ? { ...record.merged, doneWhen } : record.merged;
    this.host.putSliceRecord({ ...record, doneWhen, merged, updatedAt: this.host.now() });
    return { doneWhen };
  }

  /**
   * The checks after a clean merge ran on what merged. Each declared check among them stands on
   * the slice's merged work as it ended there, so one that fails holds Accept (ADR 0066).
   */
  private checkedMerge(
    taskId: string,
    plan: ChatPlanState,
    id: number,
    runs: readonly ChatCheckRun[],
  ) {
    const record = this.sliceRecord(taskId, plan, id);
    if (!record?.merged) return;
    const doneWhen = record.merged.doneWhen.map((check) => {
      const run = runs.findLast((value) => value.checkId === check.checkId);
      return run ? { ...check, status: run.status === 'passed' ? 'passed' : 'failed' } : check;
    }) as DoneWhen;
    const merged = { ...record.merged, doneWhen };
    this.host.putSliceRecord({ ...record, merged, updatedAt: this.host.now() });
  }

  /**
   * Every slice of `plan` that is not done stands on the thread copy as it is now. `resolving` is
   * the slice whose resolve turn ended without done. When the copy moved from that slice's record,
   * the turn wrote part of the slice into it, so the record keeps that as merged with no declared
   * check passed. Accept then refuses until a Run of the slice merges (ADR 0066).
   */
  private rebase(task: Task, thread: ChatThread, plan: ChatPlanState, resolving?: Slice) {
    const root = this.host.projectPath(task);
    if (!root || !thread.base) return;
    let tree: string;
    try {
      tree = copyTree(root, thread.base, this.host.scratchDirectory(task.id));
    } catch {
      // The next merge reads the copy again and refuses on what it finds.
      return;
    }
    const base = { commit: thread.base, tree };
    for (const record of this.host.sliceRecords(task.id, plan.orchestratorTurnId)) {
      if (find(plan, record.sliceId)?.status === 'done') continue;
      const wrote = record.sliceId === resolving?.id && record.base.tree !== tree;
      const merged = wrote
        ? {
            doneWhen: pending(record),
            paths: resolving.conflicts ?? [],
            resolveOnly: true as const,
          }
        : record.merged;
      this.host.putSliceRecord({ ...record, base, merged, updatedAt: this.host.now() });
    }
  }

  /** The record of a writing slice of `plan`, from when the plan ran. */
  private sliceRecord(taskId: string, plan: ChatPlanState, id: number) {
    return this.host
      .sliceRecords(taskId, plan.orchestratorTurnId)
      .find((record) => record.sliceId === id);
  }

  /** The enabled checks slice `id` of the thread's plan declared, from its record. */
  private declared(thread: ChatThread, id: number): ChatCheck[] {
    const record = thread.plan && this.sliceRecord(thread.taskId, thread.plan, id);
    const named = new Set(record?.doneWhen.map((check) => check.checkId));
    return enabledChecks(thread).filter((check) => named.has(check.id));
  }

  /**
   * A stage with slice `id`'s declared checks in it, whatever the recipe's stage names, since the
   * slice merges only once each of them passed (ADR 0066).
   */
  private withDeclared(thread: ChatThread, stage: CheckStage, id: number): CheckStage {
    return withDeclaredChecks(
      stage,
      this.declared(thread, id).map((check) => check.command),
    );
  }

  /** Whether a writing turn of slice `id` runs its gate: outside Manual, with a check to run. */
  private gated(thread: ChatThread, id: number): boolean {
    const stage = this.withDeclared(thread, this.checkStage(thread, 'slice'), id);
    return thread.flightMode !== 'manual' && stageChecks(thread, stage).length > 0;
  }

  /**
   * Why Accept refuses the thread's plan work, or null (ADR 0066): a slice of any of the thread's
   * plans merged work whose declared checks did not pass on what merged, and the thread copy still
   * changes a path that slice changed. Only the controller's records count. A plan from before the
   * rule has none and refuses nothing.
   */
  unverified(task: Task, thread: ChatThread): string | null {
    const [held] = this.heldMerges(task, thread);
    if (!held) return null;
    const { record, left } = held;
    const n = record.sliceId;
    const unmet = (record.merged?.doneWhen ?? []).filter((check) => check.status !== 'passed');
    const files = `${left.slice(0, 3).join(', ')}${left.length > 3 ? ` and ${left.length - 3} more` : ''}`;
    const current = record.orchestratorTurnId === thread.plan?.orchestratorTurnId;
    if (record.merged?.resolveOnly) {
      const one = left.length === 1;
      const wrote = `wrote ${files} into the thread copy, and its done-when ${unmet.length === 1 ? 'check' : 'checks'} did not run on ${one ? 'it' : 'them'}.`;
      const discard = one ? 'that file' : 'those files';
      return current
        ? `Slice ${n}'s resolve turn ${wrote} Run slice ${n} again, or discard ${discard}.`
        : `A resolve turn of slice ${n} of an earlier plan ${wrote} Discard ${discard}.`;
    }
    // A feature can stay unverified even after its checks ran, if the final copy could not be read.
    const problem = this.host.feature?.(task.id)
      ? `merged. The feature checks have not verified the merged files${
          unmet.some((check) => check.status === 'failed')
            ? `: ${unmet.map((check) => `${check.label} ${check.status === 'failed' ? 'failed' : 'unverified'}`).join(', ')}`
            : ''
        }`
      : `merged, and ${unmetWords(unmet)} on what merged`;
    return current
      ? `Slice ${n} ${problem}. Nothing was published. Run slice ${n} again from the plan card, or discard the files it changed: ${files}.`
      : `Slice ${n} of an earlier plan ${problem}. Nothing was published. Discard the files it changed: ${files}.`;
  }

  /**
   * The merges whose declared checks did not pass on what merged, each with the paths it changed
   * that the thread copy still changes. A merge whose paths all match the base again, as after a
   * discard, is settled: its record forgets it, so a later edit of those paths brings no refusal
   * back. A copy that cannot be read keeps every merge with all its paths, so Accept refuses on
   * the declared checks before it reads the copy. Call it inside the command's transaction.
   */
  heldMerges(task: Task, thread: ChatThread) {
    const unmet = this.host
      .sliceRecords(task.id)
      .filter((record) => record.merged?.doneWhen.some((check) => check.status !== 'passed'));
    const root = this.host.projectPath(task);
    if (!unmet.length || !root || !thread.base) return [];
    let changed: Set<string> | null = null;
    try {
      const listing = listChanges(root, this.host.scratchDirectory(task.id), thread.base);
      changed = new Set(listing.entries.map((entry) => entry.path));
    } catch {
      changed = null;
    }
    const held: { record: ChatPlanSliceRecord; left: string[] }[] = [];
    for (const record of unmet) {
      const paths = record.merged?.paths ?? [];
      const left = changed ? paths.filter((path) => changed.has(path)) : paths;
      if (left.length || !changed) held.push({ record, left });
      else this.host.putSliceRecord({ ...record, merged: null, updatedAt: this.host.now() });
    }
    return held;
  }

  /**
   * Why Run refuses in Manual (ADR 0066): Manual runs no checks after a turn, so a writing slice
   * that declared one could never merge. Run says so before any builder turn starts.
   */
  private uncheckedInManual(
    thread: ChatThread,
    plan: ChatPlanState,
    one: Slice | undefined,
  ): string | null {
    if (thread.flightMode !== 'manual') return null;
    const declares = plan.slices.find(
      (slice) =>
        slice.status !== 'done' &&
        (!one || slice.id === one.id) &&
        !slice.readOnly &&
        !!slice.doneWhen?.length,
    );
    return declares
      ? `Slice ${declares.id} declares checks that must pass before it merges, and Manual runs no checks after a turn. Switch the flight mode to Balanced or Glide, then run it.`
      : null;
  }

  /**
   * Record each writing slice a Run queues (ADR 0066): the checks it declared and the base it
   * stands on. Run plan keeps a slice's recorded base, so a change outside the plan since then is
   * caught at its merge. Run on one slice and Retry are the person's word to run on the copy as it
   * stands, so `again` records the base again. A slice written before the rule has no list and no
   * record, so it runs as plans did then. Returns why the copy could not be read, or null.
   */
  private recordRun(
    task: Task,
    thread: ChatThread,
    plan: ChatPlanState,
    changes: Record<number, Partial<Slice>>,
    again: boolean,
  ): string | null {
    const records = new Map(
      this.host
        .sliceRecords(task.id, plan.orchestratorTurnId)
        .map((record) => [record.sliceId, record]),
    );
    const fresh = plan.slices.filter(
      (slice) =>
        !slice.readOnly &&
        slice.doneWhen !== undefined &&
        changes[slice.id]?.status === 'queued' &&
        (again || !records.has(slice.id)),
    );
    if (!fresh.length) return null;
    let base: ChatPlanSliceRecord['base'];
    try {
      const root = this.host.projectPath(task);
      if (!root || !thread.base) throw Error('The project is no longer registered.');
      const tree = copyTree(root, thread.base, this.host.scratchDirectory(task.id));
      base = { commit: thread.base, tree };
    } catch (error) {
      return `The thread copy could not be read. ${error instanceof Error ? error.message : ''}`.trim();
    }
    const labels = new Map(enabledChecks(thread).map((check) => [check.id, check.label]));
    const updatedAt = this.host.now();
    for (const slice of fresh) {
      const earlier = records.get(slice.id);
      this.host.putSliceRecord(
        earlier
          ? { ...earlier, base, updatedAt }
          : {
              taskId: task.id,
              orchestratorTurnId: plan.orchestratorTurnId,
              sliceId: slice.id,
              doneWhen: (slice.doneWhen ?? []).map(({ checkId, label }) => ({
                checkId,
                label: labels.get(checkId) ?? label,
                status: 'pending',
              })),
              base,
              merged: null,
              updatedAt,
            },
      );
    }
    return null;
  }

  /**
   * Why the plan cannot run on the checks switched on now (ADR 0066), as when a declared check was
   * switched off, or a check was switched on after a plan that declared none. A new plan fixes
   * it. The lists come from the card. A card stored before the rule has none and runs as it did
   * then, and Manual asks for none. A plan made in Manual names that switch as the cause.
   */
  private undeclared(thread: ChatThread, plan: ChatPlanState): string | null {
    const left = plan.slices.flatMap((slice) =>
      !slice.readOnly && slice.doneWhen && slice.status !== 'done'
        ? [{ ...slice, doneWhen: slice.doneWhen.map((check) => check.checkId) }]
        : [],
    );
    const on = new Set(enabledChecks(thread).map((check) => check.id));
    if (!doneWhenProblem(left, [...on], thread.flightMode !== 'manual')) return null;
    const off = left.find((slice) => slice.doneWhen.some((check) => !on.has(check)));
    if (off) {
      const names = (find(plan, off.id)?.doneWhen ?? [])
        .filter((check) => !on.has(check.checkId))
        .map((check) => check.label);
      return `Slice ${off.id} must pass ${names.join(', ')} before it merges, and that check is switched off now. Switch it on, or send the request again for a new plan.`;
    }
    const bare = left.find((slice) => !slice.doneWhen.length);
    if (!bare) return null;
    return plan.manual
      ? `Slice ${bare.id} was planned in Manual, so it names no check that must pass before it merges, and ${thread.flightMode === 'glide' ? 'Glide' : 'Balanced'} runs one after each turn. Switch back to Manual, or send the request again for a new plan.`
      : `Slice ${bare.id} names no check that must pass before it merges, and the project has checks switched on now. Send the request again for a new plan.`;
  }

  /**
   * A writing slice's card row lists the checks it declared, none passed yet. A new plan gives
   * every writing row a list, empty where Manual left it out, so only a card from before the rule
   * has a writing row without one.
   */
  private declaredRow(thread: ChatThread, plan: ChatPlan, row: Slice): Slice {
    if (row.readOnly) return row;
    const named = plan.slices.find((slice) => slice.id === row.id)?.doneWhen ?? [];
    const labels = new Map(enabledChecks(thread).map((check) => [check.id, check.label]));
    return {
      ...row,
      doneWhen: named.map((checkId) => ({
        checkId,
        label: labels.get(checkId) ?? checkId,
        status: 'pending',
      })),
    };
  }

  /**
   * Each merged slice keeps its original build turn, even after a fix or conflict resolution.
   * The last writing slice supplies the model and effort for the closing fix.
   */
  private close(task: Task, thread: ChatThread, plan: ChatPlanState, effects: Effects) {
    if (this.host.reportThread?.(task.id)) return this.challengeReport(task, thread, plan, effects);
    if (this.host.feature?.(task.id)) {
      const slice = plan.slices[0];
      if (slice) this.put(task, thread, plan, { [slice.id]: { status: 'failed' } });
      return this.stopAt(
        task,
        'at the feature gate',
        'the feature produced no verified change',
        true,
      );
    }
    const last = order(plan)
      .map((id) => find(plan, id))
      .findLast((slice) => slice && !slice.readOnly);
    if (thread.flightMode === 'manual' || !last) return this.finish(task, thread, plan);
    const builder = last.turnId ? this.host.turn(last.turnId) : undefined;
    if (!builder || !writesScratch(builder.role))
      return this.halt(task, `the builder turn for slice ${last.id} is gone`, true, 'failed');
    const policy = this.policy(thread);
    // Mark the chain only after commit so a rollback leaves the plan free to close.
    effects.push(() => {
      if (this.host.thread(task.id).plan?.phase === 'running') this.closing.add(task.id);
    });
    this.host.crewStep(
      task,
      thread,
      {
        builderTurnId: builder.id,
        step: 'review',
        reviewRounds: 0,
        fixes: 0,
        reason: null,
        closing: 'plan',
        skipChallenge: !policy.challenger || policy.challenge !== 'end',
      },
      effects,
    );
  }

  /**
   * A report run's slices are done. The challenger takes one read-only turn on every slice's
   * findings, the way the challenger of a change plan does after the last slice. Manual runs
   * nothing after a slice turn, and a report has nothing to show without the challenge.
   */
  private challengeReport(task: Task, thread: ChatThread, plan: ChatPlanState, effects: Effects) {
    if (thread.flightMode === 'manual')
      return this.halt(task, 'the thread is in manual mode', true);
    if (!this.policy(thread).challenger)
      return this.halt(task, 'the crew has no challenger', true, 'failed');
    // The chain moves the plan on from here, as after a change plan's last slice.
    effects.push(() => {
      if (this.host.thread(task.id).plan?.phase === 'running') this.closing.add(task.id);
    });
    this.host.crewStep(
      task,
      thread,
      {
        builderTurnId: plan.orchestratorTurnId,
        step: 'challenge',
        reviewRounds: 0,
        fixes: 0,
        reason: null,
      },
      effects,
      reportChallengeBrief(this.sliceReplies(plan)),
    );
  }

  /** The orchestrator takes one read-only turn and writes the report from what the slices found. */
  private report(task: Task, thread: ChatThread, plan: ChatPlanState, effects: Effects) {
    const orchestrator = this.policy(thread).orchestrator;
    if (!orchestrator) return this.halt(task, 'the crew has no orchestrator', true, 'failed');
    const challenge = this.host
      .turns(task.id)
      .findLast((turn) => turn.role === 'challenger' && turn.state === 'done');
    const started = this.host.begin(
      task,
      thread,
      {
        text: reportBrief(this.sliceReplies(plan), (challenge && this.host.reply(challenge)) ?? ''),
        role: 'orchestrator',
        selection: orchestrator,
        attachments: [],
        files: [],
        by: 'crewkite',
      },
      effects,
      true,
    );
    const turn = started.outcome === 'applied' ? this.host.turns(task.id).at(-1) : undefined;
    // No turn answers the message, so nothing after this reads as the report turn.
    if (turn?.role !== 'orchestrator')
      return this.halt(task, 'the report could not start', true, 'failed');
    const after = this.host.thread(task.id);
    const opened = { ...(after.plan as ChatPlanState), report: { messageId: turn.userMessageId } };
    this.host.putThread(task, { ...after, plan: opened });
    this.reportStep(task, plan, turn);
  }

  private reportStep(task: Task, plan: ChatPlanState, turn: ChatTurn) {
    this.observe(task, {
      kind: 'step-started',
      slice: null,
      step: 'report',
      anchorTurnId: plan.orchestratorTurnId,
      role: 'orchestrator',
      ...stepTurn(turn),
    });
  }

  /** What each slice's turn answered, in plan order. */
  private sliceReplies(plan: ChatPlanState) {
    return plan.slices.map((slice) => {
      const turn = slice.turnId ? this.host.turn(slice.turnId) : undefined;
      return { id: slice.id, title: slice.title, findings: (turn && this.host.reply(turn)) ?? '' };
    });
  }

  /**
   * The report turn settled. A done turn ends the plan finished, with the count its last line
   * states. A limit a handoff moved to another provider leaves the plan waiting for that rerun,
   * which settles the same way. A turn that failed, hit a limit with nowhere to go or was stopped
   * ends the plan the way the same turn ends a change plan's challenge.
   */
  private reported(task: Task, thread: ChatThread, turn: ChatTurn) {
    const plan = thread.plan;
    if (plan?.phase !== 'running') return;
    if (turn.state === 'done') return this.reportDone(task, thread, plan, turn);
    if (thread.activeTurnId) return;
    const stopped = turn.state === 'stopped';
    const limited = turn.stopReason
      ? turn.stopReason === 'limit'
      : turn.state === 'failed' && turn.failure?.kind === 'usage-limit';
    if (stopped && turn.stopCause !== 'client')
      return this.halt(task, 'you stopped the reply', true);
    this.halt(
      task,
      stopped
        ? 'the provider ended the turn'
        : limited
          ? (this.host.keptBack?.(turn.id)?.replace(/\.$/, '') ??
            `${familyName[turn.selection.family]} reached its usage limit`)
          : (heldLine(turn)?.replace(/\.$/, '') ?? 'the report failed'),
      true,
      limited && !stopped ? 'limit' : 'failed',
    );
  }

  /** The report is written. A copy that changed makes it no report. Otherwise the plan finishes. */
  private reportDone(task: Task, thread: ChatThread, plan: ChatPlanState, turn: ChatTurn) {
    this.closing.delete(task.id);
    this.recipes.delete(task.id);
    const changed = this.copyChanged(task, thread);
    if (changed !== false) {
      const text = changed
        ? 'Report stopped: the run changed files, and a report only reads.'
        : "Report stopped: the run's copy could not be compared, and a report only reads.";
      this.host.putThread(task, { ...thread, plan: { ...plan, phase: 'stopped' } });
      this.host.line(task, text);
      this.ended(task, 'failed', text);
      return this.host.notice('failed', task, text);
    }
    const reply = this.host.reply(turn) ?? '';
    const count = reportCount(reply);
    this.host.putThread(task, { ...thread, plan: { ...plan, phase: 'finished' } });
    const text =
      count === null && statedCount(reply) === 0
        ? 'Report finished. Its count says no finding stands, and it lists findings.'
        : count === null
          ? 'Report finished. It did not state how many findings stand.'
          : count === 0
            ? 'Report finished: no finding stands.'
            : `Report finished: ${count} ${count === 1 ? 'finding stands' : 'findings stand'}.`;
    this.host.line(task, text);
    this.ended(task, 'finished', text, count);
    this.host.notice('finished', task, text);
  }

  /**
   * Whether the thread's copy differs from its base, or null when it cannot be compared, which a
   * report cannot pass, since the copy may hold a change. A thread that never made its copy
   * changed nothing.
   */
  private copyChanged(task: Task, thread: ChatThread): boolean | null {
    if (!thread.scratchReady) return false;
    const root = this.host.projectPath(task);
    if (!root || !thread.base) return null;
    try {
      return listChanges(root, this.host.scratchDirectory(task.id), thread.base).files > 0;
    } catch {
      return null;
    }
  }

  /** Run one check event of a thread's plan once the ones before it have ended. */
  private queue(taskId: string, event: () => Promise<void>) {
    const tail: Promise<void> = (this.checking.get(taskId) ?? Promise.resolve())
      .then(event)
      // An event that throws leaves the card as it was, and the next one still runs.
      .catch(() => {})
      .then(() => {
        if (this.checking.get(taskId) === tail) this.checking.delete(taskId);
      });
    this.checking.set(taskId, tail);
  }

  /**
   * The gate after a slice's builder or fixer turn, in the slice's own copy. It waits behind the
   * plan's other checks and runs only while the slice still stands on that turn.
   */
  private gate(taskId: string, id: number, turnId: string, step: 'build' | 'fix', tree: string) {
    const current = () => {
      const plan = this.host.thread(taskId).plan;
      const slice = plan?.phase === 'running' ? find(plan, id) : undefined;
      const lane = slice?.lane;
      return slice?.turnId === turnId && lane?.step === step && !lane.pending ? slice : undefined;
    };
    const thread = this.host.thread(taskId);
    const stage = this.withDeclared(thread, this.checkStage(thread, 'slice'), id);
    this.queue(taskId, async () => {
      if (!current()) return;
      const copy = laneCopy(laneFolder(this.host.scratchDirectory(taskId), id));
      const result = await this.host.runLaneChecks(taskId, id, copy, stage).catch(() => null);
      this.work((effects) => {
        const task = this.host.task(taskId);
        const slice = current();
        if (task && slice) this.gateEnded(task, slice, step, tree, result, effects);
      });
      this.host.wakeQueues();
    });
  }

  /**
   * A slice's gate ended. A failure goes to the slice's fixer while fixes remain, with the checks'
   * output as its message. If a repair fails a declared check on its exact tree, keep the last
   * version that passed. A result that cannot stand keeps the slice from merging.
   */
  private gateEnded(
    task: Task,
    slice: Slice,
    step: 'build' | 'fix',
    tree: string,
    result: PlanChecks | null,
    effects: Effects,
  ) {
    const thread = this.host.thread(task.id);
    const plan = thread.plan as ChatPlanState;
    const lane = slice.lane as Lane;
    const id = slice.id;
    let verdict: Partial<Slice> | null = null;
    const fail = (cause: string) => {
      // A stop from the person leaves the slice not run, as a stopped turn does.
      const status = result?.outcome === 'stopped' ? 'not-run' : 'failed';
      this.put(task, thread, plan, { [id]: { status, lane: undefined, ...verdict } });
      this.stopAt(task, `at slice ${id}`, cause, !byPerson(result, thread));
    };
    const outcome = standing(result, thread);
    if (lane.build)
      this.observe(task, {
        kind: 'gate',
        slice: id,
        anchorTurnId: lane.build,
        trigger: 'after-write',
        result: gateResult(outcome),
      });
    if (typeof outcome === 'string') return fail(outcome);
    const ranHere = (run: ChatCheckRun) =>
      run.copy?.base === thread.base && run.copy?.tree === tree;
    if (outcome.runs.some((run) => run.status === 'passed' && !ranHere(run)))
      return fail(
        'the checks ran on a different slice tree. Run the slice again from the plan card',
      );
    // Only the controller's own runs on this state stand for the slice's declared checks.
    verdict = this.verdicts(task.id, plan, id, outcome.runs);
    const policy = this.policy(thread);
    const fixes = lane.fixes + (step === 'fix' ? 1 : 0);
    if (outcome.outcome === 'failed') {
      const failed = labels(outcome, 'failed');
      const writer = step === 'fix' && slice.turnId ? this.host.turn(slice.turnId) : undefined;
      const declared = verdict?.doneWhen ?? [];
      const failures = outcome.failures ?? [];
      if (outcome.brief === null) {
        const reason = outcome.runs.find((run) => run.status === 'failed')?.reason ?? '';
        return fail(`${failed} did not run. ${reason} Run slice ${id} again from the plan card`);
      }
      if (
        writer &&
        failures.some(({ run }) => declared.some(({ checkId }) => checkId === run.checkId)) &&
        failures.every(({ run, nonzeroExit }) => nonzeroExit && ranHere(run)) &&
        declared.every(({ checkId }) =>
          outcome.runs.some((run) => run.checkId === checkId && ranHere(run)),
        ) &&
        this.keepCheckedLane(task, thread, slice, writer, `The project checks failed: ${failed}.`)
      )
        return this.pump(task, effects);
      if (fixes >= policy.fixLimit)
        return fail(
          `${failed} ${fixes ? `still failed after ${plural(fixes, 'fix', 'fixes')}` : 'failed, and the recipe allows no fix'}. Run slice ${id} again from the plan card`,
        );
      const fixer = this.fixerFixes(thread) ? 'The fixer' : "The slice's builder";
      this.host.line(
        task,
        `Checks failed in slice ${id}: ${failed}. ${fixer} runs on their output.`,
      );
      if (slice.turnId) this.briefs.set(slice.turnId, outcome);
      this.put(task, thread, plan, {
        [id]: { ...verdict, lane: { ...lane, step: 'fix', pending: true, fixes } },
      });
      return this.pump(task, effects);
    }
    if (outcome.outcome === 'denied')
      this.host.line(
        task,
        `The project checks did not run in slice ${id}. The commands were not allowed.`,
      );
    if (outcome.outcome === 'passed')
      this.host.line(task, `Checks passed in slice ${id}: ${labels(outcome, 'passed')}.`);
    // A declared check that did not run, such as one the person did not allow, keeps the slice
    // from merging, so nothing else runs in its lane.
    const unmet = this.sliceRecord(task.id, plan, id)?.doneWhen.filter(
      (check) => check.status !== 'passed',
    );
    if (unmet?.length)
      return fail(`${unmetWords(unmet)}. Run slice ${id} again from the plan card`);
    const problem = this.saveCheckedLane(task, thread, slice, tree);
    if (problem) return fail(problem);
    const next = this.onward(thread, slice, lane);
    this.put(task, thread, plan, { [id]: { ...verdict, lane: { ...lane, ...next, fixes } } });
    this.pump(task, effects);
  }

  /**
   * The project checks on the thread copy after slice `id` merged into it, so a slice that passed
   * alone and breaks what merged before it is caught here. They wait behind the plan's other
   * checks. A plan that stopped in the step that merged, as when the next slice could not start,
   * runs none.
   */
  private combine(taskId: string, id: number, resolved = false) {
    const thread = this.host.thread(taskId);
    if (thread.plan?.phase !== 'running') return;
    const mark = Symbol(String(id));
    this.combining.set(taskId, mark);
    // After a resolve turn the slice's declared checks run here, on what merged.
    const merging = this.checkStage(thread, 'merge');
    const feature = this.host.feature?.(taskId);
    const stage = feature
      ? { ...merging, commands: feature.checks }
      : resolved
        ? this.withDeclared(thread, merging, id)
        : merging;
    const current = () =>
      this.combining.get(taskId) === mark && this.host.thread(taskId).plan?.phase === 'running';
    this.queue(taskId, async () => {
      const result = current()
        ? await this.host
            .runCombinedChecks(taskId, this.host.scratchDirectory(taskId), id, stage)
            .catch(() => null)
        : null;
      if (!current()) return;
      this.combining.delete(taskId);
      this.work((effects) => {
        const task = this.host.task(taskId);
        if (task) this.combined(task, id, result, effects, resolved);
      });
      this.host.wakeQueues();
    });
  }

  /**
   * The checks after a merge ended. A failure leaves the slice failed, so Retry runs it again,
   * and stops the plan with the slice named. A pass lets the next slice merge.
   */
  private combined(
    task: Task,
    id: number,
    result: PlanChecks | null,
    effects: Effects,
    resolved: boolean,
  ) {
    let thread = this.host.thread(task.id);
    const where = `after slice ${id} merged`;
    const feature = this.host.feature?.(task.id);
    if (feature) {
      const plan = thread.plan as ChatPlanState;
      const record = this.sliceRecord(task.id, plan, id);
      const project = this.host.projectPath(task);
      const directory = this.host.scratchDirectory(task.id);
      const copy = project && thread.base ? { project, directory, base: thread.base } : null;
      const verified = verifiedFeature(feature, result, thread, record, copy);
      if (
        !verified ||
        !this.host.recordFeatureVerification?.(task.id, verified.receipt, verified.changedFiles)
      ) {
        // A failed check stands. A pass belongs to these files only after verification.
        const failed = result?.runs.filter((run) => run.status === 'failed') ?? [];
        const verdict = this.verdicts(task.id, plan, id, failed, true);
        this.put(task, thread, plan, { [id]: { ...verdict, status: 'failed' } });
        return this.stopAt(
          task,
          where,
          'the declared checks did not verify the merged feature',
          true,
        );
      }
      const verdict = this.verdicts(task.id, plan, id, result?.runs ?? [], true);
      if (verdict) this.put(task, thread, plan, { [id]: verdict });
      this.host.line(
        task,
        `Feature ${feature.id} verified in its copy. Review the candidate to accept it.`,
      );
      this.finish(task, this.host.thread(task.id), this.host.thread(task.id).plan as ChatPlanState);
      return;
    }
    // `failed` also covers a check whose process may still run.
    if (result?.outcome === 'failed')
      thread = this.put(task, thread, thread.plan as ChatPlanState, { [id]: { status: 'failed' } });
    const outcome = standing(result, thread);
    const anchor = thread.plan && find(thread.plan, id)?.turnId;
    if (anchor)
      this.observe(task, {
        kind: 'gate',
        slice: id,
        anchorTurnId: anchor,
        trigger: 'combined',
        result: gateResult(outcome),
      });
    if (typeof outcome === 'string') {
      // A held result says nothing for sure about what merged, so a pass in it verifies nothing.
      // A failure on what merged still stands (ADR 0066).
      const failed = result?.runs.filter((run) => run.status !== 'passed') ?? [];
      const plan = thread.plan as ChatPlanState;
      if (resolved) this.verdicts(task.id, plan, id, failed, true);
      else this.checkedMerge(task.id, plan, id, failed);
      const named = failed
        .filter((run) => run.status === 'failed')
        .map((run) => run.label)
        .join(', ');
      const cause = named ? `${outcome}, and ${named} failed` : outcome;
      return this.stopAt(task, where, cause, !byPerson(result, thread));
    }
    // After a resolve turn these runs are the only ones on what the slice merged. After a clean
    // merge each declared check they ran stands as it ended on what merged.
    const plan = thread.plan as ChatPlanState;
    const verdict = resolved ? this.verdicts(task.id, plan, id, outcome.runs, true) : null;
    if (verdict) thread = this.put(task, thread, plan, { [id]: verdict });
    else this.checkedMerge(task.id, plan, id, outcome.runs);
    if (outcome.outcome === 'failed')
      return this.stopAt(
        task,
        where,
        `${labels(outcome, 'failed')} failed. Run slice ${id} again from the plan card`,
        true,
      );
    if (outcome.outcome === 'denied')
      this.host.line(
        task,
        `The project checks did not run after slice ${id} merged. The commands were not allowed.`,
      );
    if (outcome.outcome === 'passed')
      this.host.line(task, `Checks passed after slice ${id} merged: ${labels(outcome, 'passed')}.`);
    const unmet = verdict
      ? this.sliceRecord(task.id, plan, id)?.doneWhen.filter((check) => check.status !== 'passed')
      : undefined;
    if (unmet?.length) {
      this.put(task, thread, thread.plan as ChatPlanState, { [id]: { status: 'failed' } });
      return this.stopAt(
        task,
        where,
        `${unmetWords(unmet)} on what merged. Run slice ${id} again from the plan card`,
        true,
      );
    }
    this.pump(task, effects);
  }

  /**
   * Stop the plan over its checks. The line says where, and each turn it stops gives the cause.
   * `failed` is false when the person stopped the checks.
   */
  private stopAt(task: Task, where: string, cause: string, failed: boolean) {
    const why = cause.replace(/\.$/, '');
    this.halt(task, why);
    const text = `Plan stopped ${where}: ${why}.`;
    this.host.line(task, text);
    this.ended(task, failed ? 'failed' : 'stopped', text);
    if (failed) this.host.notice('failed', task, text);
  }

  private finish(task: Task, thread: ChatThread, plan: ChatPlanState) {
    this.closing.delete(task.id);
    this.recipes.delete(task.id);
    this.limits.delete(task.id);
    this.host.putThread(task, { ...thread, plan: { ...plan, phase: 'finished' } });
    const start = this.host.turn(plan.orchestratorTurnId);
    const after = this.host
      .turns(task.id)
      .filter((turn) => turn.sequence > (start?.sequence ?? 0) && turn.state === 'done');
    // A missing count and its correction make one review. The plan result records each
    // slice's first count, before its fixes, separately from the closing review.
    let reviews = 0;
    const first = new Map<number, number>();
    for (const turn of after) {
      if (turn.role !== 'reviewer') continue;
      const count = this.host.findings(this.host.reply(turn) ?? '');
      if (count === null) continue;
      reviews++;
      if (turn.slice !== undefined && !first.has(turn.slice)) first.set(turn.slice, count);
    }
    const fixes = after.filter((turn) => turn.role === 'fixer').length;
    const parts = [
      `Crew finished: ${plural(plan.slices.length, 'slice', 'slices')}, ${plural(reviews, 'review', 'reviews')}, ${plural(fixes, 'fix', 'fixes')}`,
    ];
    const chain = thread.crewChain;
    if (
      chain?.closing === 'plan' &&
      chain.reviewFindings !== undefined &&
      after.some((turn) => turn.step === 'final-review')
    ) {
      parts.push(`Final review: ${plural(chain.reviewFindings, 'finding', 'findings')}`);
      if (chain.challengeFindings !== undefined)
        parts.push(`Challenge: ${plural(chain.challengeFindings, 'finding', 'findings')}`);
      parts.push(`Closing fixes: ${chain.fixes}`);
    }
    const text = parts.join('. ') + checkEvidence(thread, start);
    this.host.line(task, text);
    const findings = first.size ? [...first.values()].reduce((a, b) => a + b, 0) : null;
    this.ended(task, 'finished', text, findings);
    this.host.notice('finished', task, text);
  }

  /** Tell the listener a fact this plan decided, stamped with its thread and the time. */
  private observe(task: Task, body: PlanEventBody) {
    this.host.observe?.({ ...body, taskId: task.id, at: this.host.now() });
  }

  private ended(task: Task, outcome: PlanEnding, line: string, findings: number | null = null) {
    this.observe(task, { kind: 'plan-ended', outcome, line, findings });
  }

  /**
   * The selection a step about to open runs on, or null when it does not open now: a usage stop
   * holds it, the provider that would take it runs another turn, or nothing can take it and the
   * plan ended. A usage stop is asked first. Then a model that ran out on this slice passes the
   * step on while Continue on another provider is on (ADR 0089), and so does a provider that takes
   * no turns while the person is away (ADR 0090). With no taker the step opens there and its launch
   * refuses it with the reason. Every other step passes the credit switch the way a single turn
   * does: it moves to the provider a handoff would pick, or the plan pauses.
   */
  private opensOn(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    chosen: ChatModelSelection,
  ): ChatModelSelection | null {
    const { role } = this.stepStop(thread, slice, slice.lane as Lane);
    const limited = this.ranOut(task.id, chosen, role, slice.id);
    const opening = this.stopGate(task, thread, slice, chosen, limited);
    if (opening !== chosen) return opening;
    if (limited && thread.autoHandoff) return this.limitGate(task, thread, slice, chosen);
    if (thread.autoHandoff && this.host.heldAway?.(task.id, chosen.family, role, slice.id)) {
      const next = this.taker(task, thread, slice, chosen.family);
      if (next && this.host.familyBusy(task.id, next.family, role, slice.id)) return null;
      if (next) this.movedLine(task, slice.id, next.family, chosen.family, undefined, 'away');
      if (next) return next;
    }
    if (!this.host.creditsPaused?.(task.id, chosen, role, slice.id)) return chosen;
    const next = this.taker(task, thread, slice, chosen.family);
    if (!next) {
      this.halt(task, `slice ${slice.id} needs credits that are off`);
      const text = `Plan paused: ${familyName[chosen.family]} is out of included allowance and credit spending is off. Turn it on in Settings or run the slice from the plan card later.`;
      this.host.line(task, text);
      this.ended(task, 'paused', text);
      // The plan waits on an allowance the person has to free, so this pause posts the limit.
      this.host.notice('limit', task, text);
      return null;
    }
    if (this.host.familyBusy(task.id, next.family, role, slice.id)) return null;
    this.movedLine(task, slice.id, next.family, chosen.family);
    return next;
  }

  /**
   * Where a step goes whose model ran out on this slice, or null (ADR 0089). It waits while its
   * taker runs another turn. With no taker left, while Accept runs or when the slice's base moved,
   * the slice fails and the card runs it again.
   */
  private limitGate(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    chosen: ChatModelSelection,
  ): ChatModelSelection | null {
    const { role } = this.stepStop(thread, slice, slice.lane as Lane);
    const next = this.taker(task, thread, slice, chosen.family);
    // The base check reads the whole thread copy, so it runs only once the taker is free.
    if (next && this.host.familyBusy(task.id, next.family, role, slice.id)) return null;
    const blocked = next ? (this.host.stopHandoffBlocked?.(task.id, slice.id) ?? null) : null;
    if (!next || blocked) {
      const status = slice.lane?.step === 'resolve' ? 'blocked' : 'failed';
      this.put(task, thread, thread.plan as ChatPlanState, {
        [slice.id]: { status, lane: undefined },
      });
      const held = this.limits.get(task.id)?.get(slice.id)?.open?.held;
      const why = held ? 'was held back while you are away' : undefined;
      const cause = blocked
        ? `slice ${slice.id} ${why ?? 'reached a usage limit'}. ${blocked.replace(/\.$/, '')}`
        : noTaker(slice.id, why);
      this.halt(task, cause, true, held ? 'failed' : 'limit');
      return null;
    }
    this.movedLine(task, slice.id, next.family, chosen.family);
    return next;
  }

  /**
   * The line a step writes as it opens on another provider, with any write that has no settled
   * result. `left` is the line of the usage stop that moved it. A step a limit cut short names the
   * provider that ran out.
   */
  private movedLine(
    task: Task,
    id: number,
    to: ChatFamily,
    chosen: ChatFamily,
    left?: number,
    why: HandoffReason = left === undefined ? 'limit' : 'stop',
  ) {
    const cut = this.limits.get(task.id)?.get(id)?.open;
    const from = cut?.from ?? chosen;
    const reason = handoffReason(cut ? (cut.held ? 'away' : 'limit') : why, from, left);
    const line = `Slice ${id} continued on ${familyName[to]} from ${familyName[from]}. Reason: ${reason}.`;
    const open = openEffectsLine(this.host.openEffects?.(task.id) ?? []);
    this.host.line(task, open ? `${line} ${open}` : line);
  }

  /**
   * The usage stop's answer for a step about to open (ADR 0069): the selection to open it on, or
   * null when it waits in its lane. A drained plan opens nothing, and neither does a provider the
   * plan holds for this step's member. A reading at or below the stop acts on the stop's action:
   * pause holds the provider for that member in this plan, stop drains the plan, and handoff moves
   * the step to the provider automatic handoff would pick, with a line that names the stop and any
   * write with no settled result. A model that reached its limit on this slice is past the stop
   * whatever the reading says (ADR 0089). A handoff waits while its taker runs another turn, and
   * pauses while Accept runs, when the slice's base moved, or with no taker. A provider the plan
   * holds for the member is no taker, so a step never moves back onto it. It never records the
   * slice's base again. An unknown reading opens the step, and its launch waits for a reading. A
   * slice held here writes one line that names whose stop holds it.
   */
  private stopGate(
    task: Task,
    thread: ChatThread,
    slice: Slice,
    selection: ChatModelSelection,
    limited: boolean,
  ): ChatModelSelection | null {
    const { role, facts } = this.stepStop(thread, slice, slice.lane as Lane);
    const drained = this.stopDrained.get(task.id);
    if (drained !== undefined) return this.heldSlice(task, slice.id, drained);
    const mine = this.heldWhy(task.id, selection.family, role, facts);
    if (mine !== undefined) return this.heldSlice(task, slice.id, mine);
    const over = this.host.usageStop?.(task.id, selection, role, facts.builder, slice.id, limited);
    if (!over) return selection;
    if (over.action !== 'handoff') {
      this.holdOnStop(task.id, over);
      return this.heldSlice(task, slice.id, over.why);
    }
    const free = this.taker(task, thread, slice, selection.family);
    // A slice waiting for a busy taker waits in its lane. The base check reads the whole thread
    // copy, so it runs only once the taker is free.
    if (free && this.host.familyBusy(task.id, free.family, role, slice.id)) return null;
    const blocked = free ? (this.host.stopHandoffBlocked?.(task.id, slice.id) ?? null) : null;
    const next = blocked ? null : free;
    if (!next) {
      const why = `${over.why} ${blocked ?? NO_TAKER_WHY}`;
      this.holdOnStop(task.id, { ...over, action: 'pause', why });
      return this.heldSlice(task, slice.id, why);
    }
    this.movedLine(task, slice.id, next.family, selection.family, limited ? undefined : over.left);
    return next;
  }

  /** Why the plan holds `family` for the member a step of `role` runs as, or undefined. */
  private heldWhy(
    taskId: string,
    family: ChatFamily,
    role: ChatRole,
    facts: StopFacts,
  ): string | undefined {
    const held = this.stopHeld.get(taskId);
    if (!held?.size) return undefined;
    const scope = this.host.stopScope?.(taskId, family, role, facts);
    return scope ? held.get(`${family} ${scope}`) : undefined;
  }

  /** Write a held slice's line once, and keep its step in its lane. */
  private heldSlice(task: Task, id: number, why: string): null {
    const lined = this.lined(task.id);
    if (!lined.has(id)) {
      lined.add(id);
      this.host.line(task, `Slice ${id} is held. ${why}`);
    }
    return null;
  }

  private lined(taskId: string): Set<number> {
    const lined = this.stopLined.get(taskId) ?? new Set<number>();
    this.stopLined.set(taskId, lined);
    return lined;
  }

  /**
   * The person changed or cleared a stop: forget what the stops held and drained in the thread's
   * plan, so each step is judged again on the stop as it stands when it next opens.
   */
  stopsChanged(taskId: string) {
    this.forgetStops(taskId);
  }

  private forgetStops(taskId: string) {
    this.stopHeld.delete(taskId);
    this.stopDrained.delete(taskId);
    this.stopLined.delete(taskId);
  }

  /** Hold the provider for the member whose stop answered, or drain the plan, as it says. */
  private holdOnStop(taskId: string, answer: UsageStopAnswer) {
    if (answer.action === 'stop' && !answer.unknown) {
      if (!this.stopDrained.has(taskId)) this.stopDrained.set(taskId, answer.why);
      return;
    }
    // A handoff kept back at launch is decided again when its step opens.
    if (answer.action === 'handoff' && !answer.unknown) return;
    const held = this.stopHeld.get(taskId) ?? new Map<string, string>();
    const key = `${answer.family} ${answer.scope}`;
    if (!held.has(key)) held.set(key, answer.why);
    this.stopHeld.set(taskId, held);
  }

  /** Whether a slice waits on a usage stop: its step cannot open, so it is not moving. */
  private stopWaits(taskId: string, thread: ChatThread, slice: Slice): boolean {
    if (this.stopDrained.has(taskId)) return slice.status === 'queued' || !!slice.lane?.pending;
    if (!this.stopHeld.get(taskId)?.size || !slice.lane?.pending) return false;
    const family = this.laneSelection(taskId, thread, slice, slice.lane.step)?.family;
    if (!family) return false;
    const { role, facts } = this.stepStop(thread, slice, slice.lane);
    return this.heldWhy(taskId, family, role, facts) !== undefined;
  }

  /**
   * End a plan a usage stop held, once nothing else moves: paused when it held a family, stopped
   * when it drained the plan. The work that was running finished. True when it ended the plan.
   */
  private stopEnd(task: Task, left: number): boolean {
    const drained = this.stopDrained.get(task.id);
    const why = drained ?? [...(this.stopHeld.get(task.id)?.values() ?? [])][0];
    if (why === undefined) return false;
    const rest = `${plural(left, 'slice has', 'slices have')} not run. Run ${left === 1 ? 'it' : 'them'} from the plan card.`;
    this.halt(task, drained === undefined ? 'a usage stop paused it' : 'a usage stop stopped it');
    const text =
      drained === undefined ? `Plan paused: ${why} ${rest}` : `Plan stopped: ${why} ${rest}`;
    this.host.line(task, text);
    this.ended(task, drained === undefined ? 'paused' : 'stopped', text);
    // The plan waits on an allowance the person has to free, so it posts the limit.
    this.host.notice('limit', task, text);
    return true;
  }

  /**
   * The model a lane step runs on. A slice's fix runs on the crew's fixer when the policy says so,
   * otherwise on the slice's own builder.
   */
  private laneSelection(
    taskId: string,
    thread: ChatThread,
    slice: Slice,
    step: Lane['step'],
  ): ChatModelSelection | null {
    const policy = this.policy(thread);
    if (step === 'review') return policy.reviewer;
    if (step === 'challenge') return policy.challenger;
    if (step === 'resolve') return policy.orchestrator;
    if (step === 'fix' && this.fixerFixes(thread)) return policy.fixer;
    return slice.assignment ? this.selection(taskId, thread, slice.assignment) : null;
  }

  /**
   * Whether the stage gates anything: outside Manual, with an enabled check its recipe names, or
   * any enabled check when it names none.
   */
  private checksOn(thread: ChatThread, stage: 'slice' | 'merge'): boolean {
    return (
      thread.flightMode !== 'manual' &&
      stageChecks(thread, this.checkStage(thread, stage)).length > 0
    );
  }

  /**
   * Where a lane goes after a writing turn passed its gate: a review while the policy leaves the
   * slice a round, else its challenge or the merge.
   */
  private onward(thread: ChatThread, slice: Slice, lane: Lane): Partial<Lane> {
    const policy = this.policy(thread);
    return chained(thread, slice, policy) && lane.rounds < policy.reviewRounds
      ? { step: 'review', pending: true }
      : this.challengeOrMerge(thread, slice, lane);
  }

  /**
   * The step before a lane merges: its one challenge when the policy challenges each slice and
   * this build has had none yet, else the merge. A fix the challenge asked for comes back here
   * and merges.
   */
  private challengeOrMerge(thread: ChatThread, slice: Slice, lane: Lane): Partial<Lane> {
    if (!this.challenges(thread, slice)) return merge;
    const build = lane.build ? this.host.turn(lane.build) : undefined;
    const challenged = this.host
      .turns(thread.taskId)
      .some(
        (turn) =>
          turn.slice === slice.id &&
          turn.role === 'challenger' &&
          !!build &&
          turn.sequence > build.sequence,
      );
    return challenged ? merge : { step: 'challenge', pending: true };
  }

  /** A slice that writes gets a challenge of its own when the policy challenges each slice. */
  private challenges(thread: ChatThread, slice: Slice): boolean {
    return (
      !slice.readOnly &&
      thread.flightMode !== 'manual' &&
      this.policy(thread).challenge === 'each-slice'
    );
  }

  /** Whether the crew's fixer runs a slice's fixes. Otherwise the slice's own builder does. */
  private fixerFixes(thread: ChatThread): boolean {
    const policy = this.policy(thread);
    return policy.fixBy === 'fixer' && policy.fixer !== null;
  }

  private open(turnId: string): boolean {
    return OPEN.has(this.host.turn(turnId)?.state ?? 'done');
  }

  /** The plan as the orchestrator wrote it. The card leaves the briefs in its reply. */
  private source(taskId: string, plan: ChatPlanState): ChatPlan | null {
    const turn = this.host.turn(plan.orchestratorTurnId);
    const parsed =
      turn?.taskId === taskId
        ? parsePlan(this.host.reply(turn) ?? '', {
            local: turn.selection.family === 'local',
            correction: this.host.correction(turn),
          })
        : null;
    return parsed && 'plan' in parsed && parsed.plan.planId === plan.planId ? parsed.plan : null;
  }

  /**
   * The crew member's effort on a crew model, the builder's first, otherwise the model's own
   * default, as on a slice the handoff rule moved out of the crew.
   */
  private selection(
    taskId: string,
    thread: ChatThread,
    assignment: NonNullable<Slice['assignment']>,
  ): ChatModelSelection {
    const policy = this.policy(thread);
    const named = policy.builders.find((builder) => builder.name === assignment.builder);
    const own = [
      named?.selection,
      ...policy.builders.map((builder) => builder.selection),
      policy.fixer,
    ].find((value) => value?.family === assignment.family && value.model === assignment.model);
    if (own) return own;
    const effort = this.host
      .catalog(taskId)
      .families.find((entry) => entry.family === assignment.family)
      ?.models.find((model) => model.model === assignment.model)?.defaultEffort;
    return { family: assignment.family, model: assignment.model, effort: effort ?? 'default' };
  }

  /** Size and kind of each named file in the scratch copy. A file not there yet counts as empty. */
  private files(taskId: string, plan: ChatPlan): Record<string, PlanFile> {
    const scratch = this.host.scratchDirectory(taskId);
    const files: Record<string, PlanFile> = {};
    for (const path of new Set(plan.slices.flatMap((slice) => slice.files)))
      files[path] = readFile(join(scratch, path), path);
    return files;
  }

  private put(
    task: Task,
    thread: ChatThread,
    plan: ChatPlanState,
    changes: Record<number, Partial<Slice>>,
  ): ChatThread {
    // A field set to undefined leaves the record, so the card never carries a stale lane.
    const slices = plan.slices.map((slice) => {
      const { lane, conflicts, replan, openFinding, ...rest } = { ...slice, ...changes[slice.id] };
      return {
        ...rest,
        ...(lane ? { lane } : {}),
        ...(conflicts ? { conflicts } : {}),
        ...(replan ? { replan } : {}),
        ...(openFinding ? { openFinding } : {}),
      };
    });
    return this.host.putThread(task, { ...thread, plan: { ...plan, slices } });
  }
}

const merge: Partial<Lane> = { step: 'merge', pending: false };

/** Why a slice that ran out of providers stops its plan, with the step that recovers it. */
const noTaker = (id: number, why = 'reached a usage limit') =>
  `slice ${id} ${why}, and no other provider can take it. Run it again from the plan card`;

type DoneWhen = ChatPlanSliceRecord['doneWhen'];

/** A record's declared checks with no run on the slice's latest state yet. */
const pending = (record: ChatPlanSliceRecord): DoneWhen =>
  record.doneWhen.map((check) => ({ ...check, status: 'pending' }));

/** The declared checks that did not pass, in words for the plan's line. */
const unmetWords = (unmet: DoneWhen) =>
  `its done-when ${unmet.length === 1 ? 'check' : 'checks'} did not pass: ${unmet
    .map((check) => `${check.label} ${check.status === 'failed' ? 'failed' : 'did not run'}`)
    .join(', ')}`;

/** Why a slice with declared checks that did not pass cannot merge, and the step that recovers it. */
const unmetCause = (thread: ChatThread, id: number, unmet: DoneWhen) =>
  thread.flightMode === 'manual'
    ? `${unmetWords(unmet)}. Manual runs no checks after a turn. Switch to Balanced or Glide and run slice ${id} again from the plan card`
    : `${unmetWords(unmet)}. Run slice ${id} again from the plan card`;

/** The cause and the card's reason for a slice whose base moved outside the plan. */
const moved = (id: number, reason: string): [string, string] => {
  const next = `Run slice ${id} again from the plan card to build it on the copy as it stands`;
  return [`${reason}. ${next}`, `${reason[0]?.toUpperCase()}${reason.slice(1)}. ${next}.`];
};

const short = (commit: string) => commit.slice(0, 7);

/** The crew role whose model runs each lane step. The resolve turn runs on the orchestrator's. */
const LANE_ROLE = {
  build: 'builder',
  review: 'reviewer',
  fix: 'fixer',
  challenge: 'challenger',
  resolve: 'orchestrator',
  merge: null,
} as const;
const NO_TURN = { turnId: null, role: null, family: null, model: null, effort: null } as const;
const NO_RECORD = {
  rulesDigest: null,
  designVersionHash: null,
  durationMs: null,
  findings: null,
} as const;

/** A report's lines that are not empty, trimmed. */
const reportLines = (reply: string) =>
  reply
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/**
 * The count a report's last line that is not empty states: `Findings: n`, with n from 0 to 9999,
 * a period after it allowed and matching bold marks allowed around it. Anything else states none.
 */
export function statedCount(reply: string): number | null {
  const last = reportLines(reply).at(-1);
  const match =
    last === undefined ? null : /^(\*\*|__)?Findings: ([0-9]{1,4})(?:\.\1|\1\.?)$/.exec(last);
  return match ? Number(match[2]) : null;
}

/**
 * The count a report is stored with. A stated zero after lines that are findings contradicts the
 * report, and text a slice read could have steered it, so the count is unknown.
 */
export function reportCount(reply: string): number | null {
  const count = statedCount(reply);
  return count === 0 && reportLines(reply).slice(0, -1).some(isFinding) ? null : count;
}

/**
 * Whether a line is a finding the way slices write them: its first word, after a list marker, is
 * a file and line such as net.mjs:12 or src/totals.ts:4. A sentence that mentions a file and line
 * further on, a time of day and an address with a port are no findings.
 */
function isFinding(line: string): boolean {
  const word = (line.replace(/^(?:[-*+]|[0-9]+[.)])\s+/, '').split(/\s/)[0] ?? '')
    .replace(/^[`*_]+/, '')
    .replace(/[`*_,.;:)]+$/, '');
  return /^(?=[^:]*[A-Za-z])[\w./-]*[./][\w./-]*:[0-9]+(?::[0-9]+)?$/.test(word);
}

/** A gate's result as a plan reads it. Anything that is not a pass or a failure stands for none. */
const gateResult = (outcome: ChecksOutcome | string) =>
  typeof outcome === 'string' || (outcome.outcome !== 'passed' && outcome.outcome !== 'failed')
    ? 'unknown'
    : outcome.outcome;

/** A build on Local that failed because its work outgrew the model's window. */
const outgrewLocal = (turn: ChatTurn) =>
  turn.state === 'failed' && turn.selection.family === 'local' && isLocalFitFailure(turn.failure);

/** A slice that writes runs a review chain in its lane when the policy gives it reviews. */
const chained = (thread: ChatThread, slice: Slice, policy: PlanPolicy) =>
  !slice.readOnly && thread.flightMode !== 'manual' && policy.reviewRounds > 0;

/**
 * A plan's checks as the plan reads them: the outcome when it stands, or why nothing may go on. A
 * check whose process may still run never counts, and the thread already holds until a later
 * check finds the process gone.
 */
function standing(result: PlanChecks | null, thread: ChatThread): ChecksOutcome | string {
  if (!result) return 'the checks could not run';
  if (result.outcome === 'held') return result.cause;
  if (result.outcome === 'stopped') return 'you stopped the checks';
  if (result.runs.some((run) => run.status === 'unknown'))
    return 'a check process may still be running';
  if (thread.flightMode === 'manual') return 'the thread is in manual mode';
  return result;
}

/**
 * The checks ended because of the person: they stopped them or their question, or switched the
 * thread to Manual while the checks or the question waited.
 */
const byPerson = (result: PlanChecks | null, thread: ChatThread) =>
  result?.outcome === 'stopped' || thread.flightMode === 'manual';

const labels = (outcome: ChecksOutcome, status: 'passed' | 'failed') =>
  outcome.runs
    .filter((run) => run.status === status)
    .map((run) => run.label)
    .join(', ');

const find = (plan: Pick<ChatPlanState, 'slices'>, id: number) =>
  plan.slices.find((slice) => slice.id === id);

/** Every slice is done and nothing waits to run. */
const ended = (plan: ChatPlanState) => plan.slices.every((slice) => slice.status === 'done');

/** Size the proposed sections. Every other file still uses its full size. */
function scopedFileSizes(
  scratch: string,
  slice: ChatPlanSlice,
  known?: Readonly<Record<string, PlanFile>>,
): ScopedSources {
  const ranges = new Map<string, number>();
  for (const [path, spans] of Map.groupBy(slice.fileRanges ?? [], (range) => range.path)) {
    const measured = measureLocalFileRanges(scratch, path, spans);
    if ('range' in measured) return measured;
    ranges.set(path, measured.bytes);
  }
  const files = [...new Set(slice.files)].map((path) => {
    const file = known?.[path] ?? readFile(join(scratch, path), path);
    return { path, bytes: ranges.get(path) ?? file.bytes, image: file.image };
  });
  return files.some((file) => file.image) ? null : { files };
}

function readFile(path: string, name: string): PlanFile {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return { bytes: 0, image: false };
    const head = Buffer.alloc(Math.min(stat.size, 64));
    const fd = openSync(path, 'r');
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    return { bytes: stat.size, image: detectType(head, name, null).startsWith('image/') };
  } catch {
    return { bytes: 0, image: false };
  }
}
