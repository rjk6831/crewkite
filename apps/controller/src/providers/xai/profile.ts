import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { neutralFolder, programFile } from '@crewkite/client/windows-host';
import type { XaiSetup } from '@crewkite/contracts';
import { z } from 'zod';
import { clientDirectories, clientPathTrust } from '../client-versions.ts';
import { fileDigestSync } from '../file-digest.ts';
import type { XaiClientIdentity } from '../google/acp/client.ts';
import { type AcpExecutableCheck, acpExecutableCheck } from '../google/acp/profile.ts';
import { type Host, platformGate } from '../platform.ts';

/**
 * The only launch line. No flag here skips a permission prompt. The person's own config.toml can
 * set the client to approve everything, which would answer in CrewKite's place, and it can hand a
 * turn to a shared process that started without this line. The mode and `--no-leader` close both.
 */
export const XAI_LAUNCH_ARGS = [
  '--permission-mode',
  'default',
  'agent',
  '--no-leader',
  'stdio',
] as const;

/**
 * Keeps the client's folder trust on, also when the person's config.toml turns it off. Without
 * it, a hook or a server that a turn writes into the scratch copy starts with the next turn, and
 * nobody is asked.
 */
export const XAI_LAUNCH_ENVIRONMENT = { GROK_FOLDER_TRUST: '1' } as const;

export const XAI_MISSING = 'Grok was not found on PATH or in ~/.grok/bin.';
export const XAI_SIGN_IN = 'Grok is not signed in.';

/**
 * grok 1.0.106 lists `grok.com` on initialize, signed in or not.
 * `cached_token` is only for an older handshake that still offers it.
 */
export function xaiAuthMethod(ids: readonly string[]): string | null {
  if (ids.includes('grok.com')) return 'grok.com';
  if (ids.includes('cached_token')) return 'cached_token';
  return null;
}

/** The sentence Connect shows. It names the step and the JSON-RPC error or the exit. */
export function xaiConnectFailure(input: {
  step: string;
  rpcCode?: number | null;
  rpcMessage?: string | null;
  exitCode?: number | null;
}): string {
  const rpc = input.rpcMessage
    ? `${input.rpcMessage}${input.rpcCode == null ? '' : ` (${input.rpcCode})`}`
    : input.rpcCode == null
      ? ''
      : `JSON-RPC ${input.rpcCode}`;
  const exit = input.exitCode == null ? '' : `Exit code ${input.exitCode}.`;
  const detail = [rpc, exit].filter(Boolean).join(' ');
  return `Grok sign-in check failed at ${input.step}: ${detail || 'the probe failed.'}`;
}
export const XAI_SIGN_IN_NEXT = 'Run `grok login` in a terminal, then Connect Grok.';
export const XAI_EXPIRED = 'Grok is not signed in. Tokens last 7 days.';
export const XAI_HOME = 'The native home is unavailable, so Grok cannot find its sign-in.';
export const XAI_UNTRUSTED = 'Grok Build is installed, but this copy is not one CrewKite can run.';

const MAXIMUM_BYTES = 512 * 1024 * 1024;

/** Child environment before the ACP whitelist. HOME must be the real home. PATH may pass. */
export function xaiTurnEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!source.HOME || source.HOME !== userInfo().homedir) throw new Error(XAI_HOME);
  const result: NodeJS.ProcessEnv = { HOME: source.HOME };
  if (source.PATH !== undefined) result.PATH = source.PATH;
  return result;
}

/** The shared executable check failed. The message names the check. */
export class XaiProofError extends Error {
  readonly check: AcpExecutableCheck | 'proof';
  constructor(check: AcpExecutableCheck | 'proof') {
    super(`Grok failed the ${check} check.`);
    this.check = check;
  }
}

/** Path, owner and digest, through the same check a managed executable uses. */
export function assertXaiIdentity(client: XaiClientIdentity): XaiClientIdentity {
  const check = acpExecutableCheck(client.executable, client.sha256, MAXIMUM_BYTES, false);
  if (check) throw new XaiProofError(check);
  return client;
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);

