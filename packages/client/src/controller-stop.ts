import type { ChildProcess } from 'node:child_process';

// macOS and Linux ask a controller to close with SIGTERM. Windows has no such request: Node ends
// the process on the spot, with turns running and the database open. There the app that started the
// controller writes one word on its standard input. A pipe that only closes means the app is gone,
// and the controller keeps its turns, as it does on macOS and Linux.
const WORD = 'stop\n';
const windows = process.platform === 'win32';

/** The controller's standard input: a pipe where the word is needed. */
export const controllerInput = windows ? 'pipe' : 'ignore';

export function askControllerToStop(child: ChildProcess): void {
  if (!windows || !child.stdin) child.kill('SIGTERM');
  else if (child.stdin.writable) child.stdin.end(WORD);
}

/** Calls `stop` when the app that started this controller asks for it. */
export function onStopRequest(stop: () => void): void {
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (!windows || process.stdin.isTTY) return;
  let heard = '';
  process.stdin.on('error', () => {});
  process.stdin.on('data', (bytes: Buffer) => {
    heard = (heard + bytes.toString('latin1')).slice(-WORD.length);
    if (heard === WORD) stop();
  });
}
