import type {
  AcceptanceAttempt,
  ChatCheck,
  ChatCheckRun,
  ChatCrewChain,
  ChatFamily,
  ChatModelSelection,
  ChatRole,
  ChatThread,
  ChatTurn,
  CommandResult,
  CopyStamp,
  Task,
} from '@crewkite/contracts';

// What a landing (ADR 0087) reads of a thread and asks of it. Every fact is the controller's own
// record. A landing starts turns, accepts and moves the copy through the same code a person's
// click reaches, so the holds, the usage stops and the account rule apply to it as they stand.

/** A review the thread's crew gave of the exact files the copy holds now. */
export type LandingReview = {
  turnId: string;
  family: ChatFamily;
  model: string;
  /** The count its last line states. */
  findings: number;
  text: string;
};

export type LandingFacts = {
  task: Task;
  thread: ChatThread;
  /** The project folder, or null once the project is gone. */
  root: string | null;
  /** The folder of the thread's copy. */
  scratch: string;
  /** The thread runs or waits on something, so nothing may start in it. */
  busy: boolean;
  newest: ChatTurn | undefined;
  /** The crew's last work was a landing's own repair. */
  repair: boolean;
  /** The copy now, and the files that differ from its base. Null while busy or unreadable. */
  copy: { stamp: CopyStamp; files: number; paths: string[] } | null;
  review: LandingReview | null;
  /** Every turn that could write the change, oldest first. */
  writers: { family: ChatFamily; model: string; role: ChatRole; startedAt: string }[];
  reviewer: ChatModelSelection | null;
  fixer: ChatModelSelection | null;
  /** The checks an Accept runs, with the thread's own switched on. */
  checks: ChatCheck[];
};

/** The parts of Accept a landing adds. */
export type LandingAccept = {
  branch: string;
  /** Absent for a merge with the base, which writes its own. */
  message?: string;
  /** The files every gate read. A copy that holds others is refused. */
  tree: string;
  /** The project's landing checks, run after the thread's own. */
  checks: readonly ChatCheck[];
  /** The commit the landing's own branch holds, when this change goes on top of it. */
  extend: string | null;
  /**
   * Reads the commit Accept would write. `held` keeps the change for the person. `first` names a
   * step the landing takes before it asks again, and leaves no attempt behind.
   */
  judge: (read: {
    repository: string;
    commit: string;
  }) => { held: string } | { first: string } | null;
};

export type LandingAccepted = { attempt: AcceptanceAttempt } | { refused: string; reason: string };

/** One review, or one fix with its checks and its review after it. */
export type LandingStep = { kind: 'review' } | { kind: 'fix'; brief: string };

/** The chat service as a landing sees it. */
export type LandingThreads = {
  /** The files the thread's plan names, or null when it has no plan or a part names none. */
  landingNames: (taskId: string) => string[] | null;
  /** Plans that wait for a file look again. */
  landingFreed: () => void;
  landingFacts: (taskId: string) => LandingFacts | null;
  /** When the person last wrote in the thread itself, '' for never, or null once the thread is gone. */
  landingWrote: (taskId: string) => string | null;
  /**
   * When the person's last request that is known to have changed the files ran, '' for none, and
   * how many fixes CrewKite asked for and got since, in a plan too.
   */
  landingFixes: (taskId: string) => { since: string; fixes: number };
  /** What was asked for in the thread, without the briefs CrewKite wrote itself. */
  landingAsked: (taskId: string) => { messages: number; digest: string };
  /** Null once it started, or why it did not. */
  landingRepair: (taskId: string, step: LandingStep) => string | null;
  /**
   * Fetches the base and takes it into the copy. A conflict gets one fix. Without `fix` it leaves
   * the copy as it is.
   */
  landingTakeBase: (
    taskId: string,
    from: { remote: string; base: string; fix: boolean },
  ) => Promise<CommandResult>;
  /** Fetches a branch and answers with its tip. `read` runs while the ref still holds it. */
  landingFetch: <Value>(
    taskId: string,
    from: { remote: string; base: string },
    read: (root: string, tip: string) => Value,
  ) => Promise<{ value: Value } | { refused: string }>;
  /**
   * The newest commit of a branch, for work in the project that nobody watches. Null when such work
   * has to start from the project's own commit.
   */
  landingNewest: (
    projectId: string,
    from: { remote: string; base: string },
  ) => Promise<string | null>;
  /** Starts the thread's next change from `to`, a commit with the same files as its base. */
  landingMoveBase: (taskId: string, from: string, to: string) => boolean;
  /** Whether code that a model or a project wrote may run now, in any thread. */
  workRunning: () => boolean;
};

/** The words for one failed check of an Accept, for the turn that fixes it. */
export const attemptRuns = (thread: ChatThread, attempt: AcceptanceAttempt): ChatCheckRun[] => {
  const failed = new Set(
    attempt.requiredChecks.flatMap((check) =>
      check.status === 'failed' && check.runId ? [check.runId] : [],
    ),
  );
  return (thread.checks?.runs ?? []).filter((run) => failed.has(run.id));
};

/** The crew chain of one landing repair. It has no second fix and no challenge of its own. */
export const landingChain = (
  builderTurnId: string,
  step: 'review' | 'fix',
  crewReviews: boolean,
  maxFixes: number,
): ChatCrewChain => ({
  builderTurnId,
  step,
  landing: step,
  reviewRounds: 0,
  fixes: step === 'fix' ? maxFixes - 1 : maxFixes,
  skipChallenge: true,
  reason: null,
  ...(crewReviews ? {} : { closing: 'solo' as const }),
});
