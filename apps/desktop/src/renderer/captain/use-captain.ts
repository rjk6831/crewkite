import type { CaptainRead, CaptainSettings, Event } from '@crewkite/contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { coalescedRead } from '../coalesced-read.ts';
import type { ThreadSource } from '../thread/commands.ts';
import { readCaptain, readCaptainSettings } from './commands.ts';

const message = (failure: unknown) =>
  failure instanceof Error && failure.message ? failure.message : 'Captain could not be read.';

/** A thread's records change many times a second while it works. The board follows this often. */
const BOARD_MS = 2000;

const movesBoard = ({ type }: { type: string }) =>
  type === 'chat.turn' ||
  type === 'chat.thread' ||
  type.startsWith('task.') ||
  type.startsWith('project.');

/**
 * Captain as the controller holds it: read when the page opens, when Captain changes, when the
 * window comes back, and at most every two seconds while threads move.
 */
export function useCaptain(source: ThreadSource, header: unknown) {
  const [value, setValue] = useState<CaptainRead | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const load = useMemo(() => coalescedRead(() => readCaptain(source)), [source]);
  const reload = useCallback(
    () =>
      load().then(
        (next) => {
          setValue(next);
          setFailure(null);
        },
        (error: unknown) => setFailure(message(error)),
      ),
    [load],
  );
  // The header moves with sign-ins and usage reads, which decide whether a question can start.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `header` is a trigger
  useEffect(() => {
    void reload();
  }, [reload, header]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = source.subscribe((event: Event) => {
      if (event.type === 'captain.changed') void reload();
      else if (movesBoard(event))
        timer ??= setTimeout(() => {
          timer = null;
          void reload();
        }, BOARD_MS);
    });
    const again = () => void reload();
    window.addEventListener('focus', again);
    return () => {
      stop();
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', again);
    };
  }, [source, reload]);
  return { value, failure, reload };
}

/** Captain's settings, kept current. Null until the first read, and when it fails. */
export function useCaptainSettings(source: ThreadSource | undefined, ready: boolean) {
  const [settings, setSettings] = useState<CaptainSettings | null>(null);
  useEffect(() => {
    if (!source || !ready) return;
    let live = true;
    const load = () =>
      void readCaptainSettings(source).then(
        (next) => live && setSettings(next),
        () => {},
      );
    load();
    const stop = source.subscribe((event: Event) => {
      if (event.type === 'captain.changed') load();
    });
    return () => {
      live = false;
      stop();
    };
  }, [source, ready]);
  return settings;
}
