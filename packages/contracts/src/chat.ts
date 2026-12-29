import { z } from 'zod';
import { ChatLandingSchema } from './chat-landing.ts';
import {
  ChatCheckRunSchema,
  ChatCheckSchema,
  ChatChecksEditSchema,
  ChatChecksStateSchema,
  CopyStampSchema,
} from './checks.ts';
import { ClientVersionStatusSchema } from './client-versions.ts';
import { ChatPlanConflictsSchema, chatPlanLaneSchema } from './plan-lanes.ts';
import { AllowSubagentsSchema, subagentActivityFields } from './subagents.ts';
import { ChatTurnTokensSchema, MeteredFamilySchema, UsageStopsSchema } from './usage-stop.ts';
import { WritingRuleSetSchema } from './writing-rules.ts';

// Shared shape of a chat thread, its turns and the live agent stream.
// Every provider adapter translates its native protocol into these events.
// The renderer knows these events and nothing provider-specific.

const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`));
const text = z.string().max(65_536);
const short = z.string().min(1).max(200);
const timestamp = z.iso.datetime();

export const ChatTurnIdSchema = id('trn');
export const ChatFamilySchema = z.enum(['openai', 'anthropic', 'google', 'local', 'xai']);
// A reviewer reads the changes. An advisor gives a second opinion on the last answer. A
// challenger argues against the assumptions the last answer rests on. An orchestrator proposes a
// plan of slices for the controller to assign. An ask turn answers a side question on another
// family and posts beside the thread. Those five read only. A fixer is the builder again, run
// with a review's findings, and writes like the assistant.
export const ChatRoleSchema = z.enum([
  'assistant',
  'reviewer',
  'advisor',
  'challenger',
  'fixer',
  'orchestrator',
  'ask',
]);
/** Roles whose turns edit the scratch copy. Every other role runs read only. */
export const writesScratch = (role: z.infer<typeof ChatRoleSchema>) =>
  role === 'assistant' || role === 'fixer';
/**
 * An effort level as the client names it. The clients name their own levels and add new ones, so
 * any short lowercase name passes, and `default` leaves the level to the client. The names below
 * are the ones seen so far, which the desktop labels; a new name shows as the client wrote it.
 */
export const ChatEffortSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,31}$/);
export const CHAT_KNOWN_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'ultra',
  'max',
  'default',
] as const;
/** An effort the client applies, so not `default`. */
export const ChatSetEffortSchema = ChatEffortSchema.refine((value) => value !== 'default');
/**
 * How the thread picks the next family when a limit stops a turn and automatic handoff is on.
 * most-left takes the family with the most allowance left. resets-first spends the allowance that
 * resets soonest while it lasts. even-spend ranks by allowance left per hour until reset, so every
 * window is spent at the rate it can afford. local-first takes Local while it is connected, then
 * ranks the rest as even-spend.
 */
export const ChatHandoffModeSchema = z.enum([
  'most-left',
  'resets-first',
  'even-spend',
  'local-first',
]);
export type ChatHandoffMode = z.infer<typeof ChatHandoffModeSchema>;
/**
 * A saved mode. even-spend shipped first as balanced, the same word as a flight mode, and saved
 * threads and settings may still hold it.
 */
export const ChatSavedHandoffModeSchema = z.preprocess(
  (value) => (value === 'balanced' ? 'even-spend' : value),
  ChatHandoffModeSchema,
);

/** The person's selection for the next turn. The controller validates it against the catalog. */
export const ChatModelSelectionSchema = z.strictObject({
  family: ChatFamilySchema,
  model: short,
  effort: ChatEffortSchema.default('default'),
});
export type ChatModelSelection = z.infer<typeof ChatModelSelectionSchema>;

/**
 * The next send's usage forecast, or with `plan` the forecast of the slices a plan has not run
 * (ADR 0069). `selection` is the model the next send goes to when the person picked one that the
 * thread does not hold yet.
 */
export const ReadUsageForecastPayloadSchema = z.strictObject({
  taskId: z.string().regex(/^tsk_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  plan: z.boolean().optional(),
  selection: ChatModelSelectionSchema.optional(),
});
export type ReadUsageForecastPayload = z.infer<typeof ReadUsageForecastPayloadSchema>;

/**
 * Who runs each step of the chain after a builder turn. The builder answers the person, the
 * reviewer reads the changes, the fixer is the builder again with the findings, and the challenger
 * argues against the assumptions. An orchestrator, when the crew has one, proposes a plan in place
 * of the single builder turn, and the controller assigns each slice. Builder is required; a crew
 * without a reviewer has no chain.
 */
export const ChatCrewRoleSchema = z.enum([
  'builder',
  'reviewer',
  'challenger',
  'fixer',
  'orchestrator',
]);
export type ChatCrewRole = z.infer<typeof ChatCrewRoleSchema>;

/**
 * The account set a thread runs on (ADR 0075). Set 1 is each provider's first sign-in and set 2
 * its second subscription account. A provider with one account lends it to both sets.
 */
export const AccountSetSchema = z.union([z.literal(1), z.literal(2)]);
export type AccountSet = z.infer<typeof AccountSetSchema>;

/** The most builders one crew holds: its builder member and up to two named builders beside it. */
export const MAX_CREW_BUILDERS = 3;
/**
 * A builder's name, which assignment rules, slice assignments and records use. It starts with a
 * letter and holds letters, digits, spaces and hyphens, with no space at the end. `fixer` is
 * taken: an assignment rule sends slices to the fixer by that word.
 */
export const ChatBuilderNameSchema = z
  .string()
  .max(24)
  .regex(
    /^\p{L}(?:[\p{L}\p{Nd} -]*[\p{L}\p{Nd}-])?$/u,
    'A builder name starts with a letter and holds letters, digits, spaces and hyphens.',
  )
  .refine((name) => name.toLowerCase() !== 'fixer', 'A builder cannot be named fixer.');

type CrewShape<S> = {
  members: readonly { role: ChatCrewRole; name?: string; selection: S }[];
  builders?: readonly { name: string; selection: S }[];
};

/** A crew's builders in order: the builder member first, then the named builders beside it. */
export function crewBuilders<S>(crew: CrewShape<S>): { name: string | null; selection: S }[] {
  return [
    ...crew.members
      .filter((member) => member.role === 'builder')
      .map((member) => ({ name: member.name ?? null, selection: member.selection })),
    ...(crew.builders ?? []).map(({ name, selection }) => ({ name, selection })),
  ];
}

/**
 * Why a crew's builders do not hold together, or null. A thread's crew and a saved crew share the
 * rule. Only the builder member takes a name, and it needs one once named builders stand beside
 * it, so every builder a rule or a record can name has a name. Names compare without case.
 */
export function crewBuildersProblem(crew: CrewShape<unknown>): string | null {
  if (crew.members.some((member) => member.name !== undefined && member.role !== 'builder'))
    return 'Only a builder takes a name.';
  const builders = crewBuilders(crew);
  if (crew.builders && builders.some((builder) => builder.name === null))
    return 'Name the builder when the crew has more than one.';
  const names = builders.flatMap((builder) => (builder.name ? [builder.name.toLowerCase()] : []));
  return new Set(names).size === names.length ? null : 'Each builder needs its own name.';
}

/** A named builder beside the crew's builder member, with the selection shape its crew uses. */
export const crewBuilderSchema = <S extends z.ZodType>(selection: S) =>
  z.strictObject({
    name: ChatBuilderNameSchema,
    selection,
    allowSubagents: AllowSubagentsSchema,
    /** This builder's usage stops. They replace the thread's stop for the same provider. */
    usageStops: UsageStopsSchema.optional(),
  });

/**
 * A crew names each role at most once, and up to five roles. A crew with more than one builder
 * names them all and lists the extra ones in `builders`, each on any family, Local included.
 */
export const ChatCrewSchema = z
  .strictObject({
    /** A built-in template. A saved crew with the same display name keeps its own routing. */
    tiered: z.literal(true).optional(),
    name: z.string().min(1).max(60),
    members: z
      .array(
        z.strictObject({
          role: ChatCrewRoleSchema,
          /** Only on the builder, and required once `builders` is present. */
          name: ChatBuilderNameSchema.optional(),
          selection: ChatModelSelectionSchema,
          allowSubagents: AllowSubagentsSchema,
          /**
           * This role's usage stops (ADR 0069). Each replaces the thread's stop for the same
           * provider on this role's turns.
           */
          usageStops: UsageStopsSchema.optional(),
        }),
      )
      .min(1)
      .max(5),
    builders: z
      .array(crewBuilderSchema(ChatModelSelectionSchema))
      .min(1)
      .max(MAX_CREW_BUILDERS - 1)
      .optional(),
  })
  .refine(
    (crew) => new Set(crew.members.map((member) => member.role)).size === crew.members.length,
    'A crew names each role at most once.',
  )
  .refine(
    (crew) => crew.members.some((member) => member.role === 'builder'),
    'A crew needs a builder.',
  )
  .superRefine((crew, context) => {
    const problem = crewBuildersProblem(crew);
    if (problem) context.addIssue({ code: 'custom', message: problem });
  });
export type ChatCrew = z.infer<typeof ChatCrewSchema>;

/**
 * How far the crew runs on its own. manual runs nothing after a builder turn. balanced runs the
 * chain and asks before risky actions. glide runs the chain to the end and stops only on a
 * failure, or on a permission the policy does not cover. Entering glide turns automatic handoff
 * on, so a usage limit moves the step to the next family.
 */
export const ChatFlightModeSchema = z.enum(['manual', 'balanced', 'glide']);
export type ChatFlightMode = z.infer<typeof ChatFlightModeSchema>;

/** Where the crew chain stands after the builder turn it follows. One chain runs at a time. */
export const ChatCrewChainSchema = z.strictObject({
  /** The builder turn the chain follows. */
  builderTurnId: ChatTurnIdSchema,
  step: z.enum(['review', 'fix', 'challenge', 'finished', 'stopped']),
  closing: z.enum(['plan', 'solo', 'challenge']).optional(),
  skipChallenge: z.boolean().optional(),
  reviewFindings: z.number().int().nonnegative().optional(),
  challengeFindings: z.number().int().nonnegative().optional(),
  retry: z.boolean().optional(),
  /** One repair of a landing. Its fix count starts high, so nothing follows its one step. */
  landing: z.enum(['review', 'fix']).optional(),
  reviewRounds: z.number().int().min(0).max(3),
  fixes: z.number().int().min(0).max(2),
  /** Why the chain stopped early, in words for the person. Null while it runs or once it finishes. */
  reason: z.string().min(1).max(400).nullable().default(null),
});
export type ChatCrewChain = z.infer<typeof ChatCrewChainSchema>;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
/** A string of at most `max` UTF-8 bytes. */
const bytes = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => utf8Bytes(value) <= max, `Text exceeds ${max} bytes.`);
/** A path inside the scratch copy: relative, forward slashes, no empty, `.` or `..` part. */
const scratchPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      path.isWellFormed() &&
      !/\p{Cc}/u.test(path) &&
      !path.startsWith('/') &&
      !/^[a-z]:/i.test(path) &&
      !path.includes('\\') &&
      !path
        .split('/')
        .some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'),
    'A plan names files by their path inside the scratch copy.',
  );

export const MAX_PLAN_SLICES = 8;
/** The most checks one slice declares. A thread holds at most 16 checks. */
export const MAX_DONE_WHEN = 16;
export const ChatPlanSliceIdSchema = z.number().int().min(1).max(MAX_PLAN_SLICES);
export const ChatPlanDifficultySchema = z.enum(['easy', 'medium', 'hard']);
export const MAX_PLAN_FILE_RANGE_LINES = 120;
export const MAX_PLAN_FILE_RANGES = 8;
const planFileRange = z.strictObject({
  path: scratchPath,
  start: z.number().int().min(1).max(10_000_000),
  end: z.number().int().min(1).max(10_000_000),
});
export type ChatPlanFileRange = z.infer<typeof planFileRange>;

/** One slice of an orchestrator plan. The controller assigns it; `hint` only breaks ties. */
export const ChatPlanSliceSchema = z.strictObject({
  id: ChatPlanSliceIdSchema,
  title: z.string().min(1).max(120),
  brief: z.string().min(1).max(4000),
  files: z.array(scratchPath).max(40),
  /** A bounded section of an existing named file that the slice needs. */
  fileRanges: z.array(planFileRange).max(MAX_PLAN_FILE_RANGES).optional(),
  depends: z.array(ChatPlanSliceIdSchema).max(MAX_PLAN_SLICES - 1),
  difficulty: ChatPlanDifficultySchema,
  hint: z
    .strictObject({
      family: ChatFamilySchema.optional(),
      role: z.enum(['builder', 'fixer']).optional(),
    })
    .optional(),
  readOnly: z.boolean(),
  /**
   * The checks that must pass on the slice's own copy before it merges, by check ID from the
   * thread's enabled checks (ADR 0066). The controller decides whether the list fits the project.
   * A writing slice that leaves it out names no check, and its card gets an empty list.
   */
  doneWhen: z.array(ChatCheckSchema.shape.id).max(MAX_DONE_WHEN).optional(),
});
export type ChatPlanSlice = z.infer<typeof ChatPlanSliceSchema>;

/**
 * Slice ids in an order where each slice follows every slice it depends on, or null when the
 * dependencies name a missing slice, the slice itself or a cycle. Ties keep plan order.
 */
export function planOrder(
  slices: readonly Pick<ChatPlanSlice, 'id' | 'depends'>[],
): number[] | null {
  const ids = new Set(slices.map((slice) => slice.id));
  if (slices.some((slice) => slice.depends.some((dep) => dep === slice.id || !ids.has(dep))))
    return null;
  const order: number[] = [];
  const placed = new Set<number>();
  while (order.length < slices.length) {
    const next = slices.find(
      (slice) => !placed.has(slice.id) && slice.depends.every((dep) => placed.has(dep)),
    );
    if (!next) return null;
    placed.add(next.id);
    order.push(next.id);
  }
  return order;
}

/**
 * The plan an orchestrator turn returns in a fenced `json` block tagged `plan`. It proposes; the
 * controller validates it with this schema, assigns each slice and runs it.
 */
export const ChatPlanSchema = z
  .strictObject({
    planId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    goal: z.string().min(1).max(2000),
    slices: z.array(ChatPlanSliceSchema).min(1).max(MAX_PLAN_SLICES),
  })
  .superRefine((plan, context) => {
    for (const [index, slice] of plan.slices.entries()) {
      const ranges = new Map<string, ChatPlanFileRange[]>();
      for (const [offset, range] of (slice.fileRanges ?? []).entries()) {
        const issuePath = ['slices', index, 'fileRanges', offset];
        if (
          !slice.files.includes(range.path) ||
          range.start > range.end ||
          range.end - range.start >= MAX_PLAN_FILE_RANGE_LINES
        ) {
          context.addIssue({
            code: 'custom',
            path: issuePath,
            message: `Use an inclusive range of up to ${MAX_PLAN_FILE_RANGE_LINES} lines in a named file.`,
          });
          continue;
        }
        const earlier = ranges.get(range.path) ?? [];
        if (earlier.some(({ start, end }) => start <= range.end && range.start <= end))
          context.addIssue({
            code: 'custom',
            path: issuePath,
            message: 'Ranges in the same file must not overlap.',
          });
        ranges.set(range.path, [...earlier, range]);
      }
    }
    if (new Set(plan.slices.map((slice) => slice.id)).size !== plan.slices.length)
      context.addIssue({ code: 'custom', message: 'Each slice needs its own id.' });
    else if (
      plan.slices.some((slice) => new Set(slice.depends).size !== slice.depends.length) ||
      !planOrder(plan.slices)
    )
      context.addIssue({
        code: 'custom',
        message:
          'Slice dependencies must name other slices of the plan, once each, without a cycle.',
      });
  });
export type ChatPlan = z.infer<typeof ChatPlanSchema>;

export const ChatPlanSliceStatusSchema = z.enum([
  'queued',
  'running',
  'done',
  'failed',
  'not-run',
  'blocked',
]);
export type ChatPlanSliceStatus = z.infer<typeof ChatPlanSliceStatusSchema>;
/** Where the controller sent a slice and why, in the words of the system line. */
export const ChatPlanAssignmentSchema = z.strictObject({
  family: ChatFamilySchema,
  model: short,
  reason: z.string().min(1).max(400),
  /**
   * The named builder that takes the slice. Absent when the crew names no builders, when the
   * fixer takes it, and when the handoff rule moved it out of the crew.
   */
  builder: ChatBuilderNameSchema.optional(),
});
export type ChatPlanAssignment = z.infer<typeof ChatPlanAssignmentSchema>;

/** The built-in graphs by ID. graph-catalog.ts holds each one (ADR 0065). */
export const GraphIdSchema = z.enum([
  'solo',
  'pipeline',
  'tandem',
  'balanced',
  'fan-out-review',
  'long-run',
]);
export type GraphId = z.infer<typeof GraphIdSchema>;
/**
 * The rule that picked a plan's graph. recipe: a recipe run's saved version. crew: the catalog graph
 * whose roles are the crew's. crew-steps: no catalog graph has the crew's roles, so each role the
 * crew has runs its step. person: picked on the plan card before Run.
 */
export const GraphRuleSchema = z.enum(['recipe', 'crew', 'crew-steps', 'person', 'feature-loop']);
export type GraphRule = z.infer<typeof GraphRuleSchema>;
/**
 * The graph a plan runs, the rule that picked it and why, in words for the person. `graphId` is
 * null where no catalog graph runs: a recipe run and the crew's steps.
 */
export const GraphPickSchema = z
  .strictObject({
    graphId: GraphIdSchema.nullable(),
    rule: GraphRuleSchema,
    reason: z.string().min(1).max(300),
  })
  .refine(
    (pick) => (pick.graphId === null) === (pick.rule === 'recipe' || pick.rule === 'crew-steps'),
    'A recipe and the crew steps name no catalog graph, and the other rules name one.',
  )
  .refine(
    (pick) => (pick.graphId === 'long-run') === (pick.rule === 'feature-loop'),
    'Long run belongs to a saved feature loop.',
  );
export type GraphPick = z.infer<typeof GraphPickSchema>;

/**
 * One declared check of a slice and where it stands on the slice's final state. pending: no run
 * on that state yet. not-run: the gate ended without running it, as when the commands were not
 * allowed. Only a run the controller started sets passed or failed.
 */
export const ChatPlanDoneWhenSchema = z.strictObject({
  checkId: ChatCheckSchema.shape.id,
  label: ChatCheckSchema.shape.label,
  status: z.enum(['pending', 'passed', 'failed', 'not-run']),
});
export type ChatPlanDoneWhen = z.infer<typeof ChatPlanDoneWhenSchema>;
/**
 * The plan card. It travels on the thread record, so it carries titles and status and leaves the
 * briefs in the orchestrator's reply. `candidates` are the crew models, or after a handoff the
 * ranked families, a person can pick from before the slice runs. proposed waits for Run plan;
 * running, finished and stopped follow it.
 */
export const ChatPlanStateSchema = z
  .strictObject({
    planId: ChatPlanSchema.shape.planId,
    orchestratorTurnId: ChatTurnIdSchema,
    goal: ChatPlanSchema.shape.goal,
    phase: z.enum(['proposed', 'running', 'finished', 'stopped']),
    slices: z
      .array(
        z.strictObject({
          id: ChatPlanSliceIdSchema,
          title: ChatPlanSliceSchema.shape.title,
          difficulty: ChatPlanDifficultySchema,
          depends: ChatPlanSliceSchema.shape.depends,
          readOnly: z.boolean(),
          status: ChatPlanSliceStatusSchema,
          assignment: ChatPlanAssignmentSchema.nullable(),
          candidates: z.array(ChatPlanAssignmentSchema).max(4),
          /**
           * The account set the person picked for this slice on the plan card. A slice with no set
           * follows the thread's set at the moment it runs. A slice with a set keeps it, and the
           * set is fixed once the plan starts.
           */
          accountSet: AccountSetSchema.optional(),
          /** The builder turn that ran the slice. Null until it starts. */
          turnId: ChatTurnIdSchema.nullable(),
          /** The running slice's lane. While it runs, `turnId` is the lane's newest turn. */
          lane: chatPlanLaneSchema(ChatTurnIdSchema).optional(),
          /** A blocked slice's paths that the thread copy changed too. */
          conflicts: ChatPlanConflictsSchema.optional(),
          /**
           * A writing slice's declared checks. Empty when it named none, as on a project with no
           * check on or in a plan made in Manual, and the card shows no checks declared. Absent on
           * a slice that reads, and on a card stored before the rule, which runs as plans did then.
           */
          doneWhen: z.array(ChatPlanDoneWhenSchema).max(MAX_DONE_WHEN).optional(),
          /** Why the slice's write was refused, and the step that runs it on the copy as it is. */
          replan: z.string().min(1).max(400).optional(),
          /** A finding kept open when the slice merged its last checked version. */
          openFinding: z.string().min(1).max(400).optional(),
        }),
      )
      .min(1)
      .max(MAX_PLAN_SLICES),
    /**
     * Set on the plan a report recipe's run proposed, for the plan's whole life: its slices only
     * read and it closes with a challenge and one report message. `messageId` is the message that
     * asks for the report, once the controller has written it. The report turn is the turn that
     * answers that message, on whichever provider it runs, so nothing is told from a message's
     * words.
     */
    report: z.strictObject({ messageId: id('msg').nullable() }).optional(),
    /** The graph the plan runs. Absent on a card stored before plans recorded one. */
    graph: GraphPickSchema.optional(),
    /**
     * True once the plan has started, by its first Run or by Glide. A Run and the Local fallback
     * clear a slice's turn, so the slices alone cannot tell a plan that ran from one that never
     * did. Absent on a plan that has not started and on a card stored before plans recorded it.
     */
    started: z.boolean().optional(),
    /**
     * Set on a plan the orchestrator made in Manual, whose brief asks for no declared checks. Run
     * in Balanced or Glide with a check on names the switch as the reason it refuses.
     */
    manual: z.literal(true).optional(),
  })
  .refine(
    (state) => new Set(state.slices.map((slice) => slice.id)).size === state.slices.length,
    'Each slice on the card needs its own id.',
  );
export type ChatPlanState = z.infer<typeof ChatPlanStateSchema>;

/**
 * What the controller keeps for one writing slice of a plan once the plan runs (ADR 0066). The
 * card shows a copy of `doneWhen`, where each declared check stands on the slice's latest state.
 * `base` is the thread's base commit and a digest of every file the thread copy held, by path,
 * mode and blob oid, when the slice last stood on it: at Run, and after each of the plan's own
 * merges. `merged` is set only when the slice's work reaches the thread copy and by the checks
 * after that merge: where each declared check stands on what merged, and the paths the slice
 * changed. Accept reads it.
 */
export const ChatPlanSliceRecordSchema = z.strictObject({
  taskId: id('tsk'),
  orchestratorTurnId: ChatTurnIdSchema,
  sliceId: ChatPlanSliceIdSchema,
  doneWhen: z.array(ChatPlanDoneWhenSchema).max(MAX_DONE_WHEN),
  base: z.strictObject({
    commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    tree: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  merged: z
    .strictObject({
      doneWhen: z.array(ChatPlanDoneWhenSchema).max(MAX_DONE_WHEN),
      // Paths the controller read from the copy, held as the conflict list holds them.
      paths: z.array(z.string().min(1).max(4096)),
      /**
       * Set when no merge wrote these paths: a resolve turn that did not end done wrote part of
       * the slice into the thread copy, on its conflict paths.
       */
      resolveOnly: z.literal(true).optional(),
    })
    .nullable(),
  updatedAt: timestamp,
});
export type ChatPlanSliceRecord = z.infer<typeof ChatPlanSliceRecordSchema>;

export const ChatToolKindSchema = z.enum(['read', 'search', 'edit', 'command', 'other']);

/**
 * The sign-in a turn ran under: a family's own sign-in, or one API connection. A connection has
 * its own profile and account, so it is a route of its own.
 */
export const ChatGrantRouteSchema = z.union([ChatFamilySchema, id('con')]);
export type ChatGrantRoute = z.infer<typeof ChatGrantRouteSchema>;

/**
 * A tool kind the person allowed for the thread, on the route the asking turn ran under. Turns on
 * another route ask again. `other` is never granted, since it says nothing about what a call does.
 */
export const ChatPermissionGrantSchema = z.strictObject({
  kind: ChatToolKindSchema.exclude(['other']),
  route: ChatGrantRouteSchema,
});
export type ChatPermissionGrant = z.infer<typeof ChatPermissionGrantSchema>;

/**
 * Who answered a permission ask: the person, a kind the thread allowed, the Permissions policy,
 * the flight mode, the rule that a read-only turn never changes anything, or the person being
 * away, which refuses.
 */
export const ChatPermissionAnswerSchema = z.enum([
  'person',
  'thread-grant',
  'policy',
  'flight-mode',
  'read-only',
  'away',
]);
export type ChatPermissionAnswer = z.infer<typeof ChatPermissionAnswerSchema>;

/**
 * Why a turn stopped: the person pressed Stop, Send now started the next message, the plan
 * stopped it, CrewKite shut down, or the client ended it on its own.
 */
export const ChatStopCauseSchema = z.enum(['person', 'send-now', 'plan', 'restart', 'client']);
export type ChatStopCause = z.infer<typeof ChatStopCauseSchema>;

export const ChatPermissionOptionSchema = z.strictObject({
  id: short,
  label: short,
  /** `allow-project` is for the files a client acts on by itself. Its label names the end. */
  kind: z.enum(['allow-once', 'allow-thread', 'allow-project', 'deny']),
});
export type ChatPermissionOption = z.infer<typeof ChatPermissionOptionSchema>;

/** Why a turn ended early. Rendered in the thread as a plain sentence with a next action. */
export const ChatFailureSchema = z.strictObject({
  stage: z.enum(['launch', 'session', 'prompt', 'stream', 'tool', 'permission', 'finish']),
  kind: z.enum([
    'client-missing',
    'client-exit',
    'signed-out',
    'usage-limit',
    // CrewKite kept the turn from its provider while the person is away. No allowance ran out.
    'held',
    'model-unavailable',
    'protocol',
    'timeout',
    'stopped',
    'internal',
    'attachment-rejected',
    // The client stopped at a known output or step limit before it finished the work.
    'incomplete',
    // The client ended without a terminal status this adapter accepts as success.
    'completion-unknown',
  ]),
  message: z.string().min(1).max(4096),
  providerMessage: z.string().max(16_384).nullable().default(null),
  method: short.nullable().default(null),
  code: z.number().int().nullable().default(null),
  resetsAt: timestamp.nullable().default(null),
  nextAction: z.string().min(1).max(1024),
  /** What the client wrote before it failed: the last lines of its error output or frames. */
  detail: z.string().max(4096).optional(),
});
export type ChatFailure = z.infer<typeof ChatFailureSchema>;

export const ChatFileDiffSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().max(262_144).nullable().default(null),
});

const turnRef = { turnId: ChatTurnIdSchema };

/**
 * A reply that ended because it used its whole output budget. Reasoning counts inside the budget,
 * so the person sees where it went. The partial reply stays in the thread and Continue picks it up.
 */
export const ChatOutputLimitSchema = z.strictObject({
  reasoningTokens: z.number().int().nonnegative(),
  replyTokens: z.number().int().nonnegative(),
  allowedTokens: z.number().int().positive(),
});
export type ChatOutputLimit = z.infer<typeof ChatOutputLimitSchema>;

/** Measured cost of one turn. Null where the runtime did not report the value. */
export const ChatTurnStatsSchema = z.strictObject({
  tokensIn: z.number().int().nonnegative().nullable(),
  tokensOut: z.number().int().nonnegative().nullable(),
  tokensPerSecond: z.number().nonnegative().finite().nullable(),
  firstTokenMs: z.number().int().nonnegative().nullable(),
  turnMs: z.number().int().nonnegative(),
  contextUsed: z.number().int().nonnegative().nullable(),
  contextCapacity: z.number().int().positive().nullable(),
  /** Rolling summaries the prompt carried, counting one written during this turn. */
  summaries: z.number().int().min(0).max(10_000),
  /** Output tokens spent reasoning and on the reply, where the runtime splits them. */
  reasoningTokens: z.number().int().nonnegative().optional(),
  replyTokens: z.number().int().nonnegative().optional(),
});
export type ChatTurnStats = z.infer<typeof ChatTurnStatsSchema>;

/** One normalized event from a running agent turn. Order inside a turn is the order emitted. */
/** The files an answer covers, when an ask is about files a client acts on by itself. */
export const ChatAskedFilesSchema = z.strictObject({
  /** Every one of them. The question and `detail` can name fewer. */
  paths: z.array(z.string().min(1).max(4096)).min(1).max(200),
  /** False when `detail` holds only the start of their contents. */
  whole: z.boolean(),
});
export type ChatAskedFiles = z.infer<typeof ChatAskedFilesSchema>;

export const AgentEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('turn.started'),
    ...turnRef,
    family: ChatFamilySchema,
    model: short,
    effort: ChatEffortSchema,
    role: ChatRoleSchema,
  }),
  z.strictObject({ type: z.literal('text.delta'), ...turnRef, itemId: short, text }),
  z.strictObject({ type: z.literal('text.completed'), ...turnRef, itemId: short, text }),
  z.strictObject({ type: z.literal('thinking.delta'), ...turnRef, itemId: short, text }),
  z.strictObject({ type: z.literal('thinking.completed'), ...turnRef, itemId: short }),
  z.strictObject({
    type: z.literal('tool.started'),
    ...turnRef,
    callId: short,
    kind: ChatToolKindSchema,
    title: z.string().min(1).max(1024),
    input: z.unknown().optional(),
  }),
  z.strictObject({
    type: z.literal('tool.output'),
    ...turnRef,
    callId: short,
    chunk: text,
    truncated: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('tool.completed'),
    ...turnRef,
    callId: short,
    status: z.enum(['ok', 'error', 'denied']),
    diff: ChatFileDiffSchema.optional(),
    summary: z.string().max(4096).optional(),
  }),
  // The subagents one tool call started, as the client reported them so far.
  z.strictObject({ type: z.literal('tool.subagents'), ...turnRef, ...subagentActivityFields }),
  z.strictObject({
    type: z.literal('permission.requested'),
    ...turnRef,
    requestId: short,
    callId: short.nullable().default(null),
    question: z.string().min(1).max(4096),
    detail: z.string().max(16_384).nullable().default(null),
    options: z.array(ChatPermissionOptionSchema).min(1).max(6),
    /** The client said the change deletes or moves a file. Balanced sends these to the person. */
    deletes: z.literal(true).optional(),
    /**
     * The kind of tool the ask is about, when the adapter knows it. A client may ask before the
     * tool event that names the kind, and Allow for this thread still needs it.
     */
    kind: ChatToolKindSchema.optional(),
    /** Why the ask reached the person although the thread allowed its kind. */
    reason: z.string().min(1).max(1024).optional(),
    files: ChatAskedFilesSchema.optional(),
  }),
  z.strictObject({
    type: z.literal('permission.resolved'),
    ...turnRef,
    requestId: short,
    choice: short,
    /** Who answered. Missing means the person, as before the field existed. */
    answeredBy: ChatPermissionAnswerSchema.optional(),
  }),
  z.strictObject({
    type: z.literal('usage.context'),
    ...turnRef,
    usedTokens: z.number().int().nonnegative(),
    capacityTokens: z.number().int().positive().nullable(),
  }),
  z.strictObject({
    type: z.literal('provider.notice'),
    ...turnRef,
    level: z.enum(['info', 'warning']),
    message: z.string().min(1).max(4096),
    /**
     * The client said this about its own state, such as a resume warning or a settings change. It
     * is not model output, so the view keeps it in the turn trace.
     */
    trace: z.literal(true).optional(),
  }),
  // The adapter's own measure of the turn. Local reports it every turn; others may not.
  z.strictObject({ type: z.literal('turn.stats'), ...turnRef, stats: ChatTurnStatsSchema }),
  // The adapter folded earlier turns into a rolling summary to fit the model's context.
  z.strictObject({
    type: z.literal('context.compacted'),
    ...turnRef,
    summaries: z.number().int().min(1).max(10_000),
    coveredTurns: z.number().int().min(1).max(100_000),
    usedTokens: z.number().int().nonnegative(),
    capacityTokens: z.number().int().positive(),
  }),
  z.strictObject({
    type: z.literal('turn.completed'),
    ...turnRef,
    stopReason: z.enum(['done', 'stopped', 'limit', 'held', 'error']),
    failure: ChatFailureSchema.nullable().default(null),
    /** Set when the reply stopped at the output limit. The stop reason stays done. */
    outputLimit: ChatOutputLimitSchema.optional(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const ChatTurnStateSchema = z.enum([
  'queued',
  'running',
  'waiting-permission',
  'done',
  'stopped',
  'failed',
]);

/** Why a send opened no turn. The CLI's JSON lines carry these words as they are. */
export const ChatRefusalReasonSchema = z.enum([
  'credits-paused',
  // Every provider in the thread's account set reached a limit (ADR 0075). The thread holds a
  // set pause, and only the person's click moves it to the other set.
  'set-capped',
  // The connection's own monthly API budget is used up. The card offers Raise budget, Wait
  // for next month and Choose a provider by hand. Nothing moves on its own.
  'budget-reached',
  // The monthly cap over every API connection is used up, with the same card. When both are
  // used up the connection's own budget is the reason given.
  'budget-cap-reached',
  'no-eligible-provider',
  'provider-not-ready',
  'ownership-unknown',
  'thread-busy',
  // Any other refusal. The message and next step say what it was.
  'blocked',
]);
export type ChatRefusalReason = z.infer<typeof ChatRefusalReasonSchema>;

/**
 * What a send was admitted to. A send that opens no turn says why, so a script never waits for a
 * turn that will not come.
 */
export const ChatAdmissionSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('started'), turnId: ChatTurnIdSchema }),
  z.strictObject({
    outcome: z.literal('handed-on'),
    turnId: ChatTurnIdSchema,
    from: ChatFamilySchema,
    to: ChatFamilySchema,
  }),
  z.strictObject({ outcome: z.literal('queued'), messageId: id('msg') }),
  z.strictObject({
    outcome: z.literal('refused'),
    reason: ChatRefusalReasonSchema,
    message: z.string().min(1).max(1024),
    next: z.string().min(1).max(1024),
  }),
]);
export type ChatAdmission = z.infer<typeof ChatAdmissionSchema>;

/** Durable record of one turn. Lives beside the task; the live stream is in the event log. */
const money = {
  /** Millionths of one unit of `currency`. */
  amountMicros: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
};

/**
 * Spend on an API connection, for one turn or summed for the rail. Reported, estimated and
 * unreported stay separate and are never merged. Unknown is never zero: a spend that reports
 * nothing, estimates nothing and counts no unreported turn is refused. An estimate names its basis
 * and the date its prices or totals were read.
 */
export const SpendSchema = z
  .strictObject({
    reported: z.strictObject(money).nullable(),
    estimated: z
      .strictObject({
        ...money,
        basis: z.enum(['client-estimate', 'price-table']),
        at: timestamp,
      })
      .nullable(),
    /** Turns that ran with no cost the client reported. */
    unreportedTurns: z.number().int().nonnegative(),
  })
  .refine(
    (spend) => spend.reported !== null || spend.estimated !== null || spend.unreportedTurns > 0,
    'Spend says what was reported, estimated or left unreported.',
  );
export type Spend = z.infer<typeof SpendSchema>;

export const ChatTurnSchema = z.strictObject({
  id: ChatTurnIdSchema,
  taskId: id('tsk'),
  sequence: z.number().int().nonnegative(),
  role: ChatRoleSchema,
  selection: ChatModelSelectionSchema,
  userMessageId: id('msg'),
  assistantMessageId: id('msg').nullable(),
  state: ChatTurnStateSchema,
  startedAt: timestamp,
  previousCheckId: ChatCheckRunSchema.shape.id.optional(),
  endedAt: timestamp.nullable(),
  failure: ChatFailureSchema.nullable(),
  handoffFrom: ChatFamilySchema.nullable().default(null),
  /** Set when the turn settles. A reopened view uses it where live events are gone. */
  stopReason: z.enum(['done', 'stopped', 'limit', 'held', 'error']).nullable().optional(),
  /** Set when the turn stopped. The thread holds a line that says the same in words. */
  stopCause: ChatStopCauseSchema.optional(),
  /** Process groups of the turn not yet proven gone. The next command and startup check again. */
  groups: z.array(z.number().int().positive()).max(64).optional(),
  /** The last turn.stats the adapter reported. */
  stats: ChatTurnStatsSchema.optional(),
  /** Set when the reply stopped at the output limit, so a reopened view can offer Continue. */
  outputLimit: ChatOutputLimitSchema.optional(),
  /** The plan slice whose lane opened the turn. It runs in that slice's own scratch copy. */
  slice: ChatPlanSliceIdSchema.optional(),
  /** The tokens the turn spent, as its client reported them. Absent where it reported none. */
  tokens: ChatTurnTokensSchema.optional(),
  /** The named builder whose turn this is. Absent when the crew names no builders. */
  builder: ChatBuilderNameSchema.optional(),
  /**
   * The plan step a turn runs when its role alone does not say. `resolve` marks the turn that
   * resolves a slice's merge conflict: it runs as a fixer, so without the mark a client cannot
   * tell it from the slice's fixes. `end-challenge` marks the challenger turn that closes a plan's
   * slices. A report run closes with the orchestrator's report turn after it. A person can send a
   * challenger turn of their own with no slice, and it reads the same.
   */
  step: z.enum(['resolve', 'final-review', 'end-challenge', 'closing-fix']).optional(),
  /** The writing rules the turn received. Null for a turn that received none or ran before them. */
  rules: WritingRuleSetSchema.nullable().default(null),
  /** The design system version the turn received. */
  designSystem: z
    .strictObject({
      version: z.number().int().min(1),
      versionHash: z.string().regex(/^[a-f0-9]{64}$/),
      /**
       * The UTF-8 bytes of the design brief the turn carried, whether in a new session's system
       * context or in a resumed turn's block. Absent on turns recorded before this field.
       */
      briefBytes: z.number().int().min(0).optional(),
    })
    .nullable()
    .default(null),
  /**
   * What the turn cost on an API connection. Null on a subscription or Local turn. An API turn
   * starts with one unreported turn, so a turn that ends without a report never reads as free.
   */
  spend: SpendSchema.nullable().default(null),
  /**
   * The connection the person assigned for this turn's role or thread. Absent when the turn ran on
   * the family's own route: its subscription sign-in, or Local.
   */
  connectionId: id('con').optional(),
  /**
   * The copy the turn's reply describes, taken when the turn settled (ADR 0068). A brief compares
   * it with the copy now before it calls the reply current. Absent on turns from before 1.0.0.
   */
  copy: CopyStampSchema.optional(),
  /**
   * Whether the turn changed a file of the copy. Absent where CrewKite has no reading from before
   * and after it, so it says neither.
   */
  changed: z.boolean().optional(),
  /**
   * When the person deleted this side question. Its question and answer are gone from the thread;
   * the record stays so usage still counts the turn.
   */
  removedAt: timestamp.optional(),
});
export type ChatTurn = z.infer<typeof ChatTurnSchema>;

/** Per-provider session identity kept on the task so a later turn can resume. */
export const ChatSessionSchema = z.strictObject({
  family: ChatFamilySchema,
  sessionId: z.string().min(1).max(512),
  model: short,
  updatedAt: timestamp,
  /**
   * The sequence of the newest turn this session has seen. Turns after it ran on other families
   * and reach the session in a delta packet. Missing on sessions saved before the field existed.
   */
  seenSequence: z.number().int().nonnegative().optional(),
  /** The hash of the project notes section this session last received. Missing before notes. */
  notesDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type ChatSession = z.infer<typeof ChatSessionSchema>;

export const ChatPermissionPolicySchema = z.enum(['ask', 'allow-edits', 'allow-all']);

/**
 * A file the controller stored under its home for one thread, keyed by the hash of its bytes. The
 * name is what the chip shows and the provider sees, so it carries no folder part.
 */
export const ChatAttachmentSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: z
    .string()
    .min(1)
    .max(255)
    .refine(
      (value) => value.isWellFormed() && !/[/\\\p{Cc}]/u.test(value),
      'A file name needs no folder part and no control characters.',
    ),
  /** What the controller detected from the bytes. */
  mimeType: z.string().min(1).max(255),
  bytes: z.number().int().nonnegative(),
});
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;
/** Files on one message. Saved threads hold path strings in `attachments`, which still parse. */
const files = z.array(ChatAttachmentSchema).max(32).default([]);
const legacyAttachments = z.array(z.string().min(1).max(4096)).max(32).default([]);
/** The most characters one message's text holds. Longer pasted text goes in as a file. */
export const CHAT_MESSAGE_TEXT_MAX = 65_536;
/** Message text. It may be empty when the message carries at least one file. */
const messageText = z.string().max(CHAT_MESSAGE_TEXT_MAX);
const textOrFiles = (message: { text: string; files: readonly unknown[] }) =>
  message.text.length > 0 || message.files.length > 0;
const TEXT_OR_FILES = 'A message needs text or at least one file.';

/** A message waiting for the running turn to finish. The composer can still take it back. */
export const ChatQueuedMessageSchema = z
  .strictObject({
    id: id('msg'),
    at: timestamp,
    text: messageText,
    role: ChatRoleSchema.default('assistant'),
    selection: ChatModelSelectionSchema.optional(),
    attachments: legacyAttachments,
    files,
  })
  .refine(textOrFiles, TEXT_OR_FILES);
export type ChatQueuedMessage = z.infer<typeof ChatQueuedMessageSchema>;

export const ChatThreadSchema = z.strictObject({
  taskId: id('tsk'),
  scratchReady: z.boolean(),
  base: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .nullable(),
  selection: ChatModelSelectionSchema.nullable(),
  permissionPolicy: ChatPermissionPolicySchema.default('ask'),
  sessions: z.array(ChatSessionSchema).max(8).default([]),
  activeTurnId: ChatTurnIdSchema.nullable().default(null),
  autoHandoff: z.boolean().default(false),
  handoffMode: ChatSavedHandoffModeSchema.default('most-left'),
  /** The account set the thread runs on. Missing reads as set 1, as on every 1.0.0 thread. */
  accountSet: AccountSetSchema.optional(),
  /** When the person last chose the thread's set. Missing on a thread that never left set 1. */
  accountSetAt: timestamp.optional(),
  /**
   * Every provider in the thread's set reached a limit, so the thread paused with its checkpoint.
   * The limit card names each capped account and its reset. It clears when a turn starts. `other`
   * is null, since a limit never offers the other set (ADR 0084). An older build wrote the set its
   * card offered, so a saved pause can still name one.
   */
  setPause: z
    .strictObject({
      turnId: ChatTurnIdSchema,
      capped: z
        .array(
          z.strictObject({
            family: ChatFamilySchema,
            /** Which of the family's accounts: 1 for its first sign-in, 2 for its second. */
            account: AccountSetSchema,
            resetsAt: timestamp.nullable(),
          }),
        )
        .max(8),
      other: AccountSetSchema.nullable(),
    })
    .optional(),
  /**
   * Messages sent while a turn was running, oldest first. Each starts its own turn, in order,
   * once the thread is free, unless the queue is paused.
   */
  queued: z.array(ChatQueuedMessageSchema).max(8).default([]),
  /**
   * Stop ended the running turn and kept the queue. A paused queue starts nothing by itself: each
   * message waits for Send now or Remove. It clears when the queue empties.
   */
  queuePaused: z.boolean().optional(),
  /**
   * The newest turn stopped on a usage limit and the person asked to run its message again when
   * the window reopens. `at` is the reset time recorded for the family. The controller reads
   * usage again at that time and starts the turn only if the window really reset.
   */
  startAt: z
    .strictObject({
      turnId: ChatTurnIdSchema,
      family: ChatFamilySchema,
      at: timestamp,
      /** When the family's usage first could not be read at the reset. The wait ends a day later. */
      unreadSince: timestamp.optional(),
    })
    .optional(),
  /** The crew the thread runs and how far it runs on its own. A thread with no crew is manual. */
  crew: ChatCrewSchema.nullable().default(null),
  /**
   * The thread's usage stops (ADR 0069), one per metered provider at most. A crew role's own stop
   * replaces the thread's for that provider. Absent means none.
   */
  usageStops: UsageStopsSchema.optional(),
  flightMode: ChatFlightModeSchema.default('manual'),
  /** The chain after the last builder turn. Null when no chain has run in this thread. */
  crewChain: ChatCrewChainSchema.nullable().default(null),
  /**
   * Tool kinds the person allowed for the thread, each on the route it was given under. A turn
   * hands its adapter the grants of its own route only. Signing a route out drops its grants.
   * The bound is every pair that can exist: 4 grantable kinds times 68 routes, the 4 families and
   * MAX_CONNECTIONS (64) connections, is 272.
   */
  grants: z.array(ChatPermissionGrantSchema).max(272).optional(),
  /**
   * Grants written before they carried a route. Kept so those threads still parse. Nothing reads
   * them, so each kind asks once more.
   */
  permissionGrants: z.array(ChatToolKindSchema).max(8).optional(),
  /**
   * A provider process outlived its turn. No turn runs and nothing is accepted until a later
   * check, on the next command or at startup, finds every recorded process group gone.
   */
  ownershipUnknown: z.boolean().optional(),
  /** The last branch acceptance from this thread's scratch copy. */
  lastAcceptance: z
    .strictObject({
      branch: z.string().min(1).max(200),
      at: timestamp,
      fileCount: z.number().int().nonnegative(),
      commit: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .nullable()
        .default(null),
    })
    .nullable()
    .optional(),
  /** The thread's last landing (ADR 0087). Absent while it never started one. */
  landing: ChatLandingSchema.optional(),
  /** The last push of an accepted branch, made by the person's click with their git credentials. */
  lastPush: z
    .strictObject({
      branch: z.string().min(1).max(200),
      remote: z.string().min(1).max(100),
      commit: z.string().regex(/^[a-f0-9]{40}$/),
      at: timestamp,
      /** The pull request opened for the branch, or the compare link the person was given. */
      pullRequestUrl: z.url().max(2048).nullable().default(null),
    })
    .nullable()
    .optional(),
  /**
   * The commit this thread last pushed to each branch of a remote that is not a GitHub repository,
   * newest first. The next push to that branch leases on it. A GitHub push leases on the write
   * journal, which a reconcile and a settle keep current.
   */
  pushes: z
    .array(
      z.strictObject({
        branch: z.string().min(1).max(200),
        remote: z.string().min(1).max(100),
        commit: z.string().regex(/^[a-f0-9]{40}$/),
      }),
    )
    .max(64)
    .optional(),
  /**
   * The thread's plain pushes with no settled result, oldest first, as the effect ledger holds
   * them. The controller writes this copy so the Changes tab can offer Check and Settle. Each one
   * keeps the thread until it settles.
   */
  openPushes: z
    .array(
      z.strictObject({
        id: z.string().regex(/^rfx_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
        branch: z.string().min(1).max(250),
        remote: z.string().min(1).max(100),
        commit: z.string().regex(/^[a-f0-9]{40}$/),
        /** False while the push's git may still run. */
        ended: z.boolean(),
        /** Why the push has no result, in the controller's words. */
        line: z.string().min(1).max(600).nullable(),
      }),
    )
    .max(64)
    .optional(),
  /**
   * A merge with the pull request's base that waits in the copy: the remote and branch it was
   * fetched from, the accepted branch it goes on and the files that conflicted. A landing takes a
   * clean merge in the same way, with no file named. Accept clears it.
   */
  pendingMerge: z
    .strictObject({
      remote: z.string().min(1).max(100),
      branch: z.string().min(1).max(200),
      target: z.string().min(1).max(200),
      paths: z.array(z.string().min(1).max(4096)).max(16),
    })
    .nullable()
    .optional(),
  /**
   * Entries of the repository the scratch copy could not hold, for one line in the first turn.
   * The thread record travels in every chat.thread event, so the list stays short.
   */
  skipped: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096),
        reason: z.enum(['link-outside', 'submodule', 'path-encoding']),
      }),
    )
    .max(64)
    .optional(),
  /**
   * How many entries the scratch copy skipped in all. `skipped` keeps the first 64, so this is
   * the number the first turn's line and the Changes tab state. Missing on threads saved before it.
   */
  skippedTotal: z.number().int().nonnegative().max(100_000).optional(),
  /** The plan card of the last orchestrator turn. Null or missing when no plan was proposed. */
  plan: ChatPlanStateSchema.nullable().optional(),
  /** The project checks the thread knows and the latest runs. Missing until the first read. */
  checks: ChatChecksStateSchema.optional(),
});
export type ChatThread = z.infer<typeof ChatThreadSchema>;

/** What the rail dot shows for a thread. */
export const ChatThreadActivitySchema = z.enum(['idle', 'running', 'waiting', 'failed']);
export type ChatThreadActivity = z.infer<typeof ChatThreadActivitySchema>;

// Command payloads, listed in CommandSchema.
export const SendChatMessagePayloadSchema = z
  .strictObject({
    taskId: id('tsk'),
    text: messageText,
    selection: ChatModelSelectionSchema.optional(),
    role: ChatRoleSchema.default('assistant'),
    attachments: legacyAttachments,
    files,
  })
  .refine(textOrFiles, TEXT_OR_FILES);
export const ResolveChatPermissionPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  turnId: ChatTurnIdSchema,
  requestId: short,
  choice: short,
});
export const StopChatTurnPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  turnId: ChatTurnIdSchema,
});
/**
 * Run the thread's test command in its scratch copy now, outside any crew step. No model runs and
 * no turn starts; the result joins the thread's checks.
 */
export const RunChatTestsPayloadSchema = z.strictObject({
  taskId: id('tsk'),
});
export const ConfigureChatThreadPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  selection: ChatModelSelectionSchema.optional(),
  permissionPolicy: ChatPermissionPolicySchema.optional(),
  autoHandoff: z.boolean().optional(),
  handoffMode: ChatHandoffModeSchema.optional(),
  /** Take a queued message back before it starts. */
  dequeue: id('msg').optional(),
  /**
   * True runs the message a usage limit stopped again when the family's window resets. False
   * cancels a start that waits. Needs a recorded reset time.
   */
  startAtReset: z.boolean().optional(),
  /** Null clears the crew; the thread goes back to manual. */
  crew: ChatCrewSchema.nullable().optional(),
  flightMode: ChatFlightModeSchema.optional(),
  /** One edit to the thread's project checks. */
  checks: ChatChecksEditSchema.optional(),
  /**
   * Set or clear one usage stop: the thread's, or with `role` or `builder` that crew role's or
   * named builder's. A null stop clears it.
   */
  usageStop: z
    .strictObject({
      family: MeteredFamilySchema,
      role: ChatCrewRoleSchema.optional(),
      builder: ChatBuilderNameSchema.optional(),
      stop: z
        .strictObject({
          left: z.number().int().min(1).max(99),
          action: z.enum(['pause', 'handoff', 'stop']),
        })
        .nullable(),
    })
    .refine(
      (edit) => !(edit.role && edit.builder),
      'A stop belongs to the thread, one role or one named builder.',
    )
    .optional(),
});
/** Stop the running turn cleanly and start a queued message now, with the stopped turn's packet. */
export const SteerChatMessagePayloadSchema = z.strictObject({
  taskId: id('tsk'),
  messageId: id('msg'),
});
export const AcceptChatChangesPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  /** A new local branch name in the form the publication path accepts: lower case, digits, / and -. */
  branch: z
    .string()
    .min(1)
    .max(200)
    .regex(/^(?!.*\/\/)[a-z0-9][a-z0-9/-]*[a-z0-9]$/),
  /** The commit message. The controller writes its own when the person leaves it out. */
  message: z.string().min(1).max(4096).optional(),
  /** The Changes listing the person reviewed. A different current list refuses the Accept. */
  listing: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const branchName = AcceptChatChangesPayloadSchema.shape.branch;
/**
 * Push an accepted branch with the person's own git credentials. Only a person's click sends it,
 * after the confirmation sentence; `confirmed` records that they saw it. `commit` is the accepted
 * commit that sentence named, so a thread that accepted again since refuses.
 */
export const PushChatBranchPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  branch: branchName,
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  remote: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
    .default('origin'),
  confirmed: z.literal(true),
});
/** Open a pull request for a pushed branch through gh, or hand back the compare link. */
export const OpenChatPullRequestPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  branch: branchName,
  title: z.string().min(1).max(256),
  body: z.string().max(16_384).default(''),
});
export const ReadChatBranchStatusPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  branch: branchName,
});
export const ChatPushResultSchema = z.strictObject({
  branch: branchName,
  remote: z.string().min(1).max(100),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
});
export const ChatPullRequestResultSchema = z.strictObject({
  url: z.url().max(2048),
  /** gh opened the request, or gh is missing and this is the compare link to open by hand. */
  via: z.enum(['gh', 'compare-link']),
});
/**
 * Fetch a pull request's base from a remote the person configured and merge the accepted commit
 * onto it outside any checkout. Conflicts move into the copy, and one fixer turn resolves them.
 */
export const CheckChatMergePayloadSchema = z.strictObject({
  taskId: id('tsk'),
  remote: PushChatBranchPayloadSchema.shape.remote,
  base: branchName,
});
/** What a merge check found against the fetched base: a clean merge, or the conflicting files. */
export const ChatMergeCheckSchema = z.strictObject({
  state: z.enum(['clean', 'conflicts']),
  base: z.string().regex(/^[a-f0-9]{40}$/),
  paths: z.array(z.string().min(1).max(4096)).max(16),
});
export type ChatMergeCheck = z.infer<typeof ChatMergeCheckSchema>;
/**
 * What GitHub ran for the merge commit on the base branch. A list is null when GitHub could not
 * be read for it. A deployment whose status could not be read has the state `unknown`.
 */
export const ChatDeploySchema = z.strictObject({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  base: branchName,
  runs: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(64),
        name: z.string().min(1).max(256),
        status: z.enum(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']),
        conclusion: z.string().min(1).max(64).nullable(),
        url: z.url().max(2048),
        createdAt: timestamp,
      }),
    )
    .max(10)
    .nullable(),
  deployments: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(64),
        environment: z.string().min(1).max(256),
        state: z.string().min(1).max(64),
        url: z.url().max(2048).nullable(),
        createdAt: timestamp,
      }),
    )
    .max(10)
    .nullable(),
  /** True while something is unfinished and the two hours are not over. */
  following: z.boolean(),
  reason: z.string().min(1).max(400).nullable(),
});
export type ChatDeploy = z.infer<typeof ChatDeploySchema>;
export const ChatBranchStatusSchema = z.strictObject({
  branch: branchName,
  /** The merge commit's workflow runs and deployments. Null until this thread merged. */
  deploy: ChatDeploySchema.nullable().default(null),
  /** Null when gh is missing or cannot read the repository; the reason says which. */
  runs: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(64),
        name: z.string().min(1).max(256),
        status: z.enum(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']),
        conclusion: z.string().min(1).max(64).nullable(),
        url: z.url().max(2048),
        createdAt: timestamp,
        /** The run attempt this row reads. Null until a run view reads it. */
        attempt: z.number().int().positive().nullable().default(null),
        jobs: z
          .array(
            z.strictObject({
              id: z.string().min(1).max(64),
              name: z.string().min(1).max(256),
              status: z.string().min(1).max(64),
              conclusion: z.string().min(1).max(64).nullable(),
              url: z.url().max(2048),
            }),
          )
          .max(50)
          .default([]),
      }),
    )
    .max(20)
    .nullable(),
  /** The accepted commit the runs were read for. Null when none is accepted. */
  commit: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .nullable()
    .default(null),
  /** The remote branch now points at a newer commit than the accepted one. */
  headMoved: z.boolean().default(false),
  reason: z.string().min(1).max(400).nullable(),
  readAt: timestamp,
});
export type ChatBranchStatus = z.infer<typeof ChatBranchStatusSchema>;
/**
 * Why a thread moved. `chosen-set` is a move to the other account set at a limit, which an older
 * build offered. Nothing records it now, and a saved thread can still hold it.
 */
export const ChatHandoffReasonSchema = z.enum(['manual', 'limit', 'chosen-set']);
export type ChatHandoffReason = z.infer<typeof ChatHandoffReasonSchema>;
export const HandoffChatThreadPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  selection: ChatModelSelectionSchema,
  reason: ChatHandoffReasonSchema.exclude(['chosen-set']).default('manual'),
});
/** Drop the thread's saved provider sessions, so the next turn starts from a brief (ADR 0068). */
export const CompactChatThreadPayloadSchema = z.strictObject({ taskId: id('tsk') });

/** How the compact line starts. The controller reads the provider names back from it. */
export const COMPACT_HEAD = 'Dropped the saved ';

/**
 * The line /i-compact writes in the thread, given the display name of each provider whose session
 * it dropped. Only those providers take the compact brief until they finish a turn again.
 */
export function compactLine(names: readonly string[]): string {
  const many = names.length > 1;
  const list = many ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  return `${COMPACT_HEAD}${list} session${many ? 's. Their next turns start' : '. Its next turn starts'} from a brief that leaves out replies that may no longer match the copy.`;
}
// OpenAI and Anthropic list models from a separate read of the client. Google refreshes its list
// through its own setup command, and Local through its own.
export const RefreshChatModelsPayloadSchema = z.strictObject({
  family: z.enum(['openai', 'anthropic']),
});

/**
 * Pasted bytes cross the socket as base64, so each item is capped. A path the controller copies
 * has no CrewKite cap.
 */
export const MAX_CHAT_PASTE_BYTES = 32 * 1024 * 1024;
const PASTE_BASE64_LENGTH = Math.ceil(MAX_CHAT_PASTE_BYTES / 3) * 4;
const pasteBase64 = z
  .string()
  .min(4)
  .max(PASTE_BASE64_LENGTH)
  .refine((value) => {
    // Length first, so an oversized paste never reaches the pattern.
    if (value.length > PASTE_BASE64_LENGTH || value.length % 4 !== 0) return false;
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    return (
      (value.length / 4) * 3 - padding <= MAX_CHAT_PASTE_BYTES &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(value)
    );
  }, 'Pasted bytes need base64 of at most 32 MiB.');
const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) && !value.includes('\0'),
    'A file to attach needs an absolute path.',
  );
/** Store one file for a thread. Picker and drop send a path. Paste sends the bytes. */
export const ImportChatAttachmentPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  source: z.union([
    z.strictObject({ path: absolutePath }),
    z.strictObject({
      name: ChatAttachmentSchema.shape.name,
      mimeType: ChatAttachmentSchema.shape.mimeType,
      base64: pasteBase64,
    }),
  ]),
});
/**
 * Run the message that started a turn again. Regenerate keeps the earlier reply in the thread.
 * Continue follows a reply that stopped at the output limit with a new turn that picks it up, and
 * the partial reply stays.
 */
export const RetryChatTurnPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  turnId: ChatTurnIdSchema,
  selection: ChatModelSelectionSchema.optional(),
  mode: z.enum(['retry', 'regenerate', 'continue']),
});
/** Same bounds as a task title. */
export const RenameChatThreadPayloadSchema = z.strictObject({ taskId: id('tsk'), title: short });
export const DeleteChatThreadPayloadSchema = z.strictObject({ taskId: id('tsk') });
/**
 * A read-only question to one family. The reply posts as a turn with the ask role. Without a
 * model the family's default answers.
 */
export const AskChatFamilyPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  family: ChatFamilySchema,
  model: short.optional(),
  effort: ChatEffortSchema.optional(),
  question: z.string().trim().min(1).max(65_536),
  /**
   * A side question that was refused, failed or stopped. The new attempt answers the same stored
   * question in its place in the thread, and `question` is ignored.
   */
  retryOf: ChatTurnIdSchema.optional(),
});
/**
 * Take a settled side question out of the thread: its question, every answer and their words in
 * search and the event log. The turn records stay for usage.
 */
export const RemoveChatSideQuestionPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  turnId: ChatTurnIdSchema,
});
/**
 * Run a proposed plan, or one slice of it once the slices it depends on are done. An override
 * sends a slice to another ranked family before it starts.
 */
export const RunChatPlanPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  planId: ChatPlanSchema.shape.planId,
  sliceId: ChatPlanSliceIdSchema.optional(),
  /**
   * The graph the plan card showed, so Run never starts a graph the person did not see. The plan
   * does not start when the graph has changed since. Absent from a client that predates graphs.
   */
  graphId: GraphIdSchema.nullable().optional(),
  overrides: z
    .array(
      z.strictObject({ sliceId: ChatPlanSliceIdSchema, family: ChatFamilySchema, model: short }),
    )
    .max(MAX_PLAN_SLICES)
    .optional(),
});
/**
 * Change the graph of a plan before the plan starts: a catalog graph by ID, or null for the one the
 * controller's rules pick.
 */
export const SetChatPlanGraphPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  planId: ChatPlanSchema.shape.planId,
  graphId: GraphIdSchema.nullable(),
});
/**
 * Puts one slice of a proposed plan on an account set, or with null back on the thread's set. Only
 * the person's click on the plan card sends it, and a plan that has started refuses it. The model
 * chooses `planId` and can repeat one, so the change also names the orchestrator turn that made
 * the plan, and it is refused unless that is the turn on the thread's current plan card.
 */
export const SetChatPlanSliceSetPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  planId: ChatPlanSchema.shape.planId,
  orchestratorTurnId: ChatTurnIdSchema,
  sliceId: ChatPlanSliceIdSchema,
  accountSet: AccountSetSchema.nullable(),
  consent: z.literal('explicit'),
});
/** Cancel a proposed plan or stop a running one. Slices that have not run show not run. */
export const CancelChatPlanPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  planId: ChatPlanSchema.shape.planId,
});

/** Sent when a model read ends, so open pickers read the catalog again. */
export const ChatCatalogChangeSchema = z.strictObject({
  /** Google sends it when a check of its agent copies ends, with the models of the copy in use. */
  family: z.enum(['openai', 'anthropic', 'google', 'xai']),
  models: z.number().int().min(0).max(64),
  /** What went wrong, in words for the person. Null when the read stored a list. */
  reason: z.string().min(1).max(400).nullable(),
});
export type ChatCatalogChange = z.infer<typeof ChatCatalogChangeSchema>;
export type ChatFamily = z.infer<typeof ChatFamilySchema>;
export type ChatRole = z.infer<typeof ChatRoleSchema>;
export type ChatEffort = z.infer<typeof ChatEffortSchema>;
export type ChatPermissionPolicy = z.infer<typeof ChatPermissionPolicySchema>;
export type ChatTurnState = z.infer<typeof ChatTurnStateSchema>;
export type ChatToolKind = z.infer<typeof ChatToolKindSchema>;

// Read shapes. The thread view loads one of these, then applies live events on top.
export const ChatMessageSchema = z.strictObject({
  id: id('msg'),
  taskId: id('tsk'),
  at: timestamp,
  cursor: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  author: z.union([
    z.strictObject({ kind: z.literal('user') }),
    z.strictObject({
      kind: z.literal('assistant'),
      turnId: ChatTurnIdSchema,
      family: ChatFamilySchema,
      model: short,
      role: ChatRoleSchema,
      effort: ChatEffortSchema.optional(),
    }),
    z.strictObject({ kind: z.literal('system'), turnId: ChatTurnIdSchema.nullable() }),
  ]),
  text: z.string().max(262_144),
  attachments: legacyAttachments,
  files,
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatThreadReadSchema = z.strictObject({
  thread: ChatThreadSchema,
  turns: z.array(ChatTurnSchema).max(500),
  messages: z.array(ChatMessageSchema).max(1000),
  /** Events of turns that have not finished, oldest first, so a reopened view can rebuild them. */
  liveEvents: z.array(AgentEventSchema).max(5000),
  /** The event log cursor this read reflects. A view drops stream events at or below it. */
  cursor: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  /**
   * True when messages older than the oldest one in this read exist, so Load earlier has
   * something to load. The controller always sets it; reads from before it leave it out.
   */
  more: z.boolean().optional(),
});
export type ChatThreadRead = z.infer<typeof ChatThreadReadSchema>;

/** A finished turn's stored events, oldest first, for a view that reopens it. */
export const MAX_CHAT_TURN_EVENTS_BYTES = 524_288;
export const ChatTurnEventsReadSchema = z
  .strictObject({
    taskId: id('tsk'),
    turnId: ChatTurnIdSchema,
    events: z.array(AgentEventSchema).max(5000),
    /** Pass as afterCursor to read on. Null once the read reached the turn's last event. */
    nextAfterCursor: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,19})$/)
      .nullable(),
  })
  .superRefine((page, context) => {
    if (page.events.some((event) => event.turnId !== page.turnId))
      context.addIssue({ code: 'custom', message: 'Turn events belong to the turn they read.' });
    if (new TextEncoder().encode(JSON.stringify(page)).byteLength > MAX_CHAT_TURN_EVENTS_BYTES)
      context.addIssue({ code: 'custom', message: 'A turn event page exceeds its byte limit.' });
  });
export type ChatTurnEventsRead = z.infer<typeof ChatTurnEventsReadSchema>;

// Results of the read-only thread tools. A cloud client reaches them through the controller's
// one MCP server; Local calls the same reads as native functions. Every result is bounded here so
// a large thread cannot flood a model's context.
const sequence = z.number().int().nonnegative();
const traceEntry = z.strictObject({
  kind: ChatToolKindSchema,
  title: z.string().min(1).max(500),
  /** The file path or command the action named. */
  target: z.string().max(500).nullable(),
  outcome: z.enum(['ok', 'error', 'denied', 'running']),
});
export const MAX_THREAD_TURNS = 50;
export const ThreadTurnsArgsSchema = z.strictObject({
  /** Only turns with a higher sequence. */
  since: sequence.optional(),
  family: ChatFamilySchema.optional(),
  limit: z.number().int().min(1).max(MAX_THREAD_TURNS).default(MAX_THREAD_TURNS),
});
export const ThreadTurnsResultSchema = z.strictObject({
  turns: z
    .array(
      z.strictObject({
        id: ChatTurnIdSchema,
        sequence,
        family: ChatFamilySchema,
        model: short,
        role: ChatRoleSchema,
        status: ChatTurnStateSchema,
        startedAt: timestamp,
        endedAt: timestamp.nullable(),
        /** The first 300 characters of the reply. */
        reply: z.string().max(300),
        changedFiles: z.number().int().nonnegative(),
      }),
    )
    .max(MAX_THREAD_TURNS),
});
export const ThreadTurnArgsSchema = z.strictObject({ id: ChatTurnIdSchema });
export const ThreadTurnResultSchema = z.strictObject({
  id: ChatTurnIdSchema,
  /** At most 32 KiB. `truncated` says the reply was cut. */
  reply: bytes(32_768),
  truncated: z.boolean(),
  /** Where the copy stands against this reply now, in the words a brief heads it with. */
  copy: z.string().min(1).max(300),
  trace: z.array(traceEntry).max(200),
  files: z.array(z.string().min(1).max(4096)).max(200),
});
export const ThreadDiffArgsSchema = z.strictObject({
  /** Changes made after this turn sequence. Missing means against the thread's base. */
  since: sequence.optional(),
  path: z.string().min(1).max(4096).optional(),
  /** The `more` value of the previous call. */
  cursor: z.string().min(1).max(200).optional(),
});
export const ThreadDiffResultSchema = z.strictObject({
  /** Unified diff, at most 64 KiB per call. */
  diff: bytes(65_536),
  /** Pass as `cursor` to read on. Null once the diff is complete. */
  more: z.string().min(1).max(200).nullable(),
});
export const ThreadChecksResultSchema = z.strictObject({
  lines: z.array(z.string().max(500)).max(64),
});
export const ThreadLiveResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('none') }),
  z.strictObject({
    state: z.literal('running'),
    turnId: ChatTurnIdSchema,
    family: ChatFamilySchema,
    model: short,
    role: ChatRoleSchema,
    elapsedMs: z.number().int().nonnegative(),
    /** The last 8 KiB of the reply so far. */
    text: bytes(8192),
    trace: z.array(traceEntry).max(200),
  }),
]);
export type ThreadTurnsResult = z.infer<typeof ThreadTurnsResultSchema>;
export type ThreadTurnResult = z.infer<typeof ThreadTurnResultSchema>;
export type ThreadDiffResult = z.infer<typeof ThreadDiffResultSchema>;
export type ThreadChecksResult = z.infer<typeof ThreadChecksResultSchema>;
export type ThreadLiveResult = z.infer<typeof ThreadLiveResultSchema>;

/**
 * How one file reaches one family. native: the client takes the type in its own block. path: the
 * family gets a path line or a link its tools can open. none: the family cannot take the file.
 */
export const ChatAttachmentDeliverySchema = z.enum(['native', 'path', 'none']);
export type ChatAttachmentDelivery = z.infer<typeof ChatAttachmentDeliverySchema>;

/**
 * OpenAI reports credits as available, none or unlimited, with a balance. Anthropic reports only
 * whether extra usage is turned on. `limitReached` is the provider's own word that the included
 * limit is used up, which can come before any window reads zero.
 */
export const ChatCreditsSchema = z.strictObject({
  state: z.enum(['available', 'none', 'unlimited', 'unknown', 'extra-usage-on', 'extra-usage-off']),
  balance: z
    .string()
    .max(128)
    .regex(/^-?\d+(?:\.\d+)?$/)
    .nullable(),
  limitReached: z.boolean(),
  observedAt: timestamp,
});
export type ChatCredits = z.infer<typeof ChatCreditsSchema>;
export const CreditFamilySchema = z.enum(['openai', 'anthropic', 'xai']);
/**
 * The person's default model for one family, from Settings. Work that moves to the family on its
 * own, such as an automatic handoff, starts on it. Null hands the choice back to the client.
 */
export const SetFamilyModelPayloadSchema = z
  .strictObject({
    family: ChatFamilySchema,
    selection: ChatModelSelectionSchema.nullable(),
  })
  .refine((payload) => !payload.selection || payload.selection.family === payload.family);
/**
 * With a connection, the switch of that second account alone (ADR 0075). Without one, the
 * family's first sign-in. One account's switch never reaches the other.
 */
export const SetCreditSpendingPayloadSchema = z.strictObject({
  family: CreditFamilySchema,
  allowed: z.boolean(),
  connectionId: id('con').optional(),
});
/**
 * Turns Grok on or off. Enabling is enough: there is no separate acknowledgment. Older clients
 * still send `acknowledged`, which is accepted and ignored.
 */
export const SetXaiPreviewPayloadSchema = z.strictObject({
  enabled: z.boolean(),
  acknowledged: z.boolean().optional(),
});
/** Connect runs initialize, cached_token and session/new. It sends no prompt. */
export const ConnectXaiPayloadSchema = z.strictObject({});

const meteredTally = z.strictObject({
  turns: z.number().int().min(0),
  tokens: z.number().int().min(0),
  ms: z.number().int().min(0),
  /** Cost in the client's ticks, 1e10 to the dollar. Null when no turn reported a cost. */
  costTicks: z.number().int().min(0).nullable(),
  /** Some turns in the tally reported no token count, so `tokens` leaves them out. */
  tokensPartial: z.boolean().optional(),
  /** Some turns in the tally reported no cost, so `costTicks` leaves them out. */
  costPartial: z.boolean().optional(),
});
/** Turns, billed tokens, time and cost CrewKite counted itself on a family's own turns. */
export const ChatMeteredSchema = z.strictObject({
  /** Since local midnight. */
  today: meteredTally,
  /** The last 7 days. */
  week: meteredTally,
  lastTurnTicks: z.number().int().min(0).nullable(),
});
export type ChatMetered = z.infer<typeof ChatMeteredSchema>;

export const ChatCatalogEntrySchema = z.strictObject({
  family: ChatFamilySchema,
  /**
   * The family's own route is signed in: its subscription, or Local. An API connection never sets
   * it. Ranking reads this, so an API connection reaches a turn only through its assignment (ADR
   * 0056).
   */
  connected: z.boolean(),
  reason: z.string().max(1024).nullable().default(null),
  models: z
    .array(
      z.strictObject({
        model: short,
        label: short,
        efforts: z.array(ChatEffortSchema).max(8),
        defaultEffort: ChatEffortSchema,
        /** The client lists it only on request, as with an older model kept for old threads. */
        hidden: z.boolean().optional(),
        /**
         * Where the entry came from. live: the client listed it on this account just now. known:
         * CrewKite ships it and the client could not confirm it. typed: the person entered the ID.
         * used: a turn in this home finished on it, and the client's list leaves it out. Missing
         * reads as live.
         */
        source: z.enum(['live', 'known', 'typed', 'used']).optional(),
      }),
    )
    .max(64),
  defaultModel: short.nullable().default(null),
  remaining: z
    .array(
      z.strictObject({
        windowId: short,
        label: short,
        percent: z.number().min(0).max(100).nullable(),
        resetsAt: timestamp.nullable(),
        observedAt: timestamp.nullable(),
        /** The scope the usage observation reported. Missing when the reader did not say. */
        scope: z.enum(['provider', 'model', 'pool']).optional(),
      }),
    )
    .max(8)
    .default([]),
  /** When the usage reader last received a reading for the family. Null when it never has. */
  readAt: timestamp.nullable().optional(),
  /** The family's client is installed and its usage reads, but chat needs Connect first. */
  needsConnect: z.boolean().optional(),
  /** The last turn's stats on this family, for the rail and the Local card. */
  lastTurnStats: ChatTurnStatsSchema.nullable().optional(),
  /** CrewKite's own count of this family's turns. Grok only, where the plan may go unread. */
  metered: ChatMeteredSchema.optional(),
  /**
   * MIME patterns such as `image/*` or `application/pdf` the client reports it takes natively.
   * Null when the client reports nothing.
   */
  accepts: z.array(z.string().max(128)).max(64).nullable().default(null),
  /**
   * How a file that matches nothing in `accepts` reaches the family. A file that matches is
   * native. Missing when the family reports nothing.
   */
  unlisted: ChatAttachmentDeliverySchema.exclude(['native']).optional(),
  /** The installed client against the tested build. Missing for a family without one. */
  client: ClientVersionStatusSchema.optional(),
  /** What the provider last said about paid use past the included allowance. Null when unread. */
  credits: ChatCreditsSchema.nullable().optional(),
  /** The person's Allow credit spending switch. Present for a family that can spend credits. */
  creditSpending: z.boolean().optional(),
  /**
   * An opt-in family. The rail draws it only when `enabled` is true, so a home that never
   * turns it on keeps the rows it had.
   */
  optional: z.boolean().optional(),
  /** Whether the person turned an opt-in family on. Missing means off. */
  enabled: z.boolean().optional(),
  /**
   * The newest model read failed and `models` is the list read at this time, before it. A read
   * still running keeps the last failure. Missing when the newest read stored the list, no list
   * is held or the read record cannot be read. OpenAI only.
   */
  keptListAt: timestamp.optional(),
});
export const ChatCatalogReadSchema = z.strictObject({
  families: z.array(ChatCatalogEntrySchema).max(5),
  /** The second sign-in's own list, so a draft can switch sets before it has a task. */
  openAiAccount2: ChatCatalogEntrySchema.pick({
    models: true,
    defaultModel: true,
    accepts: true,
  })
    .extend({ connectionId: id('con') })
    .optional(),
});
export type ChatCatalogRead = z.infer<typeof ChatCatalogReadSchema>;

