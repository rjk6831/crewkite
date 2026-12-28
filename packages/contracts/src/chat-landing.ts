import { z } from 'zod';

// What a chat thread shows of its last landing, and the words both share. The policy and the
// record of a landing are in landing.ts, which builds on the chat contract.

const timestamp = z.iso.datetime();

/** How far a change goes on its own, lowest first. Each level includes the ones before it. */
export const LANDING_LEVELS = ['off', 'branch', 'pull-request', 'merge', 'deploy'] as const;
export const LandingLevelSchema = z.enum(LANDING_LEVELS);
export type LandingLevel = z.infer<typeof LandingLevelSchema>;

/** Whether a landing at `level` goes as far as `step`. */
export const landingReaches = (level: LandingLevel, step: LandingLevel) =>
  LANDING_LEVELS.indexOf(level) >= LANDING_LEVELS.indexOf(step);

/**
 * checking, repairing, publishing and waiting are running. landed went as far as its level. held
 * needs the person and says why. stopped was ended by the person, who also starts it again.
 */
export const LandingStateSchema = z.enum([
  'checking',
  'repairing',
  'publishing',
  'waiting',
  'landed',
  'held',
  'stopped',
]);
export type LandingState = z.infer<typeof LandingStateSchema>;
export const RUNNING_LANDING: readonly LandingState[] = [
  'checking',
  'repairing',
  'publishing',
  'waiting',
];

export const LandingIdSchema = z.string().regex(/^lnd_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/** What a thread shows of its last landing. Captain and the thread list read it. */
export const ChatLandingSchema = z.strictObject({
  /** Null when the person kept the thread out before anything landed. */
  id: LandingIdSchema.nullable(),
  state: LandingStateSchema,
  level: LandingLevelSchema,
  at: timestamp,
  reason: z.string().min(1).max(300).nullable(),
  commit: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .nullable(),
  url: z.string().max(500).nullable(),
  /** It waits while other changes of the project merge first. */
  inLine: z.literal(true).optional(),
});
export type ChatLanding = z.infer<typeof ChatLandingSchema>;
