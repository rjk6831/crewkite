import { useId, useState } from 'react';
import { connectXaiPreview, setXaiPreview, signOutXaiPreview } from '../thread/commands.ts';
import { xaiUsageCards } from '../usage-presentation.ts';
import { Allowance, type CardProps, CreditSwitch, ProviderCard } from './provider-card.tsx';

const INCLUDED = 'With credit spending off, turns run on the models the Grok client lists.';

const SIGN_OUT =
  'Sign out disconnects CrewKite from Grok. It does not run `grok logout`, so the Grok client stays signed in.';

const PREVIEW = 'Grok Build is a preview. It is not qualified, and xAI has not named CrewKite.';

// No shared helper shortens a path in the renderer, so this card writes the home as ~.
const shortHome = (text: string) => text.replace(/(^|\s)\/(?:Users|home)\/[^/\s]+(?=\/)/g, '$1~');

export function XaiCard({ workspace, entry, now }: CardProps) {
  const id = useId();
  const source = workspace.source;
  const live = workspace.connection === 'connected' && !workspace.preview;
  const enabled = entry?.enabled === true;
  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const connected = entry?.connected === true;
  const client = entry?.client
    ? {
        ...entry.client,
        message: shortHome(entry.client.message),
        ...(entry.client.copy
          ? { copy: { ...entry.client.copy, path: shortHome(entry.client.copy.path) } }
          : {}),
      }
    : undefined;
  const acknowledged = entry?.reason !== 'terms-pending' && (enabled || entry?.connected === true);
  const usage = xaiUsageCards(entry);
  const reading = (usage[0]?.primary.length ?? 0) > 0;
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
    setChecked(null);
    try {
      await connectXaiPreview(source);
      // A connected card presses this as Check again: the same sign-in and model probe, no prompt.
      if (connected)
        setChecked(
          `Checked at ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`,
        );
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Connect Grok did not finish.');
    } finally {
      setConnecting(false);
    }
  }
  async function signOut() {
    if (!source) return;
    setConnecting(true);
    setFailure(null);
    setChecked(null);
    try {
      await signOutXaiPreview(source);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Sign out did not finish.');
    } finally {
      setConnecting(false);
    }
  }
  return (
    <ProviderCard
      family="xai"
      entry={entry}
      badge="Preview"
      client={client}
      evidence={{
        signIn: entry?.connected ? 'Signed in on this device' : 'Not signed in',
        models: INCLUDED,
        usage: reading
          ? 'Weekly plan use, read from the Grok client. Preview.'
          : 'Tokens and cost counted by CrewKite on each turn. Run /usage inside grok for the plan.',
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
              {connected
                ? connecting
                  ? 'Checking…'
                  : 'Check again'
                : connecting
                  ? 'Connecting…'
                  : 'Connect Grok'}
            </button>
            {connected && (
              <>
                {' '}
                <button
                  type="button"
                  className="button secondary"
                  disabled={!source || !live || connecting}
                  onClick={() => void signOut()}
                >
                  Sign out
                </button>
              </>
            )}
          </p>
          {connected && <small className="st-hint">{SIGN_OUT}</small>}
          {checked && (
            <p className="st-note" role="status">
              {checked}
            </p>
          )}
          <small className="st-hint">
            The Grok client checks the weekly balance on connect, after turns and every five minutes
            while idle, at most once a minute. This Preview uses an undocumented client method.
          </small>
          <CreditSwitch family="xai" entry={entry} workspace={workspace} offHint={INCLUDED} />
          {failure && <p role="status">{failure}</p>}
        </>
      }
      side={
        <Allowance
          label="Grok"
          cards={connected || reading ? usage : []}
          now={now}
          none="Connect Grok to count its usage."
        />
      }
    />
  );
}
