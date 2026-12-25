import { z } from 'zod';
import { AcceptChatChangesPayloadSchema } from './chat.ts';
import {
  LandingIdSchema,
  LandingLevelSchema,
  LandingStateSchema,
  landingReaches,
} from './chat-landing.ts';
import { commandWords } from './checks.ts';
import { GitHubRepositorySchema } from './github-effects.ts';

// Landing takes a finished change to a branch, a pull request, a merge or a deploy without a
// person in between. A project has no landing until the person sets one, and the policy lives in
// CrewKite's database, never in the project, so a change cannot write its own permission. Nothing
// a model says lands anything: a review with no findings is needed and never enough.

const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`));
const timestamp = z.iso.datetime();
const objectId = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const branch = AcceptChatChangesPayloadSchema.shape.branch;
const line = z.string().min(1).max(300);

/** A path pattern from the project root, such as `src/**`. It names no folder above the root. */
export const LandingPathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_@+.,=(){}*?[\] -]+(?:\/[A-Za-z0-9_@+.,=(){}*?[\] -]+)*$/, 'Name a path.')
  .refine((value) => !value.split('/').includes('..'), 'A pattern stays inside the project.');

/**
 * Whether a pattern names a kind of file, as `data/*.json` does and `data/**` does not. Only such
 * a pattern lets a kind of file CrewKite does not know land.
 */
export const landingNamesKind = (pattern: string): boolean =>
  /\.[A-Za-z0-9{[]/.test(pattern.slice(pattern.lastIndexOf('/') + 1));

export const LandingLimitsSchema = z.strictObject({
  /** Turns a landing may start to repair, review again or take the base in. */
  repairs: z.number().int().min(0).max(5),
  /** Minutes from the start until a landing stops waiting. The watch after a merge has its own. */
  minutes: z.number().int().min(5).max(1440),
  /** Landings that merge, per project and day of the controller's clock in UTC. */
  perDay: z.number().int().min(1).max(50),
  files: z.number().int().min(1).max(500),
  /** Lines added and removed together. */
  lines: z.number().int().min(1).max(20_000),
  /** The least percent a metered provider must have left before a repair turn starts on it. */
  usageLeft: z.number().int().min(0).max(90),
});

const remote = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);

export const LandingPolicySchema = z
  .strictObject({
    level: LandingLevelSchema,
    /** The one remote and branch a landing may push toward. */
    remote,
    base: branch,
    /**
     * The GitHub repository the remote named when the person saved these rules. The controller
     * fills it in, and a remote that names another one since holds every landing. A save that
     * confirms a level that merges carries the one its question named, and has to match.
     */
    repository: GitHubRepositorySchema.nullable(),
    /** Where a change may land. Empty allows any path the fixed rules do not hold. */
    allow: z.array(LandingPathSchema).max(64),
    /** Paths that always wait for the person. */
    hold: z.array(LandingPathSchema).max(64),
    /** Commands that must pass on the frozen change, on top of the thread's own checks. */
    checks: z
      .array(
        z
          .string()
          .min(1)
          .max(500)
          .refine((value) => commandWords(value) !== null, 'Use plain words with no shell syntax.'),
      )
      .max(8),
    /** other-family: the review comes from a provider that wrote none of the change. */
    reviewer: z.enum(['other-family', 'any']),
    /** hold: an edit to an existing test waits. allow: only a removed or skipped test does. */
    tests: z.enum(['hold', 'allow']),
    dependencies: z.enum(['hold', 'allow']),
    /** Whether threads a schedule started may land. */
    scheduled: z.boolean(),
    limits: LandingLimitsSchema,
    /** The workflow file a deploy starts, by name under .github/workflows. */
    workflow: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/)
      .nullable(),
  })
  .refine(
    (policy) => policy.level !== 'deploy' || policy.workflow !== null,
    'Name the workflow a deploy starts.',
  );
export type LandingPolicy = z.infer<typeof LandingPolicySchema>;

/** What a project has until the person sets a policy, and the values the form starts from. */
export const DEFAULT_LANDING_POLICY: LandingPolicy = Object.freeze({
  level: 'off',
  remote: 'origin',
  base: 'main',
  repository: null,
  allow: [],
  hold: [],
  checks: [],
  reviewer: 'other-family',
  tests: 'hold',
  dependencies: 'hold',
  scheduled: false,
  limits: { repairs: 2, minutes: 60, perDay: 5, files: 40, lines: 1000, usageLeft: 20 },
  workflow: null,
});

