import {
  type CommandResult,
  CommandResultSchema,
  DesktopNoticeSchema,
  EventSchema,
  type ProjectPage,
  ProjectPageSchema,
  type Snapshot,
  SnapshotSchema,
  type TaskPage,
  type TaskPageRequest,
  TaskPageSchema,
  TaskSchema,
  type WorkspaceState,
  WorkspaceStateSchema,
} from '@crewkite/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { coalescedRead } from './coalesced-read.ts';
import { createPreviewSource } from './preview.ts';
import { isStreamEvent, isThreadEvent } from './thread/commands.ts';

export type { DesktopCommand, DesktopSource } from '@crewkite/client';

import type { DesktopCommand, DesktopSource } from '@crewkite/client';

declare global {
  interface Window {
    crewkite?: DesktopSource;
  }
}

const LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  'ConfigureLocal',
  'BeginLocalConnectionInput',
  'CancelLocalConnectionInput',
  'DisconnectLocal',
  'RefreshLocalModels',
  'SelectLocalModel',
]);

/** The Local card's line when a command's answer never came back. A second press is safe. */
export const LOCAL_UNANSWERED = 'Local did not answer in time. Press Connect again.';

// What the controller says about a Local command it refused, in the card's words.
const localRefusals: Record<string, string> = {
  'local-not-configured': 'Configure a loopback endpoint first.',
  'local-connection-required': 'Press Connect. CrewKite checks whether the runtime wants a token.',
  'local-operation-active': 'A Local connect or model read is running. Wait for it to end.',
  'local-operation-unknown': 'A Local connect did not report how it ended. Reconnect first.',
  'local-selection-stale': 'The selected model changed. Refresh and choose again.',
  'generation-active': 'A Local generation is active. Stop its task before changing this.',
  'generation-unknown': 'Local generation ownership is unknown. Connection changes stay blocked.',
  'stale-revision': 'The Local setup changed. Press Connect again.',
};

/**
 * The line a Local card shows for a command that did not apply. A lost or late answer reads as
 * one sentence with one action. A refusal gets its sentence, or the controller's own, or the
 * card's fallback. A bare reason code is never shown.
 */
export function localResultLine(
  result: { reason?: string | null; next?: string | null },
  fallback: string,
): string {
  const reason = result.reason ?? '';
  if (reason === 'response-timeout' || reason === 'connection-lost') return LOCAL_UNANSWERED;
  return localRefusals[reason] ?? result.next ?? fallback;
}

/** The provider card's note after a quota read that ended with no reading. */
export function usageReadLine(reason: string): string {
  return reason === 'no-observations'
    ? 'The last read returned no quota. Press Refresh to read again.'
    : 'The last read did not finish. Press Refresh to read again.';
}

