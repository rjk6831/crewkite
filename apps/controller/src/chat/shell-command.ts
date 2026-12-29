import { groupAbsent, signalGroup, spawn } from '../host/process-group.ts';

// One command of a model, run to its end. The caller decides whether it may run and where. The
// model reads how the command ended and the last part of what it printed.

const KILL_MS = 1000;

export type ShellCommand = Readonly<{
  executable: string;
  argv: readonly string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  seconds: number;
  /** The characters and the lines of output kept, counted from the end. */
  keep: Readonly<{ characters: number; lines: number }>;
  signal?: AbortSignal;
  /** Called with the process group as soon as it exists. */
  onGroup?: (group: number) => void;
  /** Output as it arrives. */
  onOutput?: (chunk: string) => void;
}>;
/** `ended` reads like `exit 1` or `timed out after 120 s`. */
export type ShellResult = Readonly<{ ok: boolean; ended: string; tail: string }>;

export function runShell(command: ShellCommand): Promise<ShellResult> {
  return new Promise((settle) => {
    const child = spawn(command.executable, [...command.argv], {
      cwd: command.cwd,
      env: command.environment,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const group = child.pid ?? 0;
    if (group > 0) command.onGroup?.(group);
    let tail = '';
    let ending: string | null = null;
    let exit: string | null = null;
    let done = false;
    const send = (signal: NodeJS.Signals) => {
      if (group > 0 && !groupAbsent(group))
        try {
          signalGroup(group, signal);
        } catch {}
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      command.signal?.removeEventListener('abort', abort);
      child.stdout.destroy();
      child.stderr.destroy();
      settle({
        ok: !ending && exit === 'exit 0',
        ended: ending ?? exit ?? 'ended',
        tail: tail
          .split(/\r?\n/)
          .slice(-command.keep.lines - 1)
          .join('\n')
          .trimEnd(),
      });
    };
    // The group owns what the command started. Every end terminates the group and kills it a
    // second later if anything is left. A process that left the group can hold the pipes open,
    // so the call finishes two seconds after termination either way.
    const terminate = (reason: string | null) => {
      if (reason) ending ??= reason;
      send('SIGTERM');
      setTimeout(() => send('SIGKILL'), KILL_MS).unref();
      setTimeout(finish, 2 * KILL_MS).unref();
    };
    const collect = (text: string) => {
      command.onOutput?.(text);
      tail = (tail + text).slice(-command.keep.characters);
    };
    const abort = () => terminate('stopped');
    const limit = setTimeout(
      () => terminate(`timed out after ${command.seconds} s`),
      command.seconds * 1000,
    );
    // The stream decodes, so a character split across two reads stays whole.
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    command.signal?.addEventListener('abort', abort, { once: true });
    if (command.signal?.aborted) abort();
    child.once('exit', (code, signal) => {
      exit = code !== null ? `exit ${code}` : `ended by ${signal ?? 'a signal'}`;
      terminate(null);
    });
    child.once('error', (error) => {
      ending ??= `could not start: ${error.message}`;
      if (group <= 0) finish();
    });
    child.once('close', finish);
  });
}
