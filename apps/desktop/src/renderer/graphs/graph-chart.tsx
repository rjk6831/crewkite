import {
  beforeRun,
  type ChatCatalogRead,
  type ChatCrew,
  type ChatPlanState,
  type ChatThread,
  graphLine,
  graphName,
  type PlanRecipeGraph,
} from '@crewkite/contracts';
import {
  Check,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  CircleOff,
  CircleQuestionMark,
  CircleStop,
  CircleX,
  Maximize2,
} from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { readRecipe, readThreadRun } from '../recipes/commands.ts';
import { useCatalog } from '../settings/use-catalog.ts';
import type { ThreadSource } from '../thread/commands.ts';
import {
  chartPolicy,
  type GraphLayout,
  type GraphStepId,
  graphLayout,
  type PlacedStep,
  type PlanTurn,
  planStates,
  resolvedGraphSlices,
  type StepState,
  type StepStatus,
  stagePolicy,
  stateWords,
} from './graph-chart.ts';
import './graphs.css';

// The flow chart itself. The SVG is a picture, hidden from screen readers. The list of steps under
// it carries the same states in words, and a step that opens somewhere is a real button laid over
// its box, so the keyboard reaches it in order. Each state has an icon of its own, and a word at
// full size and in each step's tooltip. Color repeats what the icon says.

const ICONS: Record<StepState, typeof CircleCheck> = {
  waiting: CircleDashed,
  running: CircleDot,
  done: Check,
  passed: CircleCheck,
  failed: CircleX,
  stopped: CircleStop,
  skipped: CircleMinus,
  manual: CircleOff,
  unkept: CircleQuestionMark,
};

/** Where a step's button leads and what it says, or null for a step with nowhere to go. */
export type StepOpen<Id extends string = GraphStepId> = (
  step: PlacedStep<Id>,
  status: StepStatus,
) => { label: string; open: () => void } | null;

// The chart's fonts are fixed, so a word's width is close enough from its length.
const textWidth = (text: string, size: number) => text.length * size * 0.52;

function StepBox({ step, status }: { step: PlacedStep<string>; status: StepStatus | null }) {
  const full = step.lines.length > 0;
  const state = status?.state ?? null;
  const Icon = state ? ICONS[state] : null;
  const label = status ? stateWords[status.state] : '';
  const detailTop = step.y + 42 + (step.countLine ? 16 : 0);
  return (
    <g className={`gc-step is-${step.kind}${state ? ` is-${state}` : ''}`}>
      {status && (
        <title>
          {step.title}: {label}
          {status.progress ? `, ${status.progress}` : ''}
        </title>
      )}
      <rect x={step.x} y={step.y} width={step.w} height={step.h} rx={full ? 10 : 8} />
      {full ? (
        <>
          <text className="gc-title" x={step.x + 14} y={step.y + 22}>
            {step.title}
          </text>
          {Icon && (
            <>
              <Icon
                className="gc-icon"
                x={step.x + step.w - 14 - textWidth(label, 13) - 20}
                y={step.y + 11}
                width={14}
                height={14}
              />
              <text className="gc-state" x={step.x + step.w - 14} y={step.y + 22}>
                {label}
              </text>
            </>
          )}
          {step.countLine && status?.progress && (
            <text className="gc-detail gc-count" x={step.x + 14} y={step.y + 42}>
              {status.progress}
            </text>
          )}
          {step.lines.map((line, index) => (
            <text key={line} className="gc-detail" x={step.x + 14} y={detailTop + index * 16}>
              {line}
            </text>
          ))}
        </>
      ) : (
        <>
          {Icon && (
            <Icon
              className="gc-icon"
              x={step.x + step.w / 2 - 7}
              y={step.y + 7}
              width={14}
              height={14}
            />
          )}
          <text
            className="gc-title is-short"
            x={step.x + step.w / 2}
            y={step.y + (Icon ? 38 : step.h / 2 + 5)}
          >
            {step.short}
          </text>
        </>
      )}
    </g>
  );
}

/** Whether an element's content is wider than the element, kept current as either resizes. */
function useOverflows<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setOverflows(node.scrollWidth > node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return { ref, overflows };
}