export const ReadChatThreadPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  beforeCursor: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,19})$/)
    .optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export const ReadChatTurnEventsPayloadSchema = z.strictObject({
  taskId: id('tsk'),
  turnId: ChatTurnIdSchema,
  afterCursor: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,19})$/)
    .optional(),
});
// The graph reads the thread's account. A send or handoff follows a builder override.
export const ReadChatCatalogPayloadSchema = z
  .strictObject({
    taskId: id('tsk').optional(),
    role: z.literal('builder').optional(),
  })
  .refine((query) => !query.role || !!query.taskId, 'A builder has to belong to a thread.');

export type ChatCatalogEntry = z.infer<typeof ChatCatalogEntrySchema>;

// Words a window id uses for its length, its slot or its scope. None of them names a model.
const genericWindowTokens = new Set([
  'weekly',
  'daily',
  'monthly',
  'five',
  'seven',
  'hour',
  'day',
  'session',
  'all',
  'scoped',
  'wtu',
  '3p',
  '5h',
  'limit',
  'quota',
  'window',
  'model',
  'primary',
  'secondary',
]);

const windowTokens = (windowId: string) =>
  windowId
    .toLowerCase()
    .split(/[-_:]/)
    .filter((token) => token !== '' && !genericWindowTokens.has(token));

