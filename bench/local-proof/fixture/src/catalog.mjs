import { assertMinor } from './money.mjs';

export function makeCatalog(products) {
  const items = new Map();
  for (const product of products) {
    const { sku, name, unitMinor, retailClass, taxable } = product;
    if (typeof sku !== 'string' || !/^[A-Z0-9-]+$/.test(sku)) {
      throw new TypeError('invalid SKU');
    }
    if (items.has(sku)) {
      throw new Error(`duplicate SKU: ${sku}`);
    }
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError('product name is required');
    }
    assertMinor(unitMinor, 'unit price');
    if (typeof retailClass !== 'string' || retailClass === '') {
      throw new TypeError('retail class is required');
    }
    if (typeof taxable !== 'boolean') {
      throw new TypeError('taxable must be true or false');
    }
    items.set(sku, Object.freeze({ sku, name, unitMinor, retailClass, taxable }));
  }
  return items;
}
