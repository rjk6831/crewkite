import {
  ChatCrewRoleSchema,
  type ChatFamily,
  type ChatThread,
  CONNECTION_COPY,
  type ConnectionRole,
  type ConnectionsRead,
} from '@crewkite/contracts';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { familyName } from '../family-name.ts';
import { Select } from '../select.tsx';
import {
  billingSummary,
  CHARGES_APPLY,
  connectionAttention,
  connectionName,
  readyApiConnections,
  roleFamily,
} from '../settings/connection-view.ts';
import { connectionsChanged, useConnections } from '../settings/use-catalog.ts';
import { assignConnection, type ThreadSource, unassignConnection } from './commands.ts';
import type { DraftBillingControls } from './draft-billing.ts';

/**
 * The billing the Crew tab changes and the composer's crew control names. A saved thread's
 * assignments live in the controller, and every open read takes a change at once through
 * `connectionsChanged`. A new thread's choices live in its view until the first send applies them.
 * `summary` names the connections this thread's turns bill through.
 */
export function useCrewBilling(
  source: ThreadSource,
  thread: ChatThread | null,
  draft: boolean,
  draftBilling?: DraftBillingControls,
) {
  const billingTask = !draft && thread ? thread.taskId : null;
  const read = useConnections(source, null, billingTask);
  function assignedId(role: ConnectionRole) {
    return draftBilling
      ? (draftBilling.choices?.get(role) ?? null)
      : (read?.assignments.find((value) => value.role === role)?.connectionId ?? null);
  }
  async function change(role: ConnectionRole, connectionId: string | null) {
    if (draftBilling) return draftBilling.onChange(role, connectionId);
    if (!billingTask) return;
    try {
      if (connectionId) await assignConnection(source, { taskId: billingTask, role, connectionId });
      else await unassignConnection(source, billingTask, role);
    } finally {
      connectionsChanged();
    }
  }
  const offered = !!(billingTask || draftBilling);
  // The roles that take turns in this thread, each with the family it runs on. A builder turn is
  // the assistant role.
  const roles = thread
    ? ChatCrewRoleSchema.options.flatMap((role) => {
        const family = roleFamily(thread, role);
        return family ? [[role === 'builder' ? 'assistant' : role, family] as const] : [];
      })
    : [];
  const assignments = draftBilling
    ? [...(draftBilling.choices ?? [])].flatMap(([role, connectionId]) =>
        connectionId ? [{ role, connectionId }] : [],
      )
    : (read?.assignments ?? []);
  return {
    read,
    offered,
    assignedId,
    change,
    disabled: draftBilling?.disabled,
    summary: offered ? billingSummary(read, assignments, roles) : null,
  };
}

/**
 * Use API billing for one crew role, or for the whole thread. It offers the ready API connections
 * on the role's family, or on any family for the whole thread, and assigns the one the person
 * picks. While one is assigned it names it, says provider charges apply and offers Remove, which
 * goes back to the subscription. With nothing to offer and nothing assigned it shows nothing.
 */
export function ApiBilling({
  read,
  assignedId,
  family,
  label,
  heading,
  disabled = false,
  onNote,
  onChange,
}: {
  read: ConnectionsRead | null;
  assignedId: string | null;
  /** The family the role runs on. Null for the whole thread. */
  family: ChatFamily | null;
  /** The role's name, for the control's accessible label. */
  label: string;
  /** A visible title above the control, for the whole thread's choice. */
  heading?: string;
  disabled?: boolean;
  onNote: (note: string | null) => void;
  onChange: (connectionId: string | null) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  // A pick replaces the select with Remove, and Remove brings the select back. Once the read shows
  // the change, focus moves to the control that took the place of the one that had it.
  const box = useRef<HTMLSpanElement>(null);
  const changedFrom = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (changedFrom.current === undefined) return;
    if (busy || assignedId === changedFrom.current) return;
    changedFrom.current = undefined;
    box.current?.querySelector<HTMLElement>('button')?.focus();
  });
  const choices = readyApiConnections(read, family);
  if (!assignedId && choices.length === 0) return null;
  async function change(connectionId: string | null) {
    setBusy(true);
    try {
      await onChange(connectionId);
      changedFrom.current = assignedId;
      onNote(null);
    } catch (failure) {
      onNote(failure instanceof Error ? failure.message : 'The change was not saved.');
    } finally {
      setBusy(false);
    }
  }
  let control: ReactNode;
  if (assignedId) {
    const connection = read?.connections.find((value) => value.connectionId === assignedId);
    // A role moved to another family keeps its assignment, which then never reaches it.
    const attention = !connection
      ? 'This connection is gone. Remove it.'
      : family && connection.family !== family
        ? `${label} runs on ${familyName(family)}, so this connection is not used.`
        : connectionAttention(connection);
    control = (
      <span className="th-crew-billing" ref={box}>
        <span className="th-crew-billing-name">
          {connection ? connectionName(connection) : CONNECTION_COPY.apiLabel}
        </span>
        <span className="th-muted">{CHARGES_APPLY}</span>
        {attention && <span className="th-crew-billing-attention">{attention}</span>}
        <button
          type="button"
          className="th-pill th-outline"
          disabled={busy || disabled}
          aria-label={`Remove API billing from ${label}`}
          onClick={() => void change(null)}
        >
          Remove
        </button>
      </span>
    );
  } else
    control = (
      <span className="th-crew-billing" ref={box}>
        <Select
          aria-label={`${label}: ${CONNECTION_COPY.useApiBilling}`}
          value=""
          disabled={busy || disabled}
          onChange={(event) => {
            const connectionId = event.target.value;
            if (connectionId) void change(connectionId);
          }}
        >
          <option value="">{CONNECTION_COPY.subscriptionLabel}</option>
          <optgroup label={CONNECTION_COPY.useApiBilling}>
            {choices.map((connection) => (
              <option key={connection.connectionId} value={connection.connectionId}>
                {connectionName(connection)}
              </option>
            ))}
          </optgroup>
        </Select>
      </span>
    );
  return heading ? (
    <div className="th-billing">
      <span className="role-name">{heading}</span>
      {control}
    </div>
  ) : (
    control
  );
}