/**
 * Whether a usage window limits a model. A window the reader scoped to the provider or to a shared
 * pool limits every model. Otherwise a window whose id names a model applies only to a model whose
 * id carries every token it names. It takes every token, since an id such as
 * `<vendor>-<model>-weekly` also carries the vendor prefix that every model id of the family
 * shares. A window that names no model applies to every model, and an unknown model counts every
 * window. `reported` lists every window id the family reports. With two or more, tokens all of
 * them carry name the family's own bucket, such as a client name, and never narrow a window. A
 * lone window shares every token with itself, so it names no bucket.
 */
export function windowAppliesTo(
  window: Pick<ChatCatalogEntry['remaining'][number], 'windowId' | 'scope'>,
  model: string | null,
  reported: readonly string[] = [],
): boolean {
  if (model === null || window.scope === 'provider' || window.scope === 'pool') return true;
  const ids = [...new Set(reported)];
  const shared =
    ids.length < 2
      ? []
      : ids
          .map(windowTokens)
          .reduce((common, tokens) => common.filter((token) => tokens.includes(token)));
  const id = model.toLowerCase();
  return windowTokens(window.windowId).every(
    (token) => id.includes(token) || shared.includes(token),
  );
}

/**
 * The tightest window that limits a model: lowest known percent, with its reset time. A window
 * named for another model of the family does not count. Without a model every window counts.
 */
