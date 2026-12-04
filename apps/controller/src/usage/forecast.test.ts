import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type CalibrationPair, combine, fitRate, forecastOf, percentile } from './forecast.ts';

const samples = (tokens: (number | null)[], percent: (number | null)[] = []) =>
  tokens.map((value, index) => ({ tokens: value, percent: percent[index] ?? null }));

// Claim: a range is the 25th to the 75th percentile of past samples, times the planned count. For
// five samples the 25th is the second smallest and the 75th the fourth, in whatever order they
// came. With a percent per token the token percentiles are scaled by the rate's two ends.
test('a forecast is the 25th to 75th percentile of past samples times the planned count', () => {
  assert.equal(percentile([50, 10, 40, 20, 30], 0.25), 20);
  assert.equal(percentile([50, 10, 40, 20, 30], 0.75), 40);
  assert.equal(percentile([1, 2, 3, 4], 0.25), 1.75);
  assert.deepEqual(forecastOf(samples([null, null, null, null, null], [5, 1, 4, 2, 3]), 3, null), {
    kind: 'range',
    low: 6,
    high: 12,
    samples: 5,
    basis: 'readings',
  });
  assert.deepEqual(
    forecastOf(samples([5000, 1000, 4000, 2000, 3000]), 2, { low: 0.001, high: 0.002 }),
    { kind: 'range', low: 4, high: 16, samples: 5, basis: 'tokens' },
  );
});

// Claim: fewer than five samples of the key is no history, with the count that fell short, and
// nothing else fills in. Five is enough. A provider whose models include one with no history has
// no history, since a sum missing a part would read low. Parts measured on different windows do
// not add up, so the forecast names those windows, and never reads as no history.
test('under five samples is no history, and one part with no history makes the provider none', () => {
  const four = samples([null, null, null, null], [1, 2, 3, 4]);
  assert.deepEqual(forecastOf(four, 1, null), { kind: 'no-history', samples: 4 });
  assert.equal(forecastOf([...four, { tokens: null, percent: 5 }], 1, null).kind, 'range');
  // A rate with four token samples falls back to the readings, which are short too.
  assert.deepEqual(forecastOf(samples([10, 20, 30, 40], [1, 2]), 1, { low: 1, high: 1 }), {
    kind: 'no-history',
    samples: 4,
  });
  const range = forecastOf(samples([1, 2, 3, 4, 5]), 1, { low: 1, high: 1 });
  const weekly = { forecast: range, window: 'weekly' };
  assert.deepEqual(
    combine([weekly, { forecast: { kind: 'no-history', samples: 2 }, window: null }]),
    { forecast: { kind: 'no-history', samples: 2 }, window: null },
  );
  assert.deepEqual(combine([weekly, weekly]), {
    forecast: { kind: 'range', low: 4, high: 8, samples: 5, basis: 'tokens' },
    window: 'weekly',
  });
  assert.deepEqual(combine([weekly, { forecast: range, window: 'five-hour' }]), {
    forecast: { kind: 'mixed-windows', windows: ['five-hour', 'weekly'] },
    window: null,
  });
});

const pair = (before: number, after: number, tokens: number, at: string, next: string) => ({
  before: { value: before, at },
  after: { value: after, at: next },
  tokens,
});

// Claim: percent per token is the interval whole-percent readings allow, one unit of error per
// chain of pairs that share their readings, and it is fitted only from five pairs or more, only
// when that error is at most a quarter of what was used, and only when it reproduces every pair
// within one percent.
test('percent per token is fitted only within its error bound', () => {
  // One chain of five turns, each closing reading the next one's opening reading: 10 percent used
  // over 10,000 tokens, with one unit of error for the whole chain.
  const times = ['t0', 't1', 't2', 't3', 't4', 't5'];
  const chain: CalibrationPair[] = [90, 88, 86, 84, 82].map((value, index) =>
    pair(value, value - 2, 2000, times[index], times[index + 1]),
  );
  assert.deepEqual(fitRate(chain), { low: 9 / 10_000, high: 11 / 10_000 });
  assert.equal(fitRate(chain.slice(0, 4)), null);
  // The same five pairs read apart are five chains: 10 used against 5 units of error is too
  // coarse to fit.
  const apart = chain.map((value, index) => ({
    ...value,
    before: { ...value.before, at: `apart-${index}` },
  }));
  assert.equal(fitRate(apart), null);
  // Twenty used over five chains is exactly at the bound. The low end never goes below zero.
  const wide = apart.map((value) => ({
    ...value,
    after: { ...value.after, value: value.before.value - 4 },
  }));
  assert.deepEqual(fitRate(wide), { low: 15 / 10_000, high: 25 / 10_000 });
  // The same chain's 10 percent spent by one turn and none by the others: the fit says 2 percent
  // a turn, which misses each pair by 2 percent or more.
  const lumpy = chain.map((value, index) => ({
    ...value,
    before: { ...value.before, value: index === 0 ? 90 : 80 },
    after: { ...value.after, value: 80 },
  }));
  assert.equal(fitRate(lumpy), null);
});

// Claim: the forecast, the pairs and the stop's judge reach no provider module, no provider client
// and no network. Each file and every file it imports or re-exports from this repository, by a
// static or a dynamic import, followed to the end, reaches nothing in providers/ or the chat
// adapter, no process or socket module, and calls no fetch. Type-only imports bring no code, so
// they are not followed.
const NETWORK = [
  'node:child_process',
  'node:net',
  'node:http',
  'node:https',
  'node:http2',
  'node:tls',
  'node:dgram',
];

test('the forecast and stop code reach no provider module or network', () => {
  const src = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const roots = [
    'usage/forecast.ts',
    'usage/pairs.ts',
    'usage/turn-usage.ts',
    'recipes/start-rule.ts',
    'chat/usage-stop.ts',
  ];
  const seen = new Set<string>();
  const queue = roots.map((path) => join(src, path));
  const reached: string[] = [];
  while (queue.length) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\bfetch\(/, relative(src, file));
    const sources = [
      ...[...text.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+'([^']+)';/gms)].map(
        ([, type, source]) => (type ? null : source),
      ),
      ...[...text.matchAll(/\bimport\(\s*'([^']+)'\s*\)/g)].map(([, source]) => source),
    ];
    for (const source of sources) {
      if (source === null) continue;
      if (NETWORK.includes(source)) reached.push(`${relative(src, file)} -> ${source}`);
      if (!source.startsWith('.')) continue;
      const target = resolve(dirname(file), source);
      const local = relative(src, target);
      if (local.startsWith('providers/') || local === 'chat/adapter.ts')
        reached.push(`${relative(src, file)} -> ${local}`);
      queue.push(target);
    }
  }
  assert.deepEqual(reached, []);
  // The walk did follow imports past the roots.
  assert.ok(seen.size > roots.length, [...seen].join('\n'));
});