/**
 * A graph as a flow chart. With `states` each step shows where a plan stands on it, and `open`
 * gives a step with somewhere to go a button over its box. The chart draws at its own size, so
 * its text stays at 12 px or more, and scrolls sideways in a narrower column.
 */
export function GraphChart<Id extends string>({
  layout,
  title,
  states,
  open,
  describeEdges = false,
}: {
  layout: GraphLayout<Id>;
  /** Names the chart for screen readers. */
  title: string;
  states?: Record<Id, StepStatus> | null;
  open?: StepOpen<Id>;
  describeEdges?: boolean;
}) {
  // An id from useId holds colons, which a url() reference does not take.
  const arrow = `gc-arrow-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const { width, height, steps, edges, group, size } = layout;
  const scroll = useOverflows<HTMLDivElement>();
  const titles = describeEdges ? new Map(steps.map((step) => [step.id, step.title])) : null;
  const pct = (value: number, of: number) => `${(value / of) * 100}%`;
  const targets =
    open && states
      ? steps.flatMap((step) => {
          const target = open(step, states[step.id]);
          return target ? [{ step, ...target }] : [];
        })
      : [];
  // The compact chart shows a state as an icon only. Its scroll area names every state and takes
  // focus, so a keyboard reaches the states of steps that have no button.
  const named =
    states && size === 'compact'
      ? `${title}. ${steps.map((step) => `${step.title}: ${stateWords[states[step.id].state]}`).join(', ')}.`
      : title;
  return (
    <figure className={`gc gc-${size}`}>
      {/* A chart wider than its column scrolls, and the keyboard reaches the scroll area itself
          so the arrow keys move it. The area carries the chart's one name, so focus on it says
          which chart moves. */}
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset groups form controls, and this is a chart */}
      <div
        ref={scroll.ref}
        className="gc-scroll"
        role="group"
        aria-label={named}
        {...(scroll.overflows || named !== title ? { tabIndex: 0 } : {})}
      >
        <div className="gc-canvas" style={{ width, height }}>
          <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
            <defs>
              <marker
                id={arrow}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M0 0 L8 4 L0 8 z" className="gc-arrowhead" />
              </marker>
            </defs>
            {group && (
              <g className="gc-group">
                <rect x={group.x} y={group.y} width={group.w} height={group.h} rx={10} />
                <text x={group.x + 10} y={group.y + 14}>
                  Each slice
                </text>
              </g>
            )}
            {edges.map((edge) => (
              <g
                key={`${edge.from}-${edge.to}-${edge.back ? 'back' : 'on'}`}
                className={edge.back ? 'gc-edge is-back' : 'gc-edge'}
              >
                <path d={edge.path} markerEnd={`url(#${arrow})`} />
                {edge.label && edge.labelAt && (
                  <text x={edge.labelAt.x + 10} y={edge.labelAt.y + 4}>
                    {edge.label}
                  </text>
                )}
              </g>
            ))}
            {steps.map((step) => (
              <StepBox key={step.id} step={step} status={states?.[step.id] ?? null} />
            ))}
          </svg>
          {targets.map(({ step, label, open: go }) => (
            <button
              key={step.id}
              type="button"
              className="gc-hit"
              aria-label={label}
              title={label}
              style={{
                left: pct(step.x, width),
                top: pct(step.y, height),
                width: pct(step.w, width),
                height: pct(step.h, height),
              }}
              onClick={go}
            />
          ))}
        </div>
      </div>
      <ol className="th-sr">
        {steps.map((step) => {
          const status = states?.[step.id];
          const next = titles
            ? edges
                .filter((edge) => edge.from === step.id)
                .map((edge) => `${titles.get(edge.to)}${edge.label ? ` (${edge.label})` : ''}`)
                .join(', ')
            : '';
          return (
            <li key={step.id}>
              {step.title}
              {step.perSlice && ', for each slice'}
              {status &&
                `: ${stateWords[status.state]}${status.progress ? `, ${status.progress}` : ''}`}
              . {step.detail}
              {next && ` Next: ${next}.`}
            </li>
          );
        })}
      </ol>
    </figure>
  );
}

