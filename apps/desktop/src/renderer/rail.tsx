import type { ChatThreadActivity, ProjectRemoval, WorkspaceState } from '@crewkite/contracts';
import { Ellipsis } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useId, useRef, useState } from 'react';
import { Dialog } from './components.tsx';
import {
  activityLabel,
  foldActivity,
  type LiveActivity,
  type NoticeMemory,
  noticeTitle,
  type RailEvent,
  removedThread,
  shownActivity,
  threadNotices,
} from './rail-activity.ts';
import type { DesktopSource } from './source.ts';
import { deleteThread, readProjectRemoval, readThread, removeProject } from './thread/commands.ts';
import { ThreadHolds } from './thread/github-section.tsx';
import { TitleField } from './thread/thread-title.tsx';
import './rail.css';

// A permission the thread policy or Balanced answers arrives within milliseconds of its request.
// Holding notices this long lets that answer cancel the notice, and a person waiting on a
// notification does not notice the delay.
const NOTICE_BATCH_MS = 750;
const noticeTypes = new Set(['turn.completed', 'permission.requested', 'permission.resolved']);
const noticeEvent = (event: RailEvent) =>
  event.type === 'chat.thread' ||
  (event.type === 'agent.event' &&
    noticeTypes.has((event.payload as { type?: string } | null)?.type ?? ''));

const windowFocused = () => document.hasFocus() && document.visibilityState === 'visible';

/**
 * Live rail state and thread notices. The dot follows chat.turn events between page reads. A
 * notice goes to main when the window is unfocused or another thread is open, and the badge counts
 * the threads with a notice the person has not opened since.
 */
