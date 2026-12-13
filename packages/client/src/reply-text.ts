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

const startBreaks = /^[\r\n]+/;
const sentenceEnd = /[.!?…。！？]["'”’)]*$/u;
function withoutEndBreaks(text: string) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\r' || text[end - 1] === '\n')) end--;
  return text.slice(0, end);
}

// A provider can send the blank line on either side of a tool, even split across deltas.
// Keep indentation and blank lines inside Markdown intact.
export function joinParagraphs(parts: readonly string[]): string {
  return parts
    .map((part, index) => {
      const text = index ? part.replace(startBreaks, '') : part;
      return index === parts.length - 1 ? text : withoutEndBreaks(text);
    })
    .join('\n\n');
}

const body = (text: string) => withoutEndBreaks(text.replace(startBreaks, ''));

// A completion may be the last paragraph alone. A matching prefix identifies a
// whole item. A later correction stays between the calls that surrounded it.
function matchItem(text: string, earlier: ReplyParagraph[], last: string) {
  const corrections = new Map<ReplyParagraph, string>();
  for (const [index, part] of earlier.entries()) {
    const known = body(corrections.get(part) ?? part.text);
    text = text.replace(startBreaks, '');
    const following = earlier[index + 1];
    const anchor = body(following?.text ?? last);
    if (!text.startsWith(known)) {
      if (!text) return null;
      // A trailing tool has no delta to mark where a revised paragraph ends.
      // Use the next known paragraph or an explicit break in the completion.
      const at = anchor ? (following ? text.indexOf(anchor) : text.lastIndexOf(anchor)) : -1;
      const end = at >= 0 ? at : text.search(/\r?\n\r?\n/);
      const revised = end < 0 ? text : text.slice(0, end).trimEnd();
      // A final paragraph alone may have its own line breaks. Only replace
      // the introduction when the next delta anchors the end of a sentence.
      if (
        !index &&
        (at < 1 || (!sentenceEnd.test(revised) && !text.slice(revised.length, at).includes('\n')))
      )
        return null;
      if (!revised || (end < 1 && anchor)) return null;
      corrections.set(part, revised);
      text = end < 0 ? '' : text.slice(end);
      continue;
    }
    text = text.slice(known.length);
    // A missing delta can span the end of the introduction and the beginning
    // of the answer. Split at the provider's break before guessing from punctuation.
    const split = text.search(/\r?\n\r?\n/);
    if (split > 0) {
      const next = text.slice(split).replace(startBreaks, '');
      const finish = text.slice(0, split);
      const at = anchor ? next.indexOf(anchor) : 0;
      const alreadyShown = anchor && finish.startsWith(anchor) && !/^[.!?…。！？]+$/u.test(anchor);
      if (
        at >= 0 &&
        !alreadyShown &&
        !sentenceEnd.test(known.trimEnd()) &&
        !/[\r\n]/.test(finish)
      ) {
        corrections.set(part, known + finish);
        if (following && at) corrections.set(following, next.slice(0, at) + anchor);
        text = next;
        continue;
      }
    }
    // A sentence can finish after the last call with no further delta.
    if (!anchor && /[\p{L}\p{M}\p{N}]$/u.test(known)) {
      const stop = /^[.!?…。！？]+/u.exec(text);
      if (stop) {
        corrections.set(part, known + stop[0]);
        text = text.slice(stop[0].length);
      }
    }
    // A gap between intact deltas can belong to either paragraph. A break
    // or a finished sentence puts the missing words with the next one.
    const rest = text.replace(startBreaks, '');
    if (!anchor || rest.startsWith(anchor)) continue;
    if (!following && !rest.endsWith(anchor)) continue;
    // A later paragraph can quote this one. Only the last delta can anchor the suffix.
    const nextIsLast = !following || (index + 2 === earlier.length && !last);
    const at =
      nextIsLast && rest.endsWith(anchor) ? rest.length - anchor.length : rest.indexOf(anchor);
    if (at < 1) continue;
    const gap = rest.slice(0, at);
    const missing = gap.trimEnd();
    if (!missing) {
      text = rest.slice(at);
    } else if (
      text === rest &&
      !sentenceEnd.test(known.trimEnd()) &&
      (sentenceEnd.test(missing) || /[\r\n]/.test(gap) || /^[\p{L}\p{M}\p{N}]+$/u.test(missing))
    ) {
      corrections.set(part, known + missing);
      text = rest.slice(at);
    } else if (following && !/[\r\n]/.test(gap)) {
      corrections.set(following, gap + anchor);
    }
  }
  return { tail: text.replace(startBreaks, ''), corrections };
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
  let current = blocks[at];
  const done = event.type === 'text.completed';
  const completion = done ? { completion: event.text } : {};
  if (!current || !matches(current))
    return [...blocks, { kind: 'text', id, text: event.text, done, ...completion }];

  const next = [...blocks];
  if (done && event.text === current.completion) return next;
  const afterTool = blocks.slice(at + 1).some((block) => block.kind === 'tool');
  let later = current.done || afterTool;
  let text = event.text;
  if (!done) {
    if (!later) text = current.text + text;
  } else if (text === current.text) later = false;
  else if (!current.done && (current.source || afterTool)) {
    // A client can reuse an id for another message. Earlier completions belong
    // to the old message, even when the id matches.
    const previous = blocks.slice(0, at).filter(matches);
    const earlier = previous.slice(
      previous.findLastIndex((part) => part.completion !== undefined) + 1,
    );
    // The stream already fixes the order. Only infer boundaries when the completed
    // item contains a correction or words that the stream omitted.
    const chunks = [...earlier, current].map((part) => part.text);
    if (text === chunks.join('') || text === joinParagraphs(chunks)) {
      next[at] = { ...current, done, ...completion };
      return next;
    }
    if (afterTool) earlier.push(current);
    const item = earlier.length ? matchItem(text, earlier, afterTool ? '' : current.text) : null;
    if (item) {
      for (const [part, text] of item.corrections) {
        if (part === current) current = { ...part, text };
        else next[blocks.indexOf(part)] = { ...part, text };
      }
      if (afterTool && item.tail === '') {
        next[at] = { ...current, done, ...completion };
        return next;
      }
      text = item.tail;
    }
  }
  if (later) {
    next[at] = { ...current, done: true };
    next.push({ kind: 'text', id: `part:${at}:${id}`, source: id, text, done, ...completion });
  } else next[at] = { ...current, text, done, ...completion };
  return next;
}
