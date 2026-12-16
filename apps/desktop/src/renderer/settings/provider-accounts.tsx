import {
  accountName,
  type ChatFamily,
  CONNECTION_COPY,
  type Connection,
  type ConnectionFamily,
  type ConnectionsRead,
} from '@crewkite/contracts';
import { Check, Copy } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { shortTime } from '../format-time.ts';
import { Select } from '../select.tsx';
import type { Workspace } from '../source.ts';
import { useBalanceSets } from '../thread/account-set.tsx';
import {
  addConnection,
  disconnectConnection,
  forgetConnection,
  proveConnection,
  setApiBudget,
  setApiBudgetCap,
  setKeepConnected,
  setShowOnRail,
  signInConnection,
  type ThreadSource,
} from '../thread/commands.ts';
import {
  type ApiBudgetState,
  apiAccountLabel,
  apiBudgetState,
  apiFigure,
  budgetDollars,
  budgetLine,
  capBudgetState,
  creditText,
  parseDollars,
} from '../usage-presentation.ts';
import {
  type AccountUsage,
  accountActions,
  accountUsage,
  CONSOLE_CHOICE,
  connectionName,
  isApiConnection,
  isSecondAccount,
  mismatchText,
  observedModeText,
  openAccountSignIn,
  readinessText,
  SUBSCRIPTION_SIGNED_OUT,
  secondAccount,
} from './connection-view.ts';
import { writeBalanceSets } from './preferences.ts';
import { CreditSwitch } from './provider-card.tsx';
import { connectionsChanged, useConnections, useConnectionsFailed } from './use-catalog.ts';

const SIGN_IN_STEP = 'Run this in your terminal, then choose Check sign-in.';
// The OpenAI block asks for the key in the terminal with echo off.
const OPENAI_SIGN_IN_STEP =
  'Run this in your terminal and enter your API key when it asks, then choose Check sign-in.';
const SECOND_ACCOUNT_NOTE =
  'A second account signs in through a profile of its own, and a limit on one account never moves work to the other on its own. An API connection runs only where you assign it in the Crew tab, and provider charges apply there.';
type Note = { text: string; failed: boolean; untilReady?: boolean };
const failed = (failure: unknown, fallback: string): Note => ({
  text: failure instanceof Error && failure.message ? failure.message : fallback,
  failed: true,
});

/** What one account's usage reading says in a line. Unknown never reads as full. */
export function usageText(usage: AccountUsage): string {
  if (usage.kind === 'unknown') return 'Usage not read yet.';
  const amount = usage.kind === 'capped' ? 'Limit reached' : `${usage.percent}% left`;
  const reset = usage.resetsAt ? ` · Resets ${shortTime(usage.resetsAt)}` : '';
  return `${usage.label ? `${usage.label} · ` : ''}${amount}${reset}`;
}

/**
 * The accounts of one provider: its first sign-in, a second subscription account, and the API
 * connections that bill through the same client. Each runs in a client profile of its own. An API
 * connection runs nothing until a thread or a role is set to use it in the Crew tab.
 */
