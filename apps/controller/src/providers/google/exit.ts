/**
 * How a Google process may end, judged in one place for the ACP agent and the print commands.
 *
 * An agent that answered every request and then left ended cleanly, whatever its exit code. So did
 * one that CrewKite's own cleanup signalled after the last reply. A signal CrewKite did not send is
 * a failure, and so is any end before the last reply. The launcher still has to prove the group
 * gone. This says nothing about ownership.
 */
// answered: every request got its reply. A print command has no reply frame, so exit status 0 is
// its reply.
// cleanup: the signals CrewKite sent to the group after the last reply.
export function endedCleanly(end: {
  answered: boolean;
  signal: NodeJS.Signals | null;
  cleanup: readonly NodeJS.Signals[];
}): boolean {
  return end.answered && (end.signal === null || end.cleanup.includes(end.signal));
}

/**
 * Close timing for an agent that answered, counted from the moment its input closes. Agent 1.5.5
 * left on its own 497 ms after its input closed, and after a turn it outlived a SIGTERM by more
 * than 150 ms. It gets one second to leave, then SIGTERM, then half a second, then SIGKILL. The
 * numbers set how long CrewKite waits. They never change the verdict.
 */
export const ANSWERED_CLOSE = { termMs: 1000, killMs: 1500, cutoffMs: 1750 } as const;
/** A process that failed, ran out of time or was stopped by the person is not waited for. */
export const FAILED_CLOSE = { termMs: 100, killMs: 250, cutoffMs: 500 } as const;
export type CloseTiming = typeof ANSWERED_CLOSE | typeof FAILED_CLOSE;
