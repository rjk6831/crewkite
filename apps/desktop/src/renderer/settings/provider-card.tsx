import type {
  ChatCatalogRead,
  ChatFamily,
  ClientVersionStatus,
  Connection,
  WorkspaceState,
} from '@crewkite/contracts';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { familyName } from '../components.tsx';
import { focusSection } from '../palette/focus-section.ts';
import type { Workspace } from '../source.ts';
import { setCreditSpending } from '../thread/commands.ts';
import { FamilyMark } from '../thread/family-mark.tsx';
import { type UsageCard, UsageGauges } from '../usage-gauges.tsx';
import type { UsageGaugeCard } from '../usage-presentation.ts';
import { connectionsChanged } from './connection-reads.ts';
import '../thread/subagents.css';
import { Fact } from '../components.tsx';
import { Select } from '../select.tsx';
import { ClientRecord } from './client-status.tsx';
import { readFamilyDefaults, writeFamilyDefault } from './preferences.ts';
import type { ProviderActions } from './provider-actions.ts';
import type { ProviderEvidence } from './provider-evidence.ts';
import { CardActions } from './providers/card-actions-row.tsx';

export type CatalogEntry = ChatCatalogRead['families'][number];

/** What every family card receives. A card picks the parts it shows. */
export type CardProps = {
  header: WorkspaceState;
  workspace: Workspace;
  /** Null until the catalog has been read, or when it cannot be. */
  entry: CatalogEntry | undefined;
  now: number;
  actions: ProviderActions;
  scopes: readonly UsageGaugeCard[];
};

// The controller reports reasons as kebab-case codes. Show them as a sentence fragment.
const reasonText = (reason: string) => {
  const text = reason.replaceAll('-', ' ');
  return `${text[0].toUpperCase()}${text.slice(1)}`;
};

const modelLimit = 12;

// The rail's Connect link and the New thread list open a provider's card in Settings.
export function focusSettingsCard(family: ChatFamily | 'api-cap', account?: 1 | 2 | null) {
  focusSection(account === 2 ? `st-account-${family}-2` : `st-card-${family}`);
}

// The family's models and the default the person picks among them. A choice the provider no
// longer lists stays saved, and the catalog's default applies until the model is listed again.
function Models({ family, entry }: { family: ChatFamily; entry: CatalogEntry | undefined }) {
  const models = entry?.models ?? [];
  const selectId = useId();
  const hintId = useId();
  const [chosen, setChosen] = useState(() => readFamilyDefaults()[family] ?? '');
  const listed = models.some(({ model }) => model === chosen);
  const current = listed ? chosen : entry?.defaultModel;
  const fallback = models.find(({ model }) => model === entry?.defaultModel)?.label;
  return (
    <section className="st-block" aria-label="Models">
      <div className="st-subhead">
        <h3>Models</h3>
        {models.length > 0 && <span>{models.length} listed</span>}
      </div>
      {entry?.connected && models.length > 1 && (
        <div className="st-field">
          <label className="st-name" htmlFor={selectId}>
            Default model
          </label>
          <small className="st-hint" id={hintId}>
            A new thread on this provider starts on it, and so does work that moves here on its own
            after a limit. The rail and the picker show its allowance.
          </small>
          <div className="st-controls">
            <Select
              id={selectId}
              aria-describedby={hintId}
              value={listed ? chosen : ''}
              onChange={(event) => {
                setChosen(event.target.value);
                writeFamilyDefault(family, event.target.value || null);
              }}
            >
              <option value="">
                {fallback ? `Provider default (${fallback})` : 'Provider default'}
              </option>
              {models.map((model) => (
                <option key={model.model} value={model.model}>
                  {model.label}
                </option>
              ))}
            </Select>
          </div>
        </div>
      )}
      {models.length > 0 ? (
        <ul className="st-models">
          {models.slice(0, modelLimit).map((model) => (
            <li
              key={model.model}
              className={model.model === current ? 'is-default' : undefined}
              title={model.efforts.length > 1 ? `Effort: ${model.efforts.join(', ')}` : model.model}
            >
              {model.label}
              {model.model === current && <em>default</em>}
            </li>
          ))}
          {models.length > modelLimit && (
            <li className="st-more">+{models.length - modelLimit} more</li>
          )}
        </ul>
      ) : (
        <p className="st-note">
          {!entry
            ? 'The model list has not been read.'
            : entry.connected
              ? 'The provider listed no models.'
              : 'Models appear after this provider connects.'}
        </p>
      )}
    </section>
  );
}

export function Allowance({
  label,
  cards,
  now,
  none,
  credit = null,
}: {
  label: string;
  cards: readonly UsageCard[];
  now: number;
  none: string;
  /** What the rail bar says once the included allowance is used up. */
  credit?: string | null;
}) {
  return (
    <section className="st-block" aria-label={`${label} allowance`}>
      <div className="st-subhead">
        <h3>Allowance</h3>
      </div>
      {cards.length > 0 ? (
        <UsageGauges cards={cards} nowMs={now} label={`${label} usage`} />
      ) : (
        <p className="st-note">{none}</p>
      )}
      {credit && <p role="status">{credit}</p>}
    </section>
  );
}

