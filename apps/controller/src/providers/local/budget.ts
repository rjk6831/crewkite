import {
  BYTES_PER_TOKEN_ESTIMATE,
  LOCAL_OUTLINE_SHARE,
  LOCAL_REPLY_MARGIN,
  LOCAL_SUMMARY_TOKENS,
  localBudget,
  localReplyFloor,
} from '@crewkite/contracts';

// The sizes a Local prompt may use, derived from the one reply rule in contracts. The chat turn,
// the file proposal and the orchestrator's fit check all read their room from here.

/** Tokens the prompt may take: the context less the margin and the smallest reply. */
export const localPromptRoom = (contextLength: number) =>
  Math.max(0, contextLength - LOCAL_REPLY_MARGIN - localReplyFloor(contextLength));

/**
 * Bytes one thread read may take: the prompt room that `promptTokens` leaves, at three bytes a
 * token, and never more than `capBytes`. The room is already short of the margin and the smallest
 * reply, so a read that fills it still leaves the reply its floor. Zero when nothing is left.
 */
export function localThreadReadBytes(
  contextLength: number,
  promptTokens: number,
  capBytes: number,
): number {
  const left = Math.max(0, localPromptRoom(contextLength) - Math.max(0, promptTokens));
  return Math.min(Math.max(0, capBytes), left * BYTES_PER_TOKEN);
}

/**
 * The output cap of a file proposal on an instance with this context. It is the smallest reply
 * the rule allows, which holds for any prompt inside `localPromptRoom`. Null when the context is
 * too small for any prompt to leave that reply.
 */
export function localProposalBudget(contextLength: number) {
  if (contextLength - LOCAL_REPLY_MARGIN < localReplyFloor(contextLength)) return null;
  return localBudget(contextLength, localPromptRoom(contextLength), true);
}

const BYTES_PER_TOKEN = BYTES_PER_TOKEN_ESTIMATE;
// The project outline takes up to 18 percent of the context and the rolling summary about 300
// tokens, both before any file, so a slice cannot count on that part of the room.
const OUTLINE_SHARE = LOCAL_OUTLINE_SHARE;
const SUMMARY_TOKENS = LOCAL_SUMMARY_TOKENS;

/** Keep most of the input room for instructions and targeted tool reads. */
export function localEvidenceBytes(contextLength: number): number {
  return Math.min(8192, Math.floor(localPromptRoom(contextLength) / 4) * BYTES_PER_TOKEN);
}

/** An estimate for planning before the model's tokenizer is available. */
export function localSliceFileBytes(contextLength: number): number {
  const room = localPromptRoom(contextLength);
  return (
    Math.max(0, room - Math.floor(contextLength * OUTLINE_SHARE) - SUMMARY_TOKENS) * BYTES_PER_TOKEN
  );
}

/** Source charged by the planning estimate, including rounding at each file boundary. */
export const localSliceSourceBytes = (files: readonly { bytes: number }[]) =>
  files.reduce((sum, file) => sum + Math.ceil(file.bytes / BYTES_PER_TOKEN) * BYTES_PER_TOKEN, 0);

/**
 * Whether a slice naming these files can run on Local: no image among them, and the files fit in
 * the prompt room once the outline and the summary have their share.
 */
export function localSliceFits(
  files: readonly { path: string; bytes: number }[],
  contextLength: number,
  hasImage: boolean,
): boolean {
  if (hasImage || !Number.isFinite(contextLength) || contextLength <= 0) return false;
  const usable = localSliceFileBytes(contextLength);
  return usable > 0 && localSliceSourceBytes(files) <= usable;
}
