import {
  allowsSubagents,
  type ChatCatalogRead,
  type ChatCrew,
  type ChatCrewChain,
  ChatCrewRoleSchema,
  type ChatFamily,
  type ChatFlightMode,
  type ChatHandoffMode,
  type ChatMessage,
  type ChatModelSelection,
  type ChatPermissionPolicy,
  type ChatRole,
  type ChatThread,
  type ChatTurn,
  type WorkspaceState,
} from '@crewkite/contracts';
import { ArrowRightLeft, RefreshCw, X } from 'lucide-react';
import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { AnalyticsView } from '../analytics-view.tsx';
import { familyName } from '../components.tsx';
import { useDesignSystems } from '../design/context.ts';
import { RULE_GROUP } from '../design/findings.ts';
import { DesignTab, useDesignFindings } from '../design/findings-tab.tsx';
import {
  ExtensionInspectorTab,
  extensionTabId,
  slotsOf,
  useExtensions,
} from '../extension-slots.tsx';
import { shortTime } from '../format-time.ts';
import { clientFor } from '../settings/client-status.tsx';
import { catalogForRole, type KeptAccount, roleFamilies } from '../settings/connection-view.ts';
import { CrewSelect, NamedBuilders, useCrewChoices } from '../settings/crews-card.tsx';
import { modelChoices, SelectionFields } from '../settings/general-card.tsx';
import { McpThreadMenu } from '../settings/mcp-card.tsx';
import {
  BALANCED_PERMISSIONS_NOTE,
  builderSelection,
  choiceNamed,
  crewFromPreset,
  crewRoleNames,
  flightModeInfo,
  flightModes,
  flightPreset,
  handoffModes,
  permissionInfo,
  permissionPolicies,
  READING_ROLES_NOTE,
} from '../settings/preferences.ts';
import { useProviderActions } from '../settings/provider-actions.ts';
import { useCatalog, useConnections, useConnectionsFailed } from '../settings/use-catalog.ts';
import { type UsageCard, UsageGauges } from '../usage-gauges.tsx';
import { usageCardFamily } from '../usage-presentation.ts';
import { AccountChoice, ApiBilling, useCrewBilling } from './api-billing.tsx';
import { ApiTotal, ApiUsage } from './api-usage.tsx';
import { ChangesPanel } from './changes-panel.tsx';
import { ChecksSettings } from './checks-card.tsx';
import { configureThread, runTests, type ThreadSource } from './commands.ts';
import type { DraftBillingControls } from './draft-billing.ts';
import { FamilyMark } from './family-mark.tsx';
import { nextProviders, type OfferChoice } from './handoff-offer.ts';
import { modelLine } from './message-list.tsx';
import { effortMark } from './model-picker.tsx';
import type { ThreadSettings } from './thread-state.ts';
import { inspectorCards, useUsageClock } from './usage-cards.ts';
import { xaiStopNotes } from './usage-stop-notes.ts';
import { RoleStops, stopEditor, ThreadStops, useUsageForecast } from './usage-stops.tsx';
import './crew.css';
import { Select } from '../select.tsx';
import { useModelLabel } from './model-labels.ts';
import type { ThreadCopy } from './prepare-dependencies.tsx';
import { InfoMark, RoleInfo } from './role-info.tsx';
import { SubagentSwitch } from './subagent-switch.tsx';
import { CrewNow, WorkTab } from './work-tab.tsx';
import { crewActivity } from './work-view.ts';

export type InspectorTab =
  | 'changes'
  | 'work'
  | 'design'
  | 'usage'
  | 'analytics'
  | 'crew'
  | 'thread'
  | 'side'
  | `ext:${string}`;
const tabs: { id: InspectorTab; label: string }[] = [
  { id: 'changes', label: 'Changes' },
  { id: 'work', label: 'Work' },
  { id: 'design', label: 'Design' },
  { id: 'usage', label: 'Usage' },
  { id: 'analytics', label: 'Analytics' },
  { id: 'crew', label: 'Crew' },
  { id: 'thread', label: 'Thread' },
];
/** The tabs a new thread has before its first send. The others need a thread record. */
export const draftTabs: readonly InspectorTab[] = ['crew', 'thread'];
const roleNames: Record<ChatRole, string> = {
  assistant: 'Assistant',
  reviewer: 'Reviewer',
  advisor: 'Advisor',
  challenger: 'Challenger',
  fixer: 'Fixer',
  orchestrator: 'Orchestrator',
  ask: 'Side question',
};

// The chosen width is a local preference. Storage can be blocked, and the panel falls back to the
// default width when it is.
const widthKey = 'crewkite-inspector-width-v1';
const minWidth = 320;
const threadMinWidth = 520;
const keyStep = 16;
const narrowWindow = 1180;

// A narrow window keeps the smaller default so the thread still has room beside the panel.
const defaultWidth = (viewport: number) => (viewport <= narrowWindow ? 320 : 380);

function readWidth(): number | null {
  try {
    const width = Number.parseInt(localStorage.getItem(widthKey) ?? '', 10);
    return Number.isFinite(width) ? width : null;
  } catch {
    return null;
  }
}
function writeWidth(width: number | null) {
  try {
    if (width === null) localStorage.removeItem(widthKey);
    else localStorage.setItem(widthKey, String(width));
  } catch {}
}

/**
 * The thread and the panel share the window less the navigation rail. The panel stops where the
 * thread would drop below its minimum, which at the 1080 px window minimum with the rail open is
 * 360 px. Room too narrow for both keeps the panel at its own minimum. The chosen value stays as
 * picked, so a wider window or a collapsed rail gets the panel back at the width the person set.
 */
