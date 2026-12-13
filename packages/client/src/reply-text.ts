import type { AgentEvent } from '@crewkite/contracts';

export type ReplyParagraph = {
  kind: 'text';
  id: string;
  text: string;
  done: boolean;
  /** The original item when a tool split it into several paragraphs. */
  source?: string;
};

type TextEvent = Extract<AgentEvent, { type: 'text.delta' | 'text.completed' }>;

/**
 * A client can keep one text item open across a tool call. Keep each paragraph where it
 * arrived, even when completion repeats the entire item or corrects the last few words.
 * The controller needs only tool boundaries. The desktop keeps the cards between them.
 */
export function replyText<B extends { kind: string; id?: string; source?: string }>(
  blocks: readonly (B | ReplyParagraph)[],
  event: TextEvent,
): (B | ReplyParagraph)[] {
  const id = `text:${event.itemId}`;
  const matches = (block: B | ReplyParagraph): block is ReplyParagraph =>
    block.kind === 'text' && (block.id === id || block.source === id);
  const at = blocks.findLastIndex(matches);
  const current = blocks[at];
  const done = event.type === 'text.completed';
  if (!current || !matches(current))
    return [...blocks, { kind: 'text', id, text: event.text, done }];

  const afterTool = blocks.slice(at + 1).some((block) => block.kind === 'tool');
  const prefix =
    done && current.source
      ? blocks
          .slice(0, at)
          .filter(matches)
          .map((part) => part.text)
          .join('')
      : '';
  const full = prefix + current.text;
  const repeated = done && (event.text === current.text || event.text === full);
  const later = !repeated && (current.done || afterTool);
  let text = event.text;
  if (repeated) text = current.text;
  else if (done) {
    const covered = later ? full : prefix;
    if (text.startsWith(covered)) text = text.slice(covered.length);
  } else if (!later) text = current.text + text;
  const next = [...blocks];
  if (later) {
    next[at] = { ...current, done: true };
    next.push({ kind: 'text', id: `part:${at}:${id}`, source: id, text, done });
  } else next[at] = { ...current, text, done };
  return next;
}
