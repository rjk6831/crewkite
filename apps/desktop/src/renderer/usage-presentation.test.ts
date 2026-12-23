import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type ChatCatalogRead,
  type Connection,
  type ConnectionsRead,
  type LocalSetup,
  ObservationSchema,
  type Route,
  type Spend,
  type Window,
} from '@crewkite/contracts';
import { createDemoFixtures, createTestIds, DEMO_TIME } from '@crewkite/testkit';
import { formatSize } from './format-size.ts';
import {
  anthropicReadReason,
  anthropicUsageCard,
  apiBudgetState,
  apiFigure,
  budgetLine,
  contextText,
  FAMILY_DISPLAY_ORDER,
  gaugeAge,
  gaugeColor,
  gaugeHue,
  nativeUsageClients,
  parseDollars,
  pickRailCells,
  projectUsagePresentation,
  RAIL_LINES,
  type RailCell,
  type RailFamily,
  railConnect,
  railDetail,
  railFamilies,
  railGroups,
  railWaiting,
  readAgo,
  sharesRailLine,
  spendText,
  tightest,
  usageCardFamily,
  windowLabel,
  xaiUsageCards,
} from './usage-presentation.ts';

const id = createTestIds(DEMO_TIME, 9000n);
const base = createDemoFixtures().snapshot.routes;
const live = (family: Route['family']): Route => ({
  ...(base.find((route) => route.family === family) as Route),
  id: id('rte'),
  fake: false,
});
const nowMs = Date.parse(DEMO_TIME) + 60_000;
// The Anthropic fixtures reset at DEMO_TIME, so their cards are read just before it.
const beforeReset = Date.parse(DEMO_TIME) - 1;
const window = (
  route: Route,
  windowId: string,
  value: number,
  semantics?: { scope: 'provider' | 'model' | 'pool'; periodSeconds?: number },
): Window => ({
  observation: ObservationSchema.parse({
    routeId: route.id,
    windowId,
    kind: 'weekly',
    ...(semantics ? { semantics } : {}),
    remaining: { value, unit: 'percent' },
    resetsAt: new Date(nowMs + 3_600_000).toISOString(),
    observedAt: DEMO_TIME,
    source: 'client',
    confidence: 'reported',
  }),
  state: 'fresh',
});
const reader = {
  id: 'google-usage-v1' as const,
  family: 'google' as const,
  clientVersion: '1.4.0',
  available: true,
  reason: 'available' as const,
  lastObservedAt: DEMO_TIME,
  lastAttemptAt: DEMO_TIME,
};

test('usage projection features a lone model pool by semantics and keeps provider sessions apart', () => {
  const google = live('google');
  const openaiA = live('openai');
  const openaiB = live('openai');
  const anthropic = live('anthropic');
  const weekly = { scope: 'provider', periodSeconds: 604800 } as const;
  const fiveHour = { scope: 'provider', periodSeconds: 18000 } as const;
  const model = { scope: 'model', periodSeconds: 604800 } as const;
  const cases: {
    claim: string;
    routes: Route[];
    usage: Window[];
    expect: { featured: (string | null)[]; satellites: string[][] };
  }[] = [
    {
      claim: 'a lone model pool is featured and stays listed for hosts without a center dial',
      routes: [google],
      usage: [
        window(google, 'weekly', 99, weekly),
        window(google, 'five-hour', 100, fiveHour),
        window(google, 'model-weekly', 99, model),
        window(google, 'other-5h', 100),
      ],
      expect: { featured: ['model-weekly'], satellites: [['model-weekly', 'other-5h']] },
    },
    {
      claim: 'several model pools are never promoted',
      routes: [anthropic],
      usage: [window(anthropic, 'pool-a', 40, model), window(anthropic, 'pool-b', 60, model)],
      expect: { featured: [null], satellites: [['pool-a', 'pool-b']] },
    },
    {
      claim: 'equal readings on two sessions of one provider stay separate cards',
      routes: [openaiA, openaiB],
      usage: [
        window(openaiA, 'limit:primary', 72, weekly),
        window(openaiB, 'limit:primary', 72, weekly),
      ],
      expect: { featured: [null, null], satellites: [[], []] },
    },
    {
      claim: 'equal readings from two providers stay separate cards',
      routes: [openaiA, anthropic],
      usage: [
        window(openaiA, 'limit:primary', 72, weekly),
        window(anthropic, 'limit:primary', 72, weekly),
      ],
      expect: { featured: [null, null], satellites: [[], []] },
    },
  ];
  for (const { claim, routes, usage, expect } of cases) {
    const cards = projectUsagePresentation({ routes, usage, usageReaders: [reader] }, null, nowMs);
    assert.deepEqual(
      cards.map((card) => card.featured?.windowId ?? null),
      expect.featured,
      claim,
    );
    assert.deepEqual(
      cards.map((card) => card.satellites.map((reading) => reading.windowId)),
      expect.satellites,
      claim,
    );
  }
});

test('native clients remain visible before any usage route exists', () => {
  const clients = nativeUsageClients({
    usageReaders: [],
    nativeProfiles: [
      { id: 'openai-file-v1', family: 'openai', available: true, reason: 'available' },
      {
        id: 'anthropic-file-v1',
        family: 'anthropic',
        available: true,
        reason: 'qualification-pending',
      },
      {
        id: 'anthropic-file-compact-v1',
        family: 'anthropic',
        available: true,
        reason: 'qualification-pending',
      },
      { id: 'google-acp-v1', family: 'google', available: false, reason: 'client-unavailable' },
    ],
  });
  assert.deepEqual(
    clients.map(({ family, profiles, reader }) => [family, profiles.length, reader]),
    [
      ['google', 1, null],
      ['xai', 0, null],
      ['openai', 1, null],
      ['anthropic', 2, null],
      ['local', 0, null],
    ],
  );
});

