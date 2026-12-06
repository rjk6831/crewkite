import { assertMinor } from './money.mjs';

export function shippingCharge(subtotalMinor, lineCount, shipping) {
  const { mode, baseMinor, freeAtMinor } = shipping;
  if (mode !== 'pickup' && mode !== 'delivery') {
    throw new RangeError('shipping mode must be pickup or delivery');
  }
  assertMinor(baseMinor, 'delivery fee');
  if (freeAtMinor !== undefined) {
    assertMinor(freeAtMinor, 'free delivery threshold');
  }
  if (mode === 'pickup' || lineCount === 0) {
    return 0;
  }
  if (freeAtMinor !== undefined && subtotalMinor >= freeAtMinor) {
    return 0;
  }
  return baseMinor;
}
