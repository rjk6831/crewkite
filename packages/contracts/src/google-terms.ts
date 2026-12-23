import { z } from 'zod';

export const GOOGLE_NOTICE =
  'Subscription turns use Google’s unmodified agent through ACP. Google handles sign-in. Don’t share your account or use that sign-in outside the official agent. With an assigned Google project key, CrewKite sends text and thread context directly to Google’s API. Keep personal, sensitive and confidential data out of unpaid requests.';
export const GOOGLE_TRUST_URL =
  'https://github.com/rjk6831/crewkite/blob/main/docs/terms.md#google';

// Earlier homes keep the acknowledgement with their setup. It grants no authority.
export const GoogleTermsSchema = z.strictObject({
  version: z.string().min(1).max(40),
  at: z.iso.datetime(),
});
