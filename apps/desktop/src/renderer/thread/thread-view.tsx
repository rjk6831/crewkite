import type {
  AccountSet,
  ChatAttachment,
  ChatCatalogRead,
  ChatModelSelection,
  WorkspaceState,
} from '@crewkite/contracts';
import { GitBranch, PanelRight } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { familyName } from '../components.tsx';
import { ExtensionThreadActions } from '../extension-slots.tsx';
import { PlanGraph } from '../graphs/graph-chart.tsx';
import { provide } from '../palette/actions.ts';
import { ShareDialog } from '../palette/share-dialog.tsx';
import { effectiveAccount, handAssigned, isSecondAccount } from '../settings/connection-view.ts';
import { composerPick } from '../settings/preferences.ts';
import { useConnections } from '../settings/use-catalog.ts';
import { OutputLimitControl, RerunControl, TryWith } from './cards.tsx';
import { ChecksCard } from './checks-card.tsx';
import {
  askFamily,
  cancelPlan,
  configureThread,
  handoffThread,
  removeSideQuestion,
  resolvePermission,
  retryTurn,
  runPlan,
  sendMessage,
  setPlanGraph,
  setPlanSliceSet,
  steerMessage,
  stopTurn,
  type ThreadSource,
} from './commands.ts';
import { Composer, type ComposerHandle, composerDefault, type SendInput } from './composer.tsx';
import { EmptyThread } from './empty-thread.tsx';
import { FamilyMark } from './family-mark.tsx';
import { tryWithChoices } from './file-fit.ts';
import { BudgetStopCard, LimitOfferCard, SetPauseCard, useBudgetStop } from './handoff-card.tsx';
import { limitOffer } from './handoff-offer.ts';
import type { HistoryFind } from './history-reveal.ts';
import { Inspector, type InspectorTab } from './inspector.tsx';
import {
  MessageList,
  modelLine,
  type ReadingPosition,
  type Reveal,
  StartingTurn,
} from './message-list.tsx';
import { catalogLabels, ModelLabels } from './model-labels.ts';
import { outputLimitLine } from './output-limit.ts';
import { planCard, planRow } from './plan-card.ts';
import { PlanCard } from './plan-card.tsx';
import { usePrepareDependencies, useThreadCopy } from './prepare-dependencies.tsx';
import { ProjectNotesProvider } from './project-notes.tsx';
import { QueuedList } from './queued-list.tsx';
import { SideBlock, SidePanel } from './side-block.tsx';
import {
  announcements,
  type LiveSignals,
  lastFamily,
  lastReply,
  lastUserMessage,
  liveSignals,
  newestTurnId,
  pausedQueueLine,
  reportedWindow,
  storedHistory,
  type ThreadItem,
  type ThreadSettings,
  triedFamilies,
  turnFiles,
} from './thread-state.ts';
import { ThreadTitle } from './thread-title.tsx';
import type { TurnIdentity, TurnView } from './turn-fold.ts';
import { threadStops, useUsageForecast } from './usage-stops.tsx';
import { useReveal } from './use-reveal.ts';
import { useThread } from './use-thread.ts';
import { copyNeed, HELD } from './work-view.ts';
import './thread.css';

export type ThreadTask = { id: string; title: string };

/**
 * The message that created a thread, kept by New thread so the thread opens with it in view and a
 * starting reply chip under it while the first read is on its way.
 */
export type FirstSend = {
  task: ThreadTask & { projectId: string };
  text: string;
  files: ChatAttachment[];
  selection: ChatModelSelection | null;
  /** Who answers the message: the orchestrator when the crew has one, else the builder. */
  answeredBy: TurnIdentity | null;
  at: string;
};

// Grey lines where the conversation will be while the thread opens. A read that is only slow
// never shows a failure; use-thread reports one after ten seconds of retries.
export function OpeningThread() {
  return (
    <div className="th-skeleton" role="status" aria-label="Opening thread">
      <i />
      <i />
      <i />
    </div>
  );
}

