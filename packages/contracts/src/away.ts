import { z } from 'zod';
import {
  ChatAskedFilesSchema,
  ChatPermissionOptionSchema,
  ChatToolKindSchema,
  ChatTurnIdSchema,
} from './chat.ts';
import { LandingIdSchema, LandingStateSchema } from './chat-landing.ts';
import { MAX_PASS_PROJECTS, NightPassProjectSchema } from './night-pass.ts';
import { SandboxLimitsSchema } from './sandbox.ts';
import { WebhookEventKindSchema } from './webhook.ts';

// While the person is away nobody can answer a question. One the thread's permissions do not cover
// is refused at once, the model hears why, and the work goes on without it. Away only refuses. It
// allows nothing that would have been asked about.

/** The longest a person can be away in one go. After it, questions wait for them again. */
export const MAX_AWAY_MS = 24 * 60 * 60_000;
/** The refusals and the events one record names. The rest are counted. */
export const MAX_AWAY_LINES = 100;
/** Each of these questions can carry 48 KiB of files and names, and a frame holds 1 MiB. */
export const MAX_AWAY_ASKS = 10;

const timestamp = z.iso.datetime();
const taskId = z.string().regex(/^tsk_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const count = z.number().int().nonnegative();

/**
 * `until` null ends it now. `sandbox` says where the project's checks run meanwhile. Null is outside
 * the sandbox, as in the day. Left out, a new time away uses the sandbox with no sites, and one that
 * already runs keeps what it has.
 */
export const SetAwayPayloadSchema = z.strictObject({
  until: timestamp.nullable(),
  sandbox: SandboxLimitsSchema.nullable().optional(),
});
export type SetAwayPayload = z.infer<typeof SetAwayPayloadSchema>;
export const ReadAwayPayloadSchema = z.strictObject({});

/** A question nobody was there to answer. The same one asked again in a thread adds to `count`. */
export const AwayRefusalSchema = z.strictObject({
  taskId,
  title: z.string().max(200),
  at: timestamp,
  /** What the question was about: a kind of tool, the project's checks, or null when unknown. */
  kind: z.union([ChatToolKindSchema, z.literal('checks')]).nullable(),
  question: z.string().max(300),
  count: count.min(1),
});
export type AwayRefusal = z.infer<typeof AwayRefusalSchema>;

/** The last thing that happened in a thread, or to a loop, while the person was away. */
export const AwayEventSchema = z.strictObject({
  /** Null for a loop, whose name is the title. */
  taskId: taskId.nullable(),
  title: z.string().max(200),
  at: timestamp,
  event: WebhookEventKindSchema,
  line: z.string().max(300),
});
export type AwayEvent = z.infer<typeof AwayEventSchema>;

/** How often one thread goes on by itself after restarts, so one that breaks the app stops. */
export const MAX_CARRY_ONS = 3;

/** Work a restart cut off while the person was away, and what became of it. */
export const AwayCarrySchema = z.strictObject({
  taskId,
  title: z.string().max(200),
  at: timestamp,
  /** What ran: one reply, a step of the crew, or a plan. */
  what: z.enum(['turn', 'crew', 'plan']),
  /** The reply that was cut off. Null for a crew step or a plan. */
  turnId: ChatTurnIdSchema.nullable(),
  step: z.enum(['review', 'fix', 'challenge']).nullable(),
  /** The one slice that ran alone. Null when the whole plan did. */
  slice: z.number().int().positive().nullable(),
  tries: z.number().int().min(1).max(MAX_CARRY_ONS),
  state: z.enum(['waiting', 'going', 'held']),
  /** Why it is held. Empty otherwise. */
  line: z.string().max(300),
});
export type AwayCarry = z.infer<typeof AwayCarrySchema>;

export const AwayRecordSchema = z.strictObject({
  since: timestamp,
  until: timestamp,
  /** When the person came back before `until`. Null while away, and after `until` passed. */
  ended: timestamp.nullable(),
  refused: z.array(AwayRefusalSchema).max(MAX_AWAY_LINES),
  moreRefused: count,
  events: z.array(AwayEventSchema).max(MAX_AWAY_LINES),
  moreEvents: count,
  /** How often CrewKite started again in this time. */
  restarts: count,
  carried: z.array(AwayCarrySchema).max(MAX_AWAY_LINES),
  /** The sandbox the project's checks run in. Null when they run outside it, as in 1.1.2. */
  sandbox: SandboxLimitsSchema.nullable().default(null),
  /** The projects where a night pass let changes land, by name. It gives no permission itself. */
  nightPass: z.array(z.string().max(200)).max(MAX_PASS_PROJECTS).default([]),
  /** A later pass included another project after this record filled up. */
  morePassProjects: z.literal(true).optional(),
  /** The project behind each label. A name without an ID stays reserved for that night. */
  nightPassIds: z
    .array(NightPassProjectSchema.shape.projectId.nullable())
    .max(MAX_PASS_PROJECTS)
    .optional(),
});
export type AwayRecord = z.infer<typeof AwayRecordSchema>;

/** Use the same names on the rail and in a pass. Projects arrive in ID order, even across pages. */
export function projectLabels<T extends { id: string; name: string }>(
  projects: readonly T[],
  record: Pick<AwayRecord, 'nightPass' | 'nightPassIds'> | null,
): T[] {
  const used = new Set(record?.nightPass);
  const encoder = new TextEncoder();
  const bytes = new Uint8Array(200);
  return projects.map((project) => {
    const index = record?.nightPassIds?.indexOf(project.id) ?? -1;
    const saved = record?.nightPass[index];
    if (saved !== undefined) return { ...project, name: saved };
    const base =
      project.name
        .replace(/\p{Cf}/gu, '')
        .replace(/[\p{Cc}\s]+/gu, ' ')
        .trim() || 'unnamed';
    // Leave room for the number without splitting a character in a long folder name.
    const fit = (suffix: string) =>
      base.slice(
        0,
        encoder.encodeInto(base, bytes.subarray(0, bytes.length - suffix.length)).read,
      ) + suffix;
    let name = fit('');
    for (let n = 2; used.has(name); n++) name = fit(` (${n})`);
    used.add(name);
    return { ...project, name };
  });
}

/**
 * A question about a project's own files that a thread has open before the person leaves. The answer
 * goes back as ResolveChatPermission, also when no turn has asked it yet.
 */
export const AwayFileAskSchema = z.strictObject({
  taskId,
  title: z.string().max(200),
  turnId: ChatTurnIdSchema,
  requestId: z.string().min(1).max(200),
  question: z.string().min(1).max(4096),
  detail: z.string().max(16_384).nullable(),
  reason: z.string().max(1024).optional(),
  files: ChatAskedFilesSchema,
  options: z.array(ChatPermissionOptionSchema).min(1).max(6),
});
export type AwayFileAsk = z.infer<typeof AwayFileAskSchema>;

/**
 * What a change came to on its way through Landing while the person was away. It is the last line
 * its landing wrote in the record in that time, so an Undo in the morning does not rewrite the night.
 */
export const AwayChangeSchema = z.strictObject({
  landingId: LandingIdSchema,
  taskId,
  title: z.string().max(200),
  project: z.string().max(200),
  at: timestamp,
  state: LandingStateSchema,
  /** Its merge broke the base, and CrewKite took it back. */
  takenBack: z.boolean(),
  line: z.string().max(600),
  /** Its pull request. */
  url: z.string().max(500).nullable(),
});
export type AwayChange = z.infer<typeof AwayChangeSchema>;

/** A project CrewKite paused during this time, still paused at return or at the latest read. */
export const AwayStopSchema = z.strictObject({
  project: z.string().max(200),
  at: timestamp,
  reason: z.string().max(300),
});
export type AwayStop = z.infer<typeof AwayStopSchema>;

export const AwayChangesSchema = z.strictObject({
  /** Newest first. */
  changes: z.array(AwayChangeSchema).max(MAX_AWAY_LINES).default([]),
  moreChanges: count.default(0),
  stops: z.array(AwayStopSchema).max(MAX_AWAY_LINES).default([]),
});
export type AwayChanges = z.infer<typeof AwayChangesSchema>;
/** A time away in which nothing went to landing. */
export const NO_AWAY_CHANGES: AwayChanges = Object.freeze({
  changes: [],
  moreChanges: 0,
  stops: [],
});

export const AwayReadSchema = z.strictObject({
  /** True while questions are refused. */
  active: z.boolean(),
  /** This time away, or the last one. Null when there was none. */
  record: AwayRecordSchema.nullable(),
  /**
   * What a sleeping computer would hold up: the threads that run now, how many of them ask about
   * some steps, and the next start of a loop.
   */
  work: z.strictObject({ running: count, asking: count, next: timestamp.nullable() }),
  /** Why a connected provider's client takes no turns at night, or none in some threads. */
  held: z.array(z.string().max(1000)).max(4).optional(),
  /** Only while the person is here. The first ones, and how many more there are. */
  fileAsks: z.array(AwayFileAskSchema).max(MAX_AWAY_ASKS).optional(),
  moreFileAsks: count.optional(),
  ...AwayChangesSchema.shape,
});
export type AwayRead = z.infer<typeof AwayReadSchema>;

/** Whether a record is a time away that still runs at `now`. */
export const isAway = (record: AwayRecord | null, now: string): record is AwayRecord =>
  record !== null && record.ended === null && Date.parse(now) < Date.parse(record.until);