test('native usage gauges show the remaining percent without inventing freshness', () => {
  const scopeHash = 'a'.repeat(64);
  const reader = {
    id: 'anthropic-usage-v1' as const,
    family: 'anthropic' as const,
    clientVersion: 'fixture',
    available: true,
    reason: 'available' as const,
    lastObservedAt: null,
    readingScopeHash: scopeHash,
    trust: {
      scopeHash,
      clientSha256: 'b'.repeat(64),
      command: '/usage' as const,
      generationRequest: false as const,
      policyHooks: 'covered-by-native-client-trust' as const,
      accepted: true,
    },
    reading: {
      status: 'reported' as const,
      source: 'native-local-command' as const,
      receivedAt: DEMO_TIME,
      observedAt: null,
      freshness: 'unknown' as const,
      windows: [
        { windowId: 'scoped-pool', value: 100 },
        { windowId: 'five-hour', value: 63 },
        { windowId: 'weekly', value: 0 },
      ].map(({ windowId, value }) => ({
        windowId,
        remaining: { value, unit: 'percent' as const },
        resetsAt: DEMO_TIME,
      })),
      extraUsage: null,
      model: null,
      modelTurns: 0 as const,
      qualified: false as const,
    },
  };
  const before = JSON.stringify(reader);
  const card = anthropicUsageCard({ usageReaders: [reader] }, beforeReset);
  assert(card);
  // A single per-model window sits between the main gauges as the smaller featured one.
  const withModel = anthropicUsageCard(
    {
      usageReaders: [
        {
          ...reader,
          reading: {
            ...reader.reading,
            windows: [
              ...reader.reading.windows,
              {
                windowId: 'weekly-fable',
                remaining: { unit: 'percent', value: 89 },
                resetsAt: null,
              },
            ],
          },
        },
      ],
    },
    beforeReset,
  );
  assert.equal(withModel?.featured?.label, 'Fable, weekly');
  assert.ok(!withModel?.auxiliary?.some((row) => row.windowId === 'weekly-fable'));
  // Off can mean no balance on an account with the switch on, so only on shows a row.
  const credits = (is_enabled: boolean) =>
    anthropicUsageCard(
      {
        usageReaders: [{ ...reader, reading: { ...reader.reading, extraUsage: { is_enabled } } }],
      },
      beforeReset,
    )?.credits;
  assert.deepEqual(credits(false), []);
  assert.deepEqual(
    credits(true)?.map((row) => [row.label, row.value]),
    [['Extra usage', 'On']],
  );
  const rows = [...card.primary, ...(card.auxiliary ?? [])];
  assert.deepEqual(
    rows.map((row) => [row.label, row.remaining?.value]),
    [
      ['Weekly', 0],
      ['Five-hour', 63],
      ['Scoped pool', 100],
    ],
  );
  assert(
    rows.every(
      (row) =>
        row.state === 'reported' &&
        row.observedAt === DEMO_TIME &&
        row.resetsAt === DEMO_TIME &&
        row.reserve === undefined,
    ),
  );
  assert.deepEqual(card.tags, []);
  assert.equal(card.title, 'Anthropic subscription');
  assert.equal(card.scope, undefined);
  // The report has no time of its own, so the reading ages from the time CrewKite received it.
  assert(
    rows.every((row) => row.note?.startsWith('Read when CrewKite') && row.note.includes(scopeHash)),
  );
  assert(rows.every((row) => row.readAt === DEMO_TIME));
  // Decision 14: one color rule for every family, and an age label that never greys the fill.
  const hues: [number, number][] = [
    [100, 130],
    [92.5, 109],
    [85, 88],
    [70, 58],
    [60, 48.666666666666664],
    [55, 44],
    [40, 32],
    [25, 18],
    [10, 4],
    [0, 0],
  ];
  for (const [percent, hue] of hues) assert.equal(gaugeHue(percent), hue, `${percent} percent`);
  // A continuous ramp: readings 15 points apart never share a colour, and empty is deep red.
  assert.equal(gaugeColor(100), 'hsl(130 68% 40%)');
  assert.equal(gaugeColor(83), 'hsl(84 71% 42%)');
  assert.equal(gaugeColor(0), 'hsl(0 75% 32%)');
  assert.equal(gaugeColor(-5), gaugeColor(0));
  assert.equal(gaugeColor(140), gaugeColor(100));
  const ramp = [100, 85, 70, 55, 40, 25, 10, 0].map(gaugeColor);
  assert.equal(new Set(ramp).size, ramp.length);
  const readAt = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
  const ages: [string | null, string, boolean][] = [
    [readAt(4), 'read 4 min ago', false],
    [readAt(60), 'read 1 h ago', false],
    [readAt(61), 'read 1 h ago', true],
    [readAt(120), 'read 2 h ago', true],
    [readAt(0), 'read just now', false],
    [null, 'age unknown', false],
    ['not a time', 'age unknown', false],
    [new Date(nowMs + 600_000).toISOString(), 'age unknown', false],
  ];
  for (const [given, label, dotted] of ages)
    assert.deepEqual(gaugeAge(given, nowMs), { label, dotted }, `${given}`);
  const repeated = anthropicUsageCard(
    {
      usageReaders: [
        {
          ...reader,
          reading: {
            ...reader.reading,
            windows: [reader.reading.windows[1], reader.reading.windows[1]],
          },
        },
      ],
    },
    beforeReset,
  );
  assert.equal(new Set(repeated?.primary.map((row) => row.id)).size, 2);
  assert.equal(JSON.stringify(reader), before);
  const prior = anthropicUsageCard(
    {
      usageReaders: [{ ...reader, readingScopeHash: 'c'.repeat(64) }],
    },
    beforeReset,
  );
  assert(prior?.tags?.includes('May be from an earlier sign-in'));
  assert.equal(anthropicUsageCard({ usageReaders: [] }, beforeReset), null);
});

