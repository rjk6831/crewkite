import {
  CAPTAIN_PROJECTS_MAX,
  CAPTAIN_THREADS_MAX,
  type CaptainBoard,
  type CaptainThread,
  CaptainThreadStateSchema,
  ChatFamilySchema,
  type ChatPlanState,
  type ChatThread,
  type ChatTurn,
  ChatTurnSchema,
  familyName,
  RUNNING_LANDING,
} from '@crewkite/contracts';
import { oneLine } from '../chat/prompt.ts';
import type { Store } from '../store/index.ts';

// Captain's board: where every project's threads stand, read from the records the controller
// already keeps. No model takes part and nothing is written, so a board costs no usage. The
// assembly line (landing/line.ts) reads the same rows.

/** The parts of a thread the board reads. The whole record can hold long check output. */
export type ThreadRow = {
  id: string;
  projectId: string;
  title: string;
  plan: ChatPlanState | null;
  thread: Pick<ChatThread, 'queuePaused' | 'startAt' | 'setPause' | 'lastAcceptance'> & {
    flightMode: ChatThread['flightMode'];
    landing: ChatThread['landing'] | null;
    queued: number;
    ask: boolean;
    held: boolean;
    merge: boolean;
  };
  asking: boolean;
  open: boolean;
  unknownWrite: boolean;
  turn: ChatTurn;
};

const SIDE = "json_extract(body,'$.role')='ask' AND json_extract(body,'$.slice') IS NULL";

const clip = (text: string, characters: number) =>
  text.length > characters ? `${text.slice(0, characters - 3).toWellFormed()}...` : text;

/**
 * The threads with an open turn, side questions included, and whether one of them waits for a
 * permission. An open turn has no end, so the index on each turn's provider and end finds them all
 * without a scan of every turn there is.
 */
function openTurns(store: Store): Map<string, boolean> {
  const open = new Map<string, boolean>();
  const families = ChatFamilySchema.options.map((family) => `'${family}'`).join(',');
  for (const row of store.db
    .prepare(
      `SELECT task_id, json_extract(body,'$.state') AS state FROM chat_turns
        WHERE json_extract(body,'$.selection.family') IN (${families})
          AND json_extract(body,'$.endedAt') IS NULL
          AND json_extract(body,'$.state') IN ('queued','running','waiting-permission')`,
    )
    .all()) {
    const taskId = row.task_id as string;
    open.set(taskId, open.get(taskId) || row.state === 'waiting-permission');
  }
  return open;
}

/**
 * Every thread of these projects that has run a turn, with its newest turn. A side question is
 * never the newest.
 */