const creditNotes = {
  openai:
    "Credits also need to be turned on in OpenAI's own settings. CrewKite can't override it there.",
  anthropic:
    "Extra usage also needs to be turned on in your Anthropic account settings. CrewKite can't override it there.",
  xai: 'CrewKite cannot read a Grok credit balance. A model off the included list may bill prepaid credit.',
};

/**
 * The Allow credit spending switch. The controller holds it, so the card shows what the catalog
 * says and changes it only through the command.
 */
export function CreditSwitch({
  family,
  entry,
  workspace,
  offHint,
  connection,
}: {
  family: 'openai' | 'anthropic' | 'xai';
  entry: CatalogEntry | undefined;
  workspace: Workspace;
  offHint?: string;
  /** A second account, whose switch is its own and never reaches the first sign-in. */
  connection?: Pick<Connection, 'connectionId' | 'creditSpending'>;
}) {
  const id = useId();
  const current = connection ? connection.creditSpending === true : entry?.creditSpending === true;
  const [allowed, setAllowed] = useState(current);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => setAllowed(current), [current]);
  const source = workspace.source;
  const live = workspace.connection === 'connected' && !workspace.preview;
  async function change(next: boolean) {
    if (!source) return;
    setSaving(true);
    setFailure(null);
    try {
      await setCreditSpending(source, family, next, connection?.connectionId);
      setAllowed(next);
      if (connection) connectionsChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The switch could not be saved.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="st-field">
      <label className="sa-switch" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={allowed}
          aria-checked={allowed}
          aria-describedby={`${id}-note`}
          disabled={!source || (!live && !connection) || saving}
          onChange={(event) => void change(event.target.checked)}
        />
        <span>Allow credit spending</span>
      </label>
      {allowed ? (
        <p id={`${id}-note`} className="st-credit-note">
          {creditNotes[family]}
        </p>
      ) : (
        <small id={`${id}-note`} className="st-hint">
          {offHint ??
            'When the included allowance runs out, CrewKite hands work to another provider.'}
        </small>
      )}
      {failure && <p role="status">{failure}</p>}
    </div>
  );
}

export function ProviderCard({
  family,
  entry,
  detail,
  reasonLine,
  main,
  side,
  client,
  cloud,
  evidence,
  badge,
  accounts,
}: {
  family: ChatFamily;
  entry: CatalogEntry | undefined;
  /** A short label beside the name, such as Preview. */
  badge?: string;
  /** One line under the name, such as the sign-in the client reports. */
  detail?: string;
  /** The line for the catalog's reason, for a card that words its own reasons. */
  reasonLine?: string;
  main: ReactNode;
  side: ReactNode;
  /** The installed client against its tested build. The catalog entry's own when left out. */
  client?: ClientVersionStatus;
  /** The shared actions of a cloud card. Local has none. */
  cloud?: { header: WorkspaceState; workspace: Workspace; modelNote?: string | null };
  /** Sign-in, model list, quota read and any blocker, each stated on its own. */
  evidence: ProviderEvidence;
  /** The provider's accounts under the two columns: a second account and API connections. */
  accounts?: ReactNode;
}) {
  const found = client ?? entry?.client;
  const titleId = useId();
  // A family this computer cannot run keeps its card, greyed, with the one line that says why.
  const unavailable = entry?.reason === 'unsupported-platform';
  return (
    <section
      id={`st-card-${family}`}
      className={unavailable ? 'st-card is-unavailable' : 'st-card'}
      aria-labelledby={titleId}
    >
      <header className="st-card-head">
        <FamilyMark family={family} />
        <h2 id={titleId}>{familyName(family)}</h2>
        {badge && <span className="st-pill">{badge}</span>}
        <span className={entry?.connected ? 'st-pill is-on' : 'st-pill'}>
          {!entry
            ? 'Unknown'
            : unavailable
              ? 'Not on this computer'
              : entry.connected
                ? 'Connected'
                : entry.reason === 'client-checking'
                  ? 'Checking'
                  : 'Not connected'}
        </span>
        <span className="st-detail">
          {entry && !entry.connected && entry.reason
            ? (reasonLine ?? reasonText(entry.reason))
            : detail}
        </span>
      </header>
      {!unavailable && evidence.blocker && (
        <p className="st-blocker" role="status">
          {evidence.blocker}
        </p>
      )}
      {!unavailable && (
        <div className="facts-grid compact">
          <Fact label="Sign-in" value={evidence.signIn} />
          <Fact label="Models" value={evidence.models} />
          <Fact label="Quota" value={evidence.usage} />
        </div>
      )}
      {!unavailable && found && (
        <div className={found.accepted ? 'st-client' : 'st-client is-refused'}>
          <p role="status">{found.message}</p>
          {cloud && family !== 'local' && family !== 'xai' && (
            <CardActions family={family} status={found} {...cloud} />
          )}
          <ClientRecord status={found} family={family} />
        </div>
      )}
      {!unavailable && (
        <div className="st-body">
          <div className="st-col">{main}</div>
          <div className="st-col">
            <Models family={family} entry={entry} />
            {side}
          </div>
        </div>
      )}
      {!unavailable && accounts}
    </section>
  );
}
