import { makeCatalog } from './catalog.mjs';
import { checkout } from './checkout.mjs';
import { formatReceipt } from './receipt.mjs';

export function quoteOrder(input) {
  const { products, basket, taxBasisPoints, delivery } = input;
  const catalog = makeCatalog(products);
  const summary = checkout(basket, catalog, {
    taxBasisPoints,
    shipping: delivery,
  });
  return { summary, receipt: formatReceipt(summary) };
}
