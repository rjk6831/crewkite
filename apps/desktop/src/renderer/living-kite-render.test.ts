import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { livingKite } from './living-kite.ts';
import { LivingKiteSvg } from './living-kite-svg.ts';
import { LETTERS, TAIL, TAIL_WIDTH, WordmarkSvg } from './wordmark.ts';

type Point = readonly [number, number];

/** Points along an SVG path of M, L, C and Z commands, sampled finely enough to measure 0.1px. */
function samples(d: string): Point[] {
  const tokens = d.match(/[MLCZ]|-?\d*\.?\d+/g) ?? [];
  const points: Point[] = [];
  let at: Point = [0, 0];
  let start: Point = [0, 0];
  let index = 0;
  const number = () => Number(tokens[index++]);
  const line = (to: Point) => {
    for (let step = 1; step <= 20; step += 1) {
      const t = step / 20;
      points.push([at[0] + (to[0] - at[0]) * t, at[1] + (to[1] - at[1]) * t]);
    }
    at = to;
  };
  while (index < tokens.length) {
    const command = tokens[index++];
    if (command === 'M') {
      at = [number(), number()];
      start = at;
      points.push(at);
    } else if (command === 'L') line([number(), number()]);
    else if (command === 'Z') line(start);
    else if (command === 'C') {
      const [a, b, c] = [
        [number(), number()],
        [number(), number()],
        [number(), number()],
      ] as const;
      for (let step = 1; step <= 40; step += 1) {
        const t = step / 40;
        const u = 1 - t;
        points.push([
          u * u * u * at[0] + 3 * u * u * t * a[0] + 3 * u * t * t * b[0] + t * t * t * c[0],
          u * u * u * at[1] + 3 * u * u * t * a[1] + 3 * u * t * t * b[1] + t * t * t * c[1],
        ]);
      }
      at = c;
    }
  }
  return points;
}

// Claim: the wordmark is the letters and the string. The kite slices are drawn only by the live
// kite.
test('the wordmark draws letters and the string and no kite slice', () => {
  const markup = renderToStaticMarkup(createElement(WordmarkSvg, { tailVisible: true }));
  assert.match(markup, /<svg[^>]*aria-hidden="true"/);
  assert.match(markup, /class="brand-letters"/);
  assert.match(markup, /class="living-kite-tail"/);
  assert.equal(markup.includes('living-kite-slice'), false);
  assert.equal(/family-(google|openai|anthropic|local|xai)/.test(markup), false);
});

// Claim: the string keeps at least 1px of clear space from every letter, round caps included.
test('the kite string stays a pixel clear of the letters', () => {
  const letters = samples(LETTERS);
  let nearest = Number.POSITIVE_INFINITY;
  for (const point of samples(TAIL)) {
    for (const edge of letters) {
      nearest = Math.min(nearest, Math.hypot(point[0] - edge[0], point[1] - edge[1]));
    }
  }
  const clear = nearest - TAIL_WIDTH / 2;
  assert.ok(clear >= 1, `clear space ${clear.toFixed(2)}px`);
});

// Claim: the drawing in the document is the filled brand slices, hidden from assistive tech.
test('the kite svg is hidden and draws the filled brand slices', () => {
  const mark = readFileSync(new URL('./living-kite-mark.tsx', import.meta.url), 'utf8');
  const style = readFileSync(new URL('./style.css', import.meta.url), 'utf8');
  assert.match(mark, /<LivingKiteSvg/);
  assert.equal(mark.includes('<svg'), false);
  assert.equal(style.includes('brand-kite-cover'), false);

  const none = renderToStaticMarkup(
    createElement(LivingKiteSvg, {
      mark: livingKite({
        connected: [],
        remaining: {},
        reducedMotion: false,
        height: 24,
      }),
      reduced: false,
    }),
  );
  assert.match(none, /<svg[^>]*aria-hidden="true"/);
  assert.equal(none.includes('living-kite-outline'), false);
  assert.equal((none.match(/<path /g) ?? []).length, 4);
  assert.equal(none.includes('is-lit'), false);
  assert.match(none, /family-google/);
  assert.match(none, /family-openai/);
  assert.match(none, /family-anthropic/);
  assert.match(none, /family-local/);
  assert.equal(none.includes('living-kite-tail'), false);

  const split = renderToStaticMarkup(
    createElement(LivingKiteSvg, {
      mark: livingKite({
        connected: ['google', 'xai', 'openai', 'anthropic', 'local'],
        remaining: { google: 40, xai: 40, openai: 40, anthropic: 40 },
        reducedMotion: true,
        height: 24,
      }),
      reduced: true,
    }),
  );
  assert.equal((split.match(/<path /g) ?? []).length, 5);
  assert.match(split, /family-google[^>]*is-lit/);
  assert.match(split, /family-xai[^>]*is-lit/);
  assert.equal(split.includes('living-kite-hairline'), false);
});
