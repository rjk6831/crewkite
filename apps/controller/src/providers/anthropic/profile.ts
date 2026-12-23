import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { AnthropicNativeProfileSchema } from '@crewkite/contracts';
import { z } from 'zod';
import { clientRecord, liveModelDefault } from '../client-record.ts';
import {
  CLIENT_VERSIONS,
  clientCopies,
  clientDirectories,
  clientHostGate,
  clientVersionStatus,
  type FoundClient,
  findClient,
  managedClientRoot,
} from '../client-versions.ts';
import {
  type ChatClientResolution,
  type NativeProfileResolution,
  writerUnavailableReason,
} from '../openai/profile.ts';
import { probeClient } from './client-probe.ts';
import { nativeAuthEnvironment, ownedClaudeConfigDir } from './native-discovery.ts';
import { liveModelIds } from './protocol.ts';

const descriptor = {
  id: 'anthropic-file-v1',
  family: 'anthropic',
  displayName: 'Anthropic single-file proposal',
  // The fallback label for a profile with no client. A found client names its own version.
  clientVersion: CLIENT_VERSIONS.anthropic.tested,
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  effectiveEffort: 'unknown',
  accountClass: 'unknown',
  serviceTier: 'unknown',
  billingBasis: 'requires-user-attestation',
  qualifiedAt: null,
  creditPolicies: ['ordinary'],
  maximumTaskMs: 300000,
  maximumFileBytes: 65536,
  maximumSubmissions: 1,
} as const;
const compactDescriptor = {
  ...descriptor,
  id: 'anthropic-file-compact-v1',
  displayName: 'Anthropic compact single-file proposal',
  model: 'claude-haiku-5-5',
} as const;
// The descriptor names a default model. The client's own list, read at connect, wins when it has
// a model of the same family, so a release that retires the default does not pin the writer to it.
function writerModel(fallback: string) {
  const initialize = clientRecord('anthropic')?.kept.initialize as
    | { models?: unknown[] }
    | undefined;
  return liveModelDefault(
    fallback,
    fallback.split('-')[1] ?? '',
    initialize?.models ? liveModelIds(initialize.models) : null,
  );
}

const subscriptionMetadata = z.strictObject({
  authMethod: z.literal('claude.ai'),
  status: z.literal('subscription-candidate'),
  // Stored records have no expired field, so it stays optional.
  expired: z.literal(false).optional(),
  billing: z.literal('unknown'),
  qualified: z.literal(false),
});
export function subscriptionAuth(metadata: unknown): boolean {
  return subscriptionMetadata.safeParse(metadata).success;
}

/**
 * The writer profiles run the copy chat runs, after the same self-test of its flags: the newest
 * copy on the device that passes, else CrewKite's own fetched copy (ADR 0072). The self-test
 * reads every flag the writer passes (PASSED_FLAGS). No digest or version of one build decides
 * it. The writers stay on macOS on Apple silicon until another computer has its own
 * qualification (ADR 0013).
 */
export function anthropicWriterProfile(
  chat: ChatClientResolution,
  selected: typeof descriptor | typeof compactDescriptor = descriptor,
  host: { platform: string; arch: string } = process,
): NativeProfileResolution {
  const unavailable = (
    reason: ReturnType<typeof AnthropicNativeProfileSchema.parse>['reason'],
  ) => ({
    facts: AnthropicNativeProfileSchema.parse({ ...selected, available: false, reason }),
  });
  if (host.platform !== 'darwin' || host.arch !== 'arm64')
    return unavailable('unsupported-platform');
  if (!chat.profile?.client) return unavailable(writerUnavailableReason(chat));
  return {
    ...chat.profile,
    facts: AnthropicNativeProfileSchema.parse({
      ...selected,
      model: writerModel(selected.model),
      clientVersion: chat.profile.client.version,
      available: true,
      reason: 'qualification-pending',
    }),
  };
}

/**
 * `search` names the folders, the computer and the account's home for a test. The controller
 * passes none of them.
 */
export function resolveAnthropicNativeProfile(
  environment = process.env,
  search: AnthropicSearch & { host?: { platform: string; arch: string } } = {},
): NativeProfileResolution {
  return anthropicWriterProfile(
    resolveAnthropicChatClient(environment, search),
    descriptor,
    search.host,
  );
}

export function resolveAnthropicCompactNativeProfile(
  environment = process.env,
  search: AnthropicSearch = {},
): NativeProfileResolution {
  return anthropicWriterProfile(resolveAnthropicChatClient(environment, search), compactDescriptor);
}