function useInspectorWidth(panel: RefObject<HTMLElement | null>) {
  const [chosen, setChosen] = useState<number | null>(readWidth);
  const [room, setRoom] = useState(() => window.innerWidth);
  // Measured before paint, so a saved width never shows wider than the room allows. The rail has
  // its own widths per window size and when collapsed, so the room is read from the layout.
  useLayoutEffect(() => {
    const area = panel.current?.parentElement;
    if (!area) return;
    const measure = () => setRoom(area.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [panel]);
  const max = Math.max(minWidth, room - threadMinWidth);
  const clamp = (width: number) => Math.min(Math.max(Math.round(width), minWidth), max);
  return {
    width: clamp(chosen ?? defaultWidth(window.innerWidth)),
    min: minWidth,
    max,
    // A drag changes the width on every move and saves it once, when the pointer is released.
    preview: (next: number) => setChosen(clamp(next)),
    save: (next: number | null) => {
      const value = next === null ? null : clamp(next);
      setChosen(value);
      writeWidth(value);
    },
  };
}

function ResizeHandle({
  width,
  min,
  max,
  onPreview,
  onSave,
}: {
  width: number;
  min: number;
  max: number;
  onPreview: (width: number) => void;
  onSave: (width: number | null) => void;
}) {
  const drag = useRef<{ x: number; start: number; latest: number | null } | null>(null);
  const [dragging, setDragging] = useState(false);
  const begin = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, start: width, latest: null };
    setDragging(true);
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    // The panel sits on the right, so moving the pointer left makes it wider.
    const wanted = Math.round(drag.current.start + drag.current.x - event.clientX);
    const next = Math.min(Math.max(wanted, min), max);
    drag.current.latest = next;
    onPreview(next);
  };
  const end = () => {
    if (!drag.current) return;
    // A click or a double-click never moves the pointer, and it must not pin the default width.
    if (drag.current.latest !== null) onSave(drag.current.latest);
    drag.current = null;
    setDragging(false);
  };
  const press = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // The handle is on the left edge, so Left moves the edge left and widens the panel.
    const target: Record<string, number> = {
      ArrowLeft: width + keyStep,
      ArrowRight: width - keyStep,
      Home: min,
      End: max,
    };
    if (!Object.hasOwn(target, event.key)) return;
    event.preventDefault();
    onSave(target[event.key]);
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: a separator that takes focus and keys is a window splitter, which <hr> cannot be
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize inspector"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      className={dragging ? 'th-resize is-dragging' : 'th-resize'}
      title="Drag to resize. Double-click to reset."
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      // The capture can end without a pointerup reaching the handle, for example when the button
      // is released outside the window. The drag ends with it, so a later hover never resizes.
      onLostPointerCapture={end}
      onDoubleClick={() => onSave(null)}
      onKeyDown={press}
    />
  );
}

/**
 * Which edges of a scrolling row hide tabs, so the row can fade there. More tabs than the panel
 * holds would otherwise end at a hard cut that reads as the last tab.
 */
function useOverflowEdges(row: RefObject<HTMLElement | null>, layout: string) {
  const [edges, setEdges] = useState<'none' | 'start' | 'end' | 'both'>('none');
  // biome-ignore lint/correctness/useExhaustiveDependencies: layout names the tabs, so a new tab measures again
  useLayoutEffect(() => {
    const node = row.current;
    if (!node) return;
    const measure = () => {
      const start = node.scrollLeft > 1;
      const end = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
      setEdges(start && end ? 'both' : start ? 'start' : end ? 'end' : 'none');
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const child of node.children) observer.observe(child);
    node.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      node.removeEventListener('scroll', measure);
    };
  }, [row, layout]);
  return edges;
}

const refreshFamilies = ['google', 'openai', 'anthropic'] as const;

function UsageTab({
  source,
  header,
  preview,
}: {
  source: ThreadSource;
  header: WorkspaceState | null;
  preview: boolean;
}) {
  const { catalog } = useCatalog(source, header);
  const connections = useConnections(source, header);
  const failed = useConnectionsFailed(source);
  const now = useUsageClock(header?.usage ?? [], preview);
  // The same quota commands the Settings cards send. The workspace reads its snapshot again on
  // the reader events they cause, so the gauges below update without a reload here.
  const actions = useProviderActions({ metadataCommand: (input) => source.command(input) });
  if (!header) return <p className="th-muted">Usage is not available yet.</p>;
  const { groups, familyOf } = inspectorCards(header, catalog, connections, now);
  // Each provider's Refresh sits in its own card's header, as a small icon button.
  const refresh = (card: UsageCard) => {
    const found = usageCardFamily(card.id, familyOf);
    const family = refreshFamilies.find((value) => value === found);
    if (!family) return null;
    const { label, reader, cooldownSeconds } = clientFor(header, family, now);
    if (!reader) return null;
    const reading = reader.readState === 'intent' || reader.readState === 'owned';
    const message = actions.messages[family];
    return (
      <button
        type="button"
        className="usage-refresh"
        aria-label={reading ? `Reading ${label} usage` : `Refresh ${label} usage`}
        disabled={
          preview ||
          !reader.available ||
          actions.busy[family] ||
          reading ||
          reader.readState === 'unknown' ||
          cooldownSeconds > 0
        }
        title={
          message ??
          (cooldownSeconds > 0 ? `Refresh available in ${cooldownSeconds}s.` : 'Refresh usage')
        }
        onClick={() =>
          void (family === 'anthropic' ? actions.refreshAnthropic() : actions.observeUsage(family))
        }
      >
        <RefreshCw size={13} aria-hidden="true" className={reading ? 'is-spinning' : undefined} />
      </button>
    );
  };
  const notes = refreshFamilies.flatMap((family) =>
    actions.messages[family] ? [actions.messages[family]] : [],
  );
  return (
    <>
      {failed && (
        <p className="th-muted" role="status">
          Account and API usage could not be read.
        </p>
      )}
      {notes.map((note) => (
        <p key={note} className="th-muted" role="status">
          {note}
        </p>
      ))}
      {groups.length === 0 ? (
        <p className="th-muted">
          No provider usage has been read yet. Connect a provider in Settings.
        </p>
      ) : (
        <div className="th-provider-usage">
          {groups.map(({ family, cards, apis }) => (
            <section key={family} className="th-usage-group" aria-label={familyName(family)}>
              {cards.length > 0 && (
                <UsageGauges
                  cards={cards}
                  nowMs={now}
                  action={refresh}
                  label={`${familyName(family)} allowance`}
                />
              )}
              {connections && apis.length > 0 && <ApiUsage read={connections} apis={apis} />}
            </section>
          ))}
          {connections && groups.some((group) => group.apis.length > 0) && (
            <ApiTotal read={connections} />
          )}
        </div>
      )}
    </>
  );
}

