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
    'crew-two-accounts': 0.75,
    local: null,
  });
  const table = renderComparison(fixtures).split('\n');
  assert.match(table.find((line) => line.startsWith('| The crew with')) ?? '', /\| \$0\.75 \|/);
  // Local reported no spend and no tokens, so each reads not reported and never zero.
  assert.match(
    table.find((line) => line.startsWith('| Local')) ?? '',
    /\| not reported \| not reported \| not reported \|/,
  );
  // With no task solved the cost reads none, even where spend was reported.
  const unsolved = structuredClone(load('crew-two-accounts'));
  for (const result of unsolved.results) result.outcome = 'failed';
  assert.match(renderComparison([unsolved]), /\| none solved \|/);
});

test('time stalled at limits sums the intervals a task waited', () => {
  const stalled = fixtures[1]?.results[1];
  assert.ok(stalled);
  assert.equal(stalledMs(stalled), 30 * 60_000);
  assert.deepEqual(
    compare(fixtures).map((row) => row.stalledMs / 60_000),
    [0, 30, 0, 0],
  );
});

test('a run with no configuration cannot be compared', () => {
  const { configuration: _configuration, ...bare } = load('crew');
  assert.throws(() => renderComparison([bare]), /names no configuration/);
});

test('scripted and live runs never share a row, and a scripted row says so', () => {
  assert.match(renderComparison(fixtures), /\| Local \(scripted\) \|/);
  const live = { ...load('crew'), mode: 'live' as const };
  assert.throws(() => renderComparison([load('crew'), live]), /mixes scripted and live/);
});
