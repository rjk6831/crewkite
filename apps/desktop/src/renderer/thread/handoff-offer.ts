import {
  type ChatCatalogRead,
  type ChatFamily,
  type ChatHandoffMode,
  type ChatModelSelection,
  type ChatThread,
  rankFamilies,
  tightestAllowance,
} from '@crewkite/contracts';
import { familyModel } from '../settings/preferences.ts';
import { activeTurnId, newestTurnId, type ThreadState } from './thread-state.ts';

// What the thread offers after a provider stops on a usage limit or CrewKite held it back. Both are
// plain functions so the rule can be tested without React.

export type LimitOffer = {
  turnId: string;
  /** The family that stopped. It is never offered as the place to continue. */
  family: ChatFamily;
  /** The thread's handoff mode. The offer ranks the other families the way it says. */
  mode: ChatHandoffMode;
  /** CrewKite held the turn while the person was away, so there is no reset to wait for. */
  held: boolean;
};

/**
 * The offer exists while the newest turn of the main thread is the one that hit a limit or was held.
 * A message being sent or a turn that has started ends it, and so does any turn that is not the
 * newest. A side question runs beside the thread and leaves it standing. A running plan moves its
 * own steps on, so it offers nothing while one waits for the next provider to be free.
 */
export function limitOffer(state: ThreadState): LimitOffer | null {
  if (state.thread?.plan?.phase === 'running') return null;
  const id = newestTurnId(state);
  if (!id || state.pending.length > 0 || activeTurnId(state) !== null) return null;
  const record = state.turns[id];
  const meta = state.turnMeta[id];
  const completed = record?.events.findLast(({ event }) => event.type === 'turn.completed')?.event;
  const failure = record?.view.failure ?? meta?.failure ?? null;
  // The stored stop reason is exact. Turns written before it existed fall back to what the
  // stream or the failure says.
  const ended =
    meta?.stopReason ?? (completed?.type === 'turn.completed' ? completed.stopReason : undefined);
  const held = ended === 'held';
  const limited =
    held || ended === 'limit' || (!meta?.stopReason && failure?.kind === 'usage-limit');
  const family = record?.view.identity?.family ?? meta?.selection.family;
  const mode = state.thread?.handoffMode ?? 'most-left';
  return limited && family ? { turnId: id, family, mode, held } : null;
}

export type OfferChoice = {
  family: ChatFamily;
  selection: ChatModelSelection;
  /** Remaining allowance of the tightest window, or null when none was observed. */
  percent: number | null;
};

/**
 * One choice per connected family other than the one that stopped, on its default model, in the
 * order the contract ranks them for the thread's mode. A family with nothing left is not offered.
 */
export function offerChoices(
  catalog: ChatCatalogRead,
  stopped: ChatFamily,
  mode: ChatHandoffMode = 'most-left',
): OfferChoice[] {
  const ranked = rankFamilies(catalog.families, [stopped], (entry) => familyModel(entry), mode);
  return ranked.flatMap((entry) => {
    const model = familyModel(entry) ?? entry.models[0]?.model;
    if (!model) return [];
    const effort = entry.models.find((value) => value.model === model)?.defaultEffort;
    const { percent } = tightestAllowance(entry, model);
    return [
      {
        family: entry.family,
        selection: { family: entry.family, model, effort: effort ?? 'default' },
        percent: percent === null ? null : Math.floor(percent),
      },
    ];
  });
}

/**
 * The providers the thread's handoff order would try after the one it runs on, first to last, as of
 * the last readings. A provider at or below the stop a builder turn would run under there is passed
 * over, the same as when the controller moves the thread.
 */
export function nextProviders(
  catalog: ChatCatalogRead,
  thread: Pick<ChatThread, 'selection' | 'handoffMode' | 'usageStops' | 'crew'>,
): OfferChoice[] {
  if (!thread.selection) return [];
  const own = thread.crew?.members.find((member) => member.role === 'builder')?.usageStops ?? [];
  const stopFor = (family: ChatFamily) =>
    own.find((stop) => stop.family === family) ??
    thread.usageStops?.find((stop) => stop.family === family);
  return offerChoices(catalog, thread.selection.family, thread.handoffMode).filter(
    ({ family, percent }) => {
      const stop = stopFor(family);
      return !stop || percent === null || percent > stop.left;
    },
  );
}

/** The clock time of a start at reset, in the person's time zone as 24-hour HH:MM. */
export const startTime = (at: string): string =>
  new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * When the stopped family's window reopens, if CrewKite recorded a reset time ahead of `now`.
 * Without one the card offers no start, since a guess could run the message into the same limit.
 */
export function resetStart(
  catalog: ChatCatalogRead,
  family: ChatFamily,
  now: number,
): string | null {
  const entry = catalog.families.find((value) => value.family === family);
  const at = entry ? tightestAllowance(entry, familyModel(entry)).resetsAt : null;
  return at && Date.parse(at) > now ? at : null;
}
