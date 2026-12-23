import {
  accountName,
  allowanceExhausted,
  type ChatCatalogEntry,
  type ChatCatalogRead,
  type ChatFamily,
  type ChatMetered,
  CONNECTION_COPY,
  type Connection,
  type ConnectionsRead,
  canonicalJson,
  countedMicros,
  isOpenAiLocalEndpoint,
  type LocalHardwareStatus,
  type LocalSetup,
  type Observation,
  type Policy,
  type Route,
  type Snapshot,
  type Spend,
  tightestAllowance,
  type Window,
  windowAppliesTo,
} from '@crewkite/contracts';

import { familyName } from './family-name.ts';
import { formatSize } from './format-size.ts';
import type { UsageCard, UsageReading } from './usage-gauges.tsx';

type Reserve = Policy['reserves'][number];
type UsageReader = Snapshot['usageReaders'][number];

export type UsageGaugeReading = Pick<
  Observation,
  'windowId' | 'semantics' | 'remaining' | 'resetsAt' | 'observedAt' | 'source' | 'confidence'
> & {
  id: string;
  label: string;
  state: Window['state'];
  reserve: Pick<Reserve, 'value' | 'unit'> | null;
  reserveNote: string | null;
};

export type UsageGaugeCard = {
  id: string;
  family: Route['family'];
  label: string;
  scopeLabel: string;
  routeIds: readonly string[];
  fixture: boolean;
  primary: { weekly: UsageGaugeReading | null; fiveHour: UsageGaugeReading | null };
  featured: UsageGaugeReading | null;
  satellites: readonly UsageGaugeReading[];
  reader: UsageReader | null;
  notice: string | null;
};

type Scope = { routes: Route[]; windows: Window[]; fixture: boolean; shared: boolean };
const familyLabels = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  local: 'Local',
  xai: 'Grok',
};
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const windowFacts = (window: Window) => {
  const { routeId: _routeId, ...observation } = window.observation;
  return canonicalJson({ observation, state: window.state });
};
const scopeFacts = (windows: readonly Window[]) =>
  canonicalJson(windows.map(windowFacts).sort(compare));

const newest = (windows: readonly Window[]) =>
  windows
    .map(({ observation }) => observation.observedAt)
    .reduce((left, right) => (Date.parse(right) > Date.parse(left) ? right : left));

function displayState(window: Window, nowMs: number): Window['state'] {
  const observation = window.observation;
  // A snapshot may arrive after the last display tick. Larger clock differences
  // still leave the reading unknown.
  if (Date.parse(observation.observedAt) > nowMs + 60_000) return 'unknown';
  if (observation.resetsAt !== null && Date.parse(observation.resetsAt) <= nowMs)
    return 'reset-pending';
  if (observation.remaining === null) return 'unknown';
  if (window.state === 'fresh' && nowMs - Date.parse(observation.observedAt) > 300000)
    return 'stale';
  return window.state;
}

function readingReserve(
  routeIds: readonly string[],
  observation: Observation,
  reserves: readonly Reserve[] | null,
): Pick<UsageGaugeReading, 'reserve' | 'reserveNote'> {
  if (!reserves) return { reserve: null, reserveNote: null };
  const perRoute = routeIds.map((routeId) =>
    reserves.filter(
      (reserve) => reserve.routeId === routeId && reserve.windowId === observation.windowId,
    ),
  );
  const supplied = perRoute.flat();
  if (supplied.length === 0) return { reserve: null, reserveNote: null };
  const first = supplied[0];
  const same = perRoute.every(
    (values) =>
      values.length === 1 && values[0].unit === first.unit && values[0].value === first.value,
  );
  if (same && observation.remaining?.unit === first.unit)
    return { reserve: { value: first.value, unit: first.unit }, reserveNote: null };
  const reason = !same
    ? 'Route reserves differ or repeat.'
    : observation.remaining === null
      ? 'The reserve unit cannot be matched to an unknown amount.'
      : 'The reserve unit differs from the reported amount.';
  return {
    reserve: null,
    reserveNote: `${reason} ${supplied.map((value) => `${value.routeId}: ${value.value} ${value.unit}`).join('; ')}`,
  };
}

/**
 * The rail's lines, top to bottom, and the providers each one holds. Google and Grok share the G
 * line and every other provider has its own. Settings, onboarding and the empty thread list
 * providers from this table, so the order and the pairing are decided here (ADR 0053 set the
 * first four).
 */
export const RAIL_LINES: readonly (readonly ChatFamily[])[] = [
  ['google', 'xai'],
  ['openai'],
  ['anthropic'],
  ['local'],
];

/**
 * The order a person sees the providers in, everywhere: Google, Grok, OpenAI, Anthropic, Local.
 * Stored data keeps its own order; only what is drawn follows this one.
 */
export const FAMILY_DISPLAY_ORDER: readonly ChatFamily[] = RAIL_LINES.flat();

/** Whether a provider draws beside another on one line, as Google and Grok do. */
export const sharesRailLine = (family: ChatFamily) =>
  RAIL_LINES.some((line) => line.length > 1 && line.includes(family));

/** Sorts anything with a family into the display order. */
export function inDisplayOrder<T extends { family: ChatFamily }>(values: readonly T[]): T[] {
  return [...values].sort(
    (a, b) => FAMILY_DISPLAY_ORDER.indexOf(a.family) - FAMILY_DISPLAY_ORDER.indexOf(b.family),
  );
}

export function nativeUsageClients(
  snapshot: Pick<Snapshot, 'usageReaders'> & {
    nativeProfiles: readonly Pick<
      Snapshot['nativeProfiles'][number],
      'id' | 'family' | 'available' | 'reason'
    >[];
  },
) {
  return FAMILY_DISPLAY_ORDER.map((family) => ({
    family,
    label: familyLabels[family],
    profiles: snapshot.nativeProfiles.filter((profile) => profile.family === family),
    reader: snapshot.usageReaders.find((reader) => reader.family === family) ?? null,
  }));
}

// Plain names for the usage windows the readers report. A window not listed here reads as its ID
// turned into words, so a new one never shows as a raw ID.
const windowNames = new Map([
  ['weekly', 'Weekly'],
  ['five-hour', 'Five-hour'],
  ['gemini-weekly', 'Weekly'],
  ['gemini-5h', 'Five-hour'],
  ['gemini-argon-wtu-weekly', 'Gemini 4 Argon, weekly'],
  // Google keeps a separate allowance, reported as 3p, for the other vendors' models it serves.
  // The gemini windows above are the Gemini models' own.
  ['3p-5h', 'Non-Gemini models, 5 h'],
  ['3p-weekly', 'Non-Gemini models, weekly'],
]);
const windowWords = new Map([
  ['3p', 'Non-Gemini models'],
  ['wtu', ''],
]);

// A per-model window, such as weekly-fable, names the model first: "Fable, weekly".
const modelWindow = /^(weekly|five-hour)-([a-z][a-z0-9.-]*)$/;

// A window whose ID is a limit bucket and a slot, such as main:primary, is named by its length.
const bucketWindow = /^([a-z0-9_.-]+):(primary|secondary)$/i;

/** A window length in words: Weekly, Five-hour, or its hours or days. */
function periodName(seconds: number): string {
  if (seconds === 604_800) return 'Weekly';
  if (seconds === 18_000) return 'Five-hour';
  if (seconds % 86_400 === 0) return `${seconds / 86_400} d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600} h`;
  return `${Math.round(seconds / 60)} min`;
}

/**
 * The name a usage window shows, from its reader's window ID and, when the reader reported it,
 * the window's length in seconds. A bucket and slot ID never shows raw.
 */
export function windowLabel(windowId: string, periodSeconds?: number): string {
  const known = windowNames.get(windowId);
  if (known) return known;
  const bucket = bucketWindow.exec(windowId);
  if (bucket) {
    const length =
      periodSeconds !== undefined
        ? periodName(periodSeconds)
        : bucket[2].toLowerCase() === 'primary'
          ? 'Main window'
          : 'Second window';
    // The plan's own bucket has no suffix. A model's bucket adds its name after an underscore.
    const model = bucket[1].split('_').slice(1).join(' ');
    return model === ''
      ? length
      : `${model[0].toUpperCase()}${model.slice(1)}, ${length.toLowerCase()}`;
  }
  const model = modelWindow.exec(windowId.toLowerCase());
  if (model) {
    const name = model[2].replace(/-/g, ' ');
    return `${name[0].toUpperCase()}${name.slice(1)}, ${model[1] === 'weekly' ? 'weekly' : 'five-hour'}`;
  }
  const words = windowId
    .split(/[-_\s]+/)
    .map((part) => {
      const lower = part.toLowerCase();
      const span = /^(\d+)([hdm])$/.exec(lower);
      if (span) return `${span[1]} ${span[2]}`;
      return windowWords.get(lower) ?? lower;
    })
    .filter((word) => word !== '');
  const text = words.join(' ');
  return text === '' ? windowId : text[0].toUpperCase() + text.slice(1);
}

