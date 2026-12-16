import {
  type CatalogGraph,
  type ChatCatalogRead,
  catalogGraphs,
  type GraphGap,
  type GraphPolicy,
  PlanRecipesChangedSchema,
} from '@crewkite/contracts';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { readRecipe, readRecipes } from '../recipes/commands.ts';
import { runPolicy } from '../recipes/graph-model.ts';
import type { Workspace } from '../source.ts';
import type { ThreadSource } from '../thread/commands.ts';
import { planCard } from '../thread/plan-card.ts';
import type { ThreadState } from '../thread/thread-state.ts';
import { useThread } from '../thread/use-thread.ts';
import { catalogPreview } from './catalog-preview.ts';
import {
  catalogPolicy,
  catalogWords,
  type GraphLayout,
  graphCost,
  graphLayout,
  listWords,
  stateWords,
} from './graph-chart.ts';
import {
  GraphChart,
  PlanChart,
  type PlannedThread,
  planGraphName,
  reasonOf,
  type StepOpen,
} from './graph-chart.tsx';

// The Graphs view under Settings > Project > Harness: the six graphs CrewKite ships and the
// project's own, each a small flow chart that opens full size. The plan of the thread that was
// open when Settings opened shows here too, with its live state. Everything is read through the
// client: the recipe reads for the project's graphs and the thread read for the live plan.

/** A saved or built-in graph, with its policy or a catalog preview. */
type Listed = {
  key: string;
  name: string;
  notes: string[];
  policy: GraphPolicy | null;
  preview?: GraphGap;
  gap: string | null;
};

const roleList = (roles: readonly string[]) =>
  listWords(roles.map((role) => `${role === 'orchestrator' ? 'an' : 'a'} ${role}`));

function catalogItem(entry: CatalogGraph): Listed {
  const key = `catalog:${entry.id}`;
  if (entry.unsupported)
    return {
      key,
      name: entry.name,
      notes: [],
      policy: null,
      preview: entry.unsupported.needs,
      gap: `Catalog preview. Execution unavailable in this release. ${entry.unsupported.reason}`,
    };
  if (entry.featureLoopOnly)
    return {
      key,
      name: entry.name,
      notes: ['Starts from a saved feature loop.'],
      policy: null,
      preview: 'feature-list',
      gap: null,
    };
  return {
    key,
    name: entry.name,
    notes: [[catalogWords[entry.id], `Needs ${roleList(entry.roles)}.`].filter(Boolean).join(' ')],
    policy: catalogPolicy(entry),
    gap: null,
  };
}

function listedLayout(item: Listed, size: GraphLayout['size']): GraphLayout<string> | null {
  if (item.preview) return catalogPreview(item.preview, size);
  return item.policy ? graphLayout(item.policy, size) : null;
}

export type RecipeGraphs =
  | { state: 'reading' }
  | { state: 'read'; items: Listed[] }
  | { state: 'failed'; reason: string };

const UNREAD = 'Could not be read.';

/**
 * The saved recipes of the project whose saved version sets a graph, read one by one. A recipe
 * whose read fails stays in the list with the reason. A recipes event for this project reads them
 * again, and one for another project does not.
 */
