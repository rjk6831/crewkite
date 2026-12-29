import { ProjectSchema, projectLabels, type TaskPage, type TaskSummary } from '@crewkite/contracts';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Factory,
  Folder,
  FolderPlus,
  Info,
  ListChecks,
  Moon,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShipWheel,
  SquarePen,
  Sun,
  Sunrise,
  X,
} from 'lucide-react';
import {
  Activity,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AwayBanner } from './away/away-banner.tsx';
import { AwayPage } from './away/away-page.tsx';
import { clock } from './away/model.ts';
import { useAway } from './away/use-away.ts';
import { CaptainPage } from './captain/captain-page.tsx';
import { useCaptainSettings } from './captain/use-captain.ts';
import { Dialog, short, titleCase } from './components.tsx';
import { DesignContext, type SheetRequest } from './design/context.ts';
import { DesignPage } from './design/design-page.tsx';
import { CrashBanner } from './diagnostics.tsx';
import { Empty, WorkspaceEmpty } from './empty-state.tsx';
import { ExternalLink } from './external-link.tsx';
import { openingThread, parseLastThread } from './last-thread.ts';
import { LinePage } from './line/line-page.tsx';
import { waiting } from './line/model.ts';
import { useLine } from './line/use-line.ts';
import { BrandLogo } from './living-kite-mark.tsx';
import { useLocalReconnect } from './local-setup.tsx';
import { Onboarding } from './onboarding/onboarding.tsx';
import { useOnboarding } from './onboarding/use-onboarding.ts';
import {
  buildPaletteCommands,
  FuzzyText,
  type PaletteCommand,
  rankCommands,
} from './palette/commands.tsx';
import { focusSection } from './palette/focus-section.ts';
import { selectedOption } from './palette/select.ts';
import {
  DeleteThreadDialog,
  RailMenu,
  RailThread,
  RemoveProjectDialog,
  useThreadAttention,
} from './rail.tsx';
import { RailSearch } from './rail-search.tsx';
import { onRecipeDraft, type ThreadDraft } from './recipes/draft-bus.ts';
import { RecipesPage, type RecipesView } from './recipes/recipes-page.tsx';
import { ResultsView } from './recipes/results-view.tsx';
import { SchedulesView } from './recipes/schedules-view.tsx';
import { RetryBanner } from './retry-banner.tsx';
import { type ChatSize, ChatSizeContext } from './settings/chat-size.ts';
import { loadCrews } from './settings/crew-store.ts';
import {
  onFamilyDefaults,
  readFamilyDefaults,
  writeSettingsProject,
} from './settings/preferences.ts';
import { focusSettingsCard } from './settings/provider-card.tsx';
import { SettingsPage } from './settings/settings-page.tsx';
import { useWorkspace, type Workspace } from './source.ts';
import { setFamilyModel } from './thread/commands.ts';
import { adjacentThread, isMacPlatform, searchHint, shortcutFor } from './thread/composer-rules.ts';
import type { HistoryFind } from './thread/history-reveal.ts';
import type { ReadingPosition } from './thread/message-list.tsx';
import { NewThread, newThreadDraft } from './thread/new-thread.tsx';
import { RailUsage } from './thread/rail-usage.tsx';
import { type FirstSend, OpeningThread, ThreadView } from './thread/thread-view.tsx';
import { FAMILY_DISPLAY_ORDER } from './usage-presentation.ts';

// Local preferences only. Storage can be full or blocked, and the app keeps working with defaults.
function readPreference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

const LAST_THREAD_KEY = 'crewkite-last-thread-v1';
const HIDE_CONNECT_KEY = 'crewkite-hide-connect-v1';
/** The start of the last time away whose summary the person closed. */
const AWAY_SEEN_KEY = 'crewkite-away-seen-v1';

// The projects whose thread lists the person folded away in the rail. A value that does not read
// as a list of IDs counts as none folded.
const FOLDED_PROJECTS_KEY = 'crewkite-collapsed-projects-v1';
function readFoldedProjects(): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(readPreference(FOLDED_PROJECTS_KEY) ?? '[]');
    return new Set(
      Array.isArray(value)
        ? value.filter((id): id is string => typeof id === 'string').slice(0, 500)
        : [],
    );
  } catch {
    return new Set();
  }
}

