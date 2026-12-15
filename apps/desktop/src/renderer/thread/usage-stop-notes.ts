import type { ChatCatalogRead, MeteredFamily } from '@crewkite/contracts';
import { XAI_PLAN_OFF, XAI_PLAN_PENDING } from '../usage-presentation.ts';

/** What the Crew tab says beside a provider's usage stop, keyed by provider. */
export type StopNotes = Partial<Record<MeteredFamily, string>>;

/**
 * Grok's stop has no allowance to count down. When the enabled preview reports no window, the stop
 * says why: the switch is off, or the next plan reading is still pending. That is a different fact from the forecast having too little
 * history, so the forecast line stays as it is. A reported window or any other provider adds
 * nothing.
 */
export function xaiStopNotes(catalog: ChatCatalogRead | null): StopNotes {
  const grok = catalog?.families.find((entry) => entry.family === 'xai' && entry.enabled === true);
  if (!grok || grok.remaining.length > 0) return {};
  return {
    xai:
      grok.planReading === false
        ? `${XAI_PLAN_OFF}. Run /usage inside grok to see the plan.`
        : XAI_PLAN_PENDING,
  };
}

/** The id a stop row names in aria-describedby, so a screen reader reads the note with it. */
export const stopNoteId = (id: string) => `${id}-unreported`;
