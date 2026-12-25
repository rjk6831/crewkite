import {
  type EffectKind,
  EffectLedgerEntrySchema,
  type EffectState,
  OPEN_EFFECT_STATES,
} from '@crewkite/contracts';
import { groupAbsent } from '../host/process-group.ts';
import { git } from '../host/source.ts';
import type { Store } from '../store/index.ts';
import {
  type Authority,
  AuthoritySchema,
  LEDGER_COLUMNS,
  type LedgerRow,
  parseLedgerRow,
  unparsedLine,
} from './row.ts';

// The effect ledger. A chat thread's Accept, a push, each GitHub write and each webhook post get a
// row here before they are dispatched, and the row moves forward as the authority answers. A row
// nothing settled is read against its authority at start, for what a local read can prove, and
// before the same effect is tried again, for what only the remote can. The ledger never
// dispatches anything.

export type { Authority, LedgerRow } from './row.ts';

export type EffectLedgerDeps = {
  store: Store;
  now: () => string;
  /** A new effect ID, for an effect that has no record of its own. */
  id: () => string;
  /** Where a row that no longer parses is reported. It is skipped, never fatal. */
  log?: (line: string) => void;
};

// A settled row's line holds the person's whole note, up to 300 bytes, after CrewKite's own words.
export const LINE_CHARS = 600;
/** The most open rows one subject or one start reads. More than this is a fault. */
const OPEN_ROWS = 64;
const STARTUP_ROWS = 1000;
/** A webhook row that ended is kept this long, then pruned at start. */
const WEBHOOK_DAYS = 30;

const errorText = (text: string | null | undefined) => {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  return trimmed.length > LINE_CHARS ? `${trimmed.slice(0, LINE_CHARS - 3)}...` : trimmed;
};
const openStates = `(${OPEN_EFFECT_STATES.map((state) => `'${state}'`).join(',')})`;
const COLUMNS = LEDGER_COLUMNS;

/**
 * A row only moves forward. An open row may move to a later open state or end. An ended row stays
 * as it is, except that a committed effect a later read showed becomes verified.
 */
const rank: Record<EffectState, number> = {
  requested: 0,
  dispatched: 1,
  unresolved: 2,
  acknowledged: 3,
  committed: 3,
  refused: 3,
  cancelled: 3,
  settled: 3,
  verified: 4,
};
export function movesForward(from: EffectState, to: EffectState) {
  if (from === to) return OPEN_EFFECT_STATES.includes(from);
  if (OPEN_EFFECT_STATES.includes(from)) return rank[to] >= rank[from];
  return from === 'committed' && to === 'verified';
}

/**
 * Whether `branch` in the project holds `commit`, at its tip or below a commit made on top of it
 * since. False only when the repository reads and the branch is missing or does not hold it. Null
 * when the repository, the branch or the commit cannot be read: a missing folder, no repository,
 * one git refuses as owned by someone else, or a broken ref proves nothing either way.
 */
export function localRefHolds(root: string, branch: string, commit: string): boolean | null {
  const status = (error: unknown) => (error as { status?: number }).status;
  try {
    git(root, ['rev-parse', '--git-dir']);
  } catch {
    return null;
  }
  let tip: string;
  try {
    tip = git(root, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])
      .toString()
      .trim();
  } catch {
    // No commit by that name. git 2.43 and later tell a missing branch, status 2, from a broken
    // one. An older git refuses the option, and that read proves nothing.
    try {
      git(root, ['show-ref', '--exists', branch]);
    } catch (error) {
      return status(error) === 2 ? false : null;
    }
    return null;
  }
  if (tip === commit) return true;
  try {
    git(root, ['cat-file', '-e', `${commit}^{commit}`]);
  } catch (error) {
    // The repository reads, so a commit it lacks was never imported and never published.
    return status(error) === 128 || status(error) === 1 ? false : null;
  }
  try {
    git(root, ['merge-base', '--is-ancestor', commit, branch]);
    return true;
  } catch (error) {
    return status(error) === 1 ? false : null;
  }
}

/**
 * Whether a push's git is gone. ESRCH is no group at all. EPERM is a group of another user, and
 * git runs as this one, so it is not the push's git.
 */
