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

test('task spread counts every attempt across files and keeps unreported tokens unknown', () => {
  const fixture = load('crew');
  const task = fixture.results[0];
  const first = {
    ...fixture,
    repeat: 2,
    results: [
      { ...task, repetition: 1, outcome: 'passed', wallMs: 3000, tokensIn: 20, tokensOut: null },
      { ...task, repetition: 2, outcome: 'failed', wallMs: 1000, tokensIn: null, tokensOut: null },
    ],
  } satisfies RunReport;
  const second = {
    ...fixture,
    runId: 'fixture-crew-again',
    repeat: 1,
    results: [
      { ...task, repetition: 1, outcome: 'timed-out', wallMs: 5000, tokensIn: 40, tokensOut: null },
    ],
  } satisfies RunReport;
  const reports = [first, second].map((report) => RunReportSchema.parse(report));
  const [row] = compare(reports);
  assert.equal(row.ran, 3);
  assert.equal(row.solved, 1);
  assert.deepEqual(row.taskSpreads, [
    {
      taskId: task.taskId,
      attempts: 3,
      outcomes: { passed: 1, failed: 1, errored: 0, 'timed-out': 1 },
      wallMs: { min: 1000, median: 3000, max: 5000, unknown: 0 },
      tokensIn: { min: 20, median: 30, max: 40, unknown: 1 },
      tokensOut: null,
    },
  ]);
  assert.match(
    renderComparison(reports),
    /\| check-allow-for-thread \| 3 \| 1 \| 1 \| 0 \| 1 \| 1\.0 \/ 3\.0 \/ 5\.0 \| 20 \/ 30 \/ 40 \(1 unreported\) \| not reported \|/,
  );
});

test('legacy records remain comparable alongside arms with different rules', () => {
  const legacy = load('crew');
  const off = { mode: 'off', catalogueVersion: 1, digest: 'fixture-1' } as const;
  const v1 = { ...off, mode: 'v1' } as const;
  const changedVersion = { ...v1, catalogueVersion: 2 };
  const changedDigest = { ...v1, digest: 'fixture-2' };
  const reports = [
    legacy,
    ...[off, v1, changedVersion, changedDigest].map((rules) =>
      RunReportSchema.parse({ ...legacy, rules }),
    ),
  ];
  assert.equal(legacy.repeat, undefined);
  assert.equal(legacy.results[0].repetition, undefined);
  assert.deepEqual(
    compare(reports).map((row) => [row.rules, row.ran, row.taskSpreads]),
    [undefined, off, v1, changedVersion, changedDigest].map((rules) => [rules, 3, []]),
  );
  const markdown = renderComparison(reports);
  assert.match(markdown, /\| The crew \(scripted\) \|/);
  assert.match(markdown, /\| The crew \(rules v1, catalogue 1, fixture-2\) \(scripted\) \|/);
  assert.doesNotMatch(markdown, /Repeated tasks/);
});
