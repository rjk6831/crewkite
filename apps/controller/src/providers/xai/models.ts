// Models the plan includes, from grok.com/help/account-and-billing/pricing, read 7 Dec 2026.
// shortcut: match by documented id prefixes. Upgrade path: exact ids from the live list.

const INCLUDED = [
  { name: 'Grok 4.7', prefixes: ['grok-4.7', 'grok-4-7'] },
  { name: 'Grok 4.6', prefixes: ['grok-4.6', 'grok-4-6'] },
  { name: 'Grok 4.5', prefixes: ['grok-4.5', 'grok-4-5'] },
  { name: 'Composer 2.5', prefixes: ['composer-2.5', 'composer-2-5'] },
] as const;

/** The sentence the card shows for the models that run while credit spending is off. */
export const includedModelLine =
  'With credit spending off, turns run on Grok 4.7, Grok 4.6, Grok 4.5 and Composer 2.5.';

const CREDIT_REFUSAL =
  'That model is not included on the plan. Turn on Allow credit spending to run it.';

const CREDIT_LINE = 'This model may bill prepaid credit.';

export type ModelDecision =
  | { allowed: true; credit: boolean; line: string | null }
  | { allowed: false; message: string };

/** Whether a model id may launch. Unknown ids count as not included. Auto is not on the table. */
export function decideModel(id: string, creditSpending: boolean): ModelDecision {
  const included = INCLUDED.some((row) =>
    row.prefixes.some((prefix) => id === prefix || id.startsWith(`${prefix}-`)),
  );
  if (included) return { allowed: true, credit: false, line: null };
  if (!creditSpending) return { allowed: false, message: CREDIT_REFUSAL };
  return { allowed: true, credit: true, line: CREDIT_LINE };
}