/** What the plan's steps can open in the thread: a step's turn, or the Work tab for its checks. */
const threadOpen =
  (onOpenTurn: (turnId: string) => void, onOpenWork: () => void): StepOpen =>
  (step, status) => {
    const state = stateWords[status.state].toLowerCase();
    if (status.turnId) {
      const turnId = status.turnId;
      return { label: `${step.title}, ${state}. Show its turn.`, open: () => onOpenTurn(turnId) };
    }
    if (status.work)
      return { label: `${step.title}, ${state}. Show it in the Work tab.`, open: onOpenWork };
    return null;
  };

/**
 * The graph a recipe run's plans follow, and the recipe's own check commands. The runner resolves
 * the saved version's own graph with the thread's crew as it stands, so the chart reads that
 * version. When that read fails, the chart falls back to the graph the run recorded, with its
 * defaults written in from the recipe's crew, and `recorded` says what failed.
 */
type RunGraph =
  | { state: 'none' }
  | { state: 'reading' }
  | { state: 'failed'; reason: string }
  | {
      state: 'read';
      graph: PlanRecipeGraph | null;
      own: readonly string[];
      recorded: string | null;
    };

/** The sentence an error carries, or `fallback` when it carries none. */
export const reasonOf = (error: unknown, fallback = 'No reason was given.') =>
  error instanceof Error && error.message.trim() ? error.message : fallback;

/** The recipe run's graph, read only when the plan's pick names a recipe. */
function useRunGraph(source: ThreadSource, taskId: string, wanted: boolean): RunGraph {
  const [read, setRead] = useState<{ taskId: string; value: RunGraph } | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const done = (value: RunGraph) => {
      if (live) setRead({ taskId, value });
    };
    readThreadRun(source, taskId).then(
      async ({ runs: [run] }) => {
        if (!run) return done({ state: 'read', graph: null, own: [], recorded: null });
        const saved = await readRecipe(source, {
          projectId: run.projectId,
          recipeId: run.recipeId,
          version: run.version,
        }).then(
          (one) => one.saved ?? 'The saved version is not in the project.',
          (error: unknown) => reasonOf(error, 'The saved version could not be read.'),
        );
        done(
          typeof saved === 'string'
            ? { state: 'read', graph: run.policy ?? null, own: [], recorded: saved }
            : {
                state: 'read',
                graph: saved.graph ?? null,
                own: saved.checks.map((check) => check.command),
                recorded: null,
              },
        );
      },
      (error: unknown) =>
        done({ state: 'failed', reason: reasonOf(error, 'The recipe run could not be read.') }),
    );
    return () => {
      live = false;
    };
  }, [source, taskId, wanted]);
  if (!wanted) return { state: 'none' };
  return read?.taskId === taskId ? read.value : { state: 'reading' };
}

/** The name of the graph a plan runs: a catalog graph's, Recipe, or Crew for the crew's steps. */
export const planGraphName = (plan: Pick<ChatPlanState, 'graph'>) =>
  plan.graph ? graphName(plan.graph) : 'Crew';

const NO_COMMANDS: readonly string[] = [];

/** A thread with a plan to draw and a crew to draw it for. */
export type PlannedThread = Pick<ChatThread, 'flightMode' | 'checks'> & {
  plan: ChatPlanState;
  crew: ChatCrew;
};

/**
 * The steps and live states of a plan, from what the thread already holds. Its gates are the
 * checks the controller runs at each stage on this thread.
 */
