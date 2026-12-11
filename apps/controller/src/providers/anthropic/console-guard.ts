import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFile } from '@crewkite/client/node';
import { accountName } from '@crewkite/contracts';
import { logEvent } from '../../diagnostics/timing.ts';
import {
  anthropicApiLoginLine,
  ownedClaudeConfigDir,
  prepareClaudeConfigDir,
} from './native-discovery.ts';

// An API connection signs in through the client's Console flow in a folder CrewKite owns. The
// client has a second Console choice that needs no API key. Taking it ends every claude.ai
// sign-in on the computer, including the person's own. Two guards keep that from happening
// quietly: the folder's settings force the Console method before the line is shown, and Check
// sign-in reads each subscription route again and says so when one went signed out.

/** The code a Check sign-in answer carries when a subscription route signed out under it. */
export const SUBSCRIPTION_SIGNED_OUT = 'subscription-signed-out';

/** What an API connection says when its folder holds a subscription sign-in and no key. */
export const API_PROFILE_HAS_SUBSCRIPTION =
  'This folder is signed in to an Anthropic subscription and holds no API key, so it cannot bill as an API connection. Run the sign-in line again and choose "Create an API key".';

const SETTINGS_FILE = 'settings.json';

/**
 * Makes the connection's own settings file name the Console method, keeping every other key it
 * has. The folder is CrewKite's, under its state root, so the person's own client home is never
 * named here. A file that is not a plain JSON object is refused and left as it is, since writing
 * over it would drop whatever the person or the client put there.
 */
export function guardConsoleSignIn(environment: NodeJS.ProcessEnv, profileId: string): void {
  const source = { ...environment, CREWKITE_CLAUDE_PROFILE: profileId };
  prepareClaudeConfigDir(source);
  const folder = ownedClaudeConfigDir(source) as string;
  const path = join(folder, SETTINGS_FILE);
  let settings: Record<string, unknown> = {};
  try {
    if (!lstatSync(path).isFile()) throw new Error('The connection settings are not a plain file.');
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error('The connection settings are not a JSON object.');
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (settings.forceLoginMethod === 'console') return;
  replaceFile(path, `${JSON.stringify({ ...settings, forceLoginMethod: 'console' }, null, 2)}\n`);
}

/** The API sign-in line, after the folder's settings force the Console method. */
export function guardedApiLoginLine(environment: NodeJS.ProcessEnv, profileId: string): string {
  guardConsoleSignIn(environment, profileId);
  return anthropicApiLoginLine(environment, profileId);
}

export type SubscriptionRoute = {
  account: 1 | 2;
  /** Whether the route read as signed in before this Check sign-in. */
  wasReady: boolean;
  /** Reads the route again with the status read CrewKite already uses. */
  read: () => Promise<'signed-in' | 'signed-out' | 'unknown'>;
};

const STEPS = {
  1: 'run claude auth login in Terminal, choose your subscription account, then press Connect on the Anthropic card',
  2: 'run its sign-in line again from the Accounts list, then choose Check sign-in',
} as const;

/**
 * Reads each subscription route that was ready and says which of them signed out. Null when none
 * did, or when a read could not tell. No credential store is read: each route answers through the
 * client's own status. One line per signed-out route goes to the controller log, with the account
 * number and no name.
 */
export async function subscriptionsAfterApiSignIn(
  routes: readonly SubscriptionRoute[],
  log: (line: string) => void = logEvent,
): Promise<string | null> {
  const lost: SubscriptionRoute[] = [];
  for (const route of routes) {
    if (!route.wasReady) continue;
    if ((await route.read().catch(() => 'unknown' as const)) === 'signed-out') {
      lost.push(route);
      log(`anthropic subscription signed-out after api sign-in account=${route.account}`);
    }
  }
  if (!lost.length) return null;
  const names = lost.map(({ account }) => accountName('Anthropic', account)).join(' and ');
  const steps = lost.map(({ account }) => STEPS[account]).join('. Then ');
  return `${names} signed out while this API connection signed in. The client's keyless Console sign-in can end subscription sign-ins on this computer. To sign in again, ${steps}.`;
}