/** Where a test or a controller points the search. The controller on its own home passes none. */
type AnthropicSearch = {
  /** Search only these folders, with no desktop app copies. */
  directories?: string[];
  /** The account's own home, which HOME has to name. Tests name a temporary one. */
  accountHome?: string;
  /** The computer the platform gate asks about. Tests on a computer it refuses name another. */
  gateHost?: { platform: string; arch: string };
  /**
   * CrewKite's client folder, which lists its own copies and keeps a refused one. Null for a
   * controller that may not write it, such as the bench. By default the environment's folder,
   * or none when `directories` is given.
   */
  managed?: string | null;
};

/**
 * The chat path, the model read, the quota reader, the sign-in check and the writers take any
 * accepted build (ADR 0009, amendment of 2026-10-31, and ADR 0072). The facts carry the found
 * version.
 */
export function resolveAnthropicChatClient(
  environment = process.env,
  search: AnthropicSearch = {},
  /** The digests that already failed the probe in this resolution. */
  failed = new Set<string>(),
): ChatClientResolution {
  const { directories, accountHome } = search;
  const managed =
    search.managed !== undefined
      ? search.managed
      : directories
        ? null
        : managedClientRoot(environment);
  const gate =
    clientHostGate('anthropic', environment, search.gateHost, accountHome) ??
    (environment.CLAUDE_CONFIG_DIR !== undefined &&
    environment.CREWKITE_CLAUDE_PROFILE === undefined
      ? {
          reason: 'configuration-location-unsupported',
          detail:
            'Claude Code reads CLAUDE_CONFIG_DIR, which CrewKite does not support yet. Unset it, then restart CrewKite.',
        }
      : null);
  if (gate)
    return {
      status: clientVersionStatus('anthropic', { state: 'unavailable', detail: gate.detail }),
      reason: gate.reason,
    };
  const found = findClient('anthropic', {
    directories: directories ?? clientDirectories('anthropic', environment),
    // A caller that names its directories, such as a test, searches only those.
    copies: directories ? [] : clientCopies('anthropic', environment, process, managed),
    managed,
    home: environment.HOME as string,
    path: environment.PATH,
  });
  if (!found.client) return { status: found.status };
  // The refusal takes a failed copy out of the next search. If it comes back anyway, nothing
  // runs, so the retries end with the copies whatever the refusal records say.
  if (failed.has(found.client.sha256))
    return {
      status: clientVersionStatus('anthropic', {
        state: 'unavailable',
        detail: `Claude Code ${found.client.version} failed the flag check and could not be set aside. Check again on the Anthropic card.`,
      }),
    };
  // A changed build is probed once, before the first turn, and the card shows the result.
  const passed = probeClient({
    executable: found.client.executable,
    sha256: found.client.sha256,
    version: found.client.version,
    environment,
    managed,
  });
  // A copy that failed the probe is removed or refused for the run at least, so the next search
  // runs the copy before it.
  if (!passed)
    return resolveAnthropicChatClient(environment, search, failed.add(found.client.sha256));
  return anthropicClientResolution(found, environment, managed);
}

/** A found client that passed its self-test, as the profile chat or a writer launches. */
export function anthropicClientResolution(
  found: FoundClient,
  environment: NodeJS.ProcessEnv,
  managed?: string | null,
): ChatClientResolution {
  if (!found.client) return { status: found.status };
  // The status is read again for the probe line the self-test just wrote. The line keeps what
  // findClient said, such as a newer copy that failed a check beside the one that runs.
  return {
    status: {
      ...clientVersionStatus('anthropic', {
        state: 'version',
        path: found.client.executable,
        version: found.client.version,
        managed: managed ?? undefined,
      }),
      message: found.status.message,
      ...(found.status.copy ? { copy: found.status.copy } : {}),
    },
    profile: {
      facts: AnthropicNativeProfileSchema.parse({
        ...descriptor,
        clientVersion: found.client.version,
        available: true,
        reason: 'qualification-pending',
      }),
      client: found.client,
      environment: nativeAuthEnvironment(
        environment,
        process.platform === 'win32' ? tmpdir() : '/tmp',
      ),
      locationHash: createHash('sha256')
        .update(
          JSON.stringify({
            home: environment.HOME,
            configurationHome: ownedClaudeConfigDir(environment),
          }),
        )
        .digest('hex'),
    },
  };
}
