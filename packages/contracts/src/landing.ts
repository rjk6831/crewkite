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
import { SandboxLimitsSchema } from './sandbox.ts';
import { webhookUrl } from './webhook.ts';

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

/** The most patterns the person, or an organization, gives for one rule. */
export const MAX_LANDING_PATHS = 64;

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
  /**
   * One change in this many waits for the person right before its merge, although every gate let it
   * through. 0 for none and 1 for all.
   */
  spotCheck: z.number().int().min(0).max(100).default(0),
});

const remote = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);

/** Where a program of the person is asked: before a push, a merge and a deploy. */
export const LANDING_GATES = ['push', 'merge', 'deploy'] as const;
export type LandingGate = (typeof LANDING_GATES)[number];
/**
 * A program that can stop a landing at a gate. The controller fills in the fingerprint of the file
 * as the rules are saved, and a file with another one stops every landing there.
 */
const hook = z.strictObject({
  path: z
    .string()
    .min(2)
    .max(1000)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: a path with one is refused
    .regex(/^\/[^\u0000-\u001f\u007f]*$/, 'Give the full path of a program.'),
  sha256: hash.nullable(),
});
export type LandingHook = z.infer<typeof hook>;
const signedHook = hook.extend({ sha256: hash });
export const NO_LANDING_HOOKS = Object.freeze({ push: null, merge: null, deploy: null });

/** What a change to the packages meets, tightest first. */
export const LANDING_DEPENDENCIES = ['hold', 'known', 'allow'] as const;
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
    allow: z.array(LandingPathSchema).max(MAX_LANDING_PATHS),
    /** Paths that always wait for the person: up to 64 of their own, and those of an organization. */
    hold: z.array(LandingPathSchema).max(2 * MAX_LANDING_PATHS),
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
    /**
     * Sites the project's checks may reach. While the level is not off they run in the sandbox by
     * day too, because no person has read the code they run.
     */
    sites: SandboxLimitsSchema.shape.sites,
    /** other-family: the review comes from a provider that wrote none of the change. */
    reviewer: z.enum(['other-family', 'any']),
    /** hold: an edit to an existing test waits. allow: only a removed or skipped test does. */
    tests: z.enum(['hold', 'allow']),
    /** known: new packages may land where GitHub's advisories know no hole in them. */
    dependencies: z.enum(LANDING_DEPENDENCIES),
    /** Whether threads a schedule started may land. */
    scheduled: z.boolean(),
    limits: LandingLimitsSchema,
    /** The workflow file a deploy starts, by name under .github/workflows. */
    workflow: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/)
      .nullable(),
    hooks: z
      .strictObject({ push: hook.nullable(), merge: hook.nullable(), deploy: hook.nullable() })
      .default(NO_LANDING_HOOKS),
    /**
     * The project's own scanner for passwords, keys and what else must not go out. It reads the
     * exact files of a change before its push. Null says that the project has none.
     */
    scanner: hook.nullable().default(null),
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
  sites: [],
  reviewer: 'other-family',
  tests: 'hold',
  dependencies: 'hold',
  scheduled: false,
  limits: {
    repairs: 2,
    minutes: 60,
    perDay: 5,
    files: 40,
    lines: 1000,
    usageLeft: 20,
    spotCheck: 0,
  },
  workflow: null,
  hooks: NO_LANDING_HOOKS,
  scanner: null,
});

/**
 * The policy as each release that can save it writes it, this release first. A setting that came
 * later is left out while it holds its default, because that is all an earlier release could mean.
 * What a release saved as a digest, a request or the rules of a landing, is compared with each.
 */
export function landingPolicyForms(policy: LandingPolicy): object[] {
  const {
    limits: { spotCheck, ...limits },
    ...rest
  } = policy;
  if (spotCheck !== 0) return [policy];
  const unchecked = { ...rest, limits };
  const { hooks, scanner, ...before } = unchecked;
  const plain = scanner === null && LANDING_GATES.every((gate) => hooks[gate] === null);
  return [policy, unchecked, ...(plain ? [before] : [])];
}

