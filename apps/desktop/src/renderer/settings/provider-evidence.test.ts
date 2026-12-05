import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ChatCatalogEntry,
  GOOGLE_RECOVERY_HOLD_COPY,
  type WorkspaceState,
} from '@crewkite/contracts';
import { clientRow, providerEvidence, recoveryLine } from './provider-evidence.ts';

const now = Date.parse('2026-11-18T12:00:00.000Z');
const entry = (change: Partial<ChatCatalogEntry> = {}): ChatCatalogEntry => ({
  family: 'google',
  connected: true,
  reason: null,
  models: [{ model: 'm1', label: 'M1', efforts: [], defaultEffort: 'medium' }],
  defaultModel: 'm1',
  remaining: [],
  readAt: '2026-11-18T11:50:00.000Z',
  accepts: null,
  ...change,
});
type Header = Pick<WorkspaceState, 'googleAcpSetup' | 'googleMetadataHolds'>;
const ready = (modelRefresh: NonNullable<Header['googleAcpSetup']>['modelRefresh']): Header => ({
  googleAcpSetup: {
    profileId: 'google-acp-v1',
    revision: 4,
    state: 'ready',
    operationId: null,
    proofId: `art_${'0'.repeat(26)}`,
    client: { version: '1.4.0', sha256: 'a'.repeat(64), signerTeamId: 'TEAM' },
    auth: { method: 'oauth-personal', status: 'authenticated' },
    reason: 'qualification-pending',
    googleTerms: null,
    modelRefresh,
  },
});
const commandId = `cmd_${'1'.repeat(26)}`;

test('each card states sign-in, models, quota age and a blocker as separate facts', () => {
  const cases: [
    string,
    Parameters<typeof providerEvidence>,
    Partial<ReturnType<typeof providerEvidence>>,
  ][] = [
    [
      'Ready Google with a held discover keeps its sign-in and names the hold',
      [
        'google',
        entry(),
        {
          ...ready(null),
          googleMetadataHolds: [{ commandId, operation: 'acp-discover', reason: 'owner-present' }],
        },
        now,
      ],
      {
        signIn: 'Signed in',
        usage: 'Read 10 min ago',
        blocker: GOOGLE_RECOVERY_HOLD_COPY['owner-present'],
      },
    ],
    [
      'a failed refresh keeps the earlier list and says why',
      [
        'google',
        entry(),
        ready({
          commandId,
          at: '2026-11-18T11:00:00.000Z',
          outcome: 'failed',
          reason: 'acp-setup-timeout',
          evidenceId: null,
        }),
        now,
      ],
      {
        models: '1 listed. Last refresh failed (acp setup timeout), earlier list kept',
        blocker: null,
      },
    ],
    [
      'a failed model read keeps the earlier list and the card says so',
      [
        'openai',
        entry({
          family: 'openai',
          models: Array.from({ length: 10 }, (_, index) => ({
            model: `m${index}`,
            label: `M${index}`,
            efforts: [],
            defaultEffort: 'medium' as const,
          })),
          keptListAt: '2026-11-18T09:00:00.000Z',
        }),
        { googleAcpSetup: null },
        now,
      ],
      { models: '10 listed, read 3 h ago. Last refresh failed, earlier list kept' },
    ],
    [
      'a running quota read is normal work and is not a blocker',
      [
        'google',
        entry(),
        {
          ...ready(null),
          googleMetadataHolds: [{ commandId, operation: 'usage', reason: 'runtime-active' }],
        },
        now,
      ],
      { blocker: null },
    ],
    [
      'a family with no catalog entry reads as unknown',
      ['openai', undefined, { googleAcpSetup: null }, now],
      { signIn: 'Unknown', models: 'Not read yet', usage: 'Not read yet' },
    ],
    [
      'Local reports no quota and takes sign-in from its connection',
      ['local', entry({ family: 'local', readAt: null }), { googleAcpSetup: null }, now],
      { signIn: 'Connected', usage: 'None. Runs on this computer' },
    ],
  ];
  for (const [claim, input, expected] of cases)
    assert.deepEqual(
      Object.fromEntries(
        Object.keys(expected).map((key) => [
          key,
          providerEvidence(...input)[key as keyof typeof expected],
        ]),
      ),
      expected,
      claim,
    );
  assert.equal(
    recoveryLine({
      kind: 'google-metadata-recovery',
      outcome: 'settled',
      settled: [
        { commandId, operation: 'usage' },
        { commandId: `cmd_${'3'.repeat(26)}`, operation: 'acp-discover' },
      ],
      held: [],
      swept: { removed: 0, failed: 0 },
    }),
    'Released 2 interrupted operations. Their results stay unknown.',
    'several released operations read in the plural',
  );
  assert.equal(
    recoveryLine({
      kind: 'google-metadata-recovery',
      outcome: 'held',
      settled: [{ commandId, operation: 'usage' }],
      held: [
        {
          commandId: `cmd_${'2'.repeat(26)}`,
          operation: 'acp-authenticate',
          reason: 'authentication-needs-person',
        },
      ],
      swept: { removed: 0, failed: 0 },
    }),
    `Released one interrupted operation. Its result stays unknown. Sign-in: ${GOOGLE_RECOVERY_HOLD_COPY['authentication-needs-person']}`,
    'a held row keeps its own reason beside what was released',
  );
});