test('the rail shows five-hour and weekly bars, one bar for a single window and the Local server', () => {
  type Entry = ChatCatalogRead['families'][number];
  const at = (minutes: number) => new Date(nowMs + minutes * 60_000).toISOString();
  const window = (windowId: string, label: string, percent: number, resetIn: number) => ({
    windowId,
    label,
    percent,
    resetsAt: at(resetIn),
    observedAt: at(-2),
  });
  const entry = (family: Entry['family'], remaining: Entry['remaining'], more = {}): Entry => ({
    family,
    connected: true,
    reason: null,
    models: [
      { model: 'large-1', label: 'Large 1', efforts: ['default'], defaultEffort: 'default' },
    ],
    defaultModel: 'large-1',
    remaining,
    readAt: at(-2),
    accepts: null,
    ...more,
  });
  const loaded = {
    selectionId: 'a'.repeat(64),
    identity: {
      modelKey: 'local-27b',
      displayName: '27B',
      format: 'gguf',
      sizeBytes: Math.round(15.2 * 1024 ** 3),
      quantization: { name: 'Q4_K_M', bits: 4 },
      selectedVariant: null,
      metadataHash: 'b'.repeat(64),
    },
    instanceReference: 'instance-1',
    contextLength: 8192,
    state: 'loaded-eligible',
    reasons: [],
    qualification: 'unqualified',
  };
  const localSetup = {
    observation: { models: [loaded] },
    selection: { selectionId: loaded.selectionId },
  } as unknown as LocalSetup;
  const hardware = {
    cpuModel: 'Apple M5 Pro',
    logicalCores: 15,
    architecture: 'arm64',
    platform: 'darwin',
    totalMemoryBytes: 48 * 1024 ** 3,
    availableMemoryBytes: 31 * 1024 ** 3,
    gpuCores: 20,
    sampledAt: at(0),
  };
  const stats = {
    tokensIn: 6097,
    tokensOut: 400,
    tokensPerSecond: 18.4,
    firstTokenMs: 900,
    turnMs: 22_000,
    contextUsed: 6097,
    contextCapacity: 8192,
    summaries: 2,
  };
  const rows: {
    claim: string;
    entry: Entry;
    setup?: LocalSetup;
    expect: Record<string, unknown>;
  }[] = [
    {
      claim: 'Anthropic five-hour and weekly get a bar each, and another model pool does not count',
      entry: entry('anthropic', [
        window('five-hour', 'five-hour', 68, 90),
        window('weekly', 'weekly', 63, 2880),
        window('weekly-fable', 'weekly', 20, 2880),
      ]),
      expect: { bars: ['5 h 68%', 'week 63%'], resetsIn: 2880 * 60_000, read: 'read 2 m ago' },
    },
    {
      claim: 'OpenAI windows that report a five-hour and a weekly length get a bar each',
      entry: entry('openai', [
        window('client:primary', 'five-hour', 12, 40),
        window('client:secondary', 'weekly', 70, 4000),
      ]),
      expect: { bars: ['5 h 12%', 'week 70%'], resetsIn: 40 * 60_000, read: 'read 2 m ago' },
    },
    {
      claim:
        'a window with no reported length keeps its own name beside the weekly bar and never reads 5 h',
      entry: entry('openai', [
        window('client:primary', 'client:primary', 12, 40),
        window('client:secondary', 'weekly', 70, 4000),
      ]),
      expect: { bars: ['week 70%', 'Main window 12%'], resetsIn: 40 * 60_000 },
    },
    {
      claim: 'a Google row keeps 5 h and week, and the pool for other vendors gets no bar',
      entry: entry(
        'google',
        [
          window('gemini-5h', 'five-hour', 60, 100),
          window('gemini-weekly', 'weekly', 80, 4000),
          window('3p-5h', '3p-5h', 40, 100),
          window('3p-weekly', '3p-weekly', 70, 4000),
        ],
        { defaultModel: 'gemini-large' },
      ),
      expect: { bars: ['5 h 60%', 'week 80%'] },
    },
    {
      claim: 'a slot with no length gets its own bar beside two period bars',
      entry: entry(
        'openai',
        [
          window('large:primary', 'five-hour', 60, 100),
          window('large:secondary', 'weekly', 80, 4000),
          window('large_spark:primary', 'large_spark:primary', 30, 100),
        ],
        { defaultModel: 'large-spark' },
      ),
      expect: { bars: ['5 h 60%', 'week 80%', 'Spark 30%'] },
    },
    {
      claim: 'a slot for another model draws no bar, and its percent never sets the reset line',
      entry: entry(
        'openai',
        [
          window('large:primary', 'five-hour', 60, 100),
          window('large:secondary', 'weekly', 80, 4000),
          window('large_spark:primary', 'large_spark:primary', 30, 50),
        ],
        { defaultModel: 'large-1' },
      ),
      expect: { bars: ['5 h 60%', 'week 80%'], resetsIn: 100 * 60_000 },
    },
    {
      claim: 'with two slots of no length the one with the least left gets the bar',
      entry: entry(
        'openai',
        [
          window('large:primary', 'large:primary', 50, 100),
          window('large:secondary', 'weekly', 80, 4000),
          window('large_spark:primary', 'large_spark:primary', 30, 100),
        ],
        { defaultModel: 'large-spark' },
      ),
      expect: { bars: ['week 80%', 'Spark 30%'] },
    },
    {
      claim: 'a family with one window gets one bar, and an unconnected reader asks for Connect',
      entry: entry('openai', [window('pool-daily', 'pool-daily', 99, 600)], {
        connected: false,
        needsConnect: true,
        models: [],
        defaultModel: null,
        readAt: at(-125),
      }),
      expect: { bars: ['99% left'], needsConnect: true, read: 'read 2 h ago' },
    },
    {
      claim: 'Anthropic with a five-hour, a weekly and a model window keeps 5 h and week',
      entry: entry(
        'anthropic',
        [
          window('five-hour', 'five-hour', 60, 120),
          window('weekly', 'weekly', 81, 9000),
          window('weekly-fable', 'weekly', 93, 9000),
        ],
        { defaultModel: 'claude-opus-5-5' },
      ),
      expect: { bars: ['5 h 60%', 'week 81%'] },
    },
    {
      claim:
        'Anthropic Ultra, a weekly and a model window and no five-hour, shows week and the model',
      entry: entry(
        'anthropic',
        [window('weekly', 'weekly', 81, 9000), window('weekly-fable', 'weekly', 93, 9000)],
        { defaultModel: 'claude-opus-5-5' },
      ),
      expect: { bars: ['week 81%', 'Fable 93%'] },
    },
    {
      // Part 14, U23: the catalog the controller sends once a weekly-only /usage read retires an
      // older five-hour frame (usage-reader.test.ts), before and after the same home reopens.
      claim: 'Anthropic after a weekly-only read shows no 5 h bar from an earlier frame',
      entry: entry(
        'anthropic',
        [window('weekly', 'weekly', 83, 9000), window('weekly-fable', 'weekly', 81, 9000)],
        { defaultModel: 'claude-opus-5-5' },
      ),
      expect: { bars: ['week 83%', 'Fable 81%'] },
    },
    {
      claim: 'A weekly window alone keeps one bar',
      entry: entry('anthropic', [window('weekly', 'weekly', 81, 9000)], {
        defaultModel: 'claude-opus-5-5',
      }),
      expect: { bars: ['81% left'] },
    },
    {
      claim: 'Google before Connect shows Connect and no bars, even with an older read',
      entry: entry('google', [window('pool-daily', 'pool-daily', 99, 600)], {
        connected: false,
        needsConnect: true,
        models: [],
        defaultModel: null,
        readAt: at(-125),
      }),
      expect: { bars: [], needsConnect: true },
    },
    {
      claim: 'Google while CrewKite checks its agent keeps its bars and offers no Connect',
      entry: entry(
        'google',
        [window('gemini-5h', 'five-hour', 100, 100), window('gemini-weekly', 'weekly', 99, 4000)],
        { connected: false, reason: 'client-checking', needsConnect: false, defaultModel: null },
      ),
      expect: { bars: ['5 h 100%', 'week 99%'], needsConnect: false },
    },
    {
      claim: 'Google on Linux keeps its row, greyed, with no bars and no Connect',
      entry: entry('google', [window('pool-daily', 'pool-daily', 99, 600)], {
        connected: false,
        reason: 'unsupported-platform',
        models: [],
        defaultModel: null,
        readAt: at(-125),
      }),
      expect: { bars: [], needsConnect: false, unavailable: true },
    },
    {
      claim: 'Local has no bars and carries the hardware line',
      entry: entry('local', [], { lastTurnStats: stats, readAt: null }),
      expect: {
        bars: [],
        unlimited: true,
        read: null,
        detail:
          'Apple M5 Pro · 20 GPU cores · 48 GB memory, 31 GB available · 27B Q4_K_M, 15.2 GB, 8,192 context · 18.4 tok/s last turn',
      },
    },
    {
      claim:
        'Local set up before but unconnected after a relaunch keeps its row and asks for Connect',
      entry: entry('local', [], {
        connected: false,
        needsConnect: true,
        models: [],
        defaultModel: null,
        readAt: null,
      }),
      expect: { bars: [], unlimited: true, needsConnect: true, setUp: false },
    },
    {
      claim: 'Local with no endpoint stays on the rail and reads Set up',
      entry: entry('local', [], {
        connected: false,
        needsConnect: false,
        models: [],
        defaultModel: null,
        readAt: null,
      }),
      setup: { endpoint: null } as unknown as LocalSetup,
      expect: { bars: [], unlimited: false, needsConnect: false, setUp: true },
    },
  ];
  for (const { claim, entry: family, setup, expect } of rows) {
    const [row] = railFamilies({ families: [family] }, nowMs, {
      hardware,
      localSetup: setup ?? localSetup,
    });
    const view = { ...row, bars: row.bars.map((bar) => bar.text) };
    for (const [key, value] of Object.entries(expect))
      assert.deepEqual(view[key as keyof typeof view], value, `${claim}: ${key}`);
  }
  const cell = (family: Entry, setup?: LocalSetup) => {
    const catalog = { families: [family] };
    const options = { localSetup: setup, localModel: family.defaultModel };
    const [group] = railGroups(
      railFamilies(catalog, nowMs, options),
      catalog,
      null,
      nowMs,
      options,
    );
    const [item] = group.cells;
    assert.equal(item.kind, 'allowance');
    return item;
  };
  for (const family of ['openai', 'anthropic', 'xai'] as const) {
    const single = cell(entry(family, [window('weekly', 'weekly', 44, 60)], { enabled: true }));
    assert.equal(single.row.singlePeriod, 'week');
    assert.match(single.detail, /weekly window/);
    if (family === 'xai') assert.doesNotMatch(single.detail, /Preview/);
  }
  const slot = cell(
    entry('openai', [{ ...window('client:primary', 'client:primary', 55, 30), scope: 'provider' }]),
  );
  assert.equal(slot.row.singlePeriod, 'main');
  assert.match(slot.detail, /main window/);
  for (const [family, label, percent, detail] of [
    [
      entry(
        'google',
        [window('gemini-weekly', 'weekly', 47, 305), window('gemini-5h', 'five-hour', 98, 267)],
        { defaultModel: 'gemini-large' },
      ),
      'week',
      47,
      'Google · weekly 47% left, resets in 5 h 5 min · 5-hour 98% left, resets in 4 h 27 min',
    ],
    [
      entry('openai', [
        window('client:primary', 'five-hour', 25, 70),
        window('client:secondary', 'weekly', 60, 3000),
      ]),
      '5 h',
      25,
      'OpenAI · 5-hour 25% left, resets in 1 h 10 min · weekly 60% left, resets in 2 d 2 h',
    ],
    [
      entry('google', [{ ...window('weekly', 'weekly', 0, 60), resetsAt: null }]),
      'week',
      0,
      'Google · weekly 0% left, reset time unknown',
    ],
    [
      entry('anthropic', [window('weekly', 'weekly', 0, 9780)]),
      'week',
      0,
      'Anthropic · weekly 0% left, resets in 6 d 19 h',
    ],
    [
      entry('openai', [
        window('client:primary', 'client:primary', 75, 30),
        window('client:secondary', 'client:secondary', 12, 60),
      ]),
      '2nd',
      12,
      'OpenAI · Main window 75% left, resets in 30 min · Second window 12% left, resets in 1 h',
    ],
    [
      entry('anthropic', [
        window('five-hour', 'five-hour', 8, -5),
        window('weekly', 'weekly', 45, 600),
        window('weekly-fable', 'weekly', 15, 30),
      ]),
      'week',
      45,
      'Anthropic · 5-hour reset passed · weekly 45% left, resets in 10 h · Fable, weekly 15% left, resets in 30 min',
    ],
    [
      entry(
        'openai',
        [
          { ...window('client:primary', 'five-hour', 0, 60), resetsAt: null },
          window('client:secondary', 'weekly', 9, 60),
        ],
        { creditSpending: false },
      ),
      '5 h',
      0,
      'OpenAI · 5-hour 0% left, reset time unknown · weekly 9% left, resets in 1 h · Credits paused',
    ],
  ] as const) {
    const item = cell(family);
    assert.equal(item.detail, detail);
    assert.equal(item.row.meter?.label, label);
    assert.equal(tightest(item.row), percent);
  }
  const local = entry('local', [], { defaultModel: 'openai/gpt-oss-20b' });
  for (const [endpoint, server] of [
    ['ws://127.0.0.1:1234', 'LM Studio'],
    ['http://server.local:8080', 'http://server.local:8080'],
  ]) {
    assert.equal(
      cell(local, { ...localSetup, endpoint }).detail,
      `Local · 27B Q4_K_M on ${server} · 8,192 token context · no allowance`,
    );
  }
  // The rail names the model a turn would use, and says so when a connected server has none.
  const other = {
    ...loaded,
    selectionId: 'c'.repeat(64),
    identity: { ...loaded.identity, modelKey: 'local-9b', displayName: '9B' },
    contextLength: 131072,
  };
  const observed = (models: unknown[], more = {}) =>
    ({
      ...localSetup,
      observation: { models, residentLlms: models.length },
      ...more,
    }) as unknown as LocalSetup;
  for (const [model, setup, forms, idle] of [
    ['local-27b', observed([other, loaded]), ['27B · 8k', '27B'], 'No usable model'],
    ['local-9b', observed([loaded, other]), ['9B · 128k', '9B'], 'No usable model'],
    // A chosen model that is not loaded gives way to the selected one, as it does in a turn.
    ['gone', observed([other, loaded]), ['27B · 8k', '27B'], 'No usable model'],
    // The selected window wins over the one the instance was loaded with.
    [
      'local-27b',
      observed([loaded], { contextTokens: 4096 }),
      ['27B · 4k', '27B'],
      'No usable model',
    ],
    [null, observed([]), undefined, 'No model loaded'],
    [null, observed([{ ...loaded, state: 'incompatible' }]), undefined, 'No usable model'],
    [null, { ...localSetup, observation: null }, undefined, 'Models not read yet'],
  ] as const) {
    const { row, detail } = cell(entry('local', [], { defaultModel: model }), setup as LocalSetup);
    assert.deepEqual(row.local?.forms, forms);
    assert.equal(row.localIdle, idle);
    if (!forms) assert.equal(detail, `Local · ${idle.toLowerCase()} · no allowance`);
  }
  const live = railGroups(
    railFamilies({ families: [local] }, nowMs, { localSetup }),
    { families: [local] },
    { connections: [], spend: [], assignments: [], loginLines: [], activeRoutes: ['local'] },
    nowMs,
  )[0].cells[0];
  assert(live.kind === 'allowance' && live.running);
  assert.match(live.detail, /^Local · 27B .* · running$/);
  assert.deepEqual([4096, 131072, 200_000, 262_144, 1_048_576, 1_500_000].map(contextText), [
    '4k',
    '128k',
    '200k',
    '256k',
    '1M',
    '1.5M',
  ]);
  // The rail reads Google, OpenAI, Anthropic, Local whatever order the catalog sends (ADR 0053).
  assert.deepEqual(
    railFamilies(
      {
        families: (['openai', 'anthropic', 'google', 'local'] as const).map((family) =>
          entry(family, []),
        ),
      },
      nowMs,
    ).map(({ family }) => family),
    ['google', 'openai', 'anthropic', 'local'],
  );
  // An unconnected family that has read no usage keeps its row with Connect and no bar, so the
  // rail shows one gauge per provider. Local also stays when the catalog has no entry for it.
  const unread = entry('google', [], { connected: false });
  const unreadRows = railFamilies({ families: [unread] }, nowMs);
  assert.deepEqual(
    unreadRows.map(({ family, needsConnect, bars }) => [family, needsConnect, bars.length]),
    [
      ['google', true, 0],
      ['local', false, 0],
    ],
  );
  assert.deepEqual(
    railFamilies({ families: [unread] }, nowMs, {
      localSetup: { endpoint: null } as LocalSetup,
    }).map(({ family, setUp }) => [family, setUp]),
    [
      ['google', false],
      ['local', true],
    ],
  );
  // One formatter prints every size.
  const sizes: [number, string][] = [
    [812, '812 B'],
    [4.5 * 1024 ** 2, '4.5 MB'],
    [24_167_253_484, '22.5 GB'],
    [48 * 1024 ** 3, '48 GB'],
    [1024 ** 2 - 1, '1 MB'],
    [150 * 1024 ** 2, '150 MB'],
  ];
  for (const [bytes, text] of sizes) assert.equal(formatSize(bytes), text, `${bytes}`);
});