/** The most repairs one change gets where changes merge by themselves. */
export const MERGING_REPAIRS = 2;

/**
 * The rules that hold whatever was saved. Where changes merge by themselves, a scanner reads each
 * one, a provider that wrote none of the change reviews it, and two repairs are the most. Without a
 * scanner a change goes as far as a pull request. Lower levels keep their choices.
 */
export function underFixedRules(policy: LandingPolicy): LandingPolicy {
  if (!landingReaches(policy.level, 'merge')) return policy;
  if (!policy.scanner) return { ...policy, level: 'pull-request' };
  const { limits } = policy;
  return {
    ...policy,
    reviewer: 'other-family',
    limits: { ...limits, repairs: Math.min(limits.repairs, MERGING_REPAIRS) },
  };
}

/** Why these rules are looser than the ones above, or null. */
export function overFixedRules(policy: LandingPolicy): string | null {
  const kept = underFixedRules(policy);
  if (kept.level !== policy.level)
    return 'Changes merge by themselves only where a scanner reads each one first. Name the scanner of the project, or let the changes wait at a pull request.';
  if (kept.reviewer !== policy.reviewer)
    return 'Where changes merge by themselves, the review comes from a provider that wrote none of the change.';
  if (kept.limits.repairs !== policy.limits.repairs)
    return `Where changes merge by themselves, one change gets ${MERGING_REPAIRS} repairs at most.`;
  return null;
}

/** A repository on GitHub as `acme/shop`, or `acme/*` for all of an owner. Another host goes first. */
export const OrganizationRepositorySchema = z
  .string()
  .regex(
    /^(?:[a-zA-Z0-9][a-zA-Z0-9.-]{0,251}\/)?[a-zA-Z0-9_.-]{1,100}\/(?:\*|[a-zA-Z0-9_.-]{1,100})$/,
  );

/**
 * The rules an organization signed for a computer. Each value is the loosest a person may set
 * there, and a rule that is left out limits nothing. A name this version does not know makes the
 * whole file unreadable, so no rule is passed over in silence.
 */
