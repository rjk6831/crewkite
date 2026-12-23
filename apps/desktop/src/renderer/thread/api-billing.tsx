import {
  type AccountSet,
  accountName,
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
  effectiveAccount,
  type KeptAccount,
  readyAccounts,
  readyApiConnections,
  secondAccount,
  turnRoutes,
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
  // A role can also hold a second account from its account set. This control shows and removes
  // only the role's API connection.
  const api = (connectionId: string) =>
    read?.connections.find(
      (value) => value.connectionId === connectionId && value.billingMode === 'api',
    );
  function assignedApi(role: ConnectionRole) {
    const found = read?.assignments.find((value) => value.role === role && api(value.connectionId));
    return found ?? null;
  }
  function assignedId(role: ConnectionRole) {
    return draftBilling
      ? (draftBilling.choices?.get(role) ?? null)
      : (assignedApi(role)?.connectionId ?? null);
  }
  async function change(role: ConnectionRole, connectionId: string | null) {
    if (draftBilling) return draftBilling.onChange(role, connectionId);
    if (!billingTask) return;
    try {
      if (connectionId) await assignConnection(source, { taskId: billingTask, role, connectionId });
      else {
        const current = assignedApi(role);
        if (current) await unassignConnection(source, billingTask, role, current.family);
      }
    } finally {
      connectionsChanged();
    }
  }
  // The chip is a draft's only route. A saved thread has actual assignments. A missing slot
  // runs on the first sign-in, even if account 2 was added after the person chose set 2.
  const set: AccountSet = draftBilling?.accountSet?.value ?? 1;
  async function changeAccount(role: ConnectionRole, family: ChatFamily, account: AccountSet) {
    if (!billingTask) return;
    const second = secondAccount(read, family);
    try {
      if (account === 2 && second)
        await assignConnection(source, {
          taskId: billingTask,
          role,
          connectionId: second.connectionId,
        });
      else if (read?.assignments.some((row) => row.role === role && row.family === family)) {
        await unassignConnection(source, billingTask, role, family as 'openai' | 'anthropic');
      } else if (effectiveAccount(read, set, role, family) === 2)
        // The set puts the thread on its second accounts, and no hand assignment can undo that.
        throw new Error(
          'This thread runs on set 2. Choose set 1 in the composer to use account 1.',
        );
    } finally {
      connectionsChanged();
    }
  }
  const offered = !!(billingTask || draftBilling);
  const roles = thread ? turnRoutes(thread) : [];
  const assignments = draftBilling
    ? [...(draftBilling.choices ?? [])].flatMap(([role, connectionId]) => {
        const family = read?.connections.find(
          (value) => value.connectionId === connectionId,
        )?.family;
        return connectionId && family ? [{ role, connectionId, family }] : [];
      })
    : (read?.assignments ?? []);
  return {
    read,
    offered,
    assignedId,
    change,
    changeAccount,
    accountOffered: !!billingTask,
    set,
    disabled: draftBilling?.disabled,
    summary: offered ? billingSummary(read, assignments, roles) : null,
  };
}

const runsOn = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Use API billing for one crew role, or for the whole thread. It offers the ready API connections
 * on the role's families, or on any family for the whole thread, and assigns the one the person
 * picks. While one is assigned it names it, says provider charges may apply and offers Remove, which
 * goes back to the subscription. With nothing to offer and nothing assigned it shows nothing.
 */
export function ApiBilling({
  read,
  assignedId,
  families,
  label,
  heading,
  disabled = false,
  onNote,
  onChange,
}: {
  read: ConnectionsRead | null;
  assignedId: string | null;
  /** The families the role runs on, one per builder for the builder. Null for the whole thread. */
  families: readonly ChatFamily[] | null;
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
  const choices = families
    ? [...new Set(families)].flatMap((family) => readyApiConnections(read, family))
    : readyApiConnections(read, null);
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
      : families && !families.includes(connection.family)
        ? `${label} runs on ${runsOn.format(families.map(familyName))}, so this connection is not used.`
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

/**
 * Account for one crew role, or for the whole thread: which of a provider's accounts its turns
 * run on. It lists the ready accounts by name, one choice for each provider the role runs on that
 * has a second account. The thread's set picks the account until a choice here says otherwise. A
 * provider in `kept` only names its account, since the thread has used it (ADR 0084). A role on an
 * API connection shows nothing, since that connection carries its turns.
 */
export function AccountChoice({
  read,
  set,
  slot,
  families,
  label,
  heading,
  disabled = false,
  kept,
  onNote,
  onChange,
}: {
  read: ConnectionsRead | null;
  set: AccountSet;
  /** The role the choice is for, or the whole thread. */
  slot: ConnectionRole;
  /** The families the role runs on. Null for the whole thread, which offers every provider. */
  families: readonly ChatFamily[] | null;
  /** The role's name, for each control's accessible label. */
  label: string;
  heading?: string;
  disabled?: boolean;
  /** The accounts the thread has used and keeps. */
  kept: readonly KeptAccount[];
  onNote: (note: string | null) => void;
  onChange: (family: ChatFamily, account: AccountSet) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const offered = [...new Set(families ?? (['openai', 'anthropic'] as const))].filter(
    (family) => readyAccounts(read, family).length > 0,
  );
  const controls = offered.flatMap((family) => {
    const account = effectiveAccount(read, set, slot, family);
    return account === null ? [] : [{ family, account }];
  });
  if (controls.length === 0) return null;
  async function change(family: ChatFamily, account: AccountSet) {
    setBusy(true);
    try {
      await onChange(family, account);
      onNote(null);
    } catch (failure) {
      onNote(failure instanceof Error ? failure.message : 'The change was not saved.');
    } finally {
      setBusy(false);
    }
  }
  const stays = (family: ChatFamily) => kept.some((value) => value.family === family);
  const body = controls.map(({ family, account }) => (
    <span className="th-crew-billing" key={family}>
      {stays(family) ? (
        <span className="th-crew-billing-name" title={CONNECTION_COPY.accountKept}>
          {accountName(familyName(family), account)}
        </span>
      ) : (
        <Select
          aria-label={`${label}, ${familyName(family)}: Account`}
          value={String(account)}
          disabled={busy || disabled}
          onChange={(event) => void change(family, event.target.value === '2' ? 2 : 1)}
        >
          {readyAccounts(read, family)
            // The set puts the thread on account 2 and no hand assignment can undo that, so
            // account 1 is left out rather than offered and refused.
            .filter(
              (value) =>
                value === account ||
                value === 2 ||
                account !== 2 ||
                read?.assignments.some((row) => row.role === slot && row.family === family),
            )
            .map((value) => (
              <option key={value} value={value}>
                {accountName(familyName(family), value)}
              </option>
            ))}
        </Select>
      )}
    </span>
  ));
  return heading ? (
    <div className="th-billing">
      <span className="role-name">{heading}</span>
      {body}
      {controls.some(({ family }) => stays(family)) && (
        <span className="th-muted">{CONNECTION_COPY.accountKept}</span>
      )}
    </div>
  ) : (
    body
  );
}
