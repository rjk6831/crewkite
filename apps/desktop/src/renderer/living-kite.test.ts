import assert from 'node:assert/strict';
import test from 'node:test';
import { BRAND_GAP } from './kite-geometry.ts';
import { easeOvershoots, gutterCss, LAUNCH, launchArmed, livingKite } from './living-kite.ts';

const distance = (
  point: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
) => {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return Math.abs((point[0] - a[0]) * dy - (point[1] - a[1]) * dx) / (Math.hypot(dx, dy) || 1);
};

// Claim: the logo always draws G, O, A and L. The blue slice stays one piece until both G
// providers are connected, and then it splits on the same gutter as the other slices.
test('every brand slice is drawn, and the blue slice splits only when both G providers are connected', () => {
  const none = livingKite({
    connected: [],
    remaining: {},
    reducedMotion: true,
    height: 24,
    dpr: 1,
  });
  assert.equal(none.ariaHidden, true);
  assert.equal(none.split, false);
  assert.equal(none.gutter, 1);
  assert.deepEqual(
    none.slices.map((slice) => [slice.id, slice.role, slice.order, slice.tone]),
    [
      ['google', 'g', 0, 'muted'],
      ['openai', 'o', 1, 'muted'],
      ['anthropic', 'a', 2, 'muted'],
      ['local', 'l', 3, 'muted'],
    ],
  );
  assert.ok(none.tail.startsWith('M'));

  const both = livingKite({
    connected: ['google', 'xai'],
    remaining: { google: 70, xai: 55 },
    reducedMotion: true,
    height: 24,
    dpr: 1,
  });
  assert.equal(both.split, true);
  assert.deepEqual(
    both.slices.map((slice) => [slice.id, slice.tone]),
    [
      ['google', 'lit'],
      ['xai', 'lit'],
      ['openai', 'muted'],
      ['anthropic', 'muted'],
      ['local', 'muted'],
    ],
  );
  const google = both.slices[0];
  const grok = both.slices[1];
  assert.ok(google && grok);
  const gap = distance(google.points[1], grok.points[0], grok.points[2]);
  assert.ok(gap + 0.2 >= both.gutter, `split gap ${gap}px, gutter ${both.gutter}`);
});

// Claim: the gutter is 1 CSS px on the sidebar kite, and 3.23% of the height once that is larger,
// never under 1px.
test('the gutter is one pixel on the sidebar kite and grows with taller kites', () => {
  assert.equal(gutterCss(22), 1);
  assert.equal(gutterCss(24), 1);
  assert.ok(Math.abs(gutterCss(100) - BRAND_GAP) < 0.01);
  assert.ok(gutterCss(10) >= 1);
});

// Claim: a connected slice is lit, and nothing left or a missing provider is muted.
test('connection lights a slice, and nothing left mutes it', () => {
  const lit = livingKite({
    connected: ['openai', 'anthropic', 'local'],
    remaining: { openai: 100, anthropic: 1, local: null },
    reducedMotion: true,
    height: 24,
  });
  assert.deepEqual(
    lit.slices.filter((slice) => slice.tone === 'lit').map((slice) => slice.id),
    ['openai', 'anthropic', 'local'],
  );
  const empty = livingKite({
    connected: ['openai'],
    remaining: { openai: 0 },
    reducedMotion: true,
    height: 24,
  });
  assert.equal(empty.slices.find((slice) => slice.id === 'openai')?.tone, 'muted');
});

// Claim: the launch offset is at least 30% of the kite height, the curve overshoots, the stagger
// is 80ms in GOAL order, and the entrance waits until the first paint of a visible window.
test('the launch offset, overshoot, stagger and first paint are the entrance', () => {
  const mark = livingKite({ connected: [], remaining: {}, reducedMotion: false, height: 24 });
  for (const slice of mark.slices) {
    const length = Math.hypot(slice.outward[0], slice.outward[1]) * LAUNCH.offset * mark.height;
    assert.ok(length >= 0.3 * mark.height, `${slice.id} offset ${length}`);
  }
  assert.equal(easeOvershoots(LAUNCH.ease), true);
  assert.equal(LAUNCH.staggerMs, 80);
  assert.deepEqual(LAUNCH.order, ['g', 'o', 'a', 'l']);
  assert.deepEqual(
    mark.slices.map((slice) => slice.order),
    [0, 1, 2, 3],
  );
  assert.equal(launchArmed(false, true), false);
  assert.equal(launchArmed(true, false), false);
  assert.equal(launchArmed(true, true), true);
});