export const OrganizationRulesSchema = z.strictObject({
  version: z.literal(1),
  /** The name shown beside what it limits. */
  organization: z
    .string()
    .max(80)
    .regex(/^[\p{L}\p{N}](?:[\p{L}\p{N} .,&'()-]*[\p{L}\p{N}.)])?$/u),
  landing: z
    .strictObject({
      level: LandingLevelSchema,
      /** Where a change may leave the computer to. */
      repositories: z.array(OrganizationRepositorySchema).max(64),
      /** Paths that wait for the person, on top of their own. */
      hold: z.array(LandingPathSchema).max(MAX_LANDING_PATHS),
      sites: SandboxLimitsSchema.shape.sites,
      reviewer: z.enum(['other-family', 'any']),
      tests: z.enum(['hold', 'allow']),
      dependencies: z.enum(LANDING_DEPENDENCIES),
      scheduled: z.boolean(),
      /** Whether changes may merge under a night pass. */
      nightPass: z.boolean(),
      limits: LandingLimitsSchema.partial(),
      /** Programs that are asked before the person's own hooks. */
      hooks: z.strictObject({ push: signedHook, merge: signedHook, deploy: signedHook }).partial(),
    })
    .partial(),
  /** Where every line of the landing record goes, on top of the database here. */
  log: z
    .strictObject({
      /** https, or http to a collector on this computer. */
      url: z.string().refine((value) => webhookUrl(value) !== null, 'Give an https address.'),
      /** Whether the lines so far have to be there before a merge. */
      required: z.boolean().default(false),
    })
    .optional(),
});
export type OrganizationRules = z.infer<typeof OrganizationRulesSchema>;

/** What CrewKite found of an organization on this computer. Nothing lands while it has a problem. */
export const OrganizationReadSchema = z.union([
  z.strictObject({ rules: OrganizationRulesSchema, digest: hash, problem: z.null() }),
  z.strictObject({ rules: z.null(), digest: z.null(), problem: line }),
]);
export type OrganizationRead = z.infer<typeof OrganizationReadSchema>;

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
  const read = ({ limits: { spotCheck } }: LandingPolicy) => (spotCheck ? 1 / spotCheck : 0);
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
    keeps(next.sites, now.sites) &&
    (next.reviewer === now.reviewer || next.reviewer === 'other-family') &&
    (next.tests === now.tests || next.tests === 'hold') &&
    LANDING_DEPENDENCIES.indexOf(next.dependencies) <=
      LANDING_DEPENDENCIES.indexOf(now.dependencies) &&
    (!next.scheduled || now.scheduled) &&
    next.limits.repairs <= now.limits.repairs &&
    next.limits.minutes <= now.limits.minutes &&
    next.limits.perDay <= now.limits.perDay &&
    next.limits.files <= now.limits.files &&
    next.limits.lines <= now.limits.lines &&
    next.limits.usageLeft >= now.limits.usageLeft &&
    read(next) >= read(now) &&
    (next.level !== 'deploy' || next.workflow === now.workflow) &&
    // A hook runs as the person, so setting one asks for as much as taking one away.
    LANDING_GATES.every((gate) => {
      const [before, after] = [now.hooks[gate], next.hooks[gate]];
      return before?.path === after?.path && before?.sha256 === after?.sha256;
    }) &&
    next.scanner?.path === now.scanner?.path &&
    next.scanner?.sha256 === now.scanner?.sha256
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

const workflowRun = z.strictObject({
  id: z.string().regex(/^[1-9][0-9]{0,19}$/),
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
  /** `pass` is a night pass that covers work which had finished before the pass was there. */
  startedBy: z.enum(['thread', 'person', 'pass']),
  state: LandingStateSchema,
  /** The part of the work the state is in. A restart goes on only from a part that just reads. */
  step: z.enum(['gate', 'accept', 'push', 'open', 'checks', 'merge', 'after', 'deploy', 'back']),
  startedAt: timestamp,
  updatedAt: timestamp,
  /** When the landing stops waiting. */
  until: timestamp,
  repairs: z.number().int().min(0),
  /**
   * Fixes the change has had, with those of its crew before the landing. A person who starts the
   * landing starts the count again.
   */
  fixes: z.number().int().min(0).default(0),
  /** Times the base moved on and went into the change with nothing in conflict. */
  updates: z.number().int().min(0),
  /**
   * Its place in the project's line to merge: when it got in, and when its turn came. Null before
   * its pull request is open, and for a landing that merges nothing.
   */
  line: z.strictObject({ since: timestamp, turn: timestamp.nullable() }).nullable().default(null),
  branch: branch.nullable(),
  /** The base tip the gates read the change against. A merge needs the base to be there still. */
  onto: objectId.nullable(),
  /** The commit every gate passed on. Nothing else is pushed or merged. */
  commit: objectId.nullable(),
  pr: pullRequest.nullable(),
  mergeCommit: objectId.nullable(),
  /** The deploy run. */
  run: workflowRun.nullable(),
  reason: line.nullable(),
  /**
   * What ends the landing once GitHub has answered what was already sent. A merge that is out
   * cannot be called back, so its landing stays to record it and to watch the base.
   */
  ending: z.strictObject({ state: z.enum(['held', 'stopped']), reason: line }).nullable(),
  findings: z.array(LandingFindingSchema).max(MAX_LANDING_FINDINGS),
  /** The branch and pull request Undo made, or the way back below. */
  undo: z.strictObject({ branch, url: z.string().max(500).nullable() }).nullable(),
  /**
   * CrewKite takes a merge of its own back, after it broke the base in a night whose pass allows
   * it. Null for every other landing.
   */
  back: z
    .strictObject({
      /** The time away that allowed this rollback. A restart needs the same pass back. */
      since: timestamp.optional(),
      /** What broke. */
      why: line,
      /** The base tip the commit below was made on. Null until it is made. */
      onto: objectId.nullable(),
      commit: objectId.nullable(),
      pr: pullRequest.nullable(),
      mergeCommit: objectId.nullable(),
      /** The deploy of the base as it was before, after a deploy that failed. */
      run: workflowRun.nullable(),
    })
    .nullable()
    .default(null),
  /**
   * `failed` when the change did not pass and its repairs were used up, in a landing that started
   * by itself. `stop` when that one was the last of three in a row, which paused the project.
   */
  streak: z.enum(['failed', 'stop']).nullable().default(null),
  /** The files the change holds, so that other work on them waits. Null when none are known. */
  files: z.array(z.string().min(1).max(4096)).nullable().default(null),
  /** What the landing waits for before its gates, as one line. Null when nothing is in front. */
  behind: line.nullable().default(null),
  /**
   * What the scanner said of one commit and its tree. `not-run` is every answer that is none: a
   * missing or changed program, one that ran out of time and files it could not be given.
   */
  scan: z
    .strictObject({
      commit: objectId,
      tree: objectId,
      result: z.enum(['passed', 'failed', 'not-run']),
    })
    .nullable()
    .default(null),
  /** Every gate let it through, and it was picked to wait for the person before its merge. */
  picked: z.boolean().default(false),
});
export type Landing = z.infer<typeof LandingSchema>;

/** What the record keeps of a change beside the words of a line, in the order it is shown. */
export const LANDING_FACTS = [
  'request',
  'rules',
  'organization',
  'yes',
  'base',
  'models',
  'review',
  'commit',
  'checks',
  'sandbox',
  'scanner',
  'hook',
  'pull-request',
  'merge',
  'deploy',
] as const;
export const LandingFactSchema = z.strictObject({
  name: z.enum(LANDING_FACTS),
  value: z.string().min(1).max(600),
});
export type LandingFact = z.infer<typeof LandingFactSchema>;

/** One line of a landing's record. Lines are only added. */
export const LandingEventSchema = z.strictObject({
  at: timestamp,
  state: LandingStateSchema,
  text: z.string().min(1).max(600),
  facts: z.array(LandingFactSchema).min(1).max(LANDING_FACTS.length).optional(),
  /**
   * The fingerprint of this line, over everything else in it, and of the line before it in the
   * project. Null for the first. Lines from before 1.3.0 have neither.
   */
  hash: hash.optional(),
  previous: hash.nullable().optional(),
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
  /**
   * The rules of an organization on this computer, or null. `policy` keeps to them already. An
   * answer that an earlier release saved has neither this nor `logWaits`, and stays readable.
   */
  organization: OrganizationReadSchema.nullable().default(null),
  /** Why lines of the record have not reached the organization's log yet, or null. */
  logWaits: line.nullable().default(null),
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

export const ReadLandingRecordPayloadSchema = z.strictObject({ projectId: id('prj') });
/** The most pull requests one check of the record reads, those of the newest landings. */
export const MAX_RECORD_PULLS = 10;
/** Whether a project's record still is what CrewKite wrote. */
export const LandingRecordCheckSchema = z.strictObject({
  projectId: id('prj'),
  /** The lines that have a fingerprint, and the older ones that have none. */
  lines: z.number().int().min(0),
  unsigned: z.number().int().min(0),
  newest: hash.nullable(),
  /** The first line that does not fit the one before it, or whose words are not what was written. */
  broken: z
    .strictObject({
      landingId: LandingIdSchema,
      title: z.string().max(200),
      /** Null for a line that no longer reads as one. */
      at: timestamp.nullable(),
    })
    .nullable(),
  /** What the pull requests on GitHub say. Each one names the newest line of its time. */
  pulls: z
    .array(
      z.strictObject({
        landingId: LandingIdSchema,
        number: z.number().int().min(1),
        url: z.string().max(500),
        /** `none` for a pull request that names no line, such as one from before 1.3.0. */
        says: z.enum(['same', 'other', 'none', 'unread']),
      }),
    )
    .max(MAX_RECORD_PULLS),
});
export type LandingRecordCheck = z.infer<typeof LandingRecordCheckSchema>;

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