/**
 * Whether `next` lets anything through that `now` does not. A lower level with everything else the
 * same never does, and neither does turning a rule back on. Anything this cannot tell counts as
 * looser, so the controller asks for more, never for less.
 */
export function landingLoosens(now: LandingPolicy, next: LandingPolicy): boolean {
  if (next.level === 'off') return false;
  if (now.level === 'off') return true;
  const keeps = (before: readonly string[], after: readonly string[]) =>
    before.every((value) => after.includes(value));
  // No pattern at all allows every path, so it is the widest list there is. A pattern that names a
  // kind of file still adds to it, since only that lets an unknown kind through.
  const narrower =
    now.allow.length === 0
      ? !next.allow.some(landingNamesKind)
      : next.allow.length > 0 && keeps(next.allow, now.allow);
  const names = ({ repository }: LandingPolicy) =>
    repository && [repository.host, repository.owner, repository.name].join('/').toLowerCase();
  return !(
    landingReaches(now.level, next.level) &&
    next.remote === now.remote &&
    next.base === now.base &&
    // A level that goes no further than a branch names no repository.
    (!landingReaches(next.level, 'pull-request') || names(next) === names(now)) &&
    narrower &&
    keeps(now.hold, next.hold) &&
    keeps(now.checks, next.checks) &&
    (next.reviewer === now.reviewer || next.reviewer === 'other-family') &&
    (next.tests === now.tests || next.tests === 'hold') &&
    (next.dependencies === now.dependencies || next.dependencies === 'hold') &&
    (!next.scheduled || now.scheduled) &&
    next.limits.repairs <= now.limits.repairs &&
    next.limits.minutes <= now.limits.minutes &&
    next.limits.perDay <= now.limits.perDay &&
    next.limits.files <= now.limits.files &&
    next.limits.lines <= now.limits.lines &&
    next.limits.usageLeft >= now.limits.usageLeft &&
    (next.level !== 'deploy' || next.workflow === now.workflow)
  );
}

/** Why a file keeps a change from landing. */
export const LandingRuleSchema = z.enum([
  /** Outside the paths the policy allows, or inside the ones it holds. */
  'path',
  /** Workflows, hooks, agent instructions and anything else that runs or steers automation. */
  'automation',
  /** What the checks run: scripts, runner and linter settings, and switches that silence them. */
  'checks',
  /** A kind of file CrewKite does not know, which may hold settings, or a folder of scripts. */
  'settings',
  'tests',
  'dependencies',
  'deploy',
  'secret',
  /** Links, submodules, binary files and mode changes, which a line review cannot read. */
  'file-kind',
  /** Characters that hide text or reorder it on screen. */
  'hidden-text',
  'size',
]);
export type LandingRule = z.infer<typeof LandingRuleSchema>;
export const LandingFindingSchema = z.strictObject({
  rule: LandingRuleSchema,
  path: z.string().min(1).max(1024).nullable(),
  /** What was found, in words. It never quotes the file, so a secret stays out of it. */
  detail: line,
});
export type LandingFinding = z.infer<typeof LandingFindingSchema>;
export const MAX_LANDING_FINDINGS = 20;

const pullRequest = z.strictObject({
  repo: GitHubRepositorySchema,
  number: z.number().int().min(1),
  url: z.string().max(500),
});