/** Projection keeps report identity separate from account identity and execution admission. */
export function projectUsagePresentation(
  snapshot: Pick<Snapshot, 'routes' | 'usage' | 'usageReaders' | 'googleMetadataHolds'>,
  reserves: readonly Reserve[] | null,
  nowMs: number,
): UsageGaugeCard[] {
  if (!Number.isFinite(nowMs)) throw new RangeError('Usage display time must be finite.');
  const reader = snapshot.usageReaders.find((value) => value.id === 'google-usage-v1') ?? null;
  const stuck = stuckHolds(snapshot).length > 0;
  const scopes: Scope[] = [];
  for (const route of [...snapshot.routes].sort((a, b) => compare(a.id, b.id))) {
    if (route.family === 'local') continue;
    const windows = snapshot.usage.filter((value) => value.observation.routeId === route.id);
    const groups =
      route.fake || windows.length === 0
        ? [{ windows, fixture: route.fake }]
        : [
            {
              windows: windows.filter((value) => value.observation.source !== 'fixture'),
              fixture: false,
            },
            {
              windows: windows.filter((value) => value.observation.source === 'fixture'),
              fixture: true,
            },
          ].filter((group) => group.windows.length > 0);
    for (const group of groups) scopes.push({ routes: [route], ...group, shared: false });
  }

  const fanouts = new Map<string, Scope>();
  const cards: Scope[] = [];
  for (const scope of scopes) {
    const knownFanout =
      scope.routes[0].family === 'google' &&
      !scope.fixture &&
      !!reader?.lastObservedAt &&
      scope.windows.length > 0 &&
      scope.windows.every(
        ({ observation }) =>
          observation.source === 'client' &&
          observation.confidence === 'reported' &&
          observation.observedAt === reader.lastObservedAt,
      );
    if (!knownFanout) {
      cards.push(scope);
      continue;
    }
    const signature = scopeFacts(scope.windows);
    const previous = fanouts.get(signature);
    if (previous) {
      previous.routes.push(...scope.routes);
      previous.shared = true;
    } else {
      fanouts.set(signature, scope);
      cards.push(scope);
    }
  }
  const googleReports = new Set(
    scopes
      .filter(
        (scope) =>
          scope.routes[0].family === 'google' && !scope.fixture && scope.windows.length > 0,
      )
      .map((scope) => scopeFacts(scope.windows)),
  );

  return cards.map((scope) => {
    const routeIds = scope.routes.map((route) => route.id).sort(compare);
    const family = scope.routes[0].family;
    const id = `${family}:${scope.fixture ? 'fixture' : 'live'}:${routeIds.join(',')}`;
    const occurrences = new Map<string, number>();
    const orderedWindows = [...scope.windows].sort(
      (a, b) =>
        compare(a.observation.windowId, b.observation.windowId) ||
        compare(windowFacts(a), windowFacts(b)),
    );
    const readings = orderedWindows.map((window) => {
      const observation = window.observation;
      const occurrence = occurrences.get(observation.windowId) ?? 0;
      occurrences.set(observation.windowId, occurrence + 1);
      return {
        id: `${id}:${observation.windowId}:${occurrence}`,
        windowId: observation.windowId,
        label: windowLabel(observation.windowId, observation.semantics?.periodSeconds),
        // The gauge withholds it too, which covers the Anthropic card built below.
        remaining: pastReset(observation.resetsAt, nowMs) ? null : observation.remaining,
        resetsAt: observation.resetsAt,
        observedAt: observation.observedAt,
        source: observation.source,
        confidence: observation.confidence,
        ...(observation.semantics ? { semantics: observation.semantics } : {}),
        state: displayState(window, nowMs),
        ...readingReserve(routeIds, observation, reserves),
      };
    });
    const candidates = (periodSeconds: number) =>
      readings.filter(
        ({ semantics }) =>
          semantics?.scope === 'provider' && semantics.periodSeconds === periodSeconds,
      );
    const weekly = candidates(604800);
    const fiveHour = candidates(18000);
    const primary = {
      weekly: weekly.length === 1 ? weekly[0] : null,
      fiveHour: fiveHour.length === 1 ? fiveHour[0] : null,
    };
    // One model pool can take the center dial. Several stay in the auxiliary list; none is
    // promoted. The featured reading stays a satellite too, so a host that does not draw the
    // center dial still shows it.
    const models = readings.filter(({ semantics }) => semantics?.scope === 'model');
    const featured = models.length === 1 ? models[0] : null;
    const notices = scope.fixture ? ['Fixture data. No account allowance is established.'] : [];
    if (readings.length === 0) notices.push('No usage observations.');
    if (weekly.length > 1 || fiveHour.length > 1)
      notices.push('Several windows share a period, so each shows on its own.');
    const before = orderedWindows.filter(({ observation }) =>
      pastReset(observation.resetsAt, nowMs),
    );
    const unavailable = family === 'google' && !!reader && !reader.available;
    if (before.length > 0 && !scope.fixture)
      notices.push(
        family === 'google' && !stuck && !unavailable
          ? `${readAgo(newest(before), nowMs)}, before the quota window reset, so the old percent is hidden until the next quota read replaces it.`
          : `${readAgo(newest(before), nowMs)}, before the reset. ${
              family !== 'google'
                ? 'Refresh reads it again.'
                : stuck
                  ? 'An interrupted Google operation blocks new quota reads. Recovery on the Google card in Settings has the details.'
                  : 'The quota reader is not available.'
            }`,
      );
    if (family === 'google' && !scope.fixture) {
      // A reading from before its reset shows no value, so only a current one stays in view.
      if (unavailable && before.length === 0)
        notices.push('The quota reader is not available. The last readings stay in view.');
      if (googleReports.size > 1)
        notices.push('Google routes report different readings, so each shows on its own.');
    }
    return {
      id,
      family,
      label: familyLabels[family],
      scopeLabel: scope.shared
        ? 'Shared Google reader report'
        : `${scope.fixture ? 'Fixture route' : 'Route'}: ${scope.routes[0].displayName}`,
      routeIds,
      fixture: scope.fixture,
      primary,
      featured,
      satellites: readings.filter((reading) => !Object.values(primary).includes(reading)),
      reader: family === 'google' && !scope.fixture ? reader : null,
      notice: notices.length > 0 ? notices.join(' ') : null,
    };
  });
}

// What each failed usage read was missing. Codes not listed here are shown as they are.
const failedReads = new Map([
  ['no-usage-report', 'The client printed no usage report before it exited.'],
  ['no-result', 'The client exited without a result frame.'],
  [
    'unreadable-report',
    'The usage report in the assistant frame has a rate limit CrewKite cannot read.',
  ],
  ['not-json', 'The client printed a line that is not JSON.'],
  ['client-error', 'The result frame reported an error.'],
  ['usage-unavailable', 'The usage report had no rate limits.'],
  ['unreadable-output', 'An earlier CrewKite version could not read the client output.'],
]);
const nextSteps = new Map([
  [
    'no-usage-report',
    'This can happen when its sign-in has expired or it bills an API key. Run claude auth login in Terminal with your Claude subscription account, then check the Anthropic sign-in. Its reply is below.',
  ],
  ['client-error', 'Check the Anthropic sign-in, then refresh.'],
  ['usage-unavailable', 'Check that the client is signed in with a subscription plan.'],
  ['unreadable-output', 'Refresh to read it again.'],
]);

/** The status line for a failed Anthropic usage read. Null when the read did not fail. */
export function anthropicReadReason(reason: string, clientVersion: string): string | null {
  const failed = failedReads.get(reason);
  if (!failed) return null;
  const version = clientVersion === 'unknown' ? 'the client version' : `client ${clientVersion}`;
  return `Last refresh failed. ${failed} ${nextSteps.get(reason) ?? `Update CrewKite or report ${version}.`}`;
}