function usePlanGraph(
  thread: PlannedThread,
  recipe: PlanRecipeGraph | null,
  own: readonly string[],
  turns: readonly PlanTurn[],
  size: GraphLayout['size'],
  catalog: ChatCatalogRead | null,
) {
  const { plan, crew, checks, flightMode } = thread;
  const policy = useMemo(
    () =>
      stagePolicy(
        chartPolicy(plan, crew, recipe, catalog ?? undefined),
        checks?.items ?? [],
        own,
        plan.slices,
        resolvedGraphSlices(plan, turns),
      ),
    [plan, crew, recipe, checks?.items, own, turns, catalog],
  );
  // A full chart keeps a line for the slice count once a plan of several slices has started.
  const counts = size === 'full' && plan.slices.length > 1 && !beforeRun(plan);
  const layout = useMemo(() => graphLayout(policy, size, counts), [policy, size, counts]);
  const states = useMemo(
    () =>
      planStates(layout.steps, {
        plan,
        policy,
        turns,
        runs: checks?.runs ?? [],
        manual: flightMode === 'manual',
      }),
    [layout, plan, policy, turns, checks, flightMode],
  );
  return { layout, states };
}

/**
 * A plan's chart with its live state, and the lines that say where its graph came from. The
 * thread and the Graphs card both draw a plan through this.
 */
export function PlanChart({
  source,
  taskId,
  thread,
  turns,
  size,
  title,
  open,
}: {
  source: ThreadSource;
  taskId: string;
  thread: PlannedThread;
  turns: readonly PlanTurn[];
  size: GraphLayout['size'];
  /** Names the chart for screen readers. */
  title: string;
  open?: StepOpen;
}) {
  const run = useRunGraph(source, taskId, thread.plan.graph?.rule === 'recipe');
  const recipe = run.state === 'read' ? run.graph : null;
  // Without the version the recipe's own checks are unknown. Counting every thread check as the
  // recipe's draws a recorded stage list as it stands, and the note says a check may be missing.
  const items = thread.checks?.items;
  const fallback = useMemo(() => items?.map((item) => item.command) ?? NO_COMMANDS, [items]);
  const own = run.state !== 'read' ? NO_COMMANDS : run.recorded !== null ? fallback : run.own;
  const { catalog } = useCatalog(
    thread.crew.tiered || recipe?.final ? source : undefined,
    taskId,
    taskId,
  );
  const { layout, states } = usePlanGraph(thread, recipe, own, turns, size, catalog);
  if (run.state === 'reading') return <p className="gc-note">Reading the recipe run's graph.</p>;
  if (run.state === 'failed') return <p className="gc-note is-gap">{run.reason}</p>;
  return (
    <>
      {size === 'full' && thread.plan.graph && (
        <p className="gc-note">{graphLine(thread.plan.graph)}</p>
      )}
      {run.state === 'read' && run.recorded !== null && (
        <p className="gc-note">
          The recipe version this run started from could not be read. {run.recorded} The chart shows
          the graph the run recorded. The recipe's checks could not be read, so a check switched on
          in the thread may also run at a gate.
        </p>
      )}
      {!states && (
        <p className="gc-note">
          The turns of this plan are older than the thread read, so the chart shows its steps
          without their state.
        </p>
      )}
      <GraphChart layout={layout} title={title} states={states} open={open} />
    </>
  );
}

/**
 * The compact chart of the thread's plan, under its card. Each step with a turn scrolls the thread
 * to it, a check or a merge opens the Work tab, and Open full size shows the chart in Settings.
 */
export function PlanGraph({
  source,
  taskId,
  thread,
  turns,
  onOpenTurn,
  onOpenWork,
  onOpenFull,
}: {
  source: ThreadSource;
  taskId: string;
  thread: PlannedThread;
  turns: readonly PlanTurn[];
  onOpenTurn: (turnId: string) => void;
  onOpenWork: () => void;
  onOpenFull?: () => void;
}) {
  const name = planGraphName(thread.plan);
  return (
    <section className="gc-plan" aria-label={`Graph: ${name}`}>
      <header className="gc-plan-head">
        <h4>Graph: {name}</h4>
        {onOpenFull && (
          <button type="button" className="th-pill th-outline" onClick={onOpenFull}>
            <Maximize2 size={12} aria-hidden="true" />
            Open full size
          </button>
        )}
      </header>
      <PlanChart
        source={source}
        taskId={taskId}
        thread={thread}
        turns={turns}
        size="compact"
        title={`${name} graph of this plan`}
        open={threadOpen(onOpenTurn, onOpenWork)}
      />
    </section>
  );
}
