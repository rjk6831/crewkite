// Which computers run which provider families (ADR 0013, amendment of 2026-10-31). macOS on Apple
// silicon is the reference platform. Linux x64 and arm64 run the OpenAI, Anthropic and Local
// families from source in the preview. Google is held on Linux. Windows is not supported.
// Every refusal is one sentence the person can act on.

export type PlatformFamily = 'openai' | 'anthropic' | 'google' | 'local' | 'xai';
export type Host = { platform: string; arch: string };
export type PlatformGate = { allowed: true } | { allowed: false; line: string };

const NAMES: Record<PlatformFamily, string> = {
  openai: 'Codex',
  anthropic: 'Claude Code',
  google: 'Antigravity CLI',
  local: 'Local',
  xai: 'Grok Build',
};

const LINUX_FAMILIES: ReadonlySet<PlatformFamily> = new Set([
  'openai',
  'anthropic',
  'local',
  'xai',
]);

const WINDOWS_TEST_FAMILIES: ReadonlySet<PlatformFamily> = new Set(['openai', 'anthropic']);

export function platformGate(family: PlatformFamily, host: Host = process): PlatformGate {
  if (host.platform === 'darwin' && host.arch === 'arm64') return { allowed: true };
  if (host.platform === 'linux' && (host.arch === 'x64' || host.arch === 'arm64'))
    return LINUX_FAMILIES.has(family)
      ? { allowed: true }
      : { allowed: false, line: 'Google is not available on Linux in this preview.' };
  // The private test build only. The released gate still refuses Windows.
  if (host.platform === 'win32' && host.arch === 'x64')
    return WINDOWS_TEST_FAMILIES.has(family)
      ? { allowed: true }
      : { allowed: false, line: `${NAMES[family]} is not part of this Windows test.` };
  if (host.platform === 'win32')
    return { allowed: false, line: 'CrewKite does not run on Windows.' };
  return {
    allowed: false,
    line:
      family === 'google'
        ? `${NAMES[family]} runs from CrewKite on macOS with Apple silicon only.`
        : `${NAMES[family]} runs from CrewKite on macOS with Apple silicon, or on Linux x64 or arm64 in this preview.`,
  };
}

export const LOCAL_TOKEN_NEEDS_MACOS =
  'Token entry needs the macOS keychain in this preview, so choose no authentication for a runtime on this device.';

/** The setup line on a computer that saved token mode but cannot take a token. */
export const LOCAL_TOKEN_SETUP_NOTICE =
  'Loopback works without a token. Token entry needs the macOS keychain in this preview.';

/** The setup line when a no-authentication connection met a runtime that asks for a token. */
export const LOCAL_SERVER_WANTS_TOKEN =
  'The server asks for a token, and this preview supports token entry only on macOS, so turn off authentication in the server or use a Mac.';

/** The setup line when a runtime asks for a token and this build has no token input helper. */
export const LOCAL_TOKEN_NEEDS_INPUT =
  'The runtime asks for a token, and this build of CrewKite cannot take one. Turn off Require Authentication in the Local app, or use the installed CrewKite app.';

/** The refusal for Local token mode, or null where the macOS input helper can run. */
export function localTokenRefusal(platform: string = process.platform): string | null {
  return platform === 'darwin' ? null : LOCAL_TOKEN_NEEDS_MACOS;
}
