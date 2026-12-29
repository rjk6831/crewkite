import { z } from 'zod';
import { SpendSchema } from './chat.ts';
import { LandingLevelSchema, type LandingState } from './chat-landing.ts';
import { type Landing, LandingPauseSchema } from './landing.ts';

// The assembly line: where each change of a project stands on its way out, and what the line did in
// the last days. One line is one project that has Landing on. The controller reads all of it from
// the threads and the landing record, so no second count can drift from them.

const taskId = z.string().regex(/^tsk_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const projectId = z.string().regex(/^prj_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const timestamp = z.iso.datetime();
const count = z.number().int().nonnegative();

/** The stations, in the order a change goes through them. A change that needs no fix skips one. */
export const STATIONS = [
  'build',
  'review',
  'fix',
  'checks',
  'queue',
  'merge',
  'watch',
  'deploy',
] as const;
export const StationSchema = z.enum(STATIONS);
export type Station = z.infer<typeof StationSchema>;

/** The last station of a line at each level. Landing that is off moves nothing past the review. */
export const LAST_STATION: Record<z.infer<typeof LandingLevelSchema>, Station> = {
  off: 'fix',
  branch: 'checks',
  'pull-request': 'queue',
  merge: 'watch',
  deploy: 'deploy',
};

const STEP_STATION: Record<Landing['step'], Station> = {
  gate: 'checks',
  accept: 'checks',
  push: 'queue',
  open: 'queue',
  checks: 'queue',
  merge: 'merge',
  after: 'watch',
  deploy: 'deploy',
  back: 'watch',
};

/**
 * Where a landing stands. A repair is a turn of the thread, so its station is that of the turn:
 * `fixing` tells a fix from the review after it. GitHub's checks belong to the merge once the
 * change's turn has come.
 */
export function landingStation(
  landing: { state: LandingState } & Pick<Landing, 'step' | 'line'>,
  fixing: boolean,
): Station {
  if (landing.state === 'repairing') return fixing ? 'fix' : 'review';
  if (landing.step === 'checks' && landing.line?.turn) return 'merge';
  return STEP_STATION[landing.step];
}

export const LINE_DAYS = [1, 7, 30] as const;
export const ReadAssemblyLinePayloadSchema = z.strictObject({
  /** How many days back the numbers and the stopped work go. */
  days: z.union(LINE_DAYS.map((days) => z.literal(days))).default(7),
});
export type LineDays = z.infer<typeof ReadAssemblyLinePayloadSchema>['days'];

/** The most changes a line lists at its stations, and the most it lists as done. */
export const MAX_LINE_CHANGES = 40;
export const MAX_LINE_DONE = 5;
export const MAX_LINES = 40;

export const LineChangeSchema = z.strictObject({
  taskId,
  title: z.string().max(200),
  station: StationSchema,
  /** `moving` goes on by itself. `waiting` stands until the person does something. */
  state: z.enum(['moving', 'waiting']),
  /** What happens there, or why it stands. */
  line: z.string().max(600),
  /** When it got there. */
  since: timestamp,
  /** The turns that fixed it so far, those of the crew before landing included. */
  fixes: count,
  /** Its pull request. */
  url: z.string().max(500).nullable(),
});
export type LineChange = z.infer<typeof LineChangeSchema>;

/** A change that left the line: it went as far as the rules let it, or it was taken back. */
export const LineDoneSchema = LineChangeSchema.pick({
  taskId: true,
  title: true,
  line: true,
  fixes: true,
  url: true,
}).extend({ at: timestamp, takenBack: z.boolean() });
export type LineDone = z.infer<typeof LineDoneSchema>;

/**
 * What the line did in the days asked for. A change is counted once, however often it was held and
 * started again before it got through. `entered` counts the changes that got on the line in those
 * days, and the rest the changes that came to an end in them.
 */
export const LineNumbersSchema = z.strictObject({
  entered: count,
  landed: count,
  /** Landed on the first try with no turn that fixed it, and not taken back since. */
  firstTime: count,
  /** Landed after a fix, or after it was held for another reason than a spot check. */
  repaired: count,
  /** Merged and taken back by CrewKite, or the person pressed Undo. */
  takenBack: count,
  /** Did not pass, and still on the line. */
  held: count,
  /** Picked for a spot check, whatever came of it. Every gate had let these through. */
  picked: count,
  /** The picked ones that still wait for the person. They have not come to an end. */
  unread: count,
  /** Taken off the line by the person: stopped, kept out, accepted by hand or deleted. */
  stopped: count,
  /** From the first turn of the work to the end, the middle one of the landed changes. */
  medianMs: count.nullable(),
  /** The turns behind every change that ended, with what they used. */
  turns: count,
  tokensIn: count.nullable(),
  tokensOut: count.nullable(),
  tokensInTurns: count,
  tokensOutTurns: count,
  /** What API connections cost. Null when only subscriptions and Local worked on them. */
  spend: SpendSchema.nullable(),
});
export type LineNumbers = z.infer<typeof LineNumbersSchema>;

export const LineSchema = z.strictObject({
  projectId,
  name: z.string().max(200),
  level: LandingLevelSchema,
  paused: LandingPauseSchema.nullable(),
  /** Why the rules let nothing through until the person saves them again, or null. */
  unconfirmed: z.string().max(300).nullable(),
  /** The ones that wait for the person come first, then the ones furthest along. */
  changes: z.array(LineChangeSchema).max(MAX_LINE_CHANGES),
  moreChanges: count,
  /** Newest first. */
  done: z.array(LineDoneSchema).max(MAX_LINE_DONE),
  numbers: LineNumbersSchema,
});
export type Line = z.infer<typeof LineSchema>;

export const AssemblyLineReadSchema = z.strictObject({
  since: timestamp,
  /** By name. */
  lines: z.array(LineSchema).max(MAX_LINES),
  moreLines: count,
});
export type AssemblyLineRead = z.infer<typeof AssemblyLineReadSchema>;
