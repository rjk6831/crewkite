import { priceCart } from './cart.mjs';
import { sumMinor } from './money.mjs';
import { shippingCharge } from './shipping.mjs';
import { cartTax } from './tax.mjs';

export function checkout(order, catalog, options) {
  const { lines, subtotalMinor } = priceCart(order, catalog);
  const taxMinor = cartTax(lines, options.taxBasisPoints);
  const shippingMinor = shippingCharge(subtotalMinor, lines.length, options.shipping);
  return {
    lines,
    subtotalMinor,
    taxMinor,
    shippingMinor,
    totalMinor: sumMinor([subtotalMinor, taxMinor, shippingMinor]),
  };
}
