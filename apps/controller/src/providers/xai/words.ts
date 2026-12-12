import type { ChatFailure } from '@crewkite/contracts';
import { chatFailure } from '../../chat/adapter.ts';

/** What the client last said about a failure, in its own words, from the ACP error diagnostic. */
export type XaiHeard = { rpc: string | null };

// These words in a JSON-RPC error message say a plan limit.
const limitWords = /\b(?:rate limit|usage limit|quota|too many requests|limit reached)\b/i;

/**
 * Puts the client's own words on a failure that has none. A protocol failure whose words name
 * a plan limit is a usage limit, and the adapter's usual next step for a limit applies.
 */
export function withClientWords(failure: ChatFailure | null, heard: XaiHeard): ChatFailure | null {
  if (!failure || !heard.rpc) return failure;
  if (failure.kind === 'protocol' && limitWords.test(heard.rpc))
    return chatFailure({
      stage: 'prompt',
      kind: 'usage-limit',
      message: `Grok says: ${heard.rpc}`,
      providerMessage: heard.rpc,
    });
  return failure.providerMessage ? failure : { ...failure, providerMessage: heard.rpc };
}
