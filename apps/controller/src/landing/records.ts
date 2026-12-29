import {
  canonicalJson,
  DEFAULT_LANDING_POLICY,
  type Landing,
  type LandingEvent,
  LandingEventSchema,
  type LandingFact,
  type LandingLevel,
  LandingLevelSchema,
  type LandingPause,
  LandingPauseSchema,
  type LandingPolicy,
  LandingPolicySchema,
  type LandingRead,
  type LandingRecordCheck,
  LandingSchema,
  landingPolicyForms,
  MAX_LANDING_EVENTS_READ,
  MAX_LANDINGS_READ,
  type OrganizationRead,
  RUNNING_LANDING,
  underFixedRules,
  underOrganization,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import type { Store } from '../store/index.ts';

// The landing tables. Every write runs in the caller's transaction, so a landing's state, its line
// in the record and what the thread shows are saved together or not at all.

const running = `(${RUNNING_LANDING.map((state) => `'${state}'`).join(',')})`;

/** The policy a landing runs under, as one value to compare later. */
export const policyDigest = (policy: LandingPolicy): string => hashCanonical(policy);

/** Whether a landing runs under this policy, also when an earlier release started it. */
export const underPolicy = (landing: Landing, policy: LandingPolicy): boolean =>
  landingPolicyForms(policy).some((form) => hashCanonical(form) === landing.policyDigest);

/** Over the whole line, the landing it belongs to and the line before it in the project. */
const fingerprint = (landingId: string, { hash: _hash, ...line }: LandingEvent): string =>
  hashCanonical({ landingId, ...line });

/** One line of the record with what it belongs to. */
export type RecordLine = {
  sequence: number;
  landingId: string;
  projectId: string;
  title: string;
  line: LandingEvent;
};

export class LandingRecords {
  private readonly store: Store;
  /**
   * The pauses this controller placed or found when it started. A row that goes from the database
   * by another hand lifts none of them.
   */
  private readonly pauses = new Map<string, LandingPause>();
  private readonly beforeChange?: () => void;

  /** The rules of an organization on this computer, read again each time. */
  readonly organization: () => OrganizationRead | null;
  /** Told of each new line inside the transaction that writes it. */
  wrote: (sequence: number) => void = () => {};
  constructor(
    store: Store,
    beforeChange?: () => void,
    organization: () => OrganizationRead | null = () => null,
  ) {
    this.store = store;
    this.beforeChange = beforeChange;
    this.organization = organization;
    for (const { body } of store.db.prepare('SELECT body FROM landing_pauses').all()) {
      const pause = LandingPauseSchema.parse(JSON.parse(body as string));
      this.pauses.set(pause.scope, pause);
    }
  }

  /**
   * The project's policy, or the default until the person sets one. It keeps to the fixed rules and
   * to those of an organization, whatever was saved, and nothing lands while the organization's do
   * not check out.
   */
  policy(projectId: string): { policy: LandingPolicy; updatedAt: string | null } {
    const { policy: saved, updatedAt } = this.saved(projectId);
    const policy = underFixedRules(saved);
    const organization = this.organization();
    if (!organization) return { policy, updatedAt };
    const { rules } = organization;
    return {
      policy: rules ? underOrganization(policy, rules) : { ...policy, level: 'off' },
      updatedAt,
    };
  }

  /** The project's policy as the person saved it. */
  saved(projectId: string): { policy: LandingPolicy; updatedAt: string | null } {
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

  /**
   * How many changes in a row did not pass, up to the newest. One that landed ends the row, and so
   * does the stop that three of them make. One held for any other reason says nothing here.
   */
  failedInRow(projectId: string): number {
    const marks = this.store.db
      .prepare(
        `SELECT state,json_extract(body,'$.streak') AS streak FROM landings
        WHERE project_id=? AND (state='landed' OR json_extract(body,'$.streak') IS NOT NULL)
        ORDER BY json_extract(body,'$.updatedAt') DESC LIMIT 10`,
      )
      .all(projectId);
    const end = marks.findIndex(({ state, streak }) => state === 'landed' || streak === 'stop');
    return end < 0 ? marks.length : end;
  }

  /** How many landings merged in the project on the UTC day of `at`. */
  mergedOn(projectId: string, at: string): number {
    return this.store.db
      .prepare(
        'SELECT count(*) AS total FROM landings WHERE project_id=? AND substr(merged_at,1,10)=?',
      )
      .get(projectId, at.slice(0, 10))?.total as number;
  }

  put(landing: Landing, text?: string, facts?: LandingFact[]) {
    this.writes();
    this.beforeChange?.();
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
    if (text) this.append(value, text, facts);
  }

  private append(landing: Landing, text: string, facts: LandingFact[] = []) {
    const event = LandingEventSchema.parse({
      at: landing.updatedAt,
      state: landing.state,
      text,
      ...(facts.length ? { facts } : {}),
      previous: this.newest(landing.projectId),
    });
    const { lastInsertRowid } = this.store.db
      .prepare('INSERT INTO landing_events(landing_id,body) VALUES (?,?)')
      .run(landing.id, JSON.stringify({ ...event, hash: fingerprint(landing.id, event) }));
    this.wrote(Number(lastInsertRowid));
  }

  /** The lines after that one, over every project, oldest first. */
  after(sequence: number, limit: number): RecordLine[] {
    return this.store.db
      .prepare(
        `SELECT e.sequence,e.landing_id AS id,e.body AS line,l.project_id AS project,
        json_extract(l.body,'$.title') AS title
        FROM landing_events e JOIN landings l ON l.id=e.landing_id
        WHERE e.sequence>? ORDER BY e.sequence LIMIT ?`,
      )
      .all(sequence, limit)
      .map((row) => ({
        sequence: Number(row.sequence),
        landingId: row.id as string,
        projectId: row.project as string,
        title: row.title as string,
        line: JSON.parse(row.line as string) as LandingEvent,
      }));
  }

  /** How many lines there are after that one. */
  countAfter(sequence: number): number {
    return this.store.db
      .prepare('SELECT count(*) AS total FROM landing_events WHERE sequence>?')
      .get(sequence)?.total as number;
  }

  /** The fingerprint of the newest line of the project's record. */
  newest(projectId: string): string | null {
    const row = this.store.db
      .prepare(
        `SELECT json_extract(body,'$.hash') AS hash FROM landing_events WHERE sequence=
        (SELECT max(e.sequence) FROM landings l JOIN landing_events e ON e.landing_id=l.id WHERE l.project_id=?)`,
      )
      .get(projectId);
    return (row?.hash as string | null | undefined) ?? null;
  }

  /**
   * Reads every line of the project again and says where the first one stops fitting. `wrote` tells
   * which landing a fingerprint belongs to, for the pull requests that name one.
   */
  check(projectId: string): Omit<LandingRecordCheck, 'pulls'> & { wrote: Map<string, string> } {
    const wrote = new Map<string, string>();
    const read = { projectId, lines: 0, unsigned: 0, newest: null as string | null, wrote };
    const rows = this.store.db
      .prepare(
        `SELECT e.landing_id AS id,e.body AS line,json_extract(l.body,'$.title') AS title
        FROM landings l JOIN landing_events e ON e.landing_id=l.id
        WHERE l.project_id=? ORDER BY e.sequence`,
      )
      .all(projectId);
    for (const { id, line, title } of rows) {
      const landingId = id as string;
      const event = LandingEventSchema.safeParse(JSON.parse(line as string)).data;
      if (event && !event.hash && !read.lines) {
        read.unsigned++;
        continue;
      }
      if (
        !event?.hash ||
        event.previous !== read.newest ||
        event.hash !== fingerprint(landingId, event)
      )
        return { ...read, broken: { landingId, title: title as string, at: event?.at ?? null } };
      read.lines++;
      read.newest = event.hash;
      wrote.set(event.hash, landingId);
    }
    return { ...read, broken: null };
  }

  /** The projects that have landing on, and those where a landing moved since then. */
  lines(since: string): string[] {
    return this.store.db
      .prepare(
        `SELECT project_id AS id FROM landing_policies WHERE json_extract(body,'$.level')!='off'
        UNION SELECT project_id FROM landings WHERE json_extract(body,'$.updatedAt')>=?`,
      )
      .all(since)
      .map(({ id }) => id as string);
  }

  /** Every landing, oldest first, of the project's threads where one moved since then. */
  movedSince(projectId: string, since: string): Landing[] {
    return this.landings(
      `project_id=? AND task_id IN
      (SELECT task_id FROM landings WHERE project_id=? AND json_extract(body,'$.updatedAt')>=?)`,
      projectId,
      projectId,
      since,
    );
  }

  /** When a landing came to its end. An Undo writes to it later and does not move that. */
  endOf({ id, updatedAt }: Landing): string {
    const row = this.store.db
      .prepare(
        `SELECT json_extract(body,'$.at') AS at FROM landing_events
        WHERE landing_id=? AND json_extract(body,'$.state') IN ('landed','held','stopped')
        ORDER BY sequence LIMIT 1`,
      )
      .get(id);
    return (row?.at as string | undefined) ?? updatedAt;
  }

  /** The project's newest landings that opened a pull request. */
  opened(projectId: string, limit: number): Landing[] {
    return this.store.db
      .prepare(
        `SELECT body FROM landings WHERE project_id=? AND json_extract(body,'$.pr') IS NOT NULL
        ORDER BY started_at DESC,id DESC LIMIT ?`,
      )
      .all(projectId, limit)
      .map((row) => LandingSchema.parse(JSON.parse(row.body as string)));
  }

  /** The newest lines of one landing, oldest first. */
  events(landingId: string, limit = MAX_LANDING_EVENTS_READ): LandingEvent[] {
    return this.store.db
      .prepare('SELECT body FROM landing_events WHERE landing_id=? ORDER BY sequence DESC LIMIT ?')
      .all(landingId, limit)
      .map((row) => LandingEventSchema.parse(JSON.parse(row.body as string)))
      .reverse();
  }

  /** The last line each landing wrote in this time, newest first. */
  between(since: string, until: string): { landing: Landing; event: LandingEvent }[] {
    const [from, to] = [Date.parse(since), Date.parse(until)];
    const found = new Map<string, LandingEvent>();
    const rows = this.store.db
      .prepare('SELECT landing_id AS id,body FROM landing_events ORDER BY sequence DESC')
      .iterate();
    for (const { id, body } of rows) {
      const event = LandingEventSchema.parse(JSON.parse(body as string));
      const at = Date.parse(event.at);
      // Lines are only added, so everything before this one is older still.
      if (at < from) break;
      if (at <= to && !found.has(id as string)) found.set(id as string, event);
    }
    return [...found].flatMap(([id, event]) => {
      const landing = this.get(id);
      return landing ? [{ landing, event }] : [];
    });
  }

  /** The projects CrewKite stopped by itself, with what it wrote then. */
  stops(): LandingPause[] {
    return [...this.pauses.values()].filter(
      ({ by, scope }) => by === 'landing' && this.store.get('project', scope),
    );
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
    this.beforeChange?.();
    this.pauses.set(pause.scope, pause);
    this.store.db
      .prepare(
        'INSERT INTO landing_pauses(scope,body) VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body',
      )
      .run(pause.scope, JSON.stringify(LandingPauseSchema.parse(pause)));
  }

  clearPause(scope: LandingPause['scope']) {
    this.writes();
    this.beforeChange?.();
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
  ): Omit<LandingRead, 'repository' | 'remoteMoved' | 'unconfirmed' | 'organization' | 'logWaits'> {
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