test('the Client row and Coding setup ready follow the copy that runs, in one short line', () => {
  // What the controller sends from a fresh home. The writer profiles run the copy chat runs, so
  // they follow its status, and the coding line carries the status summary alone.
  const status = (
    accepted: boolean,
    patch: Partial<NonNullable<WorkspaceState['usageReaders'][number]['client']>> = {},
  ) => ({
    state: accepted ? ('newer' as const) : ('untrusted' as const),
    accepted,
    version: accepted ? '0.173.0-alpha.4.1' : null,
    tested: '0.163.0',
    minimum: '0.133.0',
    message: 'The full line with the fix and the fetch action.',
    ...patch,
  });
  const reader = (family: 'openai' | 'anthropic', client?: ReturnType<typeof status>) =>
    ({
      id: `${family}-usage-v1`,
      family,
      clientVersion: '0.173.0-alpha.4.1',
      available: client?.accepted ?? false,
      reason: client?.accepted ? 'available' : 'client-untrusted',
      ...(client ? { client } : {}),
      lastObservedAt: null,
    }) as WorkspaceState['usageReaders'][number];
  const writers = (family: 'openai' | 'anthropic', available: boolean, reason: string) =>
    [
      { id: `${family}-file-v1`, family, clientVersion: '0.173.0', available, reason },
    ] as unknown as WorkspaceState['nativeProfiles'];
  const summary = 'The client in the provider app failed the file check.';
  const fetched = {
    place: 'crewkite' as const,
    path: '/home/.crewkite/clients/openai/0.174.0/client',
    fetched: { version: '0.174.0', at: '2026-12-05T00:00:00.000Z' },
    notUsed: null,
  };
  const present = 'Supported client present';
  const cases: [string, Parameters<typeof clientRow>, ReturnType<typeof clientRow>][] = [
    [
      'OpenAI runs the newer app copy for chat and the writer',
      [
        {
          nativeProfiles: writers('openai', true, 'available'),
          usageReaders: [reader('openai', status(true))],
        },
        'openai',
      ],
      { ready: true, present, coding: 'Yes' },
    ],
    [
      'with no copy that passes, the coding line names the copy and the check alone',
      [
        {
          nativeProfiles: writers('openai', false, 'client-build-mismatch'),
          usageReaders: [reader('openai', status(false, { summary }))],
        },
        'openai',
      ],
      { ready: false, present: 'Supported client unavailable', coding: `No. ${summary}` },
    ],
    [
      'a build below the minimum runs chat and says why the writers wait',
      [
        {
          nativeProfiles: writers('openai', false, 'client-build-mismatch'),
          usageReaders: [
            reader(
              'openai',
              status(true, {
                state: 'older',
                version: '0.120.0',
                summary:
                  'The client 0.120.0 is older than 0.133.0, the oldest build the writers run.',
              }),
            ),
          ],
        },
        'openai',
      ],
      {
        ready: true,
        present,
        coding: 'No. The client 0.120.0 is older than 0.133.0, the oldest build the writers run.',
      },
    ],
    [
      'the fetched copy is named in the Client row',
      [
        {
          nativeProfiles: writers('openai', true, 'available'),
          usageReaders: [reader('openai', status(true, { version: '0.174.0', copy: fetched }))],
        },
        'openai',
      ],
      { ready: true, present: "CrewKite's own copy, 0.174.0", coding: 'Yes' },
    ],
    [
      'a controller with fixed profiles and no chat resolver reads the profiles',
      [
        { nativeProfiles: writers('openai', true, 'available'), usageReaders: [reader('openai')] },
        'openai',
      ],
      { ready: true, present, coding: 'Yes' },
    ],
    [
      'off macOS on Apple silicon the platform reason wins over a client summary',
      [
        {
          nativeProfiles: writers('anthropic', false, 'unsupported-platform'),
          usageReaders: [
            reader(
              'anthropic',
              status(true, {
                state: 'older',
                version: '2.1.0',
                summary:
                  'The client 2.1.0 is older than 2.1.100, the oldest build the writers run.',
              }),
            ),
          ],
        },
        'anthropic',
      ],
      { ready: true, present, coding: 'No. The writers run on macOS on Apple silicon only.' },
    ],
    [
      'a writer reason with no line of its own and no client summary still reads as a sentence',
      [
        {
          nativeProfiles: writers('anthropic', false, 'qualification-pending'),
          usageReaders: [reader('anthropic', status(true))],
        },
        'anthropic',
      ],
      { ready: true, present, coding: 'No. The writer is not ready yet.' },
    ],
  ];
  for (const [claim, input, expected] of cases)
    assert.deepEqual(clientRow(...input), expected, claim);
});
