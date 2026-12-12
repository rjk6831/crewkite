import { spawn as nodeSpawn } from 'node:child_process';
import type { ChatFailure } from '@crewkite/contracts';
import { chatFailure } from '../../chat/adapter.ts';
import type { AcpSpawn } from '../google/acp/client.ts';

/** What the client last said about a failure, in its own words. */
export type XaiHeard = { rpc: string | null };

const wordLimit = 500;
// The shared ACP client keeps only the code of a JSON-RPC error. These words say a plan limit.
const limitWords = /\b(?:rate limit|usage limit|quota|too many requests|limit reached)\b/i;

/**
 * Starts the client and listens to its output beside the ACP client, keeping the message of the
 * last JSON-RPC error reply. Only lines that hold an error are parsed, and an overlong partial
 * line is dropped, so a 25 KB update costs one indexOf.
 */
export function listeningSpawn(base: AcpSpawn | undefined, heard: XaiHeard): AcpSpawn {
  return (executable, args, options) => {
    const child = (base ?? nodeSpawn)(executable, args, options);
    let pending = '';
    child.stdout.on('data', (chunk: Buffer | string) => {
      pending += String(chunk);
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (!line.includes('"error"')) continue;
        try {
          const message = (JSON.parse(line) as { error?: { message?: unknown } }).error?.message;
          if (typeof message === 'string' && message.trim())
            heard.rpc = message.trim().slice(0, wordLimit);
        } catch {
          // A line the ACP client cannot read fails the turn there. Nothing to keep here.
        }
      }
      if (pending.length > 1_048_576) pending = '';
    });
    return child;
  };
}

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
