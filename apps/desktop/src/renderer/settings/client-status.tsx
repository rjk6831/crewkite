import type { ClientVersionStatus, WorkspaceState } from '@crewkite/contracts';
import { RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';
import { Fact } from '../components.tsx';
import { usageReadLine, type Workspace } from '../source.ts';
import { nativeUsageClients } from '../usage-presentation.ts';
import type { ProviderActions } from './provider-actions.ts';
import { clientRow } from './provider-evidence.ts';

type Family = 'openai' | 'anthropic' | 'google';

/** Google setup states that come before discovery ends. */
const googleSettling = new Set([
  'uninitialized',
  'initializing',
  'authentication-required',
  'authenticating',
  'discovery-required',
  'discovering',
  'stopping',
]);

export function clientFor(header: WorkspaceState, family: Family, now: number) {
  const client = nativeUsageClients(header).find((value) => value.family === family);
  const reader = client?.reader ?? null;
  const profiles = client?.profiles ?? [];
  // A read of any outcome starts a one-minute cooldown, so the button says when it opens again.
  const nextReadAt = reader?.lastAttemptAt ? Date.parse(reader.lastAttemptAt) + 60_000 : null;
  return {
    label: client?.label ?? family,
    profiles,
    reader,
    nextReadAt,
    cooldownSeconds:
      nextReadAt !== null && nextReadAt > now
        ? Math.max(1, Math.ceil((nextReadAt - now) / 1000))
        : 0,
    codingReady: profiles.some((profile) => profile.available),
    ...clientRow(header, family),
  };
}

export function ClientStatus({
  family,
  header,
  now,
  facts = true,
  children,
}: {
  family: Family;
  header: WorkspaceState;
  now: number;
  /** Google setup lists its coding readiness itself. */
  facts?: boolean;
  children: ReactNode;
}) {
  const { label, codingReady, present, coding } = clientFor(header, family, now);
  // While Google setup is still working, its client line would read as a failure. It shows once
  // discovery has ended.
  const googleState = header.googleAcpSetup?.state;
  const settling =
    family === 'google' &&
    !codingReady &&
    (!!header.googleAcpSetup?.operationId ||
      !!header.googleAcpInstall?.operationId ||
      (googleState !== undefined && googleSettling.has(googleState)));
  return (
    <section className="st-block" aria-label={`${label} client status`}>
      <div className="st-subhead">
        <h3>Client</h3>
        {!settling && <span>{present}</span>}
      </div>
      {/* Profile codes read as errors here. The diagnostics export keeps them for a bug report. */}
      {facts && (
        <div className="facts-grid compact">
          {/* The writers run the copy chat runs, so this follows the line above (ADR 0072). */}
          <Fact label="Coding setup ready" value={coding} />
        </div>
      )}
      {children}
    </section>
  );
}

/** Refresh for the families whose quota the controller reads without asking for trust first. */
export function QuotaRefresh({
  family,
  header,
  workspace,
  now,
  actions,
}: {
  family: 'openai' | 'google';
  header: WorkspaceState;
  workspace: Workspace;
  now: number;
  actions: ProviderActions;
}) {
  const { label, reader, cooldownSeconds } = clientFor(header, family, now);
  const connected = workspace.connection === 'connected' && !workspace.preview;
  const message = actions.messages[family];
  return (
    <>
      <div className="st-actions">
        <button
          type="button"
          className="button secondary"
          disabled={
            !connected ||
            actions.busy[family] ||
            !reader?.available ||
            reader.readState === 'intent' ||
            reader.readState === 'owned' ||
            cooldownSeconds > 0
          }
          onClick={() => void actions.observeUsage(family)}
        >
          <RefreshCw size={14} /> Refresh {label} quota
        </button>
      </div>
      {reader?.readState === 'quiescent' &&
        reader.readReason &&
        reader.readReason !== 'observed' && (
          <p className="st-note">{usageReadLine(reader.readReason)}</p>
        )}
      {cooldownSeconds > 0 && (
        <p className="st-note">Refresh available in {cooldownSeconds}s. Failed reads also count.</p>
      )}
      {message && <p role="status">{message}</p>}
    </>
  );
}

/**
 * What the build found reports about itself: the connect-time self-test and the capability list
 * from the client's own handshake. Both lines always show, so every client card reads the same; a
 * client that has not reported yet, or never lists capabilities, says so.
 */
export function ClientRecord({
  status,
  family,
}: {
  status: ClientVersionStatus;
  family: 'openai' | 'anthropic' | 'google' | 'local' | 'xai';
}) {
  // The local runtime is not a coding client; its card shows the record only when it reported one.
  if (family === 'local' && !status.probe && !status.capabilities?.length) return null;
  const probe = status.probe?.replace(/^Self-test of [^:]+:\s*/, '');
  // Grok's Connect is its self-test: initialize, sign-in and a new session, with no prompt. Its
  // setup record keeps the model list and no capability list, so one line says that.
  if (family === 'xai' && !probe && !status.capabilities?.length)
    return (
      <div className="facts-grid compact">
        <Fact
          label="Self-test"
          value="Connect checks the sign-in and opens a session without a prompt. Capabilities are not stored yet."
        />
      </div>
    );
  return (
    <div className="facts-grid compact">
      <Fact
        label="Self-test"
        value={
          probe
            ? probe.charAt(0).toUpperCase() + probe.slice(1)
            : 'Runs on the first turn after Connect'
        }
      />
      <Fact
        label="Capabilities"
        value={
          status.capabilities?.length
            ? status.capabilities.join(', ')
            : family === 'openai'
              ? 'Not reported by this client'
              : 'Not reported yet'
        }
      />
    </div>
  );
}
