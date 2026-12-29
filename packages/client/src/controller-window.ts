import type { ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, readFileSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { type Command, canonicalJson } from '@crewkite/contracts';

// The controller's token is a file, so every program this person runs can use it, a project's
// checks among them. That is enough for a command that lets less through. Letting changes merge
// takes more: the app makes a secret for each controller it starts and hands it over on a pipe that
// no other process has. A command that carries its mark came through the app's window. The secret is
// in no file, argument or environment variable. It stops a script that calls the controller. It
// does not stop a program that can read the memory of this person's other programs, and it says
// nothing about what already lies in the database. The landing keeps the person's yes in memory for
// that (apps/controller/src/landing/service.ts).
const PIPE = 3;
const NAMED = 'CREWKITE_WINDOW_PIPE';

/**
 * The commands that can let a change merge, which the app marks as its own. It marks one only as
 * the person gives it. None is kept to send again, since what is kept lies in a file.
 */
export const MARKED: readonly string[] = [
  'SetLandingPolicy',
  'StartLanding',
  'ResumeLanding',
  'OpenNightPass',
];

/** The environment variable and the pipe a controller needs to receive the secret. */
export const windowEnvironment = { [NAMED]: String(PIPE) };
export const windowPipe = 'pipe';

/** Hands a new secret to the controller just started, and answers with it. */
export function giveWindowSecret(child: ChildProcess): string {
  const secret = randomBytes(32).toString('hex');
  const pipe = child.stdio[PIPE] as Writable | null | undefined;
  // A controller that has already gone closes the pipe first. Its exit is reported on its own.
  pipe?.on('error', () => {});
  pipe?.end(secret);
  return secret;
}

/** The secret of the app that started this controller, or null when something else started it. */
export function takeWindowSecret(environment: NodeJS.ProcessEnv = process.env): string | null {
  const named = environment[NAMED];
  delete environment[NAMED];
  if (named !== String(PIPE)) return null;
  try {
    const secret = readFileSync(PIPE, 'latin1');
    closeSync(PIPE);
    return /^[a-f0-9]{64}$/.test(secret) ? secret : null;
  } catch {
    return null;
  }
}

const mark = (secret: string, command: Command) =>
  createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`crewkite-window-v1\n${canonicalJson(command)}`)
    .digest('hex');

/** The mark for a command that needs one, or undefined. */
export const sealCommand = (
  secret: string | null | undefined,
  command: Command,
): string | undefined =>
  secret && MARKED.includes(command.command) ? mark(secret, command) : undefined;

/** Whether the app that holds the secret sent exactly this command. */
export const sealedByWindow = (
  secret: string | null | undefined,
  command: Command,
  seal: string | undefined,
): boolean =>
  !!secret &&
  !!seal &&
  /^[a-f0-9]{64}$/.test(seal) &&
  timingSafeEqual(Buffer.from(seal, 'hex'), Buffer.from(mark(secret, command), 'hex'));