export function useRecipeGraphs(
  source: ThreadSource | null,
  projectId: string,
  catalog?: ChatCatalogRead,
): RecipeGraphs {
  const [read, setRead] = useState<{ projectId: string; value: RecipeGraphs } | null>(null);
  const [changed, setChanged] = useState(0);
  useEffect(
    () =>
      source?.subscribe((event) => {
        if (event.type !== 'recipes.changed') return;
        const parsed = PlanRecipesChangedSchema.safeParse(event.payload);
        if (parsed.success && parsed.data.projectId === projectId) setChanged((count) => count + 1);
      }),
    [source, projectId],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: a recipes event reads them again
  useEffect(() => {
    if (!source || !projectId) return;
    let live = true;
    // shortcut: reads each saved recipe to find its graph. Upgrade: the list entry says whether
    // the saved version has one.
    readRecipes(source, projectId)
      .then((list) =>
        Promise.all(
          list.recipes.flatMap(({ record, name }) =>
            record
              ? [
                  readRecipe(source, { projectId, recipeId: record.id }).then(
                    (one): Listed[] => {
                      const recipe = one.saved;
                      if (!recipe?.graph) return [];
                      const policy = runPolicy(recipe, catalog);
                      return [
                        {
                          key: `recipe:${record.id}`,
                          name: recipe.name,
                          notes: [
                            `${recipe.description ? `${recipe.description} ` : ''}Recipe version ${
                              one.savedVersion
                            }, crew ${recipe.crew.name}.`,
                          ],
                          policy,
                          gap: null,
                        },
                      ];
                    },
                    (error: unknown): Listed[] => [
                      {
                        key: `recipe:${record.id}`,
                        name: name ?? record.id,
                        notes: [],
                        policy: null,
                        gap: `Could not be read. ${reasonOf(error)}`,
                      },
                    ],
                  ),
                ]
              : [],
          ),
        ),
      )
      .then(
        (items) => {
          if (live) setRead({ projectId, value: { state: 'read', items: items.flat() } });
        },
        (error: unknown) => {
          if (live)
            setRead({ projectId, value: { state: 'failed', reason: reasonOf(error, UNREAD) } });
        },
      );
    return () => {
      live = false;
    };
  }, [source, projectId, changed, catalog]);
  return read?.projectId === projectId ? read.value : { state: 'reading' };
}

const planned = (state: ThreadState | null): PlannedThread | null => {
  const thread = state?.thread;
  return thread?.plan && thread.crew ? { ...thread, plan: thread.plan, crew: thread.crew } : null;
};

type CardProps = {
  source: ThreadSource;
  workspace: Pick<Workspace, 'taskPages' | 'connection'>;
  projectId: string;
  /** The thread open when Settings opened. Its plan shows live while it is in this project. */
  threadId?: string;
  /** The project's recipe graphs, from `useRecipeGraphs`. */
  recipes: RecipeGraphs;
  /** A thread whose plan graph opens full size, as Open full size in the thread asks. */
  openPlanOf?: string | null;
  /** Called once the card took `openPlanOf`, so it opens only the one time. */
  onOpenedPlan?: () => void;
  onOpenThread?: (taskId: string) => void;
};
type Task = Workspace['taskPages'][string]['tasks'][number];
/** The open thread, read and kept current the way the thread view does it. */
type Live = { task: Task; state: ThreadState; error: string | null };

/**
 * All built-in graphs open full size. All graphs returns to the button that opened the chart.
 */
export function GraphsCard(props: CardProps) {
  const { workspace, projectId, threadId } = props;
  const task = workspace.taskPages[projectId]?.tasks.find(({ id }) => id === threadId) ?? null;
  return task ? <WithThread {...props} task={task} /> : <Graphs {...props} live={null} />;
}

function WithThread(props: CardProps & { task: Task }) {
  const { state, error } = useThread(props.source, props.task.id, props.workspace.connection);
  return <Graphs {...props} live={{ task: props.task, state, error }} />;
}

function Graphs({
  source,
  recipes,
  threadId,
  openPlanOf,
  onOpenedPlan,
  onOpenThread,
  live,
}: CardProps & { live: Live | null }) {
  const task = live?.task ?? null;
  const turnMeta = live?.state.turnMeta;
  const turns = useMemo(() => Object.values(turnMeta ?? {}), [turnMeta]);
  const plan = planned(live?.state ?? null);
  const catalog = useMemo(() => catalogGraphs().map(catalogItem), []);
  const runnable = catalog.filter((item) => item.policy);
  const openId = (key: string) => `graph-open-${key.replace(/[^a-z0-9-]/gi, '-')}`;
  const fromThread = !!openPlanOf && openPlanOf === threadId;
  const [opened, setOpened] = useState<string | null>(fromThread ? 'live' : null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the request is taken once, on mount
  useEffect(() => {
    if (openPlanOf) onOpenedPlan?.();
  }, []);
  // Focus follows the view: the heading of the graph that opened, also when the live plan arrives
  // after the card first drew, then on All graphs the button that opened it. A graph opened from
  // the thread goes back to the live plan's Open.
  const heading = useRef<HTMLHeadingElement>(null);
  const back = useRef<string | null>(fromThread ? openId('live') : null);
  const returning = useRef(false);
  const liveShown = opened === 'live' && !!plan;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the live heading draws when the plan arrives
  useLayoutEffect(() => {
    if (opened) heading.current?.focus();
    else if (returning.current) {
      returning.current = false;
      if (back.current) document.getElementById(back.current)?.focus();
    }
  }, [opened, liveShown]);
  const items = [...catalog, ...(recipes.state === 'read' ? recipes.items : [])];
  const shown = opened && opened !== 'live' ? items.find((item) => item.key === opened) : null;
  const fullChart = shown ? listedLayout(shown, 'full') : null;
  const openButton = (key: string, label: string) => (
    <button
      id={openId(key)}
      type="button"
      className="button secondary"
      aria-label={label}
      onClick={() => {
        back.current = openId(key);
        setOpened(key);
      }}
    >
      Open
    </button>
  );
  const notes = (item: Listed) => (
    <>
      {item.notes.map((note) => (
        <p key={note} className="gc-note">
          {note}
        </p>
      ))}
      {item.policy && <p className="gc-note">{graphCost(item.policy)}</p>}
      {item.gap && <p className="gc-note is-gap">{item.gap}</p>}
    </>
  );
  const close = (
    <button
      type="button"
      className="button secondary"
      onClick={() => {
        returning.current = true;
        setOpened(null);
      }}
    >
      <ArrowLeft size={14} aria-hidden="true" />
      All graphs
    </button>
  );
  const threadLink: StepOpen | undefined =
    onOpenThread && task
      ? (step, status) =>
          status.turnId || status.work
            ? {
                label: `${step.title}, ${stateWords[status.state].toLowerCase()}. Open the thread.`,
                open: () => onOpenThread(task.id),
              }
            : null
      : undefined;

  let body: ReactNode;
  if (opened === 'live' && task) {
    const name = plan ? planGraphName(plan.plan) : null;
    body = (
      <div className="gc-open">
        {close}
        {plan && name ? (
          <>
            <h3 ref={heading} tabIndex={-1}>
              {name}, the plan in {task.title}
            </h3>
            <p className="gc-note">{planCard(plan.plan, plan.flightMode).summary}</p>
            <PlanChart
              source={source}
              taskId={task.id}
              thread={plan}
              turns={turns}
              size="full"
              title={`${name} graph of the plan in ${task.title}`}
              open={threadLink}
            />
            {onOpenThread && (
              <button
                type="button"
                className="button secondary"
                onClick={() => onOpenThread(task.id)}
              >
                Open the thread
              </button>
            )}
          </>
        ) : live?.error ? (
          <p className="gc-note is-gap">
            The plan in {task.title} could not be read. {live.error}
          </p>
        ) : live?.state.thread ? (
          <p className="gc-note">{task.title} has no plan now.</p>
        ) : (
          <p className="gc-note">Reading the plan in {task.title}.</p>
        )}
      </div>
    );
  } else if (shown && fullChart) {
    body = (
      <div className="gc-open">
        {close}
        <h3 ref={heading} tabIndex={-1}>
          {shown.name}
        </h3>
        {notes(shown)}
        <GraphChart
          layout={fullChart}
          title={`${shown.name} graph${shown.preview ? ' preview' : ''}, full size`}
          describeEdges={!!shown.preview}
        />
      </div>
    );
  } else
    body = (
      <>
        {task && plan && (
          <>
            <h3 className="gc-list-head">Open thread</h3>
            <ul className="gc-list">
              <li className="gc-item">
                <div className="gc-item-head">
                  <h4>{planGraphName(plan.plan)}</h4>
                  {openButton('live', `Open the graph of the plan in ${task.title}`)}
                </div>
                <p className="gc-note">
                  Plan in {task.title}. {planCard(plan.plan, plan.flightMode).summary}
                </p>
                <PlanChart
                  source={source}
                  taskId={task.id}
                  thread={plan}
                  turns={turns}
                  size="compact"
                  title={`${planGraphName(plan.plan)} graph of the plan in ${task.title}`}
                  open={threadLink}
                />
              </li>
            </ul>
          </>
        )}
        <h3 className="gc-list-head">Built in</h3>
        <ul className="gc-list">
          {catalog.map((item) => (
            <GraphItem key={item.key} item={item} notes={notes(item)} open={openButton} />
          ))}
        </ul>
        <h3 className="gc-list-head">This project</h3>
        {recipes.state === 'reading' ? (
          <p className="gc-note">Reading.</p>
        ) : recipes.state === 'failed' ? (
          <p className="gc-note is-gap">Could not be read. {recipes.reason}</p>
        ) : recipes.items.length === 0 ? (
          <p className="gc-note">No saved recipe of this project sets a graph.</p>
        ) : (
          <ul className="gc-list">
            {recipes.items.map((item) => (
              <GraphItem key={item.key} item={item} notes={notes(item)} open={openButton} />
            ))}
          </ul>
        )}
      </>
    );
  return (
    <section className="st-card" aria-labelledby="settings-graphs">
      <header className="st-card-head">
        <h2 id="settings-graphs">Graphs</h2>
      </header>
      <p className="st-note">
        A graph is the order a plan's steps run in and who runs each one. Outside a recipe run, the
        controller picks{' '}
        {listWords(
          runnable.map((entry) => entry.name),
          'or',
        )}{' '}
        by the crew's roles. You can change the pick on the plan card before Run. A crew none of
        them fits runs a step for each role it has. A recipe run follows its saved graph or feature
        loop.
      </p>
      {body}
    </section>
  );
}

function GraphItem({
  item,
  notes,
  open,
}: {
  item: Listed;
  notes: ReactNode;
  open: (key: string, label: string) => ReactNode;
}) {
  const layout = useMemo(() => listedLayout(item, 'compact'), [item]);
  return (
    <li className="gc-item">
      <div className="gc-item-head">
        <h4>{item.name}</h4>
        {layout && open(item.key, `Open ${item.name}`)}
      </div>
      {notes}
      {layout && (
        <GraphChart
          layout={layout}
          title={`${item.name} graph${item.preview ? ' preview' : ''}`}
          describeEdges={!!item.preview}
        />
      )}
    </li>
  );
}