test('usage windows show plain names, and an unknown ID reads as words', () => {
  const rows = [
    ['gemini-argon-wtu-weekly', 'Gemini 4 Argon, weekly'],
    ['3p-5h', 'Non-Gemini models, 5 h'],
    ['3p-weekly', 'Non-Gemini models, weekly'],
    ['weekly-fable', 'Fable, weekly'],
    ['weekly', 'Weekly'],
    ['five-hour', 'Five-hour'],
    ['gemini-pro_24h', 'Gemini pro 24 h'],
    ['3p-daily', 'Non-Gemini models daily'],
    ['---', '---'],
  ];
  for (const [id, name] of rows) assert.equal(windowLabel(id), name, id);
});

// Claim: a limit bucket and slot ID never shows raw; its length names it when the reader gave it.
test('a bucket window reads by its length, never as its raw ID', () => {
  assert.equal(windowLabel('plan:primary', 604_800), 'Weekly');
  assert.equal(windowLabel('plan:primary', 18_000), 'Five-hour');
  assert.equal(windowLabel('plan:secondary', 86_400), '1 d');
  assert.equal(windowLabel('plan:primary'), 'Main window');
  assert.equal(windowLabel('plan:secondary'), 'Second window');
  assert.equal(windowLabel('plan_spark:primary', 604_800), 'Spark, weekly');
  for (const id of ['plan:primary', 'plan_spark:secondary'])
    assert.ok(!windowLabel(id).includes(':'), id);
});

test('an Anthropic read that worked leaves no status line, and a failed one says what to do', () => {
  assert.equal(anthropicReadReason('reported', '2.4.0'), null);
  assert.match(
    anthropicReadReason('client-error', '2.4.0') ?? '',
    /^Last refresh failed\. .*Check the Anthropic sign-in/,
  );
});

test('an exhausted family shows its credit state in the same bar, and nothing changes before', () => {
  type Entry = ChatCatalogRead['families'][number];
  const observedAt = new Date(nowMs - 60_000).toISOString();
  const entry = (
    family: Entry['family'],
    percent: number,
    credits: Entry['credits'],
    creditSpending: boolean | undefined,
  ): Entry => ({
    family,
    connected: true,
    reason: null,
    models: [],
    defaultModel: null,
    remaining: [{ windowId: 'weekly', label: 'weekly', percent, resetsAt: null, observedAt }],
    readAt: observedAt,
    accepts: null,
    credits,
    ...(creditSpending === undefined ? {} : { creditSpending }),
  });
  const credits = (
    state: NonNullable<Entry['credits']>['state'],
    balance: string | null = null,
  ) => ({
    state,
    balance,
    limitReached: false,
    observedAt,
  });
  const cases: [string, Entry, string][] = [
    ['before exhaustion', entry('openai', 30, credits('available', '7'), true), '30% left'],
    [
      'balance as reported',
      entry('openai', 0, credits('available', '7.25'), true),
      'Credits 7.25 left',
    ],
    ['unlimited', entry('openai', 0, credits('unlimited'), true), 'Credits unlimited'],
    ['no credits', entry('openai', 0, credits('none'), false), 'No credits'],
    ['switch off', entry('openai', 0, credits('available', '7'), false), 'Credits paused'],
    [
      'the provider says its limit is reached',
      entry('openai', 40, { ...credits('available', '3'), limitReached: true }, true),
      'Credits 3 left',
    ],
    ['extra usage on', entry('anthropic', 0, credits('extra-usage-on'), true), 'Extra usage on'],
    [
      'anthropic switch off',
      entry('anthropic', 0, credits('extra-usage-on'), false),
      'Credits paused',
    ],
    ['google has no switch', entry('google', 0, null, undefined), '0% left'],
  ];
  for (const [claim, value, text] of cases) {
    const [row] = railFamilies({ families: [value] }, nowMs);
    assert.deepEqual(row.bars, [{ text, percent: value.remaining[0].percent }], claim);
  }
});

