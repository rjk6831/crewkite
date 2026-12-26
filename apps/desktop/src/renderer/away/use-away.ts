import type { AwayRead } from '@crewkite/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type AwaySource, readAway } from './model.ts';

const READ_EVERY_MS = 60_000;

/**
 * The time away as the controller holds it, read when the window comes back to the front and every
 * minute. A read that fails keeps the last one.
 */
export function useAway(source: AwaySource | undefined, connected: boolean) {
  const [read, setRead] = useState<AwayRead | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const refresh = useCallback(async () => {
    if (!source || !connected) return;
    try {
      const next = await readAway(source);
      if (live.current) setRead(next);
    } catch {}
  }, [source, connected]);
  useEffect(() => {
    void refresh();
    const again = () => void refresh();
    const timer = setInterval(again, READ_EVERY_MS);
    window.addEventListener('focus', again);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [refresh]);
  return { read, refresh };
}
