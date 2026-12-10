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
        unsubscribeEvents = source?.subscribe((event) => {
          if (
            event.type !== 'chat.turn' ||
            !event.payload.endedAt ||
            event.payload.id === lastEndedTurn
          )
            return;
          lastEndedTurn = event.payload.id;
          void refresh();
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        connectionReads.delete(refresh);
        unsubscribeEvents?.();
        unsubscribeEvents = undefined;
        generation += 1;
        snapshot = null;
        failed = false;
        lastChange = undefined;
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