// Light, Dark or System. System follows the operating system and is the default. The key is new
// because the old one held a theme the app wrote on first launch, not a choice.
type ThemeMode = 'system' | 'dark' | 'light';
const CHAT_SIZE_KEY = 'crewkite-chat-text-size';
const THEME_KEY = 'crewkite-theme-mode';
function readThemeMode(): ThemeMode {
  const saved = readPreference(THEME_KEY);
  return saved === 'dark' || saved === 'light' ? saved : 'system';
}
const prefersDark = () =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-color-scheme: dark)').matches;
function useSystemTheme() {
  const [dark, setDark] = useState(prefersDark);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const change = () => setDark(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return dark ? 'dark' : 'light';
}

type TextMatch = { index: number; length: number };
const paletteTaskPageSize = 5;

function findMatch(pattern: RegExp | null, text: string): TextMatch | null {
  const found = pattern?.exec(text);
  return found ? { index: found.index, length: found[0].length } : null;
}
function Highlight({ text, match }: { text: string; match: TextMatch | null }) {
  if (!match) return text;
  return (
    <>
      {text.slice(0, match.index)}
      <mark>{text.slice(match.index, match.index + match.length)}</mark>
      {text.slice(match.index + match.length)}
    </>
  );
}
// Matched text can run long. Show the words around the match and keep surrogate pairs whole.
function excerpt(text: string, match: TextMatch, radius = 48) {
  let start = Math.max(0, match.index - radius);
  let end = Math.min(text.length, match.index + match.length + radius);
  if (start > 0 && /[\udc00-\udfff]/.test(text[start] ?? '')) start -= 1;
  if (/[\ud800-\udbff]/.test(text[end - 1] ?? '')) end += 1;
  const lead = start > 0 ? '…' : '';
  return {
    text: `${lead}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
    match: { index: match.index - start + lead.length, length: match.length },
  };
}

function CommandPalette({
  commands,
  workspace,
  projects,
  onOpenTask,
  onClose,
}: {
  commands: PaletteCommand[];
  workspace: Workspace;
  projects: { id: string; name: string }[];
  onOpenTask: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<{
    query: string;
    rows: TaskSummary[];
    page: TaskPage | null;
  }>({ query: '', rows: [], page: null });
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchGeneration = useRef(0);
  const searchRead = useRef(false);
  const trimmedQuery = query.trim();
  const epoch = workspace.header?.stamp.epoch;
  const revision = workspace.header?.stamp.revision;
  const searchRef = useRef(search);
  searchRef.current = search;
  const readTaskPage = workspace.readTaskPage;
  const readSearch = useCallback(
    async (more = false, generation = searchGeneration.current) => {
      if (!epoch || revision === undefined || searchRead.current) return;
      const stamp = { epoch, revision };
      searchRead.current = true;
      setSearching(true);
      setSearchError(null);
      try {
        const next = await readTaskPage({
          stamp,
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          ...(more && searchRef.current.page?.next ? { after: searchRef.current.page.next } : {}),
        });
        if (searchGeneration.current !== generation) return;
        setSearch((current) => ({
          query: trimmedQuery,
          rows: more ? [...current.rows, ...next.tasks] : next.tasks,
          page: next,
        }));
      } catch (failure) {
        if (searchGeneration.current === generation)
          setSearchError(failure instanceof Error ? failure.message : 'Search is unavailable.');
      } finally {
        searchRead.current = false;
        if (searchGeneration.current === generation) setSearching(false);
      }
    },
    [epoch, revision, trimmedQuery, readTaskPage],
  );
  useEffect(() => {
    const generation = ++searchGeneration.current;
    setSearch({ query: trimmedQuery, rows: [], page: null });
    setSearching(true);
    // Coalesce typing. A previous bounded request may finish before the next one starts.
    let timer: ReturnType<typeof setTimeout>;
    const start = () => {
      if (generation !== searchGeneration.current) return;
      if (searchRead.current) {
        timer = setTimeout(start, 50);
        return;
      }
      void readSearch(false, generation);
    };
    timer = setTimeout(start, 150);
    return () => {
      clearTimeout(timer);
      searchGeneration.current += 1;
    };
  }, [trimmedQuery, readSearch]);
  const [page, setPage] = useState(0);
  const [active, setActive] = useState<string | null>(null);
  const id = useId();
  const trimmed = query.trim();
  const pattern = trimmed
    ? new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'iu')
    : null;
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  // Commands match by fuzzy subsequence, so "chg" finds Show changes.
  const commandResults = rankCommands(commands, trimmed);
  const taskResults = (search.query === trimmed ? search.rows : []).map((task) => {
    const field = task.match;
    const label =
      field &&
      (
        {
          outcome: 'First message',
          criterion: 'Criterion',
          'task-id': 'Thread ID',
          'project-id': 'Project ID',
        } as Record<string, string>
      )[field.field];
    const match = field ? findMatch(pattern, field.text) : null;
    return {
      task,
      rank: field?.field === 'project' ? 1 : 0,
      field: field && label && match ? { label, ...excerpt(field.text, match) } : null,
    };
  });
  const complete = search.query === trimmed && search.page?.complete === true;
  const pages = Math.max(1, Math.ceil(taskResults.length / paletteTaskPageSize));
  const currentPage = Math.min(page, pages - 1);
  const offset = currentPage * paletteTaskPageSize;
  const shownTasks = taskResults.slice(offset, offset + paletteTaskPageSize);
  const options = [
    ...commandResults.map(({ command }) => ({
      key: `command-${command.id}`,
      disabled: Boolean(command.disabled),
      explicit: Boolean(command.explicit),
      run: () => {
        onClose();
        command.run();
      },
    })),
    ...shownTasks.map(({ task }) => ({
      key: `task-${task.id}`,
      disabled: false,
      explicit: false,
      run: () => onOpenTask(task.id),
    })),
  ];
  const enabled = options.filter((option) => !option.disabled);
  const current = selectedOption(enabled, active);
  const optionId = (key: string) => `${id}-${key}`;
  const activeId = current ? optionId(current.key) : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);
  // A new page starts on its first task, so Enter never falls back to a command off screen.
  function turnPage(next: number) {
    const target = Math.max(0, Math.min(pages - 1, next));
    if (target === currentPage) return;
    const first = taskResults[target * paletteTaskPageSize];
    setPage(target);
    setActive(first ? `task-${first.task.id}` : null);
  }
  const summary = !pattern
    ? taskResults.length
      ? `Threads ${offset + 1}-${offset + shownTasks.length} of ${taskResults.length}${complete ? '' : ' loaded'}`
      : complete
        ? 'No threads yet'
        : 'Searching threads'
    : options.length
      ? `${taskResults.length} ${taskResults.length === 1 ? 'thread' : 'threads'} and ${commandResults.length} ${commandResults.length === 1 ? 'command' : 'commands'} match${taskResults.length > paletteTaskPageSize ? `. Showing ${offset + 1}-${offset + shownTasks.length}` : ''}`
      : complete
        ? 'No matches'
        : 'Searching threads';
  function activate(key: string) {
    const option = options.find((value) => value.key === key);
    if (option && !option.disabled) option.run();
  }
  // Focus stays in the search field. Options are reached with the arrow keys or the pointer.
  const optionProps = (key: string, disabled: boolean) => ({
    type: 'button' as const,
    tabIndex: -1,
    id: optionId(key),
    role: 'option',
    'aria-selected': current?.key === key,
    'aria-disabled': disabled || undefined,
    className: `palette-option${current?.key === key ? ' is-active' : ''}`,
    onMouseMove: () => {
      if (!disabled && active !== key) setActive(key);
    },
    onClick: () => activate(key),
  });
  return (
    <div className="palette">
      <div className="palette-search">
        <Search size={16} aria-hidden="true" />
        <input
          ref={(node) => node?.setAttribute('autofocus', '')}
          type="text"
          role="combobox"
          aria-label="Search threads and commands"
          aria-expanded="true"
          aria-controls={`${id}-results`}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          aria-describedby={`${id}-scope`}
          placeholder="Title, first message, ID or project"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(0);
            setActive(null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (!enabled.length) return;
              const index = current ? enabled.indexOf(current) : -1;
              const next =
                event.key === 'ArrowDown'
                  ? (index + 1) % enabled.length
                  : index <= 0
                    ? enabled.length - 1
                    : index - 1;
              setActive(enabled[next].key);
            } else if (event.key === 'PageDown' || event.key === 'PageUp') {
              event.preventDefault();
              turnPage(currentPage + (event.key === 'PageDown' ? 1 : -1));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              if (event.repeat || !current) return;
              // A held Enter keeps repeating after the palette closes and focus returns to the
              // opener, which can be an Approve or Send button. Drop repeats until the key is up.
              const drop = (repeat: KeyboardEvent) => {
                if (repeat.key !== 'Enter' || !repeat.repeat) return;
                repeat.preventDefault();
                repeat.stopImmediatePropagation();
              };
              // Only Enter's own keyup ends the hold. Other keys can come up first while typing.
              const release = (up: KeyboardEvent) => {
                if (up.key !== 'Enter') return;
                window.removeEventListener('keydown', drop, true);
                window.removeEventListener('keyup', release, true);
              };
              window.addEventListener('keydown', drop, true);
              window.addEventListener('keyup', release, true);
              activate(current.key);
            }
          }}
        />
      </div>
      <p className="palette-scope" id={`${id}-scope`}>
        Threads and commands. Searches thread titles, project names, the first message of each
        thread and IDs. Later messages are not searched.
      </p>
      <div
        className="palette-results"
        id={`${id}-results`}
        role="listbox"
        aria-label="Threads and commands"
        // Keeps the scroller out of the tab order and focus in the field on any click inside.
        tabIndex={-1}
        onMouseDown={(event) => event.preventDefault()}
      >
        {commandResults.length > 0 && (
          <fieldset className="palette-group">
            <legend className="palette-group-label">Commands</legend>
            {commandResults.map(({ command, match }) => {
              const key = `command-${command.id}`;
              return (
                <button key={key} {...optionProps(key, Boolean(command.disabled))}>
                  <span className="palette-option-icon" aria-hidden="true">
                    {command.icon}
                  </span>
                  <span className="palette-option-text">
                    <span className="palette-option-title">
                      <FuzzyText text={command.label} match={match} />
                    </span>
                    {command.hint && <span className="palette-option-meta">{command.hint}</span>}
                  </span>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              );
            })}
          </fieldset>
        )}
        {shownTasks.length > 0 && (
          <fieldset className="palette-group">
            <legend className="palette-group-label">Threads</legend>
            {shownTasks.map(({ task, rank, field }) => {
              const key = `task-${task.id}`;
              const project =
                projectNames.get(task.projectId) ??
                (task.match?.field === 'project' ? task.match.text : task.projectId);
              return (
                <button key={key} {...optionProps(key, false)}>
                  <span className={`status-dot state-${task.chatActivity}`} aria-hidden="true" />
                  <span className="palette-option-text">
                    <span className="palette-option-title">
                      <Highlight
                        text={task.title}
                        match={rank === 0 ? findMatch(pattern, task.title) : null}
                      />
                    </span>
                    <span className="palette-option-meta">
                      <Highlight
                        text={project}
                        match={rank === 1 ? findMatch(pattern, project) : null}
                      />
                      {` · ${titleCase(task.state)} · ${task.id.slice(-6)}`}
                    </span>
                    {field && (
                      <span className="palette-option-match">
                        {field.label}: <Highlight text={field.text} match={field.match} />
                      </span>
                    )}
                  </span>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              );
            })}
          </fieldset>
        )}
      </div>
      {!options.length && complete && (
        <div className="palette-empty">
          <strong>No threads or commands match “{trimmed}”.</strong>
          <span>Check the spelling, or search by thread ID or project name.</span>
        </div>
      )}
      <div className="palette-footer">
        <p role="status">
          {summary}
          {!complete ? ' · Search incomplete' : ''}
        </p>
        {searchError && (
          <p role="alert">
            {searchError}{' '}
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                void workspace
                  .refresh()
                  .then(() => readSearch())
                  .catch(() => {})
              }
            >
              Refresh search
            </button>
          </p>
        )}
        {!complete && (
          <button
            type="button"
            className="button secondary"
            disabled={searching}
            onClick={() => void readSearch(Boolean(search.page?.next))}
          >
            {searching ? 'Searching' : 'Continue search'}
          </button>
        )}
        {taskResults.length > paletteTaskPageSize && (
          <div className="palette-pages">
            <button
              type="button"
              className="icon-button"
              aria-label="Previous threads"
              disabled={currentPage === 0}
              onClick={() => turnPage(currentPage - 1)}
            >
              <ChevronLeft size={15} aria-hidden="true" />
            </button>
            <span aria-hidden="true">
              {currentPage + 1}/{pages}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label="Next threads"
              disabled={currentPage >= pages - 1}
              onClick={() => turnPage(currentPage + 1)}
            >
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function App() {
  const workspace = useWorkspace();
  const {
    snapshot,
    header,
    projects,
    taskPages,
    connection,
    preview,
    error: workspaceError,
  } = workspace;
  const connectionLabel = preview
    ? 'Preview data'
    : connection === 'connected'
      ? 'Controller connected'
      : connection === 'offline'
        ? 'Controller offline'
        : titleCase(connection);
  const reading = useRef<ReadingPosition | null>(null);
  const [page, setPage] = useState<
    'tasks' | 'settings' | 'recipes' | 'design' | 'away' | 'line' | 'captain'
  >('tasks');
  // A thread whose plan graph Settings opens full size, from Open full size under the plan card.
  const [planGraphOf, setPlanGraphOf] = useState<string | null>(null);
  // A recipe drafted from a finished plan thread opens the Recipes page on that draft. Each draft
  // counts, so a second one opens a fresh page even from the same thread.
  const [recipeDraft, setRecipeDraft] = useState<(ThreadDraft & { seq: number }) | null>(null);
  // The Harness card in Settings opens the Recipes page on its project and one view.
  const [recipesAt, setRecipesAt] = useState<{ projectId: string; view: RecipesView } | null>(null);
  // What the Design page opened on. Each way in counts, so a second one opens the page afresh.
  const [designAt, setDesignAt] = useState<(SheetRequest & { seq: number }) | null>(null);
  // Counts design system saves, so Settings and the thread's Design tab read the record again.
  const [designSaves, setDesignSaves] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const onboarding = useOnboarding(workspace);
  useLocalReconnect(workspace);
  const [prefill, setPrefill] = useState<string | null>(null);
  // Threads deleted here leave the rail at once, before the workspace read catches up.
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const [deleting, setDeleting] = useState<{ id: string; title: string } | null>(null);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  // What the controller said with a delete or a removal, such as a process it could not stop.
  const [removalSaid, setRemovalSaid] = useState<string | null>(null);
  useEffect(() => {
    void workspace.selectTask(selected);
  }, [selected, workspace.selectTask]);
  // Saved crews live in the controller. They are read once it answers, and the first read after
  // the move brings over the crews this window kept before. A failed read shows in
  // Settings > App > Crews with a way to try again.
  useEffect(() => {
    if (connection === 'connected' && workspace.source)
      void loadCrews(workspace.source).catch(() => {});
  }, [connection, workspace.source]);
  // The default model per family lives in this window. The controller gets a copy at connect and
  // after each change, so work that moves to a family on its own starts on the person's choice.
  useEffect(() => {
    const source = workspace.source;
    if (connection !== 'connected' || !source) return;
    const sync = () => {
      const defaults = readFamilyDefaults();
      for (const family of FAMILY_DISPLAY_ORDER)
        void setFamilyModel(source, family, defaults[family] ?? null).catch(() => {});
    };
    sync();
    return onFamilyDefaults(sync);
  }, [connection, workspace.source]);
  useEffect(() => {
    const first = projects[0];
    if (first && !taskPages[first.id]) void workspace.loadTasks(first.id);
  }, [projects, taskPages, workspace.loadTasks]);
  // Read once. After the first thread opens, an empty selection falls back to the first thread.
  const lastThread = useRef(parseLastThread(readPreference(LAST_THREAD_KEY)));
  const [folded, setFolded] = useState(readFoldedProjects);
  const foldProject = (projectId: string, fold: boolean) =>
    setFolded((current) => {
      if (current.has(projectId) === fold) return current;
      const next = new Set(current);
      if (fold) next.add(projectId);
      else next.delete(projectId);
      writePreference(FOLDED_PROJECTS_KEY, JSON.stringify([...next]));
      return next;
    });
  // A removed project leaves this window's memory too, whichever window or command removed it.
  // Its threads leave the rail through their own task.removed events.
  useEffect(
    () =>
      workspace.source?.subscribe((event) => {
        const { type, payload } = event as { type?: string; payload?: { projectId?: string } };
        const projectId = payload?.projectId;
        if (type !== 'project.removed' || !projectId) return;
        setFolded((current) => {
          if (!current.has(projectId)) return current;
          const next = new Set(current);
          next.delete(projectId);
          writePreference(FOLDED_PROJECTS_KEY, JSON.stringify([...next]));
          return next;
        });
        if (lastThread.current?.projectId === projectId) lastThread.current = null;
        if (parseLastThread(readPreference(LAST_THREAD_KEY))?.projectId === projectId)
          writePreference(LAST_THREAD_KEY, '');
      }),
    [workspace.source],
  );
  useEffect(() => {
    if (selected) return;
    const opening = openingThread({
      last: lastThread.current,
      projectIds: projects.map(({ id }) => id),
      pages: taskPages,
      removed,
      unreadable: workspace.navigationStale,
    });
    if (opening.kind === 'load') void workspace.loadTasks(opening.projectId);
    else if (opening.kind === 'select') {
      lastThread.current = null;
      setSelected(opening.taskId);
    }
  }, [selected, projects, taskPages, removed, workspace.navigationStale, workspace.loadTasks]);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readThemeMode);
  const [size, setSize] = useState<ChatSize>(() => {
    const saved = readPreference(CHAT_SIZE_KEY);
    return saved === 'Small' || saved === 'Large' ? saved : 'Medium';
  });
  const chatSize = useMemo(() => ({ size, setSize }), [size]);
  const systemTheme = useSystemTheme();
  const theme = themeMode === 'system' ? systemTheme : themeMode;
  const [collapsed, setCollapsed] = useState(
    () => readPreference('crewkite-sidebar-collapsed-v1') === '1',
  );
  const [hideConnect, setHideConnect] = useState(() => readPreference(HIDE_CONNECT_KEY) === '1');
  const [settingsRow, setSettingsRow] = useState<HTMLDivElement | null>(null);
  // The project a new thread will be created in. Null while a saved thread is open.
  const [newThread, setNewThread] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => newThreadDraft(0));
  // The message a new thread was created with. The thread opens with it before its first read.
  const [firstSend, setFirstSend] = useState<FirstSend | null>(null);
  const [palette, setPalette] = useState(false);
  const paletteOpener = useRef<HTMLElement | null>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const newThreadButton = useRef<HTMLButtonElement>(null);
  const [about, setAbout] = useState(false);
  const task = newThread === null ? snapshot?.tasks.find(({ id }) => id === selected) : undefined;
  // A thread opened from search or a notice shows in the rail, so its folded project opens. A
  // fold the person makes while the thread stays open is left alone, and so is the thread a
  // launch reopens, so a fold survives a restart.
  const unfoldedFor = useRef<string | null>(lastThread.current?.taskId ?? null);
  useEffect(() => {
    if (!task || unfoldedFor.current === task.id) return;
    unfoldedFor.current = task.id;
    if (folded.has(task.projectId)) foldProject(task.projectId, false);
  });
  // A first send can create the thread before the message is accepted. Show that project
  // in the rail while the draft is still open, including when it is the second project.
  const selectedProjectId = task?.projectId ?? projects.find(({ id }) => id === newThread)?.id;
  // A changed workspace clears every page, and each project whose threads were shown reads its page
  // again. Its rows stay until that read lands, so an open row menu or rename is not taken away.
  const lastPages = useRef(taskPages);
  lastPages.current = { ...lastPages.current, ...taskPages };
  const railPage = (projectId: string) =>
    taskPages[projectId] ?? (workspace.navigationStale ? undefined : lastPages.current[projectId]);
  const railTasks = (projectId: string) =>
    (railPage(projectId)?.tasks ?? []).filter(({ id }) => !removed.has(id));
  // A thread just created opens on its first message while the workspace read catches up.
  const fresh =
    !task && newThread === null && firstSend?.task.id === selected ? firstSend.task : null;
  const shown = task ?? fresh;
  const openTaskId = task?.id;
  useEffect(() => {
    if (openTaskId && selectedProjectId)
      writePreference(
        LAST_THREAD_KEY,
        JSON.stringify({ projectId: selectedProjectId, taskId: openTaskId }),
      );
  }, [openTaskId, selectedProjectId]);
  useEffect(() => {
    if (selectedProjectId && !taskPages[selectedProjectId])
      void workspace.loadTasks(selectedProjectId);
  }, [selectedProjectId, taskPages, workspace.loadTasks]);
  // One page is read at a time, after the two above, and each one that lands starts the next.
  useEffect(() => {
    const cleared = projects.find(({ id }) => !taskPages[id] && lastPages.current[id]);
    if (cleared && !workspace.navigationStale) void workspace.loadTasks(cleared.id);
  }, [projects, taskPages, workspace.navigationStale, workspace.loadTasks]);
  // The Recipes page holds an unsaved draft in its own state. While it is open, the rail, the
  // shortcuts, the palette, a notification and the Schedules view's run link change the page
  // through `away`, which asks that page first, and a draft from a thread asks it through the
  // guard below. Buttons on the other pages cannot be reached while it is open.
  const recipesGuard = useRef<((go: () => void, late?: boolean) => void) | null>(null);
  // The Design page holds an unsaved draft the same way, and asks through its own guard.
  const designGuard = useRef<((go: () => void) => void) | null>(null);
  const registerDesignGuard = useCallback((guard: ((go: () => void) => void) | null) => {
    designGuard.current = guard;
  }, []);
  const away = (go: () => void) =>
    page === 'recipes' && recipesGuard.current
      ? recipesGuard.current(go)
      : page === 'design' && designGuard.current
        ? designGuard.current(go)
        : go();
  const leave = useAway(workspace.source, connection === 'connected');
  const activeRecord = leave.read?.active ? leave.read.record : null;
  const projectChoices = useMemo(
    () => projectLabels(projects, activeRecord),
    [projects, activeRecord],
  );
  const [awaySeen, setAwaySeen] = useState(() => readPreference(AWAY_SEEN_KEY));
  const closeAwaySummary = (since: string) => {
    setAwaySeen(since);
    writePreference(AWAY_SEEN_KEY, since);
  };
  const openAway = () =>
    away(() => {
      // Opening the page is reading the summary.
      if (leave.read?.record && !leave.read.active) closeAwaySummary(leave.read.record.since);
      setPage('away');
    });
  // The rail shows the assembly line once a project has one. The palette always opens it.
  const lines = useLine(connection === 'connected' ? workspace.source : undefined, 7, {
    beside: page,
  }).value;
  const standing = waiting(lines);
  const openLine = () => away(() => setPage('line'));
  // The rail button and the palette open the page the same way. Already open, it stays as it
  // is, a draft from a thread included.
  const openRecipes = () => {
    if (page === 'recipes') return;
    away(() => {
      setRecipeDraft(null);
      setRecipesAt(null);
      setPage('recipes');
    });
  };
  // Captain is off until the person turns it on, and the rail and the palette show it only then.
  const captain = useCaptainSettings(workspace.source, connection === 'connected');
  const openCaptain = () => away(() => setPage('captain'));
  // The rail opens the Design page on the project it showed last, else on the open thread's. A link
  // from Settings or a thread names its project and, for a finding, the value to add. Every way in
  // goes through `away`, so a page with unsaved changes asks first, the Design page included.
  // Closing the page puts focus back on what opened it, or on the composer when that is gone.
  const designOpener = useRef<HTMLElement | null>(null);
  const designReturn = useRef<HTMLElement | null | undefined>(undefined);
  const openDesign = (request?: SheetRequest) => {
    const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    away(() => {
      if (page !== 'design') designOpener.current = from;
      setDesignAt((current) => ({
        ...(request ?? {
          projectId: current?.projectId ?? task?.projectId ?? newThread ?? projects[0]?.id ?? '',
        }),
        seq: (current?.seq ?? 0) + 1,
      }));
      setPage('design');
    });
  };
  useEffect(() => {
    const target = designReturn.current;
    if (page === 'design' || target === undefined) return;
    designReturn.current = undefined;
    // The thread view mounts with this render, so focus waits a frame for its composer.
    requestAnimationFrame(() => {
      if (target?.isConnected) target.focus();
      else document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus();
    });
  }, [page]);
  const openDesignRef = useRef(openDesign);
  openDesignRef.current = openDesign;
  const design = useMemo(
    () => ({ open: (request: SheetRequest) => openDesignRef.current(request), saved: designSaves }),
    [designSaves],
  );
  // A draft can arrive after the person moved on, even onto the Recipes page with edits of their
  // own, so it goes through the page's ask like every other way onto it. The page holds its guard
  // only while it is open, and drops a draft that lands while it already asks about another way.
  useEffect(
    () =>
      onRecipeDraft((draft) => {
        const open = () => {
          setRecipeDraft((current) => ({ ...draft, seq: (current?.seq ?? 0) + 1 }));
          setRecipesAt(null);
          setPage('recipes');
        };
        // The page open now asks first, whichever page holds unsaved changes.
        const recipes = recipesGuard.current;
        const design = designGuard.current;
        if (recipes) recipes(open, true);
        else if (design) design(open);
        else open();
      }),
    [],
  );
  function openNewThread(projectId?: string) {
    setDraft((current) => newThreadDraft(current.key + 1));
    setNewThread(projectId ?? task?.projectId ?? projects[0]?.id ?? '');
    setPage('tasks');
  }
  function startThread(projectId?: string) {
    away(() => openNewThread(projectId));
  }
  // The wordmark leads home: a new thread in the current project, out of Settings.
  function goHome() {
    if (header) startThread();
    else away(() => setPage('tasks'));
  }
  // A project the person just added is selected in the rail, and its New thread opens with the
  // cursor in the message box.
  const [addedProject, setAddedProject] = useState<string | null>(null);
  async function addProject() {
    const result = await workspace.pickProject().catch(() => null);
    const project = ProjectSchema.safeParse(result?.entity);
    if (
      !project.success ||
      (result?.outcome !== 'applied' && result?.outcome !== 'already-applied')
    )
      return;
    setAddedProject(project.data.id);
    startThread(project.data.id);
  }
  // The last welcome step opens a new thread in the project with its message, as edited, in the box.
  function finishWelcome(projectId: string, message: string) {
    onboarding.finish();
    setPrefill(message);
    setAddedProject(projectId);
    startThread(projectId);
  }
  // A history search result the open thread scrolls to. Opening a thread any other way clears it.
  const [find, setFind] = useState<HistoryFind | null>(null);
  // Selects a thread and leaves the page alone.
  function selectThread(id: string, first?: FirstSend) {
    setFind(null);
    // The rail lists a task before its first send succeeds. Its draft still owns the text
    // and attachments, so opening that row should bring the same composer back.
    if (!first && newThread !== null && draft.created.current?.id === id) return;
    setFirstSend(first ?? null);
    setNewThread(null);
    setSelected(id);
  }
  function openThread(id: string, first?: FirstSend, found?: HistoryFind) {
    away(() => {
      // A thread in view means the person is under way, so the welcome ends.
      if (onboarding.view.visible) onboarding.finish();
      selectThread(id, first);
      // Set in the same step, so it survives the Recipes page asking first.
      if (found) setFind(found);
      setPage('tasks');
    });
  }
  function openFind(next: HistoryFind) {
    openThread(next.taskId, undefined, next);
  }
  const titles = new Map(
    Object.values(taskPages).flatMap((page) => page.tasks.map((row) => [row.id, row.title])),
  );
  const attention = useThreadAttention({
    source: workspace.source,
    header,
    titles,
    openThreadId: page === 'tasks' && newThread === null ? selected : null,
    onOpenThread: openThread,
    onRemoved: (id) => removedRef.current(id),
  });
  // The rail moves to the thread after the deleted one, or the one before it, or the empty state.
  // A thread removed elsewhere, such as from the command line, leaves the rail the same way.
  const removedRef = useRef<(id: string) => void>(() => {});
  function threadDeleted(id: string) {
    const order = projects.flatMap((project) => railTasks(project.id).map((row) => row.id));
    const rest = order.filter((value) => value !== id);
    const next = rest[Math.min(Math.max(order.indexOf(id), 0), rest.length - 1)] ?? null;
    setRemoved((current) => new Set(current).add(id));
    attention.forget(id);
    setDeleting(null);
    if (selected !== id) return;
    if (!next) setSelected(null);
    // On the Recipes page the selection moves under the page, so a delete never asks about a
    // recipe draft.
    else if (page === 'recipes') selectThread(next);
    else openThread(next);
  }
  removedRef.current = (id) => {
    if (!removed.has(id)) threadDeleted(id);
  };
  // Runs before the dialog opens and after it is removed, so focus goes back where it came from.
  useLayoutEffect(() => {
    if (palette) {
      paletteOpener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      return;
    }
    const opener = paletteOpener.current;
    paletteOpener.current = null;
    if (!opener) return;
    opener.focus();
    if (document.activeElement !== opener) searchButton.current?.focus();
  }, [palette]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    writePreference(CHAT_SIZE_KEY, size);
  }, [size]);
  useEffect(() => {
    writePreference(THEME_KEY, themeMode);
  }, [themeMode]);
  useEffect(() => {
    writePreference('crewkite-sidebar-collapsed-v1', collapsed ? '1' : '0');
  }, [collapsed]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        // Palette commands change the selected thread. Keep them out of other open dialogs.
        const other = [...document.querySelectorAll('dialog[open]')].some(
          (dialog) => !dialog.querySelector('.palette'),
        );
        if (!other) setPalette((open) => !open);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
  // Window shortcuts: Command N, Command comma and Command Option Up and Down. Escape and Up belong
  // to the composer. The handler reads the latest rail through a ref and is added once.
  const keys = useRef({
    open: (_id: string) => {},
    start: () => {},
    settings: () => {},
    order: [] as string[],
    current: null as string | null,
  });
  keys.current = {
    open: openThread,
    start: () => startThread(),
    settings: () => away(() => setPage('settings')),
    order: projects.flatMap((project) => railTasks(project.id).map((row) => row.id)),
    current: page === 'tasks' && newThread === null ? (task?.id ?? null) : null,
  };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const action = shortcutFor(event, {
        mac: isMacPlatform(),
        composerFocused: false,
        composerEmpty: false,
        running: false,
        selecting: false,
        dialogOpen: document.querySelector('dialog[open]') !== null,
      });
      if (!action || action === 'stop-turn' || action === 'edit-last') return;
      event.preventDefault();
      const latest = keys.current;
      if (action === 'new-thread') latest.start();
      else if (action === 'open-settings') latest.settings();
      else {
        const next = adjacentThread(
          latest.order,
          latest.current,
          action === 'next-thread' ? 1 : -1,
        );
        if (next && next !== latest.current) latest.open(next);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
  const inThread = !!header && page === 'tasks' && (newThread !== null || !!task);
  const threadSource = workspace.source;
  const shell = (
    <div className="app-shell" data-chat-size={size}>
      <aside
        id="workspace-navigation"
        className={collapsed ? 'navigation is-collapsed' : 'navigation'}
        aria-label="Workspace navigation"
      >
        <div className="nav-head">
          <button
            type="button"
            className="brand"
            onClick={goHome}
            aria-label="CrewKite home"
            data-tooltip="Home"
          >
            <BrandLogo source={threadSource} header={header} />
          </button>
          <button
            type="button"
            className="icon-button nav-toggle"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            aria-controls="workspace-navigation"
            data-tooltip="Expand sidebar"
          >
            {collapsed ? (
              <PanelLeftOpen size={16} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={16} aria-hidden="true" />
            )}
          </button>
        </div>
        <button
          ref={newThreadButton}
          type="button"
          className="nav-item"
          onClick={() => startThread()}
          disabled={!header}
          data-tooltip="New thread"
          aria-label="New thread"
        >
          <SquarePen size={16} aria-hidden="true" />
          <span className="nav-text">New thread</span>
        </button>
        {/* The expanded rail has one search field. Its palette button carries the shortcut hint. */}
        {threadSource && !collapsed ? (
          <RailSearch
            source={threadSource}
            onOpen={openFind}
            onPalette={() => setPalette(true)}
            paletteHint={searchHint(isMacPlatform())}
            paletteButton={searchButton}
          />
        ) : (
          <button
            ref={searchButton}
            type="button"
            className="search-button"
            onClick={() => setPalette(true)}
            aria-label="Search threads and commands"
            aria-keyshortcuts="Meta+K Control+K"
            data-tooltip="Search"
          >
            <Search size={14} aria-hidden="true" />
            <span className="nav-text">Search</span>
            <kbd>{searchHint(isMacPlatform())}</kbd>
          </button>
        )}
        {/* The list stays mounted while the rail shows, so it keeps its scroll position. */}
        <div className="nav-scroll" hidden={collapsed}>
          <div className="nav-label">
            PROJECTS
            {workspace.canPickProject && (
              <button
                type="button"
                className="icon-button"
                aria-label="Add project"
                title="Add project"
                disabled={workspace.pending || connection !== 'connected'}
                onClick={() => void addProject()}
              >
                <FolderPlus size={15} aria-hidden="true" />
              </button>
            )}
          </div>
          {projectChoices.map((project) => {
            const open = !folded.has(project.id);
            return (
              <div key={project.id} className="project-group">
                <div
                  className={
                    project.id === (newThread ?? task?.projectId)
                      ? 'project-name is-selected'
                      : 'project-name'
                  }
                  aria-current={project.id === (newThread ?? task?.projectId) ? 'true' : undefined}
                >
                  <button
                    type="button"
                    className="project-toggle"
                    aria-expanded={open}
                    aria-controls={`project-threads-${project.id}`}
                    aria-label={`${open ? 'Collapse' : 'Expand'} ${project.name}`}
                    onClick={() => foldProject(project.id, open)}
                  >
                    <ChevronRight
                      size={12}
                      className={open ? 'expanded' : undefined}
                      aria-hidden="true"
                    />
                  </button>
                  <Folder size={15} />
                  <span className="project-title" title={project.name}>
                    {project.name}
                  </span>
                  <span className="count">{project.taskCount}</span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`New thread in ${project.name}`}
                    title={`New thread in ${project.name}`}
                    onClick={() => startThread(project.id)}
                  >
                    <Plus size={14} aria-hidden="true" />
                  </button>
                  {threadSource && (
                    <RailMenu
                      label={`Actions for ${project.name}`}
                      className="project-more"
                      items={[
                        {
                          label: 'Remove project',
                          danger: true,
                          run: () => setRemoving({ id: project.id, name: project.name }),
                        },
                      ]}
                    />
                  )}
                </div>
                {/* Folded threads stay mounted, so a rename in progress keeps its draft. */}
                <div id={`project-threads-${project.id}`} hidden={!open}>
                  {railTasks(project.id).map((value) => {
                    const current = page === 'tasks' && newThread === null && task?.id === value.id;
                    return threadSource ? (
                      <RailThread
                        key={value.id}
                        source={threadSource}
                        taskId={value.id}
                        title={value.title}
                        activity={attention.activity(
                          value.id,
                          value.chatActivity,
                          railPage(project.id)?.cursor ?? '0',
                        )}
                        unseen={attention.unseen.has(value.id)}
                        current={current}
                        onOpen={() => openThread(value.id)}
                        onDelete={() => setDeleting({ id: value.id, title: value.title })}
                        onError={workspace.setError}
                      />
                    ) : null;
                  })}
                  {project.taskCount === 0 && <p className="nav-empty">No threads yet</p>}
                  {project.taskCount > 0 && !railPage(project.id) && (
                    <button
                      type="button"
                      className="task-link"
                      disabled={workspace.navigationBusy}
                      onClick={() => void workspace.loadTasks(project.id)}
                    >
                      Show threads
                    </button>
                  )}
                  {taskPages[project.id] && !taskPages[project.id].complete && (
                    <button
                      type="button"
                      className="task-link"
                      disabled={workspace.navigationBusy}
                      onClick={() => void workspace.loadTasks(project.id, true)}
                    >
                      Load more threads
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {workspace.navigationStale && (
            <p className="nav-empty" role="status">
              Navigation changed. Refresh to continue.{' '}
              <button
                type="button"
                onClick={() => void workspace.refreshNavigation().catch(() => {})}
              >
                Refresh navigation
              </button>
            </p>
          )}
          {workspace.projectPage && !workspace.projectPage.complete && (
            <button
              type="button"
              className="task-link"
              disabled={workspace.navigationBusy}
              onClick={() => void workspace.loadProjects()}
            >
              Load more projects
            </button>
          )}
        </div>
        {header && !collapsed && (
          <RailUsage
            source={threadSource}
            header={header}
            settingsRow={settingsRow}
            hideConnect={hideConnect}
            onHideConnect={(hide) => {
              setHideConnect(hide);
              writePreference(HIDE_CONNECT_KEY, hide ? '1' : '0');
            }}
            onOpenSettings={(family, account) =>
              away(() => {
                setPage('settings');
                focusSettingsCard(family, account);
              })
            }
            refresh={workspace.refresh}
          />
        )}
        <div className="nav-bottom">
          {captain?.on && (
            <button
              type="button"
              className={`nav-item ${page === 'captain' ? 'active' : ''}`}
              aria-current={page === 'captain' ? 'page' : undefined}
              onClick={openCaptain}
              data-tooltip="Captain"
            >
              <ShipWheel size={16} aria-hidden="true" />
              <span className="nav-text">Captain</span>
              <ChevronRight size={12} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className={`nav-item ${page === 'away' ? 'active' : ''}`}
            aria-current={page === 'away' ? 'page' : undefined}
            onClick={openAway}
            data-tooltip="Away"
          >
            <Sunrise size={16} aria-hidden="true" />
            <span className="nav-text">
              {leave.read?.active && leave.read.record
                ? `Away until ${clock(leave.read.record.until)}`
                : 'Away'}
            </span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
          {(page === 'line' || !!lines?.lines.length) && (
            <button
              type="button"
              className={`nav-item ${page === 'line' ? 'active' : ''}`}
              aria-current={page === 'line' ? 'page' : undefined}
              aria-label={standing ? `Assembly line, ${standing} waiting for you` : 'Assembly line'}
              onClick={openLine}
              data-tooltip="Assembly line"
            >
              <Factory size={16} aria-hidden="true" />
              <span className="nav-text">
                {standing ? `Assembly line (${standing})` : 'Assembly line'}
              </span>
              <ChevronRight size={12} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className={`nav-item ${page === 'recipes' ? 'active' : ''}`}
            aria-current={page === 'recipes' ? 'page' : undefined}
            onClick={openRecipes}
            data-tooltip="Recipes"
          >
            <ListChecks size={16} aria-hidden="true" />
            <span className="nav-text">Recipes</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`nav-item ${page === 'design' ? 'active' : ''}`}
            aria-current={page === 'design' ? 'page' : undefined}
            onClick={() => {
              if (page !== 'design') openDesign();
            }}
            disabled={projects.length === 0}
            data-tooltip="Design"
          >
            <Palette size={16} aria-hidden="true" />
            <span className="nav-text">Design</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
          <div className="nav-settings" ref={setSettingsRow}>
            <button
              type="button"
              className={`nav-item ${page === 'settings' ? 'active' : ''}`}
              aria-current={page === 'settings' ? 'page' : undefined}
              onClick={() => away(() => setPage('settings'))}
              data-tooltip="Settings"
            >
              <Settings size={16} aria-hidden="true" />
              <span className="nav-text">Settings</span>
              <ChevronRight size={12} aria-hidden="true" />
            </button>
          </div>
          <div className="connection-line">
            <span className="connection-status" data-tooltip={connectionLabel}>
              <span className={`connection-dot ${connection}`} />
              <span className="nav-text">{connectionLabel}</span>
              {preview && (
                <span className="prototype-tag" aria-hidden="true">
                  D0
                </span>
              )}
            </span>
            {!preview && connection !== 'connected' && (
              <button
                type="button"
                className="icon-button"
                onClick={() => void workspace.reconnect()}
                disabled={workspace.pending || connection === 'connecting'}
                aria-label="Reconnect controller"
                data-tooltip="Reconnect controller"
              >
                <RefreshCw size={15} />
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              onClick={() => setAbout(true)}
              aria-label="About CrewKite"
              data-tooltip="About CrewKite"
            >
              <Info size={15} />
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={() => setThemeMode(theme === 'dark' ? 'light' : 'dark')}
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
              data-tooltip={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            >
              {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </div>
      </aside>
      <div className={inThread ? 'workspace-body is-thread' : 'workspace-body'}>
        {preview && (
          <div className="preview-banner">
            <Info size={14} />
            <span>Interface preview. No worker, checks or provider calls run here.</span>
          </div>
        )}
        {/* Only changes that keep a receipt raise this. Provider setup, Stop and the answer to an
            ask send again with a new key and never show it. */}
        <RetryBanner
          held={workspace.retryHeld}
          disabled={workspace.pending || connection !== 'connected'}
          retry={() => workspace.retryCommand()}
          discard={workspace.discardRetry}
        />
        <CrashBanner source={workspace.source} taskId={task?.id} />
        {page !== 'away' && (
          <AwayBanner
            source={workspace.source}
            read={leave.read}
            refresh={leave.refresh}
            seen={awaySeen}
            onSeen={closeAwaySummary}
            onOpen={openAway}
          />
        )}
        {removalSaid && (
          <div className="error-banner" role="status">
            <AlertTriangle size={16} />
            <span>{removalSaid}</span>
            <button
              type="button"
              className="icon-button"
              onClick={() => setRemovalSaid(null)}
              aria-label="Dismiss"
            >
              <X size={14} />
            </button>
          </div>
        )}
        {workspaceError && (
          <div className="error-banner" role="alert">
            <AlertTriangle size={16} />
            <span>{workspaceError}</span>
            <button
              type="button"
              className="icon-button"
              onClick={() => workspace.setError(null)}
              aria-label="Dismiss error"
            >
              <X size={14} />
            </button>
          </div>
        )}
        {connection === 'offline' && workspace.offlineReason && (
          <p className="recovery-banner" role="status">
            {workspace.offlineReason}
          </p>
        )}
        {workspace.detailStale && (
          <p className="recovery-banner" role="status">
            Reconnecting thread detail. Displayed state is stale; controls resume after refresh.
          </p>
        )}
        {newThread !== null && threadSource && (
          <Activity key={draft.key} mode={header && page === 'tasks' ? 'visible' : 'hidden'}>
            <NewThread
              draftState={draft}
              source={threadSource}
              createTask={workspace.command}
              projects={projectChoices}
              projectId={newThread}
              onProject={setNewThread}
              onCreated={openThread}
              onOpenSettings={() => setPage('settings')}
              onAddProject={workspace.canPickProject ? () => void addProject() : null}
              focusComposer={addedProject === newThread}
              prefill={prefill}
              onPrefilled={() => setPrefill(null)}
              localSetup={header?.localSetup}
              refresh={workspace.refresh}
              blocked={connection === 'connected' ? null : 'Reconnect to the controller to send.'}
            />
          </Activity>
        )}
        {!header ? (
          <div className="loading-workspace">
            <Empty
              icon={connection === 'offline' ? <AlertTriangle /> : <RefreshCw className="spin" />}
              title={connection === 'offline' ? 'Controller unavailable' : 'Opening the workspace'}
            >
              Threads appear after the desktop connects to its controller.
            </Empty>
            {(connection === 'offline' || (connection === 'connected' && workspaceError)) && (
              <button
                type="button"
                className="button secondary"
                onClick={() => void workspace.reconnect()}
              >
                <RefreshCw size={14} />
                Retry connection
              </button>
            )}
          </div>
        ) : page === 'away' && workspace.source ? (
          <AwayPage
            source={workspace.source}
            read={leave.read}
            refresh={leave.refresh}
            hasThread={(id) => !removed.has(id)}
            onOpenThread={openThread}
            onClose={() => setPage('tasks')}
          />
        ) : page === 'line' && workspace.source ? (
          <LinePage
            source={workspace.source}
            hasThread={(id) => !removed.has(id)}
            onOpenThread={openThread}
            onClose={() => setPage('tasks')}
          />
        ) : page === 'recipes' && workspace.source ? (
          <RecipesPage
            source={workspace.source}
            projects={projects}
            projectId={recipesAt?.projectId ?? task?.projectId ?? projects[0]?.id ?? null}
            view={recipesAt?.view}
            catalogChanged={header}
            key={recipeDraft ? `draft-${recipeDraft.seq}` : 'recipes'}
            threadDraft={recipeDraft}
            schedules={(props) => (
              <SchedulesView
                {...props}
                hasThread={(id) => !removed.has(id)}
                onOpenThread={openThread}
              />
            )}
            results={(props) =>
              workspace.source && <ResultsView source={workspace.source} {...props} />
            }
            registerGuard={(guard) => {
              recipesGuard.current = guard;
            }}
            onOpenThread={(id) => {
              // The page already asked before it called this.
              recipesGuard.current = null;
              openThread(id);
            }}
            onClose={() => {
              setRecipeDraft(null);
              setRecipesAt(null);
              setPage('tasks');
            }}
          />
        ) : page === 'design' && workspace.source && designAt?.projectId ? (
          <DesignPage
            key={`${designAt.projectId}-${designAt.seq}`}
            source={workspace.source}
            projects={projects}
            request={designAt}
            onProject={(projectId) =>
              setDesignAt((current) => ({ projectId, seq: (current?.seq ?? 0) + 1 }))
            }
            onSaved={() => setDesignSaves((count) => count + 1)}
            registerGuard={registerDesignGuard}
            thread={(id) =>
              Object.values(taskPages)
                .flatMap((loaded) => loaded.tasks)
                .find((row) => row.id === id) ?? null
            }
            onFixInThread={(message) =>
              // The message goes in the box only once the page has let the person leave.
              away(() => {
                setPrefill(message);
                openNewThread(designAt.projectId);
              })
            }
            onOpenThread={(id) => openThread(id)}
            onClose={() => {
              // The page already asked before it called this.
              designGuard.current = null;
              designReturn.current = designOpener.current;
              designOpener.current = null;
              setPage('tasks');
            }}
          />
        ) : page === 'captain' && workspace.source ? (
          <CaptainPage
            source={workspace.source}
            header={header}
            draftStatus={() => {
              if (newThread === null) return null;
              if (draft.sendGate.pending()) return 'sending';
              if (draft.files.pending > 0) return 'reading';
              return draft.files.attached ? 'files' : null;
            }}
            onOpenThread={(id) => openThread(id)}
            onStartThread={(projectId, text) => {
              setPrefill(text);
              openNewThread(projectId);
            }}
            onOpenSettings={() => {
              setPage('settings');
              focusSection('settings-captain');
            }}
            onClose={() => setPage('tasks')}
          />
        ) : page === 'settings' ? (
          <SettingsPage
            workspace={workspace}
            projectChoices={projectChoices}
            header={header}
            theme={themeMode}
            onTheme={setThemeMode}
            threadId={task?.id}
            openPlanOf={planGraphOf}
            onOpenedPlan={() => setPlanGraphOf(null)}
            onClose={() => setPage('tasks')}
            onOpenThread={openThread}
            onOpenRecipes={(projectId, view) =>
              away(() => {
                setRecipeDraft(null);
                setRecipesAt({ projectId, view });
                setPage('recipes');
              })
            }
            onShowWelcome={() => {
              onboarding.restart();
              setNewThread(null);
              setPage('tasks');
            }}
          />
        ) : onboarding.view.visible && newThread === null ? (
          <Onboarding
            workspace={workspace}
            header={header}
            catalog={onboarding.catalog}
            modelRead={onboarding.modelRead}
            view={onboarding.view}
            draft={onboarding.draft}
            onContinue={onboarding.next}
            onBack={onboarding.back}
            onSkip={() => {
              onboarding.finish();
              // The welcome unmounts with the button that was pressed, so focus goes to the rail.
              requestAnimationFrame(() => newThreadButton.current?.focus());
            }}
            onFinish={finishWelcome}
          />
        ) : !threadSource ? (
          <div className="loading-workspace" role="alert">
            <p>The desktop bridge is unavailable.</p>
          </div>
        ) : newThread !== null ? null : selected && !snapshot && !fresh ? (
          <OpeningSnapshot key={selected} onRetry={() => void workspace.selectTask(selected)} />
        ) : shown ? (
          <ThreadView
            key={shown.id}
            reading={reading}
            source={threadSource}
            task={shown}
            first={firstSend}
            projectId={shown.projectId}
            projectName={projects.find(({ id }) => id === shown.projectId)?.name ?? 'Project'}
            header={header}
            preview={preview}
            connection={connection}
            refresh={workspace.refresh}
            find={find?.taskId === shown.id ? find : null}
            onNewThread={() => startThread()}
            onOpenSettings={() => setPage('settings')}
            onOpenGraph={() => {
              // Settings shows the thread's project, and its Graphs card opens this plan.
              writeSettingsProject(shown.projectId);
              setPlanGraphOf(shown.id);
              setPage('settings');
              focusSection('settings-graphs');
            }}
          />
        ) : (
          <WorkspaceEmpty
            projects={projects}
            canAddProject={workspace.canPickProject}
            busy={workspace.pending || connection !== 'connected'}
            onAddProject={() => void addProject()}
            onNewThread={() => startThread()}
          />
        )}
      </div>
      {about && <About preview={preview} onClose={() => setAbout(false)} />}
      {removing && threadSource && (
        <RemoveProjectDialog
          source={threadSource}
          projectId={removing.id}
          name={removing.name}
          titleOf={(taskId) => titles.get(taskId) ?? 'A thread'}
          onRemoved={(said) => {
            if (said) setRemovalSaid(said);
            setRemoving(null);
          }}
          onClose={() => setRemoving(null)}
        />
      )}
      {deleting && threadSource && (
        <DeleteThreadDialog
          source={threadSource}
          taskId={deleting.id}
          title={deleting.title}
          onDeleted={(said) => {
            // A later removal with nothing to say leaves an earlier note until it is dismissed.
            if (said) setRemovalSaid(said);
            threadDeleted(deleting.id);
          }}
          onClose={() => setDeleting(null)}
        />
      )}
      {palette && (
        <Dialog title="Search threads and commands" onClose={() => setPalette(false)}>
          <CommandPalette
            commands={buildPaletteCommands({
              newThread: () => startThread(),
              openSettings: () => away(() => setPage('settings')),
              openSettingsSection: (id) =>
                away(() => {
                  setPage('settings');
                  focusSection(id);
                }),
              openRecipes,
              openAway,
              openLine,
              openCaptain: captain?.on ? openCaptain : null,
              about: () => setAbout(true),
              switchThread: (step) => {
                const next = adjacentThread(keys.current.order, keys.current.current, step);
                if (next && next !== keys.current.current) openThread(next);
              },
              addProject: workspace.canPickProject ? () => void addProject() : null,
              reconnect:
                !preview && connection !== 'connected' ? () => void workspace.reconnect() : null,
              theme,
              toggleTheme: () => setThemeMode(theme === 'dark' ? 'light' : 'dark'),
              sidebarCollapsed: collapsed,
              toggleSidebar: () => setCollapsed(!collapsed),
            })}
            workspace={workspace}
            projects={projects}
            onOpenTask={(id) => {
              setPalette(false);
              openThread(id);
            }}
            onClose={() => setPalette(false)}
          />
        </Dialog>
      )}
    </div>
  );
  // Settings and a thread's Design tab open the Design page through this, and read its saves.
  return (
    <DesignContext.Provider value={design}>
      <ChatSizeContext.Provider value={chatSize}>{shell}</ChatSizeContext.Provider>
    </DesignContext.Provider>
  );
}

const credits = [
  {
    name: 'Ponytail',
    description: 'The contribution ladder in CONTRIBUTING.md is adapted from it.',
    repository: 'DietrichGebert/ponytail',
    pin: '552acd5efd0aeae2583a12efe39373d2f076f25e',
  },
  {
    name: 'ADHD',
    description: 'Influenced the design of bounded assumption challenges.',
    repository: 'UditAkhourii/adhd',
    pin: '7b91ce601ed951c1a9658c63f6f9550d2486525b',
  },
  {
    name: 'multi',
    description: 'Influenced the design of independent and round-robin review.',
    repository: 'szarkans/multi',
    pin: 'fcbe236a4fff1e513756c80e63ffb590b0fb1b19',
  },
];
const noticesLink = 'https://github.com/rjk6831/crewkite/blob/main/docs/credits.md';

function About({ onClose, preview }: { onClose: () => void; preview: boolean }) {
  return (
    <Dialog title="About CrewKite" eyebrow="LOCAL CODING WORKSPACE" onClose={onClose}>
      <div className="about-content">
        <div className="about-attribution">
          <strong>CrewKite by Roots No Limits LLC</strong>
          <span>Soar to new heights with CrewKite.</span>
          <span>Created by Raymond J. Kraft</span>
        </div>
        <p>
          CrewKite runs coding threads with OpenAI, Anthropic, Google, Grok and local models. Each
          thread works in a copy of your project. You can accept a change in the Changes tab or turn
          on Landing to let changes through under the rules you set for that project.
        </p>
        {preview && (
          <div className="about-build">
            <span>Preview data with scripted replies</span>
          </div>
        )}
        <h3>Credits</h3>
        <p className="muted">
          These projects influenced the design. No runtime code from them is included.{' '}
          <ExternalLink href={noticesLink}>Notices and license texts</ExternalLink>
        </p>
        <div className="credit-sources">
          {credits.map((credit) => (
            <section key={credit.name}>
              <div>
                <h4>{credit.name}</h4>
                <ExternalLink href={`https://github.com/${credit.repository}/tree/${credit.pin}`}>
                  {credit.repository}
                  <ArrowUpRight size={12} />
                </ExternalLink>
              </div>
              <p>{credit.description}</p>
              <code>Source revision {short(credit.pin)}</code>
            </section>
          ))}
        </div>
        <div className="about-license">
          <span>Apache License 2.0 · © 2026 Roots No Limits LLC</span>
        </div>
      </div>
    </Dialog>
  );
}

// The task read for a new thread usually lands within a second. A skeleton holds the space, and
// Try again shows only when ten seconds pass without it.
function OpeningSnapshot({ onRetry }: { onRetry: () => void }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 10_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="loading-workspace" role="status">
      <OpeningThread />
      {late && (
        <button type="button" className="button secondary" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
