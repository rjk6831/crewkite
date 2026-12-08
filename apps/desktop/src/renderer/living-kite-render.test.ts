import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { livingKite } from './living-kite.ts';
import { LivingKiteSvg } from './living-kite-svg.ts';

function png(path: URL) {
  const data = readFileSync(path);
  let offset = 8;
  let width = 0;
  let height = 0;
  const parts: Buffer[] = [];
  while (offset < data.length) {
    const length = data.readUInt32BE(offset);
    const kind = data.toString('ascii', offset + 4, offset + 8);
    const chunk = data.subarray(offset + 8, offset + 8 + length);
    if (kind === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
    } else if (kind === 'IDAT') parts.push(chunk);
    else if (kind === 'IEND') break;
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const pixels: { x: number; y: number; r: number; g: number; b: number; a: number }[] = [];
  const stride = width * 4;
  let previous = Buffer.alloc(stride);
  let cursor = 0;
  const paeth = (left: number, up: number, corner: number) => {
    const estimate = left + up - corner;
    const dl = Math.abs(estimate - left);
    const du = Math.abs(estimate - up);
    const dc = Math.abs(estimate - corner);
    return dl <= du && dl <= dc ? left : du <= dc ? up : corner;
  };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor];
    cursor += 1;
    const row = Buffer.from(raw.subarray(cursor, cursor + stride));
    cursor += stride;
    if (filter === 1) {
      for (let i = 0; i < row.length; i += 1) row[i] = (row[i] + (i >= 4 ? row[i - 4] : 0)) & 255;
    } else if (filter === 2) {
      for (let i = 0; i < row.length; i += 1) row[i] = (row[i] + previous[i]) & 255;
    } else if (filter === 3) {
      for (let i = 0; i < row.length; i += 1) {
        const left = i >= 4 ? row[i - 4] : 0;
        row[i] = (row[i] + Math.floor((left + previous[i]) / 2)) & 255;
      }
    } else if (filter === 4) {
      for (let i = 0; i < row.length; i += 1) {
        const left = i >= 4 ? row[i - 4] : 0;
        const corner = i >= 4 ? previous[i - 4] : 0;
        row[i] = (row[i] + paeth(left, previous[i], corner)) & 255;
      }
    }
    for (let x = 0; x < width; x += 1) {
      const index = x * 4;
      if (row[index + 3] > 16)
        pixels.push({
          x,
          y,
          r: row[index],
          g: row[index + 1],
          b: row[index + 2],
          a: row[index + 3],
        });
    }
    previous = row;
  }
  return { width, height, pixels };
}

const kiteColored = (pixel: { r: number; g: number; b: number }) => {
  const max = Math.max(pixel.r, pixel.g, pixel.b);
  const min = Math.min(pixel.r, pixel.g, pixel.b);
  return max - min > 70 && max > 120;
};

// Claim: the wordmark pictures no longer carry a kite. The letters stay.
test('the wordmark assets contain no kite', () => {
  for (const name of ['crewkite-wordmark.png', 'crewkite-wordmark-inverse.png']) {
    const image = png(new URL(`./assets/${name}`, import.meta.url));
    const colored = image.pixels.filter(kiteColored);
    assert.equal(colored.length, 0, `${name} still has kite color`);
    const tail = image.pixels.filter((pixel) => pixel.x / image.width > 0.9);
    assert.equal(tail.length, 0, `${name} still has the kite tail`);
    assert.ok(image.pixels.length > 10000, `${name} lost the word`);
  }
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
  assert.equal((none.match(/<path /g) ?? []).length, 5);
  assert.equal(none.includes('is-lit'), false);
  assert.match(none, /family-google/);
  assert.match(none, /family-openai/);
  assert.match(none, /family-anthropic/);
  assert.match(none, /family-local/);
  assert.match(none, /living-kite-tail/);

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
  assert.equal((split.match(/<path /g) ?? []).length, 6);
  assert.match(split, /family-google[^>]*is-lit/);
  assert.match(split, /family-xai[^>]*is-lit/);
  assert.equal(split.includes('living-kite-hairline'), false);
});
