import {
  type AccountSet,
  beforeRun,
  type ChatCrew,
  type ChatFamily,
  type ChatFlightMode,
  type ChatPlanAssignment,
  type ChatPlanSliceStatus,
  type ChatPlanState,
  catalogGraphs,
  type GraphId,
  graphGaps,
  graphLine,
} from '@crewkite/contracts';
import type { ThreadItem } from './thread-state.ts';

type Slice = ChatPlanState['slices'][number];

export const sliceStatusLabel: Record<ChatPlanSliceStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  'not-run': 'Not run',
  blocked: 'Blocked',
};

export type PlanSliceView = {
  slice: Slice;
  statusLabel: string;
  /** Per-slice Run is on. */
  canRun: boolean;
  /** The slices this one waits on, so each row shows its part of the dependency graph. */
  waitsOn: string | null;
  /** The paths a blocked slice conflicts on in the thread copy. */
  conflicts: string | null;
  /**
   * The checks a writing slice must pass before it merges, each with where it stands, or that it
   * declared none. Null on a slice that reads and on a card from before slices declared checks.
   */
  doneWhen: string | null;
  /** Why the slice's write was refused, and the Run that builds it on the copy as it is. */
  replan: string | null;
  /** Balanced lets the person pick among these before the plan runs. */
  picker: readonly ChatPlanAssignment[] | null;
};

export type PlanCardView = {
  summary: string;
  /** The graph the plan runs and why, in one line. Null on a card stored before plans had one. */
  graph: string | null;
  /** The person may pick another graph: the plan has run no slice, and no recipe set the graph. */
  pickGraph: boolean;
  runPlan: boolean;
  cancel: boolean;
  stop: boolean;
  rows: PlanSliceView[];
};

/** Where one declared check stands on the slice's final state, after its label. */
const doneWhenWord: Record<NonNullable<Slice['doneWhen']>[number]['status'], string> = {
  pending: 'not run yet',
  passed: 'passed',
  failed: 'failed',
  'not-run': 'did not run',
};

const waiting = (slice: Slice) => slice.status === 'queued' || slice.status === 'not-run';
const runnable = (slice: Slice) =>
  waiting(slice) || slice.status === 'failed' || slice.status === 'blocked';

/**
 * What the plan card shows and offers, from the controller's plan state and the thread's flight
 * mode. The controller decides the plan and runs it; the card only asks.
 *
 * Manual runs nothing on its own: Run plan, and Run on each slice. A slice that declared checks does
 * not run in Manual, and Run says to switch to Balanced or Glide. Balanced waits for Run plan, with
 * a family picker per slice and Cancel. Glide starts at once and shows status with Stop. A plan that
 * stopped or finished lets a failed or unrun slice be run on its own in every mode, once the slices
 * it depends on are done.
 */
export function planCard(plan: ChatPlanState, flight: ChatFlightMode): PlanCardView {
  const done = plan.slices.filter((slice) => slice.status === 'done').length;
  const total = plan.slices.length;
  const running = plan.phase === 'running';
  const open = plan.phase === 'proposed';
  const settled = plan.phase === 'stopped' || plan.phase === 'finished';
  // The card of a feature that ended can't tell a check that never ran from one whose result an
  // older version did not save, so its words hold for both.
  const words =
    settled && plan.graph?.rule === 'feature-loop'
      ? { ...doneWhenWord, pending: 'no result recorded', 'not-run': 'unverified' }
      : doneWhenWord;
  const status = new Map(plan.slices.map((slice) => [slice.id, slice.status]));
  const rows = plan.slices.map((slice): PlanSliceView => {
    const unmet = slice.depends.filter((id) => status.get(id) !== 'done');
    const offered = (flight === 'manual' && open) || settled;
    const canRun = offered && runnable(slice) && !running && unmet.length === 0;
    return {
      slice,
      statusLabel: sliceStatusLabel[slice.status],
      canRun,
      waitsOn: slice.depends.length
        ? `Runs after slice ${slice.depends.join(', ')}${unmet.length ? '' : ', done'}`
        : null,
      conflicts:
        slice.status === 'blocked' && slice.conflicts?.length
          ? `Conflicts in the thread copy: ${slice.conflicts.join(', ')}`
          : null,
      doneWhen: slice.doneWhen
        ? slice.doneWhen.length
          ? `Done when: ${slice.doneWhen.map((check) => `${check.label} ${words[check.status]}`).join(', ')}`
          : 'No checks declared'
        : null,
      replan: slice.replan ? `Not merged. ${slice.replan}` : null,
      picker:
        flight === 'balanced' && open && waiting(slice) && slice.candidates.length > 1
          ? slice.candidates
          : null,
    };
  });
  const summary =
    plan.phase === 'proposed'
      ? flight === 'glide'
        ? 'Plan ready. It starts on its own.'
        : flight === 'balanced'
          ? 'Plan ready. Check where each slice goes, then run it.'
          : 'Plan ready. Nothing runs until you choose Run.'
      : plan.phase === 'running'
        ? `Running: ${done} of ${total} slices done.`
        : plan.phase === 'finished'
          ? `Plan finished: ${done} of ${total} slices done.`
          : `Plan stopped: ${done} of ${total} slices done.`;
  const unfinished = plan.slices.some((slice) => slice.status !== 'done');
  return {
    summary,
    graph: plan.graph ? graphLine(plan.graph) : null,
    pickGraph:
      beforeRun(plan) &&
      flight !== 'glide' &&
      !!plan.graph &&
      plan.graph.rule !== 'recipe' &&
      plan.graph.rule !== 'feature-loop',
    runPlan:
      !running &&
      unfinished &&
      ((open && flight !== 'glide') || (settled && plan.slices.some(runnable))),
    cancel: open && flight === 'balanced',
    stop: running || plan.phase === 'running' || (open && flight === 'glide'),
    rows,
  };
}

