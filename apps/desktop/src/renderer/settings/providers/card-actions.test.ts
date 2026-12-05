import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClientVersionStatus, CommandResult, WorkspaceState } from '@crewkite/contracts';
import type { DesktopCommand } from '../../source.ts';
import { actionCommand, actionResult, clientCopyLine, sendCardAction } from './card-actions.ts';

// The card prints the fetch date in the machine's zone. The file runs in Bangkok, seven hours
// ahead of UTC, so a date that comes from the UTC text and one that is local differ in one row.
process.env.TZ = 'Asia/Bangkok';

const families = ['openai', 'anthropic', 'google'] as const;
const google = { revision: 4, proofId: 'proof-1' };

test('each family sends its own command for every card action', () => {
  const sent = (id: 'check' | 'models' | 'sign-out') =>
    families.map((family) => actionCommand(id, family, google));
  assert.deepEqual(
    sent('check').map((command) => command.command),
    Array(3).fill('CheckProviderClient'),
  );
  assert.deepEqual(
    sent('models').map((command) => command.command),
    ['RefreshChatModels', 'RefreshChatModels', 'RefreshGoogleAcpModels'],
  );
  // The Google read is gated on the setup revision and the proof it holds.
  assert.deepEqual(sent('models')[2], {
    command: 'RefreshGoogleAcpModels',
    expectedRevision: 4,
    payload: { profileId: 'google-acp-v1', proofId: 'proof-1', consent: 'explicit' },
  });
  assert.deepEqual(
    sent('sign-out').map((command) => command.command),
    ['SignOutOpenAi', 'SignOutProvider', 'SignOutProvider'],
  );
  // The fetch action is Check again with the press on it, which also fetches with no copy.
  assert.deepEqual(actionCommand('fetch', 'openai', google), {
    command: 'CheckProviderClient',
    payload: { family: 'openai', fetch: true },
  });
});

test('Check again and the fetch action say a fetch started only when the controller started one', () => {
  const rows: [string, 'check' | 'fetch', string | undefined, string][] = [
    ['Check again with nothing to fetch', 'check', undefined, 'Checked at 9:41.'],
    [
      'Check again that started a fetch',
      'check',
      'client-fetch-started',
      'Checked at 9:41. A fetch of its own copy started. The card updates when it ends.',
    ],
    [
      'a fetch press that started nothing',
      'fetch',
      undefined,
      'Checked at 9:41. No fetch started. The line above says why.',
    ],
    [
      'a fetch press while one runs',
      'fetch',
      'client-fetch-running',
      'Checked at 9:41. A fetch of its own copy is still running. The card updates when it ends.',
    ],
  ];
  for (const [name, id, reason, line] of rows)
    assert.equal(actionResult(id, 'openai', { ok: true, reason }, '9:41'), line, name);
});

test('a Refresh models press sent on a Google setup a background read has moved past goes out again on the current setup, a second refusal is shown and Connect goes out once', async () => {
  const moved = { revision: 7, proofId: 'proof-2' };
  const stale: CommandResult = {
    outcome: 'stale-revision',
    revision: moved.revision,
    data: {
      kind: 'google-acp-setup',
      setup: {
        profileId: 'google-acp-v1',
        ...moved,
        state: 'ready',
        operationId: null,
        client: null,
        auth: { method: 'oauth-personal', status: 'authenticated' },
        reason: null,
        googleTerms: null,
        modelRefresh: null,
      } satisfies NonNullable<WorkspaceState['googleAcpSetup']>,
    },
  };
  const next = 'Press Recover on the Google card, then Refresh models.';
  const unread = 'The model list could not be read. Refresh models to try again.';
  // Connect on a moved setup could start a sign-in for a copy the person did not pick.
  const unsigned = 'The sign-in did not finish. Press Connect to try again.';
  const rows: [string, 'models' | 'connect', CommandResult[], number, string][] = [
    ['stale, then applied', 'models', [stale, { outcome: 'applied' }], 2, 'Models read at 9:41.'],
    [
      'stale, then blocked with a next step',
      'models',
      [stale, { outcome: 'blocked', next }],
      2,
      next,
    ],
    ['stale twice', 'models', [stale, stale], 2, unread],
    [
      'blocked first',
      'models',
      [{ outcome: 'blocked', reason: 'google-operation-active' }],
      1,
      unread,
    ],
    ['Connect, stale', 'connect', [stale, { outcome: 'applied' }], 1, unsigned],
  ];
  for (const [name, id, answers, sends, line] of rows) {
    const sent: DesktopCommand[] = [];
    const result = await sendCardAction(
      async (command) => {
        sent.push(command);
        return answers[sent.length - 1];
      },
      id,
      'google',
      google,
    );
    assert.equal(sent.length, sends, name);
    assert.deepEqual(sent[0], actionCommand(id, 'google', google), name);
    if (sends === 2) assert.deepEqual(sent[1], actionCommand(id, 'google', moved), name);
    const ok = result.outcome === 'applied';
    assert.equal(actionResult(id, 'google', { ok, next: result.next }, '9:41'), line, name);
  }
});

