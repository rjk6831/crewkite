import {
  defaultSchedule,
  OwnedCommand,
  type Schedule,
  type StreamingCommandOptions,
} from '../host/worker.ts';
import type { OwnedProjectCommandRunner, OwnedProjectCommandTerminal } from './project-command.ts';

type Owner = Pick<
  OwnedCommand,
  | 'stdoutStream'
  | 'stderrStream'
  | 'closed'
  | 'exited'
  | 'inputCompleted'
  | 'failed'
  | 'ownershipUnknown'
  | 'stop'
  | 'quiescent'
> & { discardOutput: () => void };

const groupPollMs = 25;
const naturalGroupCleanupMs = 100;

// The shared owner remains the only spawn and signal authority. These timers observe its
// admitted deadline and bounded cleanup; they do not admit or schedule another operation.
export function createOwnedProjectCommandRunner(options: {
  deadlineMs: number;
  schedule?: Schedule;
  now?: () => number;
  /** Starts the command inside the sandbox. */
  through?: StreamingCommandOptions['through'];
  create?: (options: StreamingCommandOptions) => Owner;
}): OwnedProjectCommandRunner {
  if (
    !Number.isSafeInteger(options.deadlineMs) ||
    options.deadlineMs < 1 ||
    options.deadlineMs > 86400000
  )
    throw Error('Command deadline is invalid.');
  const schedule = options.schedule ?? defaultSchedule;
  const create =
    options.create ??
    ((input: StreamingCommandOptions): Owner => {
      const owner = new OwnedCommand(input);
      return Object.assign(owner, {
        discardOutput: () => {
          owner.child.stdout.destroy(Error('Operation output ownership is unresolved.'));
          owner.child.stderr.destroy(Error('Operation output ownership is unresolved.'));
        },
      });
    });
  return {
    launch(request, lifecycle) {
      const now = options.now ?? (() => performance.now());
      const deadline = now() + options.deadlineMs;
      const owner = create({
        streaming: true,
        operationId: request.operationId,
        executable: request.executable,
        executableIdentity: request.executableIdentity,
        executableSha256: request.executableSha256,
        argv: request.argv,
        directory: request.cwd,
        environment: request.environment,
        ...(options.through ? { through: options.through } : {}),
        lifecycle,
      });
      if (!owner.stdoutStream || !owner.stderrStream)
        throw Error('Command streams are unavailable.');
      let reason: OwnedProjectCommandTerminal['reason'] = 'exit';
      let cancelCleanup: (() => void) | undefined;
      const boundary = Promise.withResolvers<void>();
      const cleanup = () => {
        // Timers run before the loop reads that a program ended. When other work holds the loop past
        // this limit, the end is already waiting to be read, so the boundary leaves two full turns
        // for it. The first reads output that waits and the second reads its end. Streams close
        // after setImmediate, so the turns end at the third. They prove nothing: the result still
        // needs closed streams and an absent group.
        // shortcut: more buffered output can still leave the result unknown.
        // Upgrade: track the stream close in the command owner as it drains the last bytes.
        if (!cancelCleanup)
          cancelCleanup = schedule(
            () => setImmediate(() => setImmediate(() => setImmediate(() => boundary.resolve()))),
            3000,
          );
      };
      const stop = () => {
        if (reason === 'exit') reason = 'stopped';
        owner.stop();
        cleanup();
      };
      const expire = () => {
        if (reason === 'exit') reason = 'deadline';
        owner.stop();
        cleanup();
      };
      const cancelDeadline = schedule(expire, Math.max(0, deadline - now()));
      const terminal = (async (): Promise<OwnedProjectCommandTerminal> => {
        let exit: Awaited<Owner['exited']> | undefined;
        void owner.exited.then((value) => {
          exit = value;
        });
        const closed = await Promise.race([
          Promise.all([
            owner.closed,
            owner.inputCompleted.catch(() => {
              if (reason === 'exit') reason = 'launch';
              owner.stop();
              cleanup();
            }),
          ]).then(() => true),
          boundary.promise.then(() => false),
        ]);
        if (closed) {
          const naturalCleanupDeadline = Math.min(deadline, now() + naturalGroupCleanupMs);
          for (;;) {
            const unknownBefore = owner.ownershipUnknown;
            const quiescent = await owner.quiescent(schedule);
            const observedAt = now();
            if (reason === 'exit' && observedAt >= deadline) expire();
            if (quiescent) {
              cancelDeadline();
              cancelCleanup?.();
              return {
                code: exit?.code ?? null,
                signal: exit?.signal ?? null,
                quiescent: true,
                reason: owner.ownershipUnknown
                  ? 'ownership'
                  : owner.failed && reason === 'exit'
                    ? 'launch'
                    : reason,
              };
            }
            // A failed durable closure callback is not retried by a polling observer.
            if (!unknownBefore && owner.ownershipUnknown) break;
            // An exiting helper can still have a process group after its output pipes close.
            const waitForGroup =
              reason === 'exit' &&
              exit?.code != null &&
              exit.signal === null &&
              !owner.failed &&
              !owner.ownershipUnknown &&
              observedAt < naturalCleanupDeadline;
            if (!waitForGroup) {
              if (reason === 'exit') reason = 'ownership';
              owner.stop();
              cleanup();
            }
            const poll = Promise.withResolvers<boolean>();
            const cancelPoll = schedule(
              () => poll.resolve(true),
              waitForGroup
                ? Math.min(groupPollMs, naturalCleanupDeadline - observedAt)
                : groupPollMs,
            );
            const again = await Promise.race([poll.promise, boundary.promise.then(() => false)]);
            cancelPoll();
            if (!again) break;
          }
        }
        cancelDeadline();
        cancelCleanup?.();
        owner.discardOutput();
        return {
          code: exit?.code ?? null,
          signal: exit?.signal ?? null,
          quiescent: false,
          reason: 'ownership',
        };
      })();
      return { stdout: owner.stdoutStream, stderr: owner.stderrStream, terminal, stop };
    },
  };
}