/** The artifact Connect stores for the copy that passed. A turn reads this digest, not a fresh hash. */
export const XaiProofBodySchema = z.strictObject({
  profileId: z.literal('xai-grok-v1'),
  version: z.string().min(1).max(64),
  sha256: hash,
  executable: z.string().min(1).max(4096),
});

export type XaiTurnDecision =
  | { action: 'missing' }
  | { action: 'run'; client: XaiClientIdentity }
  | { action: 'reprove'; client: XaiClientIdentity }
  | { action: 'refuse'; check: AcpExecutableCheck | 'proof' };

/**
 * Compare the grok on PATH with the digest of the copy that passed. A match runs that copy.
 * A different file is proved again: it may run only after the same checks pass. A failed check
 * is named and the file does not run.
 */
export function xaiTurnClient(
  saved: XaiClientIdentity | null,
  proved: boolean,
  environment: NodeJS.ProcessEnv = process.env,
  search: { directories?: readonly string[]; host?: Host } = {},
): XaiTurnDecision {
  if (!saved || !proved)
    return saved ? { action: 'refuse', check: 'proof' } : { action: 'missing' };
  const opened = openXai(environment, search);
  if (!opened.ok) return { action: 'missing' };
  if (!opened.executable) return { action: 'refuse', check: 'path' };
  let check: AcpExecutableCheck | null;
  try {
    check = acpExecutableCheck(opened.executable, saved.sha256, MAXIMUM_BYTES, false);
  } catch {
    return { action: 'refuse', check: 'path' };
  }
  if (check === null && opened.executable === saved.executable)
    return { action: 'run', client: saved };
  if (check && check !== 'digest') return { action: 'refuse', check };
  const sha256 = fileDigestSync(opened.executable, { reuse: false });
  const again = acpExecutableCheck(opened.executable, sha256, MAXIMUM_BYTES, false);
  if (again) return { action: 'refuse', check: again };
  return {
    action: 'reprove',
    client: {
      version: versionOf(opened.executable, opened.turn).version ?? saved.version,
      sha256,
      executable: opened.executable,
    },
  };
}

/**
 * The client a turn may launch. A changed binary is saved by `save` before it is returned, so
 * nothing runs on a digest that was not stored. A failed check throws and returns no client.
 */
export function resolveXaiLaunch(deps: {
  setup: XaiSetup;
  environment?: NodeJS.ProcessEnv;
  search?: { directories?: readonly string[]; host?: Host };
  proved: boolean;
  save: (client: XaiClientIdentity) => void;
}): XaiClientIdentity | null {
  const decision = xaiTurnClient(
    deps.setup.client,
    deps.proved && deps.setup.proofId !== null,
    deps.environment,
    deps.search,
  );
  if (decision.action === 'missing') return null;
  if (decision.action === 'refuse') throw new XaiProofError(decision.check);
  if (decision.action === 'reprove') deps.save(decision.client);
  return decision.client;
}

export function xaiStatusLine(facts: {
  installed: boolean;
  version: string | null;
  platform: string;
}): string {
  if (!facts.installed) return XAI_MISSING;
  const where = facts.platform === 'darwin' ? 'on this Mac' : 'on this computer';
  const version = facts.version ? ` ${facts.version}` : '';
  return `Grok Build${version} is installed ${where}.`;
}

export type XaiResolution = {
  client: XaiClientIdentity | null;
  line: string;
};

export type XaiSearch = {
  directories?: readonly string[];
  host?: Host;
  /** Tests name a temporary home. The app uses the account home. */
  accountHome?: string;
};

/**
 * PATH, then the official installer directory under the home, then the same extra
 * folders the other CLI profiles search. The home is the process home, never a fixed user.
 */
