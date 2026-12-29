import { hostname, userInfo } from 'node:os';
import type { OrganizationRules, Project } from '@crewkite/contracts';
import type { Schedule } from '../host/worker.ts';
import type { Store } from '../store/index.ts';
import { clean } from './gate.ts';
import type { LandingRecords, RecordLine } from './records.ts';

// Sends each line of the landing record to the log an organization named in its signed rules
// (Proposed ADR 0103). A line counts as sent once that log answered for it. Until then it goes out
// again, after a restart too, so a line can arrive twice and none is left out.

const POST_MS = 10_000;
/** The most lines one post carries. */
const BATCH = 50;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 15 * 60_000;

export type LandingLogDeps = {
  store: Store;
  records: LandingRecords;
  fetch: typeof fetch;
  schedule: Schedule;
};

export class LandingLog {
  private readonly deps: LandingLogDeps;
  private readonly abort = new AbortController();
  private sending: Promise<string | null> | null = null;
  /** Why the last post did not go through. */
  private problem: string | null = null;
  private failures = 0;
  private cancel?: () => void;

  constructor(deps: LandingLogDeps) {
    this.deps = deps;
    deps.records.wrote = (sequence) => this.wrote(sequence);
  }

  close() {
    this.abort.abort();
    this.cancel?.();
  }

  /** Whether a merge has to wait until the lines so far are there. */
  required(): boolean {
    return this.log()?.required ?? false;
  }

  /** Why lines have not reached the log, for the settings. A post on its way is no reason. */
  waits(): string | null {
    const log = this.log();
    const at = this.deps.store.landingLogAt();
    if (!log || at === null || !this.problem) return null;
    const count = this.deps.records.countAfter(at);
    if (!count) return null;
    return `${count} ${count === 1 ? 'line' : 'lines'} of the record did not reach ${host(log)} yet. ${this.problem} CrewKite goes on trying.`;
  }

  /** Sends what is left. Null once all of it is there, or why it is not. */
  send(): Promise<string | null> {
    this.sending ??= this.run();
    return this.sending;
  }

  private log(): OrganizationRules['log'] {
    return this.deps.records.organization()?.rules?.log;
  }

  /** Runs in the transaction of the new line, so no line is written without being due. */
  private wrote(sequence: number) {
    const { store, records } = this.deps;
    const at = store.landingLogAt();
    const organization = records.organization();
    // Rules that do not check out right now say nothing about the log, so what is due stays due.
    if (organization?.problem) return;
    if (!organization?.rules?.log) {
      if (at !== null) store.setLandingLogAt(null);
      return;
    }
    // Lines from before the organization asked for them are not its own.
    if (at === null) store.setLandingLogAt(sequence - 1);
    queueMicrotask(() => void this.send());
  }

  private async run(): Promise<string | null> {
    // The caller keeps this promise before anything below can end it.
    await undefined;
    const { store, records } = this.deps;
    try {
      this.cancel?.();
      while (!this.abort.signal.aborted) {
        const log = this.log();
        const at = store.landingLogAt();
        const lines = log && at !== null ? records.after(at, BATCH) : [];
        if (!log || !lines.length) {
          this.problem = null;
          return null;
        }
        const problem = await this.post(log.url, lines);
        // The store may be closed by now. The lines go out again at the next start.
        if (this.abort.signal.aborted) break;
        this.problem = problem;
        if (problem) {
          const wait = Math.min(RETRY_MS * 2 ** this.failures++, MAX_RETRY_MS);
          this.cancel = this.deps.schedule(() => void this.send(), wait);
          return `The record has to be at ${host(log)} before a merge. ${problem}`;
        }
        this.failures = 0;
        store.transaction(() => store.setLandingLogAt(lines.at(-1)?.sequence ?? null));
      }
      return 'CrewKite is closing.';
    } catch (error) {
      process.stderr.write(`The landing log stopped: ${String(error)}\n`);
      return 'The record could not be sent.';
    } finally {
      this.sending = null;
    }
  }

  private async post(url: string, lines: RecordLine[]): Promise<string | null> {
    try {
      const response = await this.deps.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(lines.map((line) => this.entry(line))),
        redirect: 'error',
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(POST_MS)]),
      });
      await response.body?.cancel();
      return response.ok ? null : `It answered ${response.status}.`;
    } catch {
      return 'It did not answer.';
    }
  }

  /** What one line says to the log. `line` is the record's own, so its fingerprint can be checked. */
  private entry({ landingId, projectId, title, line }: RecordLine) {
    return {
      version: 1,
      source: 'crewkite-landing',
      computer: hostname(),
      account: userInfo().username,
      project: {
        id: projectId,
        name: clean(this.deps.store.get<Project>('project', projectId)?.name ?? '', 200),
      },
      landing: { id: landingId, title },
      line,
    };
  }
}

const host = ({ url }: NonNullable<OrganizationRules['log']>) => new URL(url).host;
