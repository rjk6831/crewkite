import {
  type AssemblyLineRead,
  type ChatRole,
  type ChatTurn,
  type Landing,
  type LandingPolicy,
  type Line,
  type LineChange,
  type LineDays,
  type LineDone,
  type LineNumbers,
  landingStation,
  MAX_LINE_CHANGES,
  MAX_LINE_DONE,
  MAX_LINES,
  type Project,
  RUNNING_LANDING,
  STATIONS,
  type Station,
} from '@crewkite/contracts';
import { standing, type ThreadRow, threadRows } from '../captain/board.ts';
import { sumSpend } from '../chat/connections.ts';
import type { Store } from '../store/index.ts';
import { clean } from './gate.ts';
import type { LandingRecords } from './records.ts';

// The assembly line of each project, read from the threads and the landing record. It writes
// nothing and asks no provider, so a page that shows it costs no usage.

const DAY_MS = 86_400_000;

/** The station of a thread's turn before its landing starts. The other roles change nothing. */
const TURN_STATION: Partial<Record<ChatRole, Station>> = {
  assistant: 'build',
  orchestrator: 'build',
  reviewer: 'review',
  challenger: 'review',
  fixer: 'fix',
};

const runs = ({ state }: Pick<Landing, 'state'>) => RUNNING_LANDING.includes(state);
/** What a landing says of itself, without the state that the page shows beside it. */
export const plainLine = (text: string) =>
  text.replace(/^Landing (?:is held for you|stopped)\. /, '');

/**
 * One change on its way out: the landings of a thread up to the first that merged or landed. One
 * that was held and started again is the same change.
 */
type Change = { landings: Landing[]; last: Landing; after: string | null };

/** The changes of one thread, from its landings, oldest first. */
export function changesOf(landings: Landing[], endOf: (landing: Landing) => string): Change[] {
  const changes: Change[] = [];
  let open: Landing[] = [];
  let after: string | null = null;
  for (const landing of landings) {
    open.push(landing);
    if (landing.state !== 'landed' && !landing.mergeCommit) continue;
    changes.push({ landings: open, last: landing, after });
    after = runs(landing) ? null : endOf(landing);
    open = [];
  }
  const last = open.at(-1);
  return last ? [...changes, { landings: open, last, after }] : changes;
}

const wasTakenBack = ({ back, undo }: Landing) =>
  back ? back.mergeCommit !== null : undo !== null;

/** Whether the person took the change off the line: kept out, accepted by hand, or deleted. */
const leftLine = (row: ThreadRow | undefined, landing: Pick<Landing, 'updatedAt'>) =>
  !row ||
  row.thread.landing?.state === 'stopped' ||
  (row.thread.lastAcceptance?.at ?? '') > landing.updatedAt;

const middle = (values: number[]): number | null => {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length / 2;
  if (!sorted.length) return null;
  return Number.isInteger(half)
    ? Math.round(((sorted[half - 1] as number) + (sorted[half] as number)) / 2)
    : (sorted[Math.floor(half)] as number);
};
const total = (values: (number | null)[]): number | null => {
  const known = values.filter((value) => value !== null);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
};

type LineTurn = Pick<ChatTurn, 'startedAt' | 'spend' | 'role' | 'state'> & {
  tokensIn: number | null;
  tokensOut: number | null;
};
/**
 * The fixes that finished, and one that runs now. A turn that was cut off or failed is none, so a
 * fix that went on with another provider counts once, as it does in the landing's own count.
 */
const fixes = (turns: LineTurn[] = []) =>
  turns.filter(({ role, state }) => role === 'fixer' && state !== 'stopped' && state !== 'failed')
    .length;

/** The turns of these threads, oldest first. A side question is no part of a change. */
function turnsOf(store: Store, tasks: string[]): Map<string, LineTurn[]> {
  const found = new Map<string, LineTurn[]>();
  for (const row of store.db
    .prepare(
      `SELECT task_id,json_extract(body,'$.role') AS role,json_extract(body,'$.state') AS state,
        json_extract(body,'$.startedAt') AS started,
        json_extract(body,'$.stats.tokensIn') AS tokens_in,
        json_extract(body,'$.stats.tokensOut') AS tokens_out,
        json_extract(body,'$.spend') AS spend
      FROM chat_turns WHERE task_id IN (SELECT value FROM json_each(?))
        AND NOT (json_extract(body,'$.role')='ask' AND json_extract(body,'$.slice') IS NULL)
      ORDER BY sequence`,
    )
    .all(JSON.stringify(tasks))) {
    const turns = found.get(row.task_id as string) ?? [];
    turns.push({
      role: row.role as ChatRole,
      state: row.state as ChatTurn['state'],
      startedAt: row.started as string,
      tokensIn: row.tokens_in as number | null,
      tokensOut: row.tokens_out as number | null,
      spend: row.spend ? (JSON.parse(row.spend as string) as ChatTurn['spend']) : null,
    });
    found.set(row.task_id as string, turns);
  }
  return found;
}

