import type { AccountSet, ConnectionRole } from '@crewkite/contracts';
import type { DraftAccountSet } from './account-set.tsx';
import {
  assignAccountSet,
  assignConnection,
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
  /** The set the chip showed. Set 1 is what a thread starts on, so only set 2 is sent. */
  set: AccountSet | null = null,
) {
  if (set === 2) await assignAccountSet(source, input.taskId, 2);
  if (billing) {
    const { taskId } = input;
    // A previous send may have saved some choices before it failed. Apply edits on the same task.
    const { assignments } = await readConnections(source, taskId);
    const saved = new Map(assignments.map(({ role, connectionId }) => [role, connectionId]));
    for (const [role, connectionId] of billing) {
      const previous = saved.get(role) ?? null;
      if (previous === connectionId) continue;
      if (connectionId) await assignConnection(source, { taskId, role, connectionId });
      else await unassignConnection(source, taskId, role);
    }
  }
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
