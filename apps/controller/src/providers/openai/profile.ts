import { createHash } from 'node:crypto';
import { type ClientVersionStatus, NativeProfileSchema } from '@crewkite/contracts';
import {
  CLIENT_VERSIONS,
  clientCopies,
  clientDirectories,
  clientHostGate,
  clientVersionStatus,
  type FoundClient,
  findClient,
  managedClientRoot,
  openAiNativeSibling,
} from '../client-versions.ts';
import { crewKiteCodexHome, nativeDiscoveryEnvironment } from './native-discovery.ts';

const descriptor = {
  id: 'openai-file-v1',
  family: 'openai',
  displayName: 'OpenAI single-file proposal',
  // The fallback label for a profile with no client. A found client names its own version.
  clientVersion: CLIENT_VERSIONS.openai.tested,
  model: 'gpt-6.1-sol',
  effort: 'low',
  accountClass: 'pro',
  serviceTier: 'default',
  qualifiedAt: '2026-10-16',
  creditPolicies: ['ordinary', 'existing-credits'],
  maximumTaskMs: 300000,
  maximumFileBytes: 65536,
  maximumSubmissions: 1,
} as const;
export type NativeProfileResolution = {
  facts: ReturnType<typeof NativeProfileSchema.parse>;
  client?: { executable: string; sha256: string; version: string };
  environment?: NodeJS.ProcessEnv;
  locationHash?: string;
};
export function unavailableNativeProfile(
  reason: Extract<
    NativeProfileResolution['facts'],
    { family: 'openai' }
  >['reason'] = 'not-configured',
) {
  return {
    facts: NativeProfileSchema.options[0].parse({ ...descriptor, available: false, reason }),
  };
}

export function unavailableRepositoryProfile(
  reason: Parameters<typeof unavailableNativeProfile>[0] = 'not-configured',
): NativeProfileResolution {
  return repositoryResolution(unavailableNativeProfile(reason));
}

/**
 * The writer profiles run the copy chat runs: the newest one on the device that passes the trust
 * checks, else CrewKite's own fetched copy (ADR 0072). No digest or version of one build decides
 * it. The writer reads its own settings back on every run, config/read, the requirements and the
 * thread's sandbox and approval policy, and any other answer ends the run before it submits. The
 * writers stay on macOS on Apple silicon until another computer has its own qualification
 * (ADR 0013).
 */
export function openAiWriterProfile(
  chat: ChatClientResolution,
  id: 'openai-file-v1' | 'openai-repository-v1',
  host: { platform: string; arch: string } = process,
): NativeProfileResolution {
  const unavailable =
    id === 'openai-file-v1' ? unavailableNativeProfile : unavailableRepositoryProfile;
  if (host.platform !== 'darwin' || host.arch !== 'arm64')
    return unavailable('unsupported-platform');
  // Chat runs a build below the minimum with a prompt before each command. A writer has no one to
  // ask, so it waits for an update.
  if (chat.status.state === 'older') return unavailable('client-build-mismatch');
  return chat.profile ?? unavailable(writerUnavailableReason(chat));
}

/**
 * `search` names the folders, the computer and the account's home for a test. The controller
 * passes only CrewKite's client folder, null on the bench.
 */
export function resolveNativeProfile(
  environment = process.env,
  search: {
    directories?: string[];
    host?: { platform: string; arch: string };
    accountHome?: string;
    gateHost?: { platform: string; arch: string };
    managed?: string | null;
  } = {},
): NativeProfileResolution {
  return openAiWriterProfile(
    resolveOpenAiChatClient(environment, {
      id: 'openai-file-v1',
      directories: search.directories,
      accountHome: search.accountHome,
      gateHost: search.gateHost,
      managed: search.managed,
    }),
    'openai-file-v1',
    search.host,
  );
}

/**
 * The writer profiles without the copies a writer refused this run, by digest: their thread
 * reported a sandbox or a permission profile CrewKite did not ask for. Chat keeps running such a
 * copy. The writers wait for Check again.
 */
export function withoutRefusedWriters(
  profiles: NativeProfileResolution[],
  refused: ReadonlyMap<string, string>,
): NativeProfileResolution[] {
  return profiles.map((profile) =>
    !profile.client || !refused.has(profile.client.sha256)
      ? profile
      : profile.facts.id === 'openai-file-v1'
        ? unavailableNativeProfile('client-build-mismatch')
        : profile.facts.id === 'openai-repository-v1'
          ? unavailableRepositoryProfile('client-build-mismatch')
          : profile,
  );
}

/** Repository work reuses the installation identity without inheriting file consent. */
export function resolveRepositoryProfile(
  environment = process.env,
  managed?: string | null,
): NativeProfileResolution {
  return openAiWriterProfile(
    resolveOpenAiChatClient(environment, { id: 'openai-repository-v1', managed }),
    'openai-repository-v1',
  );
}

/** The profile code for a client chat does not run. The card shows the status line itself. */
export function writerUnavailableReason(chat: ChatClientResolution) {
  return chat.status.state === 'missing'
    ? 'client-unavailable'
    : chat.reason === 'unsupported-platform' ||
        chat.reason === 'native-home-unavailable' ||
        chat.reason === 'configuration-location-unsupported'
      ? chat.reason
      : 'client-build-mismatch';
}