export function pushGone(
  group: number | null,
  signal: (pid: number, signal: 0) => void = process.kill,
) {
  if (group === null) return true;
  if (process.platform === 'win32' && signal === process.kill) return groupAbsent(group);
  try {
    signal(-group, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' || code === 'EPERM';
  }
}

export class EffectLedger {
  private readonly deps: EffectLedgerDeps;

  constructor(deps: EffectLedgerDeps) {
    this.deps = deps;
  }

  id(): string {
    return this.deps.id();
  }

  /**
   * Writes the row before the effect is dispatched. Recording an ID again moves its row forward
   * and keeps the kind, thread, subject and authority it was first recorded with. A webhook row
   * for a thread that is gone names no thread.
   */
  record(entry: {
    id: string;
    kind: EffectKind;
    taskId: string | null;
    subject: string;
    authority: Authority;
    state: EffectState;
    error?: string | null;
  }) {
    const at = this.deps.now();
    const { store } = this.deps;
    const taskId =
      entry.kind === 'webhook' && entry.taskId && !store.get('task', entry.taskId)
        ? null
        : entry.taskId;
    const value = EffectLedgerEntrySchema.parse({
      id: entry.id,
      kind: entry.kind,
      taskId,
      subject: entry.subject,
      state: entry.state,
      lastError: errorText(entry.error),
      createdAt: at,
      updatedAt: at,
    });
    const authority = JSON.stringify(AuthoritySchema.parse(entry.authority));
    this.write(() => {
      const current = this.state(value.id);
      if (current === undefined)
        store.db
          .prepare(`INSERT INTO effect_ledger(${COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(
            value.id,
            value.kind,
            value.taskId,
            value.subject,
            authority,
            value.state,
            value.lastError,
            null,
            at,
            at,
          );
      else this.move(value.id, current, value.state, value.lastError);
    });
  }

  /**
   * Moves a row forward and says whether it moved. An ID with no row stays without one: nothing
   * was recorded before dispatch. A move backward changes nothing.
   */
  advance(id: string, state: EffectState, error: string | null = null): boolean {
    let moved = false;
    this.write(() => {
      const current = this.state(id);
      if (current !== undefined) moved = this.move(id, current, state, errorText(error));
    });
    return moved;
  }

  /**
   * The process group a plain push runs in. A group marks the row dispatched in the same write,
   * since git is running. Null once git is seen to end.
   */
  setProcess(id: string, group: number | null) {
    this.write(() => {
      if (group !== null) this.advance(id, 'dispatched');
      this.deps.store.db
        .prepare('UPDATE effect_ledger SET process_group=? WHERE id=?')
        .run(group, id);
    });
  }

  get(id: string): LedgerRow | undefined {
    return this.rows(`SELECT ${COLUMNS} FROM effect_ledger WHERE id=?`, id)[0];
  }

  /**
   * The open rows of one subject in the project `taskId` belongs to, oldest first. Two projects
   * can push a branch of the same name to remotes of the same name.
   */
  open(kind: EffectKind, subject: string, taskId: string): LedgerRow[] {
    return this.rows(
      `SELECT ${COLUMNS} FROM effect_ledger WHERE kind=? AND subject=? AND state IN ${openStates}
        AND task_id IN (${this.sameProject})
      ORDER BY created_at,id LIMIT ${OPEN_ROWS}`,
      kind,
      subject,
      taskId,
    );
  }

  /** The thread's newest row of one subject that ended with the effect done. */
  lastDone(kind: EffectKind, subject: string, taskId: string): LedgerRow | undefined {
    return this.rows(
      `SELECT ${COLUMNS} FROM effect_ledger WHERE kind=? AND subject=?
        AND state IN ('committed','verified') AND task_id=?
      ORDER BY created_at DESC,id DESC LIMIT 1`,
      kind,
      subject,
      taskId,
    )[0];
  }

  /**
   * The rows a start has work on, oldest first, up to its limit: each one still requested or
   * dispatched, an unresolved branch write, which a read of the project can still settle, and an
   * unresolved push that still names a process group. A GitHub write's row moves with its
   * journal, so start leaves it out.
   */
  startupRows(): LedgerRow[] {
    return this.rows(
      `SELECT ${COLUMNS} FROM effect_ledger WHERE json_extract(authority,'$.read')!='remote-effect'
        AND (state IN ('requested','dispatched')
          OR (state='unresolved' AND json_extract(authority,'$.read')='local-ref')
          OR (state='unresolved' AND process_group IS NOT NULL))
      ORDER BY created_at,id LIMIT ${STARTUP_ROWS}`,
    );
  }

  /** The thread's open rows of one kind, whatever they name, oldest first. */
  openOf(kind: EffectKind, taskId: string): LedgerRow[] {
    return this.rows(
      `SELECT ${COLUMNS} FROM effect_ledger WHERE kind=? AND task_id=? AND state IN ${openStates}
      ORDER BY created_at,id LIMIT ${OPEN_ROWS}`,
      kind,
      taskId,
    );
  }

  /**
   * Startup, inside a transaction. Nothing of an earlier controller runs now. A branch Accept was
   * writing is read in the project: the thread settles its own attempts first, and this settles
   * a row whose attempt is gone. A push or a post that was running becomes unresolved: the remote
   * is read before the next push of that branch, and a webhook has no receipt to read, so it is
   * never posted again. A GitHub write settles through its own record. A webhook row that has not
   * changed for 30 days is pruned: nothing reads it again, and an unresolved one never changes.
   */
  recover(projectRoot: (taskId: string) => string | undefined) {
    const cutoff = new Date(Date.parse(this.deps.now()) - WEBHOOK_DAYS * 86_400_000).toISOString();
    this.write(() =>
      this.deps.store.db
        .prepare(
          `DELETE FROM effect_ledger WHERE kind='webhook' AND state NOT IN ('requested','dispatched')
          AND updated_at < ?`,
        )
        .run(cutoff),
    );
    for (const entry of this.startupRows()) {
      const { authority } = entry;
      if (authority.read === 'local-ref') {
        const root = entry.taskId ? projectRoot(entry.taskId) : undefined;
        const holds = root ? localRefHolds(root, authority.ref, authority.commit) : null;
        if (holds === true) this.advance(entry.id, 'verified');
        else if (holds === false)
          this.advance(
            entry.id,
            'refused',
            `${authority.ref} does not hold ${authority.commit.slice(0, 12)}.`,
          );
        else if (entry.state !== 'unresolved')
          this.advance(entry.id, 'unresolved', 'The project could not be read.');
      } else {
        // A group seen gone is cleared, so the proof outlives this start.
        if (entry.processGroup !== null && pushGone(entry.processGroup))
          this.setProcess(entry.id, null);
        if (entry.state === 'unresolved') continue;
        this.advance(
          entry.id,
          'unresolved',
          authority.read === 'receipt'
            ? 'CrewKite stopped before the receiver answered. It is not posted again.'
            : `CrewKite stopped while this push ran, and its git may still be running. Choose Check to read ${authority.read === 'remote-ref' ? authority.remote : 'the remote'} again.`,
        );
      }
    }
  }

  /** The tasks of the project `taskId` belongs to, for a query that binds `taskId` once. */
  private readonly sameProject = `SELECT id FROM entities WHERE kind='task'
    AND json_extract(body,'$.projectId')=(SELECT json_extract(body,'$.projectId') FROM entities
      WHERE kind='task' AND id=?)`;

  private state(id: string): EffectState | undefined {
    const found = this.deps.store.db.prepare('SELECT state FROM effect_ledger WHERE id=?').get(id);
    return found ? (found.state as EffectState) : undefined;
  }

  private move(id: string, from: EffectState, to: EffectState, error: string | null) {
    if (!movesForward(from, to)) return false;
    this.deps.store.db
      .prepare('UPDATE effect_ledger SET state=?,last_error=?,updated_at=? WHERE id=?')
      .run(to, error, this.deps.now(), id);
    return true;
  }

  /** Each row parses on its own. One that does not is reported and left out. */
  private rows(sql: string, ...params: string[]): LedgerRow[] {
    return this.deps.store.db
      .prepare(sql)
      .all(...params)
      .flatMap((value) => {
        try {
          return [parseLedgerRow(value)];
        } catch {
          (this.deps.log ?? ((line) => process.stderr.write(`${line}\n`)))(unparsedLine(value.id));
          return [];
        }
      });
  }

  private write(work: () => unknown) {
    const { store } = this.deps;
    if (store.inTransaction) work();
    else store.transaction(work);
  }
}