// Claim: the Anthropic usage card has a provider, so its header carries Anthropic's refresh.
test('every usage card maps to its provider, the Anthropic card included', () => {
  const scopes = new Map([['route:openai', 'openai' as const]]);
  assert.equal(usageCardFamily('native-quota:anthropic', scopes), 'anthropic');
  assert.equal(usageCardFamily('route:openai', scopes), 'openai');
  assert.equal(usageCardFamily('route:unknown', scopes), undefined);
});

// Claim: an API connection shows what its turns cost apart from any allowance. Reported,
// estimated and unreported keep their own words, and a cost nothing reported never reads as zero.
test('API spend never reads as zero when nothing reported it, and never joins the allowance', () => {
  const usd = (amountMicros: number) => ({ amountMicros, currency: 'USD' });
  const cases: [string, Parameters<typeof spendText>[0], string][] = [
    ['no turn ran there yet', null, 'No turns yet'],
    [
      'turns the client reported nothing for',
      { reported: null, estimated: null, unreportedTurns: 2 },
      'Spend not reported for 2 turns',
    ],
    [
      'a reported cost beside an unreported turn',
      { reported: usd(1_250_000), estimated: null, unreportedTurns: 1 },
      '$1.25 reported, Spend not reported for 1 turn',
    ],
    [
      'a cost under a cent',
      { reported: usd(1_200), estimated: null, unreportedTurns: 0 },
      'under $0.01 reported',
    ],
    [
      'a dated price-table estimate stays below the next cent',
      {
        reported: null,
        estimated: { ...usd(409_500), basis: 'price-table', at: '2026-11-13T00:00:00.000Z' },
        unreportedTurns: 0,
      },
      '$0.40 estimated from 13 Nov prices',
    ],
  ];
  for (const [claim, spend, text] of cases) assert.equal(spendText(spend), text, claim);
});

// Claim: an API cell shows this month's dollars and never an allowance. A budget draws spend over
// budget with a fill, no budget the spend alone, an estimate with its own label, and turns
// nobody priced a count of turns. From 80 percent of the budget or the cap it warns, and at 100 it
// is at its limit. Each form shortens to whole dollars before it truncates in a half cell.
test('an API cell draws the month against its budget in dollars', () => {
  const usd = (dollars: number) => ({ amountMicros: Math.round(dollars * 1e6), currency: 'USD' });
  const paid = (dollars: number) => ({
    reported: usd(dollars),
    estimated: null,
    unreportedTurns: 0,
  });
  const id = 'con_01KA0000000000000000000001';
  const month = (
    spend: Spend | null,
    budget: number | null,
    cap: number | null = null,
    total: Spend | null = spend,
  ): ConnectionsRead => ({
    connections: [],
    assignments: [],
    loginLines: [],
    spend: [],
    budgets: {
      month: '2026-12',
      timeZone: 'Asia/Bangkok',
      connections: [{ connectionId: id, usdMicros: budget && usd(budget).amountMicros, spend }],
      capUsdMicros: cap && usd(cap).amountMicros,
      total,
    },
  });
  const estimate = (dollars: number): Spend => ({
    reported: null,
    estimated: { ...usd(dollars), basis: 'price-table', at: '2026-12-01T00:00:00.000Z' },
    unreportedTurns: 0,
  });
  const small = month(estimate(0.00023), 0.01);
  assert.equal(
    budgetLine(apiBudgetState(small, id)),
    'Under $0.01 estimated this month. 2% of the $0.01 budget.',
  );
  const rows: [string, ConnectionsRead, string[], string, number | null, RegExp][] = [
    [
      'a sub-cent estimate fits a one-cent budget',
      small,
      ['<$0.01 / $0.01', '<$0.01/$0.01', '<$0.01'],
      'normal',
      0.023,
      /^Under \$0\.01 this month, estimated from 1 Dec prices/,
    ],
    [
      'the cents shown stay below the budget until the estimate reaches it',
      month(estimate(0.4995), 0.5),
      ['~$0.49 / $0.50', '~$0.49/$0.50', '~$0.49'],
      'warning',
      0.999,
      /^About \$0\.49 this month, estimated from 1 Dec prices/,
    ],
    [
      'a budget draws spend over budget and a fill',
      month(paid(12.4), 50),
      ['$12.40 / $50', '$12 / $50', '$12/$50', '$12'],
      'normal',
      0.248,
      /^\$12\.40 this month · 24% of the \$50 budget$/,
    ],
    [
      'no budget draws the spend alone',
      month(paid(12.4), null),
      ['$12.40', '$12'],
      'normal',
      null,
      /no budget$/,
    ],
    [
      'a reported amount stays separate from an estimate below the next cent',
      month({ ...estimate(0.4995), reported: usd(1.2) }, null),
      ['~$1'],
      'normal',
      null,
      /^\$1\.20 reported and \$0\.49 estimated from 1 Dec prices/,
    ],
    [
      'an estimate reads in whole dollars with a tilde',
      month(estimate(12.83), null),
      ['~$12'],
      'normal',
      null,
      /^About \$12 this month, estimated from 1 Dec prices/,
    ],
    [
      'turns nobody priced read as a count, never as $0',
      month({ reported: null, estimated: null, unreportedTurns: 3 }, null),
      ['3 turns'],
      'normal',
      null,
      /^3 turns this month · Spend not reported by the client/,
    ],
    [
      'under a dollar never reads as $0',
      month(paid(0.4), null),
      ['$0.40', '<$1'],
      'normal',
      null,
      /^\$0\.40/,
    ],
    [
      'at 80 percent of the budget it warns',
      month(paid(42.1), 50),
      ['$42.10 / $50', '$42 / $50', '$42/$50', '$42'],
      'warning',
      0.842,
      /84% of the \$50 budget/,
    ],
    [
      'at the budget it is at its limit and names the month that frees it',
      month(paid(50.3), 50),
      ['$50.30 / $50', '$50 / $50', '$50/$50', '$50'],
      'limit',
      1,
      /budget of \$50 reached, new turns are refused until 1 January/,
    ],
    [
      'the cap warns a connection with no budget of its own',
      month(paid(10), null, 100, paid(85)),
      ['$10.00', '$10'],
      'warning',
      null,
      /85% of the \$100 cap on all API connections$/,
    ],
  ];
  for (const [claim, read, forms, tone, fill, long] of rows) {
    const figure = apiFigure(apiBudgetState(read, id));
    assert.deepEqual(figure.forms, forms, claim);
    assert.equal(figure.tone, tone, claim);
    assert.equal(figure.fill === null ? null : Number(figure.fill.toFixed(3)), fill, claim);
    assert.match(figure.long, long, claim);
  }
});

// Claim: a budget typed in dollars reaches the controller as whole millionths, and an amount the
// controller would refuse, zero included, never leaves the field.
test('a typed budget becomes millionths of a dollar or nothing', () => {
  const rows: [string, number | null][] = [
    ['50', 50_000_000],
    ['$12.5', 12_500_000],
    ['1,250.00', 1_250_000_000],
    ['0', null],
    ['0.001', null],
    ['-5', null],
    ['12,50', null],
    ['fifty', null],
  ];
  for (const [text, micros] of rows) assert.equal(parseDollars(text), micros, text);
});

