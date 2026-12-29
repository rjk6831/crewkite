import type {
  AwayRecord,
  LandingPolicy,
  NightPass,
  NightPassProject,
  OpenNightPassPayload,
} from '@crewkite/contracts';
import { isAway } from '@crewkite/contracts';
import { policyDigest } from './records.ts';

/**
 * The one pass that can be open (Proposed ADR 0093). It lives in memory, like the yes that rules
 * get by day, so nothing written into the database opens one. It belongs to one time away and ends
 * with it, whoever ends that.
 */
export class NightPasses {
  private readonly away: () => AwayRecord | null;
  private readonly now: () => string;
  /** Whether the organization of this computer lets a pass count. */
  private readonly allowed: () => boolean;
  private pass: NightPass | null = null;

  constructor(
    away: () => AwayRecord | null,
    now: () => string,
    allowed: () => boolean = () => true,
  ) {
    this.away = away;
    this.now = now;
    this.allowed = allowed;
  }

  /** Opens a pass for the time away that runs, and never past its end. Null when none runs. */
  open({ since, until, projects, again }: OpenNightPassPayload): NightPass | null {
    const record = this.away();
    // A person can come back and leave again while the system dialog is still open.
    if (!isAway(record, this.now()) || (again ?? since) !== record.since) return null;
    const end = Date.parse(until) < Date.parse(record.until) ? until : record.until;
    this.pass = { since: record.since, until: end, projects };
    return this.current();
  }

  close() {
    this.pass = null;
  }

  current(): NightPass | null {
    const now = this.now();
    const record = this.away();
    const open =
      this.pass &&
      this.allowed() &&
      isAway(record, now) &&
      record.since === this.pass.since &&
      Date.parse(now) < Date.parse(this.pass.until);
    return open ? this.pass : null;
  }

  /** What the pass says of a project with exactly these rules, or null when it says nothing. */
  covers(projectId: string, policy: LandingPolicy): NightPassProject | null {
    const project = this.current()?.projects.find((entry) => entry.projectId === projectId);
    return project && project.rules === policyDigest(policy) ? project : null;
  }

  /** When the time away of the open pass began. Empty without one. */
  since(): string {
    return this.current()?.since ?? '';
  }

  /** Whether the last pass named the project, open or not. */
  named(projectId: string): boolean {
    return !!this.pass?.projects.some((entry) => entry.projectId === projectId);
  }
}
