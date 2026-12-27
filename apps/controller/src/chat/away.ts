import {
  type AwayCarry,
  type AwayRecord,
  type AwayRefusal,
  type ChatFailure,
  isAway,
  MAX_AWAY_LINES,
  MAX_AWAY_MS,
  MAX_CARRY_ONS,
} from '@crewkite/contracts';
import { noticeLine, oneLine, type WebhookNotice } from '../notices/webhook.ts';
import type { Store } from '../store/index.ts';
import { chatFailure, type PolicyLimit } from './adapter.ts';

export type AwayDeps = {
  store: Pick<Store, 'away' | 'setAway' | 'transaction' | 'inTransaction' | 'get'>;
  now: () => string;
};

/** What a restart cut off in one thread. */
export type CutOff = Pick<AwayCarry, 'what' | 'turnId' | 'step' | 'slice'>;

/**
 * Tells the model why nobody answered. A client that only passes on a yes or a no leaves this
 * sentence out, so the turn's framing says the same.
 */
export const AWAY_REPLY =
  'Nobody is here to answer, so CrewKite refused this. Do not ask for it again. Find another way inside the permissions you have, or leave it out and say so in your reply.';

/**
 * Sent to a client that ends its reply at a refused question, so the work goes on without the
 * step. After five in one turn the reply ends there.
 */
export const GO_ON =
  'CrewKite refused that step, and what you asked for after it did not run. Go on without it and do not ask for it again. End your reply with what was refused and what is left to do.';
export const GO_ON_LIMIT = 5;

/** Why a provider takes no turn while the person is away, and what helps. */
export type HeldAtNight = { message: string; next: string };

/** Ends a turn the client was sent nothing of, so the next provider can take the work. */
export const heldFailure = ({ message, next }: HeldAtNight): ChatFailure =>
  chatFailure({ stage: 'launch', kind: 'held', message, nextAction: next });

/** What a turn's framing says while the person is away. */
export const awayContext = (confined: boolean) =>
  `The person is away and cannot answer questions. CrewKite refuses at once whatever the permissions of this thread do not cover. ${
    confined
      ? 'Commands run in a sandbox with no network, and one the sandbox stops cannot be allowed.'
      : 'It also refuses commands, apart from some that only read, so edit with the file tools and leave the tests to the checks CrewKite runs after your reply.'
  } Do not ask for the same thing twice. Do what you can without it, and end your reply with what was refused and what is left to do.`;

/**
 * What stays allowed without a question while the person is away. A client with no sandbox runs a
 * command with the person's own files and network, so no thread keeps that through the night.
 */
export const withoutCommands = ({ policy, grants }: PolicyLimit): PolicyLimit => ({
  policy: policy === 'allow-all' ? 'allow-edits' : policy,
  grants: grants.filter((kind) => kind !== 'command'),
});

/**
 * The time the person is away. It lives in the store, so a restart keeps it. The record also holds
 * what was refused and how each thread ended, which is what the person reads when they are back.
 */
export class Away {
  private readonly deps: AwayDeps;

  constructor(deps: AwayDeps) {
    this.deps = deps;
  }

  /** The time away that runs now, or null. A record that cannot be read counts as none. */
  current(): AwayRecord | null {
    const record = this.record();
    return isAway(record, this.deps.now()) ? record : null;
  }

  record(): AwayRecord | null {
    return this.deps.store.away();
  }

  /**
   * Starts a time away, moves its end or ends it. Runs in the command's transaction. Returns the
   * reason when the time is not one it takes.
   */
  set(until: string | null): string | null {
    const now = this.deps.now();
    const current = this.current();
    if (until === null) {
      if (current) this.deps.store.setAway({ ...current, ended: now });
      return null;
    }
    const left = Date.parse(until) - Date.parse(now);
    if (left <= 0) return 'Pick a time that is still ahead.';
    if (left > MAX_AWAY_MS) return 'Pick a time in the next 24 hours.';
    this.deps.store.setAway(
      current
        ? { ...current, until }
        : {
            since: now,
            until,
            ended: null,
            refused: [],
            moreRefused: 0,
            events: [],
            moreEvents: 0,
            restarts: 0,
            carried: [],
          },
    );
    return null;
  }

