import type { AssemblyLineRead, Event, LineDays } from '@crewkite/contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { coalescedRead } from '../coalesced-read.ts';
import type { ThreadSource } from '../thread/commands.ts';
import { readLine } from './model.ts';

/** The rail follows the line this often, and the page with every move of a thread as well. */
const RAIL_MS = 60_000;
/** A thread's records change many times a second while it works. */
const MOVES_MS = 2_000;

const moves = ({ type }: { type: string }) => type === 'chat.turn' || type === 'chat.thread';

/**
 * Every line as the controller holds it. A read that fails keeps the last one and says why. The
 * rail names the page it stands beside in `beside`: rules saved in Settings show once I leave it.
 */
export function useLine(
  source: ThreadSource | undefined,
  days: LineDays,
  { follow = false, beside = '' }: { follow?: boolean; beside?: string } = {},
) {
  const [value, setValue] = useState<AssemblyLineRead | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const load = useMemo(
    () => (source ? coalescedRead(() => readLine(source, days)) : null),
    [source, days],
  );
  const reload = useCallback(() => {
    load?.().then(
      (next) => {
        setValue(next);
        setFailure(null);
      },
      (error: unknown) =>
        setFailure(error instanceof Error ? error.message : 'The line could not be read.'),
    );
  }, [load]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `beside` is a trigger
  useEffect(() => {
    reload();
    const every = setInterval(reload, RAIL_MS);
    window.addEventListener('focus', reload);
    return () => {
      clearInterval(every);
      window.removeEventListener('focus', reload);
    };
  }, [reload, beside]);
  useEffect(() => {
    if (!source || !follow) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = source.subscribe((event: Event) => {
      if (moves(event))
        timer ??= setTimeout(() => {
          timer = null;
          reload();
        }, MOVES_MS);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [source, follow, reload]);
  return { value, failure };
}
