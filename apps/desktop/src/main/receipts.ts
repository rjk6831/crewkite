import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { MARKED } from '@crewkite/client/controller-window';
import { createCommandKey } from '@crewkite/client/node';
import {
  type Command,
  type CommandResult,
  CommandSchema,
  canonicalJson,
  MAX_FRAME_BYTES,
} from '@crewkite/contracts';
import { desktopActor } from './runtime.ts';

export { syncDirectory } from '../../../../scripts/demo-state.ts';

import { moveOver, openSyncNoFollow, privateToUser } from '@crewkite/client/private-path';
import { syncDirectory } from '../../../../scripts/demo-state.ts';

// Provider setup commands are safe to send again with a new key: the controller refuses a second
// one while the first runs and treats a repeat on a connected setup as done. A lost answer only
// means the card reads the setup again, so these carry no receipt and never raise the retry.
const PROVIDER_SETUP: ReadonlySet<string> = new Set([
  'ConfigureLocal',
  'BeginLocalConnectionInput',
  'CancelLocalConnectionInput',
  'DisconnectLocal',
  'RefreshLocalModels',
  'SelectLocalModel',
  'SignInOpenAi',
  'SignOutOpenAi',
  'SignOutProvider',
  'ConnectXai',
]);

// Stop and a permission answer act on a running turn. Sent again, the controller refuses them as
// no-active-turn or permission-not-pending and changes nothing, and the thread's own events show
// what happened. A receipt here held every other change on a stop whose answer came late.
const TURN_ANSWERS: ReadonlySet<string> = new Set(['StopChatTurn', 'ResolveChatPermission']);

// Deleting a thread or removing a project ends every change held for what it removes, so both get
// past the hold. Otherwise a change lost on its way to a thread would keep that thread forever.
export const REMOVALS: ReadonlySet<string> = new Set(['DeleteChatThread', 'RemoveProject']);

/**
 * What an answered removal took away: the thread a delete names, or a removed project and its
 * threads. A delete that finds no thread means an earlier delete already took it. A refusal took
 * nothing.
 */
export function removedBy(
  command: Command,
  result: CommandResult,
): { taskIds: readonly string[]; projectId: string | null } | null {
  const done = result.outcome === 'applied' || result.outcome === 'already-applied';
  if (command.command === 'DeleteChatThread')
    return done || result.reason === 'task-not-found'
      ? { taskIds: [command.payload.taskId], projectId: null }
      : null;
  if (command.command !== 'RemoveProject') return null;
  if (done && result.data?.kind === 'project-removed')
    return { taskIds: result.data.taskIds, projectId: result.data.projectId };
  return result.reason === 'project-not-found'
    ? { taskIds: [], projectId: command.payload.projectId }
    : null;
}

/** Drops every held change whose payload names a removed thread or project. Sends nothing. */
export function dropRemoved(
  receipts: Pick<CommandReceipts, 'commands' | 'retain'>,
  removed: { taskIds: readonly string[]; projectId: string | null },
): void {
  const tasks = new Set(removed.taskIds);
  for (const command of [...receipts.commands]) {
    const payload = command.payload as Record<string, unknown>;
    if (
      (typeof payload.taskId === 'string' && tasks.has(payload.taskId)) ||
      (removed.projectId !== null && payload.projectId === removed.projectId)
    )
      receipts.retain(command, false);
  }
}

/**
 * Whether a command keeps a receipt for exact retry. The two sets above need none. A command that
 * can let changes merge must not have one: any program of this person can write the file, and the
 * retry would send what it planted. A lost answer there shows in the landing card, which reads again.
 */
export const exactRetry = (command: Command) =>
  'expectedRevision' in command &&
  !PROVIDER_SETUP.has(command.command) &&
  !TURN_ANSWERS.has(command.command) &&
  !MARKED.includes(command.command);