const stateLabels: Record<ChatTurn['state'], string> = {
  queued: 'Queued',
  running: 'Running',
  'waiting-permission': 'Waiting',
  done: 'Done',
  stopped: 'Stopped',
  failed: 'Failed',
};

// The stored stop reason is exact. A turn written before it existed falls back to the failure.
function turnState(turn: ChatTurn): { label: string; tone: string } {
  const limited = turn.stopReason
    ? turn.stopReason === 'limit'
    : turn.failure?.kind === 'usage-limit';
  if (
    turn.state === 'failed' &&
    turn.failure?.kind === 'usage-limit' &&
    turn.failure.stage === 'launch'
  )
    return { label: 'Held before send', tone: 'limit' };
  if (turn.stopReason === 'held') return { label: 'Held while you were away', tone: 'failed' };
  if (turn.state === 'failed' && limited) return { label: 'Limit reached', tone: 'limit' };
  if (turn.failure?.kind === 'stopped') return { label: 'Stopped', tone: 'stopped' };
  return { label: stateLabels[turn.state], tone: turn.state };
}

const asked = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

type TurnGroup = { messageId: string; text: string | null; turns: ChatTurn[] };

// Turns in sequence order under the message each one answered. A rerun after a handoff answers the
// same message, so it lands in the same group as the turn that stopped.
function turnGroups(turns: readonly ChatTurn[], messages: readonly ChatMessage[]): TurnGroup[] {
  const texts = new Map(messages.map((message) => [message.id, message.text]));
  const groups = new Map<string, TurnGroup>();
  for (const turn of turns.toSorted((a, b) => a.sequence - b.sequence)) {
    const group = groups.get(turn.userMessageId) ?? {
      messageId: turn.userMessageId,
      text: texts.get(turn.userMessageId) ?? null,
      turns: [],
    };
    group.turns.push(turn);
    groups.set(turn.userMessageId, group);
  }
  return [...groups.values()];
}

// The effort the client reported on the reply beats the one the thread asked for.
function TurnRow({
  turn,
  reply,
  account,
}: {
  account?: string;
  turn: ChatTurn;
  reply: ChatMessage | undefined;
}) {
  const label = useModelLabel();
  const state = turnState(turn);
  const reported = reply?.author.kind === 'assistant' ? reply.author.effort : undefined;
  const effort = reported ?? turn.selection.effort;
  const model = modelLine({ ...turn.selection, effort }, label);
  return (
    <li className="th-turn">
      <div className="th-turn-line">
        <FamilyMark family={turn.selection.family} />
        <span className="th-turn-model" title={model}>
          {model}
        </span>
        {effortMark(effort, turn.state === 'running')}
        <span className={`th-turn-state is-${state.tone}`}>{state.label}</span>
      </div>
      <div className="th-turn-meta">
        <span>{roleNames[turn.role]}</span>
        {account && <span>{account}</span>}
        {turn.handoffFrom && (
          <span>
            <ArrowRightLeft size={11} aria-hidden="true" />
            From {familyName(turn.handoffFrom)}
          </span>
        )}
        {turn.endedAt && (
          <time dateTime={turn.endedAt} title={turn.endedAt}>
            Ended {shortTime(turn.endedAt)}
          </time>
        )}
      </div>
    </li>
  );
}

/**
 * The thread's handoff settings, the same on the Crew and Thread tabs: whether it moves by itself,
 * the order it tries providers in, and which one that order puts next. Glide turns the switch on
 * and the person can turn it off. The limit offer and the picker rank by the order too, so it stays
 * open with the switch off.
 */
function Handoff({
  thread,
  catalog,
  onConfigure,
}: {
  thread: ChatThread | null;
  /** The accounts this thread runs on, or null until they are read. */
  catalog: ChatCatalogRead | null;
  onConfigure: (patch: ThreadSettings, refused?: () => void) => void;
}) {
  const mode = handoffModes.find(({ id }) => id === thread?.handoffMode) ?? handoffModes[0];
  const next = catalog && thread?.selection ? nextProviders(catalog, thread) : null;
  return (
    <div className="th-handoff">
      <label className="th-toggle">
        <input
          type="checkbox"
          checked={thread?.autoHandoff ?? false}
          disabled={!thread}
          onChange={(event) => onConfigure({ autoHandoff: event.target.checked })}
        />
        Continue on another provider when a limit is reached
      </label>
      <label>
        Handoff order
        <Select
          value={mode.id}
          title={mode.title}
          disabled={!thread}
          onChange={(event) => onConfigure({ handoffMode: event.target.value as ChatHandoffMode })}
        >
          {handoffModes.map((item) => (
            <option key={item.id} value={item.id} title={item.title}>
              {item.label}
            </option>
          ))}
        </Select>
      </label>
      <p className="th-muted">{mode.title}</p>
      {next && thread?.selection && (
        <p className="th-muted">{nextLine(thread.selection.family, next)}</p>
      )}
    </div>
  );
}

