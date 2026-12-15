import type { ChatCatalogChange, ChatCatalogRead } from '@crewkite/contracts';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { readCatalog, type ThreadSource } from '../thread/commands.ts';
import { connectionRead } from './connection-reads.ts';

export { connectionsChanged } from './connection-reads.ts';

/**
 * The model catalog the composer offers. It reads again whenever `changed` does, so a new usage
 * observation or a sign-in shows up without a reload, and on every `chat.catalog` event: the end
 * of a model read or of a Google agent check. The last good read stays on screen while the next
 * one is in flight. `modelRead` is the last OpenAI model read, whose failure the OpenAI card
 * shows. Another family's event must not clear that line.
 */
export function useCatalog(source: ThreadSource | undefined, changed: unknown, taskId?: string) {
  const [catalog, setCatalog] = useState<ChatCatalogRead | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modelRead, setModelRead] = useState<ChatCatalogChange | null>(null);
  const [catalogEvents, setCatalogEvents] = useState(0);
  useEffect(
    () =>
      source?.subscribe((event) => {
        if (event.type !== 'chat.catalog') return;
        setCatalogEvents((count) => count + 1);
        if (event.payload.family === 'openai') setModelRead(event.payload);
      }),
    [source],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `changed` and `catalogEvents` trigger the read
  useEffect(() => {
    if (!source) return;
    let active = true;
    readCatalog(source, taskId).then(
      (next) => {
        if (!active) return;
        setCatalog(next);
        setError(null);
      },
      (failure: unknown) => {
        if (active)
          setError(
            failure instanceof Error ? failure.message : 'The model list could not be read.',
          );
      },
    );
    return () => {
      active = false;
    };
  }, [source, changed, catalogEvents, taskId]);
  return { catalog, error, modelRead };
}

/**
 * The billing connections and what each API connection spent, with one thread's assignments when
 * `taskId` is given. It reads again whenever `changed` does, when a turn ends, since an ended turn
 * may have spent, and after `connectionsChanged`. A failed read keeps the last one.
 */
export function useConnections(
  source: ThreadSource | undefined,
  changed: unknown,
  taskId?: string | null,
) {
  const read = useMemo(() => connectionRead(source, taskId), [source, taskId]);
  const snapshot = useSyncExternalStore(read.subscribe, read.getSnapshot);
  useEffect(() => {
    void read.refresh(changed);
  }, [read, changed]);
  return snapshot;
}

/** True while the last connections read failed and none has succeeded since. */
export function useConnectionsFailed(source: ThreadSource | undefined, taskId?: string | null) {
  const read = useMemo(() => connectionRead(source, taskId), [source, taskId]);
  return useSyncExternalStore(read.subscribe, read.getFailed);
}

/** Display time that ticks. A preview shows its fixtures at the time they were observed. */
export function useClock(fixtureTime: number | null, intervalMs: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (fixtureTime !== null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [fixtureTime, intervalMs]);
  return fixtureTime ?? now;
}
