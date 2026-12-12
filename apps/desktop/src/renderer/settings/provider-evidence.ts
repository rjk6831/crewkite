import {
  type ChatCatalogEntry,
  type ChatFamily,
  GOOGLE_RECOVERY_HOLD_COPY,
  type GoogleMetadataRecovery,
  type WorkspaceState,
} from '@crewkite/contracts';
import { readAgo, stuckHolds } from '../usage-presentation.ts';

/**
 * What each provider card states as separate facts. A Ready setup, a model list, a quota read and
 * an operation that still holds the provider are different evidence with different ages, so the
 * card never folds one into another.
 */
export type ProviderEvidence = {
  signIn: string;
  models: string;
  usage: string;
  /** An operation that blocks new work on this provider, in the words the person acts on. */
  blocker: string | null;
};

function googleSignIn(header: Pick<WorkspaceState, 'googleAcpSetup'>) {
  const auth = header.googleAcpSetup?.auth.status;
  if (auth === 'authenticated') return 'Signed in';
  if (auth === 'required') return 'Sign-in needed';
  return 'Not confirmed';
}

function googleModels(count: number, header: Pick<WorkspaceState, 'googleAcpSetup'>, now: number) {
  const listed = `${count} listed`;
  const refresh = header.googleAcpSetup?.modelRefresh;
  if (!refresh) return listed;
  if (refresh.outcome === 'running') return `${listed}, refreshing`;
  if (refresh.outcome === 'refreshed')
    return `${listed}, ${readAgo(refresh.at, now)?.toLowerCase() ?? 'refreshed'}`;
  // A failed or unconfirmed refresh keeps the earlier list, and the card says so.
  const why = refresh.reason ? ` (${refresh.reason.replaceAll('-', ' ')})` : '';
  return refresh.outcome === 'failed'
    ? `${listed}. Last refresh failed${why}, earlier list kept`
    : `${listed}. Last refresh unconfirmed, earlier list kept`;
}

export { stuckHolds };

export function providerEvidence(
  family: ChatFamily,
  entry: ChatCatalogEntry | undefined,
  header: Pick<WorkspaceState, 'googleAcpSetup' | 'googleMetadataHolds'>,
  now: number,
): ProviderEvidence {
  const hold = family === 'google' ? stuckHolds(header)[0] : undefined;
  const blocker = hold ? GOOGLE_RECOVERY_HOLD_COPY[hold.reason] : null;
  if (!entry) return { signIn: 'Unknown', models: 'Not read yet', usage: 'Not read yet', blocker };
  const count = entry.models.length;
  const usage = readAgo(entry.readAt, now) ?? 'Not read yet';
  if (family === 'google') {
    return {
      signIn: googleSignIn(header),
      models: googleModels(count, header, now),
      usage,
      blocker,
    };
  }
  // The local runtime needs no account and reports no quota.
  if (family === 'local')
    return {
      signIn: entry.connected ? 'Connected' : 'Not connected',
      models: `${count} listed`,
      usage: 'None. Runs on this computer',
      blocker: null,
    };
  // The catalog marks a list the newest read failed to replace, so the card names its age.
  const kept = readAgo(entry.keptListAt, now)?.toLowerCase();
  return {
    signIn: entry.connected
      ? 'Connected on this device'
      : entry.reason === 'signed-out'
        ? 'Sign-in needed'
        : 'Not connected',
    models: kept
      ? `${count} listed, ${kept}. Last refresh failed, earlier list kept`
      : `${count} listed`,
    usage,
    blocker: null,
  };
}

export const operationName = {
  usage: 'Quota read',
  'acp-initialize': 'Client check',
  'acp-authenticate': 'Sign-in',
  'acp-discover': 'Model read',
} as const;

/** The line for one Recover result. Each held row keeps its own reason. */
export function recoveryLine(result: GoogleMetadataRecovery) {
  const settled = result.settled.length;
  if (result.outcome === 'clear') return 'Nothing was holding Google.';
  const released =
    settled === 0
      ? null
      : settled === 1
        ? 'Released one interrupted operation. Its result stays unknown.'
        : `Released ${settled} interrupted operations. Their results stay unknown.`;
  const held = result.held.map(
    (row) => `${operationName[row.operation]}: ${GOOGLE_RECOVERY_HOLD_COPY[row.reason]}`,
  );
  return [released, ...held].filter(Boolean).join(' ');
}

/**
 * The Client row of a cloud card. Chat, the quota read, the sign-in check and the writers run the
 * copy the controller found by version range, wherever it sits, and its status rides on the quota
 * reader (ADR 0072). The row reads that status, so it agrees with the status line above it. When
 * no copy passes, the coding line names the copy and the check it failed. A controller with fixed
 * profiles sends no status, and its profiles decide both.
 */
export function clientRow(
  header: Pick<WorkspaceState, 'nativeProfiles' | 'usageReaders'>,
  family: 'openai' | 'anthropic' | 'google',
): { ready: boolean; present: string; coding: string } {
  const profiles = header.nativeProfiles.filter((profile) => profile.family === family);
  const client = header.usageReaders.find((value) => value.family === family)?.client;
  const writer = profiles.some((profile) => profile.available);
  const reason = profiles[0]?.reason;
  const ready =
    family === 'anthropic'
      ? !!header.usageReaders.find((value) => value.family === family)?.available
      : family === 'openai' && client
        ? client.accepted
        : writer;
  return {
    ready,
    // A copy CrewKite fetched is named here too, so the row and the status line agree.
    present: !ready
      ? 'Supported client unavailable'
      : client?.copy?.place === 'crewkite' && client.version
        ? `CrewKite's own copy, ${client.version}`
        : 'Supported client present',
    // One short sentence. The status line above keeps the fix and the fetch action.
    coding: writer
      ? 'Yes'
      : `No. ${
          reason === 'unsupported-platform'
            ? WRITER_REASONS[reason]
            : (client?.summary ??
              (reason
                ? (WRITER_REASONS[reason] ?? 'The writer is not ready yet.')
                : 'CrewKite has no writer for this provider.'))
        }`,
  };
}

// Why a writer cannot run, for a profile whose client status says nothing more. Any other code
// reads as the writer not being ready.
const WRITER_REASONS: Partial<Record<WorkspaceState['nativeProfiles'][number]['reason'], string>> =
  {
    'not-configured': 'No writer is set up for this provider.',
    'unsupported-platform': 'The writers run on macOS on Apple silicon only.',
    'native-home-unavailable': 'CrewKite could not open its own client home.',
    'configuration-location-unsupported':
      "A setting points the client's configuration where CrewKite cannot use it.",
    'client-unavailable': 'The client was not found.',
    'client-build-mismatch': 'The writers do not run this build.',
    'provider-policy-restricted': 'CrewKite has not qualified this profile for use.',
  };
