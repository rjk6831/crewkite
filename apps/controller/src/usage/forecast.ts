import { FORECAST_MIN_SAMPLES, type UsageForecastEntry } from '@crewkite/contracts';

// The usage forecast (ADR 0069). Every function here is pure: the turn usage log gathers the
// samples and the pairs, and these turn them into a range. Nothing here asks a model, and nothing
// fills a gap with a guess. Too few samples is no history, and a percent per token that the
// readings cannot pin down is no fit.

/** One past slice or send on one model and effort: its tokens, and its percent where it stood. */
export type UsageSample = { tokens: number | null; percent: number | null };

/** One turn's usage pair on one window: the readings on each side, and its tokens. */
export type CalibrationPair = {
  before: { value: number; at: string };
  after: { value: number; at: string };
  tokens: number;
};

/** Percent of the window per token, as an interval. */
export type Rate = { low: number; high: number };

export type Forecast = UsageForecastEntry['forecast'];

/**
 * The p-th quantile of the values, interpolated between the two nearest ranks (Hyndman and Fan
 * type 7, what most spreadsheets compute). For five values the 25th percentile is the second
 * smallest and the 75th the fourth.
 */
export function percentile(values: readonly number[], p: number): number {
  if (!values.length) throw new RangeError('A percentile needs at least one value.');
  const sorted = [...values].sort((left, right) => left - right);
  const rank = (sorted.length - 1) * p;
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

/** The fewest pairs a percent per token is fitted from. */
export const MIN_PAIRS = FORECAST_MIN_SAMPLES;

/**
 * Percent of the window per token, from one account's pairs on one window and model, oldest
 * first. Each reading is a whole percent, so each can be off by up to one. Pairs that share a
 * reading, one's closing reading being the next one's opening reading, form a chain whose sum
 * telescopes, so a chain carries one unit of error however many turns it spans. With D the
 * percent the pairs used, T their tokens and q the chains, the rate lies in [(D - q) / T,
 * (D + q) / T], floored at zero. The interval bounds the account's average rate over these pairs
 * and nothing more. It is fitted only from MIN_PAIRS pairs or more, only when the error is at
 * most a quarter of what was used (D >= 4q), and only when it reproduces every pair: its tokens
 * times the interval must reach within one percent, the pair's own resolution, of what the pair
 * used. A turn that spent far more or less per token than the rest means one rate does not
 * describe the account, so there is no fit. Otherwise it is null.
 */
export function fitRate(pairs: readonly CalibrationPair[]): Rate | null {
  if (pairs.length < MIN_PAIRS) return null;
  let used = 0;
  let tokens = 0;
  let chains = 0;
  pairs.forEach((pair, index) => {
    used += pair.before.value - pair.after.value;
    tokens += pair.tokens;
    const previous = pairs[index - 1];
    const continues =
      previous !== undefined &&
      previous.after.value === pair.before.value &&
      previous.after.at === pair.before.at;
    if (!continues) chains += 1;
  });
  if (tokens <= 0 || used < 4 * chains) return null;
  const rate = { low: Math.max(0, (used - chains) / tokens), high: (used + chains) / tokens };
  const reproduces = pairs.every((pair) => {
    const spent = pair.before.value - pair.after.value;
    return pair.tokens * rate.low <= spent + 1 && pair.tokens * rate.high >= spent - 1;
  });
  return reproduces ? rate : null;
}

/**
 * The forecast for `planned` slices or sends from past samples of the same key. With a rate and
 * enough samples with tokens: the 25th to the 75th percentile of their tokens, times the rate's
 * low and high ends, times `planned`. Without a rate: the same percentiles of the samples' own
 * measured percent, labelled as whole-percent readings. Too few samples either way is no
 * history, with the count that fell short.
 */
export function forecastOf(
  samples: readonly UsageSample[],
  planned: number,
  rate: Rate | null,
): Forecast {
  const tokens = samples.flatMap((sample) => (sample.tokens === null ? [] : [sample.tokens]));
  if (rate && tokens.length >= FORECAST_MIN_SAMPLES)
    return {
      kind: 'range',
      low: planned * percentile(tokens, 0.25) * rate.low,
      high: planned * percentile(tokens, 0.75) * rate.high,
      samples: tokens.length,
      basis: 'tokens',
    };
  const percents = samples.flatMap((sample) => (sample.percent === null ? [] : [sample.percent]));
  if (percents.length >= FORECAST_MIN_SAMPLES)
    return {
      kind: 'range',
      low: planned * percentile(percents, 0.25),
      high: planned * percentile(percents, 0.75),
      samples: percents.length,
      basis: 'readings',
    };
  return { kind: 'no-history', samples: rate ? tokens.length : percents.length };
}

/** One part of a provider's forecast, with the window its percents are of. */
export type ForecastPart = { forecast: Forecast; window: string | null };

/**
 * One provider's forecast from the forecasts of each model and effort it runs, with the window
 * the sum is of. The ranges add up. One part with no history makes the whole no history, since a
 * sum missing a part would read low, and it shows the count of the part furthest from enough.
 * Ranges of different windows cannot add up either, so the forecast names those windows. A range
 * shows the smallest part's count, and its basis is readings when any part came from readings.
 */
export function combine(parts: readonly ForecastPart[]): ForecastPart {
  const none = (samples: number): ForecastPart => ({
    forecast: { kind: 'no-history', samples },
    window: null,
  });
  if (!parts.length) return none(0);
  const short = parts.flatMap(({ forecast }) => (forecast.kind === 'no-history' ? [forecast] : []));
  if (short.length) return none(Math.min(...short.map((part) => part.samples)));
  const ranges = parts.flatMap(({ forecast }) => (forecast.kind === 'range' ? [forecast] : []));
  const windows = [...new Set(parts.flatMap(({ window }) => (window === null ? [] : [window])))];
  if (windows.length > 1)
    return {
      forecast: { kind: 'mixed-windows', windows: windows.sort().slice(0, 6) },
      window: null,
    };
  return {
    forecast: {
      kind: 'range',
      low: ranges.reduce((sum, part) => sum + part.low, 0),
      high: ranges.reduce((sum, part) => sum + part.high, 0),
      samples: Math.min(...ranges.map((part) => part.samples)),
      basis: ranges.some((part) => part.basis === 'readings') ? 'readings' : 'tokens',
    },
    window: parts[0].window,
  };
}