export function useWorkspace() {
  const preview = new URLSearchParams(window.location.search).get('preview') === '1';
  const source = useMemo(() => (preview ? createPreviewSource() : window.crewkite), [preview]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [detailStale, setDetailStale] = useState(false);
  const [header, setHeader] = useState<WorkspaceState | null>(null);
  const [projects, setProjects] = useState<ProjectPage['projects']>([]);
  const [projectPage, setProjectPage] = useState<ProjectPage | null>(null);
  const [taskPages, setTaskPages] = useState<Record<string, TaskPage>>({});
  const [navigationBusy, setNavigationBusy] = useState(false);
  const [navigationStale, setNavigationStale] = useState(false);
  // Set by the rail's Refresh, the one read that may clear the flag under an unchanged stamp.
  const refreshAsked = useRef(false);
  const selectedTask = useRef<string | null>(null);
  const detailCache = useRef(new Map<string, Snapshot>());
  const headerRef = useRef<WorkspaceState | null>(null);
  const pageRead = useRef(false);
  const pageTail = useRef<Promise<unknown>>(Promise.resolve());
  const queuePage = useCallback(<T>(read: () => Promise<T>): Promise<T> => {
    const result = pageTail.current.then(read);
    pageTail.current = result.catch(() => {});
    return result;
  }, []);
  const detailEpoch = useRef<string | undefined>(undefined);
  const navigationStamp = useRef<string | null>(null);
  const selectTask = useCallback(
    async (taskId: string | null) => {
      selectedTask.current = taskId;
      setSnapshot(taskId ? (detailCache.current.get(taskId) ?? null) : null);
      if (!source || !taskId) return;
      const epoch = headerRef.current?.stamp.epoch;
      try {
        const next = SnapshotSchema.parse(await source.getSnapshot({ taskId }));
        if (selectedTask.current === taskId && headerRef.current?.stamp.epoch === epoch) {
          setDetailStale(false);
          detailCache.current.delete(taskId);
          detailCache.current.set(taskId, next);
          if (detailCache.current.size > 3) {
            const oldest = detailCache.current.keys().next().value;
            if (oldest) detailCache.current.delete(oldest);
          }
          const newEpoch = detailEpoch.current !== epoch;
          detailEpoch.current = epoch;
          setSnapshot((current) =>
            newEpoch || !current || BigInt(next.cursor) >= BigInt(current.cursor) ? next : current,
          );
        }
      } catch (failure) {
        if (selectedTask.current === taskId)
          setTransportError(
            failure instanceof Error ? failure.message : 'Task detail is unavailable.',
          );
      }
    },
    [source],
  );
  const readTaskPage = useCallback(
    async (input: Omit<TaskPageRequest, 'limit'> & { limit?: number }) => {
      if (!source) throw new Error('The desktop bridge is unavailable.');
      const page = TaskPageSchema.parse(await queuePage(() => source.taskPage(input)));
      if (
        page.stamp.epoch !== input.stamp.epoch ||
        page.stamp.revision !== input.stamp.revision ||
        page.tasks.some(
          (task) =>
            (input.projectId && task.projectId !== input.projectId) ||
            (input.taskId && task.id !== input.taskId),
        )
      )
        throw new Error(
          'The task page does not match this navigation request. Refresh to continue.',
        );
      return page;
    },
    [source, queuePage],
  );
  const loadTasks = useCallback(
    async (projectId: string, more = false) => {
      const current = headerRef.current;
      if (!source || !current || pageRead.current) return;
      pageRead.current = true;
      setNavigationBusy(true);
      try {
        const previous = taskPages[projectId];
        const next = await readTaskPage({
          stamp: current.stamp,
          projectId,
          ...(more && previous?.next ? { after: previous.next } : {}),
        });
        if (
          headerRef.current?.stamp.epoch !== next.stamp.epoch ||
          headerRef.current?.stamp.revision !== next.stamp.revision
        )
          return;
        setTaskPages((pages) => ({
          ...pages,
          [projectId]: {
            ...next,
            tasks: more ? [...(pages[projectId]?.tasks ?? []), ...next.tasks] : next.tasks,
          },
        }));
      } catch (failure) {
        setNavigationStale(true);
        setTransportError(
          failure instanceof Error ? failure.message : 'Task navigation is unavailable.',
        );
      } finally {
        pageRead.current = false;
        setNavigationBusy(false);
      }
    },
    [source, taskPages, readTaskPage],
  );
  const loadProjects = useCallback(async () => {
    const current = headerRef.current;
    if (!source || !current || !projectPage?.next || pageRead.current) return;
    pageRead.current = true;
    setNavigationBusy(true);
    try {
      const next = ProjectPageSchema.parse(
        await queuePage(() =>
          source.projectPage({ stamp: current.stamp, after: projectPage.next ?? undefined }),
        ),
      );
      if (
        headerRef.current?.stamp.epoch !== next.stamp.epoch ||
        headerRef.current?.stamp.revision !== next.stamp.revision
      )
        return;
      setProjects((rows) => [...rows, ...next.projects]);
      setProjectPage(next);
    } catch (failure) {
      setNavigationStale(true);
      setTransportError(
        failure instanceof Error ? failure.message : 'Project navigation is unavailable.',
      );
    } finally {
      pageRead.current = false;
      setNavigationBusy(false);
    }
  }, [source, projectPage, queuePage]);
  const [connection, setConnection] = useState('connecting');
  const [error, setError] = useState<string | null>(null);
  const [transportError, setTransportError] = useState<string | null>(null);
  const [offlineReason, setOfflineReason] = useState<string | null>(null);
  const [pending, setPending] = useState(0);
  // The first change the window holds with no answer, by command name, or null.
  const [retryHeld, setRetryHeld] = useState<string | null>(null);
  const connectionState = useRef('connecting');
  // One read at a time. Each call gets the next read that starts after it.
  const read = useMemo(() => {
    const bridge = source;
    if (!bridge) return null;
    return coalescedRead<WorkspaceState>(async () => {
      const next = WorkspaceStateSchema.parse(await bridge.workspaceState());
      const previous = headerRef.current;
      const stampKey = `${next.stamp.epoch}:${next.stamp.revision}`;
      const changed = navigationStamp.current !== stampKey;
      headerRef.current = next;
      setHeader(next);
      if (changed) {
        setNavigationStale(Boolean(previous));
        if (previous?.stamp.epoch !== next.stamp.epoch) {
          detailCache.current.clear();
          setDetailStale(Boolean(previous && selectedTask.current));
        }
        let page: ProjectPage;
        try {
          page = ProjectPageSchema.parse(
            await queuePage(() => bridge.projectPage({ stamp: next.stamp })),
          );
        } catch (failure) {
          setNavigationStale(true);
          throw failure;
        }
        await new Promise((done) =>
          setTimeout(done, (window as unknown as { traceDelay?: number }).traceDelay ?? 0),
        );
        if (headerRef.current !== next) return undefined;
        console.log(
          `[trace] ${performance.now() | 0} rows cleared, connection ${connectionState.current}`,
        );
        setProjects(page.projects);
        setProjectPage(page);
        navigationStamp.current = stampKey;
        setTaskPages({});
        setNavigationStale(false);
      } else if (refreshAsked.current) {
        // A page read that failed under this same stamp left navigation stale. The person asked to
        // refresh and the stamp is unchanged, so the flag clears and whoever needs the missing page
        // reads it once more. A refresh after a controller event never clears it, or a read that
        // keeps failing would be retried on every event.
        setNavigationStale(false);
      }
      refreshAsked.current = false;
      const taskId = selectedTask.current;
      if (taskId) {
        try {
          const detail = SnapshotSchema.parse(await bridge.getSnapshot({ taskId }));
          if (selectedTask.current === taskId && headerRef.current === next) {
            setDetailStale(false);
            detailCache.current.set(taskId, detail);
            const newEpoch = detailEpoch.current !== next.stamp.epoch;
            detailEpoch.current = next.stamp.epoch;
            setSnapshot((current) =>
              newEpoch || !current || BigInt(detail.cursor) >= BigInt(current.cursor)
                ? detail
                : current,
            );
            const task = detail.tasks.find((row) => row.id === taskId);
            if (task)
              setTaskPages((pages) =>
                Object.fromEntries(
                  Object.entries(pages).map(([id, page]) => [
                    id,
                    {
                      ...page,
                      tasks: page.tasks.map((row) =>
                        row.id === task.id
                          ? {
                              ...row,
                              state: task.state,
                              waitingReason: task.waitingReason,
                              revision: task.revision,
                              runId: task.runId,
                              next: task.next,
                            }
                          : row,
                      ),
                    },
                  ]),
                ),
              );
          }
        } catch (failure) {
          if (selectedTask.current === taskId) setSnapshot(null);
          throw failure;
        }
      }
      setTransportError(null);
      if (!bridge.onNotice && !bridge.onConnection) {
        connectionState.current = 'connected';
        setConnection('connected');
      }
      return next;
    });
  }, [source, queuePage]);
  const refresh = useCallback((): Promise<WorkspaceState> => {
    if (!source || !read)
      return Promise.reject(
        new Error('The desktop bridge is unavailable. Start the desktop demo to connect.'),
      );
    if (
      typeof source.workspaceState !== 'function' ||
      typeof source.projectPage !== 'function' ||
      typeof source.taskPage !== 'function'
    )
      return Promise.reject(
        new Error(
          'Workspace paging is unavailable with this controller connection. Open the matching desktop package.',
        ),
      );
    return read();
  }, [source, read]);
  const refreshNavigation = useCallback(() => {
    refreshAsked.current = true;
    return refresh();
  }, [refresh]);
  /** A reader outside the rail found a page it could not read. The rail offers Refresh. */
  const navigationFailed = useCallback(() => setNavigationStale(true), []);
  useEffect(() => {
    let active = true;
    // The desktop replays its connection state on subscribe. Its first connected notice starts
    // the read even if the controller was already running when this window opened.
    if (!source?.onNotice)
      void refresh().catch((failure: unknown) => {
        if (active) {
          if (!source?.onConnection) {
            connectionState.current = 'offline';
            setConnection('offline');
          }
          setTransportError(
            failure instanceof Error ? failure.message : 'The controller could not be reached.',
          );
        }
      });
    const unsubscribe = source?.subscribe((value) => {
      if (!active) return;
      // The open thread reads streamed output itself. Re-reading the workspace per delta would flood
      // the controller.
      if (isStreamEvent((value as { type: string }).type)) return;
      const parsed = EventSchema.safeParse(value);
      if (!parsed.success) {
        // A chat message arrives as conversation.entry with a payload the workspace schema does not
        // describe. The open thread folds it. Anything else that fails the schema is a real fault.
        if (isThreadEvent((value as { type: string }).type)) return;
        setError('An invalid controller event was rejected. Reconnect to refresh the workspace.');
        return;
      }
      const updated = TaskSchema.safeParse(parsed.data.payload);
      if (updated.success)
        setTaskPages((pages) =>
          Object.fromEntries(
            Object.entries(pages).map(([id, page]) => [
              id,
              {
                ...page,
                tasks: page.tasks.map((row) =>
                  row.id === updated.data.id
                    ? {
                        ...row,
                        state: updated.data.state,
                        waitingReason: updated.data.waitingReason,
                        revision: updated.data.revision,
                        runId: updated.data.runId,
                        next: updated.data.next,
                      }
                    : row,
                ),
              },
            ]),
          ),
        );
      void refresh().catch((failure: unknown) => {
        if (active)
          setTransportError(
            failure instanceof Error ? failure.message : 'Workspace refresh failed.',
          );
      });
    });
    const changedConnection = (state: string) => {
      if (!active) return;
      console.log(`[trace] ${performance.now() | 0} connection ${state}`);
      connectionState.current = state;
      setConnection(state);
      if (state === 'connected') {
        setTransportError(null);
        void refresh().catch((failure: unknown) => {
          if (active)
            setTransportError(
              failure instanceof Error ? failure.message : 'Workspace recovery failed.',
            );
        });
      }
    };
    const disconnect = source?.onNotice ? undefined : source?.onConnection?.(changedConnection);
    const stopNotices = source?.onNotice?.((value) => {
      if (!active) return;
      const parsed = DesktopNoticeSchema.safeParse(value);
      if (!parsed.success) return;
      const notice = parsed.data;
      if (notice.kind === 'connection') {
        setOfflineReason(notice.state === 'offline' ? (notice.reason ?? null) : null);
        changedConnection(notice.state);
      } else if (notice.kind === 'retry')
        setRetryHeld(notice.available ? (notice.command ?? 'Change') : null);
      else if (notice.kind === 'history-gap')
        void refresh().catch(() => {
          if (active)
            setTransportError('History is incomplete. Reconnect to refresh current task state.');
        });
    });
    return () => {
      active = false;
      unsubscribe?.();
      disconnect?.();
      stopNotices?.();
    };
  }, [source, refresh]);
  const track = useCallback(async <T>(action: () => Promise<T>, reportError = true): Promise<T> => {
    setPending((value) => value + 1);
    if (reportError) setError(null);
    try {
      return await action();
    } catch (failure) {
      if (reportError) setError(failure instanceof Error ? failure.message : 'The command failed.');
      throw failure;
    } finally {
      setPending((value) => value - 1);
    }
  }, []);
  const perform = useCallback(
    <T extends CommandResult | null>(action: () => Promise<T>, reportError = true): Promise<T> =>
      track(async () => {
        const value = await action();
        const result = value === null ? null : CommandResultSchema.parse(value);
        if (!result) return value;
        if (reportError && result.outcome !== 'applied' && result.outcome !== 'already-applied') {
          setError(result.next ?? 'That did not go through. Try again.');
        }
        try {
          await refresh();
        } catch (failure) {
          if (reportError)
            setError(
              [
                `Command outcome: ${result.outcome}.`,
                result.reason,
                result.next,
                `Workspace refresh failed: ${failure instanceof Error ? failure.message : 'reconnect to recover current state.'}`,
              ]
                .filter(Boolean)
                .join(' '),
            );
        }
        return value;
      }, reportError),
    [refresh, track],
  );
  const metadataCommand = useCallback(
    async (
      input: Extract<
        DesktopCommand,
        {
          command:
            | 'ObserveUsage'
            | 'RefreshAnthropicUsage'
            | 'StopAnthropicUsage'
            | 'CheckNativeConnection'
            | 'CheckProviderClient'
            | 'InstallGoogleAcp'
            | 'StopGoogleAcpInstall'
            | 'InitializeGoogleAcp'
            | 'AuthenticateGoogleAcp'
            | 'DiscoverGoogleAcp'
            | 'StopGoogleAcpSetup'
            | 'RecoverGoogleMetadata'
            | 'RefreshGoogleAcpModels';
        }
      >,
    ) => {
      if (!source) throw new Error('The desktop bridge is unavailable.');
      const result = CommandResultSchema.parse(await source.command(input));
      try {
        await refresh();
      } catch {
        // A setup step can keep the controller busy for a moment, so one slow read is tried
        // again before the person sees an error.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          await refresh();
        } catch (failure) {
          setTransportError(
            `Workspace refresh failed: ${failure instanceof Error ? failure.message : 'reconnect to recover current state.'}`,
          );
        }
      }
      return result;
    },
    [source, refresh],
  );
  const command = useCallback(
    (input: DesktopCommand) => {
      if (
        input.command === 'ObserveUsage' ||
        input.command === 'RefreshAnthropicUsage' ||
        input.command === 'StopAnthropicUsage' ||
        input.command === 'CheckNativeConnection' ||
        input.command === 'CheckProviderClient' ||
        input.command === 'InstallGoogleAcp' ||
        input.command === 'StopGoogleAcpInstall' ||
        input.command === 'InitializeGoogleAcp' ||
        input.command === 'AuthenticateGoogleAcp' ||
        input.command === 'DiscoverGoogleAcp' ||
        input.command === 'StopGoogleAcpSetup' ||
        input.command === 'RecoverGoogleMetadata' ||
        input.command === 'RefreshGoogleAcpModels'
      )
        return metadataCommand(input);
      // The Local card says what happened to its own commands, so they raise no page error.
      const reportError =
        input.command !== 'GetTaskConversationState' &&
        input.command !== 'GetTaskConversation' &&
        !LOCAL_COMMANDS.has(input.command);
      return perform(async () => {
        if (!source) throw new Error('The desktop bridge is unavailable.');
        return source.command(input);
      }, reportError);
    },
    [source, perform, metadataCommand],
  );
  const pickProject = () =>
    perform(async () => {
      if (!source?.pickProject) throw new Error('Project selection is unavailable in this view.');
      return source.pickProject();
    });
  // The banner says how a retry ended, so a refusal is not also raised as a page error.
  const retryCommand = (expected?: DesktopCommand) =>
    perform(async () => {
      if (!source?.retryCommand)
        throw new Error('Exact command retry is unavailable in this view.');
      return source.retryCommand(expected);
    }, false);
  const discardRetry = (command: string) => {
    if (!source?.discardRetry) return Promise.reject(new Error('Discard is unavailable here.'));
    return source.discardRetry(command);
  };
  const reconnect = async () => {
    setTransportError(null);
    try {
      if (connectionState.current !== 'connected' && source?.reconnect) await source.reconnect();
      await refresh();
    } catch (failure) {
      setTransportError(
        failure instanceof Error ? failure.message : 'The controller could not reconnect.',
      );
    }
  };
  return {
    source: header ? source : undefined,
    snapshot,
    detailStale,
    header,
    projects,
    projectPage,
    taskPages,
    navigationBusy,
    navigationStale,
    selectTask,
    loadTasks,
    loadProjects,
    readTaskPage,
    connection,
    offlineReason,
    preview,
    pending: pending > 0 || detailStale,
    error: error ?? transportError,
    setError: (value: string | null) => {
      setError(value);
      if (value === null) setTransportError(null);
    },
    refresh,
    refreshNavigation,
    navigationFailed,
    command,
    metadataCommand,
    pickProject,
    canPickProject: !!source?.pickProject,
    reconnect,
    retryCommand,
    discardRetry,
    retryHeld,
  };
}

export type Workspace = ReturnType<typeof useWorkspace>;
