import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import type { HeldAtNight } from '../../chat/away.ts';
import { fileInScratch } from '../../chat/read-only-command.ts';
import { newerClientVersion } from '../client-versions.ts';

// While the person is away CrewKite starts Grok's client from a home of its own. The rules there
// refuse commands, the web, subagents and servers, and ask before every other step, so CrewKite
// hears of each. The client keeps to a refusal first, then to a question, then to a yes. It reads
// the person's sign-in from the file CrewKite names, which CrewKite never opens.

/** The oldest build this was tried with. */
const SINCE = '1.0.60';
const OWN = '.grok';
/** The conversations of a thread's nights. Everything else in the home is written anew. */
const KEPT = 'sessions';
const FILE = 'config.toml';
const NONE = ['skills', 'rules', 'agents', 'mcps', 'hooks', 'sessions'];
// `imported` leaves out the allow rules in Claude's files, and keeps the ones that ask or refuse.
// `backend_tools` is the search that xAI's own servers run, which no rule covers.
const RULES = `[ui]
permission_mode = "default"

[permission]
deny = ["Bash", "WebFetch", "WebSearch", "Agent", "MCPTool"]
ask = ["*"]

[claude_compat]
imported = true

[folder_trust]
enabled = true

[cli]
auto_update = false

[features]
backend_tools = false
telemetry = false

${['claude', 'cursor'].map((app) => `[compat.${app}]\n${NONE.map((name) => `${name} = false`).join('\n')}\n`).join('\n')}`;

export type NightHome = Readonly<{
  environment: Readonly<Record<string, string>>;
  /** Whether the client opened this home. It leaves files of its own there as it starts. */
  taken: () => boolean;
  /** Leaves only the conversations a later night can go on from. */
  close: () => void;
}>;

/**
 * Writes the home for one turn. A turn whose session goes on later shares one with the thread's
 * other nights. An underscore keeps the name apart from the copy's, which has none.
 */
export function nightHome(request: ChatTurnRequest, home: string): NightHome {
  const later = request.resumable !== false;
  const folder = later
    ? join(request.work.home, 'chat', request.taskId, 'grok_night')
    : join(request.work.directory, 'grok_night');
  const others = () => readdirSync(folder).filter((name) => name !== KEPT);
  const clear = () => {
    for (const name of others()) rmSync(join(folder, name), { recursive: true, force: true });
  };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  clear();
  writeFileSync(join(folder, FILE), RULES, { mode: 0o600 });
  return {
    environment: { GROK_HOME: folder, GROK_AUTH_PATH: join(home, OWN, 'auth.json') },
    taken: () => others().some((name) => name !== FILE),
    close: () => (later ? clear() : rmSync(folder, { recursive: true, force: true })),
  };
}

const held = (why: string, next = 'Pick another provider for the night.'): HeldAtNight => ({
  message: `Grok takes no turns while you are away. ${why}`,
  next,
});

/** Why the person's client cannot be held to the rules of a night, or null. */
export function heldGrok(version: string, home: string): HeldAtNight | null {
  if (version !== SINCE && !newerClientVersion(version, SINCE))
    return held(
      `CrewKite can hold its client to the rules of a night from version ${SINCE} on, and this one is ${version}.`,
      'Update Grok, then Connect it again, or pick another provider for the night.',
    );
  // What the person or their organization refuses there would not count in a home of CrewKite's.
  const own = (name: string) => join(home, OWN, name);
  const lost = (name: string) =>
    held(`~/${OWN}/${name} refuses some steps, and CrewKite cannot take that into the night yet.`);
  for (const name of ['requirements.toml', 'managed_config.toml'])
    if (existsSync(own(name))) return lost(name);
  try {
    // A line that is a comment does not count, and a rule in any form names what it does.
    if (/^(?![ \t]*#).*\bdeny\b/m.test(readFileSync(own(FILE), 'utf8'))) return lost(FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return lost(FILE);
  }
  return null;
}

/** The client did something without the question its rules ask for. */
export const grokBroke = held(
  'Its client did not keep to the rules of CrewKite earlier in this time away.',
  'Go on when you are back, or pick another provider.',
);

const named = z.object({
  rawInput: z.record(z.string(), z.unknown()).optional(),
  _meta: z.object({
    'x.ai/tool': z.object({ name: z.string(), namespace: z.literal('grok_build') }),
  }),
});
/** The client's own tools that only read, and the field that names what. */
const READS: Readonly<Record<string, string>> = {
  read_file: 'target_file',
  list_dir: 'target_directory',
  grep: 'path',
};

/**
 * Whether the client may take this step at night whatever the thread allows: a read in the copy or
 * of a file of this message, or its list of what it plans to do.
 */
export function nightStep(call: unknown, request: ChatTurnRequest): boolean {
  const { data } = named.safeParse(call);
  if (!data) return false;
  const tool = data._meta['x.ai/tool'].name;
  if (tool === 'todo_write') return true;
  if (!Object.hasOwn(READS, tool)) return false;
  const path = data.rawInput?.[READS[tool]] ?? null;
  // A search that names no folder goes through the one the session runs in, which is the copy.
  if (path === null) return tool === 'grep';
  return (
    typeof path === 'string' &&
    (fileInScratch(request.scratch.directory, path) ||
      (request.files ?? []).some((file) => file.path === path))
  );
}
