import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseXaiUsage, XAI_USAGE_ARGS } from './usage.ts';

const now = '2026-12-07T00:00:00.000Z';

// Claim: grok usage --json is the plan limit, with no model and no prompt. A weekly figure becomes
// the percent still left and the reset. A missing or other shape is not a reading.
test('grok usage json becomes one weekly remainder, and a missing report does not', () => {
  assert.deepEqual([...XAI_USAGE_ARGS], ['usage', '--json']);
  assert.deepEqual(
    parseXaiUsage(
      JSON.stringify({
        status: 'ok',
        plan: 'Premium',
        period: 'weekly',
        usedPercent: 42.5,
        resetsAt: '2026-12-14T00:00:00.000Z',
        partialFailure: null,
      }),
      now,
    ),
    {
      remainingPercent: 57.5,
      resetsAt: '2026-12-14T00:00:00.000Z',
      observedAt: now,
    },
  );
  assert.equal(
    parseXaiUsage(
      JSON.stringify({
        status: 'ok',
        period: null,
        usedPercent: 0,
        resetsAt: '2026-12-14T00:00:00.000Z',
      }),
      now,
    )?.remainingPercent,
    100,
  );
  for (const text of [
    '',
    'not json',
    JSON.stringify({ status: 'signed-out' }),
    JSON.stringify({
      status: 'ok',
      period: 'monthly',
      usedPercent: 10,
      resetsAt: '2026-12-14T00:00:00.000Z',
    }),
    JSON.stringify({
      status: 'ok',
      period: 'weekly',
      usedPercent: 10,
      resetsAt: '2026-12-14T00:00:00.000Z',
      partialFailure: 'short',
    }),
    JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: -1, resetsAt: now }),
  ])
    assert.equal(parseXaiUsage(text, now), null);
});
