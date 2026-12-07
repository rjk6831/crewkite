import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { livingKite } from './living-kite.ts';
import { LivingKiteSvg } from './living-kite-svg.ts';

// The kite drawn in both wordmark pictures, as a share of the logo box.
const BAKED = { top: 4.6, bottom: 53.7, left: 84.4, right: 98.8 };

function block(css: string, selector: string): string {
  const at = css.indexOf(selector);
  assert.notEqual(at, -1, selector);
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open);
  assert.ok(close > open);
  return css.slice(at, close + 1);
}

// Claim: the cover and the living kite span the baked kite, and the svg is hidden in the DOM.
test('the wordmark cover spans the baked kite and the svg is hidden in the document', async () => {
  const style = readFileSync(new URL('./style.css', import.meta.url), 'utf8');
  const kiteCss = readFileSync(new URL('./living-kite.css', import.meta.url), 'utf8');
  const mark = readFileSync(new URL('./living-kite-mark.tsx', import.meta.url), 'utf8');
  assert.match(mark, /return <LivingKiteSvg mark=\{mark\} placed=\{placed\} \/>/);
  assert.equal(mark.includes('<svg'), false);

  const svg = renderToStaticMarkup(
    createElement(LivingKiteSvg, {
      mark: livingKite({
        connected: ['google'],
        remaining: { google: 40 },
        reducedMotion: false,
      }),
      placed: new Set(['google']),
    }),
  );
  const html = `<!doctype html><style>
    ${block(style, '.brand-logo {')}
    ${block(style, '.brand-kite-cover,')}
    ${kiteCss}
    .overlay-fixture .brand-logo { width: 148px; }
  </style>
  <div class="overlay-fixture"><div class="brand-logo"><span class="brand-kite-cover"></span>${svg}</div></div>`;

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.setContent(html);
    const box = await page.evaluate(() => {
      const logo = document.querySelector('.brand-logo')?.getBoundingClientRect();
      const cover = document.querySelector('.brand-kite-cover')?.getBoundingClientRect();
      const kite = document.querySelector('.brand-logo .living-kite');
      const kiteBox = kite?.getBoundingClientRect();
      if (!logo || !cover || !kite || !kiteBox || logo.width === 0 || logo.height === 0)
        return null;
      const pct = (el: DOMRect) => ({
        top: ((el.top - logo.top) / logo.height) * 100,
        bottom: ((el.bottom - logo.top) / logo.height) * 100,
        left: ((el.left - logo.left) / logo.width) * 100,
        right: ((el.right - logo.left) / logo.width) * 100,
      });
      return { cover: pct(cover), kite: pct(kiteBox), hidden: kite.getAttribute('aria-hidden') };
    });
    assert.ok(box);
    assert.equal(box.hidden, 'true');
    for (const region of [box.cover, box.kite]) {
      assert.ok(region.top <= BAKED.top + 1, `starts at ${region.top}, baked top is ${BAKED.top}`);
      assert.ok(
        region.bottom >= BAKED.bottom - 1,
        `ends at ${region.bottom}, baked kite ends at ${BAKED.bottom}`,
      );
      assert.ok(Math.abs(region.left - BAKED.left) <= 1, `left ${region.left}`);
      assert.ok(Math.abs(region.right - BAKED.right) <= 1, `right ${region.right}`);
    }
  } finally {
    await browser.close();
  }
});