/** The threads of runs that only report. They change nothing, so they never get on the line. */
const reports = (store: Store, projectId: string): Set<string> =>
  new Set(
    store.db
      .prepare(
        "SELECT task_id FROM recipe_runs WHERE project_id=? AND json_extract(body,'$.shape')='report'",
      )
      .all(projectId)
      .map(({ task_id }) => task_id as string),
  );

/** What the line of one project did since then. */
function numbers(
  input: {
    store: Store;
    records: LandingRecords;
    rows: Map<string, ThreadRow>;
  },
  projectId: string,
  since: string,
): { numbers: LineNumbers; done: LineDone[] } {
  const { records, rows, store } = input;
  const threads = Map.groupBy(records.movedSince(projectId, since), ({ taskId }) => taskId);
  const changes = [...threads.values()].flatMap((landings) =>
    changesOf(landings, (landing) => records.endOf(landing)),
  );
  const entered = changes.filter(({ landings }) => (landings[0]?.startedAt ?? '') >= since).length;
  const ended = changes.filter(({ last }) => !runs(last) && last.updatedAt >= since);
  const kind = ({ last }: Change) => {
    if (wasTakenBack(last)) return 'takenBack';
    if (last.state === 'landed') return 'landed';
    if (last.state === 'stopped' || leftLine(rows.get(last.taskId), last)) return 'stopped';
    return last.picked ? 'unread' : 'held';
  };
  const by = Map.groupBy(ended, kind);
  const landed = by.get('landed') ?? [];
  const turns = turnsOf(store, [...new Set(ended.map(({ last }) => last.taskId))]);
  const worked = new Map(
    ended.map((change) => {
      const end = records.endOf(change.last);
      return [
        change,
        (turns.get(change.last.taskId) ?? []).filter(
          ({ startedAt }) => startedAt > (change.after ?? '') && startedAt <= end,
        ),
      ];
    }),
  );
  const all = [...worked.values()].flat();
  const fixed = (change: Change) => fixes(worked.get(change));
  /** Nobody and nothing worked on it again after its first landing began. */
  const untouched = ({ landings, last }: Change, own: LineTurn[] = []) =>
    landings.every((landing) => landing === last || landing.picked) &&
    !own.some(
      ({ role, startedAt }) =>
        TURN_STATION[role] === 'fix' ||
        (TURN_STATION[role] === 'build' && startedAt > (landings[0]?.startedAt ?? '')),
    );
  const first = landed.filter((change) => untouched(change, worked.get(change))).length;
  const url = ({ last }: Change) => last.pr?.url ?? null;
  return {
    numbers: {
      entered,
      landed: landed.length,
      firstTime: first,
      repaired: landed.length - first,
      takenBack: by.get('takenBack')?.length ?? 0,
      held: by.get('held')?.length ?? 0,
      picked: ended.filter(({ landings }) => landings.some(({ picked }) => picked)).length,
      unread: by.get('unread')?.length ?? 0,
      stopped: by.get('stopped')?.length ?? 0,
      medianMs: middle(
        landed.flatMap((change) => {
          const began = worked.get(change)?.[0]?.startedAt;
          return began
            ? [Math.max(0, Date.parse(records.endOf(change.last)) - Date.parse(began))]
            : [];
        }),
      ),
      turns: all.length,
      tokensIn: total(all.map(({ tokensIn }) => tokensIn)),
      tokensOut: total(all.map(({ tokensOut }) => tokensOut)),
      tokensInTurns: all.filter(({ tokensIn }) => tokensIn !== null).length,
      tokensOutTurns: all.filter(({ tokensOut }) => tokensOut !== null).length,
      spend: sumSpend(all.flatMap(({ spend }) => (spend ? [spend] : []))),
    },
    done: [...landed, ...(by.get('takenBack') ?? [])]
      .sort((a, b) => Date.parse(b.last.updatedAt) - Date.parse(a.last.updatedAt))
      .slice(0, MAX_LINE_DONE)
      .map((change) => ({
        taskId: change.last.taskId,
        title: change.last.title,
        at: change.last.updatedAt,
        takenBack: wasTakenBack(change.last),
        line: plainLine(records.events(change.last.id, 1)[0]?.text ?? ''),
        fixes: fixed(change),
        url: url(change),
      })),
  };
}