test('a reading past its reset reads the same on the rail and the card, with its age and what blocks a new one', () => {
  // The 7 November Google reading, looked at 304 hours later behind a held quota read.
  const read = new Date(nowMs - 304 * 3_600_000).toISOString();
  const passed = new Date(nowMs - 290 * 3_600_000).toISOString();
  const route = live('google');
  const old = (windowId: string, value: number, periodSeconds: number): Window => ({
    observation: ObservationSchema.parse({
      routeId: route.id,
      windowId,
      kind: 'weekly',
      semantics: { scope: 'provider', periodSeconds },
      remaining: { value, unit: 'percent' },
      resetsAt: passed,
      observedAt: read,
      source: 'client',
      confidence: 'reported',
    }),
    state: 'reset-pending',
  });
  const [card] = projectUsagePresentation(
    {
      routes: [route],
      usage: [old('gemini-5h', 100, 18_000), old('gemini-weekly', 76, 604_800)],
      usageReaders: [{ ...reader, lastObservedAt: read }],
      googleMetadataHolds: [
        { commandId: `cmd_${'1'.repeat(26)}`, operation: 'usage', reason: 'owner-present' },
      ],
    },
    null,
    nowMs,
  );
  // The card withholds a percent from before the reset, as the rail does.
  assert.deepEqual(
    [card.primary.fiveHour?.remaining, card.primary.weekly?.remaining],
    [null, null],
  );
  assert.equal(
    card.notice,
    'Read 12 d ago, before the reset. An interrupted Google operation blocks new quota reads. Recovery on the Google card in Settings has the details.',
  );
  const [google] = railFamilies(
    {
      families: [
        {
          family: 'google',
          connected: true,
          reason: null,
          models: [],
          defaultModel: null,
          // A catalog read before the reset passed still carries the percent.
          remaining: [
            {
              windowId: 'gemini-5h',
              label: 'five-hour',
              percent: 100,
              resetsAt: passed,
              observedAt: read,
            },
            {
              windowId: 'gemini-weekly',
              label: 'weekly',
              percent: 76,
              resetsAt: passed,
              observedAt: read,
            },
          ],
          readAt: read,
          accepts: null,
        },
      ],
    },
    nowMs,
  );
  assert.deepEqual(
    google.bars.map((bar) => bar.text),
    ['5 h unknown', 'week unknown'],
  );
  // One age everywhere, and a time ahead of this clock is never "just now".
  assert.equal(google.read, gaugeAge(read, nowMs).label);
  assert.equal(google.read, 'read 12 d ago');
  assert.equal(readAgo(new Date(nowMs + 3_600_000).toISOString(), nowMs, true), 'age unknown');
});

// Claim: Grok is absent from the rail until it is enabled, and a connected Grok with no reading
// draws no bar.
test('the rail drops Grok until it is enabled and shows no bar when usage is not reported', () => {
  const row = (family: 'google' | 'xai', extra: Record<string, unknown> = {}) => ({
    family,
    connected: false,
    reason: null,
    models: [],
    defaultModel: null,
    remaining: [],
    readAt: null,
    accepts: null,
    ...extra,
  });
  const hidden = railFamilies(
    { families: [row('google', { connected: true }), row('xai', { optional: true })] } as never,
    0,
  );
  assert.deepEqual(
    hidden.map((value) => value.family),
    ['google', 'local'],
  );
  const shown = railFamilies(
    {
      families: [
        row('google', { connected: true }),
        row('xai', { optional: true, enabled: true, connected: true }),
      ],
    } as never,
    0,
  );
  assert.deepEqual(
    shown.map((value) => value.family),
    ['google', 'xai', 'local'],
  );
  assert.equal(shown[1]?.unreported, true);
  assert.deepEqual(shown[1]?.bars, []);
});

// Claim: with no plan reading, Grok's rail row and tooltip show CrewKite's own token and dollar
// counts and never a percent. With a reading, the row is the Preview plan gauge.
test('Grok shows tokens and dollars with no plan reading, and the plan gauge with one', () => {
  const now = Date.parse('2026-12-14T09:00:00.000Z');
  const metered = {
    today: { turns: 12, tokens: 41_234, ms: 30_000, costTicks: 4_800_000_000 },
    week: { turns: 40, tokens: 150_000, ms: 90_000, costTicks: 16_000_000_000 },
    lastTurnTicks: 384_240_000,
  };
  const grok = (remaining: unknown[]) =>
    railFamilies(
      {
        families: [
          {
            family: 'xai',
            connected: true,
            reason: null,
            models: [],
            defaultModel: null,
            remaining,
            readAt: null,
            accepts: null,
            optional: true,
            enabled: true,
            metered,
          },
        ],
      } as never,
      now,
    ).find((value) => value.family === 'xai');
  const counted = grok([]);
  assert.ok(counted);
  assert.equal(counted.unreported, true);
  assert.deepEqual(counted.bars, []);
  assert.equal(counted.consumption, '41k tok today');
  const sentence = railDetail(counted, null, null);
  assert.equal(
    sentence,
    'Grok \u00b7 41k tokens and 12 turns in CrewKite today \u00b7 $0.48 today \u00b7 last turn $0.04 \u00b7 no current plan reading, use Check again',
  );
  assert.doesNotMatch(`${sentence} ${counted.consumption}`, /%/);
  const resetsAt = new Date(now + 4 * 86_400_000).toISOString();
  const gauge = grok([
    {
      windowId: 'weekly',
      label: 'weekly',
      percent: 73,
      resetsAt,
      observedAt: new Date(now).toISOString(),
    },
  ]);
  assert.ok(gauge);
  assert.equal(gauge.unreported, false);
  assert.deepEqual(gauge.bars, [{ text: '73% left', percent: 73 }]);
  assert.match(
    railDetail(gauge, null, null),
    /^Grok \u00b7 73% left \u00b7 resets in .+ \u00b7 41k tokens today \u00b7 \$0\.48 today$/,
  );
  const [reading] = xaiUsageCards({
    remaining: [
      {
        windowId: 'weekly',
        label: 'weekly',
        percent: 73,
        resetsAt,
        observedAt: new Date(now).toISOString(),
      },
    ],
    metered,
  });
  assert.equal(reading?.tags, undefined);
  assert.equal(reading?.primary[0]?.remaining?.value, 73);
  assert.equal(reading?.primary[0]?.resetsAt, resetsAt);
  const [fallback] = xaiUsageCards({ remaining: [], metered });
  assert.deepEqual(fallback?.primary, []);
  assert.match(fallback?.emptyText ?? '', /41k tokens and 12 turns in CrewKite today, \$0\.48/);
  assert.doesNotMatch(fallback?.emptyText ?? '', /%/);
});

// Claim: the sentence a rail line speaks names the provider and says only what is known.
test('the rail detail sentence says what is known for each state', () => {
  const row = (family: 'openai' | 'local', extra: Partial<RailFamily> = {}): RailFamily => ({
    family,
    bars: [],
    unlimited: false,
    resetsIn: null,
    resetPassed: false,
    needsConnect: false,
    setUp: false,
    unavailable: false,
    read: null,
    detail: null,
    unreported: false,
    credit: null,
    ...extra,
  });
  const cases: [string, RailFamily, string | null, string][] = [
    ['not connected', row('openai', { needsConnect: true }), null, 'OpenAI \u00b7 not connected'],
    [
      'limit left',
      row('openai', { bars: [{ text: '40%', percent: 40 }], resetsIn: 3_600_000 }),
      null,
      'OpenAI \u00b7 40% left \u00b7 resets in 1 h',
    ],
    [
      'nothing left',
      row('openai', { bars: [{ text: '0%', percent: 0 }], resetsIn: 60_000 }),
      null,
      'OpenAI \u00b7 nothing left \u00b7 resets in 1 min',
    ],
    [
      'credits at zero',
      row('openai', {
        bars: [{ text: 'No credits', percent: 0 }],
        resetsIn: 60_000,
        credit: 'No credits',
      }),
      null,
      'OpenAI \u00b7 nothing left \u00b7 No credits \u00b7 resets in 1 min',
    ],
    ['unreported', row('openai', { unreported: true }), null, 'OpenAI \u00b7 usage not reported'],
    [
      'grok unreported',
      { ...row('openai', { unreported: true }), family: 'xai' },
      null,
      'Grok \u00b7 no current plan reading, use Check again',
    ],
    ['local', row('local'), 'qwen', 'Local \u00b7 qwen \u00b7 no allowance'],
  ];
  for (const [name, input, model, expected] of cases) {
    assert.equal(railDetail(input, model, null), expected, name);
  }
});