export function useThreadAttention({
  source,
  header,
  titles,
  openThreadId,
  onOpenThread,
  onRemoved,
}: {
  source: DesktopSource | undefined;
  header: WorkspaceState | null;
  titles: ReadonlyMap<string, string>;
  openThreadId: string | null;
  onOpenThread: (taskId: string) => void;
  /** A thread was deleted, here or elsewhere. The rail drops it. */
  onRemoved: (taskId: string) => void;
}) {
  const [live, setLive] = useState<LiveActivity>(() => new Map());
  const [unseen, setUnseen] = useState<ReadonlySet<string>>(() => new Set());
  const [focused, setFocused] = useState(windowFocused);
  const view = useRef({ focused, openThreadId });
  view.current = { focused, openThreadId };
  const titleRef = useRef(titles);
  titleRef.current = titles;
  const unseenRef = useRef(unseen);
  unseenRef.current = unseen;
  const openRef = useRef(onOpenThread);
  openRef.current = onOpenThread;
  const removedRef = useRef(onRemoved);
  removedRef.current = onRemoved;
  const sentBadge = useRef(0);
  // Events up to the first workspace read happened before this window could show them.
  const memory = useRef<NoticeMemory | null>(null);
  if (!memory.current && header)
    memory.current = { since: BigInt(header.cursor), chains: new Map() };
  const ready = header !== null;

  useEffect(() => {
    const update = () => setFocused(windowFocused());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  useEffect(() => {
    if (!source || !ready) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const batch: RailEvent[] = [];
    const flush = () => {
      timer = null;
      const events = batch.splice(0);
      if (!memory.current) return;
      const result = threadNotices(events, view.current, memory.current);
      memory.current = result.memory;
      if (!result.notices.length) return;
      const next = new Set(unseenRef.current);
      for (const notice of result.notices) next.add(notice.taskId);
      unseenRef.current = next;
      setUnseen(next);
      sentBadge.current = next.size;
      for (const notice of result.notices)
        void source
          .threadAttention?.({
            badge: next.size,
            notice: {
              taskId: notice.taskId,
              title: noticeTitle(titleRef.current.get(notice.taskId)),
              kind: notice.kind,
            },
          })
          .catch(() => {});
    };
    const stop = source.subscribe((event) => {
      if (event.type === 'chat.turn') setLive((current) => foldActivity(current, event));
      const gone = removedThread(event);
      if (gone) removedRef.current(gone);
      if (!noticeEvent(event)) return;
      batch.push(event);
      timer ??= setTimeout(flush, NOTICE_BATCH_MS);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [source, ready]);

  // Looking at a thread is seeing it.
  useEffect(() => {
    if (!focused || !openThreadId) return;
    setUnseen((current) => {
      if (!current.has(openThreadId)) return current;
      const next = new Set(current);
      next.delete(openThreadId);
      return next;
    });
  }, [focused, openThreadId]);

  useEffect(() => {
    if (unseen.size === sentBadge.current) return;
    sentBadge.current = unseen.size;
    void source?.threadAttention?.({ badge: unseen.size, notice: null }).catch(() => {});
  }, [source, unseen]);

  useEffect(() => source?.onOpenThread?.((taskId) => openRef.current(taskId)), [source]);

  return {
    activity: (taskId: string, summary: ChatThreadActivity, pageCursor: string) =>
      shownActivity(live, taskId, summary, pageCursor),
    unseen,
    forget: (taskId: string) =>
      setUnseen((current) => {
        if (!current.has(taskId)) return current;
        const next = new Set(current);
        next.delete(taskId);
        return next;
      }),
  };
}

/**
 * One thread in the rail: one status dot and its title, and a menu with Rename and Delete. The row
 * holds nothing else, so a refused rename reports through `onError`.
 */
export function RailThread({
  source,
  taskId,
  title,
  activity,
  unseen,
  current,
  onOpen,
  onDelete,
  onError,
}: {
  source: DesktopSource;
  taskId: string;
  title: string;
  activity: ChatThreadActivity;
  unseen: boolean;
  current: boolean;
  onOpen: () => void;
  onDelete: () => void;
  onError: (message: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = unseen ? `${activityLabel[activity]}, new` : activityLabel[activity];
  return (
    <div className={`rail-thread${current ? ' active' : ''}`}>
      {renaming ? (
        <div className="rail-thread-edit">
          <span
            className={`status-dot state-${activity}${unseen ? ' is-unseen' : ''}`}
            aria-hidden="true"
          />
          <TitleField
            source={source}
            taskId={taskId}
            title={title}
            className="rail-title-field"
            onDone={(said) => {
              setRenaming(false);
              if (said) onError(said);
              trigger.current?.focus();
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          className={`task-link ${current ? 'active' : ''}`}
          aria-current={current ? 'page' : undefined}
          onClick={onOpen}
        >
          <span
            className={`status-dot state-${activity}${unseen ? ' is-unseen' : ''}`}
            aria-hidden="true"
          />
          <span>{title}</span>
          <span className="rail-sr">, {label}</span>
        </button>
      )}
      <RailMenu
        trigger={trigger}
        label={`Actions for ${title}`}
        className="rail-thread-more"
        items={[
          { label: 'Rename', run: () => setRenaming(true) },
          { label: 'Delete', run: onDelete, danger: true },
        ]}
      />
    </div>
  );
}

/** A row's actions behind one button, in a menu that arrow keys move through. */
export function RailMenu({
  label,
  items,
  className,
  trigger: given,
}: {
  label: string;
  items: { label: string; run: () => void; danger?: boolean }[];
  className: string;
  /** The button, for a row that moves focus back to it itself. */
  trigger?: RefObject<HTMLButtonElement | null>;
}) {
  const [menu, setMenu] = useState(false);
  const menuId = useId();
  const own = useRef<HTMLButtonElement>(null);
  const trigger = given ?? own;
  const list = useRef<HTMLDivElement>(null);
  const shown = useRef(false);
  shown.current = menu;
  useEffect(() => {
    const size = () => console.log(`[trace] ${performance.now() | 0} resize`);
    window.addEventListener('resize', size);
    return () => {
      window.removeEventListener('resize', size);
      if (shown.current)
        console.log(`[trace] ${performance.now() | 0} row removed with its menu open: ${label}`);
    };
  }, []);
  useEffect(() => {
    if (!menu) return;
    console.log(`[trace] ${performance.now() | 0} menu open: ${label}`);
    list.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const away = (event: MouseEvent) => {
      if (!list.current?.contains(event.target as Node) && event.target !== trigger.current) {
        console.log(`[trace] ${performance.now() | 0} menu closed by a press elsewhere`);
        setMenu(false);
      }
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [menu, trigger]);
  const close = () => {
    setMenu(false);
    trigger.current?.focus();
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`icon-button ${className}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={menu}
        aria-controls={menu ? menuId : undefined}
        onClick={() => setMenu(!menu)}
      >
        <Ellipsis size={14} aria-hidden="true" />
      </button>
      {menu && (
        <div
          ref={list}
          id={menuId}
          className="rail-menu"
          role="menu"
          aria-label={label}
          onKeyDown={(event) => {
            const options = [
              ...(list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
            ];
            const index = options.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === 'Escape' || event.key === 'Tab') {
              if (event.key === 'Escape') event.preventDefault();
              close();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const step = event.key === 'ArrowDown' ? 1 : -1;
              options[(index + step + options.length) % options.length]?.focus();
            }
          }}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={item.danger ? 'rail-menu-danger' : undefined}
              onClick={() => {
                setMenu(false);
                item.run();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** "group 4812" or "groups 4812, 4813". */
const groupWords = (groups: readonly number[]) =>
  `${groups.length === 1 ? 'group' : 'groups'} ${groups.join(', ')}`;

/**
 * Asks before a delete and names what goes and what stays. A write outside the copy with no
 * settled result keeps the thread, so it is listed here with its own Check and Settle, and Delete
 * waits until each one has one. A process CrewKite cannot prove gone is named and never stops it.
 */
export function DeleteThreadDialog({
  source,
  taskId,
  title,
  onDeleted,
  onClose,
}: {
  source: DesktopSource;
  taskId: string;
  title: string;
  /** Hears what the controller said with the delete, such as a process it could not stop. */
  onDeleted: (said: string | null) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const [groups, setGroups] = useState<readonly number[]>([]);
  useEffect(() => {
    let active = true;
    readThread(source, taskId).then(
      (read) =>
        active &&
        setGroups(
          read.thread.ownershipUnknown
            ? [...new Set(read.turns.flatMap((turn) => turn.groups ?? []))]
            : [],
        ),
      // The controller names the groups in its answer as well.
      () => {},
    );
    return () => {
      active = false;
    };
  }, [source, taskId]);
  async function confirm() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await deleteThread(source, taskId);
      onDeleted(result.next ?? null);
    } catch (failure) {
      setMessage(failure instanceof Error ? failure.message : 'The thread was not deleted.');
      setBusy(false);
    }
  }
  return (
    <Dialog title="Delete thread" onClose={onClose}>
      <div className="rail-delete">
        <p>
          Delete <strong>{title}</strong>?
        </p>
        <p className="muted">
          Its scratch copy and attached files are removed. Branches you accepted from it stay in the
          repository.
        </p>
        {groups.length > 0 && (
          <p className="muted">
            A process CrewKite started for this thread may still run ({groupWords(groups)}).
            Deleting does not stop it.
          </p>
        )}
        {!!held && (
          <p className="muted">These writes have no result yet. Settle each one, then delete.</p>
        )}
        <ThreadHolds source={source} taskId={taskId} onCount={setHeld} />
        {message && (
          <p className="rail-delete-error" role="alert">
            {message}
          </p>
        )}
      </div>
      <div className="dialog-footer">
        <button type="button" className="button secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button stop"
          disabled={busy || !!held}
          onClick={() => void confirm()}
        >
          {busy ? 'Deleting' : 'Delete thread'}
        </button>
      </div>
    </Dialog>
  );
}

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/**
 * Asks before a project leaves CrewKite. It names what goes and says the folder stays. A task from
 * before chat refuses the removal, and a thread's write with no settled result is listed with its
 * own Check and Settle, so Remove waits until each one has one.
 */
export function RemoveProjectDialog({
  source,
  projectId,
  name,
  titleOf,
  onRemoved,
  onClose,
}: {
  source: DesktopSource;
  projectId: string;
  name: string;
  titleOf: (taskId: string) => string;
  /** Hears what the controller said with the removal, such as a process it could not stop. */
  onRemoved: (said: string | null) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [removal, setRemoval] = useState<ProjectRemoval | null>(null);
  const [held, setHeld] = useState<ReadonlyMap<string, number | null>>(() => new Map());
  useEffect(() => {
    let active = true;
    readProjectRemoval(source, projectId).then(
      (read) => active && setRemoval(read),
      (failure: unknown) =>
        active &&
        setMessage(failure instanceof Error ? failure.message : 'The project could not be read.'),
    );
    return () => {
      active = false;
    };
  }, [source, projectId]);
  const counter = useCallback(
    (taskId: string) => (count: number | null) =>
      setHeld((current) =>
        current.get(taskId) === count ? current : new Map(current).set(taskId, count),
      ),
    [],
  );
  const holding = [...held.values()].some((count) => !!count);
  async function confirm() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await removeProject(source, projectId);
      onRemoved(result.next ?? null);
    } catch (failure) {
      setMessage(failure instanceof Error ? failure.message : 'The project was not removed.');
      setBusy(false);
    }
  }
  return (
    <Dialog title="Remove project" onClose={onClose}>
      <div className="rail-delete">
        <p>
          Remove <strong>{name}</strong> from CrewKite?
        </p>
        {removal ? (
          <p className="muted">
            This deletes{' '}
            {counted(
              removal.threads,
              'thread and its scratch copy',
              'threads and their scratch copies',
            )}
            , {counted(removal.recipes, 'recipe', 'recipes')},{' '}
            {counted(removal.results, 'result', 'results')} and{' '}
            {counted(removal.notes, 'note', 'notes')}. The folder{' '}
            {removal.path ? <code>{removal.path}</code> : 'of the project'} stays on disk,
            untouched, with its branches.
          </p>
        ) : (
          !message && <p className="muted">Reading what the project holds.</p>
        )}
        {!!removal?.runTasks && (
          <p className="rail-delete-error" role="alert">
            {counted(removal.runTasks, 'task holds', 'tasks hold')} records of runs from before
            chat, so the project stays.
          </p>
        )}
        {holding && (
          <p className="muted">These writes have no result yet. Settle each one, then remove.</p>
        )}
        {removal?.holding.map((taskId) => (
          <div key={taskId} className="rail-remove-thread">
            {!!held.get(taskId) && <h3>{titleOf(taskId)}</h3>}
            <ThreadHolds source={source} taskId={taskId} onCount={counter(taskId)} />
          </div>
        ))}
        {message && (
          <p className="rail-delete-error" role="alert">
            {message}
          </p>
        )}
      </div>
      <div className="dialog-footer">
        <button type="button" className="button secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button stop"
          disabled={busy || !removal || !!removal.runTasks || holding}
          onClick={() => void confirm()}
        >
          {busy ? 'Removing' : 'Remove project'}
        </button>
      </div>
    </Dialog>
  );
}
