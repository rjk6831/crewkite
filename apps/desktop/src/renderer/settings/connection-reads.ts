import type { ConnectionsRead } from '@crewkite/contracts';
import { readConnections, type ThreadSource } from '../thread/commands.ts';

const connectionReads = new Set<() => void>();

/** Reads again after a command that can change a connection or its assignment. */
export function connectionsChanged() {
  for (const refresh of connectionReads) refresh();
}

function createConnectionRead(source: ThreadSource | undefined, taskId?: string | null) {
  let snapshot: ConnectionsRead | null = null;
  let failed = false;
  let generation = 0;
  let lastChange: { value: unknown } | undefined;
  const running = new Set<string>();
  let lastEndedTurn: string | undefined;
  let unsubscribeEvents: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const refresh = async () => {
    if (!source || listeners.size === 0) return;
    const mine = ++generation;
    try {
      const next = await readConnections(source, taskId ?? undefined);
      if (mine !== generation) return;
      snapshot = next;
      failed = false;
      for (const listener of listeners) listener();
    } catch {
      // Keep the last successful read and let a new viewer retry this header.
      if (mine === generation) {
        lastChange = undefined;
        failed = true;
        for (const listener of listeners) listener();
      }
    }
  };
  return {
    async refresh(changed: unknown) {
      if (!listeners.size || (lastChange && Object.is(lastChange.value, changed))) return;
      lastChange = { value: changed };
      await refresh();
    },
    getSnapshot: () => snapshot,
    getFailed: () => failed,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        connectionReads.add(refresh);
        // The CLI can change the key or its assignment while the terminal has focus.
        globalThis.window?.addEventListener('focus', refresh);
        unsubscribeEvents = source?.subscribe((event) => {
          if (
            event.type === 'chat.catalog' &&
            snapshot?.connections.some(
              (connection) =>
                connection.billingMode === 'subscription' &&
                connection.family === event.payload.family,
            )
          ) {
            void refresh();
            return;
          }
          if (event.type !== 'chat.turn') return;
          const turn = event.payload;
          if (turn.endedAt) {
            if (turn.id === lastEndedTurn) return;
            lastEndedTurn = turn.id;
            running.delete(turn.id);
          } else {
            // Only the workspace rail needs a read on launch, for an API cell's place or Local's
            // light. A permission reply can
            // return the same turn to running many times.
            if (
              taskId ||
              turn.state !== 'running' ||
              running.has(turn.id) ||
              (turn.selection.family !== 'local' &&
                !snapshot?.connections.some((connection) => connection.billingMode === 'api'))
            )
              return;
            running.add(turn.id);
          }
          void refresh();
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        connectionReads.delete(refresh);
        globalThis.window?.removeEventListener('focus', refresh);
        unsubscribeEvents?.();
        unsubscribeEvents = undefined;
        generation += 1;
        snapshot = null;
        failed = false;
        lastChange = undefined;
        running.clear();
        lastEndedTurn = undefined;
      };
    },
  };
}

// The rail and Settings use the same workspace read. A thread read has its own assignments, and
// the composer and the Crew tab share it, so a turn's end reads once. An idle read holds no
// snapshot, so keeping one per thread opened costs only the closure.
type ConnectionRead = ReturnType<typeof createConnectionRead>;
const workspaceReads = new WeakMap<ThreadSource, ConnectionRead>();
const threadReads = new WeakMap<ThreadSource, Map<string, ConnectionRead>>();

export function connectionRead(source: ThreadSource | undefined, taskId?: string | null) {
  if (!source) return createConnectionRead(source, taskId);
  if (taskId) {
    const reads = threadReads.get(source) ?? new Map<string, ConnectionRead>();
    threadReads.set(source, reads);
    const read = reads.get(taskId) ?? createConnectionRead(source, taskId);
    reads.set(taskId, read);
    return read;
  }
  const current = workspaceReads.get(source);
  if (current) return current;
  const read = createConnectionRead(source);
  workspaceReads.set(source, read);
  return read;
}