/**
 * What the plan card knows of the thread's accounts: its set, the providers with a second account
 * on this home, the second account the thread's slot holds by hand on a provider while it runs on
 * set 1, and the providers whose route a set never moves. `held.reads` has an API connection in
 * the thread's slot, and `held.writes` adds a builder's own assignment.
 */
export type PlanSets = {
  thread: AccountSet;
  families: readonly ChatFamily[];
  hand: Partial<Record<ChatFamily, readonly string[]>>;
  held: { reads: readonly ChatFamily[]; writes: readonly ChatFamily[] };
};

/**
 * The account set a lane runs on, whether the person can still change it, and the account the
 * thread's slot holds by hand when the lane follows the thread. Null when the lane's provider has
 * no second account or a hand assignment carries it, since a set changes nothing there. A lane
 * with no set of its own runs on the thread's. Once the plan starts each lane keeps its set
 * (ADR 0077).
 */
export function laneSet(
  plan: ChatPlanState,
  slice: Slice,
  family: ChatFamily | undefined,
  sets: PlanSets | null,
): { value: AccountSet; fixed: boolean; hand: readonly string[] } | null {
  if (!sets || !family || !sets.families.includes(family)) return null;
  if ((slice.readOnly ? sets.held.reads : sets.held.writes).includes(family)) return null;
  return {
    value: slice.accountSet ?? sets.thread,
    fixed: !beforeRun(plan),
    hand: slice.accountSet === undefined ? (sets.hand[family] ?? []) : [],
  };
}

/**
 * The graphs a person may pick for a plan: the ones the runner can run, each off with the role the
 * crew lacks, which the controller would refuse.
 */
export function graphChoices(
  crew: ChatCrew | null,
): { id: GraphId; label: string; disabled: boolean }[] {
  return catalogGraphs()
    .filter((entry) => !entry.unsupported && !entry.featureLoopOnly)
    .map((entry) => {
      const role = graphGaps(entry.graph, crew ?? { name: 'None', members: [] }).steps[0];
      return {
        id: entry.id,
        label: role ? `${entry.name}, needs a ${role}` : entry.name,
        disabled: !!role,
      };
    });
}

/** The slices whose picked candidate is not the one the controller assigned. */
export function planOverrides(
  plan: ChatPlanState,
  picks: Readonly<Record<number, number>>,
): { sliceId: number; family: ChatPlanAssignment['family']; model: string }[] {
  return plan.slices.flatMap((slice) => {
    const pick = slice.candidates[picks[slice.id] ?? -1];
    const same =
      pick && slice.assignment?.family === pick.family && slice.assignment.model === pick.model;
    return pick && !same ? [{ sliceId: slice.id, family: pick.family, model: pick.model }] : [];
  });
}

// The controller's fence for a plan block: a `json` block tagged `plan`. While the reply streams,
// an opened block with no closing fence yet runs to the end of the text.
const PLAN_BLOCK =
  /^[ \t]*```json[ \t]+plan[ \t]*\r?\n(?:[\s\S]*?\r?\n[ \t]*```[ \t]*(?=\r?\n|$)|[\s\S]*$)/gm;

/**
 * An orchestrator reply as the thread shows it: the plan block is left out, since the plan card
 * shows the same plan. The stored reply keeps the block, because the controller reads the slice
 * briefs from it, and Copy reply copies it whole.
 */
export function planlessText(text: string): string {
  return text
    .replace(PLAN_BLOCK, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The turn whose row the plan card follows: the orchestrator turn that proposed the plan, so the
 * slices after it read below the card in time order and a finished card stays where it happened.
 * Null while that turn is not among the loaded rows, and the card then waits at the end.
 */
export function planRow(
  items: readonly ThreadItem[],
  plan: Pick<ChatPlanState, 'orchestratorTurnId'> | null,
): string | null {
  if (!plan) return null;
  const id = plan.orchestratorTurnId;
  return items.some((item) => item.kind === 'turn' && item.turn.id === id) ? id : null;
}
