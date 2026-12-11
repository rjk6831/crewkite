import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byWeight, defaultWeight, shardFiles, weights } from './test-shards.mjs';

const files = [...weights.keys(), ...Array.from({ length: 40 }, (_, i) => `light-${i}.test.ts`)];

test('every test file runs in exactly one shard', () => {
  for (const total of [1, 2, 3, 4]) {
    const seen = Array.from({ length: total }, (_, i) => shardFiles(files, i + 1, total)).flat();
    assert.deepEqual(seen.sort(), [...files].sort(), `${total} shards`);
  }
});

test('the heaviest files land in different shards and start first', () => {
  const [first, second, third] = byWeight(files);
  assert.deepEqual(
    [first, second, third].map((file) =>
      [1, 2, 3].find((index) => shardFiles(files, index, 3).includes(file)),
    ),
    [1, 2, 3],
  );
  for (const index of [1, 2, 3]) {
    const shard = shardFiles(files, index, 3);
    assert.deepEqual(shard, byWeight(shard), `shard ${index} order`);
  }
});

test('the shards carry weights within one heavy file of each other', () => {
  const load = (index) =>
    shardFiles(files, index, 3).reduce(
      (sum, file) => sum + (weights.get(file) ?? defaultWeight),
      0,
    );
  const loads = [1, 2, 3].map(load);
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 10, loads.join(','));
});