/**
 * At or below this share left in a family's tightest window, CrewKite counts the family as low.
 * A client's own early usage warning shows in the thread only then, or when CrewKite has no
 * reading; otherwise it goes to the turn trace.
 */
export const LOW_ALLOWANCE_PERCENT = 20;

/** The included allowance is used up: the provider says so, or a window for the model reads zero. */
export function allowanceExhausted(
  entry: Pick<ChatCatalogEntry, 'remaining' | 'credits'>,
  model: string | null = null,
): boolean {
  return entry.credits?.limitReached === true || tightestAllowance(entry, model).percent === 0;
}

/**
 * A turn on this family would spend credits the person has not allowed. Local and Google carry no
 * switch, so they never pause.
 */
export function creditsPaused(
  entry: Pick<ChatCatalogEntry, 'remaining' | 'credits' | 'creditSpending'>,
  model: string | null = null,
): boolean {
  return entry.creditSpending === false && allowanceExhausted(entry, model);
}

/**
 * The family is out of included allowance, the person allowed credit spending for it, and the
 * provider reports credits it can spend: a balance, unlimited credits or extra usage turned on.
 * Such a family can still take work, after every family with allowance left. The turn itself
 * passes the provider's own credit and spend checks when it starts (ADR 0052).
 */
export function creditsCarry(
  entry: Pick<ChatCatalogEntry, 'remaining' | 'credits' | 'creditSpending'>,
  model: string | null = null,
): boolean {
  const state = entry.credits?.state;
  return (
    entry.creditSpending === true &&
    allowanceExhausted(entry, model) &&
    (state === 'available' || state === 'unlimited' || state === 'extra-usage-on')
  );
}

