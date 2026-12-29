import { z } from 'zod';
import { LandingLevelSchema } from './chat-landing.ts';

// A night pass is one yes for one time away. It names projects with the exact landing rules the
// person saw, and it lets changes land there until its end without asking again after a restart.
// The controller keeps it in memory alone, and only the app's window opens one (Proposed ADR 0093).

const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`));
const timestamp = z.iso.datetime();
const name = z.string().max(200);

export const MAX_PASS_PROJECTS = 20;
export const MAX_PASS_LOOPS = 50;
/** A base branch, " of " and the full host/owner/repository, all ASCII. */
export const MAX_PASS_DESTINATION = 200 + 4 + 253 + 1 + 100 + 1 + 100;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** A loop with the exact version the person saw. A loop saved again since is another one. */
export const NightPassLoopSchema = z.strictObject({ recipeId: id('rcp'), versionHash: hash });
export type NightPassLoop = z.infer<typeof NightPassLoopSchema>;

export const NightPassProjectSchema = z.strictObject({
  projectId: id('prj'),
  /** The hash of the landing rules the person approved. Rules that changed since are not covered. */
  rules: hash,
  /** The loops whose work may land, although the rules keep scheduled runs out. */
  loops: z.array(NightPassLoopSchema).max(MAX_PASS_LOOPS),
  /** Whether CrewKite may take back a merge of its own that breaks the base. */
  takeBack: z.boolean(),
});
export type NightPassProject = z.infer<typeof NightPassProjectSchema>;

export const OpenNightPassPayloadSchema = z.strictObject({
  /** The window adds the start of this time away before it shows a new question. */
  since: timestamp.optional(),
  until: timestamp,
  projects: z.array(NightPassProjectSchema).min(1).max(MAX_PASS_PROJECTS),
  /**
   * Null for a new pass. When the app gives one back to a controller that started again, the start
   * of the time away it was opened for. It fits no other.
   */
  again: timestamp.nullable(),
});
export type OpenNightPassPayload = z.infer<typeof OpenNightPassPayloadSchema>;
export const CloseNightPassPayloadSchema = z.strictObject({});
export const ReadNightPassPayloadSchema = z.strictObject({});

export const NightPassSchema = OpenNightPassPayloadSchema.omit({ again: true }).extend({
  since: timestamp,
});
export type NightPass = z.infer<typeof NightPassSchema>;

/** One project a pass can cover: its rules let changes merge, and nothing holds them now. */
export const NightPassChoiceSchema = z.strictObject({
  projectId: id('prj'),
  name,
  level: LandingLevelSchema,
  /** Where its changes go, such as `main of acme/shop`. */
  into: z.string().max(MAX_PASS_DESTINATION),
  rules: NightPassProjectSchema.shape.rules,
  /** Why it cannot be covered now, or null. */
  held: z.string().max(300).nullable(),
  /** The loops that are on, where the rules keep their work out unless the pass names them. */
  loops: z.array(NightPassLoopSchema.extend({ name, next: timestamp.nullable() })),
});
export type NightPassChoice = z.infer<typeof NightPassChoiceSchema>;

export const NightPassReadSchema = z.strictObject({
  /** The pass that is open now, or null. */
  pass: NightPassSchema.nullable(),
  /** Each project whose rules let changes merge. */
  choices: z.array(NightPassChoiceSchema),
});
export type NightPassRead = z.infer<typeof NightPassReadSchema>;
