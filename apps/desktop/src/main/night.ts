import type { AwayRead } from '@crewkite/contracts';

// While the person is away the app itself has work to do: hold off the computer's sleep, keep
// running when the window closes and start the controller again when it dies. What decides that is
// here, without Electron, and index.ts and bridge.ts act on it.

/** How often the app asks the controller whether the person is away and what still runs. */
const READ_EVERY_MS = 60_000;
/** How long Quit waits for the controller to say what runs. */
const QUIT_READ_MS = 2000;

type Schedule = (work: () => void, milliseconds: number) => () => void;
const schedule: Schedule = (work, milliseconds) => {
  const timer = setTimeout(work, milliseconds);
  timer.unref();
  return () => clearTimeout(timer);
};

export type NightDeps = {
  /** What the controller says, or null while it cannot be asked. */
  read: () => Promise<AwayRead | null>;
  /** Holds off the computer's own sleep, or lets it sleep again. */
  hold: (on: boolean) => void;
  now?: () => number;
  schedule?: Schedule;
};

/** Keeps the last thing the controller said about the time away, and holds off sleep for it. */
export class NightWatch {
  private readonly deps: NightDeps;
  private last: AwayRead | null = null;
  private holding = false;
  private cancel: () => void = () => {};
  private stopped = false;
  private asked = 0;
  private answered = 0;

  constructor(deps: NightDeps) {
    this.deps = deps;
  }

  /** True until the time the person named, also while the controller is down or starting again. */
  away(): boolean {
    const until = this.last?.active ? this.last.record?.until : undefined;
    return until !== undefined && this.now() < Date.parse(until);
  }

  /** The replies, crew steps and plans that ran when the controller was last asked. */
  running(): number {
    return this.last?.work.running ?? 0;
  }

  /**
   * What runs, asked again because the person quits: work can have started since the last read.
   * Null when the controller does not answer in time.
   */
  async runningNow(): Promise<number | null> {
    const late = Promise.withResolvers<false>();
    const cancel = (this.deps.schedule ?? schedule)(() => late.resolve(false), QUIT_READ_MS);
    const read = await Promise.race([this.refresh(), late.promise]);
    cancel();
    return read ? this.running() : null;
  }

  /**
   * Reads now and then every minute, and says whether the controller answered. A read that fails
   * keeps what the last one said.
   */
  async refresh(): Promise<boolean> {
    this.asked += 1;
    const turn = this.asked;
    const read = await this.deps.read().catch(() => null);
    if (this.stopped) return false;
    // Replies can arrive out of order. An older one must not undo what a later one said.
    if (read && turn > this.answered) {
      this.last = read;
      this.answered = turn;
    }
    this.hold(this.away() && this.wants());
    // Two reads can overlap, and only one next read is due.
    this.cancel();
    this.cancel = (this.deps.schedule ?? schedule)(() => void this.refresh(), READ_EVERY_MS);
    return read !== null;
  }

  stop() {
    this.stopped = true;
    this.cancel();
    this.hold(false);
  }

  /** Something runs now, or a loop starts before the person is back. */
  private wants(): boolean {
    const { record, work } = this.last as AwayRead;
    if (work.running > 0) return true;
    return work.next !== null && !!record && Date.parse(work.next) < Date.parse(record.until);
  }

  private hold(on: boolean) {
    if (on === this.holding) return;
    this.holding = on;
    this.deps.hold(on);
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }
}

const REVIVAL_WAITS_MS = [1000, 5000, 30_000];
const REVIVAL_WINDOW_MS = 10 * 60_000;

/**
 * How often a controller that died is started again by itself: three times in ten minutes, each
 * after a longer wait. One that dies more often than that has a reason a person has to see.
 */
export class Revivals {
  private readonly now: () => number;
  private started: number[] = [];

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** How long to wait before the next start, or null when it was started often enough. */
  next(): number | null {
    const at = this.now();
    this.started = this.started.filter((start) => at - start < REVIVAL_WINDOW_MS);
    const wait = REVIVAL_WAITS_MS[this.started.length];
    if (wait === undefined) return null;
    this.started.push(at);
    return wait;
  }
}
