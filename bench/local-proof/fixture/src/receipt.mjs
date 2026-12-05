import { dollars } from './money.mjs';

export function formatReceipt(summary) {
  const rows = summary.lines.map(
    (line) => `${line.quantity} x ${line.name}  ${dollars(line.subtotalMinor)}`,
  );
  rows.push(
    `Subtotal  ${dollars(summary.subtotalMinor)}`,
    `Tax  ${dollars(summary.taxMinor)}`,
    `Shipping  ${dollars(summary.shippingMinor)}`,
    `Total  ${dollars(summary.totalMinor)}`,
  );
  return rows.join('\n');
}