const primaryWindows = ['weekly', 'five-hour'];

/** The Anthropic card is built from its reader, not from a route, so it carries its own ID. */
export const ANTHROPIC_USAGE_CARD_ID = 'native-quota:anthropic';

/**
 * The provider a usage card belongs to, so its header can carry that provider's refresh. Route
 * cards map through their scopes; the Anthropic card is its reader's own.
 */
export function usageCardFamily(
  cardId: string,
  scopeFamilies: ReadonlyMap<string, ChatFamily>,
): ChatFamily | undefined {
  return cardId === ANTHROPIC_USAGE_CARD_ID ? 'anthropic' : scopeFamilies.get(cardId);
}

/** The controller turned the report's used percent into what remains. */
export function anthropicUsageCard(
  snapshot: Pick<Snapshot, 'usageReaders'>,
  nowMs: number,
): UsageCard | null {
  const reader = snapshot.usageReaders.find((value) => value.id === 'anthropic-usage-v1');
  if (!reader) return null;
  const reading = reader.reading;
  const scope = reader.readingScopeHash ?? 'unknown';
  const matching = !!reader.trust && scope === reader.trust.scopeHash;
  const rows: UsageReading[] = (reading?.windows ?? []).map((window, index) => ({
    id: `${index}:${window.windowId}`,
    windowId: window.windowId,
    label: windowLabel(window.windowId),
    remaining: window.remaining,
    state: 'reported',
    // The report carries no observation time of its own. The time CrewKite received it is the
    // newest the reading can be, so the gauge ages from there.
    observedAt: reading?.receivedAt ?? null,
    resetsAt: window.resetsAt,
    source: 'client',
    confidence: 'reported',
    readAt: reading?.receivedAt ?? null,
    note: `Read when CrewKite received the report. The report gives no observation time or cache age. Report scope ${scope}.`,
  }));
  const primary = primaryWindows.flatMap((id) => rows.filter((row) => row.windowId === id));
  // A single per-model window, such as weekly-fable, sits between the two main gauges as a smaller
  // one, the way the Google card shows its model window.
  const models = rows.filter(
    (row) => !primary.includes(row) && modelWindow.test(row.windowId ?? ''),
  );
  const featured = models.length === 1 ? models[0] : null;
  return {
    id: ANTHROPIC_USAGE_CARD_ID,
    title: 'Anthropic subscription',
    // A report read under another sign-in says so. A current one needs no tag.
    tags: matching ? [] : ['May be from an earlier sign-in'],
    // Each gauge says how long ago CrewKite read the report. Details say the report has no time of its own.
    notice: !reading
      ? 'Refresh Anthropic quota to read the native report.'
      : reading.windows.some((window) => pastReset(window.resetsAt, nowMs))
        ? `${readAgo(reading.receivedAt, nowMs)}, before the reset. Refresh reads it again.`
        : undefined,
    primary,
    featured,
    auxiliary: rows.filter((row) => !primary.includes(row) && row !== featured),
    // The client reports extra usage as on only while the account holds a credit balance; with the
    // switch on and no balance it reports off. So the card shows the row when the report says on
    // and leaves it out otherwise, since off can mean either.
    credits: reading?.extraUsage?.is_enabled
      ? [
          {
            id: 'native-extra-usage',
            label: 'Extra usage',
            value: 'On',
            note: 'Paid credits used after the included allowance.',
          },
        ]
      : [],
    emptyText: 'No subscription allowance was reported. Coding allowance remains unknown.',
  };
}

// Percent remaining and the colour at that point, from full to empty: bright green, greenish
// yellow, yellow, orange yellow, orange, orange red, red and deep red. Hue, saturation and
// lightness all move between stops, so readings 10 to 15 points apart look different.
const toneStops: readonly (readonly [number, GaugeTone])[] = [
  [100, { hue: 130, saturation: 68, lightness: 40 }],
  [85, { hue: 88, saturation: 70, lightness: 42 }],
  [70, { hue: 58, saturation: 80, lightness: 44 }],
  [55, { hue: 44, saturation: 88, lightness: 47 }],
  [40, { hue: 32, saturation: 90, lightness: 48 }],
  [25, { hue: 18, saturation: 85, lightness: 47 }],
  [10, { hue: 4, saturation: 78, lightness: 44 }],
  [0, { hue: 0, saturation: 75, lightness: 32 }],
];

export type GaugeTone = { hue: number; saturation: number; lightness: number };

/**
 * The fill colour for a percent remaining as hue, saturation and lightness, linear between stops.
 * One rule for every family, in the desktop and the terminal. Age never changes it.
 */
export function gaugeTone(percentRemaining: number): GaugeTone {
  const percent = Math.min(100, Math.max(0, percentRemaining));
  for (let i = 1; i < toneStops.length; i++) {
    const [low, lowTone] = toneStops[i];
    const [high, highTone] = toneStops[i - 1];
    if (percent >= low) {
      const share = (percent - low) / (high - low);
      const mix = (key: keyof GaugeTone) => lowTone[key] + share * (highTone[key] - lowTone[key]);
      return { hue: mix('hue'), saturation: mix('saturation'), lightness: mix('lightness') };
    }
  }
  return toneStops[toneStops.length - 1][1];
}

/** The hue of `gaugeTone`. */
export const gaugeHue = (percentRemaining: number) => gaugeTone(percentRemaining).hue;
export function gaugeColor(percentRemaining: number) {
  const { hue, saturation, lightness } = gaugeTone(percentRemaining);
  return `hsl(${Math.round(hue)} ${Math.round(saturation)}% ${Math.round(lightness)}%)`;
}

/** A ring past this many minutes without a read is drawn dotted. */
export const GAUGE_DOTTED_AFTER_MIN = 60;

/**
 * Minutes since a reading was taken, or null for a time that cannot be read or lies more than a
 * minute ahead of this clock. The rail, the card and every gauge age a reading through this one
 * rule, so the same reading never shows two ages.
 */
function readingMinutes(readAt: string | null | undefined, nowMs: number): number | null {
  const at = readAt ? Date.parse(readAt) : Number.NaN;
  if (!Number.isFinite(at) || at - nowMs > 60_000) return null;
  return Math.floor(Math.max(0, nowMs - at) / 60_000);
}

// The rail writes "m" for minutes so the line fits beside the reset time.
const ageWords = (minutes: number, short = false) =>
  minutes < 1
    ? 'read just now'
    : minutes < 60
      ? `read ${minutes} ${short ? 'm' : 'min'} ago`
      : minutes < 1440
        ? `read ${Math.floor(minutes / 60)} h ago`
        : `read ${Math.floor(minutes / 1440)} d ago`;

/**
 * A percent read before its window reset says nothing about the allowance now, so the rail, the
 * card and the picker all withhold it. It is never carried over or guessed.
 */
export const pastReset = (resetsAt: string | null | undefined, nowMs: number) =>
  !!resetsAt && Date.parse(resetsAt) <= nowMs;

/**
 * A catalog entry with every percent from before its reset withheld, on this clock. The catalog
 * was read on the controller's clock, and a reset can pass before the next read.
 */
export function currentAllowance<T extends Pick<ChatCatalogEntry, 'remaining'>>(
  entry: T,
  nowMs: number,
): T {
  return {
    ...entry,
    remaining: entry.remaining.map((window) =>
      pastReset(window.resetsAt, nowMs) ? { ...window, percent: null } : window,
    ),
  };
}

/** Holds that need the person. A live operation holds the gate too, and that is normal work. */
export const stuckHolds = (header: Pick<Snapshot, 'googleMetadataHolds'>) =>
  (header.googleMetadataHolds ?? []).filter((row) => row.reason !== 'runtime-active');

/**
 * How old a gauge reading is, as the label under the gauge: "read 4 min ago", "read 2 h ago" or
 * "age unknown". A time that cannot be read, or that lies more than a minute ahead of the clock,
 * is unknown. `dotted` is true once the read is more than 60 minutes old.
 */
export function gaugeAge(
  readAt: string | null | undefined,
  nowMs: number,
): { label: string; dotted: boolean } {
  const minutes = readingMinutes(readAt, nowMs);
  if (minutes === null) return { label: 'age unknown', dotted: false };
  return { label: ageWords(minutes), dotted: minutes > GAUGE_DOTTED_AFTER_MIN };
}

/**
 * How long ago CrewKite read a report, by the gauges' rule. `short` is the rail's form: lower case
 * and "m" for minutes. Null when there is no reading time at all.
 */