// Claim: each of the G, O and A lines draws at most two cells in a fixed order, the first sign-in
// first, then the second subscription account, then API connections as they were added. A signed-out
// account has no cell, and usage never changes the order.
test('the rail groups a provider into one or two cells in a fixed order', () => {
  const at = (minutes: number) => new Date(nowMs + minutes * 60_000).toISOString();
  const entry = (
    family: 'google' | 'xai' | 'openai' | 'anthropic',
    percent: number,
    more = {},
  ) => ({
    family,
    connected: true,
    reason: null,
    models: [],
    defaultModel: null,
    remaining: [
      {
        windowId: 'weekly',
        label: 'weekly',
        percent,
        resetsAt: at(600),
        observedAt: at(-2),
      },
    ],
    readAt: at(-2),
    accepts: null,
    ...more,
  });
  const catalog = (...families: ReturnType<typeof entry>[]) =>
    ({ families }) as unknown as ChatCatalogRead;
  const usd = (amountMicros: number) => ({ amountMicros, currency: 'USD' });
  const conn = (n: number, change: Partial<Connection> = {}): Connection => ({
    connectionId: `con_01KA${String(n).padStart(22, '0')}`,
    family: 'openai',
    backend: 'native-client',
    billingMode: 'api',
    profileId: `openai-${n}`,
    keepConnected: true,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'api',
    observedAt: at(-5),
    ...change,
  });
  const sub = (change: Partial<Connection> = {}) =>
    conn(9, { billingMode: 'subscription', observedMode: 'subscription', ...change });
  const read = (connections: Connection[], usage?: ConnectionsRead['usage']): ConnectionsRead => ({
    loginLines: [],
    connections,
    assignments: [],
    spend: [
      {
        connectionId: conn(1).connectionId,
        spend: { reported: usd(420_000), estimated: null, unreportedTurns: 0 },
      },
    ],
    usage,
  });
  const usage = (percent: number) => [
    {
      connectionId: sub().connectionId,
      readAt: at(-1),
      windows: [
        { windowId: 'weekly', label: 'weekly', percent, resetsAt: at(300), observedAt: at(-1) },
      ],
    },
  ];
  const shape = (cells: readonly RailCell[]) =>
    cells.map((cell) =>
      cell.kind === 'api' ? `api ${cell.figure.forms[0]}` : `${cell.family}${cell.account ?? ''}`,
    );
  const groupsOf = (families: ChatCatalogRead, value: ConnectionsRead | null) =>
    railGroups(railFamilies(families, nowMs), families, value, nowMs);
  const openai = (value: ConnectionsRead | null, ...more: ReturnType<typeof entry>[]) =>
    groupsOf(catalog(entry('openai', 80), ...more), value).find((group) => group.key === 'openai')
      ?.cells ?? [];
  const signedOut = { ...entry('openai', 80), connected: false, remaining: [], needsConnect: true };
  const cases: [string, RailCell[], string[]][] = [
    ['one account fills the line', openai(null), ['openai']],
    ['two subscriptions', openai(read([sub()], usage(40))), ['openai1', 'openai2']],
    ['a subscription and an API connection', openai(read([conn(1)])), ['openai', 'api $0.42']],
    [
      'a third account stays off the rail',
      openai(read([conn(1), sub()], usage(40))),
      ['openai1', 'openai2'],
    ],
    [
      'two API connections after the first sign-in draw the first one',
      openai(read([conn(1), conn(2)])),
      ['openai', 'api $0.42'],
    ],
    [
      'a signed-out second account leaves its cell',
      openai(read([sub({ readiness: 'needs-attention' })], usage(40))),
      ['openai'],
    ],
    ['an account at zero keeps its place', openai(read([sub()], usage(0))), ['openai1', 'openai2']],
    [
      'a second account alone takes the full line and keeps its numeral',
      groupsOf(catalog(signedOut as ReturnType<typeof entry>), read([sub()], usage(40)))[0].cells,
      ['openai2'],
    ],
    [
      'an API connection with unreported spend shows its turns',
      groupsOf(catalog(signedOut as ReturnType<typeof entry>), {
        ...read([conn(3)]),
        spend: [
          {
            connectionId: conn(3).connectionId,
            spend: { reported: null, estimated: null, unreportedTurns: 2 },
          },
        ],
      })[0].cells,
      ['api 2 turns'],
    ],
  ];
  for (const [claim, cells, expected] of cases) assert.deepEqual(shape(cells), expected, claim);

  // An API-only provider draws a real line, and its Connect tile goes.
  const only = catalog(signedOut as ReturnType<typeof entry>);
  const groups = groupsOf(only, read([conn(1), conn(2)]));
  assert.deepEqual(
    groups.map((group) => [group.key, shape(group.cells)]),
    [['openai', ['api $0.42', 'api $0']]],
  );
  assert.match(groups[0].cells[0].detail, /000001/);
  assert.match(groups[0].cells[1].detail, /000002/);
  assert.deepEqual(railWaiting(railFamilies(only, nowMs), [conn(1), conn(2)], ['openai']), []);

  // Each line has the same two places. Only turns on the actual sign-ins break a tie.
  for (const family of ['google', 'openai', 'anthropic'] as const) {
    const google = family === 'google';
    const families = catalog(entry(family, 80), ...(google ? [entry('xai', 55)] : []));
    const api = conn(1, { family, backend: google ? 'google-api' : 'native-client' });
    const other = google ? 'xai' : sub().connectionId;
    const value = read(google ? [api] : [api, sub({ family })]);
    const id = api.connectionId;
    for (const [activeRoutes, expected] of [
      [[], [family, other]],
      [[id], [family, id]],
      [
        [family, id],
        [family, id],
      ],
      [
        [other, id],
        [other, id],
      ],
      [
        [family, other, id],
        [family, other],
      ],
    ]) {
      const result = groupsOf(families, { ...value, activeRoutes });
      assert.deepEqual(
        result[0].cells.map((cell) => cell.key),
        expected,
      );
      assert.deepEqual(
        railWaiting(railFamilies(families, nowMs), value.connections, [
          family,
          ...(google ? ['xai' as const] : []),
        ]),
        [],
      );
    }
    const pinned = groupsOf(families, {
      ...value,
      connections: value.connections.map((item) =>
        item === api ? { ...api, showOnRail: true } : item,
      ),
      activeRoutes: [family, other],
    });
    assert.deepEqual(
      pinned[0].cells.map((cell) => cell.key),
      [family, id],
    );
    const hidden = groupsOf(families, {
      ...value,
      connections: value.connections.map((item) =>
        item === api ? { ...api, showOnRail: false } : item,
      ),
      activeRoutes: [id],
    });
    assert.deepEqual(
      hidden[0].cells.map((cell) => cell.key),
      [family, other],
    );
  }

  // The G line pairs Google and Grok, a lone Grok fills it, and Local is one cell.
  const lines = (families: ReturnType<typeof entry>[]) =>
    groupsOf(catalog(...families), null).map((group) => [group.key, shape(group.cells)]);
  const grokOnly = { ...entry('google', 70), connected: false, remaining: [], needsConnect: true };
  const xaiOff = { ...grokOnly, family: 'xai' as const };
  const connect = (...entries: ReturnType<typeof entry>[]) =>
    railConnect(railFamilies(catalog(...entries), nowMs), [], false);
  const anthropicOff = { ...grokOnly, family: 'anthropic' as const };
  assert.deepEqual(connect(grokOnly, xaiOff, signedOut, anthropicOff), {
    tiles: ['shared-g', 'openai', 'anthropic', 'local'],
    visibility: 'fixed',
  });
  assert.deepEqual(connect(grokOnly).tiles, ['google', 'local']);
  assert.deepEqual(connect(grokOnly, entry('xai', 55)).tiles, ['google', 'local']);
  assert.deepEqual(connect(entry('google', 70), xaiOff), {
    tiles: ['xai', 'local'],
    visibility: 'shown',
  });
  assert.deepEqual(connect(entry('google', 70), entry('xai', 55)).tiles, ['local']);
  const waiting = railFamilies(catalog(grokOnly, xaiOff, signedOut, anthropicOff), nowMs);
  const googleApi = conn(4, { family: 'google', backend: 'google-api', showOnRail: false });
  // Hiding a gauge does not disconnect the account. Losing the last route brings Connect back.
  assert.deepEqual(railConnect(waiting, [{ ...googleApi, showOnRail: true }], false), {
    tiles: ['xai', 'openai', 'anthropic', 'local'],
    visibility: 'shown',
  });
  assert.deepEqual(railConnect(waiting, [googleApi], true), {
    tiles: ['xai', 'openai', 'anthropic', 'local'],
    visibility: 'hidden',
  });
  assert.deepEqual(
    railConnect(waiting, [], true),
    connect(grokOnly, xaiOff, signedOut, anthropicOff),
  );
  assert.deepEqual(
    railConnect(waiting, [{ ...googleApi, readiness: 'needs-attention' }], true),
    connect(grokOnly, xaiOff, signedOut, anthropicOff),
  );
  assert.deepEqual(railConnect(waiting, [sub()], false).tiles, ['shared-g', 'anthropic', 'local']);
  const local = { ...entry('google', 0), family: 'local', remaining: [] } as unknown as ReturnType<
    typeof entry
  >;
  assert.deepEqual(lines([entry('google', 70), entry('xai', 55)]), [['google', ['google', 'xai']]]);
  assert.deepEqual(lines([grokOnly, entry('xai', 55)]), [['google', ['xai']]]);
  assert.deepEqual(
    shape(groupsOf(catalog(grokOnly), read([conn(1, { family: 'google' })]))[0].cells),
    ['api $0.42'],
  );
  assert.deepEqual(lines([local]), [['local', ['local']]]);

  // A reading past its reset says it waits on a new one for an O or A account, and the G pair keeps
  // its own sentence.
  const past = (family: 'google' | 'openai') =>
    entry(family, 50, {
      remaining: [
        {
          windowId: 'weekly',
          label: 'weekly',
          percent: 50,
          resetsAt: at(-10),
          observedAt: at(-90),
        },
      ],
    });
  const stale = groupsOf(catalog(past('google'), past('openai')), null);
  assert.equal(stale[0].cells[0].detail, 'Google \u00b7 usage unknown \u00b7 reset time unknown');
  assert.equal(
    stale[1].cells[0].detail,
    'OpenAI \u00b7 reset passed \u00b7 waiting for a new reading',
  );

  // The second account's figure is its own, and no cell carries a count or a pool.
  const [first, second] = openai(read([sub()], usage(40)));
  assert.equal(first.kind === 'allowance' && Math.floor(tightest(first.row) ?? -1), 80);
  assert.equal(second.kind === 'allowance' && Math.floor(tightest(second.row) ?? -1), 40);
  assert.match(
    groupsOf(catalog(signedOut as ReturnType<typeof entry>), read([sub()], usage(40)))[0].cells[0]
      .detail,
    /^OpenAI account 2 \u00b7 40% left/,
  );
  assert.match(second.detail, /^OpenAI account 2 \u00b7 40% left/);
  assert.doesNotMatch(first.detail + second.detail, /of 2|available/);

  // Show on rail: off skips an account, on takes a place before accounts that have no choice.
  const named = [
    { id: 'a' },
    { id: 'b', showOnRail: false },
    { id: 'c' },
    { id: 'd', showOnRail: true },
  ];
  assert.deepEqual(
    pickRailCells(named).map((value) => value.id),
    ['a', 'd'],
  );
  // With no more than two accounts, off changes nothing.
  assert.deepEqual(
    pickRailCells([{ id: 'a', showOnRail: false }, { id: 'c' }]).map((value) => value.id),
    ['a', 'c'],
  );

  // Settings, onboarding and the empty thread list providers from RAIL_LINES. With every provider
  // connected the rail draws the same lines, so the pairing and the order cannot drift apart.
  const everyone = groupsOf(
    catalog(
      entry('google', 70),
      entry('xai', 55),
      entry('openai', 80),
      entry('anthropic', 60),
      local,
    ),
    null,
  );
  assert.deepEqual(
    everyone.map((group) => group.cells.map((cell) => cell.family)),
    RAIL_LINES,
  );
  assert.deepEqual(FAMILY_DISPLAY_ORDER, ['google', 'xai', 'openai', 'anthropic', 'local']);
  assert.deepEqual(FAMILY_DISPLAY_ORDER.filter(sharesRailLine), ['google', 'xai']);
});