// A change in the number of edited files or finished turns asks the Changes tab to read again.
function changeCount(items: ReturnType<typeof useThread>['items']) {
  let count = 0;
  for (const item of items)
    if (item.kind === 'turn') {
      if (item.turn.ended) count += 1;
      for (const block of item.turn.blocks) if (block.kind === 'tool' && block.diff) count += 1;
    }
  return count;
}

/** The thread inside its project's notes, which the chip and Save as note read. */
export function ThreadView(props: Parameters<typeof ThreadBody>[0]) {
  return (
    <ProjectNotesProvider source={props.source} projectId={props.projectId ?? null}>
      <ThreadBody {...props} />
    </ProjectNotesProvider>
  );
}

function ThreadBody({
  reading,
  source,
  task,
  projectId,
  projectName,
  header,
  preview,
  connection,
  refresh,
  find,
  first,
  onNewThread,
  onOpenSettings,
  onOpenGraph,
}: {
  source: ThreadSource;
  task: ThreadTask;
  reading?: React.RefObject<ReadingPosition | null>;
  /** The message this thread was just created with, shown at once in place of the skeleton. */
  first?: FirstSend | null;
  projectId?: string;
  projectName: string;
  header: WorkspaceState | null;
  preview: boolean;
  connection: string;
  refresh?: () => Promise<WorkspaceState>;
  /** A history search result to open at, scrolled to its turn with the match marked. */
  find?: HistoryFind | null;
  onNewThread?: () => void;
  onOpenSettings?: () => void;
  /** Shows the plan's graph full size in Settings, with its live state. */
  onOpenGraph?: () => void;
}) {
  const {
    reach,
    state,
    items,
    dispatch,
    error,
    activeTurn,
    wantsHistory,
    loadHistory,
    hasEarlier,
    loadEarlier,
    earlierNote,
    reload,
    retry,
  } = useThread(source, task.id, connection);
  const found = useReveal(find, items, state.loaded, reach);
  // A slice row in the Work tab opens its turn the way a search result does. Its nonces count down
  // from -1 and never repeat, so none matches a search result's, and a new search result takes
  // over from it.
  const [opened, setOpened] = useState<Reveal | null>(null);
  const opens = useRef(0);
  const openTurn = useCallback((turnId: string) => {
    opens.current -= 1;
    setOpened({ key: `turn:${turnId}`, terms: [], nonce: opens.current });
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search result clears the opened turn
  useEffect(() => setOpened(null), [find]);
  const reveal = opened ?? found;
  const [catalog, setCatalog] = useState<ChatCatalogRead | null>(null);
  const labels = useMemo(() => catalogLabels(catalog), [catalog]);
  const [inspector, setInspector] = useState<{
    open: boolean;
    tab: InspectorTab;
    focus: string | null;
    line?: number | null;
    /** The key of the side question opened on the side. */
    side?: string | null;
  }>({ open: false, tab: 'changes', focus: null });
  const [notice, setNotice] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  // The thread's own dependency copy. The Checks card, the Work tab and Accept's refusal share
  // one Prepare dependencies, so a click in one shows as running in the others.
  const { preparations, reload: readCopy } = useThreadCopy(source, task.id, state.thread);
  const preparing = usePrepareDependencies(source, task.id, readCopy);
  const systemLines = useMemo(
    () => state.messages.filter((message) => message.author.kind === 'system'),
    [state.messages],
  );
  const copy = useMemo(
    () => ({ preparations, lines: systemLines, preparing }),
    [preparations, systemLines, preparing],
  );
  const counter = useRef(0);
  const composer = useRef<ComposerHandle>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const thread = state.thread;
  // The first message shows as a pending bubble before the first paint, so a new thread never
  // opens on the skeleton. The stored message replaces it when the read lands.
  const firstSend = first?.task.id === task.id ? first : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once for the thread it opened
  useLayoutEffect(() => {
    if (!firstSend) return;
    dispatch({
      type: 'sending',
      pending: {
        localId: 'first-send',
        text: firstSend.text,
        files: firstSend.files,
        at: firstSend.at,
      },
    });
  }, []);
  // Until a reply row of its own shows, the first turn reads as starting on the model it went to.
  const starting =
    firstSend &&
    !items.some((item) => item.kind === 'turn' || item.kind === 'failure') &&
    (!state.loaded || activeTurn !== null) ? (
      <StartingTurn identity={firstSend.answeredBy} />
    ) : null;
  const changesKey = useMemo(() => changeCount(items), [items]);
  // A deleted side question keeps its row for usage, and the inspector never lists it.
  const turns = useMemo(
    () => Object.values(state.turnMeta).filter((turn) => !turn.removedAt),
    [state.turnMeta],
  );
  const offer = useMemo(() => limitOffer(state), [state]);
  // The thread's API connection is out of budget, so its next message would be refused unsent.
  const budgetStop = useBudgetStop(source, task.id, thread?.selection?.family ?? null);
  // Every provider in the set is capped. The card stays after Continue to say which set I chose.
  const pause = thread?.setPause ?? null;
  const [continued, setContinued] = useState<{ turnId: string | null; set: AccountSet } | null>(
    null,
  );
  const chosenSet =
    continued && (!pause || pause.turnId === continued.turnId) ? continued.set : null;

  // One polite live region says a reply finished or a permission request arrived. The first view
  // of a thread is the baseline and says nothing.
  const signals = useMemo(() => liveSignals(items), [items]);
  const seen = useRef<LiveSignals | null>(null);
  const [said, setSaid] = useState({ count: 0, text: '' });
  useEffect(() => {
    if (!state.loaded) return;
    const lines = announcements(seen.current, signals);
    seen.current = signals;
    if (lines.length > 0)
      setSaid((previous) => ({ count: previous.count + 1, text: lines.join(' ') }));
  }, [state.loaded, signals]);
  const lastMessage = useMemo(() => lastUserMessage(state), [state]);
  // Export and share are offered to the command palette while this thread is open. Main renders
  // the file through the controller and the person picks where it goes.
  const exportMarkdown = useCallback(async () => {
    if (!source.saveExport) {
      setNotice('Export needs the desktop app.');
      return;
    }
    try {
      const done = await source.saveExport({ taskId: task.id, format: 'markdown' });
      if (done === 'saved')
        setSaid((previous) => ({
          count: previous.count + 1,
          text: 'Saved the thread as Markdown.',
        }));
    } catch (failure) {
      setNotice(failure instanceof Error ? failure.message : 'The file was not saved.');
    }
  }, [source, task.id]);
  useEffect(
    () =>
      provide('exporter', { markdown: () => void exportMarkdown(), share: () => setSharing(true) }),
    [exportMarkdown],
  );

  const queued = thread?.queued;
  // The controller queues a message while the thread is busy. The queued list shows that one, so
  // the pending bubble is only for a message that starts now.
  const waits = activeTurn !== null || !!queued?.length || !!thread?.ownershipUnknown;
  const send = useCallback(
    async ({ text, files: added, selection }: SendInput) => {
      counter.current += 1;
      const localId = `local-${counter.current}`;
      // The composer stores each file under the thread as it is added.
      const files = added.flatMap((item) => (item.file ? [item.file] : []));
      if (!waits)
        dispatch({
          type: 'sending',
          pending: { localId, text, files, at: new Date().toISOString() },
        });
      try {
        await sendMessage(source, {
          taskId: task.id,
          text,
          files,
          ...(selection ? { selection } : {}),
        });
        setNotice(null);
      } catch (failure) {
        dispatch({ type: 'dismiss', localId });
        throw failure;
      }
    },
    [source, task.id, dispatch, waits],
  );
  // Stop ends the reply and keeps the queue, paused. Nothing goes into the composer.
  const stop = useCallback(async () => {
    if (!activeTurn) return;
    await stopTurn(source, { taskId: task.id, turnId: activeTurn });
  }, [source, task.id, activeTurn]);
  // While a reply runs, the controller stops it and starts this message with what the stopped
  // turn was doing. On a paused queue it starts this message at once.
  const sendNow = useCallback(
    (id: string) =>
      steerMessage(source, { taskId: task.id, messageId: id }).then(
        () => setNotice(null),
        (failure: unknown) =>
          setNotice(failure instanceof Error ? failure.message : 'The message was not sent.'),
      ),
    [source, task.id],
  );
  const dequeue = useCallback(
    (id: string) =>
      configureThread(source, { taskId: task.id, dequeue: id }).then(
        () => setNotice(null),
        (failure: unknown) =>
          setNotice(failure instanceof Error ? failure.message : 'The message was not removed.'),
      ),
    [source, task.id],
  );
  const resolve = useCallback(
    (turn: TurnView, requestId: string, choice: string) =>
      resolvePermission(source, { taskId: task.id, turnId: turn.id, requestId, choice }).then(
        () => undefined,
      ),
    [source, task.id],
  );
  const handoff = useCallback(
    async (selection: ChatModelSelection) => {
      await handoffThread(source, { taskId: task.id, selection, reason: 'manual' });
      await reload();
    },
    [source, task.id, reload],
  );
  // The controller can change more than the patch, such as automatic handoff on entering Glide.
  // Its chat.thread event brings the whole record; the patch shows at once until then.
  const configure = useCallback(
    (patch: ThreadSettings, refused?: () => void) =>
      configureThread(source, { taskId: task.id, ...patch }).then(
        () => {
          dispatch({ type: 'configured', patch });
          setNotice(null);
        },
        (failure: unknown) => {
          refused?.();
          setNotice(failure instanceof Error ? failure.message : 'The setting was not saved.');
        },
      ),
    [source, task.id, dispatch],
  );
  // Retry and Regenerate run the message that started the turn again, on the model the menu shows.
  const rerun = useCallback(
    async (
      turnId: string,
      mode: 'retry' | 'regenerate' | 'continue',
      selection: ChatModelSelection | null,
    ) => {
      await retryTurn(source, {
        taskId: task.id,
        turnId,
        mode,
        ...(selection ? { selection } : {}),
      });
      setNotice(null);
    },
    [source, task.id],
  );
  // The plan card reads thread.plan. Each button is one command, and the controller answers with
  // the plan's new state on its chat.thread event.
  const plan = thread?.plan ?? null;
  // The forecast of the unrun slices shows while Run plan is offered. It is read again when a slice
  // moves or a stop changes.
  const planForecast = useUsageForecast(
    source,
    task.id,
    true,
    plan && thread && planCard(plan, thread.flightMode).runPlan
      ? JSON.stringify([
          plan.planId,
          plan.slices.map((slice) => [slice.status, slice.assignment?.family]),
          threadStops(thread),
        ])
      : null,
  );
  // Each lane shows its account set once its provider has a second account (ADR 0077).
  const accounts = useConnections(source, null, task.id);
  const threadSet = thread?.accountSet ?? 1;
  const planSets = useMemo(() => {
    const families = (accounts?.connections ?? [])
      .filter(isSecondAccount)
      .map((value) => value.family);
    if (!accounts || !families.length) return null;
    // The thread's slot names a second account the way the composer's chip does, per provider.
    const hand = Object.fromEntries(
      families.map((family) => [
        family,
        handAssigned(
          {
            ...accounts,
            assignments: accounts.assignments.filter(
              (value) => value.role === 'thread' && value.family === family,
            ),
          },
          threadSet,
        ),
      ]),
    );
    const api = families.filter(
      (family) => effectiveAccount(accounts, threadSet, 'thread', family) === null,
    );
    const builder = accounts.assignments
      .filter((value) => value.role === 'builder')
      .map((value) => value.family);
    return {
      thread: threadSet,
      families,
      hand,
      held: { reads: api, writes: [...api, ...builder] },
    };
  }, [accounts, threadSet]);
  const planned = plan && thread && (
    <>
      <PlanCard
        plan={plan}
        flight={thread.flightMode}
        crew={thread.crew ?? null}
        sets={planSets}
        forecast={planForecast}
        onRun={async (input) => {
          // Run names the graph the card shows, so the controller never starts another.
          const graph = plan.graph ? { graphId: plan.graph.graphId } : {};
          await runPlan(source, { taskId: task.id, planId: plan.planId, ...graph, ...input });
          setNotice(null);
        }}
        onCancel={async () => {
          await cancelPlan(source, { taskId: task.id, planId: plan.planId });
          setNotice(null);
        }}
        onGraph={async (graphId) => {
          await setPlanGraph(source, { taskId: task.id, planId: plan.planId, graphId });
          setNotice(null);
        }}
        onSliceSet={async (sliceId, accountSet) => {
          await setPlanSliceSet(source, {
            taskId: task.id,
            planId: plan.planId,
            orchestratorTurnId: plan.orchestratorTurnId,
            sliceId,
            accountSet,
          });
          setNotice(null);
        }}
        onStop={async () => {
          if (activeTurn) await stop();
          else await cancelPlan(source, { taskId: task.id, planId: plan.planId });
        }}
      />
      {thread.crew && (
        <PlanGraph
          source={source}
          taskId={task.id}
          thread={{ ...thread, plan, crew: thread.crew }}
          turns={turns}
          onOpenTurn={openTurn}
          onOpenWork={() => setInspector({ open: true, tab: 'work', focus: null })}
          onOpenFull={onOpenGraph}
        />
      )}
    </>
  );
  const copyLine = useMemo(() => copyNeed(copy.preparations, copy.lines), [copy]);
  const checked = thread?.checks &&
    (thread.checks.runs.length > 0 ||
      thread.checks.ask ||
      copyLine ||
      preparing.busy ||
      preparing.line) && (
      <ChecksCard
        checks={thread.checks}
        copy={copyLine}
        preparing={preparing}
        onStop={async () => {
          const last = newestTurnId(state);
          if (last) await stopTurn(source, { taskId: task.id, turnId: last });
        }}
        onAnswer={async (requestId, choice) => {
          const last = newestTurnId(state);
          if (last)
            await resolvePermission(source, { taskId: task.id, turnId: last, requestId, choice });
        }}
      />
    );
  const replyId = useMemo(
    () => (activeTurn ? null : lastReply(state, items)),
    [activeTurn, state, items],
  );
  const newestId = useMemo(() => newestTurnId(state), [state]);
  const current = thread?.selection ?? null;
  const crewBuilder =
    thread?.crew?.members.find((member) => member.role === 'builder')?.selection ?? null;
  // The line is shown here unless the controller wrote the same line into the thread.
  const limitLine = (limit: Parameters<typeof outputLimitLine>[0]) => {
    const line = outputLimitLine(limit);
    return state.messages.some((message) => message.text === line) ? null : line;
  };
  // The plan card sits under the orchestrator turn that proposed it. See planRow.
  const planTurn = planRow(items, plan);
  const planInline = planTurn !== null;
  const openChanges = useCallback(
    (path: string) => setInspector({ open: true, tab: 'changes', focus: path }),
    [],
  );
  // A side question retries on the other connected families, one model each (ADR 0070).
  const sideChoices = (item: Extract<ThreadItem, { kind: 'side' }>) => {
    const newest = item.attempts[item.attempts.length - 1];
    return catalog
      ? tryWithChoices(catalog, triedFamilies(state, newest.id), [], thread?.handoffMode)
      : [];
  };
  const stopSide = useCallback(
    async (turnId: string) => {
      await stopTurn(source, { taskId: task.id, turnId });
    },
    [source, task.id],
  );
  const retrySide = useCallback(
    async (turnId: string, selection: ChatModelSelection, question: string) => {
      await askFamily(source, {
        taskId: task.id,
        family: selection.family,
        model: selection.model,
        question: question || 'Retry',
        retryOf: turnId,
      });
    },
    [source, task.id],
  );
  // Once the block is gone, focus goes to the composer, the next thing the person uses.
  const deleteSide = useCallback(
    async (turnId: string, key: string) => {
      await removeSideQuestion(source, { taskId: task.id, turnId });
      setInspector((current) =>
        current.side === key
          ? { ...current, side: null, tab: current.tab === 'side' ? 'changes' : current.tab }
          : current,
      );
      composer.current?.focus();
    },
    [source, task.id],
  );
  const openSide = useCallback(
    (key: string) => setInspector({ open: true, tab: 'side', focus: null, side: key }),
    [],
  );
  // Close takes the tab and its button away, so focus goes back to the composer.
  const closeSide = useCallback(() => {
    setInspector((current) => ({ ...current, tab: 'changes', side: null }));
    composer.current?.focus();
  }, []);
  const sideRow = (item: Extract<ThreadItem, { kind: 'side' }>) => (
    <SideBlock
      item={item}
      reveal={reveal?.key === item.key ? reveal.nonce : null}
      retryChoices={sideChoices(item)}
      onStop={stopSide}
      onRetry={(turnId, selection) => retrySide(turnId, selection, item.question)}
      onOpenSide={openSide}
      onDelete={(turnId) => deleteSide(turnId, item.key)}
      onResolve={resolve}
      onOpenChanges={openChanges}
    />
  );
  const sideOpen = items.find(
    (item): item is Extract<ThreadItem, { kind: 'side' }> =>
      item.kind === 'side' && item.key === inspector.side,
  );
  const sidePanel = sideOpen && (
    <SidePanel
      item={sideOpen}
      retryChoices={sideChoices(sideOpen)}
      onStop={stopSide}
      onRetry={(turnId, selection) => retrySide(turnId, selection, sideOpen.question)}
      onResolve={resolve}
      onOpenChanges={openChanges}
      onClose={closeSide}
    />
  );
  // A side question deleted elsewhere takes its tab with it.
  const sideGone = inspector.tab === 'side' && !sideOpen && state.loaded;
  useEffect(() => {
    if (sideGone) setInspector((current) => ({ ...current, tab: 'changes', side: null }));
  }, [sideGone]);
  const actions = (item: ThreadItem): ReactNode => {
    const controls = turnActions(item);
    if (!planInline || item.kind !== 'turn' || item.turn.id !== planTurn) return controls;
    return (
      <>
        {controls}
        {planned}
      </>
    );
  };
  const turnActions = (item: ThreadItem): ReactNode => {
    if (item.kind !== 'turn' && item.kind !== 'failure') return null;
    const turnId = item.kind === 'turn' ? item.turn.id : item.turnId;
    const note = item.kind === 'turn' ? state.historyNotes[turnId] : undefined;
    // The controller reruns only the newest turn, so an older failure offers nothing to run. A
    // failed plan slice is the exception: Retry runs that slice again from the plan, on the crew
    // builder unless another model is picked.
    const newest = turnId === newestId;
    const sliceId = state.turnMeta[turnId]?.slice;
    const slice = sliceId === undefined ? undefined : plan?.slices.find((s) => s.id === sliceId);
    const sliceRetry =
      !!slice &&
      slice.turnId === turnId &&
      plan?.phase !== 'running' &&
      (slice.status === 'failed' || slice.status === 'not-run');
    const retryable =
      sliceRetry ||
      (newest &&
        sliceId === undefined &&
        (item.kind === 'failure' || item.turn.status === 'stopped'));
    const regenerate = item.kind === 'turn' && turnId === replyId && sliceId === undefined;
    const rejected =
      newest && item.kind === 'failure' && item.failure.kind === 'attachment-rejected';
    const limit = item.kind === 'turn' && newest && item.turn.ended ? item.turn.outputLimit : null;
    // Until this thread's first Accept, the newest reply that edited files names the step after
    // it, so the way from a change to a branch is never a guess.
    const review =
      item.kind === 'turn' &&
      newest &&
      item.turn.ended &&
      sliceId === undefined &&
      !thread?.lastAcceptance &&
      item.turn.blocks.some((block) => block.kind === 'tool' && block.diff);
    // An orchestrator turn reruns on its own model. The thread's pick is the crew builder by then,
    // and a plan written on the builder's model is not the plan the crew asked for.
    const stored = state.turnMeta[turnId];
    const own = stored?.role === 'orchestrator' ? stored.selection : null;
    if (!note && !retryable && !regenerate && !limit && !review) return null;
    const choices =
      rejected && catalog
        ? tryWithChoices(
            catalog,
            triedFamilies(state, turnId),
            turnFiles(state, turnId).map((file) => file.mimeType),
            thread?.handoffMode,
          )
        : [];
    return (
      <div className="th-row th-turn-actions">
        {note && <p className="th-muted">{note}</p>}
        {review && !activeTurn && (
          <>
            <p className="th-muted">
              The edits wait in the scratch copy. Review them in Changes, then choose Accept to
              branch.
            </p>
            <button
              type="button"
              className="th-option"
              onClick={() => setInspector({ open: true, tab: 'changes', focus: null })}
            >
              Open Changes
            </button>
          </>
        )}
        {(retryable || regenerate) && !activeTurn && (
          <RerunControl
            label={regenerate ? 'Regenerate' : 'Retry'}
            catalog={catalog}
            current={sliceRetry ? (crewBuilder ?? current) : (own ?? current)}
            onRun={(selection) => rerun(turnId, regenerate ? 'regenerate' : 'retry', selection)}
          />
        )}
        {limit && !activeTurn && (
          <OutputLimitControl
            line={limitLine(limit)}
            onContinue={() => rerun(turnId, 'continue', null)}
          />
        )}
        {rejected && !activeTurn && (
          <TryWith choices={choices} onRun={(selection) => rerun(turnId, 'retry', selection)} />
        )}
      </div>
    );
  };
  // Focus inside the panel moves to the toolbar button first, so closing does not drop it.
  const closeInspector = useCallback(() => {
    if (document.activeElement?.closest('.th-inspector')) toggle.current?.focus();
    setInspector((current) => ({ ...current, open: false }));
  }, []);

  // A running turn is the usual reason to wait. These hold the queue after a turn has ended.
  const paused = !!thread?.queuePaused && activeTurn === null;
  // A provider busy in another thread holds a free thread only. Once a turn runs here, that turn
  // is what the queue waits on.
  const elsewhere = activeTurn === null ? state.queueWait : null;
  // The Work tab shows what holds the thread, and the release beside it.
  const held = thread?.ownershipUnknown
    ? `${HELD.join(' ')} Open the Work tab to see what holds it.`
    : paused
      ? pausedQueueLine(queued?.length ?? 0)
      : offer
        ? 'Waiting for a provider. Continue on another one above, or send another message.'
        : elsewhere;
  const badge = thread?.scratchReady
    ? 'Scratch copy'
    : thread?.base
      ? `Base ${thread.base.slice(0, 7)}`
      : 'No edits yet';
  // The read retries for ten seconds before it reports a failure, so a slow controller shows the
  // skeleton and nothing else.
  const empty = !state.loaded ? (
    error ? (
      <div className="th-empty" role="alert">
        <p>The thread could not be loaded.</p>
        <p className="th-muted">{error}</p>
        <button type="button" className="th-button" onClick={retry}>
          Try again
        </button>
      </div>
    ) : (
      <OpeningThread />
    )
  ) : (
    <EmptyThread
      family={(current ?? composerDefault(thread, catalog, firstSend?.selection))?.family}
      onPick={(text) => composer.current?.fill(text)}
    />
  );

  return (
    <ModelLabels.Provider value={labels}>
      <div className={inspector.open ? 'thread has-inspector' : 'thread'}>
        <section className="th-main" aria-label="Thread">
          <header className="th-bar">
            {thread?.selection && (
              <span className="th-bar-family" title={modelLine(thread.selection, labels)}>
                <FamilyMark family={thread.selection.family} />
                <span className="th-sr">{familyName(thread.selection.family)}</span>
              </span>
            )}
            <ThreadTitle source={source} task={task} />
            <span className="th-project">{projectName}</span>
            <ExtensionThreadActions source={source} taskId={task.id} />
            <span className="th-badge" title={thread?.base ?? 'No base commit yet'}>
              <GitBranch size={11} aria-hidden="true" />
              {badge}
            </span>
            <button
              ref={toggle}
              type="button"
              className="th-icon th-bar-toggle"
              aria-label="Toggle inspector"
              aria-pressed={inspector.open}
              title="Inspector"
              onClick={() => setInspector({ ...inspector, open: !inspector.open })}
            >
              <PanelRight size={16} aria-hidden="true" />
            </button>
          </header>
          <MessageList
            reading={state.loaded ? reading : undefined}
            items={items}
            empty={empty}
            footer={
              (starting ||
                (planned && !planInline) ||
                checked ||
                offer ||
                pause ||
                chosenSet ||
                budgetStop) && (
                <>
                  {starting}
                  {!planInline && planned}
                  {checked}
                  {(pause || chosenSet) && (
                    <SetPauseCard
                      key={pause?.turnId ?? 'chosen'}
                      source={source}
                      taskId={task.id}
                      set={thread?.accountSet ?? 1}
                      pause={pause}
                      chosen={chosenSet}
                      startAt={thread?.startAt}
                      handoffMode={thread?.handoffMode}
                      onContinued={(set) => setContinued({ turnId: pause?.turnId ?? null, set })}
                    />
                  )}
                  {budgetStop && (
                    <BudgetStopCard
                      key={budgetStop.connection.connectionId}
                      source={source}
                      taskId={task.id}
                      stop={budgetStop}
                      handoffMode={thread?.handoffMode}
                      onRaised={() => composer.current?.focus()}
                    />
                  )}
                  {offer && !pause && (
                    <LimitOfferCard
                      key={offer.turnId}
                      source={source}
                      taskId={task.id}
                      offer={offer}
                      startAt={thread?.startAt}
                    />
                  )}
                </>
              )
            }
            actions={actions}
            wantsHistory={wantsHistory}
            onTurnVisible={loadHistory}
            taskId={task.id}
            reveal={reveal}
            earlier={hasEarlier ? { onLoad: loadEarlier, note: earlierNote } : null}
            side={sideRow}
            onResolve={resolve}
            onOpenChanges={openChanges}
          />
          <QueuedList
            queued={queued ?? []}
            held={held}
            running={activeTurn !== null}
            paused={paused && !thread?.ownershipUnknown}
            onRemove={dequeue}
            onSendNow={sendNow}
          />
          <Composer
            ref={composer}
            key={task.id}
            source={source}
            taskId={task.id}
            thread={thread}
            running={activeTurn !== null}
            meter={{
              history: storedHistory(state),
              windowFor: (family, model) => reportedWindow(items, family, model),
            }}
            currentFamily={lastFamily(state, items)}
            blocked={connection === 'connected' ? null : 'Reconnect to the controller to send.'}
            notice={notice}
            onSend={send}
            onStop={stop}
            onPick={(selection) =>
              configure(
                thread?.crew
                  ? { selection, crew: composerPick(thread, selection, null).crew }
                  : { selection },
              )
            }
            onHandoff={handoff}
            onOpenCrew={() => setInspector({ open: true, tab: 'crew', focus: null })}
            onCatalog={setCatalog}
            localState={refresh ? { setup: header?.localSetup, refresh } : undefined}
            lastMessage={lastMessage}
            startSelection={firstSend?.selection ?? null}
            onNewThread={onNewThread}
            onOpenSettings={onOpenSettings}
            onOpenChanges={() => setInspector({ open: true, tab: 'changes', focus: null })}
          />
          {/* A zero-width mark on alternate lines lets the same sentence be read twice in a row. */}
          <p className="th-sr" role="status" aria-live="polite" aria-atomic="true">
            {said.text}
            {said.count % 2 === 0 ? '' : '\u200b'}
          </p>
        </section>
        {sharing && (
          <ShareDialog source={source} taskId={task.id} onClose={() => setSharing(false)} />
        )}
        {inspector.open && (
          <Inspector
            source={source}
            taskId={task.id}
            title={task.title}
            thread={thread}
            turns={turns}
            messages={state.messages}
            loaded={state.loaded}
            header={header}
            preview={preview}
            tab={inspector.tab}
            onTab={(tab) => setInspector({ ...inspector, tab })}
            onClose={closeInspector}
            changesKey={changesKey}
            focusPath={inspector.focus}
            focusLine={inspector.line ?? null}
            projectId={projectId ?? null}
            onFocus={(tab, focus, line) => setInspector({ open: true, tab, focus, line })}
            onOpenTurn={openTurn}
            onConfigure={configure}
            copy={copy}
            side={sidePanel || undefined}
          />
        )}
      </div>
    </ModelLabels.Provider>
  );
}