export function tightestAllowance(
  entry: Pick<ChatCatalogEntry, 'remaining'>,
  model: string | null = null,
): {
  percent: number | null;
  resetsAt: string | null;
} {
  const reported = entry.remaining.map((window) => window.windowId);
  const windows = entry.remaining.filter((window) => windowAppliesTo(window, model, reported));
  let tightest: { percent: number; resetsAt: string | null } | null = null;
  for (const window of windows) {
    if (window.percent === null) continue;
    if (!tightest || window.percent < tightest.percent)
      tightest = { percent: window.percent, resetsAt: window.resetsAt };
  }
  return tightest ?? { percent: null, resetsAt: windows[0]?.resetsAt ?? null };
}

/**
 * Families in the order a person would pick them: connected first, then by the thread's mode, on
 * the model each family would run, `modelFor`, which is the catalog default unless the caller
 * tracks another. A family with no known percent ranks after every known one. A family at zero
 * never ranks, since a turn there ends on the limit it already hit. `now` is injected so balanced
 * ranks the same in a test as on the clock.
 */
export function rankFamilies(
  families: readonly ChatCatalogEntry[],
  exclude: readonly ChatCatalogEntry['family'][] = [],
  modelFor: (entry: ChatCatalogEntry) => string | null = (entry) => entry.defaultModel,
  mode: ChatHandoffMode = 'most-left',
  now: number = Date.now(),
): ChatCatalogEntry[] {
  const score = (entry: ChatCatalogEntry) => tightestAllowance(entry, modelFor(entry));
  const reset = (value: string | null) => (value ? Date.parse(value) : Number.POSITIVE_INFINITY);
  // Percent left per hour until reset. A reset closer than fifteen minutes counts as fifteen, so
  // a window about to refill does not outrank everything on a tiny divisor. A window with no
  // reset time spreads over an infinite span and ranks after every timed window.
  const rate = (allowance: { percent: number; resetsAt: string | null }) =>
    allowance.percent / Math.max((reset(allowance.resetsAt) - now) / 3_600_000, 0.25);
  return (
    families
      .filter((entry) => entry.connected && !exclude.includes(entry.family))
      // A family at zero drops out, unless credits the person allowed can carry it (ADR 0052). It
      // ranks after every family with allowance left, since its score is zero.
      .filter((entry) => score(entry).percent !== 0 || creditsCarry(entry, modelFor(entry)))
      .sort((left, right) => {
        if (mode === 'local-first' && (left.family === 'local') !== (right.family === 'local'))
          return left.family === 'local' ? -1 : 1;
        const a = score(left);
        const b = score(right);
        // Credits come after every included allowance, in every mode, so a family left only with
        // credits is the last choice even when its window resets soonest.
        if ((a.percent === 0) !== (b.percent === 0)) return a.percent === 0 ? 1 : -1;
        // A family with no reading sorts last in every mode. It may be out already.
        if (a.percent === null && b.percent !== null) return 1;
        if (b.percent === null && a.percent !== null) return -1;
        if (
          a.percent !== null &&
          b.percent !== null &&
          (mode === 'even-spend' || mode === 'local-first')
        ) {
          const pace =
            rate({ percent: b.percent, resetsAt: b.resetsAt }) -
            rate({ percent: a.percent, resetsAt: a.resetsAt });
          if (pace !== 0) return pace;
        }
        // Allowance that resets soonest is lost soonest, so resets-first spends it while it lasts.
        // A window with no reset time counts as the farthest away.
        if (mode === 'resets-first' && reset(a.resetsAt) !== reset(b.resetsAt))
          return reset(a.resetsAt) - reset(b.resetsAt);
        if (a.percent !== null && b.percent !== null && a.percent !== b.percent)
          return b.percent - a.percent;
        return reset(a.resetsAt) - reset(b.resetsAt);
      })
  );
}
