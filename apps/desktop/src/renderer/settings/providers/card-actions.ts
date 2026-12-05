import type { ClientVersionStatus, CommandResult } from '@crewkite/contracts';
import type { DesktopCommand } from '../../source.ts';

export type CardFamily = 'openai' | 'anthropic' | 'google';
/**
 * connect: the sign-in for a newer Google copy that waits for one, shown only then. fetch: the
 * fetch of CrewKite's own copy, shown when the controller names it because no copy passes.
 */
export type CardActionId = 'check' | 'models' | 'sign-out' | 'connect' | 'fetch';

/** The actions every cloud card offers, in the order the card shows them. */
export const CARD_ACTIONS: readonly { id: CardActionId; label: string; busy: string }[] = [
  { id: 'check', label: 'Check again', busy: 'Checking…' },
  { id: 'models', label: 'Refresh models', busy: 'Reading models…' },
  { id: 'sign-out', label: 'Sign out', busy: 'Signing out…' },
];

// A fetch runs in the background and can take minutes. The card reads again when it ends.
const fetching = {
  'client-fetch-started': 'A fetch of its own copy started. The card updates when it ends.',
  'client-fetch-running':
    'A fetch of its own copy is still running. The card updates when it ends.',
} as const;
const done = {
  check: (time: string) => `Checked at ${time}.`,
  fetch: (time: string) => `Checked at ${time}. No fetch started. The line above says why.`,
  models: (time: string) => `Models read at ${time}.`,
  connect: (time: string) => `Signed in at ${time}.`,
};
const refused = {
  check: 'The client could not be checked.',
  models: 'The model list could not be read. Refresh models to try again.',
  'sign-out': 'Sign out did not go through. Try again.',
  connect: 'The sign-in did not finish. Press Connect to try again.',
  fetch: 'The fetch did not start. Press Check again to try again.',
};
// OpenAI signs out of the home CrewKite owns. The other two end CrewKite's connection and leave
// the client signed in, so the line says that.
const signedOut = (family: CardFamily) =>
  family === 'openai'
    ? 'Signed out. Press Connect to connect again.'
    : 'Disconnected from CrewKite. The client stays signed in. Press Connect to use it again.';

/**
 * The line an action leaves behind. A refusal carries the controller's next step when it has one.
 * Check again and the fetch action say a fetch started only when the controller's reason says so.
 */
export function actionResult(
  id: CardActionId,
  family: CardFamily,
  outcome: { ok: boolean; next?: string; reason?: string },
  time: string,
): string {
  if (!outcome.ok) return outcome.next ?? refused[id];
  const started =
    outcome.reason === 'client-fetch-started' || outcome.reason === 'client-fetch-running'
      ? fetching[outcome.reason]
      : null;
  if ((id === 'check' || id === 'fetch') && started) return `${done.check(time)} ${started}`;
  return id === 'sign-out' ? signedOut(family) : done[id](time);
}

/**
 * The existing command that does each action for a family. Google reads its models through its
 * setup, which needs the setup revision and the proof it holds. Sign out for OpenAI ends the
 * client home CrewKite owns. For the other two it ends CrewKite's connection and nothing else.
 */
export function actionCommand(
  id: CardActionId,
  family: CardFamily,
  google: { revision: number; proofId: string },
): DesktopCommand {
  if (id === 'check') return { command: 'CheckProviderClient', payload: { family } };
  // The fetch action is Check again with the person's press on it, the only press that fetches
  // when no copy is on the device.
  if (id === 'fetch') return { command: 'CheckProviderClient', payload: { family, fetch: true } };
  if (id === 'connect') return waitingSignInCommand(google);
  if (id === 'models')
    return family === 'google'
      ? {
          command: 'RefreshGoogleAcpModels',
          expectedRevision: google.revision,
          payload: { profileId: 'google-acp-v1', proofId: google.proofId, consent: 'explicit' },
        }
      : { command: 'RefreshChatModels', expectedRevision: 0, payload: { family } };
  return family === 'openai'
    ? { command: 'SignOutOpenAi', expectedRevision: 0, payload: {} }
    : { command: 'SignOutProvider', expectedRevision: 0, payload: { family } };
}

/**
 * Refresh models on Google carries the setup revision and proof the card last read. A background
 * model read moves both, and the controller answers a press sent with the old pair with the
 * current setup. The press goes out once more on that setup. The card shows whatever the second
 * answer is. Connect goes out once: on a moved setup it could start a sign-in for another copy.
 */
export async function sendCardAction(
  send: (command: DesktopCommand) => Promise<CommandResult>,
  id: CardActionId,
  family: CardFamily,
  google: { revision: number; proofId: string },
): Promise<CommandResult> {
  const first = await send(actionCommand(id, family, google));
  const setup =
    id === 'models' && first.outcome === 'stale-revision' && first.data?.kind === 'google-acp-setup'
      ? first.data.setup
      : null;
  if (!setup?.proofId) return first;
  return send(actionCommand(id, family, { revision: setup.revision, proofId: setup.proofId }));
}

const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

// The day is the person's own, as in the other times on the card. The English month names are fixed
// so the line reads the same on every machine.
const day = (iso: string) => {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
  }).formatToParts(at);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('day')} ${months[Number(part('month')) - 1]} ${part('year')}`;
};

/**
 * What the copy line adds to the status message above it. The message already names the version
 * and an app or CrewKite's own folder, so this says only where a search-path copy came from, when
 * CrewKite fetched the copy in use, and a build it does not use. The Google status is the chat
 * agent, and a Google build it does not use can be a copy on the device, whose reason names where
 * it sits. Null when there is nothing to add.
 */
export function clientCopyLine(family: CardFamily, status: ClientVersionStatus): string | null {
  const copy = status.copy;
  if (!status.accepted || !copy) return null;
  const lines: string[] = [];
  if (copy.place === 'search-path') lines.push('Runs from your search path.');
  else if (copy.place === 'crewkite') {
    const fetched = copy.fetched?.version === status.version ? day(copy.fetched.at) : null;
    lines.push(fetched ? `Fetched by CrewKite on ${fetched}.` : 'Kept by CrewKite.');
  }
  if (copy.notUsed) {
    const reason = copy.notUsed.reason.replace(/\.?$/, '.');
    lines.push(
      family === 'google'
        ? `CrewKite does not use ${copy.notUsed.version}. ${reason}`
        : `CrewKite fetched ${copy.notUsed.version} and does not use it. ${reason}`,
    );
  }
  return lines.length ? lines.join(' ') : null;
}

/**
 * The sign-in for a newer Google copy that waits for one. It is the setup's own sign-in command,
 * sent from Ready: the controller runs it against the waiting copy and keeps the copy in use
 * until the new one passes.
 */
export function waitingSignInCommand(google: {
  revision: number;
  proofId: string;
}): DesktopCommand {
  return {
    command: 'AuthenticateGoogleAcp',
    expectedRevision: google.revision,
    payload: {
      profileId: 'google-acp-v1',
      proofId: google.proofId,
      method: 'oauth-personal',
      consent: 'explicit',
    },
  };
}
