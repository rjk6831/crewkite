import {
  CAPTAIN_ANSWER_CHARACTERS,
  CAPTAIN_SUGGESTIONS_MAX,
  type CaptainSuggestion,
  CaptainSuggestionSchema,
  normalizeNoteText,
} from '@crewkite/contracts';
import { isObject } from '../design/import.ts';
import type { CaptainRefs } from './brief.ts';

// A Captain answer is words and, at its end, a json block of suggestions. Each suggestion is held
// to the contract as it stands. One that names a thread the brief did not hold, or does not fit,
// is left out and counted. Nothing is repaired and no second turn asks again.

const FENCE = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi;

// The person reads a suggestion and then sends it. A thread can plant text the screen does not
// draw, such as Unicode tags, variation selectors or a Hangul filler, so nothing invisible stays in
// what the click would send. An emoji can lose its color or split into its parts.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const words = (value: unknown) =>
  typeof value === 'string' ? normalizeNoteText(value.replace(INVISIBLE, '')) : '';
const line = (value: unknown) => words(value).replaceAll(/\s+/g, ' ');

function suggestion(value: unknown, refs: CaptainRefs): CaptainSuggestion | null {
  if (!isObject(value)) return null;
  const { kind } = value;
  const why = line(value.why);
  const state = 'open';
  const thread = refs.threads.get(String(value.thread));
  const read = CaptainSuggestionSchema.safeParse(
    kind === 'start'
      ? {
          kind,
          state,
          why,
          projectId: refs.projects.get(String(value.project)),
          title: line(value.title),
          text: words(value.text),
        }
      : kind === 'message'
        ? {
            kind,
            state,
            why,
            taskId: thread?.taskId,
            title: thread?.title,
            text: words(value.text),
            seen: thread?.seen,
          }
        : { kind, state, why, taskId: thread?.taskId, title: thread?.title },
  );
  return read.success ? read.data : null;
}

export type CaptainAnswer = {
  text: string;
  suggestions: CaptainSuggestion[];
  /** What was left out, as one line, or null. */
  note: string | null;
};

export function readCaptainAnswer(answer: string, refs: CaptainRefs): CaptainAnswer {
  // The block is the last fence that speaks of suggestions, so a fence the model quoted from a
  // thread or wrote as an example stays in the text.
  const block = [...answer.matchAll(FENCE)].findLast((match) =>
    match[1]?.includes('"suggestions"'),
  );
  let text = normalizeNoteText(
    block ? answer.slice(0, block.index) + answer.slice(block.index + block[0].length) : answer,
  );
  let notes: string[] = [];
  let suggestions: CaptainSuggestion[] = [];
  if (block) {
    let listed: unknown;
    try {
      listed = (JSON.parse(block[1] ?? '') as { suggestions?: unknown }).suggestions;
    } catch {
      listed = undefined;
    }
    if (Array.isArray(listed)) {
      suggestions = listed
        .flatMap((value) => suggestion(value, refs) ?? [])
        .slice(0, CAPTAIN_SUGGESTIONS_MAX);
      const dropped = listed.length - suggestions.length;
      if (dropped)
        notes = [
          `CrewKite left out ${dropped} ${dropped === 1 ? 'suggestion' : 'suggestions'} it could not match to a thread or a project.`,
        ];
    } else notes = ['Captain wrote suggestions CrewKite could not read, so they are left out.'];
  }
  if (text.length > CAPTAIN_ANSWER_CHARACTERS) {
    text = text.slice(0, CAPTAIN_ANSWER_CHARACTERS).toWellFormed().trimEnd();
    notes.push('The answer was longer than CrewKite keeps, so its end is cut.');
  }
  return { text, suggestions, note: notes.join(' ') || null };
}
