import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compare, type RunReport, RunReportSchema, renderComparison, stalledMs } from './report.ts';

// Four small run files, one for each configuration the comparison reports. They are fixtures, so
// no number in them says anything about a model.
const load = (name: string): RunReport =>
  RunReportSchema.parse(
    JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures', `${name}.json`), 'utf8')),
  );
const fixtures = ['subscription-alone', 'crew', 'crew-two-accounts', 'local'].map(load);

test('cost per solved task divides spend by solved tasks and shows none when nothing solved', () => {
  const costs = Object.fromEntries(
    compare(fixtures).map((row) => [row.configuration, row.costPerSolved]),
  );
  assert.deepEqual(costs, {
    'subscription-alone': 0,
    crew: 0,
    'crew-two-accounts': 0.5,
    local: null,
  });
  const table = renderComparison(fixtures).split('\n');
  assert.match(table.find((line) => line.startsWith('| The crew with')) ?? '', /\| \$0\.50 \|/);
  // Local solved nothing, and its tokens were never reported, so neither shows as zero.
  assert.match(
    table.find((line) => line.startsWith('| Local')) ?? '',
    /\| none solved \| 0 \(3 unreported\) \| 0 \(3 unreported\) \|/,
  );
});

test('time stalled at limits sums the intervals a task waited', () => {
  const stalled = fixtures[0]?.results[1];
  assert.ok(stalled);
  assert.equal(stalledMs(stalled), 50 * 60_000);
  assert.deepEqual(
    compare(fixtures).map((row) => row.stalledMs / 60_000),
    [50, 12, 0, 0],
  );
});

test('a run with no configuration cannot be compared', () => {
  const { configuration: _configuration, ...bare } = load('crew');
  assert.throws(() => renderComparison([bare]), /names no configuration/);
});
