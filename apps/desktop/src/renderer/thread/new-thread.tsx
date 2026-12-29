import {
  type ChatAttachment,
  type ChatCatalogRead,
  type ChatThread,
  type ConnectionRole,
  GOOGLE_NOTICE,
  type LocalSetup,
  type Task,
  TaskSchema,
  type WorkspaceState,
} from '@crewkite/contracts';
import { Folder, PanelRight } from 'lucide-react';
import { createRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { catalogForRole } from '../settings/connection-view.ts';
import {
  applyDraft,
  composerPick,
  crewForProject,
  type DraftSettings,
  draftConfigure,
  draftSettings,
  firstAnswer,
  onCrewChoices,
  preferredSelection,
  startCrew,
} from '../settings/preferences.ts';
import { focusSettingsCard } from '../settings/provider-card.tsx';
import { useClock, useConnections } from '../settings/use-catalog.ts';
import type { DesktopCommand } from '../source.ts';
import { FAMILY_DISPLAY_ORDER, railFamilies, railWaiting } from '../usage-presentation.ts';
import { useDraftAccountSet } from './account-set.tsx';
import { importAttachment, type ThreadSource } from './commands.ts';
import { Composer, type ComposerHandle, composerDefault, type SendInput } from './composer.tsx';
import { type DraftBilling, draftSendGate, sendDraftMessage } from './draft-billing.ts';
import { EmptyThread } from './empty-thread.tsx';
import { FamilyMark } from './family-mark.tsx';
import { Inspector, type InspectorTab } from './inspector.tsx';
import { defaultSelection } from './model-picker.tsx';
import type { FirstSend } from './thread-view.tsx';
import './thread.css';
import { Select } from '../select.tsx';

const NO_PROVIDER = 'Connect a provider in Settings';

/**
 * What New thread shows while no family is connected. It lists what the rail would offer to
 * connect, in the rail's order, and each family links to its Settings card.
 */
function FirstRun({
  catalog,
  onOpenSettings,
}: {
  catalog: ChatCatalogRead;
  onOpenSettings?: () => void;
}) {
  const now = useClock(null, 30_000);
  const families = railWaiting(railFamilies(catalog, now), [], FAMILY_DISPLAY_ORDER);
  return (
    <div className="th-empty th-first-run">
      <p>Connect a provider to start</p>
      <p className="th-muted">
        {onOpenSettings ? 'Pick one to open its card in Settings.' : 'Connect one in Settings.'}
      </p>
      <ul className="th-first-run-list" aria-label="Providers">
        {families.map((family) => (
          <li key={family}>
            {onOpenSettings ? (
              <button
                type="button"
                className="th-first-run-item"
                onClick={() => {
                  focusSettingsCard(family);
                  onOpenSettings();
                }}
              >
                <FamilyMark family={family} />
                <span>{familyName(family)}</span>
              </button>
            ) : (
              <span className="th-first-run-item">
                <FamilyMark family={family} />
                <span>{familyName(family)}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
      {families.includes('google') && <p className="th-muted">{GOOGLE_NOTICE}</p>}
    </div>
  );
}

type Project = { id: string; name: string };

/**
 * The thread record the side panel and the composer read before the first send. It has no task,
 * scratch copy, sessions or turns; only the settings the person can change are real.
 */
const draftThread = (settings: DraftSettings): ChatThread => ({
  taskId: '',
  scratchReady: false,
  base: null,
  sessions: [],
  activeTurnId: null,
  queued: [],
  crewChain: null,
  ...settings,
});

// The first message creates the thread. The task needs an outcome and one criterion, so the message
// is the outcome and the criterion says what is being asked.
// A message of files alone has no text, so the thread is named for its files.
function taskPayload(projectId: string, message: string, names: readonly string[]) {
  const text = message.trim() !== '' ? message : `Files: ${names.join(', ')}`;
  const firstLine = text.split('\n').find((line) => line.trim() !== '') ?? text;
  return {
    projectId,
    title: firstLine.trim().slice(0, 80),
    outcome: text.slice(0, 4096),
    criteria: ['The request in this thread is addressed.'],
  };
}

// Captain can cover this draft while its first send is in flight. Only the composer needs paths.
export const newThreadDraft = (key: number) => ({
  key,
  created: createRef<Task>(),
  files: { attached: false, pending: 0 },
  sendGate: draftSendGate(),
});

export function NewThread({
  source,
  createTask,
  draftState: { created, files: draftFiles, sendGate },
  projects,
  projectId,
  onProject,
  onCreated,
  onAddProject,
  onOpenSettings,
  blocked,
  focusComposer = false,
  prefill,
  onPrefilled,
  localSetup,
  refresh,
}: {
  source: ThreadSource;
  draftState: ReturnType<typeof newThreadDraft>;
  createTask: (
    input: DesktopCommand,
  ) => Promise<{ outcome: string; entity?: unknown; reason?: string; next?: string }>;
  projects: readonly Project[];
  projectId: string;
  onProject: (id: string) => void;
  /** The thread exists and its first message went. The message opens with it. */
  onCreated: (taskId: string, first: FirstSend) => void;
  onAddProject: (() => void) | null;
  /** Opens Settings. The first-run card focuses a family's card before calling it. */
  onOpenSettings?: () => void;
  blocked: string | null;
  /** Put the cursor in the message box, as after Add project. */
  focusComposer?: boolean;
  /** Text to put in the box once, such as the first-run suggestion. It is never sent for the person. */
  prefill?: string | null;
  onPrefilled?: () => void;
  localSetup?: LocalSetup | null;
  refresh?: () => Promise<WorkspaceState>;
}) {
  const composer = useRef<ComposerHandle>(null);
  const [base, setCatalog] = useState<ChatCatalogRead | null>(null);
  // The side panel can edit the draft until the first message goes through.
  const [draft, setDraft] = useState<DraftSettings>(() => draftSettings());
  const pending = useMemo(() => draftThread(draft), [draft]);
  const [sending, setSending] = useState(false);
  const [finished, setFinished] = useState<FirstSend | null>(null);
  useEffect(() => {
    if (finished) onCreated(finished.task.id, finished);
  }, [finished, onCreated]);
  const [billing, setBilling] = useState<DraftBilling | null>(null);
  function changeBilling(role: ConnectionRole, connectionId: string | null) {
    if (sendGate.pending()) return;
    setBilling((current) => {
      const next = new Map(current);
      next.set(role, connectionId);
      return next;
    });
  }
  // The composer and the Crew tab read and change the same choices.
  const accountSet = useDraftAccountSet(source, base);
  const connections = useConnections(source, null);
  const catalog = useMemo(
    () => catalogForRole(base, connections, accountSet.value, 'builder', billing),
    [base, connections, accountSet.value, billing],
  );
  const draftBilling = {
    choices: billing,
    onChange: changeBilling,
    disabled: sending,
    accountSet,
  };
  // The project's crew, else the default crew, once the catalog says which families are
  // connected. A crew or mode the person picks in the panel stays, and so does the model picked
  // in the composer, so this runs once per project.
  const crewPicked = useRef(false);
  const composerPicked = useRef(false);
  const crewFor = useRef<string | null>(null);
  // Saved crews arrive from the controller after the window opens. When they do, the project's
  // crew is picked again, unless the person already picked one.
  const [crewsRead, setCrewsRead] = useState(0);
  useEffect(() => onCrewChoices(() => setCrewsRead((value) => value + 1)), []);
  const crewsSeen = useRef(-1);
  useEffect(() => {
    if (!catalog || crewPicked.current) return;
    if (crewFor.current === projectId && crewsSeen.current === crewsRead) return;
    crewFor.current = projectId;
    crewsSeen.current = crewsRead;
    setDraft((current) => {
      const choice = crewForProject(projectId);
      const model = current.selection ?? preferredSelection(catalog) ?? defaultSelection(catalog);
      return startCrew(current, choice, catalog, model, composerPicked.current);
    });
  }, [catalog, projectId, crewsRead]);
  const [panel, setPanel] = useState<{ open: boolean; tab: InspectorTab }>({
    open: false,
    tab: 'crew',
  });
  const toggle = useRef<HTMLButtonElement>(null);
  const closePanel = useCallback(() => {
    if (document.activeElement?.closest('.th-inspector')) toggle.current?.focus();
    setPanel((current) => ({ ...current, open: false }));
  }, []);
  const project = projects.find(({ id }) => id === projectId);
  // The box is blocked until the project is in the list, and a blocked box takes no focus.
  const ready = !!project;
  useEffect(() => {
    if (focusComposer && ready) composer.current?.focus();
  }, [focusComposer, ready]);
  useEffect(() => {
    if (!prefill || !ready) return;
    composer.current?.fill(prefill);
    onPrefilled?.();
  }, [prefill, ready, onPrefilled]);
  // Until the catalog is read, nothing says no family is connected, so Send stays open. A Google
  // setup whose agent is being checked was connected, so this is no first run either.
  const firstRun =
    catalog !== null &&
    !catalog.families.some((family) => family.connected || family.reason === 'client-checking');

  // The first send creates the task. The files wait as paths until then, and the controller stores
  // them under the new task before the message goes.
  function send(input: SendInput) {
    return sendGate.run(async () => {
      setSending(true);
      try {
        await firstSend(input);
      } finally {
        setSending(false);
      }
    });
  }

  async function firstSend({ text, files, selection }: SendInput) {
    if (!project) throw new Error('Choose a project first.');
    const retry = created.current !== null;
    if (!created.current) {
      const result = await createTask({
        command: 'CreateTask',
        expectedRevision: 0,
        payload: taskPayload(
          project.id,
          text,
          files.map((item) => item.name),
        ),
      } as DesktopCommand);
      const saved = TaskSchema.safeParse(result.entity);
      if ((result.outcome !== 'applied' && result.outcome !== 'already-applied') || !saved.success)
        throw new Error(result.next ?? result.reason ?? 'The thread could not be created.');
      created.current = saved.data;
    }
    const { id: taskId, title } = created.current;
    const patches = draftConfigure(draft);
    // A rejected send can leave the task on Glide or a more permissive policy.
    // On retry, send even the defaults the person switched back to.
    if (retry) patches[0] = { ...draft, selection: draft.selection ?? undefined };
    const stored: ChatAttachment[] = [];
    for (const item of files)
      stored.push(item.file ?? (await importAttachment(source, taskId, item.path ?? '')));
    await sendDraftMessage(
      source,
      { taskId, text, files: stored, ...(selection ? { selection } : {}) },
      billing,
      retry || accountSet.value === 2 ? accountSet.value : null,
      patches,
    );
    setFinished({
      task: { id: taskId, title, projectId: project.id },
      text,
      files: stored,
      selection,
      answeredBy: firstAnswer(draft, selection),
      at: new Date().toISOString(),
    });
  }

  return (
    <div className={panel.open ? 'thread has-inspector' : 'thread'}>
      <section className="th-main" aria-label="New thread">
        <header className="th-bar">
          <h1 className="th-title">New thread</h1>
          {projects.length > 0 && (
            <label className="th-project-select">
              <span className="th-sr">Project</span>
              <Folder size={13} aria-hidden="true" />
              <Select
                value={projectId}
                disabled={sending}
                onChange={(event) => {
                  const next = event.target.value;
                  if (sendGate.pending() || next === projectId) return;
                  created.current = null;
                  setBilling(null);
                  onProject(next);
                }}
              >
                {projects.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </label>
          )}
          <button
            ref={toggle}
            type="button"
            className="th-icon th-bar-toggle"
            aria-label="Toggle inspector"
            aria-pressed={panel.open}
            title="Inspector"
            onClick={() => setPanel({ ...panel, open: !panel.open })}
          >
            <PanelRight size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="th-scroll-frame">
          <div className="th-blank">
            {project && catalog && firstRun ? (
              <FirstRun catalog={catalog} onOpenSettings={onOpenSettings} />
            ) : project ? (
              <EmptyThread
                family={(draft.selection ?? composerDefault(pending, catalog))?.family}
                onPick={(text) => composer.current?.fill(text)}
              />
            ) : (
              <div className="th-empty">
                <p>No project yet</p>
                <p className="th-muted">Add a Git repository to start a thread.</p>
                {onAddProject && (
                  <button type="button" className="th-button" onClick={onAddProject}>
                    Add project
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        <Composer
          ref={composer}
          draftFiles={draftFiles}
          source={source}
          taskId={null}
          thread={pending}
          running={false}
          currentFamily={null}
          blocked={
            blocked ??
            (sending ? 'Sending the first message.' : null) ??
            (!project ? 'Add a project to send a message.' : firstRun ? NO_PROVIDER : null)
          }
          notice={null}
          onSend={send}
          onStop={async () => {}}
          onPick={(selection) => {
            composerPicked.current = true;
            const automatic =
              catalog && !crewPicked.current
                ? { choice: crewForProject(projectId), catalog }
                : null;
            setDraft((current) => composerPick(current, selection, automatic));
          }}
          onHandoff={async () => {}}
          onOpenCrew={() => setPanel({ open: true, tab: 'crew' })}
          onCatalog={setCatalog}
          draftBilling={draftBilling}
          localState={refresh ? { setup: localSetup, refresh } : undefined}
        />
      </section>
      {panel.open && (
        <Inspector
          draft
          draftBilling={draftBilling}
          source={source}
          taskId=""
          title="New thread"
          thread={pending}
          turns={[]}
          messages={[]}
          loaded
          header={null}
          preview={false}
          tab={panel.tab}
          onTab={(tab) => setPanel({ ...panel, tab })}
          onClose={closePanel}
          changesKey={0}
          focusPath={null}
          onConfigure={(patch) => {
            if (patch.crew !== undefined || patch.flightMode) crewPicked.current = true;
            setDraft((current) => applyDraft(current, patch));
          }}
        />
      )}
    </div>
  );
}