export function threadRows(store: Store, projects: readonly string[]): ThreadRow[] {
  const open = openTurns(store);
  return store.db
    .prepare(
      `SELECT t.id, json_extract(t.body,'$.projectId') AS project_id,
        json_extract(t.body,'$.title') AS title,
        json_extract(c.body,'$.plan') AS plan,
        json_object(
          'queued', coalesce(json_array_length(c.body,'$.queued'),0),
          'queuePaused', json(iif(json_extract(c.body,'$.queuePaused'),'true','false')),
          'ask', json(iif(json_extract(c.body,'$.checks.ask') IS NULL,'false','true')),
          'held', json(iif(json_extract(c.body,'$.ownershipUnknown'),'true','false')),
          'flightMode', coalesce(json_extract(c.body,'$.flightMode'),'manual'),
          'landing', json(json_extract(c.body,'$.landing')),
          'merge', json(iif(json_extract(c.body,'$.pendingMerge') IS NULL,'false','true')),
          'startAt', json(json_extract(c.body,'$.startAt')),
          'setPause', json(json_extract(c.body,'$.setPause')),
          'lastAcceptance', json(json_extract(c.body,'$.lastAcceptance'))) AS thread,
        EXISTS(SELECT 1 FROM remote_effects WHERE task_id=t.id AND state='unknown') AS unknown_write,
        (SELECT body FROM chat_turns WHERE task_id=t.id AND NOT (${SIDE})
          ORDER BY sequence DESC LIMIT 1) AS turn
      FROM entities t JOIN chat_threads c ON c.task_id=t.id
      WHERE t.kind='task' AND json_extract(t.body,'$.projectId') IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(projects))
    .flatMap((row) =>
      row.turn
        ? [
            {
              id: row.id as string,
              projectId: row.project_id as string,
              title: row.title as string,
              plan: row.plan ? (JSON.parse(row.plan as string) as ChatPlanState) : null,
              thread: JSON.parse(row.thread as string) as ThreadRow['thread'],
              asking: open.get(row.id as string) === true,
              open: open.has(row.id as string),
              unknownWrite: row.unknown_write === 1,
              turn: ChatTurnSchema.parse(JSON.parse(row.turn as string)),
            },
          ]
        : [],
    );
}

const counted = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** The plan while it is the thread's work: proposed, running, or what the newest turn ran for. */
function currentPlan({ plan, turn }: ThreadRow): ChatPlanState | null {
  if (!plan) return null;
  return plan.phase === 'proposed' ||
    plan.phase === 'running' ||
    turn.id === plan.orchestratorTurnId ||
    turn.slice !== undefined ||
    turn.step !== undefined
    ? plan
    : null;
}

/** When the limit that stopped the thread lifts: a start that waits for it, else the first reset. */
function resetOf({ thread, turn }: ThreadRow): string | null {
  if (thread.startAt) return thread.startAt.at;
  const resets = (thread.setPause?.capped ?? []).flatMap(({ resetsAt }) =>
    resetsAt ? [resetsAt] : [],
  );
  return resets.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? turn.failure?.resetsAt ?? null;
}

/**
 * Where a thread stands, in the order the checks run: what waits on the person, then an open turn,
 * then how the newest turn ended. The waiting lines match the ones the thread itself shows
 * (`holds` in apps/desktop/src/renderer/thread/work-view.ts).
 */
export function standing(
  row: ThreadRow,
  now: string,
): Pick<CaptainThread, 'state' | 'line' | 'resetsAt' | 'at'> {
  const { thread, turn } = row;
  const plan = currentPlan(row);
  const moved = turn.endedAt ?? turn.startedAt;
  const state = (
    value: CaptainThread['state'],
    line: string,
    resetsAt: string | null = null,
    at = moved,
  ) => ({
    at,
    state: value,
    line: clip(oneLine(line), 400),
    resetsAt,
  });
  if (row.asking) return state('waiting', 'A turn waits for your permission.');
  if (thread.ask) return state('waiting', 'The checks wait for your answer.');
  if (plan?.phase === 'proposed' && thread.flightMode !== 'glide')
    return state(
      'waiting',
      `A plan of ${counted(plan.slices.length, 'slice')} waits for Run plan.`,
    );
  if (thread.held)
    return state('waiting', 'CrewKite cannot confirm that an earlier process ended.');
  if (row.open || plan?.phase === 'running')
    return state(
      'running',
      plan?.phase === 'running'
        ? 'The plan is running.'
        : `${familyName[turn.selection.family]} is working.`,
    );
  // A landing can outlive its turn. An old hold must not hide work on a later change.
  const { landing } = thread;
  if (landing && Date.parse(landing.at) >= Date.parse(moved)) {
    if (landing.state === 'held')
      return state('waiting', 'Landing is on hold. Open the thread for details.', null, landing.at);
    if (RUNNING_LANDING.includes(landing.state))
      return state('running', 'Landing is in progress.', null, landing.at);
  }
  if (thread.queued && thread.queuePaused)
    return state('waiting', `The queue is paused with ${counted(thread.queued, 'message')}.`);
  const name = familyName[turn.selection.family];
  if (turn.stopReason === 'limit' || turn.failure?.kind === 'usage-limit') {
    const resetsAt = resetOf(row);
    const lifted = resetsAt !== null && Date.parse(resetsAt) <= Date.parse(now);
    return state(
      'limit',
      lifted
        ? `Stopped on ${name}'s usage limit, which has reset since.`
        : thread.startAt
          ? `Stopped on ${name}'s usage limit. It starts again at the reset.`
          : `Stopped on ${name}'s usage limit.`,
      resetsAt,
    );
  }
  if (turn.state === 'failed')
    return state(
      'failed',
      `The last turn failed. ${turn.failure?.message ?? 'It gave no reason.'}`,
    );
  if (thread.queued) return state('running', `${counted(thread.queued, 'message')} in the queue.`);
  if (row.unknownWrite)
    return state('waiting', 'A write to GitHub has no known result. Check it in Changes.');
  if (thread.merge) return state('waiting', 'A merge waits in the copy for Accept.');
  if (plan?.phase === 'stopped') return state('failed', 'The plan stopped before it finished.');
  if (turn.state === 'stopped') return state('quiet', 'The last turn was stopped.');
  const accepted = thread.lastAcceptance;
  return state(
    'quiet',
    accepted && Date.parse(accepted.at) >= Date.parse(turn.endedAt ?? turn.startedAt)
      ? `Accepted on ${accepted.branch}.`
      : 'The last turn finished.',
  );
}

/** The projects Captain may read, by name. */
export function captainProjects(store: Store, hidden: ReadonlySet<string>) {
  return store.db
    .prepare(
      `SELECT id, json_extract(body,'$.name') AS name FROM entities WHERE kind='project'
        ORDER BY json_extract(body,'$.name') COLLATE NOCASE, id`,
    )
    .all()
    .map((row) => ({ projectId: row.id as string, name: row.name as string }))
    .filter(({ projectId }) => !hidden.has(projectId));
}

/**
 * The board as it stands now. Threads that need the person come first, then the running ones, and
 * inside each state the newest. A hidden project gives neither its name nor its threads.
 */
export function captainBoard(store: Store, hidden: ReadonlySet<string>, now: string): CaptainBoard {
  const projects = captainProjects(store, hidden);
  const order = CaptainThreadStateSchema.options;
  const threads = threadRows(
    store,
    projects.map(({ projectId }) => projectId),
  )
    .map((row): CaptainThread => {
      const plan = currentPlan(row);
      return {
        taskId: row.id,
        projectId: row.projectId,
        title: row.title,
        ...standing(row, now),
        plan: plan && {
          done: plan.slices.filter(({ status }) => status === 'done').length,
          total: plan.slices.length,
        },
      };
    })
    .sort(
      (a, b) =>
        order.indexOf(a.state) - order.indexOf(b.state) ||
        Date.parse(b.at) - Date.parse(a.at) ||
        a.taskId.localeCompare(b.taskId),
    );
  return {
    projects: projects.slice(0, CAPTAIN_PROJECTS_MAX),
    threads: threads.slice(0, CAPTAIN_THREADS_MAX),
    omitted: {
      threads: Math.max(0, threads.length - CAPTAIN_THREADS_MAX),
      projects: Math.max(0, projects.length - CAPTAIN_PROJECTS_MAX),
    },
  };
}
