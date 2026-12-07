import assert from 'node:assert/strict';
import test from 'node:test';
import { CROSS, INDIGO, LEFT, TOP } from './kite-geometry.ts';
import { livingKite } from './living-kite.ts';

const mid: readonly [number, number] = [(LEFT[0] + TOP[0]) / 2, (LEFT[1] + TOP[1]) / 2];

// Claim: the logo draws a slice only for a connected provider. The blue slice is one triangle
// until both Google and Grok are connected, and then it splits on the hairline.
test('slices follow connection, and the blue slice splits only when both G providers are connected', () => {
  const none = livingKite({ connected: [], remaining: {}, reducedMotion: false });
  assert.equal(none.ariaHidden, true);
  assert.equal(none.hairline, false);
  assert.deepEqual(none.slices, []);

  const google = livingKite({
    connected: ['google'],
    remaining: { google: 80 },
    reducedMotion: false,
  });
  assert.equal(google.hairline, false);
  assert.deepEqual(
    google.slices.map((slice) => slice.id),
    ['google'],
  );
  assert.deepEqual(google.slices[0]?.points, INDIGO);

  const grok = livingKite({
    connected: ['xai'],
    remaining: { xai: null },
    reducedMotion: false,
  });
  assert.equal(grok.hairline, false);
  assert.deepEqual(grok.slices[0]?.points, INDIGO);

  const both = livingKite({
    connected: ['google', 'xai', 'openai', 'anthropic', 'local'],
    remaining: { google: 40, xai: 90, openai: 70, anthropic: 10, local: null },
    reducedMotion: false,
  });
  assert.equal(both.hairline, true);
  assert.deepEqual(both.slices.find((slice) => slice.id === 'google')?.points, [LEFT, mid, CROSS]);
  assert.deepEqual(both.slices.find((slice) => slice.id === 'xai')?.points, [mid, TOP, CROSS]);
  assert.deepEqual(
    both.slices.map((slice) => slice.id),
    ['google', 'xai', 'openai', 'anthropic', 'local'],
  );
});

// Claim: a reported limit moves opacity from the empty step to the full step. No current reading
// is its own step, neither of those.
test('a limit maps to a share, and no reading is neither full nor empty', () => {
  const full = livingKite({
    connected: ['openai'],
    remaining: { openai: 100 },
    reducedMotion: true,
  });
  assert.equal(full.slices[0]?.fill, 'limited');
  assert.equal(full.slices[0]?.share, 1);
  const empty = livingKite({
    connected: ['openai'],
    remaining: { openai: 0 },
    reducedMotion: true,
  });
  assert.equal(empty.slices[0]?.fill, 'limited');
  assert.equal(empty.slices[0]?.share, 0);
  const unread = livingKite({
    connected: ['xai'],
    remaining: { xai: null },
    reducedMotion: true,
  });
  assert.equal(unread.slices[0]?.fill, 'unread');
  assert.equal(unread.slices[0]?.share, null);
  const local = livingKite({ connected: ['local'], remaining: {}, reducedMotion: true });
  assert.equal(local.slices[0]?.fill, 'full');
  assert.equal(local.slices[0]?.share, null);
  assert.notEqual(unread.slices[0]?.fill, full.slices[0]?.fill);
  assert.notEqual(unread.slices[0]?.fill, empty.slices[0]?.fill);
});

// Claim: reduced motion has no entrance move, and the mark stays hidden from assistive technology.
test('reduced motion keeps the final place and the kite stays hidden', () => {
  const moving = livingKite({
    connected: ['google'],
    remaining: { google: 50 },
    reducedMotion: false,
  });
  assert.ok(moving.slices[0]?.settle);
  const still = livingKite({
    connected: ['google'],
    remaining: { google: 50 },
    reducedMotion: true,
  });
  assert.equal(still.reduced, true);
  assert.equal(still.ariaHidden, true);
  assert.equal(still.slices[0]?.settle, null);
});
