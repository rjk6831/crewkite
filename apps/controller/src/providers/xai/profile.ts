import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { clientFileTrust } from '../client-versions.ts';
import { fileDigestSync } from '../file-digest.ts';
import type { XaiClientIdentity } from '../google/acp/client.ts';
import { type Host, platformGate } from '../platform.ts';

/** The only launch line. No flag here skips a permission prompt. */
export const XAI_LAUNCH_ARGS = ['agent', 'stdio', '--no-auto-update'] as const;

export const XAI_MISSING = 'Grok Build is not installed.';
export const XAI_SIGN_IN = 'Grok is not signed in.';
export const XAI_SIGN_IN_NEXT = 'Run `grok login` in a terminal, then Connect Grok.';
export const XAI_EXPIRED = 'Grok is not signed in. Tokens last 7 days.';
export const XAI_HOME = 'The native home is unavailable, so Grok cannot find its sign-in.';
export const XAI_UNTRUSTED = 'Grok Build is installed, but this copy is not one CrewKite can run.';
export const XAI_BUILDER =
  'The Grok client has no verified mode for asking before it edits. Run Connect Grok again.';

/** A recipe may name Grok only after the preview acknowledgment. Until then it is pending. */
export function xaiPreviewReady(acknowledged: boolean): 'terms-pending' | null {
  return acknowledged ? null : 'terms-pending';
}

const MAXIMUM_BYTES = 512 * 1024 * 1024;

/** Child environment before the ACP whitelist. HOME must be the real home. PATH may pass. */
export function xaiTurnEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!source.HOME || source.HOME !== userInfo().homedir) throw new Error(XAI_HOME);
  const result: NodeJS.ProcessEnv = { HOME: source.HOME };
  if (source.PATH !== undefined) result.PATH = source.PATH;
  return result;
}

/** Path, owner and digest. A shared-write file or a changed digest does not run. */
export function assertXaiIdentity(client: XaiClientIdentity): XaiClientIdentity {
  const path = realpathSync(client.executable);
  if (
    path !== client.executable ||
    clientFileTrust(
      lstatSync(path),
      MAXIMUM_BYTES,
      process.getuid?.(),
      lstatSync(dirname(path)),
    ) !== 'trusted' ||
    fileDigestSync(path) !== client.sha256
  )
    throw new Error('Managed executable changed.');
  return client;
}

export function xaiStatusLine(facts: {
  installed: boolean;
  version: string | null;
  platform: string;
}): string {
  if (!facts.installed) return XAI_MISSING;
  const where = facts.platform === 'darwin' ? 'on this Mac' : 'on this computer';
  const version = facts.version ? ` ${facts.version}` : '';
  return `Grok Build${version} is installed ${where}. Preview.`;
}

export type XaiResolution = {
  client: XaiClientIdentity | null;
  line: string;
};

function directoriesOf(environment: NodeJS.ProcessEnv, directories?: readonly string[]) {
  if (directories) return directories;
  return (environment.PATH ?? '').split(delimiter).filter(Boolean);
}

function versionOf(executable: string, environment: NodeJS.ProcessEnv): string | null {
  const ran = spawnSync(executable, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    env: environment,
  });
  const match = /(\d+\.\d+\.\d+)/.exec(ran.stdout ?? '');
  return match?.[1] ?? null;
}

/**
 * Find `grok` on PATH. The sign-in stays in the real home, the same way Google's client does.
 * CrewKite does not read that file.
 */
export function resolveXaiClient(
  environment: NodeJS.ProcessEnv = process.env,
  search: { directories?: readonly string[]; host?: Host } = {},
): XaiResolution {
  const host = search.host ?? process;
  const gate = platformGate('xai', host);
  if (!gate.allowed) return { client: null, line: gate.line };
  let turn: NodeJS.ProcessEnv;
  try {
    turn = xaiTurnEnvironment(environment);
  } catch (error) {
    return { client: null, line: error instanceof Error ? error.message : XAI_HOME };
  }
  let executable: string | null = null;
  for (const directory of directoriesOf(environment, search.directories)) {
    const candidate = join(directory, 'grok');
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
  if (!executable)
    return {
      client: null,
      line: xaiStatusLine({ installed: false, version: null, platform: host.platform }),
    };
  const stat = lstatSync(executable);
  if (
    clientFileTrust(stat, MAXIMUM_BYTES, process.getuid?.(), lstatSync(dirname(executable))) !==
    'trusted'
  )
    return { client: null, line: XAI_UNTRUSTED };
  const version = versionOf(executable, turn);
  return {
    client: { version: version ?? 'unknown', sha256: fileDigestSync(executable), executable },
    line: xaiStatusLine({ installed: true, version, platform: host.platform }),
  };
}
