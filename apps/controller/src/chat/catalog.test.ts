import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  AnthropicNativeProfileSchema,
  allowanceExhausted,
  LocalSetupSchema,
} from '@crewkite/contracts';
import { resolveAnthropicNativeProfile } from '../providers/anthropic/profile.ts';
import { LOCAL_TEXT_TYPES } from '../providers/local/chat.ts';
import { buildChatCatalog, type ChatCatalogInput } from './catalog.ts';

const text = [...LOCAL_TEXT_TYPES];
// Families connected in CrewKite, so these cases test what each client reports.
const everyFamily = ['openai', 'anthropic', 'google', 'local'] as const;
const observation = {
  version: 1,
  runtime: { connectorId: 'local-sdk-v1', version: 'fixture-version', build: 1 },
  observationHash: 'e'.repeat(64),
  models: [
    {
      selectionId: 'd'.repeat(64),
      identity: {
        modelKey: 'fixture-model',
        displayName: 'Fixture model',
        format: 'gguf',
        sizeBytes: 17,
        quantization: null,
        selectedVariant: null,
        metadataHash: 'c'.repeat(64),
      },
      instanceReference: 'fixture-instance',
      contextLength: 8192,
      state: 'loaded-eligible',
      reasons: [],
      qualification: 'unqualified',
    },
  ],
  residentLlms: 1,
  embeddingInstances: 0,
};
const localSetup = (loaded: boolean, vision?: boolean) =>
  LocalSetupSchema.parse({
    revision: 1,
    connectionRevision: 1,
    connectorId: 'local-sdk-v1',
    endpoint: 'ws://127.0.0.1:1234',
    setupHash: null,
    connectionHash: 'b'.repeat(64),
    secretConfigured: true,
    connected: true,
    operation: null,
    observation: loaded
      ? {
          ...observation,
          models: observation.models.map((model) => ({
            ...model,
            ...(vision === undefined ? {} : { vision }),
          })),
        }
      : null,
    selection: null,
    generation: 'idle',
    reason: null,
  });

test('the catalog reports the file types each client said it takes, and null before it said', () => {
  const none = { image: false, audio: false, embeddedContext: false };
  for (const [label, input, google, local] of [
    ['nothing observed yet', { local: localSetup(false) }, null, null],
    [
      'images only, and a Local model whose vision is unknown',
      { googlePrompt: { ...none, image: true }, local: localSetup(true) },
      ['image/*'],
      text,
    ],
    [
      'every block, and a Local model with vision',
      {
        googlePrompt: { image: true, audio: true, embeddedContext: true },
        local: localSetup(true),
        localVision: { modelKey: 'fixture-model', vision: true },
      },
      ['image/*', 'audio/*', '*/*'],
      ['image/*', ...text],
    ],
    [
      'a cached observation that says the model takes images, before any connect',
      { googlePrompt: none, local: localSetup(true, true) },
      [],
      ['image/*', ...text],
    ],
    [
      'a Local model whose download list reports vision, with no connect reading',
      { local: localSetup(true, true) },
      null,
      ['image/*', ...text],
    ],
    [
      'a Local model whose download list reports none, over a connect reading that says vision',
      { local: localSetup(true, false), localVision: { modelKey: 'fixture-model', vision: true } },
      null,
      text,
    ],
    [
      'no blocks, and vision reported for a model no longer loaded',
      {
        googlePrompt: none,
        local: localSetup(true),
        localVision: { modelKey: 'other-model', vision: true },
      },
      [],
      text,
    ],
  ] as const) {
    const catalog = buildChatCatalog({
      profiles: [],
      openAiModels: null,
      windows: [],
      connectedOnce: everyFamily,
      nowMs: Date.parse('2026-10-25T12:00:00.000Z'),
      ...(input as Pick<ChatCatalogInput, 'local'>),
    });
    const accepts = (family: string) =>
      catalog.families.find((entry) => entry.family === family)?.accepts;
    assert.deepEqual(accepts('google'), google, label);
    assert.deepEqual(accepts('local'), local, label);
    assert.deepEqual(
      catalog.families.map((entry) => [entry.family, entry.unlisted]),
      [
        ['openai', 'path'],
        ['anthropic', 'path'],
        ['google', 'path'],
        ['local', 'none'],
        ['xai', 'path'],
      ],
      label,
    );
  }
  // Delivery per file: native when the client lists the type, else what the family does with an
  // unlisted file, and no answer while the client has reported nothing.
  const matches = (accepts: readonly string[], type: string) =>
    accepts.some(
      (value) => value === '*/*' || value === type || value === `${type.split('/')[0]}/*`,
    );
  for (const [label, input, family, type, want] of [
    [
      'a listed type',
      { googlePrompt: { ...none, image: true }, local: localSetup(false) },
      'google',
      'image/png',
      'native',
    ],
    [
      'any type embedded',
      { googlePrompt: { ...none, embeddedContext: true }, local: localSetup(false) },
      'google',
      'video/mp4',
      'native',
    ],
    [
      'an unlisted type reaches Google by link',
      { googlePrompt: { ...none, image: true }, local: localSetup(false) },
      'google',
      'video/mp4',
      'path',
    ],
    ['Local inlines text', { local: localSetup(true) }, 'local', 'text/plain', 'native'],
    ['Local takes no video', { local: localSetup(true) }, 'local', 'video/mp4', 'none'],
    ['nothing reported yet', { local: localSetup(false) }, 'google', 'video/mp4', null],
  ] as const) {
    const catalog = buildChatCatalog({
      profiles: [],
      openAiModels: null,
      windows: [],
      connectedOnce: everyFamily,
      nowMs: Date.parse('2026-10-25T12:00:00.000Z'),
      ...(input as Pick<ChatCatalogInput, 'local'>),
    });
    const entry = catalog.families.find((value) => value.family === family);
    const got = !entry?.accepts ? null : matches(entry.accepts, type) ? 'native' : entry.unlisted;
    assert.equal(got, want, label);
  }
});

