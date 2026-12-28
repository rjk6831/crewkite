import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// On Linux a program in the sandbox reaches the runtime's proxy through helpers that the runtime
// starts once and ends as the controller closes. A controller that was killed ends nothing, so it
// writes down which helpers are its own, and the next one ends them.

type Bridge = { pid: number; listens: string };

const FILE = 'sandbox-bridges.json';
/** Each helper listens on a socket with a random name, which tells it from any other program. */
const LISTENS = /^UNIX-LISTEN:\S+-[0-9a-f]{16}\.sock,/;

function listens(pid: number): string | null {
  try {
    const word = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[1] ?? '';
    return LISTENS.test(word) ? word : null;
  } catch {
    return null;
  }
}

function parent(pid: number): number | null {
  try {
    // The name in brackets can hold anything, so the fields count from the last bracket.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  } catch {
    return null;
  }
}

/** Writes down the helpers this process has started. */
export function noteBridges(home: string) {
  const own = readdirSync('/proc').flatMap((name): Bridge[] => {
    const pid = /^\d+$/.test(name) ? Number(name) : 0;
    const socket = pid && parent(pid) === process.pid ? listens(pid) : null;
    return socket ? [{ pid, listens: socket }] : [];
  });
  writeFileSync(join(home, FILE), JSON.stringify(own), { mode: 0o600 });
}

/** Ends the helpers that were written down and still run. */
export function endBridges(home: string) {
  try {
    const noted = JSON.parse(readFileSync(join(home, FILE), 'utf8')) as Bridge[];
    for (const { pid, listens: socket } of noted)
      if (Number.isInteger(pid) && pid > 1 && LISTENS.test(socket) && listens(pid) === socket)
        process.kill(pid, 'SIGTERM');
  } catch {
    // Nothing was written down, or a helper ended meanwhile.
  }
  rmSync(join(home, FILE), { force: true });
}