const nextLine = (from: ChatFamily, next: readonly OfferChoice[]) =>
  next.length === 0
    ? `After ${familyName(from)}: no other connected provider is known to have allowance left.`
    : `After ${familyName(from)}, by the last readings: ${next
        .map(({ family, percent }) =>
          family === 'local'
            ? familyName(family)
            : `${familyName(family)} (${percent === null ? 'allowance unknown' : `${percent}% left`})`,
        )
        .join(', then ')}.`;

/** The Permissions control's explanation, the same on the Crew and Thread tabs. */
function PermissionNotes({
  thread,
  onConfigure,
}: {
  thread: ChatThread | null;
  onConfigure: (patch: ThreadSettings) => void;
}) {
  const policy =
    permissionPolicies.find(({ id }) => id === thread?.permissionPolicy) ?? permissionPolicies[0];
  return (
    <>
      <p className="th-muted">
        {thread?.flightMode === 'balanced' ? BALANCED_PERMISSIONS_NOTE : policy.title}
      </p>
      <p className="th-muted">{READING_ROLES_NOTE}</p>
      {/* The picker sends nothing for the policy it already shows. */}
      {thread?.permissionPolicy === 'ask' && (
        <>
          <button
            type="button"
            className="button secondary"
            onClick={() => onConfigure({ permissionPolicy: 'ask' })}
          >
            Ask each time again
          </button>
          <p className="th-muted">
            Takes back everything you allowed for this thread, and what you allowed for its project.
          </p>
        </>
      )}
    </>
  );
}

