import { z } from 'zod';
import {
  ChatAskedFilesSchema,
  ChatPermissionOptionSchema,
  ChatToolKindSchema,
  ChatTurnIdSchema,
} from './chat.ts';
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

/** Null ends it now. */
export const SetAwayPayloadSchema = z.strictObject({ until: timestamp.nullable() });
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
});
export type AwayRecord = z.infer<typeof AwayRecordSchema>;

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
});
export type AwayRead = z.infer<typeof AwayReadSchema>;

/** Whether a record is a time away that still runs at `now`. */
export const isAway = (record: AwayRecord | null, now: string): record is AwayRecord =>
  record !== null && record.ended === null && Date.parse(now) < Date.parse(record.until);
