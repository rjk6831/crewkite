import { z } from 'zod';

export const GOOGLE_NOTICE =
  'CrewKite runs Google’s unmodified agent through ACP, an interface Google permits. Google handles sign-in. CrewKite never reads your Google credentials. Don’t share your account or use the agent’s sign-in outside the official agent.';
export const GOOGLE_TRUST_URL =
  'https://github.com/rjk6831/crewkite/blob/main/docs/terms.md#google';

// Earlier homes keep the acknowledgement with their setup. It grants no authority.
export const GoogleTermsSchema = z.strictObject({
  version: z.string().min(1).max(40),
  at: z.iso.datetime(),
});