export class CommandReceipts {
  readonly path: string;
  commands: Command[] = [];
  constructor(home: string, profile: string) {
    this.path = join(home, `desktop-${createHash('sha256').update(profile).digest('hex')}.jsonl`);
  }
  load() {
    const path = this.path;
    const prefix = path.slice(dirname(path).length + 1);
    const temporary = readdirSync(dirname(path)).filter(
      (name) =>
        name.startsWith(`${prefix}.`) &&
        /^cmd_[0-9A-HJKMNP-TV-Z]{26}\.next$/.test(name.slice(prefix.length + 1)),
    );
    if (temporary.length > 64)
      throw new Error('Too many interrupted receipt writes. Preserve this home for inspection.');
    for (const name of temporary) {
      const candidate = join(dirname(path), name);
      const file = openSyncNoFollow(candidate, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        this.validate(candidate, file);
      } finally {
        closeSync(file);
      }
      // The command is sent only after rename. An orphan temporary file has no dispatch authority.
      unlinkSync(candidate);
    }
    if (temporary.length) syncDirectory(dirname(path));
    let file: number;
    try {
      file = openSyncNoFollow(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.commands = [];
        return;
      }
      throw error;
    }
    try {
      this.validate(path, file);
      const rows = readFileSync(file, 'utf8').split('\n');
      if (rows.length > 33) throw new Error('Too many desktop command receipts.');
      const commands = rows.map((row) => CommandSchema.parse(JSON.parse(row)));
      if (
        commands.some(
          (item) =>
            canonicalJson(item.actor) !== canonicalJson(desktopActor) ||
            !('expectedRevision' in item),
        ) ||
        new Set(commands.map((item) => item.key)).size !== commands.length
      )
        throw new Error('The desktop command receipt identity is invalid.');
      // A receipt left by an older build for a setup command is not replayed, and one that another
      // program wrote for a command that may let changes merge is not either.
      this.commands = commands.filter(exactRetry);
    } finally {
      closeSync(file);
    }
  }
  private validate(path: string, file: number) {
    const state = fstatSync(file);
    if (
      !state.isFile() ||
      state.nlink !== 1 ||
      !privateToUser(path, state, undefined, 0o600) ||
      state.size > MAX_FRAME_BYTES
    )
      throw new Error('The desktop command receipt is invalid.');
  }
  retain(command: Command, pending: boolean) {
    const existing = this.commands.find((item) => item.key === command.key);
    if (existing && canonicalJson(existing) !== canonicalJson(command))
      throw new Error('The retained command key has different content.');
    if (existing && pending) return;
    const next = this.commands.filter((item) => item.key !== command.key);
    if (pending) next.push(command);
    const content = next.map((item) => JSON.stringify(item)).join('\n');
    const stop = command.command === 'StopRun' || command.command === 'StopGoogleAcpSetup';
    if (
      pending &&
      (next.length > (stop ? 33 : 32) ||
        Buffer.byteLength(content) > MAX_FRAME_BYTES - (stop ? 0 : 4096))
    )
      throw new Error(
        'Resolve pending command receipts before another change. Stop remains available.',
      );
    if (next.length) {
      const temporary = `${this.path}.${createCommandKey()}.next`;
      const file = openSyncNoFollow(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        writeFileSync(file, content);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      moveOver(temporary, this.path);
    } else {
      try {
        unlinkSync(this.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    syncDirectory(dirname(this.path));
    this.commands = next;
  }
}

/**
 * Sends a change with its receipt written first, so a crash or a lost connection leaves the exact
 * command to retry. `announce` reports whether a receipt is left once the send ends. A command in
 * flight is not uncertain, so nothing is announced before its answer: announcing it showed the
 * retry banner for the length of every write, which moved the whole page and blinked. A provider
 * setup command is sent as it is, with no receipt and no announcement.
 */
export async function sendRetained<T extends { outcome: string }>(
  receipts: Pick<CommandReceipts, 'commands' | 'retain'>,
  command: Command,
  dispatch: () => Promise<T>,
  announce: (available: boolean) => void,
): Promise<T> {
  if (!exactRetry(command)) return dispatch();
  receipts.retain(command, true);
  try {
    const result = await dispatch();
    if (result.outcome !== 'outcome-unknown') receipts.retain(command, false);
    return result;
  } finally {
    announce(receipts.commands.length > 0);
  }
}

/**
 * Drops the first held change without sending it, after the person confirmed the one the window
 * named. A first change that is another one refuses, so a confirm never drops what it did not name.
 */
export function discardHeld(
  receipts: Pick<CommandReceipts, 'commands' | 'retain'>,
  name: string,
): void {
  const first = receipts.commands[0];
  if (!first || first.command !== name)
    throw new Error('The held change moved. Read the banner again before you discard.');
  receipts.retain(first, false);
}
