import { useId, useState } from 'react';
import { connectXaiPreview, setXaiPreview } from '../thread/commands.ts';
import { xaiUsageCards } from '../usage-presentation.ts';
import { Allowance, type CardProps, CreditSwitch, ProviderCard } from './provider-card.tsx';

const INCLUDED =
  'With credit spending off, turns run on Grok 4.7, Grok 4.6, Grok 4.5 and Composer 2.5.';

const PREVIEW =
  'Grok Build is a preview. It is not qualified, and an xAI terms review is still pending.';

export function XaiCard({ workspace, entry, now }: CardProps) {
  const id = useId();
  const source = workspace.source;
  const live = workspace.connection === 'connected' && !workspace.preview;
  const enabled = entry?.enabled === true;
  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const acknowledged = entry?.reason !== 'terms-pending' && (enabled || entry?.connected === true);
  const usage = xaiUsageCards(entry);
  async function enable(next: boolean) {
    if (!source) return;
    setSaving(true);
    setFailure(null);
    try {
      await setXaiPreview(source, next, next || acknowledged);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The switch could not be saved.');
    } finally {
      setSaving(false);
    }
  }
  async function connect() {
    if (!source) return;
    setConnecting(true);
    setFailure(null);
    try {
      await connectXaiPreview(source);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Connect Grok did not finish.');
    } finally {
      setConnecting(false);
    }
  }
  return (
    <ProviderCard
      family="xai"
      entry={entry}
      badge="Preview"
      evidence={{
        signIn: entry?.connected ? 'Signed in on this device' : 'Not signed in',
        models: INCLUDED,
        usage:
          usage.length > 0
            ? 'One weekly pool, read from the Grok client.'
            : 'Usage is not reported by this client',
        blocker: null,
      }}
      main={
        <>
          <p className="st-note">{PREVIEW}</p>
          <div className="st-field">
            <label className="sa-switch" htmlFor={id}>
              <input
                id={id}
                type="checkbox"
                role="switch"
                checked={enabled}
                aria-checked={enabled}
                disabled={!source || !live || saving}
                onChange={(event) => void enable(event.target.checked)}
              />
              <span>Enable Grok</span>
            </label>
            <small className="st-hint">
              CrewKite never handles the Grok credential. Sign in with `grok login` in a terminal,
              then Connect Grok.
            </small>
          </div>
          <p>
            <button
              type="button"
              className="button secondary"
              disabled={!source || !live || !enabled || connecting}
              onClick={() => void connect()}
            >
              {connecting ? 'Connecting…' : 'Connect Grok'}
            </button>
          </p>
          {entry?.client && <p className="st-note">{entry.client.message}</p>}
          <CreditSwitch family="xai" entry={entry} workspace={workspace} offHint={INCLUDED} />
          {failure && <p role="status">{failure}</p>}
        </>
      }
      side={
        <Allowance
          label="Grok"
          cards={usage}
          now={now}
          none="Usage is not reported by this client."
        />
      }
    />
  );
}
