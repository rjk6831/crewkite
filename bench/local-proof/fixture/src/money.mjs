export function assertMinor(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a nonnegative safe integer`);
  }
  return value;
}

export function assertBasisPoints(value, label) {
  assertMinor(value, label);
  if (value > 10_000) {
    throw new RangeError(`${label} must be between 0 and 10000`);
  }
  return value;
}

export function sumMinor(values) {
  return values.reduce((sum, value) => assertMinor(sum + value, 'sum'), 0);
}

export function scaleMinor(value, basisPoints) {
  assertMinor(value, 'amount');
  assertBasisPoints(basisPoints, 'rate');
  return Number((BigInt(value) * BigInt(basisPoints) + 5_000n) / 10_000n);
}

export function dollars(value) {
  assertMinor(value, 'amount');
  const minor = BigInt(value);
  return `$${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;
}