export function readAgo(
  readAt: string | null | undefined,
  nowMs: number,
  short = false,
): string | null {
  if (!readAt) return null;
  const minutes = readingMinutes(readAt, nowMs);
  const label = minutes === null ? 'age unknown' : ageWords(minutes, short);
  return short ? label : `${label[0].toUpperCase()}${label.slice(1)}`;
}

export const railConnected = (row: RailFamily) =>
  !row.needsConnect && !row.unavailable && !row.setUp;

/** The smallest percent left for the selected model, or null when none reports one. */
export function tightest(row: RailFamily): number | null {
  if (row.meter) return row.meter.percent;
  const values = row.bars.flatMap((bar) => (bar.percent === null ? [] : [bar.percent]));
  return values.length === 0 ? null : Math.min(...values);
}

/** A span as "4 h 56 min", or "4 h 56 m" when `short` is set for narrow places such as the rail. */
export function formatSpan(ms: number, short = false) {
  const minutes = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 60_000)) : 0;
  const unit = short ? 'm' : 'min';
  if (minutes < 1) return `under 1 ${unit}`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return rest > 0 ? `${hours} h ${rest} ${unit}` : `${hours} h`;
  return `${rest} ${unit}`;
}

const SEP = ' \u00b7 ';

/** The provider's own window name, as the usage record labels it. */
export function windowPhrase(label: string) {
  const lower = (bucketWindow.test(label) ? windowLabel(label) : label).trim().toLowerCase();
  if (lower === 'five-hour') return '5-hour window';
  return lower.endsWith('window') ? lower : `${lower} window`;
}

/** The sentence a line, half or tile speaks on hover, focus and to assistive tech. */
export function railDetail(
  row: RailFamily,
  model: string | null,
  windowLabel: string | null,
  name = familyName(row.family),
) {
  if (!railConnected(row)) return `${name}${SEP}not connected`;
  if (row.family === 'local') {
    const { local } = row;
    const target = [local?.fullName ?? row.localIdle?.toLowerCase() ?? model, row.server]
      .filter(Boolean)
      .join(' on ');
    const context = local ? `${local.context.toLocaleString('en-US')} token context` : null;
    return [name, target, context, 'no allowance'].filter(Boolean).join(SEP);
  }
  if (row.meter) return [name, ...row.meter.windows, row.credit].filter(Boolean).join(SEP);
  if (row.unreported && row.family === 'xai' && row.metered)
    return [
      name,
      `${tokensSaid(row.metered.today)} and ${turnText(row.metered.today.turns)} in CrewKite today`,
      ...dollarParts(row.metered),
      XAI_PLAN_MISSING_SHORT,
    ].join(SEP);
  if (row.unreported)
    return (
      row.family === 'xai' ? [name, XAI_PLAN_MISSING_SHORT] : [name, 'usage not reported']
    ).join(SEP);
  const left = tightest(row);
  const reset =
    row.resetsIn === null ? 'reset time unknown' : `resets in ${formatSpan(row.resetsIn)}`;
  const window = windowLabel ? windowPhrase(windowLabel) : null;
  // The Grok gauge is the plan reading. CrewKite's own counts follow it in dollars.
  const grok =
    row.family === 'xai' && row.metered
      ? [`${tokensSaid(row.metered.today)} today`, ...dollarParts(row.metered).slice(0, 1)]
      : [];
  if (left === 0)
    return [name, 'nothing left', row.credit, reset, window, ...grok].filter(Boolean).join(SEP);
  const percent = left === null ? 'usage unknown' : `${Math.floor(left)}% left`;
  return [name, percent, reset, window, ...grok].filter(Boolean).join(SEP);
}

/** Tokens the way the rail fits them: 950, 41k, 1.2M. Rounded down so a count never grows. */
export function tokenText(tokens: number) {
  if (tokens < 1000) return `${Math.max(0, Math.floor(tokens))}`;
  if (tokens < 1_000_000) return `${Math.floor(tokens / 1000)}k`;
  return `${Math.floor(tokens / 100_000) / 10}M`;
}

/** The Grok client prices a turn in ticks, 1e10 to the dollar. */
export function tickDollars(ticks: number) {
  const dollars = ticks / 1e10;
  return dollars > 0 && dollars < 0.005 ? 'under $0.01' : `$${dollars.toFixed(2)}`;
}

const turnText = (turns: number) => `${turns} ${turns === 1 ? 'turn' : 'turns'}`;

function dollarParts(metered: ChatMetered) {
  const today = dollarsSaid(metered.today);
  return [
    ...(today === null ? [] : [`${today} today`]),
    ...(metered.lastTurnTicks === null ? [] : [`last turn ${tickDollars(metered.lastTurnTicks)}`]),
  ];
}

export type RailBar = { text: string; percent: number | null };
export type RailFamily = {
  family: ChatFamily;
  /** A bar for each period the family reports and one for a window with no length that limits the model, else one. Empty for Local and for a family not connected that has read nothing. */
  bars: RailBar[];
  singlePeriod?: string;
  /** All windows go on hover. Only the tightest one for the selected model sets the bar. */
  meter?: { label: string | null; percent: number | null; windows: string[] };
  server?: string;
  /** The loaded model a Local turn would use. Null when the connected server has none. */
  local?: LocalModel | null;
  /** What a connected Local says in place of a model. */
  localIdle?: string;
  /** The family runs on this computer and reports no allowance. */
  unlimited: boolean;
  /** Milliseconds until the tightest window resets. Null when unknown or already passed. */
  resetsIn: number | null;
  resetPassed: boolean;
  /** Usage reads, but chat waits for Connect in Settings. */
  needsConnect: boolean;
  /** With no endpoint saved, the Connect tile opens the Local card. */
  setUp: boolean;
  /** This computer cannot run the family. The row stays, greyed, and says so. */
  unavailable: boolean;
  read: string | null;
  /** The hardware and model line for Local, with every unknown part left out. */
  detail: string | null;
  /** The client reports no usage. The row names that and draws no bar. */
  unreported: boolean;
  /** What the account's credits say once its included allowance is used up, else null. */
  credit: string | null;
  /** CrewKite's own count of the family's turns. Grok only. */
  metered?: ChatMetered;
  /** What the row says in place of a percent when the plan goes unread, such as 41k tok today. */
  consumption?: string;
  /** The shorter forms of `consumption`, longest first, for a narrow rail. */
  consumptionForms?: string[];
};

// The catalog exposes the same empty window before a read and after an unusable reply.
export const XAI_PLAN_MISSING =
  'No current Grok plan reading. When connected, use Check again in Settings. Reads are limited to once a minute.';

const XAI_PLAN_MISSING_SHORT = 'no current plan reading, use Check again';

type Tally = ChatMetered['today'];

/** Tokens, marked when some turns reported none, so a partial sum never reads as the whole. */
const tokensSaid = (tally: Tally) =>
  tally.tokensPartial && tally.tokens === 0
    ? 'token count unavailable'
    : tally.tokensPartial
      ? `at least ${tokenText(tally.tokens)} tokens`
      : `${tokenText(tally.tokens)} tokens`;

function tokenLabels(tally: Tally) {
  if (tally.tokensPartial && tally.tokens === 0)
    return { consumption: 'N/A', consumptionForms: ['N/A'] };
  const figure = tokenText(tally.tokens) + (tally.tokensPartial ? '+' : '');
  const consumption = `${figure} tok today`;
  return { consumption, consumptionForms: [consumption, `${figure} tok`, figure] };
}

/** Dollars, marked when some turns reported no cost. */
const dollarsSaid = (tally: Tally) =>
  tally.costTicks === null
    ? null
    : `${tally.costPartial ? 'at least ' : ''}${tickDollars(tally.costTicks)}`;

/**
 * The Grok card for Settings and the Usage tab. A plan reading is one weekly dial.
 * Without one the card says what CrewKite counted in tokens and dollars, never as a percent.
 */
