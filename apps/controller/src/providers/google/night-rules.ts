import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { z } from 'zod';
import type { HeldAtNight } from '../../chat/away.ts';
import type { AcpClient } from './acp/profile.ts';
import { runsKnown } from './copy-files.ts';
import { DATA, every, SHARED, settingsIn, TAKES_FOLDER, takesFolder } from './own-rules.ts';

// While the person is away Google's client starts under rules of CrewKite's, as a turn that only
// reads can by day. It refuses its own shell and the web itself. It asks before it reads a file,
// writes one or calls a tool of a server, so CrewKite hears of each. Programs that start with a
// session stand in no rule. Where the person's own setup has one, Google takes no turns.

const DENIED = ['command', 'unsandboxed', 'read_url', 'execute_url', 'download_url'];
const ASKED = ['read_file', 'write_file', 'mcp'];
/** The person's own settings that stay: what they refuse, and what their models need. */
const kept = z.object({
  gcp: z.unknown(),
  modelProvider: z.unknown(),
  customModelsConfig: z.unknown(),
  permissions: z.object({ deny: z.array(z.string()).optional() }).optional(),
});

/**
 * Writes the rules of a night into `folder` and returns the option that has the client take them.
 * Throws when the person's own settings cannot be read.
 */
export function nightRules(home: string, folder: string): string[] {
  const own = ownSettings(home);
  const deny = [...(own.permissions?.deny ?? []), ...every(DENIED)];
  return settingsIn(folder, home, { ...own, permissions: { deny, ask: every(ASKED) } });
}

function ownSettings(home: string): Partial<z.output<typeof kept>> {
  let text: string;
  try {
    text = readFileSync(join(home, DATA, 'settings.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  return kept.partial().parse(JSON.parse(text.trim() || '{}'));
}

/** Folders of the client's own that a night turn may read, besides the copy. */
export const nightReads = (home: string, server: string | null, session: string) => [
  // The description of a tool of CrewKite's, which the client tells the model to read first.
  ...(server ? [join(home, DATA, 'mcp', server)] : []),
  // What the client put aside of this conversation, and the skills it ships with.
  join(home, DATA, 'brain', session),
  join(home, DATA, 'builtin'),
];

/** Whether `path` leads into one of `folders`, as the disk would follow it. */
export function leadsInto(folders: readonly string[], path: string): boolean {
  const real = (at: string) => {
    try {
      return realpathSync.native(at);
    } catch {
      return null;
    }
  };
  const target = real(path);
  return folders.some((folder) => {
    const at = real(folder);
    return !!target && !!at && target.startsWith(at + sep);
  });
}

const held = (why: string, next = 'Pick another provider for the night.'): HeldAtNight => ({
  message: `Google takes no turns while you are away. ${why}`,
  next,
});
const starts = (path: string) => held(`Its client runs what ${path} names without asking.`);
const names = (folder: string): string[] => {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
};

/**
 * Why the person's client cannot be held to the rules of a night, or null. `state` is CrewKite's own
 * folder. The copies lie in it, and the client also looks in every folder above a copy.
 */
export function heldGoogle(client: AcpClient, home: string, state: string): HeldAtNight | null {
  if (!takesFolder(client))
    return held(
      `CrewKite can hold its client to the rules of a night from version ${TAKES_FOLDER} on, and this one is ${client.version}.`,
      `Update Google's client, agy, or pick another provider for the night.`,
    );
  try {
    ownSettings(home);
    for (const folder of [SHARED, DATA]) {
      const at = join(home, folder);
      const plugins = names(join(at, 'plugins')).map((name) => join('plugins', name));
      // A list of plugins can name one anywhere.
      const found =
        names(at).find((name) => name === 'hooks.json' || name === 'plugins.json') ??
        plugins.find((name) => names(join(at, name)).includes('hooks.json'));
      if (found) return starts(join('~', folder, found));
    }
    for (let folder = realpathSync.native(state); ; folder = dirname(folder)) {
      const found = runsKnown(folder);
      if (found) return starts(join(folder, found));
      if (folder === dirname(folder)) return null;
    }
  } catch {
    return held('CrewKite could not read its own settings folders.');
  }
}

/** The client did something without the question its rules ask for. */
export const googleBroke = held(
  'Its client did not keep to the rules of CrewKite earlier in this time away.',
  'Go on when you are back, or pick another provider.',
);