const status = (patch: Partial<ClientVersionStatus>): ClientVersionStatus => ({
  state: 'tested',
  accepted: true,
  version: '2.1.330',
  tested: '2.1.316',
  minimum: '2.1.259',
  message: 'Found.',
  ...patch,
});
const copy = (
  place: 'search-path' | 'provider-app' | 'crewkite',
  path: string,
  rest: Partial<NonNullable<ClientVersionStatus['copy']>> = {},
) => ({ place, path, fetched: null, notUsed: null, ...rest });

// The status message above the line already names the version and the app, so the line adds only
// the rest.
test('the client line adds only what the status message lacks', () => {
  const cases: [string, 'openai' | 'anthropic' | 'google', ClientVersionStatus, string | null][] = [
    [
      'provider app is named by the message',
      'openai',
      status({
        copy: copy('provider-app', '/Applications/ChatGPT.app/Contents/Resources/codex'),
      }),
      null,
    ],
    [
      'Claude support folder is named by the message',
      'anthropic',
      status({
        copy: copy(
          'provider-app',
          '/Users/a/Library/Application Support/Claude/claude-code/2.1/claude',
        ),
      }),
      null,
    ],
    [
      'search path',
      'openai',
      status({ copy: copy('search-path', '/usr/local/bin/codex') }),
      'Runs from your search path.',
    ],
    // The Google status is the chat agent in use.
    [
      'Google agent on the search path',
      'google',
      status({ copy: copy('search-path', '/usr/local/bin/agy') }),
      'Runs from your search path.',
    ],
    [
      'Google bundle in the home, with a newer copy waiting for its sign-in',
      'google',
      status({
        copy: copy('crewkite', '/h/providers/google-acp-v1/a/agy_acp_server.par', {
          notUsed: {
            version: '1.5.5',
            reason:
              'The copy in Example.app needs its own Google sign-in. Press Connect to sign in with it. Until then 1.4.0 runs.',
            signIn: true,
          },
        }),
      }),
      'Kept by CrewKite. CrewKite does not use 1.5.5. The copy in Example.app needs its own Google sign-in. Press Connect to sign in with it. Until then 1.4.0 runs.',
    ],
    [
      'Google agent CrewKite fetched',
      'google',
      status({
        version: '1.5.7',
        copy: copy('crewkite', '/s/clients/google/1.5.7/agy', {
          fetched: { version: '1.5.7', at: '2026-11-23T03:04:05.000Z' },
        }),
      }),
      'Fetched by CrewKite on 23 Nov 2026.',
    ],
    [
      'fetched copy in use',
      'anthropic',
      status({
        copy: copy('crewkite', '/s/clients/anthropic/2.1.330/claude', {
          fetched: { version: '2.1.330', at: '2026-11-21T03:04:05.000Z' },
        }),
      }),
      'Fetched by CrewKite on 21 Nov 2026.',
    ],
    // 17:30 UTC on 1 December is 00:30 on 2 December in Bangkok, so the date is the local one.
    [
      'fetch late in the UTC day reads as the next local date',
      'anthropic',
      status({
        copy: copy('crewkite', '/s/clients/anthropic/2.1.330/claude', {
          fetched: { version: '2.1.330', at: '2026-12-01T17:30:00.000Z' },
        }),
      }),
      'Fetched by CrewKite on 2 Dec 2026.',
    ],
    [
      'kept copy that is not the recorded fetch',
      'anthropic',
      status({
        copy: copy('crewkite', '/s/clients/anthropic/2.1.330/claude', {
          fetched: { version: '2.1.340', at: '2026-11-21T03:04:05.000Z' },
        }),
      }),
      'Kept by CrewKite.',
    ],
    [
      'fetched build that is not used',
      'anthropic',
      status({
        copy: copy('search-path', '/usr/local/bin/claude', {
          notUsed: { version: '2.1.340', reason: 'The checksum did not match' },
        }),
      }),
      'Runs from your search path. CrewKite fetched 2.1.340 and does not use it. The checksum did not match.',
    ],
    ['client not accepted', 'google', status({ accepted: false, version: null }), null],
  ];
  for (const [name, family, input, line] of cases)
    assert.equal(clientCopyLine(family, input), line, name);
});