export function xaiUsageCards(
  entry: Pick<ChatCatalogEntry, 'remaining' | 'metered'> | null | undefined,
): UsageCard[] {
  const weekly = entry?.remaining.find(
    (window) => window.windowId === 'weekly' && window.percent !== null,
  );
  const metered = entry?.metered;
  const counted = metered
    ? [
        `${tokensSaid(metered.today)} and ${turnText(metered.today.turns)} in CrewKite today`,
        ...(dollarsSaid(metered.today) === null ? [] : [dollarsSaid(metered.today) as string]),
      ].join(', ')
    : null;
  const missing = XAI_PLAN_MISSING;
  if (!weekly || weekly.percent === null)
    return [
      {
        id: 'xai:usage',
        title: 'Grok',
        primary: [],
        emptyText: counted ? `${counted}. ${missing}` : missing,
      },
    ];
  return [
    {
      id: 'xai:usage',
      title: 'Grok',
      ...(counted ? { notice: `${counted}.` } : {}),
      primary: [
        {
          id: 'weekly',
          label: 'Weekly',
          windowId: 'weekly',
          remaining: { unit: 'percent', value: weekly.percent },
          state: 'reported',
          observedAt: weekly.observedAt,
          resetsAt: weekly.resetsAt,
        },
      ],
    },
  ];
}

const barNames = { 'five-hour': '5 h', weekly: 'week' } as const;
const percentText = (percent: number | null) =>
  percent === null ? 'unknown' : `${Math.floor(percent)}%`;

/**
 * What a family's bar says once its included allowance is used up, or null to leave the bar as
 * it is. No credits keeps the empty bar with its own words. A switch the person turned off pauses
 * the rest. The balance shows as the provider wrote it, with no currency.
 */
export function creditText(
  entry: Pick<ChatCatalogEntry, 'remaining' | 'credits' | 'creditSpending'>,
  model: string | null,
): string | null {
  if (entry.creditSpending === undefined || !allowanceExhausted(entry, model)) return null;
  const state = entry.credits?.state;
  if (state === 'none') return 'No credits';
  if (!entry.creditSpending) return 'Credits paused';
  if (state === 'available')
    return entry.credits?.balance ? `Credits ${entry.credits.balance} left` : 'Credits available';
  if (state === 'unlimited') return 'Credits unlimited';
  if (state === 'extra-usage-on') return 'Extra usage on';
  return null;
}

type RailWindow = ChatCatalogEntry['remaining'][number];

function windowDetail(window: RailWindow, nowMs: number) {
  const period =
    window.label === 'weekly' ? 604800 : window.label === 'five-hour' ? 18000 : undefined;
  const title = windowLabel(window.windowId, period);
  const label = title === 'Five-hour' ? '5-hour' : title === 'Weekly' ? 'weekly' : title;
  if (pastReset(window.resetsAt, nowMs)) return `${label} reset passed`;
  const left = window.percent === null ? 'usage unknown' : `${percentText(window.percent)} left`;
  const reset = window.resetsAt
    ? `resets in ${formatSpan(Date.parse(window.resetsAt) - nowMs)}`
    : 'reset time unknown';
  return `${label} ${left}, ${reset}`;
}

function shortWindow(window: RailWindow, single = false) {
  if (
    window.label.toLowerCase() === 'weekly' ||
    window.windowId === 'weekly' ||
    window.windowId === 'gemini-weekly'
  )
    return barNames.weekly;
  if (window.label.toLowerCase() === 'five-hour' || window.windowId === 'five-hour')
    return barNames['five-hour'];
  // A slot without a reported period has only its position. A shared row has 19 px for it.
  const slot = bucketWindow.exec(window.windowId);
  if (slot) return slot[2].toLowerCase() === 'primary' ? 'main' : '2nd';
  return single ? null : windowLabel(window.windowId);
}

/**
 * One row per family, connected or not. A family that is not connected reads its usage when it
 * can, and shows Connect with no bar when it has read nothing.
 * The catalog labels each window five-hour or weekly when it knows the period. Within a period the
 * window with the least left for the family's model wins, so a weekly pool for another model does
 * not count. The reset line follows the tightest window overall, the same one the picker shows.
 */
type RailOptions = {
  modelFor?: (entry: ChatCatalogEntry) => string | null;
  hardware?: LocalHardwareStatus | null;
  localSetup?: LocalSetup | null;
};

export function railFamilies(
  catalog: ChatCatalogRead | null,
  nowMs: number,
  options: RailOptions = {},
): RailFamily[] {
  if (!catalog) return [];
  // Local is on the rail whatever its state, so a machine that never set it up can start there.
  const entries = inDisplayOrder(
    catalog.families.some(({ family }) => family === 'local')
      ? catalog.families
      : [...catalog.families, localPlaceholder],
  );
  return entries
    .filter((listed) => !(listed.optional === true && listed.enabled !== true))
    .map((listed) => railRow(listed, nowMs, options));
}

/** One catalog entry as a rail row. A second account's entry goes through the same reading. */
export function railRow(listed: ChatCatalogEntry, nowMs: number, options: RailOptions): RailFamily {
  const modelFor = options.modelFor ?? ((entry: ChatCatalogEntry) => entry.defaultModel);
  const entry = currentAllowance(listed, nowMs);
  const model = modelFor(entry);
  // A family this computer cannot run keeps its row, greyed, so every computer shows the same
  // four rows in the same order. Today that is Google on Linux.
  const unavailable = entry.reason === 'unsupported-platform';
  // A connected Google setup whose agent is being checked keeps its gauge and asks for nothing.
  const checking = entry.reason === 'client-checking';
  const setUp =
    entry.family === 'local' &&
    !entry.connected &&
    (options.localSetup ? options.localSetup.endpoint === null : entry.needsConnect !== true);
  const unlimited = entry.family === 'local' && entry.remaining.length === 0 && !setUp;
  const reported = entry.remaining.map((window) => window.windowId);
  const applies = entry.remaining.filter((window) => windowAppliesTo(window, model, reported));
  const period = (label: keyof typeof barNames) =>
    tightestAllowance(
      { remaining: applies.filter((window) => window.label.toLowerCase() === label) },
      null,
    );
  const both = (['five-hour', 'weekly'] as const).every((label) =>
    applies.some((window) => window.label.toLowerCase() === label),
  );
  const tightest = tightestAllowance(entry, model);
  const credit = creditText(entry, model);
  // A plan with no five-hour window but a weekly window for one model, such as Anthropic Ultra
  // since 6 November 2026, keeps two lines: the provider's weekly window and that model's. The
  // model window that limits the family's model comes first, else the one with the least left.
  const fiveHour = entry.remaining.some((window) => window.label.toLowerCase() === 'five-hour');
  const weekly = entry.remaining.find(
    (window) => window.windowId === 'weekly' && window.percent !== null,
  );
  const scoped = entry.remaining.filter(
    (window) =>
      window.windowId.startsWith('weekly-') &&
      window.label.toLowerCase() === 'weekly' &&
      window.percent !== null,
  );
  const modelWindow =
    scoped.find((window) => applies.includes(window)) ??
    [...scoped].sort((left, right) => (left.percent ?? 0) - (right.percent ?? 0))[0];
  const pair = !fiveHour && !both && weekly && modelWindow ? [weekly, modelWindow] : null;
  // A slot the provider client reported with no length, such as main:primary, keeps its own name.
  // When it limits the family's model it gets a bar beside the period bars, and the one with the
  // least left wins if there are several. A named pool, such as Google's 3p-5h, is not a slot and
  // gets no bar of its own.
  const periods = (['five-hour', 'weekly'] as const).filter((label) =>
    applies.some((window) => window.label.toLowerCase() === label),
  );
  const unnamed = applies
    .filter(
      (window) =>
        window.percent !== null &&
        bucketWindow.test(window.windowId) &&
        !(periods as readonly string[]).includes(window.label.toLowerCase()),
    )
    .sort((left, right) => (left.percent ?? 0) - (right.percent ?? 0))[0];
  const periodBars = periods.map((label) => {
    const { percent } = period(label);
    return { text: `${barNames[label]} ${percentText(percent)}`, percent };
  });
  const ownBar = unnamed
    ? [
        {
          text: `${windowLabel(unnamed.windowId).split(',')[0] ?? unnamed.windowId} ${percentText(unnamed.percent)}`,
          percent: unnamed.percent,
        },
      ]
    : [];
  // A provider that is not connected and has read nothing keeps its row with Connect, so the
  // rail shows one gauge per provider. It has no bar to draw yet. Google reads its quota only
  // once it is connected, so until then its row is Connect alone, whatever an older read left.
  const unread =
    entry.family !== 'local' &&
    !entry.connected &&
    !checking &&
    (entry.family === 'google' || !entry.remaining.some((window) => window.percent !== null));
  const unreported =
    entry.family === 'xai' && !entry.remaining.some((window) => window.percent !== null);
  const bars: RailBar[] =
    unreported || unlimited || setUp || unread || unavailable
      ? []
      : credit
        ? [{ text: credit, percent: tightest.percent }]
        : both
          ? [...periodBars, ...ownBar]
          : pair
            ? [
                ...pair.map((window, index) => ({
                  text: `${index === 0 ? barNames.weekly : (windowLabel(window.windowId).split(',')[0] ?? window.windowId)} ${percentText(window.percent)}`,
                  percent: window.percent,
                })),
                ...ownBar,
              ]
            : periods.length === 1 && unnamed
              ? [...periodBars, ...ownBar]
              : [
                  {
                    text:
                      tightest.percent === null
                        ? 'unknown'
                        : `${percentText(tightest.percent)} left`,
                    percent: tightest.percent,
                  },
                ];
  const until = tightest.resetsAt ? Date.parse(tightest.resetsAt) - nowMs : null;
  const endpoint = entry.family === 'local' ? options.localSetup?.endpoint : null;
  // At zero the reset can be unknown or too long for a shared row. Keep it in the tooltip.
  const showWindow =
    (entry.remaining.length > 1 || tightest.percent === 0) &&
    bars.length > 0 &&
    (entry.family === 'google' || entry.family === 'openai' || entry.family === 'anthropic');
  const shown = applies.find(
    (window) => window.percent !== null && window.percent === tightest.percent,
  );
  // A single window keeps its own tooltip, including Grok's turn counts.
  const single = !showWindow && shown && bars.length ? shortWindow(shown, true) : null;
  return {
    family: entry.family,
    bars,
    ...(single ? { singlePeriod: single } : {}),
    ...(endpoint ? { server: isOpenAiLocalEndpoint(endpoint) ? endpoint : 'LM Studio' } : {}),
    ...(entry.family === 'local' && entry.connected
      ? {
          local: loadedLocalModel(options.localSetup, model),
          localIdle: !options.localSetup?.observation
            ? 'Models not read yet'
            : options.localSetup.observation.residentLlms > 0
              ? 'No usable model'
              : 'No model loaded',
        }
      : {}),
    ...(showWindow
      ? {
          meter: {
            label: shown ? shortWindow(shown) : null,
            percent: tightest.percent,
            windows: entry.remaining.map((window) => windowDetail(window, nowMs)),
          },
        }
      : {}),
    unlimited,
    resetsIn: until !== null && until > 0 ? until : null,
    resetPassed: until !== null && until <= 0,
    needsConnect: !entry.connected && !setUp && !unavailable && !checking,
    unavailable,
    setUp,
    unreported,
    ...(entry.family === 'xai' && entry.metered
      ? {
          metered: entry.metered,
          ...tokenLabels(entry.metered.today),
        }
      : {}),
    read: readAgo(entry.readAt, nowMs, true),
    detail:
      entry.family === 'local'
        ? localFacts(options.hardware, options.localSetup, entry.lastTurnStats).line
        : null,
    credit,
  };
}