test('Grok marks partial token and dollar counts as lower bounds', () => {
  const now = Date.parse('2026-12-14T09:00:00.000Z');
  const entry = (extra: Record<string, unknown>) =>
    railFamilies(
      {
        families: [
          {
            family: 'xai',
            connected: true,
            reason: null,
            models: [],
            defaultModel: null,
            remaining: [],
            readAt: null,
            accepts: null,
            optional: true,
            enabled: true,
            metered: {
              today: { turns: 12, tokens: 41_234, ms: 30_000, costTicks: 4_800_000_000 },
              week: { turns: 40, tokens: 150_000, ms: 90_000, costTicks: 16_000_000_000 },
              lastTurnTicks: 384_240_000,
            },
            ...extra,
          },
        ],
      } as never,
      now,
    ).find((value) => value.family === 'xai');
  const missing = entry({});
  assert.ok(missing);
  assert.match(railDetail(missing, null, null), /no current plan reading/);
  assert.deepEqual(missing.consumptionForms, ['41k tok today', '41k tok', '41k']);
  const partial = entry({
    metered: {
      today: {
        turns: 3,
        tokens: 20_000,
        ms: 3_000,
        costTicks: 1_000_000_000,
        tokensPartial: true,
        costPartial: true,
      },
      week: { turns: 3, tokens: 20_000, ms: 3_000, costTicks: 1_000_000_000 },
      lastTurnTicks: null,
    },
  });
  assert.deepEqual(partial?.consumptionForms, ['20k+ tok today', '20k+ tok', '20k+']);
  const absent = { turns: 1, tokens: 0, ms: 10, costTicks: null, tokensPartial: true };
  const unknown = entry({ metered: { today: absent, week: absent, lastTurnTicks: null } });
  assert.ok(unknown);
  assert.deepEqual(unknown.consumptionForms, ['N/A']);
  assert.match(railDetail(unknown, null, null), /token count unavailable/);
  assert.ok(partial);
  assert.match(railDetail(partial, null, null), /at least 20k tokens and 3 turns/);
  assert.match(railDetail(partial, null, null), /at least \$0\.10 today/);
});

test('Grok shows counts and a retry when the weekly reading is missing', () => {
  const now = Date.parse('2026-12-15T13:00:00.000Z');
  const metered = {
    today: { turns: 1, tokens: 21_300, ms: 9_000, costTicks: 400_000_000 },
    week: { turns: 1, tokens: 21_300, ms: 9_000, costTicks: 400_000_000 },
    lastTurnTicks: 400_000_000,
  };
  const row = (extra: Record<string, unknown>) =>
    railFamilies(
      {
        families: [
          {
            family: 'xai',
            connected: true,
            reason: null,
            models: [],
            defaultModel: null,
            remaining: [],
            readAt: null,
            accepts: null,
            optional: true,
            enabled: true,
            ...extra,
          },
        ],
      } as never,
      now,
    ).find((value) => value.family === 'xai');

  const [card] = xaiUsageCards({ remaining: [], metered });
  const text = card?.emptyText ?? '';
  assert.match(text, /21k tokens and 1 turn in CrewKite today, \$0\.04/);
  assert.match(text, /No current Grok plan reading/);
  assert.match(text, /When connected, use Check again in Settings/);
  assert.doesNotMatch(text, /pending|waiting|does not hand|not reported by the client/i);
  assert.doesNotMatch(text, /%/);
  const [bare] = xaiUsageCards({ remaining: [] });
  assert.match(bare?.emptyText ?? '', /No current Grok plan reading/);
  assert.doesNotMatch(bare?.emptyText ?? '', /does not hand/);

  const counted = row({ metered });
  assert.ok(counted);
  assert.equal(counted.consumption, '21k tok today');
  const sentence = railDetail(counted, null, null);
  assert.match(sentence, /21k tokens and 1 turn in CrewKite today/);
  assert.match(sentence, /no current plan reading/);
  assert.match(sentence, /use Check again/);
  assert.doesNotMatch(sentence, /pending|waiting|does not hand|not reported by the client/i);
  assert.doesNotMatch(sentence, /%/);
  const plain = row({});
  assert.ok(plain);
  assert.doesNotMatch(
    railDetail(plain, null, null),
    /pending|waiting|does not hand|not reported by the client/i,
  );
  assert.match(railDetail(plain, null, null), /no current plan reading/);
});