export const LandingSchema = z.strictObject({
  id: LandingIdSchema,
  taskId: id('tsk'),
  projectId: id('prj'),
  /** The thread's title when the landing started, for a thread deleted since. */
  title: z.string().max(200),
  /** The policy the landing runs under, whole. A policy changed since stops it. */
  policy: LandingPolicySchema,
  policyDigest: hash,
  startedBy: z.enum(['thread', 'person']),
  state: LandingStateSchema,
  /** The part of the work the state is in. A restart goes on only from a part that just reads. */
  step: z.enum(['gate', 'accept', 'push', 'open', 'checks', 'merge', 'after', 'deploy']),
  startedAt: timestamp,
  updatedAt: timestamp,
  /** When the landing stops waiting. */
  until: timestamp,
  repairs: z.number().int().min(0),
  /** Times the base moved on and went into the change with nothing in conflict. */
  updates: z.number().int().min(0),
  branch: branch.nullable(),
  /** The base tip the gates read the change against. A merge needs the base to be there still. */
  onto: objectId.nullable(),
  /** The commit every gate passed on. Nothing else is pushed or merged. */
  commit: objectId.nullable(),
  pr: pullRequest.nullable(),
  mergeCommit: objectId.nullable(),
  /** The deploy run. */
  run: z
    .strictObject({ id: z.string().regex(/^[1-9][0-9]{0,19}$/), url: z.string().max(500) })
    .nullable(),
  reason: line.nullable(),
  /**
   * What ends the landing once GitHub has answered what was already sent. A merge that is out
   * cannot be called back, so its landing stays to record it and to watch the base.
   */
  ending: z.strictObject({ state: z.enum(['held', 'stopped']), reason: line }).nullable(),
  findings: z.array(LandingFindingSchema).max(MAX_LANDING_FINDINGS),
  /** The branch and pull request Undo made. */
  undo: z.strictObject({ branch, url: z.string().max(500).nullable() }).nullable(),
});
export type Landing = z.infer<typeof LandingSchema>;

/** One line of a landing's record. Lines are only added. */
export const LandingEventSchema = z.strictObject({
  at: timestamp,
  state: LandingStateSchema,
  text: z.string().min(1).max(600),
});
export type LandingEvent = z.infer<typeof LandingEventSchema>;

/** A stop for every project, or for one. Nothing lands until the person resumes it. */
export const LandingPauseSchema = z.strictObject({
  scope: z.union([z.literal('all'), id('prj')]),
  at: timestamp,
  by: z.enum(['person', 'landing']),
  reason: line,
});
export type LandingPause = z.infer<typeof LandingPauseSchema>;

export const ReadLandingPayloadSchema = z.strictObject({
  projectId: id('prj'),
  /** Only this thread's landings. */
  taskId: id('tsk').optional(),
  /** The remote to look up in place of the one in the rules, for rules not saved yet. */
  remote: remote.optional(),
});
/** The most landings one read returns, newest first. */
export const MAX_LANDINGS_READ = 20;
/** The most lines of one landing a read returns, the newest ones. */
export const MAX_LANDING_EVENTS_READ = 40;
export const LandingReadSchema = z.strictObject({
  projectId: id('prj'),
  policy: LandingPolicySchema,
  /** Null while the project uses the default. */
  updatedAt: timestamp.nullable(),
  /** The pause that holds this project. One for every project comes first. */
  paused: LandingPauseSchema.nullable(),
  /**
   * Why rules that let changes merge let nothing through yet, or null. They count once the person
   * saves them in the app's window, and only until the controller stops.
   */
  unconfirmed: line.nullable(),
  /** The GitHub repository the remote names now, or null when it names none. */
  repository: GitHubRepositorySchema.nullable(),
  /** Why the remote no longer fits the rules, or null. Saving them again takes the remote as it is. */
  remoteMoved: line.nullable(),
  landings: z
    .array(
      z.strictObject({
        landing: LandingSchema,
        events: z.array(LandingEventSchema).max(MAX_LANDING_EVENTS_READ),
      }),
    )
    .max(MAX_LANDINGS_READ),
});
export type LandingRead = z.infer<typeof LandingReadSchema>;

export const SetLandingPolicyPayloadSchema = z.strictObject({
  projectId: id('prj'),
  policy: LandingPolicySchema,
  /** Needed for a level that merges or deploys. */
  confirm: z.literal('explicit').optional(),
});
/** Starts a landing by hand, or starts a held or stopped one again. */
export const StartLandingPayloadSchema = z.strictObject({ taskId: id('tsk') });
/** Stops a thread's landing, and keeps the thread out until the person starts one. */
export const StopLandingPayloadSchema = z.strictObject({ taskId: id('tsk') });
/** Null names every project. */
export const PauseLandingPayloadSchema = z.strictObject({ projectId: id('prj').nullable() });
export const ResumeLandingPayloadSchema = z.strictObject({ projectId: id('prj').nullable() });
/** Pushes a branch that reverts the merge and opens a pull request for it. It merges nothing. */
export const UndoLandingPayloadSchema = z.strictObject({
  landingId: LandingIdSchema,
  confirm: z.literal('explicit'),
});
