import type { AccountSet, ConnectionRole } from '@crewkite/contracts';
import type { DraftAccountSet } from './account-set.tsx';
import {
  assignAccountSet,
  assignConnection,
  configureThread,
  readConnections,
  sendMessage,
  type ThreadSource,
  unassignConnection,
} from './commands.ts';

export type DraftBilling = ReadonlyMap<ConnectionRole, string | null>;

/** A new thread's billing choices, held by the view until the first send applies them. */
export type DraftBillingControls = {
  choices: DraftBilling | null;
  disabled: boolean;
  onChange: (role: ConnectionRole, connectionId: string | null) => void;
  /** The set chip's choice. Present while any second account is connected. */
  accountSet?: DraftAccountSet;
};

export async function sendDraftMessage(
  source: ThreadSource,
  input: Parameters<typeof sendMessage>[1],
  billing: DraftBilling | null,
  /** A new task starts on set 1. A retry can switch back to it. */
  set: AccountSet | null = null,
  patches: readonly Omit<Parameters<typeof configureThread>[1], 'taskId'>[] = [],
) {
  const { taskId } = input;
  if (billing) {
    // A previous send may have saved some choices before it failed. Apply edits on the same task.
    const { assignments, connections } = await readConnections(source, taskId);
    for (const [role, connectionId] of billing) {
      const previous = assignments.filter(
        (row) =>
          row.role === role &&
          !connections.some(
            (item) => item.connectionId === row.connectionId && item.billingMode === 'subscription',
          ),
      );
      for (const row of previous)
        if (row.connectionId !== connectionId)
          await unassignConnection(source, taskId, role, row.family);
      if (connectionId && !previous.some((row) => row.connectionId === connectionId))
        await assignConnection(source, { taskId, role, connectionId });
    }
  }
  // The set preserves explicit API choices. The model check needs the resulting account.
  if (set) await assignAccountSet(source, taskId, set);
  for (const patch of patches) await configureThread(source, { taskId, ...patch });
  return sendMessage(source, input);
}

export function draftSendGate() {
  let pending = false;
  return {
    pending: () => pending,
    async run(send: () => Promise<void>) {
      if (pending) throw new Error('Sending the first message.');
      pending = true;
      try {
        await send();
      } finally {
        pending = false;
      }
    },
  };
}