export function xaiSearchDirectories(
  environment: NodeJS.ProcessEnv,
  host: Host,
  directories?: readonly string[],
): readonly string[] {
  if (directories) return directories;
  const listed = clientDirectories('anthropic', environment, host);
  const grokBin = environment.HOME ? join(environment.HOME, '.grok', 'bin') : '';
  if (!grokBin || listed.includes(grokBin)) return listed;
  const pathCount = (environment.PATH ?? '')
    .split(delimiter)
    .filter((entry) => isAbsolute(entry)).length;
  return [...listed.slice(0, pathCount), grokBin, ...listed.slice(pathCount)];
}

function probeFailure(exitCode: number | null): string {
  const exit = exitCode === null ? 'timed out' : String(exitCode);
  return `Grok is installed, but the version probe failed with exit code ${exit}.`;
}

function runVersion(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): { version: string | null; exitCode: number | null } {
  const ran = spawnSync(executable, args, {
    encoding: 'utf8',
    timeout: 5000,
    env: environment,
    cwd: neutralFolder(),
  });
  const match = /(\d+\.\d+\.\d+)/.exec(`${ran.stdout ?? ''}\n${ran.stderr ?? ''}`);
  if (ran.error) return { version: match?.[1] ?? null, exitCode: null };
  return { version: match?.[1] ?? null, exitCode: ran.status };
}

/** `--version`, then `version` when that flag is rejected. A parsed version is enough. */
function versionOf(
  executable: string,
  environment: NodeJS.ProcessEnv,
): { version: string | null; exitCode: number | null } {
  const flagged = runVersion(executable, ['--version'], environment);
  if (flagged.version || flagged.exitCode === 0) return flagged;
  const plain = runVersion(executable, ['version'], environment);
  return plain.version ? plain : flagged;
}

type Opened =
  | { ok: false; line: string }
  | { ok: true; turn: NodeJS.ProcessEnv; host: Host; executable: string | null };

function openXai(environment: NodeJS.ProcessEnv, search: XaiSearch): Opened {
  const host = search.host ?? process;
  const gate = platformGate('xai', host);
  if (!gate.allowed) return { ok: false, line: gate.line };
  const accountHome = search.accountHome ?? userInfo().homedir;
  if (!environment.HOME || environment.HOME !== accountHome) return { ok: false, line: XAI_HOME };
  const directories = xaiSearchDirectories(environment, host, search.directories);
  const turn: NodeJS.ProcessEnv = {
    HOME: environment.HOME,
    PATH: directories.join(delimiter),
  };
  let executable: string | null = null;
  for (const directory of directories) {
    const candidate = join(directory, programFile('grok'));
    try {
      const real = realpathSync(candidate);
      if (lstatSync(real).isFile()) {
        executable = real;
        break;
      }
    } catch {
      // The next directory may hold it.
    }
  }
  return { ok: true, turn, host, executable };
}

/**
 * Find `grok` on PATH. The sign-in stays in the real home, the same way Google's client does.
 * CrewKite does not read that file. The digest here is of the file just found. A turn compares
 * it with the digest saved at Connect and does not treat this hash as that proof.
 */
export function resolveXaiClient(
  environment: NodeJS.ProcessEnv = process.env,
  search: XaiSearch = {},
): XaiResolution {
  const opened = openXai(environment, search);
  if (!opened.ok) return { client: null, line: opened.line };
  const { executable, turn, host } = opened;
  if (!executable)
    return {
      client: null,
      line: xaiStatusLine({ installed: false, version: null, platform: host.platform }),
    };
  if (clientPathTrust(executable, MAXIMUM_BYTES) !== 'trusted')
    return { client: null, line: XAI_UNTRUSTED };
  const probe = versionOf(executable, turn);
  if (!probe.version && probe.exitCode !== 0)
    return { client: null, line: probeFailure(probe.exitCode) };
  const version = probe.version;
  return {
    client: { version: version ?? 'unknown', sha256: fileDigestSync(executable), executable },
    line: xaiStatusLine({ installed: true, version, platform: host.platform }),
  };
}
