import type {
  ChatCatalogRead,
  ClientVersionStatus,
  ProviderConnections,
  Snapshot,
} from '@crewkite/contracts';

// The OpenAI card on a fresh home, for the browser preview. client-none: no Codex on the Mac, so
// the card names the install step and offers the fetch beside it. client-app-copy: the only Codex
// sits inside the ChatGPT app, and chat and the writer run it. client-fetched: the fetch brought
// CrewKite's own copy, which is newer and runs, and the sign-in waits in the browser.
// client-signed-in: the same copy, signed in. client-untrusted: the app's copy is one other users
// can change, so nothing runs and the card offers the fetch. The lines are the ones the controller
// sends.

type Family = ChatCatalogRead['families'][number];
type Facts = Pick<Snapshot, 'usageReaders' | 'nativeProfiles'>;

const checked =
  'Checked with 0.163.0 on 2 Nov 2026; this build is newer than the last checked build.';

const app =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const fetchAction = "Fetch CrewKite's own Codex";

function status(state: string, now: string): ClientVersionStatus | null {
  const common = {
    state: 'newer' as const,
    accepted: true,
    tested: '0.163.0',
    minimum: '0.133.0',
    checkedOn: '2 Nov 2026',
  };
  if (state === 'client-none')
    return {
      ...common,
      state: 'missing',
      accepted: false,
      version: null,
      message: `Codex was not found on this computer. Install it with npm install -g @openai/codex@latest, or install the ChatGPT app, then press Check again. Or press ${fetchAction} to fetch the newest published build into CrewKite's own folder.`,
      summary: 'Codex was not found on this computer.',
      fetchAction,
    };
  if (state === 'client-untrusted')
    return {
      ...common,
      state: 'untrusted',
      accepted: false,
      version: null,
      message: `Codex in ChatGPT.app failed the file check: other users can change it, so CrewKite will not run it. Remove their write access with chmod go-w '${app}', then press Check again. Or press ${fetchAction}: it keeps a separate copy in CrewKite's folder and leaves this one alone.`,
      summary: 'Codex in ChatGPT.app failed the file check.',
      fetchAction,
    };
  if (state === 'client-app-copy')
    return {
      ...common,
      version: '0.173.0-alpha.4.1',
      message: `Codex 0.173.0-alpha.4.1 found in ChatGPT.app. ${checked}`,
      copy: {
        place: 'provider-app',
        path: app,
        fetched: null,
        notUsed: null,
      },
    };
  if (state === 'client-fetched' || state === 'client-signed-in')
    return {
      ...common,
      version: '0.174.0',
      message: `Codex 0.174.0 found in CrewKite's own folder. ${checked}`,
      copy: {
        place: 'crewkite',
        path: '/Users/you/.crewkite/clients/openai/0.174.0/bin/codex',
        fetched: { version: '0.174.0', at: now },
        notUsed: null,
      },
    };
  return null;
}

/** What a first-run state changes: the client status, the writer and the connection. */
export function firstRunFacts(
  state: string | null,
  facts: Facts,
  now: string,
): (Partial<Facts> & { providerConnections: ProviderConnections }) | null {
  const client = state ? status(state, now) : null;
  if (!state || !client) return null;
  return {
    usageReaders: facts.usageReaders.map((reader) =>
      reader.family === 'openai'
        ? {
            ...reader,
            clientVersion: client.version ?? reader.clientVersion,
            available: client.accepted,
            reason: client.accepted
              ? 'available'
              : client.state === 'missing'
                ? 'client-unavailable'
                : 'client-untrusted',
            client,
            readState: 'idle',
            readReason: null,
            lastObservedAt: null,
            lastAttemptAt: null,
          }
        : reader,
    ),
    // The writer profiles run the copy chat runs.
    nativeProfiles: facts.nativeProfiles.map((profile) =>
      profile.family !== 'openai'
        ? profile
        : client.accepted
          ? {
              ...profile,
              clientVersion: client.version,
              // Only the tested build carries the qualification date.
              qualifiedAt: null,
              available: true,
              reason: profile.id === 'openai-file-v1' ? 'available' : 'qualification-pending',
            }
          : {
              ...profile,
              available: false,
              reason: client.state === 'missing' ? 'client-unavailable' : 'client-build-mismatch',
            },
    ) as Facts['nativeProfiles'],
    providerConnections: {
      connectedOnce: state === 'client-signed-in' ? ['openai'] : [],
      openAiSignIn: { state: state === 'client-fetched' ? 'waiting' : 'idle', url: null },
    },
  };
}

/** The OpenAI catalog entry in a first-run state: it waits for Connect until the sign-in ends. */
export function firstRunCatalog(state: string | null, families: Family[], now: string): Family[] {
  const client = state ? status(state, now) : null;
  if (!client) return families;
  const connected = state === 'client-signed-in';
  return families.map((entry) =>
    entry.family === 'openai'
      ? {
          ...entry,
          client,
          connected,
          reason: connected
            ? null
            : client.accepted
              ? 'connect-required'
              : client.state === 'missing'
                ? 'client-unavailable'
                : 'client-untrusted',
          ...(connected ? {} : { models: [], defaultModel: null, needsConnect: true }),
        }
      : entry,
  );
}
