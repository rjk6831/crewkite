import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCatalog } from '../src/catalog.mjs';
import { checkout } from '../src/checkout.mjs';
import { quoteOrder } from '../src/order.mjs';

const products = [
  { sku: 'MUG', name: 'Mug', unitMinor: 599, retailClass: 'home', taxable: true },
  { sku: 'TEA', name: 'Tea', unitMinor: 301, retailClass: 'pantry', taxable: false },
];
const basket = [
  { sku: 'MUG', quantity: 2 },
  { sku: 'TEA', quantity: 1 },
];
const delivery = { mode: 'delivery', baseMinor: 400, freeAtMinor: 1_500 };
const taxBasisPoints = 1_000;

test('checkout extends quantities, taxes taxable lines and charges for delivery', () => {
  const { lines, subtotalMinor, taxMinor, shippingMinor, totalMinor } = checkout(
    basket,
    makeCatalog(products),
    { taxBasisPoints, shipping: delivery },
  );
  assert.deepEqual(
    lines.map((line) => line.subtotalMinor),
    [1198, 301],
  );
  assert.equal(subtotalMinor, 1499);
  assert.equal(taxMinor, 120);
  assert.equal(shippingMinor, 400);
  assert.equal(totalMinor, 2019);
});

test('the receipt prints the payable amounts in order', () => {
  assert.equal(
    quoteOrder({ products, basket, taxBasisPoints, delivery }).receipt,
    [
      '2 x Mug  $11.98',
      '1 x Tea  $3.01',
      'Subtotal  $14.99',
      'Tax  $1.20',
      'Shipping  $4.00',
      'Total  $20.19',
    ].join('\n'),
  );
});

test('delivery is free at the threshold, for pickup or with an empty basket', () => {
  const cases = [
    [basket, { ...delivery, freeAtMinor: 1499 }],
    [basket, { ...delivery, mode: 'pickup' }],
    [[], delivery],
  ];
  for (const [order, shipping] of cases) {
    assert.equal(
      checkout(order, makeCatalog(products), { taxBasisPoints, shipping }).shippingMinor,
      0,
    );
  }
});

test('invalid prices and quantities fail before producing a quote', () => {
  assert.throws(() => makeCatalog([{ ...products[0], unitMinor: -1 }]), /unit price/);
  assert.throws(() => makeCatalog([products[0], products[0]]), /duplicate SKU/);
  const catalog = makeCatalog(products);
  const options = { taxBasisPoints, shipping: delivery };
  assert.throws(() => checkout([{ sku: 'MISSING', quantity: 1 }], catalog, options), /unknown SKU/);
  assert.throws(() => checkout([{ sku: 'MUG', quantity: 0 }], catalog, options), /quantity/);
});

test('tax rounds each eligible line half up', () => {
  const product = { ...products[0], unitMinor: 15 };
  const split = [
    { sku: 'MUG', quantity: 1 },
    { sku: 'MUG', quantity: 1 },
  ];
  const summary = checkout(split, makeCatalog([product]), { taxBasisPoints, shipping: delivery });
  assert.equal(summary.taxMinor, 4);
});