  /** Keeps a question that was refused. The same question in the same thread is counted. */
  refused(taskId: string, kind: AwayRefusal['kind'], question: string): void {
    this.write((record) => {
      const line = oneLine(question, 300);
      const at = this.deps.now();
      const known = record.refused.find(
        (entry) => entry.taskId === taskId && entry.kind === kind && entry.question === line,
      );
      if (known)
        return {
          ...record,
          refused: record.refused.map((entry) =>
            entry === known ? { ...entry, at, count: entry.count + 1 } : entry,
          ),
        };
      if (record.refused.length >= MAX_AWAY_LINES)
        return { ...record, moreRefused: record.moreRefused + 1 };
      const entry = { taskId, title: this.title(taskId), at, kind, question: line, count: 1 };
      return { ...record, refused: [...record.refused, entry] };
    });
  }

  /**
   * Keeps the last thing that happened in a thread, or to a loop, which has a name and no thread.
   * One already named moves to the end.
   */
  heard(notice: Pick<WebhookNotice, 'kind' | 'taskId' | 'schedule' | 'line'>): void {
    this.write((record) => {
      const taskId = notice.taskId ?? null;
      const title = taskId === null ? oneLine(notice.schedule ?? '', 200) : this.title(taskId);
      const events = record.events.filter(
        (entry) => entry.taskId !== taskId || (taskId === null && entry.title !== title),
      );
      if (events.length >= MAX_AWAY_LINES) return { ...record, moreEvents: record.moreEvents + 1 };
      const line = oneLine(noticeLine(notice), 300);
      const entry = { taskId, title, at: this.deps.now(), event: notice.kind, line };
      return { ...record, events: [...events, entry] };
    });
  }

  /** CrewKite started again. */
  restarted(): void {
    this.write((record) => ({ ...record, restarts: record.restarts + 1 }));
  }

  /**
   * Notes work a restart cut off, to go on once CrewKite is ready. False when it stays stopped: a
   * thread goes on three times in one time away, so one that brings CrewKite down cannot do so
   * all night.
   */
  cutOff(taskId: string, cut: CutOff): boolean {
    let kept = false;
    this.write((record) => {
      const before = record.carried.find((entry) => entry.taskId === taskId);
      const tries = (before?.tries ?? 0) + 1;
      if (tries > MAX_CARRY_ONS || (!before && record.carried.length >= MAX_AWAY_LINES))
        return record;
      kept = true;
      const entry = {
        ...cut,
        taskId,
        title: this.title(taskId),
        at: this.deps.now(),
        tries,
        state: 'waiting' as const,
        line: '',
      };
      return { ...record, carried: [...record.carried.filter((one) => one !== before), entry] };
    });
    return kept;
  }

  /** The work that was cut off and has not gone on yet. */
  waiting(): AwayCarry[] {
    return this.current()?.carried.filter((entry) => entry.state === 'waiting') ?? [];
  }

  /**
   * Threads whose entry still waits, also when the time away is over. A restart can come before
   * the work went on, and then nothing but this entry knows of it.
   */
  unsettled(): string[] {
    const waiting = this.record()?.carried.filter((entry) => entry.state === 'waiting') ?? [];
    return waiting.map((entry) => entry.taskId);
  }

  /** The work goes on, or is held with the reason. The person may be back by now. */
  carried(taskId: string, state: 'going' | 'held', line = ''): void {
    this.write(
      (record) => ({
        ...record,
        carried: record.carried.map((entry) =>
          entry.taskId === taskId ? { ...entry, state, line: oneLine(line, 300) } : entry,
        ),
      }),
      this.record(),
    );
  }

  private title(taskId: string): string {
    return oneLine(this.deps.store.get<{ title?: string }>('task', taskId)?.title ?? '', 200);
  }

  /** A record that cannot be written never reaches the work it is about. */
  private write(change: (record: AwayRecord) => AwayRecord, record = this.current()) {
    const work = () => {
      if (record) this.deps.store.setAway(change(record));
    };
    try {
      if (this.deps.store.inTransaction) work();
      else this.deps.store.transaction(work);
    } catch {}
  }
}
