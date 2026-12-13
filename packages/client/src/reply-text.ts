import type { AgentEvent } from '@crewkite/contracts';

export type ReplyParagraph = {
  kind: 'text';
  id: string;
  text: string;
  done: boolean;
  /** A tool can end a paragraph while the item is still open. Only the client completes it. */
  completion?: string;
  /** The original id when another paragraph uses it again. */
  source?: string;
};

type TextEvent = Extract<AgentEvent, { type: 'text.delta' | 'text.completed' }>;

// A whole item can repeat the deltas verbatim or already separate paragraphs.
function tailAfter(text: string, parts: readonly ReplyParagraph[]): string | null {
  for (const part of parts) {
    if (!text.startsWith(part.text)) return null;
    text = text.slice(part.text.length).replace(/^\r?\n\r?\n/, '');
  }
  return text;
}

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
  const completion = done ? { completion: event.text } : {};
  if (!current || !matches(current))
    return [...blocks, { kind: 'text', id, text: event.text, done, ...completion }];

  const afterTool = blocks.slice(at + 1).some((block) => block.kind === 'tool');
  // An id can come back for another message. Only the paragraphs since the last
  // completion can be part of this one.
  const earlier = done && current.source ? blocks.slice(0, at).filter(matches) : [];
  const prefix = earlier.slice(earlier.findLastIndex((part) => part.completion !== undefined) + 1);
  const tail = done ? tailAfter(event.text, prefix) : null;
  const repeated = done && (event.text === current.text || tail === current.text);
  const later = !repeated && (current.done || afterTool);
  let text = event.text;
  if (repeated) text = current.text;
  else if (done && !current.done && tail !== null) {
    text = afterTool ? (tailAfter(tail, [current]) ?? event.text) : tail;
  } else if (!done && !later) text = current.text + text;
  const next = [...blocks];
  if (later) {
    next[at] = { ...current, done: true };
    next.push({ kind: 'text', id: `part:${at}:${id}`, source: id, text, done, ...completion });
  } else next[at] = { ...current, text, done, ...completion };
  return next;
}
