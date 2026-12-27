import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { newerClientVersion } from '../client-versions.ts';
import { type AcpClient, isAcpBundle } from './acp/profile.ts';

// Google's agent follows the permission rules in the person's own Antigravity settings, also in a
// session CrewKite starts, and what a rule there allows runs with no question
// (https://antigravity.google/docs/ide/extensions/acp). In a turn that writes, that is the person's
// choice. A turn that only reads gets rules of CrewKite's own: Google puts deny before ask and ask
// before allow, also when they come from different files
// (https://antigravity.google/docs/permissions). CrewKite reads the person's files and never
// writes them.
export const DATA = join('.gemini', 'antigravity-cli');
export const SHARED = join('.gemini', 'config');
/** Rules of these kinds open something to read. A rule of any other kind counts. */
const READS = /^\s*read_(file|url)\(/;
/** Refused in a turn that only reads. A rule refuses without a question, and the turn goes on. */
const REFUSED = ['command', 'unsandboxed', 'execute_url'];
/** CrewKite answers these. The agent keeps its own notes with `write_file` and asks for the rest. */
const ASKED = ['write_file', 'mcp', 'download_url'];
/** The values of toolPermission that ask before a command. */
const ASKS: readonly unknown[] = [undefined, '', 'request-review', 'strict'];
/** The first `agy` seen to take a settings folder. The older `agy-acp-server` was not tried. */
export const TAKES_FOLDER = '1.6.4';

/**
 * What the launch line of a turn that only reads ends with. Nothing when the person's own files
 * leave every question in place. Otherwise the option that has the agent read its settings from
 * `folder`, which gets a copy of the person's with CrewKite's rules on top. The sign-in and the
 * conversations stay where they are. Null when this client takes no such folder.
 */
export function readingArgs(client: AcpClient, home: string, folder: string): string[] | null {
  const own = settingsAt(join(home, DATA, 'settings.json'));
  const shared = join(home, SHARED);
  if (![own, settingsAt(join(shared, 'config.json')), ...projects(shared)].some((at) => at.loose))
    return [];
  if (!takesFolder(client)) return null;
  const { toolPermission, permissions } = own.settings;
  const { allow, ask, deny } = (permissions ?? {}) as Record<string, unknown>;
  return settingsIn(folder, home, {
    ...own.settings,
    toolPermission: ASKS.includes(toolPermission) ? toolPermission : 'request-review',
    permissions: {
      allow: strings(allow).filter((rule) => READS.test(rule)),
      ask: [...strings(ask), ...every(ASKED)],
      deny: [...strings(deny), ...every(REFUSED)],
    },
  });
}

/** Whether this client reads its settings from a folder CrewKite names. */
export const takesFolder = (client: AcpClient) =>
  !isAcpBundle(client) &&
  client.args[0] === 'acp' &&
  !newerClientVersion(TAKES_FOLDER, client.version);

/** Puts `settings` in a new `folder` and returns the option that has the agent read them. */
export function settingsIn(folder: string, home: string, settings: object): string[] {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
  // The agent joins the value to its data folder, so an absolute path would land inside that one.
  return ['--cli_dir_name', relative(join(home, DATA), folder)];
}

/** The agent keeps a log in the folder it reads its settings from, so an open session shows there. */
export const tookRules = (folder: string) => readdirSync(folder).length > 1;

type Settings = {
  settings: Record<string, unknown>;
  /** The file may let the agent act with no question. One that cannot be read may. */
  loose: boolean;
};

function settingsAt(path: string): Settings {
  let loose = false;
  try {
    // The three files keep their rules under different names, so every `allow` list counts.
    const settings = JSON.parse(readFileSync(path, 'utf8').trim() || '{}', (key, value) => {
      if (key === 'allow' && Array.isArray(value))
        loose ||= value.some((rule) => !READS.test(String(rule)));
      if (key === 'toolPermission') loose ||= !ASKS.includes(value);
      return value;
    });
    if (settings && typeof settings === 'object') return { settings, loose };
  } catch (error) {
    if (absent(error)) return { settings: {}, loose: false };
  }
  return { settings: {}, loose: true };
}

/** The rules the person gave single projects. One of them covers a folder outside every project. */
function projects(shared: string): Settings[] {
  const folder = join(shared, 'projects');
  try {
    return readdirSync(folder)
      .filter((name) => name.endsWith('.json'))
      .map((name) => settingsAt(join(folder, name)));
  } catch (error) {
    return [{ settings: {}, loose: !absent(error) }];
  }
}

const absent = (error: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
export const every = (kinds: readonly string[]) => kinds.map((kind) => `${kind}(*)`);
export const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
