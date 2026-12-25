import {
  AnswerCaptainSuggestionPayloadSchema,
  AskCaptainPayloadSchema,
  CaptainChangedSchema,
  type CaptainRead,
  CaptainReadSchema,
  type CaptainSettings,
  CaptainSettingsReadSchema,
  SetCaptainPayloadSchema,
  StopCaptainPayloadSchema,
} from '@crewkite/contracts';
import { dispatch, read, run, type ThreadSource } from '../thread/commands.ts';

// The Captain commands the page and its settings send. The page reads Captain again after each
// one, through the event the controller sends, so no answer here carries the conversation.

type SetCaptain = Parameters<typeof SetCaptainPayloadSchema.parse>[0] &
  Partial<Omit<CaptainSettings, 'hidden'>> & { project?: { projectId: string; hidden: boolean } };
type Answer = ReturnType<typeof AnswerCaptainSuggestionPayloadSchema.parse>['answer'];

export const readCaptain = (source: ThreadSource): Promise<CaptainRead> =>
  read(source, 'ReadCaptain', {}, CaptainReadSchema);

/** The settings alone. The rail reads them to know whether to show Captain. */
export const readCaptainSettings = async (source: ThreadSource): Promise<CaptainSettings> =>
  (await read(source, 'ReadCaptainSettings', {}, CaptainSettingsReadSchema)).settings;

/** Saves one change and answers with every setting as it is now. */
export async function setCaptain(
  source: ThreadSource,
  change: SetCaptain,
): Promise<CaptainSettings> {
  await run(source, 'SetCaptain', SetCaptainPayloadSchema.parse(change));
  return readCaptainSettings(source);
}

export async function askCaptain(source: ThreadSource, text: string): Promise<string | null> {
  // Pasted text can hold control characters the contract refuses, and none of them mean anything.
  const payload = AskCaptainPayloadSchema.safeParse({ text });
  if (!payload.success)
    throw new Error('Captain takes plain text. Remove any special characters and ask again.');
  return (await read(source, 'AskCaptain', payload.data, CaptainChangedSchema)).turnId;
}

export const stopCaptain = (source: ThreadSource, turnId: string) =>
  run(source, 'StopCaptain', StopCaptainPayloadSchema.parse({ turnId }));

export const clearCaptain = (source: ThreadSource) => run(source, 'ClearCaptain', {});

/** What one click on a suggestion came to. moved: the thread has a newer message than was read. */
export type SuggestionResult =
  | { ok: true; next: string | null }
  | { ok: false; moved: boolean; next: string };

export async function answerSuggestion(
  source: ThreadSource,
  turnId: string,
  index: number,
  answer: Answer,
): Promise<SuggestionResult> {
  const payload = AnswerCaptainSuggestionPayloadSchema.safeParse({ turnId, index, answer });
  if (!payload.success)
    return {
      ok: false,
      moved: false,
      next: 'Write the message as plain text, without special characters.',
    };
  const result = await dispatch(source, 'AnswerCaptainSuggestion', payload.data);
  if (result.outcome === 'applied' || result.outcome === 'already-applied')
    return { ok: true, next: result.next ?? null };
  return {
    ok: false,
    moved: result.reason === 'captain-thread-moved',
    next: result.next ?? 'CrewKite did not accept this. Try again.',
  };
}