test('a writer profile build mismatch no longer disconnects chat when the chat client accepts the build', () => {
  const writer = AnthropicNativeProfileSchema.parse(resolveAnthropicNativeProfile({}).facts);
  const mismatch = AnthropicNativeProfileSchema.parse({
    ...writer,
    available: false,
    reason: 'client-build-mismatch',
  });
  const status = (state: 'newer' | 'older', accepted: boolean) => ({
    state,
    accepted,
    version: state === 'newer' ? '9.9.9' : '0.0.1',
    tested: '1.0.0',
    minimum: '0.5.0',
    message: `fixture ${state}`,
  });
  const newer = {
    status: status('newer', true),
    profile: {
      facts: AnthropicNativeProfileSchema.parse({
        ...writer,
        clientVersion: '9.9.9',
        available: true,
        reason: 'qualification-pending',
      }),
      client: { executable: '/usr/local/bin/fixture', sha256: 'a'.repeat(64), version: '9.9.9' },
    },
  };
  const read = (clients: ChatCatalogInput['clients']) =>
    buildChatCatalog({
      profiles: [mismatch],
      clients,
      openAiModels: null,
      local: localSetup(false),
      windows: [],
      connectedOnce: everyFamily,
      nowMs: Date.parse('2026-10-31T12:00:00.000Z'),
    }).families.find((entry) => entry.family === 'anthropic');
  for (const [label, clients, connected, reason, message] of [
    ['newer build', { anthropic: newer }, true, null, 'fixture newer'],
    [
      'older build',
      { anthropic: { status: status('older', false) } },
      false,
      'client-version-unsupported',
      'fixture older',
    ],
    ['no chat resolver', undefined, false, 'client-build-mismatch', undefined],
  ] satisfies [string, ChatCatalogInput['clients'], boolean, string | null, string | undefined][]) {
    const entry = read(clients);
    assert.equal(entry?.connected, connected, label);
    assert.equal(entry?.reason, reason, label);
    assert.equal(entry?.client?.message, message, label);
  }
});