// The turns and messages come from the thread view's own state, which the stream keeps current and
// a failed reload leaves as it was. A read of its own would queue behind other controller reads,
// and one that timed out would empty the list.
function ThreadTab({
  source,
  header,
  taskId,
  thread,
  turns,
  messages,
  loaded,
  draft,
  draftBilling,
  onConfigure,
}: {
  source: ThreadSource;
  header: WorkspaceState | null;
  taskId: string;
  thread: ChatThread | null;
  turns: readonly ChatTurn[];
  messages: readonly ChatMessage[];
  loaded: boolean;
  /** A new thread before its first send. It has no record, sessions or turns yet. */
  draft: boolean;
  draftBilling?: DraftBillingControls;
  onConfigure: (patch: ThreadSettings, refused?: () => void) => void;
}) {
  const connections = useConnections(source, header)?.connections ?? [];
  function accountFor(turn: ChatTurn) {
    const family = turn.selection.family;
    if (family !== 'anthropic' && family !== 'openai') return;
    if (!turn.connectionId) return 'Account 1';
    const connection = connections.find(
      (row) => row.connectionId === turn.connectionId && row.family === family,
    );
    if (connection) return connection.billingMode === 'subscription' ? 'Account 2' : 'API';
    return 'Other connection';
  }
  const accepted = thread?.lastAcceptance;
  const groups = turnGroups(turns, messages);
  const replies = new Map(messages.map((message) => [message.id, message]));
  const billing = useCrewBilling(source, thread, draft, draftBilling);
  const { catalog: base } = useCatalog(source, null);
  const catalog = catalogForRole(base, billing.read, billing.set, 'builder', draftBilling?.choices);
  return (
    <div className="th-facts">
      {draft ? (
        <p className="th-muted">These settings apply when your first message creates the thread.</p>
      ) : (
        <dl>
          <dt>Task</dt>
          <dd>
            <code>{taskId}</code>
          </dd>
          <dt>Base</dt>
          <dd>{thread?.base ? <code>{thread.base}</code> : 'None yet'}</dd>
          <dt>Scratch copy</dt>
          <dd>{thread?.scratchReady ? 'Ready' : 'Created on the first edit'}</dd>
          <dt>Accepted</dt>
          <dd>
            {accepted
              ? `${accepted.branch} · ${accepted.fileCount} ${accepted.fileCount === 1 ? 'file' : 'files'}`
              : 'Not yet'}
          </dd>
          <dt>Sessions</dt>
          <dd>
            {thread && thread.sessions.length > 0 ? (
              <ul>
                {thread.sessions.map((session) => (
                  <li key={session.family}>
                    <span className="th-session">
                      <FamilyMark family={session.family} />
                      {familyName(session.family)} · {session.model}
                    </span>
                    <code title={session.sessionId}>{session.sessionId.slice(0, 12)}</code>
                  </li>
                ))}
              </ul>
            ) : (
              'None yet'
            )}
          </dd>
        </dl>
      )}
      <label>
        <span className="role-name">
          Permissions <InfoMark {...permissionInfo[thread?.permissionPolicy ?? 'ask']} />
        </span>
        <Select
          aria-label="Permissions"
          value={thread?.permissionPolicy ?? 'ask'}
          disabled={!thread}
          onChange={(event) =>
            onConfigure({ permissionPolicy: event.target.value as ChatPermissionPolicy })
          }
        >
          {permissionPolicies.map((policy) => (
            <option key={policy.id} value={policy.id}>
              {policy.label}
            </option>
          ))}
        </Select>
      </label>
      <PermissionNotes thread={thread} onConfigure={onConfigure} />
      {!draft && (
        <McpThreadMenu taskId={taskId} permissionPolicy={thread?.permissionPolicy ?? 'ask'} />
      )}
      <Handoff thread={thread} catalog={catalog} onConfigure={onConfigure} />
      {!draft && (
        <section className="th-turns" aria-labelledby="th-turns-head">
          <h3 id="th-turns-head">Turns</h3>
          {!loaded ? (
            <p className="th-muted">Not available yet.</p>
          ) : groups.length === 0 ? (
            <p className="th-muted">None yet.</p>
          ) : (
            <ol>
              {groups.map((group) => (
                <li key={group.messageId}>
                  <p className="th-turn-ask" title={group.text ?? undefined}>
                    {group.text ? asked(group.text) : 'An earlier message'}
                  </p>
                  <ol className="th-turn-list">
                    {group.turns.map((turn) => (
                      <TurnRow
                        account={accountFor(turn)}
                        key={turn.id}
                        turn={turn}
                        reply={
                          turn.assistantMessageId ? replies.get(turn.assistantMessageId) : undefined
                        }
                      />
                    ))}
                  </ol>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </div>
  );
}

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

function chainLine(chain: ChatCrewChain | null): string {
  if (!chain) return 'The crew has not run in this thread yet.';
  switch (chain.step) {
    case 'review':
      return `Reviewing, round ${chain.reviewRounds + 1}`;
    case 'fix':
      return 'Fixing';
    case 'challenge':
      return 'Challenging';
    case 'finished':
      return `Finished: ${counted(chain.reviewRounds, 'review round', 'review rounds')}, ${counted(chain.fixes, 'fix', 'fixes')}.`;
    case 'stopped':
      return `Stopped: ${chain.reason ?? 'no reason was recorded.'}`;
  }
}

function CrewTab({
  source,
  thread,
  kept,
  draft,
  draftBilling,
  onConfigure,
  onDone,
}: {
  source: ThreadSource;
  thread: ChatThread | null;
  kept: readonly KeptAccount[];
  /** A new thread before its first send. Its checks are read once the thread exists. */
  draft: boolean;
  draftBilling?: DraftBillingControls;
  onConfigure: (patch: ThreadSettings, refused?: () => void) => void;
  /** Closes the panel. */
  onDone: () => void;
}) {
  // Read once when the tab opens and again when a model read ends. A preset only needs to know
  // which families are connected, and every extra catalog read waits in the controller's queue.
  const { catalog: base } = useCatalog(source, null);
  const billing = useCrewBilling(source, thread, draft, draftBilling);
  const catalog = catalogForRole(base, billing.read, billing.set, 'builder', draftBilling?.choices);
  const label = useModelLabel();
  const [note, setNote] = useState<string | null>(null);
  const crew = thread?.crew ?? null;
  const mode = flightModes.find(({ id }) => id === thread?.flightMode) ?? flightModes[0];
  // A builder added here starts on a family no builder holds yet, so the two can work at once.
  const newBuilder = crew && builderSelection(crew, catalog, thread?.handoffMode);
  // While a plan runs, each role and each builder says what it does now. The builder member
  // comes first among the builders.
  const activity = thread ? crewActivity(thread) : null;
  const builderNow = (name: string) => {
    const doing = activity?.find((value) => value.role === 'builder' && value.name === name);
    return doing && <CrewNow member={doing} />;
  };
  const { choices } = useCrewChoices();
  const current = choiceNamed(choices, crew?.name);
  const idBase = useId();
  // The model control can open an existing tab or wait for its catalog. If focus moved
  // elsewhere during the read, leave it there.
  useLayoutEffect(() => {
    if (document.activeElement?.hasAttribute('data-focus-orchestrator')) {
      document.getElementById(`${idBase}-orchestrator`)?.focus();
    }
  });
  // A stop needs the thread's record, so a new thread sets its stops after the first message. The
  // forecast is read again when a turn ends, a stop changes or the thread's model or effort
  // changes, since each moves its lines.
  const stopped = !draft && thread ? thread : null;
  const editStop = stopped && stopEditor(source, stopped.taskId, setNote);
  // The Grok client reports no allowance, so its stop says where to read one.
  const stopNotes = xaiStopNotes(catalog);
  const forecast = useUsageForecast(
    source,
    stopped?.taskId ?? null,
    false,
    stopped
      ? JSON.stringify([
          stopped.activeTurnId,
          stopped.usageStops,
          stopped.selection,
          stopped.flightMode,
          crew?.members,
          crew?.builders,
        ])
      : null,
  );
  const builderStops = (name: string) => {
    // A name can hold spaces, so the controls' ids use the builder's place.
    const at = crew?.builders?.findIndex((value) => value.name === name) ?? -1;
    const builder = crew?.builders?.[at];
    return (
      stopped &&
      builder && (
        <RoleStops
          id={`${idBase}-builder-${at}-stop`}
          label={`Builder ${name}`}
          family={builder.selection.family}
          stops={builder.usageStops ?? []}
          thread={stopped}
          notes={stopNotes}
          onEdit={(family, stop) => editStop?.({ family, builder: name, stop })}
        />
      )
    );
  };
  // The thread's crew moves when the controller answers. An edit made before then, such as a
  // rename and Add builder in one click, applies to the crew sent last, so neither edit is lost.
  // A crew that arrives from the controller is the one the next edit builds on.
  const saved = useRef(crew);
  const sent = useRef(crew);
  useEffect(() => {
    saved.current = crew;
    sent.current = crew;
  }, [crew]);
  function restoreCrew() {
    sent.current = saved.current;
  }
  function send(edit: (current: ChatCrew) => ChatCrew, also: ThreadSettings = {}) {
    if (!sent.current) return;
    sent.current = edit(sent.current);
    onConfigure({ crew: sent.current, ...also }, restoreCrew);
  }
  // Builder turns run on the thread's selection, which the composer follows. Moving it in the same
  // configure call keeps the builder row and the composer on one model.
  function assign(role: string, selection: ChatModelSelection | null) {
    if (!selection) return;
    send(
      (current) => ({
        ...current,
        members: current.members.map((member) =>
          member.role === role ? { ...member, selection } : member,
        ),
      }),
      role === 'builder' ? { selection } : {},
    );
  }
  // The person's choice is saved as set, since a role with no choice takes its family default.
  function allowSubagents(role: string, on: boolean) {
    send((current) => ({
      ...current,
      members: current.members.map((member) =>
        member.role === role ? { ...member, allowSubagents: on } : member,
      ),
    }));
  }
  // The orchestrator starts on the builder's model, and the row's select changes it. Removing it
  // goes back to one builder turn per message.
  function setOrchestrator(on: boolean) {
    send((current) => {
      const builder = current.members.find((member) => member.role === 'builder');
      const rest = current.members.filter((member) => member.role !== 'orchestrator');
      return {
        ...current,
        members:
          on && builder ? [...rest, { role: 'orchestrator', selection: builder.selection }] : rest,
      };
    });
  }
  // A crew replaces the whole crew, so Solo or Tandem is the way back from Full crew. A saved crew
  // brings its own flight mode. A mode the person picked before the thread had a crew travels in
  // the same call.
  function start(id: string, flightMode?: ChatFlightMode) {
    const choice = choices.find((value) => value.id === id);
    const preset = choice?.template;
    if (!choice || !preset || !thread) return;
    const next = catalog && crewFromPreset(preset, catalog, thread.selection, thread.handoffMode);
    setNote(next ? null : 'Connect a provider in Settings, then pick a crew.');
    if (!next) return;
    const builder = next.members.find((member) => member.role === 'builder')?.selection;
    const moved =
      builder &&
      (builder.family !== thread.selection?.family ||
        builder.model !== thread.selection?.model ||
        builder.effort !== thread.selection?.effort);
    const mode = flightMode ?? choice.flightMode;
    sent.current = next;
    onConfigure(
      {
        crew: next,
        ...(moved ? { selection: builder } : {}),
        ...(mode ? { flightMode: mode } : {}),
      },
      restoreCrew,
    );
  }
  // Balanced or Glide on a thread with no crew starts Solo with that mode. See flightPreset.
  function fly(next: ChatFlightMode) {
    const preset = flightPreset(sent.current !== null, next);
    if (preset) start(`preset:${preset}`, next);
    else onConfigure({ flightMode: next });
  }
  return (
    <div className="th-facts">
      <dl>
        <dt>Crew steps</dt>
        <dd>{chainLine(thread?.crewChain ?? null)}</dd>
      </dl>
      <label htmlFor={`${idBase}-crew`}>
        Crew
        <CrewSelect
          id={`${idBase}-crew`}
          value={current?.id ?? ''}
          placeholder={crew ? `${crew.name} (no longer saved)` : 'None yet'}
          choices={choices}
          disabled={!thread}
          onChange={(id) => start(id)}
        />
      </label>
      <p className="th-muted">
        {current?.hint ?? 'Pick a preset or a crew you saved in Settings > App > Crews.'}
      </p>
      {billing.offered && (
        <ApiBilling
          read={billing.read}
          assignedId={billing.assignedId('thread')}
          disabled={billing.disabled}
          onChange={(id) => billing.change('thread', id)}
          families={null}
          label="Whole thread"
          heading="Billing for the whole thread"
          onNote={setNote}
        />
      )}
      {billing.accountOffered && (
        <AccountChoice
          read={billing.read}
          set={billing.set}
          slot="thread"
          disabled={billing.disabled}
          kept={kept}
          onChange={(family, account) => billing.changeAccount('thread', family, account)}
          families={null}
          label="Whole thread"
          heading="Account for the whole thread"
          onNote={setNote}
        />
      )}
      <ul className="th-crew-roles" aria-label="Roles">
        {ChatCrewRoleSchema.options.map((role) => {
          const member = crew?.members.find((value) => value.role === role);
          // The fixer is the builder again unless the crew names its own.
          const fallback = role === 'fixer' && crew ? 'The builder, with the findings' : null;
          // A role stays read only until the catalog arrives, so its select never shows a gap.
          const models = modelChoices(
            catalogForRole(base, billing.read, billing.set, role, draftBilling?.choices),
          );
          const editable = member && models.length > 0;
          const doing = member && activity?.find((value) => value.role === role);
          return (
            <li key={role}>
              <span className="role-name">
                {editable ? (
                  <label className="th-crew-role" htmlFor={`${idBase}-${role}`}>
                    {crewRoleNames[role]}
                  </label>
                ) : (
                  <span className="th-crew-role">{crewRoleNames[role]}</span>
                )}
                <RoleInfo of={role} />
              </span>
              {editable ? (
                <span className="th-crew-pick">
                  <SelectionFields
                    id={`${idBase}-${role}`}
                    effortLabel={`${crewRoleNames[role]} effort`}
                    choices={models}
                    value={member.selection}
                    onChange={(selection) => assign(role, selection)}
                  />
                  <SubagentSwitch
                    id={`${idBase}-${role}-subagents`}
                    role={crewRoleNames[role]}
                    family={member.selection.family}
                    checked={allowsSubagents(member, member.selection.family)}
                    onChange={(on) => allowSubagents(role, on)}
                  />
                </span>
              ) : member ? (
                <span className="th-session" title={member.selection.model}>
                  <FamilyMark family={member.selection.family} />
                  <span className="th-crew-model">
                    {member.name ? `${member.name}: ` : ''}
                    {modelLine(member.selection, label)}
                  </span>
                </span>
              ) : (
                <span className="th-muted">{fallback ?? 'Not in this crew'}</span>
              )}
              {doing && <CrewNow member={doing} />}
              {stopped && member && (
                <RoleStops
                  id={`${idBase}-${role}-stop`}
                  label={crewRoleNames[role]}
                  family={member.selection.family}
                  stops={member.usageStops ?? []}
                  thread={stopped}
                  notes={stopNotes}
                  onEdit={(family, stop) => editStop?.({ family, role, stop })}
                />
              )}
              {billing.offered && member && (
                <ApiBilling
                  read={billing.read}
                  assignedId={billing.assignedId(role)}
                  disabled={billing.disabled}
                  onChange={(id) => billing.change(role, id)}
                  families={roleFamilies({ crew: crew ?? null, selection: null }, role)}
                  label={crewRoleNames[role]}
                  onNote={setNote}
                />
              )}
              {billing.accountOffered && member && (
                <AccountChoice
                  read={billing.read}
                  set={billing.set}
                  slot={role}
                  disabled={billing.disabled}
                  kept={kept}
                  onChange={(family, account) => billing.changeAccount(role, family, account)}
                  families={roleFamilies({ crew: crew ?? null, selection: null }, role)}
                  label={crewRoleNames[role]}
                  onNote={setNote}
                />
              )}
              {role === 'builder' && crew && editable && newBuilder && (
                <NamedBuilders
                  id={`${idBase}-builders`}
                  crew={crew}
                  choices={models}
                  newSelection={newBuilder}
                  addClass="th-pill th-outline"
                  status={(name) => (
                    <>
                      {builderNow(name)}
                      {builderStops(name)}
                    </>
                  )}
                  onChange={send}
                />
              )}
              {role === 'builder' &&
                !editable &&
                crew?.builders?.map((builder) => (
                  <Fragment key={builder.name}>
                    <span className="th-session th-crew-more" title={builder.selection.model}>
                      <FamilyMark family={builder.selection.family} />
                      <span className="th-crew-model">
                        {builder.name}: {modelLine(builder.selection, label)}
                      </span>
                    </span>
                    {builderNow(builder.name)}
                    {builderStops(builder.name)}
                  </Fragment>
                ))}
              {role === 'orchestrator' && crew && (
                <button
                  type="button"
                  className="th-pill th-outline th-crew-toggle"
                  onClick={() => setOrchestrator(!member)}
                >
                  {member ? 'Remove orchestrator' : 'Add orchestrator'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <p className="th-muted role-name">
        Also in threads: Advisor <RoleInfo of="advisor" /> and Ask <RoleInfo of="ask" />
      </p>
      {crew?.members.some((member) => member.role === 'orchestrator') && (
        <p className="th-muted">
          The orchestrator replaces the single builder turn with a plan of slices. The controller
          assigns each slice to a connected provider and shows the plan before it runs.
        </p>
      )}
      <label>
        <span className="role-name">
          Flight mode <InfoMark {...flightModeInfo[mode.id]} />
        </span>
        <Select
          aria-label="Flight mode"
          value={mode.id}
          title={mode.title}
          disabled={!thread}
          onChange={(event) => fly(event.target.value as ChatFlightMode)}
        >
          {flightModes.map((item) => (
            <option key={item.id} value={item.id} title={item.title}>
              {item.label}
            </option>
          ))}
        </Select>
      </label>
      <p className="th-muted">
        {crew
          ? mode.title
          : 'Balanced and Glide run with a crew. Picking one here starts the Solo crew, the builder alone, and Tandem or Full crew above add the other roles.'}
      </p>
      {/* The same setting as Permissions on the Thread tab, so mode and policy read in one place. */}
      <label>
        <span className="role-name">
          Permissions <InfoMark {...permissionInfo[thread?.permissionPolicy ?? 'ask']} />
        </span>
        <Select
          aria-label="Permissions"
          value={thread?.permissionPolicy ?? 'ask'}
          disabled={!thread}
          onChange={(event) =>
            onConfigure({ permissionPolicy: event.target.value as ChatPermissionPolicy })
          }
        >
          {permissionPolicies.map((policy) => (
            <option key={policy.id} value={policy.id}>
              {policy.label}
            </option>
          ))}
        </Select>
      </label>
      <PermissionNotes thread={thread} onConfigure={onConfigure} />
      {crew && mode.id !== 'manual' && (
        <p className="th-muted">Read-only commands in the scratch copy run without asking.</p>
      )}
      <Handoff thread={thread} catalog={catalog} onConfigure={onConfigure} />
      {stopped ? (
        <ThreadStops
          id={`${idBase}-stops`}
          thread={stopped}
          entries={forecast}
          notes={stopNotes}
          onEdit={(family, stop) => editStop?.({ family, stop })}
        />
      ) : (
        <p className="th-muted">Usage stops are set after the first message.</p>
      )}
      {draft ? (
        <p className="th-muted">Project checks are read after the first message.</p>
      ) : (
        <ChecksSettings
          thread={thread}
          onRunTests={
            thread ? () => runTests(source, { taskId: thread.taskId }).then(() => {}) : undefined
          }
          onEdit={(checks) =>
            thread
              ? configureThread(source, { taskId: thread.taskId, checks }).then(() => {})
              : Promise.resolve()
          }
        />
      )}
      {note && (
        <p className="th-note" role="status">
          {note}
        </p>
      )}
      <div className="th-crew-done">
        <button type="button" className="th-button" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

export function Inspector({
  source,
  taskId,
  title,
  thread,
  turns,
  kept = [],
  messages,
  loaded,
  header,
  preview,
  tab,
  onTab,
  onClose,
  changesKey,
  focusPath,
  focusLine = null,
  projectId = null,
  onFocus,
  onOpenTurn,
  onConfigure,
  copy,
  draft = false,
  draftBilling,
  side,
}: {
  source: ThreadSource;
  taskId: string;
  title: string;
  thread: ChatThread | null;
  turns: readonly ChatTurn[];
  /** The accounts the thread has used and keeps. */
  kept?: readonly KeptAccount[];
  messages: readonly ChatMessage[];
  loaded: boolean;
  header: WorkspaceState | null;
  preview: boolean;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  onClose: () => void;
  changesKey: number;
  focusPath: string | null;
  /** The line a design finding names, marked in the file's hunks. */
  focusLine?: number | null;
  projectId?: string | null;
  /** Opens a tab at a file, and at a line in Changes. */
  onFocus?: (tab: InspectorTab, path: string, line: number | null) => void;
  /** Scrolls the thread to a turn and marks it, as a search result does. */
  onOpenTurn?: (turnId: string) => void;
  onConfigure: (patch: ThreadSettings, refused?: () => void) => void;
  /** The thread's own dependency copy and the Prepare dependencies the Work and Changes tabs share. */
  copy?: ThreadCopy;
  /**
   * A new thread before its first send. Only Crew and Thread show, and their changes wait in the
   * new thread until the send creates it.
   */
  draft?: boolean;
  draftBilling?: DraftBillingControls;
  /** A side question opened on the side. Its tab shows while it is set. */
  side?: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const size = useInspectorWidth(panel);
  const strip = useRef<HTMLDivElement>(null);
  const extensionRead = useExtensions(source).read;
  const extensionTabs = slotsOf(extensionRead, 'inspector-tab');
  // The Design tab shows only for a project with a saved design system.
  const design = useDesignFindings(source, taskId, draft ? null : projectId, thread, changesKey);
  const { open: openDesignSystem } = useDesignSystems();
  const missingDesign = tab === 'design' && design.checked && !design.hasSystem;
  const shownTabs = draft
    ? tabs.filter(({ id }) => draftTabs.includes(id))
    : [
        ...tabs.filter(({ id }) => id !== 'design' || design.hasSystem),
        ...extensionTabs.map((slot) => ({ id: extensionTabId(slot), label: slot.title })),
        ...(side ? [{ id: 'side' as const, label: 'Side question' }] : []),
      ];
  // The row is measured again when a tab comes or goes or the Design count changes its width.
  const fade = useOverflowEdges(strip, `${shownTabs.map(({ id }) => id).join()}:${design.open}`);
  // A tab opened from the thread, such as Side question, can sit past the strip's scroll edge.
  useEffect(() => {
    strip.current
      ?.querySelector(`#th-tab-${CSS.escape(tab)}`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);
  useEffect(() => {
    if (missingDesign && !draft && projectId) onTab('changes');
  }, [missingDesign, draft, projectId, onTab]);
  // An extension tab whose extension turned off falls back to Changes once the read is in.
  const missingTab =
    !draft &&
    tab.startsWith('ext:') &&
    extensionRead !== null &&
    !extensionTabs.some((slot) => extensionTabId(slot) === tab);
  useEffect(() => {
    if (missingTab) onTab('changes');
  }, [missingTab, onTab]);
  // Escape closes the panel unless a picker or field inside it already took the key, or a dialog
  // such as search is open and owns it.
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      onClose();
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [onClose]);
  return (
    <aside
      ref={panel}
      className="th-inspector"
      aria-label="Inspector"
      style={{ width: size.width }}
    >
      <ResizeHandle
        width={size.width}
        min={size.min}
        max={size.max}
        onPreview={size.preview}
        onSave={size.save}
      />
      <div className="th-inspector-head">
        <div
          ref={strip}
          className="tab-strip"
          role="tablist"
          aria-label="Inspector sections"
          data-fade={fade}
        >
          {shownTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`th-tab-${item.id}`}
              aria-selected={tab === item.id}
              aria-controls="th-inspector-panel"
              className={tab === item.id ? 'active' : ''}
              aria-label={
                item.id === 'design' && design.open > 0
                  ? `Design, ${design.open} open ${design.open === 1 ? 'finding' : 'findings'}`
                  : undefined
              }
              onClick={() => onTab(item.id)}
            >
              {item.label}
              {item.id === 'design' && design.open > 0 && (
                <span className="th-tab-count">{design.open}</span>
              )}
            </button>
          ))}
        </div>
        <button type="button" className="th-icon" aria-label="Close inspector" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div
        className="th-inspector-body"
        id="th-inspector-panel"
        role="tabpanel"
        aria-labelledby={`th-tab-${tab}`}
      >
        {tab === 'changes' && (
          <ChangesPanel
            source={source}
            taskId={taskId}
            projectId={draft ? null : projectId}
            title={title}
            thread={thread}
            refreshKey={changesKey}
            focusPath={focusPath}
            focusLine={focusLine}
            designCounts={design.hasSystem ? design.byFile : null}
            onOpenDesign={(path) => onFocus?.('design', path, null)}
            preparing={copy?.preparing}
          />
        )}
        {tab === 'work' && copy && (
          <WorkTab
            source={source}
            taskId={taskId}
            thread={thread}
            turns={turns}
            copy={copy}
            onOpenTurn={(turnId) => onOpenTurn?.(turnId)}
          />
        )}
        {tab === 'design' && !design.checked && (
          <p className="th-muted">Reading the design system.</p>
        )}
        {tab === 'design' && design.hasSystem && (
          <DesignTab
            state={design}
            focusFile={focusPath}
            onOpenChanges={(path, line) => onFocus?.('changes', path, line)}
            onUpdateSystem={(finding) => {
              if (projectId)
                openDesignSystem({
                  projectId,
                  add: {
                    group: RULE_GROUP[finding.rule],
                    value: finding.found,
                    file: finding.file,
                    line: finding.line,
                  },
                });
            }}
          />
        )}
        {tab === 'side' && side}
        {tab === 'usage' && <UsageTab source={source} header={header} preview={preview} />}
        {tab === 'analytics' && (
          <AnalyticsView
            source={source}
            input={{ scope: 'thread', taskId }}
            refreshKey={`${turns.length}:${turns.at(-1)?.state ?? ''}`}
          />
        )}
        {tab === 'crew' && (
          <CrewTab
            source={source}
            thread={thread}
            kept={kept}
            draft={draft}
            draftBilling={draftBilling}
            onConfigure={onConfigure}
            onDone={onClose}
          />
        )}
        {tab === 'thread' && (
          <ThreadTab
            source={source}
            header={header}
            taskId={taskId}
            thread={thread}
            turns={turns}
            messages={messages}
            loaded={loaded}
            draft={draft}
            draftBilling={draftBilling}
            onConfigure={onConfigure}
          />
        )}
        {!draft &&
          extensionTabs
            .filter((slot) => tab === extensionTabId(slot))
            .map((slot) => (
              <ExtensionInspectorTab key={tab} source={source} taskId={taskId} slot={slot} />
            ))}
      </div>
    </aside>
  );
}
