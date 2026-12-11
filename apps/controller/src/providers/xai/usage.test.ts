import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { XaiSetup } from '@crewkite/contracts';
import { parseXaiUsage, readCheckedXaiUsage, XAI_USAGE_ARGS, xaiUsageFresh } from './usage.ts';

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

test('a usage reading under 30 seconds old is reused', () => {
  const reading = {
    remainingPercent: 57.5,
    resetsAt: '2026-12-14T00:00:00.000Z',
    observedAt: now,
  };
  assert.equal(xaiUsageFresh(reading, '2026-12-07T00:00:29.000Z'), true);
  assert.equal(xaiUsageFresh(reading, '2026-12-07T00:00:30.000Z'), false);
  assert.equal(xaiUsageFresh(null, now), false);
});

// Claim: a grok that no longer matches the saved proof, and is shared-write, is not run for usage.
test('a swapped shared-write grok is not spawned and leaves no reading', async () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const root = mkdtempSync(resolve('internal/xai-usage-'));
  const executable = join(root, 'grok');
  const original = `#!${process.execPath}\nprocess.stdout.write('grok 1.2.3\\n');\n`;
  writeFileSync(executable, original, { mode: 0o755 });
  const sha = createHash('sha256').update(original).digest('hex');
  const swapped = `${original}\nprocess.stdout.write('swapped\\n');\n`;
  writeFileSync(executable, swapped);
  chmodSync(executable, 0o666);
  const setup: XaiSetup = {
    profileId: 'xai-grok-v1',
    revision: 1,
    enabled: true,
    acknowledged: true,
    creditSpending: false,
    connected: true,
    client: { version: '1.2.3', sha256: sha, executable },
    proofId: 'art_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    usage: {
      remainingPercent: 40,
      resetsAt: '2026-12-14T00:00:00.000Z',
      observedAt: now,
    },
    models: [],
  };
  let spawned = 0;
  try {
    const reading = await readCheckedXaiUsage({
      setup,
      proved: true,
      environment: { HOME: userInfo().homedir, PATH: root },
      search: { directories: [root], host: { platform: 'linux', arch: 'x64' } },
      now,
      save() {
        spawned += 1;
      },
      run: async () => {
        spawned += 1;
        return JSON.stringify({
          status: 'ok',
          period: 'weekly',
          usedPercent: 1,
          resetsAt: '2026-12-14T00:00:00.000Z',
        });
      },
    });
    assert.equal(spawned, 0);
    assert.equal(reading, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
