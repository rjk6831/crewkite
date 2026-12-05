import { assertBasisPoints, scaleMinor, sumMinor } from './money.mjs';

export function cartTax(lines, taxBasisPoints) {
  assertBasisPoints(taxBasisPoints, 'tax rate');
  return sumMinor(
    lines
      .filter((line) => line.taxable)
      .map((line) => scaleMinor(line.subtotalMinor, taxBasisPoints)),
  );
}