test('Anthropic lists the client rows, then model IDs this home finished turns on, and ships none', () => {
  const writer = AnthropicNativeProfileSchema.parse(resolveAnthropicNativeProfile({}).facts);
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE chat_turns (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO chat_turns (id, body) VALUES (?, ?)');
  const turn = (id: string, model: string, effort: string, state: string, startedAt: string) =>
    insert.run(
      id,
      JSON.stringify({ selection: { family: 'anthropic', model, effort }, state, startedAt }),
    );
  turn('t1', 'model-old', 'high', 'done', '2026-10-01T00:00:00.000Z');
  turn('t2', 'model-old', 'default', 'done', '2026-10-02T00:00:00.000Z');
  turn('t3', 'model-older', 'low', 'done', '2026-09-01T00:00:00.000Z');
  // A failed turn proves nothing about the model, and a listed one is not repeated.
  turn('t4', 'model-typo', 'default', 'failed', '2026-10-03T00:00:00.000Z');
  turn('t5', 'model-live', 'default', 'done', '2026-10-04T00:00:00.000Z');
  const read = (rows: ChatCatalogInput['anthropicModels'], turns?: DatabaseSync) =>
    buildChatCatalog({
      profiles: [
        AnthropicNativeProfileSchema.parse({ ...writer, available: true, reason: 'available' }),
      ],
      openAiModels: null,
      anthropicModels: rows,
      local: localSetup(false),
      windows: [],
      connectedOnce: everyFamily,
      ...(turns ? { turns } : {}),
      nowMs: Date.parse('2026-10-31T12:00:00.000Z'),
    }).families.find((entry) => entry.family === 'anthropic');
  const live = [
    { value: 'alias', model: 'model-live', label: 'Live', efforts: ['low', 'brand-new'] },
  ];
  const cases: [string, ChatCatalogInput['anthropicModels'], DatabaseSync | undefined, unknown][] =
    [
      ['nothing read and no turns', null, undefined, []],
      [
        'turns only',
        null,
        db,
        [
          ['model-live', 'used', ['default'], 'default'],
          ['model-old', 'used', ['high'], 'high'],
          ['model-older', 'used', ['low'], 'low'],
        ],
      ],
      [
        'rows then turns',
        live,
        db,
        [
          ['model-live', 'live', ['low', 'brand-new'], 'low'],
          ['model-old', 'used', ['high'], 'high'],
          ['model-older', 'used', ['low'], 'low'],
        ],
      ],
    ];
  for (const [label, rows, turns, expected] of cases)
    assert.deepEqual(
      read(rows, turns)?.models.map((model) => [
        model.model,
        model.source,
        model.efforts,
        model.defaultEffort,
      ]),
      expected,
      label,
    );
  // A model with levels lists no Default and preselects medium when it has one. A model with
  // none keeps the lone default, so the picker hides its effort control.
  const levels = read(
    [
      { value: 'a', model: 'model-a', label: 'A', efforts: ['low', 'medium', 'high'] },
      { value: 'b', model: 'model-b', label: 'B', efforts: [] },
    ],
    undefined,
  )?.models.map((model) => [model.model, model.efforts, model.defaultEffort]);
  assert.deepEqual(levels, [
    ['model-a', ['low', 'medium', 'high'], 'medium'],
    ['model-b', ['default'], 'default'],
  ]);
});

test('a cloud family whose client is ready stays unconnected until the person presses Connect', () => {
  const writer = AnthropicNativeProfileSchema.parse(resolveAnthropicNativeProfile({}).facts);
  const read = (connectedOnce: ChatCatalogInput['connectedOnce']) =>
    buildChatCatalog({
      profiles: [
        AnthropicNativeProfileSchema.parse({ ...writer, available: true, reason: 'available' }),
      ],
      openAiModels: null,
      anthropicModels: [{ value: 'default', model: 'model-live', label: 'Live', efforts: [] }],
      local: localSetup(false),
      windows: [],
      connectedOnce,
      nowMs: Date.parse('2026-11-03T12:00:00.000Z'),
    }).families.find((entry) => entry.family === 'anthropic');
  const before = read([]);
  assert.equal(before?.connected, false);
  assert.equal(before?.reason, 'connect-required');
  assert.equal(before?.needsConnect, true);
  assert.equal(before?.defaultModel, null);
  const after = read(['anthropic']);
  assert.equal(after?.connected, true);
  assert.equal(after?.reason, null);
  assert.equal(after?.needsConnect, false);
  assert.equal(after?.defaultModel, 'model-live');
});

test('an OpenAI list counts as kept only when the newest model read failed after it was read', () => {
  const listedAt = '2026-11-18T09:00:00.000Z';
  const listed = [{ model: 'gpt-fixture', efforts: ['medium'], defaultEffort: 'medium' }];
  for (const [claim, models, read, kept] of [
    [
      'a failed read after the list keeps it',
      listed,
      { attemptedAt: '2026-11-18T11:00:00.000Z', reason: 'It did not answer.' },
      listedAt,
    ],
    [
      'a read that stored the list is fresh',
      listed,
      { attemptedAt: '2026-11-18T08:59:00.000Z', reason: null },
      undefined,
    ],
    [
      'a failure older than the list is not about it',
      listed,
      { attemptedAt: '2026-11-18T08:00:00.000Z', reason: 'It did not answer.' },
      undefined,
    ],
    [
      'a failure with no list keeps nothing',
      [],
      { attemptedAt: '2026-11-18T11:00:00.000Z', reason: 'It did not answer.' },
      undefined,
    ],
  ] as const) {
    const [openai] = buildChatCatalog({
      profiles: [],
      openAiModels: models,
      openAiListedAt: models.length ? listedAt : null,
      openAiModelRead: read,
      local: localSetup(false),
      connectedOnce: [...everyFamily],
      windows: [],
      nowMs: Date.parse('2026-11-18T12:00:00.000Z'),
    }).families;
    assert.equal(openai.keptListAt, kept, claim);
  }
});

test('credits reach the catalog per family, and a reached limit counts until its reset', () => {
  const nowMs = Date.parse('2026-11-03T12:00:00.000Z');
  const observedAt = '2026-11-03T11:00:00.000Z';
  const read = (resetsAt: string | null, windowPercent: number) =>
    buildChatCatalog({
      profiles: [],
      openAiModels: null,
      local: localSetup(false),
      connectedOnce: [...everyFamily],
      windows: [
        {
          family: 'anthropic',
          observation: {
            windowId: 'five-hour',
            remaining: { value: windowPercent, unit: 'percent' },
            resetsAt: null,
            observedAt,
          },
        },
      ],
      credits: {
        openai: { state: 'available', balance: '12.50', limitReached: true, resetsAt, observedAt },
        anthropic: { extraUsage: true, observedAt },
      },
      creditSpending: { anthropic: true },
      nowMs,
    }).families;
  const [openai, anthropic, google, local] = read('2026-11-03T13:00:00.000Z', 0);
  assert.deepEqual(openai.credits, {
    state: 'available',
    balance: '12.50',
    limitReached: true,
    observedAt,
  });
  assert.equal(openai.creditSpending, false);
  assert.equal(allowanceExhausted(openai), true);
  assert.deepEqual(anthropic.credits, {
    state: 'extra-usage-on',
    balance: null,
    limitReached: false,
    observedAt,
  });
  assert.equal(anthropic.creditSpending, true);
  // Anthropic reports no reached limit of its own. Its window at zero is what exhausts it.
  assert.equal(allowanceExhausted(anthropic), true);
  assert.equal(allowanceExhausted(read(null, 40)[1]), false);
  // Google and Local report no credit state and carry no switch.
  for (const entry of [google, local]) {
    assert.equal(entry.credits, undefined, entry.family);
    assert.equal(entry.creditSpending, undefined, entry.family);
  }
  // Past the reset, the reached limit no longer counts. With no reset time it stands.
  assert.equal(read('2026-11-03T11:30:00.000Z', 0)[0].credits?.limitReached, false);
  assert.equal(read(null, 0)[0].credits?.limitReached, true);
});

// Claim: a window is called five-hour or weekly only when its reading reports that length or its
// reader wrote the period into the id. An OpenAI slot with no length keeps its id and still counts.
test('a usage window is labelled by a length it reports, and an unlabelled one still limits', () => {
  const nowMs = Date.parse('2026-11-03T12:00:00.000Z');
  const observedAt = '2026-11-03T11:00:00.000Z';
  const cases: [string, string, number | undefined, string][] = [
    ['a primary slot with no length keeps its id', 'client:primary', undefined, 'client:primary'],
    [
      'a secondary slot with no length keeps its id',
      'client:secondary',
      undefined,
      'client:secondary',
    ],
    ['a reported 18,000 seconds is five-hour', 'client:primary', 18_000, 'five-hour'],
    ['a reported 604,800 seconds is weekly', 'client:secondary', 604_800, 'weekly'],
    ['another reported length keeps the id', 'client:primary', 86_400, 'client:primary'],
    ['a reader-written five-hour id is five-hour', 'five-hour', undefined, 'five-hour'],
    ['a reader-written weekly model id is weekly', 'weekly-model', undefined, 'weekly'],
  ];
  for (const [claim, windowId, periodSeconds, label] of cases) {
    const [openai] = buildChatCatalog({
      profiles: [],
      openAiModels: null,
      local: localSetup(false),
      connectedOnce: [...everyFamily],
      windows: [
        {
          family: 'openai',
          observation: {
            windowId,
            ...(periodSeconds === undefined
              ? {}
              : { semantics: { scope: 'provider' as const, periodSeconds } }),
            remaining: { value: 0, unit: 'percent' },
            resetsAt: null,
            observedAt,
          },
        },
      ],
      nowMs,
    }).families;
    assert.equal(openai.remaining[0]?.label, label, claim);
    // The label never decides whether a window counts as a limit.
    assert.equal(allowanceExhausted(openai), true, claim);
  }
});

// Claim: a saved Grok plan limit is one weekly window. A reset that has passed is not shown.
test('a saved Grok usage reading is the weekly remainder', () => {
  const nowMs = Date.parse('2026-12-07T00:00:00.000Z');
  const usage = {
    remainingPercent: 57.5,
    resetsAt: '2026-12-14T00:00:00.000Z',
    observedAt: '2026-12-07T00:00:00.000Z',
  };
  const catalog = (reading: typeof usage | null) =>
    buildChatCatalog({
      profiles: [],
      openAiModels: null,
      windows: [],
      local: localSetup(false),
      connectedOnce: [...everyFamily],
      nowMs,
      xai: {
        profileId: 'xai-grok-v1',
        revision: 1,
        enabled: true,
        acknowledged: true,
        creditSpending: false,
        connected: true,
        client: {
          version: '1.2.3',
          sha256: 'ab'.repeat(32),
          executable: '/usr/local/bin/grok',
        },
        proofId: null,
        usage: reading,
        models: [],
      },
    });
  const shown = catalog(usage).families.find((entry) => entry.family === 'xai');
  assert.equal(shown?.remaining[0]?.label, 'weekly');
  assert.equal(shown?.remaining[0]?.percent, 57.5);
  assert.deepEqual(catalog(null).families.find((entry) => entry.family === 'xai')?.remaining, []);
  assert.deepEqual(
    catalog({ ...usage, resetsAt: '2026-12-01T00:00:00.000Z' }).families.find(
      (entry) => entry.family === 'xai',
    )?.remaining,
    [],
  );
});

// Claim: before the first Connect, a grok found on disk asks for Connect, and a missing one says so on the card.
test('a grok found before the first Connect reads connect required', () => {
  const read = (xaiDetected: Parameters<typeof buildChatCatalog>[0]['xaiDetected']) =>
    buildChatCatalog({
      profiles: [],
      openAiModels: null,
      windows: [],
      local: localSetup(false),
      connectedOnce: [...everyFamily],
      nowMs: Date.parse('2026-12-07T00:00:00.000Z'),
      xai: {
        profileId: 'xai-grok-v1',
        revision: 1,
        enabled: true,
        acknowledged: true,
        creditSpending: false,
        connected: false,
        client: null,
        proofId: null,
        usage: null,
        models: [],
      },
      xaiDetected,
    }).families.find((entry) => entry.family === 'xai');
  const executable = '/Users/me/.grok/bin/grok';
  const cases = [
    {
      detected: {
        client: { version: '1.0.106', sha256: 'ab'.repeat(32), executable },
        line: 'found',
      },
      reason: 'connect-required',
      state: 'supported',
    },
    {
      detected: { client: null, line: 'Grok Build is not installed.' },
      reason: 'client-missing',
      state: 'missing',
    },
    { detected: null, reason: 'client-missing', state: undefined },
  ] as const;
  for (const { detected, reason, state } of cases) {
    const shown = read(detected);
    assert.equal(shown?.reason, reason);
    assert.equal(shown?.client?.state, state);
    assert.equal(shown?.connected, false);
  }
});
