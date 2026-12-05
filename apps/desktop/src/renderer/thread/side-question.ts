import { type PermissionBlock, replySource, type TurnView } from './turn-fold.ts';

// A side question shows as one line at the place it was asked (ADR 0070). The line names how the
// newest attempt ended, from the stored turn, so a reload shows the same line.

export type SideStatus = 'running' | 'waiting' | 'answered' | 'stopped' | 'refused' | 'failed';
export type SideLine = { status: SideStatus; reason: string | null };

/**
 * How one attempt stands. Refused means nothing was answered because CrewKite or the provider
 * declined before the answer: the request did not fit, the turn could not start, or a usage limit
 * stood in the way. Failed is any other end without an answer.
 */
export function sideLine(turn: TurnView): SideLine {
  if (!turn.ended)
    return { status: turn.status === 'waiting-permission' ? 'waiting' : 'running', reason: null };
  if (turn.status === 'stopped') return { status: 'stopped', reason: turn.stopNote ?? null };
  const failure = turn.failure;
  if (failure) {
    const refused =
      failure.stage === 'launch' || failure.stage === 'prompt' || failure.kind === 'usage-limit';
    return { status: refused ? 'refused' : 'failed', reason: failure.message };
  }
  if (replySource(turn.blocks) !== '') return { status: 'answered', reason: null };
  return { status: 'failed', reason: 'It ended without an answer.' };
}

/** The permission ask a running attempt waits on, which only the person can answer. */
export function sideRequest(turn: TurnView): PermissionBlock | null {
  if (turn.ended) return null;
  for (const block of turn.blocks)
    if (block.kind === 'permission' && block.choice === null) return block;
  return null;
}

/** The word the line shows for a status. */
export const sideWord: Record<SideStatus, string> = {
  running: 'answering',
  waiting: 'waiting for your answer',
  answered: 'answered',
  stopped: 'stopped',
  refused: 'refused',
  failed: 'failed',
};

// The side questions the person expanded, by the ID of the question message, newest last. Every
// attempt shares that message, so a retry keeps the block as it was. A view preference, so it stays
// on this device.
const OPEN_KEY = 'crewkite.side-open';
const OPEN_KEPT = 500;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

function readOpen(storage: Storage): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(OPEN_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export const isSideOpen = (id: string, storage: Storage = localStorage) =>
  readOpen(storage).includes(id);

export function setSideOpen(id: string, open: boolean, storage: Storage = localStorage) {
  const rest = readOpen(storage).filter((value) => value !== id);
  try {
    storage.setItem(OPEN_KEY, JSON.stringify((open ? [...rest, id] : rest).slice(-OPEN_KEPT)));
  } catch {
    // A full or blocked store keeps the block as it shows now. The next reload shows it collapsed.
  }
}
