import type {
  CaptainBoard,
  CaptainThread,
  CaptainThreadState,
  CaptainTurn,
} from '@crewkite/contracts';
import { familyName } from '../family-name.ts';
import { formatSize } from '../format-size.ts';

// What the Captain page says, worked out from one read. The controller already ordered the board
// and wrote each thread's line, so nothing here decides where a thread stands.

/** The board's groups, in the order the controller lists the threads. */
const GROUPS: readonly { state: CaptainThreadState; label: string }[] = [
  { state: 'waiting', label: 'Needs you' },
  { state: 'limit', label: 'Stopped on a limit' },
  { state: 'failed', label: 'Failed' },
  { state: 'running', label: 'Running' },
  { state: 'quiet', label: 'Quiet' },
];

export type BoardThread = CaptainThread & { project: string };
export type BoardGroup = { state: CaptainThreadState; label: string; threads: BoardThread[] };

/** The board by state, with each thread's project by name. A state with no thread has no group. */
export function boardGroups(board: CaptainBoard): BoardGroup[] {
  const names = new Map(board.projects.map(({ projectId, name }) => [projectId, name]));
  return GROUPS.map((group) => ({
    ...group,
    threads: board.threads
      .filter(({ state }) => state === group.state)
      .map((thread) => ({ ...thread, project: names.get(thread.projectId) ?? 'Project' })),
  })).filter(({ threads }) => threads.length > 0);
}

const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

/** What the board leaves out, or null when it shows everything. */
export function omittedLine({ omitted }: CaptainBoard): string | null {
  const parts = [
    ...(omitted.threads ? [counted(omitted.threads, 'older thread')] : []),
    ...(omitted.projects ? [counted(omitted.projects, 'project')] : []),
  ];
  return parts.length ? `${parts.join(' and ')} not shown.` : null;
}

/** A plan's progress on its row. */
export const planLine = ({ plan }: CaptainThread): string | null =>
  plan && `${plan.done} of ${counted(plan.total, 'slice')} done`;

/** Who a question goes to. A Local model keeps it on this computer. */
export const goesTo = (family: string): string =>
  family === 'local' ? 'your Local model' : familyName(family);

/** What one answer cost to ask, as the controller measured it. */
export function sentLine({ sent, selection }: CaptainTurn): string | null {
  if (!sent) return null;
  return `Sent ${formatSize(sent.bytes)} about ${counted(sent.threads, 'thread')} to ${goesTo(selection.family)}`;
}

/** The line under the box, said before anything is sent. */
export function askLine(board: CaptainBoard, family: string): string {
  const what = board.threads.length
    ? 'the list of threads and short quotes from them'
    : 'the names of your projects';
  return family === 'local'
    ? `Each question gives your Local model ${what}. Nothing leaves this computer.`
    : `Each question sends ${familyName(family)} ${what}, and counts toward your ${familyName(family)} usage.`;
}

/** The questions an empty conversation offers. Picking one fills the box and sends nothing. */
export const STARTERS: readonly string[] = [
  'Where does everything stand?',
  'What needs me first, and why?',
  'What can run while I am away?',
];

/** The levels Settings offers for what Captain leaves to threads, with a saved one kept. */
export function keepLevels(saved: number): number[] {
  return [...new Set([0, 5, 10, 20, 30, 50, saved])].sort((a, b) => a - b);
}
export const keepLabel = (percent: number) =>
  percent === 0 ? 'Use all of it' : `Keep the last ${percent}%`;