type Money = { amountMicros: number; currency: string };
const money = ({ amountMicros, currency }: Money) => {
  const format = (micros: number) =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(micros / 1_000_000);
  // A cost below a cent still cost something, so it never rounds to zero.
  return amountMicros > 0 && amountMicros < 10_000
    ? `under ${format(10_000)}`
    : format(amountMicros);
};
const day = (at: string) =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/**
 * What an API connection's spend says on the rail. Reported, estimated and unreported each keep
 * their own words and are never added up, and a cost nothing reported never reads as zero. A
 * price-table estimate names the day its prices were read.
 */
export function spendText(spend: Spend | null): string {
  if (!spend) return 'No turns yet';
  const turns = spend.unreportedTurns;
  return [
    spend.reported && `${money(spend.reported)} reported`,
    spend.estimated &&
      `${estimateText(spend.estimated)} estimated${spend.estimated.basis === 'price-table' ? ` from ${day(spend.estimated.at)} prices` : ''}`,
    turns > 0 && `${CONNECTION_COPY.spendNotReported} for ${turns} turn${turns === 1 ? '' : 's'}`,
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * A dollar amount typed into a budget field, in millionths of a dollar. It takes "50", "$50.5" or
 * "1,250.00". Null for anything else, for zero and for more than two decimals: a budget of zero
 * would refuse every turn, which is what Disconnect is for.
 */
export function parseDollars(text: string): number | null {
  const match = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  const micros =
    Number(match[1].replaceAll(',', '')) * 1_000_000 +
    Number((match[2] ?? '').padEnd(2, '0')) * 10_000;
  return micros > 0 && Number.isSafeInteger(micros) ? micros : null;
}

/** A budget in whole dollars when it is one, otherwise with cents. */
export const budgetDollars = (micros: number) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: micros % 1_000_000 === 0 ? 0 : 2,
  }).format(micros / 1_000_000);

// Whole dollars, rounded down so a figure never reaches its budget before the spend does. Under a
// dollar is still something.
const wholeDollars = (micros: number) =>
  micros > 0 && micros < 1_000_000
    ? '<$1'
    : `$${Math.floor(micros / 1_000_000).toLocaleString('en-US')}`;

// A one-cent budget needs a smaller unit than a whole dollar. Keep the same round-down rule.
function estimateText(value: Money) {
  const { amountMicros, currency } = value;
  return currency === 'USD' && amountMicros >= 10_000 && amountMicros < 1_000_000
    ? budgetDollars(Math.floor(amountMicros / 10_000) * 10_000)
    : money(value);
}

function estimatedDollars(micros: number) {
  if (micros > 0 && micros < 10_000)
    return { short: '<$0.01', long: 'Under $0.01', amount: 'Under $0.01' };
  const amount =
    micros > 0 && micros < 1_000_000
      ? estimateText({ amountMicros: micros, currency: 'USD' })
      : wholeDollars(micros);
  return { short: `~${amount}`, long: `About ${amount}`, amount };
}

/** The day the month after `month` (YYYY-MM) starts, such as "1 January". */
export function nextMonthStart(month: string): string {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 1)).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
}

/** Where one API connection stands against its budget and the cap this month. */
export type ApiBudgetState = {
  /** This month's spend. Null when no turn ended there this month. */
  spend: Spend | null;
  counted: number;
  budget: number | null;
  cap: number | null;
  capCounted: number;
  /** Spend over budget, from 0 to 1. Null without a budget. */
  fill: number | null;
  tone: 'normal' | 'warning' | 'limit';
  /** What stops the next turn there, the connection's own budget first. */
  reached: 'budget' | 'cap' | null;
  /** The month as YYYY-MM. Null from a controller that keeps no budgets. */
  month: string | null;
};

const toneOf = (used: number): ApiBudgetState['tone'] =>
  used >= 1 ? 'limit' : used >= 0.8 ? 'warning' : 'normal';

/**
 * One API connection against its budget and the cap. At 80 percent of either the state warns,
 * and at 100 percent the next turn there is refused. A controller that keeps no budgets has only
 * the all-time spend, and the state carries no month.
 */
export function apiBudgetState(read: ConnectionsRead | null, connectionId: string): ApiBudgetState {
  const budgets = read?.budgets;
  const row = budgets?.connections.find((value) => value.connectionId === connectionId);
  const spend = budgets
    ? (row?.spend ?? null)
    : (read?.spend.find((value) => value.connectionId === connectionId)?.spend ?? null);
  const counted = countedMicros(spend);
  const budget = row?.usdMicros ?? null;
  const cap = budgets?.capUsdMicros ?? null;
  const capCounted = countedMicros(budgets?.total ?? null);
  const own = budget === null ? 0 : counted / budget;
  const all = cap === null ? 0 : capCounted / cap;
  return {
    spend,
    counted,
    budget,
    cap,
    capCounted,
    fill: budget === null ? null : Math.min(1, own),
    tone: toneOf(Math.max(own, all)),
    reached: own >= 1 ? 'budget' : all >= 1 ? 'cap' : null,
    month: budgets?.month ?? null,
  };
}

/** The cap over every API connection read as one budget over the month's whole API spend. */
export function capBudgetState(read: ConnectionsRead | null): ApiBudgetState {
  const spend = read?.budgets?.total ?? null;
  const cap = read?.budgets?.capUsdMicros ?? null;
  const counted = countedMicros(spend);
  const used = cap === null ? 0 : counted / cap;
  return {
    spend,
    counted,
    budget: cap,
    cap: null,
    capCounted: counted,
    fill: cap === null ? null : Math.min(1, used),
    tone: toneOf(used),
    reached: used >= 1 ? 'budget' : null,
    month: read?.budgets?.month ?? null,
  };
}

