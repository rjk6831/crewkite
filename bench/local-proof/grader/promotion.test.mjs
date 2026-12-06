import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const fixture = process.env.LOCAL_PROOF_FIXTURE;
if (!fixture) throw new Error('LOCAL_PROOF_FIXTURE must point to the completed checkout');
const { quoteOrder } = await import(pathToFileURL(resolve(fixture, 'src/order.mjs')).href);

const entry = (sku, unitMinor, retailClass = 'home', taxable = true) => ({
  sku,
  name: sku,
  unitMinor,
  retailClass,
  taxable,
});
const row = (sku) => ({ sku, quantity: 1 });
const delivery = { mode: 'delivery', baseMinor: 80, freeAtMinor: 201 };
const promotion = {
  code: 'HOME10',
  eligibleClasses: ['home'],
  basisPoints: 1_000,
  minimumEligibleMinor: 102,
  maximumDiscountMinor: 2,
};

test('capped allocation follows fractional share and basket order before charging tax and delivery', () => {
  const input = {
    products: [entry('A', 32), entry('B', 38), entry('C', 0), entry('D', 100, 'other', false)],
    basket: ['A', 'C', 'B', 'A', 'D'].map(row),
    delivery,
    taxBasisPoints: 1_080,
    promotion,
  };
  const saved = structuredClone(input);
  const { summary, receipt } = quoteOrder(input);
  assert.deepEqual(input, saved);
  assert.deepEqual(
    summary.lines.map(({ discountMinor }) => discountMinor),
    [1, 0, 1, 0, 0],
  );
  assert.deepEqual(
    summary.lines.map(({ netMinor }) => netMinor),
    [31, 0, 37, 32, 100],
  );
  assert.equal(summary.subtotalMinor, 202);
  assert.equal(summary.discountMinor, 2);
  assert.equal(summary.netMinor, 200);
  assert.equal(summary.taxMinor, 10);
  assert.equal(summary.shippingMinor, 80);
  assert.equal(summary.totalMinor, 290);
  assert.equal(summary.promotionCode, 'HOME10');
  assert.deepEqual(receipt.split('\n').slice(5), [
    'Subtotal  $2.02',
    'Promotion HOME10  -$0.02',
    'Tax  $0.10',
    'Shipping  $0.80',
    'Total  $2.90',
  ]);
});

test('allocation keeps large cent values exact and omits the promotion when the minimum is missed', () => {
  const ceiling = Number.MAX_SAFE_INTEGER;
  const input = {
    products: [entry('A', ceiling - 6), entry('B', 6)],
    basket: ['A', 'B'].map(row),
    delivery: { mode: 'pickup', baseMinor: 80 },
    taxBasisPoints: 0,
    promotion: { ...promotion, basisPoints: 5000, maximumDiscountMinor: undefined },
  };
  const { summary } = quoteOrder(input);
  assert.equal(summary.discountMinor, 4_503_599_627_370_496);
  assert.equal(summary.totalMinor, 4_503_599_627_370_495);
  assert.deepEqual(
    summary.lines.map(({ discountMinor }) => discountMinor),
    [4_503_599_627_370_493, 3],
  );

  const small = { ...input, basket: [row('B')] };
  const belowMinimum = quoteOrder(small);
  assert.equal(belowMinimum.summary.discountMinor, 0);
  assert.equal(belowMinimum.summary.lines[0].netMinor, 6);
  assert.equal(Object.hasOwn(belowMinimum.summary, 'promotionCode'), false);
  assert.doesNotMatch(belowMinimum.receipt, /Promotion/);
  assert.throws(() =>
    quoteOrder({
      ...small,
      promotion: { ...promotion, eligibleClasses: [' '] },
    }),
  );
});
