import { assertMinor, sumMinor } from './money.mjs';

export function priceCart(order, catalog) {
  const lines = [];
  for (const { sku, quantity } of order) {
    const product = catalog.get(sku);
    if (!product) {
      throw new Error(`unknown SKU: ${sku}`);
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new RangeError('quantity must be a positive safe integer');
    }
    lines.push({
      ...product,
      quantity,
      subtotalMinor: assertMinor(product.unitMinor * quantity, 'extended price'),
    });
  }
  return { lines, subtotalMinor: sumMinor(lines.map((line) => line.subtotalMinor)) };
}
