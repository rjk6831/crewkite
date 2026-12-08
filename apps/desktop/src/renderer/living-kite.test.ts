import assert from 'node:assert/strict';
import test from 'node:test';
import { AMBER, CORAL, CROSS, INDIGO, TEAL } from './kite-geometry.ts';
import { KITE_BOX_CSS, livingKite, SPLIT_GAP_CSS, TILE_GAP_CSS } from './living-kite.ts';

const distance = (
  point: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
) => {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return Math.abs((point[0] - a[0]) * dy - (point[1] - a[1]) * dx) / (Math.hypot(dx, dy) || 1);
};

// Claim: the logo always draws G, O, A and L. Nothing is dropped, and the blue slice stays one
// piece until both Google and Grok are connected.
test('every brand slice is drawn, and the blue slice splits only when both G providers are connected', () => {
  const none = livingKite({ connected: [], remaining: {}, reducedMotion: false });
  assert.equal(none.ariaHidden, true);
  assert.equal(none.split, false);
  assert.deepEqual(
    none.slices.map((slice) => [slice.id, slice.role, slice.order, slice.tone]),
    [
      ['google', 'g', 0, 'muted'],
      ['openai', 'o', 1, 'muted'],
      ['anthropic', 'a', 2, 'muted'],
      ['local', 'l', 3, 'muted'],
    ],
  );
  assert.deepEqual(
    none.slices.map((slice) => slice.points),
    [INDIGO, TEAL, CORAL, AMBER],
  );

  const two = livingKite({
    connected: ['google', 'openai'],
    remaining: { google: 40, openai: 80 },
    reducedMotion: false,
  });
  assert.equal(two.split, false);
  assert.deepEqual(
    two.slices.map((slice) => slice.tone),
    ['lit', 'lit', 'muted', 'muted'],
  );

  const grok = livingKite({
    connected: ['xai'],
    remaining: { xai: null },
    reducedMotion: false,
  });
  assert.equal(grok.split, false);
  assert.equal(grok.slices[0]?.tone, 'lit');
  assert.deepEqual(grok.slices[0]?.points, INDIGO);
});

// Claim: the split is at least the wordmark's tile gutter, in whole CSS pixels, so it
// does not rasterize as a hairline. The other four edges still meet.
test('google and grok split the indigo slice by at least the wordmark tile gap', () => {
  const mark = livingKite({
    connected: ['google', 'xai'],
    remaining: { google: 50, xai: 50 },
    reducedMotion: true,
  });
  const google = mark.slices[0]?.points;
  const grok = mark.slices[1]?.points;
  assert.ok(google && grok);
  const gapUnits = distance(google[1], grok[0], grok[2]);
  const gapCss = (gapUnits / 100) * KITE_BOX_CSS;
  assert.ok(gapCss + 0.05 >= TILE_GAP_CSS, `gap ${gapCss} css px, tile gutter ${TILE_GAP_CSS}`);
  assert.ok(gapCss + 0.05 >= SPLIT_GAP_CSS, `gap ${gapCss} css px`);
  assert.ok(Math.abs(gapCss - Math.round(gapCss)) < 0.05, `gap ${gapCss} is not a whole pixel`);
  assert.equal(mark.split, true);
  assert.deepEqual(
    mark.slices.map((slice) => [slice.id, slice.role, slice.order, slice.tone]),
    [
      ['google', 'g', 0, 'lit'],
      ['xai', 'g', 0, 'lit'],
      ['openai', 'o', 1, 'muted'],
      ['anthropic', 'a', 2, 'muted'],
      ['local', 'l', 3, 'muted'],
    ],
  );
  assert.notDeepEqual(mark.slices[0]?.points, mark.slices[1]?.points);
});

// Claim: the kite is lit or muted. A reported percent does not scale the slice, and zero left
// returns it to the muted step.
test('connection lights a slice, and nothing left mutes it', () => {
  const lit = livingKite({
    connected: ['openai', 'anthropic', 'local'],
    remaining: { openai: 100, anthropic: 1, local: null },
    reducedMotion: true,
  });
  assert.deepEqual(
    lit.slices.filter((slice) => slice.tone === 'lit').map((slice) => slice.id),
    ['openai', 'anthropic', 'local'],
  );
  const empty = livingKite({
    connected: ['openai', 'google'],
    remaining: { openai: 0, google: 0 },
    reducedMotion: true,
  });
  assert.equal(empty.slices.find((slice) => slice.id === 'openai')?.tone, 'muted');
  assert.equal(empty.slices.find((slice) => slice.id === 'google')?.tone, 'muted');
  const unread = livingKite({
    connected: ['xai'],
    remaining: { xai: null },
    reducedMotion: true,
  });
  assert.equal(unread.slices[0]?.tone, 'lit');
});

// Claim: the launch moves each slice toward the cross, and reduced motion keeps the final place.
test('slices glide in toward the cross, and reduced motion is the final kite', () => {
  const moving = livingKite({ connected: [], remaining: {}, reducedMotion: false });
  for (const slice of moving.slices) {
    const toward =
      slice.apart[0] * (CROSS[0] - slice.points[0][0]) +
      slice.apart[1] * (CROSS[1] - slice.points[0][1]);
    assert.ok(toward < 0, `${slice.id} should start away from the cross`);
  }
  const still = livingKite({
    connected: ['google'],
    remaining: { google: 20 },
    reducedMotion: true,
  });
  assert.equal(still.reduced, true);
  assert.equal(still.ariaHidden, true);
  assert.equal(still.slices.length, 4);
});