/**
 * One API cell's figure. `forms` runs from the fullest to the shortest, and a cell draws the first
 * that fits before it truncates. `long` is the hover sentence. A budget shows as spend over budget
 * with a fill. Estimates below a dollar keep the cents. Turns nobody priced read as a count.
 */
export function apiFigure(state: ApiBudgetState): {
  forms: string[];
  compact: string[];
  long: string;
  fill: number | null;
  tone: ApiBudgetState['tone'];
} {
  const { spend, counted, budget, cap, capCounted, month } = state;
  const turns = spend?.unreportedTurns ?? 0;
  const priced = !!spend && (spend.reported !== null || spend.estimated !== null);
  const estimated = spend?.estimated && estimatedDollars(counted);
  const amount = estimated
    ? estimated.short
    : priced
      ? money({ amountMicros: counted, currency: 'USD' })
      : '$0';
  const short = estimated ? amount : wholeDollars(counted);
  const of = (text: string) => (budget === null ? [text] : [`${text} / ${budgetDollars(budget)}`]);
  const tight = (text: string) => (budget === null ? [] : [`${text}/${budgetDollars(budget)}`]);
  const forms =
    !priced && turns > 0
      ? [`${turns} turn${turns === 1 ? '' : 's'}`]
      : // With a budget the last form is the spend alone. Its tone and hover still carry the budget.
        [...new Set([...of(amount), ...of(short), ...tight(short), short])];
  const when = month ? 'this month' : 'so far';
  const after = month ? nextMonthStart(month) : 'next month';
  const basis =
    spend?.estimated?.basis === 'price-table'
      ? `estimated from ${day(spend.estimated.at)} prices`
      : 'estimated by the client';
  const parts = [
    !spend
      ? `No turns ${when}`
      : !priced
        ? `${turns} turn${turns === 1 ? '' : 's'} ${when}`
        : spend.reported && spend.estimated
          ? `${money(spend.reported)} reported and ${estimateText(spend.estimated)} ${basis} ${when}`
          : estimated
            ? `${estimated.long} ${when}, ${basis}`
            : `${amount} ${when}`,
    turns > 0 &&
      `${CONNECTION_COPY.spendNotReported} by the client${priced ? ` for ${turns} turn${turns === 1 ? '' : 's'}` : ''}`,
    budget === null
      ? 'no budget'
      : state.reached === 'budget'
        ? `budget of ${budgetDollars(budget)} reached, new turns are refused until ${after}`
        : `${Math.floor((counted / budget) * 100)}% of the ${budgetDollars(budget)} budget`,
    cap !== null &&
      state.reached !== 'budget' &&
      capCounted >= cap * 0.8 &&
      (capCounted >= cap
        ? `cap of ${budgetDollars(cap)} on all API connections reached, new turns are refused until ${after}`
        : `${Math.floor((capCounted / cap) * 100)}% of the ${budgetDollars(cap)} cap on all API connections`),
  ];
  return {
    forms,
    compact: !priced && turns > 0 ? [...forms, `${turns}t`] : [...new Set([amount, short])],
    long: parts.filter(Boolean).join(SEP),
    fill: state.fill,
    tone: state.tone,
  };
}

/**
 * The budget line in Settings and the CLI: this month's spend, the budget or the cap, and what
 * happens at it. `what` names the limit the state holds in `budget`.
 */
export function budgetLine(state: ApiBudgetState, what: 'budget' | 'cap' = 'budget'): string {
  const after = state.month ? nextMonthStart(state.month) : 'next month';
  const spent = state.spend === null ? '$0' : apiFigure({ ...state, budget: null }).forms[0];
  const unpriced = state.spend !== null && state.counted === 0 && state.spend.unreportedTurns > 0;
  const head = unpriced
    ? `${spent} this month, spend not reported by the client.`
    : state.spend?.estimated && state.spend.reported
      ? `${spent} this month, including estimates.`
      : state.spend?.estimated
        ? `${estimatedDollars(state.counted).amount} estimated this month.`
        : `${spent} spent this month.`;
  const where = what === 'cap' ? 'on API connections' : 'here';
  if (state.reached === 'budget' && state.budget !== null)
    return `${head} The ${budgetDollars(state.budget)} ${what} is reached. New turns ${where} are refused until ${after} or a higher ${what}.`;
  if (state.reached === 'cap' && state.cap !== null)
    return `${head} The ${budgetDollars(state.cap)} cap on all API connections is reached. New turns are refused until ${after} or a higher cap.`;
  if (state.budget === null) return `${head} No ${what} set.`;
  return `${head} ${Math.floor((state.counted / state.budget) * 100)}% of the ${budgetDollars(state.budget)} ${what}.`;
}

type Candidate = { cell: RailCell; showOnRail?: boolean };

export type RailCell =
  | {
      kind: 'allowance';
      key: string;
      family: ChatFamily;
      /** 2 draws the numeral on the mark. Null for a family's first sign-in. */
      account: 1 | 2 | null;
      row: RailFamily;
      /** The hover sentence, which is also the accessible name. */
      detail: string;
      /** A turn is running here now. Only Local sets it. */
      running?: true;
    }
  | {
      kind: 'api';
      key: string;
      family: ChatFamily;
      connectionId: string;
      label: string;
      figure: ReturnType<typeof apiFigure>;
      detail: string;
    };

export function apiAccountLabel(connection: Connection, read: ConnectionsRead | null) {
  const duplicate = read?.connections.some(
    (other) =>
      other.connectionId !== connection.connectionId &&
      other.family === connection.family &&
      other.billingMode === 'api' &&
      other.label === connection.label,
  );
  const label = connection.label ?? CONNECTION_COPY.apiLabel;
  return duplicate ? `${label} · ${connection.connectionId.slice(-6)}` : label;
}

/** An API connection's cell: this month's spend against its budget, never an allowance. */
export function apiCell(
  family: ChatFamily,
  connection: Connection,
  read: ConnectionsRead | null,
): Extract<RailCell, { kind: 'api' }> {
  const figure = apiFigure(apiBudgetState(read, connection.connectionId));
  const label = apiAccountLabel(connection, read);
  return {
    kind: 'api',
    key: connection.connectionId,
    family,
    connectionId: connection.connectionId,
    label,
    figure,
    // The hover and the accessible name say API billing even under the person's own label.
    detail: [
      familyName(family),
      connection.label ? `${label} (${CONNECTION_COPY.apiLabel})` : label,
      figure.long,
      'runs only where you assign it',
    ].join(SEP),
  };
}

/** One rail line: the G pair or one of O, A and L. It holds one cell or two. */
export type RailGroup = { key: 'google' | 'openai' | 'anthropic' | 'local'; cells: RailCell[] };

const RAIL_CELLS_MAX = 2;

/** Explicit choices win. Live turns take idle places, with subscriptions first on ties.
 * Keep the original order within the chosen pair so an account never jumps ahead of its peer.
 */
export function pickRailCells<T extends { showOnRail?: boolean; active?: boolean }>(
  candidates: readonly T[],
): T[] {
  if (candidates.length <= RAIL_CELLS_MAX) return [...candidates];
  const eligible = candidates.filter((candidate) => candidate.showOnRail !== false);
  const rank = (candidate: T) => (candidate.showOnRail ? 2 : candidate.active ? 1 : 0);
  const chosen = eligible.toSorted((a, b) => rank(b) - rank(a)).slice(0, RAIL_CELLS_MAX);
  return eligible.filter((candidate) => chosen.includes(candidate));
}

function shownWindow(entry: Pick<ChatCatalogEntry, 'remaining'>, row: RailFamily) {
  const left = tightest(row);
  const windows = entry.remaining.filter((window) => window.percent !== null);
  return (
    windows.find((window) => window.percent === left) ??
    windows.reduce<(typeof windows)[number] | null>(
      (best, window) =>
        best === null || (window.percent ?? 100) < (best.percent ?? 100) ? window : best,
      null,
    )
  );
}

/**
 * The rail's lines in GOAL order, each with the cells it draws. G pairs Google and Grok, and O and
 * A pair any two of their accounts, so the three go through one path. A signed-out or
 * disconnected account has no cell, and the other takes the full line. A provider with only API
 * connections draws a real line. A family with no cell shows Connect and is left out here.
 */