export function ProviderAccounts({
  family,
  source,
  workspace,
  changed,
  firstSignedIn,
}: {
  family: ConnectionFamily;
  source: ThreadSource;
  workspace: Workspace;
  changed: unknown;
  /** Whether the provider's first sign-in is connected, for the Account 1 line. */
  firstSignedIn: boolean;
}) {
  const ids = useId();
  const read = useConnections(source, changed);
  const readFailed = useConnectionsFailed(source);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState<'second' | 'api' | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  // The line from the add answer covers a read that has not caught up with the new connection.
  const [added, setAdded] = useState<{ connectionId: string; loginLine: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const name = familyName(family);
  const second = secondAccount(read, family);
  const primaryIdentity = firstSignedIn && read?.primaryIdentities?.[family];
  const apis = (read?.connections ?? []).filter(
    (connection) => connection.family === family && isApiConnection(connection),
  );
  const count = (second ? 1 : 0) + apis.length;

  async function add(billingMode: 'subscription' | 'api') {
    setBusy(billingMode === 'api' ? 'api' : 'second');
    setNote(null);
    try {
      const made = await addConnection(source, {
        family,
        billingMode,
        ...(billingMode === 'api' && label.trim() ? { label: label.trim() } : {}),
      });
      setAdded({ connectionId: made.connection.connectionId, loginLine: made.loginLine });
      if (billingMode === 'api') setLabel('');
      connectionsChanged();
    } catch (failure) {
      setNote(failed(failure, 'The account was not added.'));
    } finally {
      setBusy(null);
    }
  }

  const row = (connection: Connection) => (
    <AccountRow
      key={connection.connectionId}
      source={source}
      workspace={workspace}
      connection={connection}
      line={loginLine(read, connection, added)}
      usage={read?.usage?.find((value) => value.connectionId === connection.connectionId)}
      budget={isApiConnection(connection) ? apiBudgetState(read, connection.connectionId) : null}
      focusNew={added?.connectionId === connection.connectionId}
      onGone={() => heading.current?.focus()}
    />
  );

  return (
    <section className="st-block st-accounts" aria-labelledby={`${ids}-title`}>
      <div className="st-subhead">
        <h3 id={`${ids}-title`} ref={heading} tabIndex={-1}>
          Accounts
        </h3>
        <span>{count === 0 ? 'First sign-in only' : `${count + 1} accounts`}</span>
      </div>
      {read === null ? (
        readFailed ? (
          <p className="st-error" role="status">
            The accounts could not be read.{' '}
            <button type="button" className="button secondary" onClick={() => connectionsChanged()}>
              Try again
            </button>
          </p>
        ) : (
          <p className="st-note" role="status">
            Reading accounts.
          </p>
        )
      ) : (
        <>
          <p className="st-note">{SECOND_ACCOUNT_NOTE}</p>
          <ul className="st-connections" aria-label={`${name} accounts`}>
            <li className="st-connection" aria-label={accountName(name, 1)}>
              <div className="st-row">
                <div className="st-field">
                  <span className="st-name">{accountName(name, 1)}</span>
                  <small className="st-hint">
                    {primaryIdentity && <bdi className="st-identity">{primaryIdentity}</bdi>}
                    {CONNECTION_COPY.subscriptionLabel} ·{' '}
                    {firstSignedIn ? 'Signed in' : 'Not signed in'}
                  </small>
                </div>
              </div>
            </li>
            {second && row(second)}
            {apis.map(row)}
          </ul>
        </>
      )}
      <div className="st-rows">
        <div className="st-row">
          <div className="st-field">
            <span className="st-name">Second account</span>
            <small className="st-hint" id={`${ids}-second-hint`}>
              {second
                ? CONNECTION_COPY.secondAccountTaken
                : `Sign in with a different ${name} account. It runs in a profile of its own, so the first sign-in is not touched.`}
            </small>
          </div>
          <div className="st-controls">
            <button
              type="button"
              className="button secondary"
              aria-describedby={`${ids}-second-hint`}
              disabled={read === null || second !== null || busy !== null}
              onClick={() => void add('subscription')}
            >
              {CONNECTION_COPY.addSecondAccount}
            </button>
          </div>
        </div>
        <div className="st-row">
          <div className="st-field">
            <label className="st-name" htmlFor={`${ids}-label`}>
              Label
            </label>
            <small className="st-hint" id={`${ids}-label-hint`}>
              Optional. A name you will recognize, such as the team the key bills to. Never the key.
            </small>
          </div>
          <div className="st-controls">
            <input
              id={`${ids}-label`}
              className="st-connection-label"
              aria-describedby={`${ids}-label-hint`}
              maxLength={60}
              value={label}
              disabled={busy !== null}
              onChange={(event) => setLabel(event.target.value)}
            />
            <button
              type="button"
              className="button secondary"
              disabled={read === null || busy !== null}
              onClick={() => void add('api')}
            >
              Add API connection
            </button>
          </div>
        </div>
      </div>
      {note && (
        <p role="status" className={note.failed ? 'st-error' : undefined}>
          {note.text}
        </p>
      )}
    </section>
  );
}

function loginLine(
  read: ConnectionsRead | null,
  connection: Connection,
  added: { connectionId: string; loginLine: string } | null,
): string | null {
  return (
    read?.loginLines.find((row) => row.connectionId === connection.connectionId)?.line ??
    (added?.connectionId === connection.connectionId ? added.loginLine : null)
  );
}

/** A switch beside its words, as Keep connected and the credit switch read. */
function RowSwitch({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="st-field">
      <label className="sa-switch" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={checked}
          aria-checked={checked}
          aria-describedby={`${id}-hint`}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>{label}</span>
      </label>
      <small className="st-hint" id={`${id}-hint`}>
        {hint}
      </small>
    </div>
  );
}

/**
 * One account that has a record: a second subscription account or an API connection. It shows
 * what the account is, the mode its client last reported and whether a turn can run on it. Check
 * sign-in, Sign in (OpenAI's second account), Sign out or Forget, Keep connected, Show on rail and,
 * for a second account, its own credit switch. While it needs a sign-in the line to run sits
 * under it.
 */
export function AccountRow({
  source,
  workspace,
  connection,
  line,
  usage,
  budget,
  focusNew,
  onGone,
}: {
  source: ThreadSource;
  workspace: Workspace;
  connection: Connection;
  line: string | null;
  usage?: NonNullable<ConnectionsRead['usage']>[number];
  /** An API connection's month against its budget. Null for a second account. */
  budget?: ApiBudgetState | null;
  /** The account was just added, so focus moves to its first action. */
  focusNew: boolean;
  /** Sign out removed the row, so focus has to go somewhere that stays. */
  onGone: () => void;
}) {
  const ids = useId();
  const [checking, setChecking] = useState(false);
  const [working, setWorking] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  // What Check sign-in found when a subscription signed out under an API connection's sign-in.
  const [signedOut, setSignedOut] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const forget = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  // The question takes focus when it opens and gives it back to the button when it closes.
  useEffect(() => {
    if (forgetting) {
      asked.current = true;
      cancel.current?.focus();
    } else if (asked.current) {
      asked.current = false;
      forget.current?.focus();
    }
  }, [forgetting]);
  useEffect(() => {
    if (focusNew) first.current?.focus();
  }, [focusNew]);
  const second = isSecondAccount(connection);
  const name = connectionName(connection);
  const actions = accountActions(connection, line !== null);
  const mismatch =
    connection.observedMode !== null && connection.observedMode !== connection.billingMode;
  const disconnected = connection.readiness === 'disconnected';
  const shown = accountUsage(usage);
  const credit = usage
    ? creditText(
        {
          remaining: usage.windows,
          credits: usage.credits,
          creditSpending: connection.creditSpending ?? false,
        },
        null,
      )
    : null;
  const status = [
    connection.observedMode ? observedModeText(connection.observedMode) : 'Not signed in',
    readinessText[connection.readiness],
  ].join(' · ');

  async function check() {
    setChecking(true);
    setNote(null);
    setSignedOut(null);
    try {
      const answer = await proveConnection(source, connection.connectionId);
      if (answer.reason === SUBSCRIPTION_SIGNED_OUT && answer.next) setSignedOut(answer.next);
      if (answer.outcome === 'applied' || answer.outcome === 'already-applied')
        setNote({
          text: `Ready. The client reports ${second ? CONNECTION_COPY.subscriptionLabel : CONNECTION_COPY.apiLabel}.`,
          failed: false,
        });
      // A mode mismatch shows on the row from the record, so only another answer needs words.
      else if (answer.reason !== 'mode-mismatch' && answer.reason !== SUBSCRIPTION_SIGNED_OUT)
        setNote({
          text: answer.next ?? answer.reason ?? 'The sign-in could not be checked.',
          untilReady: actions.signIn && answer.reason === 'signed-out',
          failed: true,
        });
    } catch (failure) {
      setNote(failed(failure, 'The sign-in could not be checked.'));
    } finally {
      setChecking(false);
      connectionsChanged();
    }
  }
  async function signIn() {
    setWorking(true);
    setNote(null);
    setSignedOut(null);
    try {
      const answer = await signInConnection(source, connection.connectionId);
      if (answer.outcome !== 'applied' && answer.outcome !== 'already-applied') {
        setNote({
          text: answer.next ?? answer.reason ?? 'The sign-in did not start.',
          failed: true,
        });
        return;
      }
      const opened = await openAccountSignIn(answer.next, window.crewkite?.openLink);
      setNote({
        text: opened
          ? 'Finish signing in through your browser, then choose Check sign-in.'
          : line
            ? 'The browser did not open. Choose Sign in from Terminal.'
            : 'The browser did not open. Try Sign in again.',
        failed: !opened,
        untilReady: true,
      });
    } catch (failure) {
      setNote(failed(failure, 'The sign-in did not start.'));
    } finally {
      setWorking(false);
      connectionsChanged();
    }
  }
  async function change(step: () => Promise<unknown>, done: string | null, gone = false) {
    setWorking(true);
    setNote(null);
    try {
      await step();
      if (done) setNote({ text: done, failed: false });
      if (gone) onGone();
    } catch (failure) {
      setNote(failed(failure, 'The change was not saved.'));
    } finally {
      setWorking(false);
      setForgetting(false);
      connectionsChanged();
    }
  }

  return (
    <li
      id={second ? `st-account-${connection.family}-2` : undefined}
      className="st-connection"
      aria-labelledby={`${ids}-name`}
    >
      <div className="st-row">
        <div className="st-field">
          <span className="st-name st-account-name">
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user reads the cut text from the title */}
            <span className="st-truncate" id={`${ids}-name`} title={name} tabIndex={0}>
              {second ? name : (connection.label ?? name)}
            </span>
            {second && (
              <span className="st-pill" title={CONNECTION_COPY.previewDetail}>
                {CONNECTION_COPY.preview}
              </span>
            )}
          </span>
          <small className="st-hint">
            {second && connection.identity && (
              <bdi className="st-identity">{connection.identity}</bdi>
            )}
            {status}
          </small>
        </div>
        {forgetting ? (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame around two buttons
          <div className="st-controls" role="group" aria-labelledby={`${ids}-forget`}>
            <span className="st-hint" id={`${ids}-forget`}>
              {second
                ? `${actions.forget} ${name}? Threads and roles set to it go back to the first account, and its own profile is signed out.`
                : `Forget ${name}? Threads and roles set to use it go back to the subscription, and its own profile is signed out.`}
            </span>
            <button
              type="button"
              className="button stop"
              disabled={working}
              onClick={() =>
                void change(() => forgetConnection(source, connection.connectionId), null, true)
              }
            >
              {second ? 'Sign out account' : 'Forget connection'}
            </button>
            <button
              ref={cancel}
              type="button"
              className="button secondary"
              disabled={working}
              onClick={() => setForgetting(false)}
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="st-controls">
            {actions.signIn && (
              <button
                ref={first}
                type="button"
                className="button primary"
                disabled={checking || working}
                aria-busy={working}
                onClick={() => void signIn()}
              >
                Sign in
              </button>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={checking || working}
              aria-busy={checking}
              onClick={() => void check()}
            >
              {checking ? 'Checking sign-in…' : 'Check sign-in'}
            </button>
            {actions.disconnect && (
              <button
                type="button"
                className="button secondary"
                disabled={checking || working || disconnected}
                onClick={() =>
                  void change(
                    () => disconnectConnection(source, connection.connectionId),
                    'Disconnected. Check sign-in connects it again.',
                  )
                }
              >
                Disconnect
              </button>
            )}
            <button
              ref={forget}
              type="button"
              className="button secondary"
              disabled={checking || working}
              onClick={() => setForgetting(true)}
            >
              {actions.forget}
            </button>
          </div>
        )}
      </div>
      {mismatch && <p className="st-error">{mismatchText(connection)}</p>}
      {actions.copyLine &&
        line &&
        (actions.signIn ? (
          <details className="st-hint">
            <summary>Sign in from Terminal</summary>
            <p>
              Use one sign-in method at a time. If you started a browser sign-in, let it finish or
              expire first.
            </p>
            <SignInLine line={line} family={connection.family} second={second} focus={false} />
          </details>
        ) : (
          <SignInLine line={line} family={connection.family} second={second} focus={focusNew} />
        ))}
      {second && connection.readiness === 'ready' && (
        <p className={shown.kind === 'capped' ? 'st-hint st-capped' : 'st-hint'} role="status">
          {usageText(shown)}
          {credit ? ` ${credit}.` : ''}
        </p>
      )}
      {second && (
        <CreditSwitch
          family={connection.family as ConnectionFamily}
          entry={undefined}
          workspace={workspace}
          connection={connection}
          offHint="Off. At its limit, a thread on this account hands work to another provider in its set."
        />
      )}
      {budget && (
        <BudgetField
          label="Monthly budget"
          hint="US dollars per calendar month. At the budget the next turn here is refused, and a running turn finishes."
          saved={budget.budget}
          state={budget}
          onSave={(usdMicros) => setApiBudget(source, connection.connectionId, usdMicros)}
        />
      )}
      {second && <RailChoice source={source} connection={connection} disabled={working} />}
      <RowSwitch
        label={CONNECTION_COPY.keepConnectedLabel}
        hint={CONNECTION_COPY.keepConnectedDetail}
        checked={connection.keepConnected}
        disabled={working}
        onChange={(next) =>
          void change(() => setKeepConnected(source, connection.connectionId, next), null)
        }
      />
      {checking && (
        <p className="st-hint" role="status">
          The client reads its sign-in. This can take 30 seconds.
        </p>
      )}
      {note && (!note.untilReady || connection.readiness !== 'ready') && (
        <p role="status" className={note.failed ? 'st-error' : 'st-hint'}>
          {note.text}
        </p>
      )}
      {signedOut && (
        <p role="alert" className="st-error">
          {signedOut}
        </p>
      )}
    </li>
  );
}

/** A budget as the field holds it: the amount with no dollar sign, which sits beside the field. */
const fieldDollars = (micros: number) => budgetDollars(micros).slice(1).replaceAll(',', '');

/**
 * A monthly budget in dollars that the keyboard sets, changes and clears. The line under the name
 * says what this month spent against it, amber from 80 percent and red at the limit. Empty is
 * no budget.
 */
function BudgetField({
  label,
  hint,
  saved,
  state,
  what = 'budget',
  onSave,
}: {
  label: string;
  hint: string;
  saved: number | null;
  state: ApiBudgetState;
  what?: 'budget' | 'cap';
  onSave: (usdMicros: number | null) => Promise<unknown>;
}) {
  const id = useId();
  const [text, setText] = useState(saved === null ? '' : fieldDollars(saved));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  useEffect(() => setText(saved === null ? '' : fieldDollars(saved)), [saved]);
  const typed = text.trim() === '' ? null : parseDollars(text);
  const invalid = text.trim() !== '' && typed === null;
  async function save(usdMicros: number | null) {
    setBusy(true);
    setNote(null);
    try {
      await onSave(usdMicros);
      setNote({
        text: usdMicros === null ? 'Cleared.' : `Saved ${budgetDollars(usdMicros)}.`,
        failed: false,
      });
    } catch (failure) {
      setNote(failed(failure, 'The budget was not saved.'));
    } finally {
      setBusy(false);
      connectionsChanged();
    }
  }
  return (
    <div className="st-row st-budget">
      <div className="st-field">
        <label className="st-name" htmlFor={`${id}-amount`}>
          {label}
        </label>
        <small className="st-hint" id={`${id}-hint`}>
          {hint}
        </small>
        <small
          className={
            state.tone === 'limit'
              ? 'st-hint st-over'
              : state.tone === 'warning'
                ? 'st-hint st-capped'
                : 'st-hint'
          }
          id={`${id}-line`}
        >
          {budgetLine(state, what)}
        </small>
      </div>
      <form
        className="st-controls"
        onSubmit={(event) => {
          event.preventDefault();
          if (typed !== null && typed !== saved) void save(typed);
        }}
      >
        <span className="st-money">
          <span aria-hidden="true">$</span>
          <input
            id={`${id}-amount`}
            inputMode="decimal"
            autoComplete="off"
            placeholder={what === 'cap' ? 'No cap' : 'No budget'}
            aria-describedby={`${id}-hint ${id}-line${invalid ? ` ${id}-invalid` : ''}`}
            aria-invalid={invalid}
            value={text}
            disabled={busy}
            onChange={(event) => {
              setText(event.target.value);
              setNote(null);
            }}
          />
        </span>
        <button
          type="submit"
          className="button secondary"
          disabled={busy || typed === null || typed === saved}
        >
          Save
        </button>
        {saved !== null && (
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void save(null)}
          >
            Clear
          </button>
        )}
      </form>
      {invalid && (
        <p className="st-error st-budget-note" id={`${id}-invalid`}>
          Enter an amount above zero in dollars, such as 50 or 12.50.
        </p>
      )}
      {note && (
        <p
          role="status"
          className={note.failed ? 'st-error st-budget-note' : 'st-hint st-budget-note'}
        >
          {note.text}
        </p>
      )}
    </div>
  );
}

function RailChoice({
  source,
  connection,
  disabled = false,
  name = connectionName(connection),
}: {
  source: ThreadSource;
  connection: Connection;
  name?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  async function save(value: string) {
    setBusy(true);
    setFailure(null);
    try {
      await setShowOnRail(
        source,
        connection.connectionId,
        value === 'auto' ? null : value === 'prefer',
      );
      connectionsChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The rail choice could not be saved.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="st-rail-choice">
      <label htmlFor={id} className="st-hint">
        {CONNECTION_COPY.showOnRail}
      </label>
      <Select
        id={id}
        aria-label={`Show ${name} on rail`}
        disabled={disabled || busy}
        title="With more than two accounts, Auto favors running turns. Subscriptions win ties."
        value={
          connection.showOnRail === undefined ? 'auto' : connection.showOnRail ? 'prefer' : 'hide'
        }
        onChange={(event) => void save(event.target.value)}
      >
        <option value="auto">Auto</option>
        <option value="prefer">Prefer</option>
        <option value="hide">Hide</option>
      </Select>
      {failure && (
        <span role="status" className="st-error">
          {failure}
        </span>
      )}
    </div>
  );
}

function ApiTotals({ read, source }: { read: ConnectionsRead; source?: ThreadSource }) {
  return read.connections.filter(isApiConnection).map((connection) => {
    const figure = apiFigure(apiBudgetState(read, connection.connectionId));
    const label = apiAccountLabel(connection, read);
    const name =
      label === CONNECTION_COPY.apiLabel
        ? familyName(connection.family)
        : `${familyName(connection.family)} · ${label}`;
    return (
      <div className="st-row st-api-total" key={connection.connectionId}>
        <div>
          <strong>{name}</strong>
          <p className="st-hint">{figure.long}</p>
          {source && <RailChoice source={source} connection={connection} name={name} />}
        </div>
        <span className="st-api-amount" data-tone={figure.tone}>
          {figure.forms[0]}
        </span>
      </div>
    );
  });
}

export function ApiSpendSummary({ read }: { read: ConnectionsRead | null }) {
  if (!read?.budgets || !read.connections.some(isApiConnection)) return null;
  const state = capBudgetState(read);
  return (
    <details className="st-api-summary">
      <summary>
        API spend this month{' '}
        <span className="st-api-amount" data-tone={state.tone}>
          {apiFigure(state).forms[0]}
        </span>
      </summary>
      <ApiTotals read={read} />
    </details>
  );
}

/**
 * The one monthly cap over every API connection together, beside the API connections it covers.
 * It shows once an API connection exists. Spend on a connection forgotten this month still counts.
 */
export function ApiCapCard({ source, changed }: { source?: ThreadSource; changed: unknown }) {
  const ids = useId();
  const read = useConnections(source, changed);
  if (!source || !read?.connections.some(isApiConnection)) return null;
  const state = capBudgetState(read);
  const cap = state.budget;
  return (
    <section className="st-card" id="st-card-api-cap" aria-labelledby={`${ids}-title`}>
      <header className="st-card-head">
        <h2 id={`${ids}-title`}>API spend</h2>
        <span className="st-detail">{cap === null ? 'No cap' : `Cap ${budgetDollars(cap)}`}</span>
      </header>
      <div className="st-rows">
        <p className="st-hint">
          Each rail row has two places. When more accounts are connected, Auto favors running turns.
          Subscriptions win ties.
        </p>
        <ApiTotals read={read} source={source} />
        <BudgetField
          label="Monthly cap on all API connections"
          hint="US dollars per calendar month, across every API connection. Each connection's own budget still applies."
          saved={cap}
          state={state}
          what="cap"
          onSave={(usdMicros) => setApiBudgetCap(source, usdMicros)}
        />
      </div>
    </section>
  );
}

/** The sign-in line for the connection's own profile, with Copy. */
function SignInLine({
  line,
  family,
  second,
  focus,
}: {
  line: string;
  family: ChatFamily;
  second: boolean;
  focus: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus) button.current?.focus();
  }, [focus]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(line);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // The clipboard can be blocked. The line stays selectable.
    }
  }
  return (
    <div className="st-sign-in">
      {family === 'anthropic' && !second && <p className="st-error">{CONSOLE_CHOICE}</p>}
      <p className="st-hint">
        {family === 'openai' && !second ? OPENAI_SIGN_IN_STEP : SIGN_IN_STEP}
      </p>
      <div className="st-sign-in-line">
        <code>{line}</code>
        <button
          ref={button}
          type="button"
          className="button secondary"
          aria-label={copied ? 'Copied the sign-in line' : 'Copy the sign-in line'}
          onClick={() => void copy()}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

/**
 * Balance new threads across sets. Off, every new thread starts on set 1. Shown once a second
 * account exists, which is when the composer has a set chip. The choice stays in this window's
 * own storage with the other renderer preferences.
 */
export function BalanceSets({ source, changed }: { source: ThreadSource; changed: unknown }) {
  const read = useConnections(source, changed);
  const balance = useBalanceSets();
  if (!read?.connections.some(isSecondAccount)) return null;
  return (
    <div className="st-row">
      <RowSwitch
        label={CONNECTION_COPY.balanceSets}
        hint="Off, every new thread starts on set 1. On, the composer suggests the set with more room, and you can still choose a set yourself."
        checked={balance}
        disabled={false}
        onChange={(next) => writeBalanceSets(next)}
      />
    </div>
  );
}