function repositoryResolution(resolved: NativeProfileResolution): NativeProfileResolution {
  const { maximumFileBytes: _fileLimit, ...common } = descriptor;
  const clientVersion =
    'clientVersion' in resolved.facts ? resolved.facts.clientVersion : descriptor.clientVersion;
  return {
    ...resolved,
    facts: NativeProfileSchema.parse({
      ...common,
      clientVersion,
      id: 'openai-repository-v1',
      displayName: 'OpenAI repository work',
      qualifiedAt: null,
      maximumTaskMs: 600000,
      maximumSourceFiles: 10000,
      maximumSourceBytes: 67108864,
      execution: { sandbox: 'workspace-write', approvalPolicy: 'never', networkAccess: false },
      available: resolved.facts.available,
      reason: resolved.facts.available ? 'qualification-pending' : resolved.facts.reason,
    }),
  };
}

/** What the chat path found: the client's state and, when it is accepted, a launchable profile. */
export type ChatClientResolution = {
  status: ClientVersionStatus;
  profile?: NativeProfileResolution;
  /** Why nothing was searched for, when the computer or its settings rule the client out. */
  reason?: string;
};

/** The quota reader's profile: the accepted chat client, or an unavailable one that says why. */
export function resolveOpenAiUsageClient(
  environment = process.env,
  options: { cachedOnly?: boolean; managed?: string | null } = {},
): NativeProfileResolution {
  const chat = resolveOpenAiChatClient(environment, {
    id: 'openai-file-v1',
    cachedOnly: options.cachedOnly,
    managed: options.managed,
  });
  return chat.profile ?? unavailableNativeProfile(writerUnavailableReason(chat));
}

/**
 * Chat, the quota reader and the writers take any accepted build (ADR 0009, amendment of
 * 2026-10-31, and ADR 0072). The facts keep the profile's shape with the found version, so a
 * stored model list or quota read from another build no longer matches.
 */
export function resolveOpenAiChatClient(
  environment = process.env,
  options: {
    id?: 'openai-file-v1' | 'openai-repository-v1';
    directories?: string[];
    /** Use only versions already read, for callers inside a database transaction. */
    cachedOnly?: boolean;
    /** The account's own home, which HOME has to name. Tests name a temporary one. */
    accountHome?: string;
    /** The computer the platform gate asks about. Tests on a computer it refuses name another. */
    gateHost?: { platform: string; arch: string };
    /**
     * CrewKite's client folder. Null keeps the search out of it, as the bench does. Left out, the
     * folder the environment names is read.
     */
    managed?: string | null;
  } = {},
): ChatClientResolution {
  // A CODEX_HOME the person set is left alone. Every Codex process CrewKite starts runs in
  // CrewKite's own home with its own sign-in.
  const gate = clientHostGate('openai', environment, options.gateHost, options.accountHome);
  if (gate)
    return {
      status: clientVersionStatus('openai', { state: 'unavailable', detail: gate.detail }),
      reason: gate.reason,
    };
  const managed =
    options.managed !== undefined
      ? options.managed
      : options.directories
        ? null
        : managedClientRoot(environment);
  const found = findClient('openai', {
    directories: options.directories ?? clientDirectories('openai', environment),
    // A caller that names its directories, such as a test, searches only those.
    copies: options.directories ? [] : clientCopies('openai', environment, process, managed),
    managed,
    home: environment.HOME as string,
    path: environment.PATH,
    siblings: openAiNativeSibling,
    cachedOnly: options.cachedOnly,
  });
  return openAiClientResolution(found, environment, options.id);
}

/** A found client as the profile chat or a writer launches, in the shape the id names. */
export function openAiClientResolution(
  found: FoundClient,
  environment: NodeJS.ProcessEnv,
  id?: 'openai-file-v1' | 'openai-repository-v1',
): ChatClientResolution {
  if (!found.client) return { status: found.status };
  const located = {
    client: found.client,
    environment: nativeDiscoveryEnvironment(environment),
    locationHash: createHash('sha256')
      .update(
        JSON.stringify({
          home: environment.HOME,
          configurationHome: crewKiteCodexHome(environment),
        }),
      )
      .digest('hex'),
  };
  // The qualification of 2026-10-16 ran on 0.163.0 alone. Any other build, a later tested one
  // included, runs on the checks each run makes, and its profile says so.
  const facts = {
    ...descriptor,
    clientVersion: found.client.version,
    qualifiedAt: found.client.version === '0.163.0' ? descriptor.qualifiedAt : null,
  };
  const profile: NativeProfileResolution =
    id === 'openai-file-v1'
      ? {
          ...located,
          facts: NativeProfileSchema.parse({ ...facts, available: true, reason: 'available' }),
        }
      : repositoryResolution({
          ...located,
          facts: NativeProfileSchema.parse({ ...facts, available: true, reason: 'available' }),
        });
  return { status: found.status, profile };
}
