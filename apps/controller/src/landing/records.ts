import {
  canonicalJson,
  DEFAULT_LANDING_POLICY,
  type Landing,
  type LandingEvent,
  LandingEventSchema,
  type LandingLevel,
  LandingLevelSchema,
  type LandingPause,
  LandingPauseSchema,
  type LandingPolicy,
  LandingPolicySchema,
  type LandingRead,
  LandingSchema,
  MAX_LANDING_EVENTS_READ,
  MAX_LANDINGS_READ,
  RUNNING_LANDING,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import type { Store } from '../store/index.ts';

// The landing tables. Every write runs in the caller's transaction, so a landing's state, its line
// in the record and what the thread shows are saved together or not at all.

const running = `(${RUNNING_LANDING.map((state) => `'${state}'`).join(',')})`;

/** The policy a landing runs under, as one value to compare later. */
export const policyDigest = (policy: LandingPolicy): string => hashCanonical(policy);

export class LandingRecords {
  private readonly store: Store;
  /**
   * The pauses this controller placed or found when it started. A row that goes from the database
   * by another hand lifts none of them.
   */
  private readonly pauses = new Map<string, LandingPause>();
  constructor(store: Store) {
    this.store = store;
    for (const { body } of store.db.prepare('SELECT body FROM landing_pauses').all()) {
      const pause = LandingPauseSchema.parse(JSON.parse(body as string));
      this.pauses.set(pause.scope, pause);
    }
  }

  /** The project's policy, or the default until the person sets one. */
  policy(projectId: string): { policy: LandingPolicy; updatedAt: string | null } {
    const row = this.store.db
      .prepare('SELECT body,updated_at FROM landing_policies WHERE project_id=?')
      .get(projectId);
    if (!row) return { policy: DEFAULT_LANDING_POLICY, updatedAt: null };
    return {
      policy: LandingPolicySchema.parse(JSON.parse(row.body as string)),
      updatedAt: row.updated_at as string,
    };
  }

  putPolicy(projectId: string, policy: LandingPolicy, at: string) {
    this.writes();
    this.store.db
      .prepare(
        'INSERT INTO landing_policies(project_id,body,updated_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET body=excluded.body,updated_at=excluded.updated_at',
      )
      .run(projectId, canonicalJson(LandingPolicySchema.parse(policy)), at);
  }

  get(id: string): Landing | undefined {
    return this.landings('id=?', id)[0];
  }

  /** The landing that runs for the thread. The index allows one. */
  running(taskId: string): Landing | undefined {
    return this.landings(`task_id=? AND state IN ${running}`, taskId)[0];
  }

  allRunning(): Landing[] {
    return this.landings(`state IN ${running}`);
  }

  /** The thread's landings, oldest first. */
  ofThread(taskId: string): Landing[] {
    return this.landings('task_id=?', taskId);
  }

  /** How many landings merged in the project on the UTC day of `at`. */
  mergedOn(projectId: string, at: string): number {
    return this.store.db
      .prepare(
        'SELECT count(*) AS total FROM landings WHERE project_id=? AND substr(merged_at,1,10)=?',
      )
      .get(projectId, at.slice(0, 10))?.total as number;
  }

  put(landing: Landing, text?: string) {
    this.writes();
    const value = LandingSchema.parse(landing);
    // The first merge time stays, so a later state of the same landing never counts it again.
    const merged = value.mergeCommit ? value.updatedAt : null;
    this.store.db
      .prepare(
        `INSERT INTO landings(id,task_id,project_id,state,merged_at,body,started_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state,body=excluded.body,
        merged_at=coalesce(landings.merged_at,excluded.merged_at)`,
      )
      .run(
        value.id,
        value.taskId,
        value.projectId,
        value.state,
        merged,
        JSON.stringify(value),
        value.startedAt,
      );
    if (text) this.append(value, text);
  }

  append(landing: Landing, text: string) {
    this.writes();
    const event = LandingEventSchema.parse({ at: landing.updatedAt, state: landing.state, text });
    this.store.db
      .prepare('INSERT INTO landing_events(landing_id,body) VALUES (?,?)')
      .run(landing.id, JSON.stringify(event));
  }

  /** The newest lines of one landing, oldest first. */
  events(landingId: string, limit = MAX_LANDING_EVENTS_READ): LandingEvent[] {
    return this.store.db
      .prepare('SELECT body FROM landing_events WHERE landing_id=? ORDER BY sequence DESC LIMIT ?')
      .all(landingId, limit)
      .map((row) => LandingEventSchema.parse(JSON.parse(row.body as string)))
      .reverse();
  }

  /** What holds the project: a stop for every project, or its own. */
  pause(projectId: string): LandingPause | null {
    const known = this.pauses.get('all') ?? this.pauses.get(projectId);
    if (known) return known;
    const row = this.store.db
      .prepare(
        "SELECT body FROM landing_pauses WHERE scope IN ('all',?) ORDER BY scope='all' DESC LIMIT 1",
      )
      .get(projectId);
    return row ? LandingPauseSchema.parse(JSON.parse(row.body as string)) : null;
  }

  putPause(pause: LandingPause) {
    this.writes();
    this.pauses.set(pause.scope, pause);
    this.store.db
      .prepare(
        'INSERT INTO landing_pauses(scope,body) VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body',
      )
      .run(pause.scope, JSON.stringify(LandingPauseSchema.parse(pause)));
  }

  clearPause(scope: LandingPause['scope']) {
    this.writes();
    this.store.db.prepare('DELETE FROM landing_pauses WHERE scope=?').run(scope);
    this.pauses.delete(scope);
  }

  /** The level of every project that has saved rules. */
  levels(): LandingLevel[] {
    return this.store.db
      .prepare("SELECT json_extract(body,'$.level') AS level FROM landing_policies")
      .all()
      .map((row) => LandingLevelSchema.parse(row.level));
  }

  read(
    projectId: string,
    taskId?: string,
  ): Omit<LandingRead, 'repository' | 'remoteMoved' | 'unconfirmed'> {
    const rows = this.store.db
      .prepare(
        `SELECT body FROM landings WHERE project_id=?${taskId ? ' AND task_id=?' : ''} ORDER BY started_at DESC,id DESC LIMIT ${MAX_LANDINGS_READ}`,
      )
      .all(...(taskId ? [projectId, taskId] : [projectId]));
    return {
      projectId,
      ...this.policy(projectId),
      paused: this.pause(projectId),
      landings: rows.map((row) => {
        const landing = LandingSchema.parse(JSON.parse(row.body as string));
        return { landing, events: this.events(landing.id) };
      }),
    };
  }

  private landings(where: string, ...params: string[]): Landing[] {
    return this.store.db
      .prepare(`SELECT body FROM landings WHERE ${where} ORDER BY started_at,id`)
      .all(...params)
      .map((row) => LandingSchema.parse(JSON.parse(row.body as string)));
  }

  private writes() {
    if (!this.store.inTransaction) throw new Error('Landing writes require a transaction.');
  }
}
