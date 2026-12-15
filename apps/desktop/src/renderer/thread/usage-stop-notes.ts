import type { ChatCatalogRead, MeteredFamily } from '@crewkite/contracts';
import { XAI_PLAN_MISSING, XAI_PLAN_OFF } from '../usage-presentation.ts';

/** What the Crew tab says beside a provider's usage stop, keyed by provider. */
export type StopNotes = Partial<Record<MeteredFamily, string>>;

// A missing plan window explains the stop even when the forecast has enough history.
export function xaiStopNotes(catalog: ChatCatalogRead | null): StopNotes {
  const grok = catalog?.families.find((entry) => entry.family === 'xai' && entry.enabled === true);
  if (!grok || grok.remaining.length > 0) return {};
  return {
    xai:
      grok.planReading === false
        ? `${XAI_PLAN_OFF}. Run /usage inside grok to see the plan.`
        : XAI_PLAN_MISSING,
  };
}

/** The id a stop row names in aria-describedby, so a screen reader reads the note with it. */
export const stopNoteId = (id: string) => `${id}-unreported`;
