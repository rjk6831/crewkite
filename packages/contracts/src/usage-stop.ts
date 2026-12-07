import { z } from 'zod';

// A usage stop and the usage forecast (ADR 0069). A stop says when a provider has used enough of
// its allowance for one thread or one crew role, and what happens then. The forecast says how much
// of a provider's allowance the next send or the planned slices took before, from turns CrewKite
// measured. Both read only what the providers report: their usage readings and each client's token
// counts. Nothing here estimates a number, and a value nobody reported stays unknown.

/** A provider's name in the lines a person reads. */
export const familyName: Record<'openai' | 'anthropic' | 'google' | 'local' | 'xai', string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  local: 'Local',
  xai: 'Grok',
};

/** A family with a metered allowance. Local has none, so it takes no limit and no stop. */
export const MeteredFamilySchema = z.enum(['openai', 'anthropic', 'google', 'xai']);
export type MeteredFamily = z.infer<typeof MeteredFamilySchema>;

/**
 * What a stop does once its provider reads at or below its line. In a thread, pause and stop both
 * pause the queue, so no new turn starts until the person runs the next message, and each writes
 * its own line. In a plan, pause opens no new step on that provider while steps on other providers
 * go on, and stop opens no new step at all. handoff moves the step to the next provider the
 * thread's handoff ranking picks, in a thread and in a plan.
 */
export const UsageStopActionSchema = z.enum(['pause', 'handoff', 'stop']);
export type UsageStopAction = z.infer<typeof UsageStopActionSchema>;

/** When `family` reaches `left` percent left of its tightest window, `action` happens. */
export const UsageStopSchema = z.strictObject({
  family: MeteredFamilySchema,
  left: z.number().int().min(1).max(99),
  action: UsageStopActionSchema,
});
export type UsageStop = z.infer<typeof UsageStopSchema>;

/** At most one stop per metered provider. An empty list and no list both mean no stop. */
export const UsageStopsSchema = z
  .array(UsageStopSchema)
  .max(4)
  .refine(
    (stops) => new Set(stops.map((stop) => stop.family)).size === stops.length,
    'A stop names each provider once.',
  );
export type UsageStops = z.infer<typeof UsageStopsSchema>;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * The tokens one turn spent, as its client reported them. Input and output are known together or
 * the turn has none. A cache count the client does not report on its own is null.
 */
export const ChatTurnTokensSchema = z.strictObject({
  input: count,
  output: count,
  cacheRead: count.nullable(),
  cacheWrite: count.nullable(),
});
export type ChatTurnTokens = z.infer<typeof ChatTurnTokensSchema>;

/** A forecast needs this many past slices or sends with the same key, or it shows none. */
export const FORECAST_MIN_SAMPLES = 5;

/**
 * One provider's forecast. `unit` is what one sample is: a plan slice, or everything one send
 * runs. `planned` is how many of them the forecast covers: every slice with a step on the
 * provider, whichever models run them, or one send. A range is the 25th to the 75th percentile of
 * the samples, times the count on each model, in percent of `window`, the window the samples were
 * measured on, named as the rail names it: five-hour, weekly, or the provider's own id. Its basis
 * says where the percent came from: tokens times a percent per token fitted from the account's
 * own readings, or the samples' own readings when no fit holds. Mixed windows means the models'
 * samples were measured on different windows, which add up to no one range.
 */
export const UsageForecastEntrySchema = z.strictObject({
  family: MeteredFamilySchema,
  unit: z.enum(['slice', 'send']),
  planned: z.number().int().min(1).max(64),
  window: z.string().min(1).max(60).nullable(),
  stop: UsageStopSchema.nullable(),
  forecast: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('range'),
      low: z.number().min(0),
      high: z.number().min(0),
      samples: count,
      basis: z.enum(['tokens', 'readings']),
    }),
    z.strictObject({ kind: z.literal('no-history'), samples: count }),
    z.strictObject({
      kind: z.literal('mixed-windows'),
      windows: z.array(z.string().min(1).max(60)).min(2).max(6),
    }),
  ]),
});
export type UsageForecastEntry = z.infer<typeof UsageForecastEntrySchema>;

export const UsageForecastSchema = z.strictObject({
  taskId: z.string().regex(/^tsk_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  entries: z.array(UsageForecastEntrySchema).max(12),
});
export type UsageForecast = z.infer<typeof UsageForecastSchema>;

/** The line beside every stop setting. */
export const USAGE_STOP_OVERSHOOT =
  'The turn that crosses the line finishes. This thread can go at most one turn past it.';

const ACTION_WORDS: Record<UsageStopAction, string> = {
  pause: 'pause',
  handoff: 'hand off to the next provider',
  stop: 'stop',
};

/** A stop as one sentence, for the Crew tab and the command line. */
export const usageStopLine = (stop: UsageStop): string =>
  `When ${familyName[stop.family]} reaches ${stop.left}% left, ${ACTION_WORDS[stop.action]}.`;

const plural = (value: number, one: string, many: string) =>
  value === 1 ? `1 ${one}` : `${value} ${many}`;

/** A window as the line names it: the rail's five-hour reads 5-hour, and others as they are. */
const windowWords = (window: string) => (window === 'five-hour' ? '5-hour' : window);

/**
 * The one line a person reads for a forecast entry. A range names the window its percents are
 * of. Whole percents: the low end rounds down and the high end up, so the range never looks
 * tighter than the samples.
 */
export function usageForecastLine(entry: UsageForecastEntry): string {
  const name = familyName[entry.family];
  const past = entry.unit === 'slice' ? 'past slices' : 'past sends';
  const stop = entry.stop ? ` Stop set at ${entry.stop.left}% left.` : '';
  const { forecast } = entry;
  if (forecast.kind === 'no-history')
    return `No history yet for ${name}: ${forecast.samples} of ${FORECAST_MIN_SAMPLES} ${past}.${stop}`;
  if (forecast.kind === 'mixed-windows') {
    const windows = forecast.windows.map(windowWords);
    return `${name}'s ${past} were measured on its ${windows.slice(0, -1).join(', ')} and ${windows.at(-1)} windows, which add up to no one range.${stop}`;
  }
  const low = Math.floor(forecast.low);
  const high = Math.ceil(forecast.high);
  const amount =
    forecast.high < 1 ? 'Under 1%' : low === high ? `About ${high}%` : `About ${low} to ${high}%`;
  const scope =
    entry.unit === 'slice' ? `for ${plural(entry.planned, 'slice', 'slices')}` : 'per send';
  const of = entry.window ? `${name}'s ${windowWords(entry.window)} window` : name;
  const from =
    forecast.basis === 'tokens'
      ? `from ${forecast.samples} ${past}`
      : `from the whole-percent readings of ${forecast.samples} ${past}`;
  return `${amount} of ${of} ${scope}, ${from}.${stop}`;
}
