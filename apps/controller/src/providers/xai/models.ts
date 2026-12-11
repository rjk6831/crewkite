/** The sentence the card shows for the models that run while credit spending is off. */
export const includedModelLine =
  'With credit spending off, turns run on the models the Grok client lists.';

const CREDIT_REFUSAL =
  'That model is not included on the plan. Turn on Allow credit spending to run it.';

const CREDIT_LINE = 'This model may bill prepaid credit.';

export type ModelDecision =
  | { allowed: true; credit: boolean; line: string | null }
  | { allowed: false; message: string };

/**
 * Whether a model id may launch. The included set is the ids the client listed.
 * An id that is not in that list counts as not included. Auto is not on the table.
 */
export function decideModel(
  id: string,
  creditSpending: boolean,
  listed: readonly string[],
): ModelDecision {
  if (listed.includes(id)) return { allowed: true, credit: false, line: null };
  if (!creditSpending) return { allowed: false, message: CREDIT_REFUSAL };
  return { allowed: true, credit: true, line: CREDIT_LINE };
}