export function railGroups(
  rows: readonly RailFamily[],
  catalog: ChatCatalogRead | null,
  read: ConnectionsRead | null,
  nowMs: number,
  options: RailOptions & { localModel?: string | null } = {},
): RailGroup[] {
  const byFamily = new Map(rows.map((row) => [row.family, row]));
  const entryOf = (family: ChatFamily) => catalog?.families.find((item) => item.family === family);
  const detailOf = (
    row: RailFamily,
    entry: Pick<ChatCatalogEntry, 'remaining'> | undefined,
    name?: string,
    account = false,
  ) => {
    // Only an OpenAI or Anthropic account says its reading is waiting on a new one.
    if (account && !row.meter && railConnected(row) && row.resetPassed && tightest(row) === null)
      return [name ?? familyName(row.family), 'reset passed', 'waiting for a new reading'].join(
        SEP,
      );
    const current = entry ? currentAllowance(entry, nowMs) : undefined;
    return railDetail(
      row,
      options.localModel ?? null,
      current ? (shownWindow(current, row)?.label ?? null) : null,
      name,
    );
  };
  const own = (family: ChatFamily, account: 1 | null = null, name?: string): RailCell[] => {
    const row = byFamily.get(family);
    if (!row || !railConnected(row)) return [];
    return [
      {
        kind: 'allowance',
        key: family,
        family,
        account,
        row,
        detail: detailOf(row, entryOf(family), name, family === 'openai' || family === 'anthropic'),
      },
    ];
  };
  const groups: RailGroup[] = [];
  const push = (key: RailGroup['key'], cells: RailCell[]) => {
    if (cells.length > 0) groups.push({ key, cells });
  };
  const active = new Set(read?.activeRoutes);
  for (const family of ['google', 'openai', 'anthropic'] as const) {
    const primary = entryOf(family);
    const connections = (read?.connections ?? []).filter(
      (connection) => connection.family === family && connection.readiness === 'ready',
    );
    const second = connections.find((connection) => connection.billingMode === 'subscription');
    const name = (account: 1 | 2) => accountName(familyName(family), account);
    const candidates: Candidate[] = own(
      family,
      second ? 1 : null,
      second ? name(1) : undefined,
    ).map((cell) => ({ cell }));
    if (family === 'google') candidates.push(...own('xai').map((cell) => ({ cell })));
    if (second && primary) {
      const usage = read?.usage?.find((item) => item.connectionId === second.connectionId);
      const readAt = usage?.readAt ?? null;
      const entry: ChatCatalogEntry = {
        ...primary,
        connected: true,
        reason: null,
        remaining: usage?.windows ?? [],
        readAt,
        credits: usage?.credits ?? null,
        creditSpending: second.creditSpending ?? false,
      };
      const row = railRow(entry, nowMs, options);
      candidates.push({
        cell: {
          kind: 'allowance',
          key: second.connectionId,
          family,
          account: 2,
          row,
          detail: detailOf(row, entry, name(2), true),
        },
        showOnRail: second.showOnRail,
      });
    }
    for (const connection of connections.filter((value) => value.billingMode === 'api'))
      candidates.push({
        cell: apiCell(family, connection, read),
        showOnRail: connection.showOnRail,
      });
    push(
      family,
      pickRailCells(
        candidates.map((candidate) => ({ ...candidate, active: active.has(candidate.cell.key) })),
      ).map(({ cell }) => cell),
    );
  }
  push(
    'local',
    own('local').map((cell) =>
      active.has('local')
        ? { ...cell, running: true, detail: `${cell.detail}${SEP}running` }
        : cell,
    ),
  );
  return groups;
}

/** A family with a ready account stays off Connect even when its gauge is hidden. */
export function railWaiting(
  rows: readonly RailFamily[],
  connections: readonly Connection[],
  order: readonly ChatFamily[],
): ChatFamily[] {
  return order.filter((family) => {
    const row = rows.find((value) => value.family === family);
    return (
      row &&
      !railConnected(row) &&
      !row.unavailable &&
      !connections.some((value) => value.family === family && value.readiness === 'ready')
    );
  });
}

export function railConnect(
  rows: readonly RailFamily[],
  connections: readonly Connection[],
  hide: boolean,
) {
  const waiting = railWaiting(rows, connections, FAMILY_DISPLAY_ORDER);
  const tiles: (ChatFamily | 'shared-g')[] =
    waiting.includes('google') && waiting.includes('xai')
      ? ['shared-g', ...waiting.filter((family) => !sharesRailLine(family))]
      : waiting;
  const connected =
    rows.some(railConnected) || connections.some((value) => value.readiness === 'ready');
  return { tiles, visibility: !connected ? 'fixed' : hide ? 'hidden' : 'shown' };
}

// A catalog that predates Local, or one read before it, still gets a Local row.
const localPlaceholder: ChatCatalogEntry = {
  family: 'local',
  connected: false,
  reason: 'not-configured',
  models: [],
  defaultModel: null,
  remaining: [],
  readAt: null,
  accepts: null,
};

type LocalModel = {
  name: string;
  /** The name with its quantization, for the hover. */
  fullName: string;
  /** Tokens, from the selected window or the loaded instance. */
  context: number;
  /** What the rail writes, longest first. */
  forms: string[];
};

/** A context window the way model names write it: 8k, 128k, 1M. */
export function contextText(tokens: number) {
  const unit = tokens % 1024 === 0 ? 1024 : 1000;
  if (tokens < unit) return `${tokens}`;
  if (tokens < unit * unit) return `${Math.floor(tokens / unit)}k`;
  return `${Math.floor((tokens * 10) / (unit * unit)) / 10}M`;
}

/**
 * The loaded model a Local turn would use: the chosen one, else the selected one, else the first
 * loaded, which is the order the Local adapter follows when the chosen model is not loaded.
 */
export function loadedLocalModel(
  setup: LocalSetup | null | undefined,
  model: string | null,
): LocalModel | null {
  const loaded =
    setup?.observation?.models.filter((choice) => choice.state === 'loaded-eligible') ?? [];
  const selected = loaded.find((choice) => choice.selectionId === setup?.selection?.selectionId);
  const choice = loaded.find((value) => value.identity.modelKey === model) ?? selected ?? loaded[0];
  const context =
    (choice === selected ? setup?.contextTokens : null) ?? choice?.contextLength ?? null;
  if (!choice || context === null) return null;
  const { displayName: name, quantization } = choice.identity;
  return {
    name,
    fullName: [name, quantization?.name].filter(Boolean).join(' '),
    context,
    forms: [`${name}${SEP}${contextText(context)}`, name],
  };
}

/**
 * What the machine and the loaded model report, for the Local card rows and the rail hover. A
 * part the controller has not observed stays null and drops out of the line.
 */
export function localFacts(
  hardware: LocalHardwareStatus | null | undefined,
  setup: LocalSetup | null | undefined,
  stats: ChatCatalogEntry['lastTurnStats'],
) {
  const loaded = setup?.observation?.models.filter((choice) => choice.state === 'loaded-eligible');
  const choice =
    loaded?.find((value) => value.selectionId === setup?.selection?.selectionId) ?? null;
  const total = hardware?.totalMemoryBytes ?? null;
  const free = hardware?.availableMemoryBytes ?? null;
  const name = choice
    ? [choice.identity.displayName, choice.identity.quantization?.name].filter(Boolean).join(' ')
    : null;
  const facts = {
    processor: hardware?.cpuModel ?? hardware?.gpuModel ?? null,
    gpu: hardware?.gpuCores ? `${hardware.gpuCores} GPU cores` : null,
    memory:
      total === null
        ? null
        : `${formatSize(total)} memory${free === null ? '' : `, ${formatSize(free)} available`}`,
    model: choice
      ? [
          name,
          formatSize(choice.identity.sizeBytes),
          choice.contextLength === null
            ? null
            : `${choice.contextLength.toLocaleString('en-US')} context`,
        ]
          .filter(Boolean)
          .join(', ')
      : null,
    speed:
      stats?.tokensPerSecond == null ? null : `${stats.tokensPerSecond.toFixed(1)} tok/s last turn`,
  };
  const parts = Object.values(facts).filter((value): value is string => value !== null);
  return { ...facts, line: parts.length ? parts.join(' · ') : null };
}
