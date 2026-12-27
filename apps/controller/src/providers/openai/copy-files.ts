import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { present } from '../client-files.ts';

// What the OpenAI client loads from `.codex` at the top of its folder once it trusts that folder.
const FOLDER = '.codex';
/** What it reads there without any trust, or only as text for the model. */
const TEXT = /^(skills|prompts|environments)(\/|$)|\.md$/i;
/** What CrewKite sets itself in every thread, or the client ignores in a project's own file. */
const SET_BY_CREWKITE =
  /^(model|model_provider|model_providers|model_reasoning_effort|sandbox_mode|approval_policy|approvals_reviewer|web_search|developer_instructions|notify|profile|profiles|projects)$/;

/**
 * What an allowed config.toml still sets while the person is away. Each shapes the reply or a
 * command inside the sandbox. Servers, rules and anything I do not know run outside it or could.
 */
const AWAY = [
  'model_verbosity',
  'model_reasoning_summary',
  'model_auto_compact_token_limit',
  'shell_environment_policy',
  'tool_output_token_limit',
];
export const awaySettings = (own: Record<string, unknown>) =>
  Object.fromEntries(AWAY.filter((key) => key in own).map((key) => [key, own[key]]));

/** The files there that count in a thread once the person allows them. Empty when none would. */
export function settingsIn(scratch: string): string[] {
  const root = realpathSync.native(scratch);
  const files = [...present(root, FOLDER, TEXT).keys()];
  if (files.length !== 1 || files[0] !== `${FOLDER}/config.toml`) return files;
  const place = join(root, files[0]);
  const state = lstatSync(place);
  const short = state.isFile() && state.size <= 65_536;
  return short && idle(readFileSync(place, 'utf8')) ? [] : files;
}

/**
 * Whether every setting in this config.toml is one CrewKite sets itself. This reads names and no
 * values. A line it does not follow counts as another setting, and then the person is asked.
 */
function idle(config: string): boolean {
  let within: string | null = null;
  for (const line of config.split('\n').map((text) => text.trim())) {
    if (!line || line.startsWith('#')) continue;
    const table = /^\[+\s*"?([\w-]+)/.exec(line)?.[1];
    if (table) within = table;
    const name = within ?? /^"?([\w-]+)"?\s*[.=]/.exec(line)?.[1] ?? '';
    if (!SET_BY_CREWKITE.test(name)) return false;
  }
  return true;
}