/** Where one thread stands on the line, or null when it is not on it. */
function change(
  row: ThreadRow,
  records: LandingRecords,
  since: string,
  now: string,
): LineChange | null {
  const { thread, turn } = row;
  const shown = thread.landing;
  if (shown?.state === 'stopped') return null;
  const stands = standing(row, now);
  const landing = shown?.id ? records.get(shown.id) : undefined;
  const at = (
    station: Station,
    state: LineChange['state'],
    line: string,
    from: string,
  ): LineChange => ({
    taskId: row.id,
    title: clean(row.title, 200),
    station,
    state,
    line: clean(line, 600),
    since: from,
    fixes: 0,
    url: landing?.pr?.url ?? null,
  });
  if (landing && runs(landing)) {
    const station = landingStation(landing, turn.role === 'fixer');
    // A repair is a turn like any other, and it can stand on a question.
    if (landing.state === 'repairing' && stands.state === 'waiting')
      return at(station, 'waiting', stands.line, turn.startedAt);
    const said = records.events(landing.id, 1)[0]?.text ?? '';
    // How many went first was written when it got in line, and they leave one after the other.
    const line = shown?.inLine
      ? 'In line to merge. Another change of this project goes first.'
      : landing.step === 'checks'
        ? `${said} It waits for the checks GitHub requires.`
        : said;
    return at(station, 'moving', landing.reason ?? line, landing.updatedAt);
  }
  const station = TURN_STATION[turn.role];
  if (station && stands.state === 'running')
    return at(station, 'moving', stands.line, turn.startedAt);
  const ended = turn.endedAt ?? turn.startedAt;
  // Work that stopped after the last landing says more than that landing does.
  if (!shown || ended > shown.at) {
    if (!station || stands.state === 'quiet' || (ended < since && !row.open)) return null;
    const goesOn = stands.state === 'limit' && thread.startAt;
    return at(station, goesOn ? 'moving' : 'waiting', stands.line, ended);
  }
  if (shown.state !== 'held' || shown.at < since || (landing && wasTakenBack(landing))) return null;
  if ((thread.lastAcceptance?.at ?? '') > shown.at) return null;
  const held = landing ? landingStation(landing, turn.role === 'fixer') : 'checks';
  return at(held, 'waiting', shown.reason ?? 'It waits for you.', shown.at);
}

const place = ({ station }: LineChange) => STATIONS.indexOf(station);

/** How often each of these changes was fixed since the thread's last one left the line. */
function withFixes(changes: LineChange[], store: Store, records: LandingRecords): LineChange[] {
  const turns = turnsOf(
    store,
    changes.map(({ taskId }) => taskId),
  );
  return changes.map((change) => {
    const left = records
      .ofThread(change.taskId)
      .findLast((landing) => !runs(landing) && (landing.state === 'landed' || landing.mergeCommit));
    const after = left ? records.endOf(left) : '';
    const own = turns.get(change.taskId)?.filter(({ startedAt }) => startedAt > after);
    return { ...change, fixes: fixes(own) };
  });
}

/** Every line there is: the projects that have Landing on, and those that used it in this time. */
export function assemblyLine(
  input: {
    store: Store;
    records: LandingRecords;
    unconfirmed: (projectId: string, policy: LandingPolicy) => string | null;
  },
  days: LineDays,
  now: string,
): AssemblyLineRead {
  const { records, store } = input;
  const since = new Date(Date.parse(now) - days * DAY_MS).toISOString();
  const projects = records
    .lines(since)
    .flatMap((projectId) => {
      const project = store.get<Project>('project', projectId);
      return project ? [{ projectId, name: clean(project.name, 200) }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId));
  const shown = projects.slice(0, MAX_LINES);
  const rows = Map.groupBy(
    threadRows(
      store,
      shown.map(({ projectId }) => projectId),
    ),
    ({ projectId }) => projectId,
  );
  return {
    since,
    lines: shown.map(({ projectId, name }): Line => {
      const { policy } = records.policy(projectId);
      const own = rows.get(projectId) ?? [];
      const only = reports(store, projectId);
      const changes = own
        // Manual starts nothing by itself, so such a thread never gets on the line.
        .filter(
          ({ thread, id }) =>
            policy.level !== 'off' && thread.flightMode !== 'manual' && !only.has(id),
        )
        .flatMap((row) => change(row, records, since, now) ?? [])
        .sort(
          (a, b) =>
            Number(a.state === 'moving') - Number(b.state === 'moving') ||
            place(b) - place(a) ||
            Date.parse(a.since) - Date.parse(b.since),
        );
      return {
        projectId,
        name,
        level: policy.level,
        paused: records.pause(projectId),
        unconfirmed: input.unconfirmed(projectId, policy),
        changes: withFixes(changes.slice(0, MAX_LINE_CHANGES), store, records),
        moreChanges: Math.max(0, changes.length - MAX_LINE_CHANGES),
        ...numbers(
          { store, records, rows: new Map(own.map((row) => [row.id, row])) },
          projectId,
          since,
        ),
      };
    }),
    moreLines: projects.length - shown.length,
  };
}
