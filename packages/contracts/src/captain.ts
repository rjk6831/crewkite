import { z } from 'zod';
import { ChatModelSelectionSchema } from './chat.ts';

// CrewKite Captain (ADR 0088): one optional conversation over every project. The controller builds
// the board from its own records with no model. A question runs one read-only turn on the model the
// person picked, and a suggestion does nothing until the person clicks it.

const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`));
const timestamp = z.iso.datetime();
const wellFormed = (value: string) =>
  value.isWellFormed() && !/[\p{Cc}]/u.test(value.replaceAll(/[\n\t]/g, ''));
const TEXT_RULE = 'Text needs valid Unicode without control characters other than line feeds.';
const textOf = (max: number, min = 1) => z.string().min(min).max(max).refine(wellFormed, TEXT_RULE);
const lineOf = (max: number) =>
  textOf(max).refine((value) => !/[\n\t]/.test(value), 'This is one line of text.');

/** The most threads the board and a brief hold. The rest are counted. */
export const CAPTAIN_THREADS_MAX = 40;
/** The most projects the board lists. The rest are counted. */
export const CAPTAIN_PROJECTS_MAX = 100;
/** The most suggestions one answer holds. */
export const CAPTAIN_SUGGESTIONS_MAX = 5;
/** The newest questions the conversation keeps. An older one goes when a new one is asked. */
export const CAPTAIN_TURNS_KEPT = 50;
export const CAPTAIN_QUESTION_CHARACTERS = 4000;
export const CAPTAIN_ANSWER_CHARACTERS = 16_000;
/** The most characters a suggested message or a new thread's first message holds. */
export const CAPTAIN_MESSAGE_CHARACTERS = 4000;
/** The percent left at which Captain stops starting turns, until the person sets another. */
export const CAPTAIN_DEFAULT_KEEP = 10;

export const CaptainTurnIdSchema = id('cpt');

export const CaptainSettingsSchema = z.strictObject({
  on: z.boolean(),
  /** The provider and model Captain runs on. Null until the person picks one. */
  selection: ChatModelSelectionSchema.nullable(),
  /** Captain starts no turn when its provider has this percent left or less. Zero is no floor. */
  keep: z.number().int().min(0).max(90),
  /** Projects left out of the board and of everything Captain sends, past turns included. */
  hidden: z.array(id('prj')).max(1000),
});
export type CaptainSettings = z.infer<typeof CaptainSettingsSchema>;

/** Off, with no model picked. A home that never turned Captain on reads this. */
export const CAPTAIN_OFF: CaptainSettings = {
  on: false,
  selection: null,
  keep: CAPTAIN_DEFAULT_KEEP,
  hidden: [],
};

/**
 * Where a thread stands. waiting: it needs an answer from the person. limit: its last turn stopped
 * on a usage limit. failed: its last turn failed. running: a turn is open. quiet: none of these.
 * The board lists them in this order.
 */
export const CaptainThreadStateSchema = z.enum(['waiting', 'limit', 'failed', 'running', 'quiet']);
export type CaptainThreadState = z.infer<typeof CaptainThreadStateSchema>;

export const CaptainThreadSchema = z.strictObject({
  taskId: id('tsk'),
  projectId: id('prj'),
  title: z.string().min(1).max(4096),
  state: CaptainThreadStateSchema,
  /** The state in one sentence, written by the controller. */
  line: z.string().min(1).max(400),
  /** The slices of the thread's current plan. Null when it has none. */
  plan: z
    .strictObject({
      done: z.number().int().nonnegative(),
      total: z.number().int().positive(),
    })
    .nullable(),
  /** When the limit that stopped the thread resets, as its provider reported it. */
  resetsAt: timestamp.nullable(),
  /** When the thread last moved. */
  at: timestamp,
});
export type CaptainThread = z.infer<typeof CaptainThreadSchema>;

export const CaptainBoardSchema = z.strictObject({
  projects: z
    .array(z.strictObject({ projectId: id('prj'), name: z.string().min(1).max(200) }))
    .max(CAPTAIN_PROJECTS_MAX),
  /** Threads that need the person first, then running ones, then the newest. */
  threads: z.array(CaptainThreadSchema).max(CAPTAIN_THREADS_MAX),
  /** Threads and projects past those limits. */
  omitted: z.strictObject({
    threads: z.number().int().nonnegative(),
    projects: z.number().int().nonnegative(),
  }),
});
export type CaptainBoard = z.infer<typeof CaptainBoardSchema>;

/** open: it waits for a click. used: the person took it. dismissed: the person put it away. */
export const CaptainSuggestionStateSchema = z.enum(['open', 'used', 'dismissed']);
const suggestion = {
  why: lineOf(300),
  state: CaptainSuggestionStateSchema,
};
export const CaptainSuggestionSchema = z.discriminatedUnion('kind', [
  /** Send this message to a thread. */
  z.strictObject({
    ...suggestion,
    kind: z.literal('message'),
    taskId: id('tsk'),
    title: z.string().min(1).max(4096),
    text: textOf(CAPTAIN_MESSAGE_CHARACTERS),
    /** The thread's newest message when Captain read it. Null when it held none. */
    seen: id('msg').nullable(),
  }),
  /** Open New thread in a project with this first message. The person sends it. */
  z.strictObject({
    ...suggestion,
    kind: z.literal('start'),
    projectId: id('prj'),
    title: z.string().min(1).max(200),
    text: textOf(CAPTAIN_MESSAGE_CHARACTERS),
  }),
  /** Open a thread. */
  z.strictObject({
    ...suggestion,
    kind: z.literal('open'),
    taskId: id('tsk'),
    title: z.string().min(1).max(4096),
  }),
]);
export type CaptainSuggestion = z.infer<typeof CaptainSuggestionSchema>;

export const CaptainTurnSchema = z.strictObject({
  id: CaptainTurnIdSchema,
  question: textOf(CAPTAIN_QUESTION_CHARACTERS),
  selection: ChatModelSelectionSchema,
  /** The projects Captain read for it. Its words can name any of them. */
  projects: z.array(id('prj')),
  state: z.enum(['running', 'done', 'stopped', 'limit', 'failed']),
  startedAt: timestamp,
  endedAt: timestamp.nullable(),
  /** The model's words without its suggestions. Empty until the turn settles. */
  answer: textOf(CAPTAIN_ANSWER_CHARACTERS, 0),
  /** One line from the controller: why there is no answer, or what it left out. */
  note: z.string().min(1).max(600).nullable(),
  resetsAt: timestamp.nullable(),
  suggestions: z.array(CaptainSuggestionSchema).max(CAPTAIN_SUGGESTIONS_MAX),
  /** What the turn sent: how many threads, and the size of the whole prompt. */
  sent: z
    .strictObject({
      threads: z.number().int().nonnegative().max(CAPTAIN_THREADS_MAX),
      bytes: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type CaptainTurn = z.infer<typeof CaptainTurnSchema>;

export const CaptainSettingsReadSchema = z.strictObject({ settings: CaptainSettingsSchema });
export const CaptainReadSchema = z.strictObject({
  settings: CaptainSettingsSchema,
  /** Null while Captain is off. */
  board: CaptainBoardSchema.nullable(),
  /** Oldest first. The read keeps the newest that fit one answer. */
  turns: z.array(CaptainTurnSchema).max(CAPTAIN_TURNS_KEPT),
  /** The turns no later question sends, because a project they covered is off or removed. */
  unsent: z.array(CaptainTurnIdSchema).max(CAPTAIN_TURNS_KEPT),
  /** Why a question cannot start now, as one line. Null when it can. */
  hold: z.string().min(1).max(600).nullable(),
});
export type CaptainRead = z.infer<typeof CaptainReadSchema>;

/** What a change to Captain answers. A client reads Captain again to see it. */
export const CaptainChangedSchema = z.strictObject({ turnId: CaptainTurnIdSchema.nullable() });

export const ReadCaptainSettingsPayloadSchema = z.strictObject({});
export const ReadCaptainPayloadSchema = z.strictObject({});
/** Each field changes on its own, so a switch never restores a model picked before it. */
export const SetCaptainPayloadSchema = CaptainSettingsSchema.partial()
  .extend({
    /** Leave one project out, or let it back in. */
    project: z.strictObject({ projectId: id('prj'), hidden: z.boolean() }).optional(),
  })
  .omit({ hidden: true })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), 'Name one change.');
export const AskCaptainPayloadSchema = z.strictObject({
  text: textOf(CAPTAIN_QUESTION_CHARACTERS).refine(
    (value) => value.trim().length > 0,
    'Ask Captain something.',
  ),
});
export const StopCaptainPayloadSchema = z.strictObject({ turnId: CaptainTurnIdSchema });
/**
 * What the person did with one suggestion. send puts the text in the thread, as edited, and is for
 * a message alone. used marks one the client carried out by opening it.
 */
export const AnswerCaptainSuggestionPayloadSchema = z.strictObject({
  turnId: CaptainTurnIdSchema,
  index: z
    .number()
    .int()
    .min(0)
    .max(CAPTAIN_SUGGESTIONS_MAX - 1),
  answer: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('send'),
      text: textOf(CAPTAIN_MESSAGE_CHARACTERS),
      /** Send although the thread has a newer message than Captain read. */
      anyway: z.boolean().optional(),
    }),
    z.strictObject({ kind: z.literal('used') }),
    z.strictObject({ kind: z.literal('dismiss') }),
  ]),
});
export const ClearCaptainPayloadSchema = z.strictObject({});
