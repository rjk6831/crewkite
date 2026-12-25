import {
  type ChatLanding,
  type GitHubRepository,
  type Landing,
  type LandingLevel,
  type LandingPolicy,
  LandingPolicySchema,
  type LandingRead,
  type LandingState,
  landingReaches,
  RUNNING_LANDING,
} from '@crewkite/contracts';

// The words for landing, and the form's text turned into rules. Settings, the thread and the CLI
// all read them here, so the three say the same thing.

export const LEVELS: readonly { id: LandingLevel; label: string; says: string }[] = [
  {
    id: 'off',
    label: 'Off',
    says: 'Every change waits for you. Accept, push and merge stay your clicks.',
  },
  {
    id: 'branch',
    label: 'Accept to a branch',
    says: 'A change that meets the rules goes to a new local branch. Nothing leaves this computer.',
  },
  {
    id: 'pull-request',
    label: 'Open a pull request',
    says: 'The branch is pushed and a pull request opens. A person merges it.',
  },
  {
    id: 'merge',
    label: 'Merge',
    says: 'The pull request merges once the checks GitHub requires on the base pass. No person reads it first.',
  },
  {
    id: 'deploy',
    label: 'Merge and deploy',
    says: 'After the merge and its checks, CrewKite starts the workflow you name. No person reads it first.',
  },
];
export const levelLabel = (level: LandingLevel): string =>
  LEVELS.find(({ id }) => id === level)?.label ?? level;

const STATES: Record<LandingState, string> = {
  checking: 'Checking',
  repairing: 'Repairing',
  publishing: 'Sending to GitHub',
  waiting: 'Waiting for GitHub',
  landed: 'Landed',
  held: 'Held for you',
  stopped: 'Stopped',
};
export const stateLabel = (state: LandingState): string => STATES[state];
export const landingRuns = (landing: Pick<ChatLanding, 'state'>): boolean =>
  RUNNING_LANDING.includes(landing.state);

/** What the last landing of a thread came to, in one line. */
export function landingLine(landing: Pick<ChatLanding, 'state' | 'level' | 'reason'>): string {
  // One that runs has a reason only once something ended it while a write was out.
  if (landingRuns(landing) && landing.reason) return landing.reason;
  if (landingRuns(landing))
    return `${STATES[landing.state]}. This may go as far as: ${levelLabel(landing.level).toLowerCase()}.`;
  return landing.reason ?? `${STATES[landing.state]}.`;
}

/** One landing in the project's list: where it went, or why it did not. */
export function outcomeLine(landing: Landing): string {
  if (landing.state !== 'landed') return landing.reason ?? STATES[landing.state];
  const { level, base, workflow } = landing.policy;
  if (level === 'deploy') return `Merged into ${base} and ran ${workflow}`;
  if (level === 'merge') return `Merged into ${base}`;
  if (level === 'pull-request') return `Pull request #${landing.pr?.number} is open`;
  return `On ${landing.branch}`;
}
/** Undo reverts a merge. Before one, closing the pull request or deleting the branch does it. */
export const canUndo = (landing: Landing): boolean =>
  landing.mergeCommit !== null && !landing.undo?.url && !landingRuns(landing);

/** What a save came to. Rules can be saved and still let nothing merge. */
export const savedNote = ({ unconfirmed }: Pick<LandingRead, 'unconfirmed'>) =>
  unconfirmed ? { text: unconfirmed, failed: true } : { text: 'Saved.', failed: false };

export const pausedLine = (read: Pick<LandingRead, 'paused'>): string | null => {
  const { paused } = read;
  if (!paused) return null;
  const where = paused.scope === 'all' ? 'Paused in every project' : 'Paused in this project';
  return paused.by === 'landing' ? `${where} after a problem. ${paused.reason}` : `${where}.`;
};

/** The form as typed. Lists are one entry per line, and numbers are text until they are read. */
export type LandingDraft = Omit<
  LandingPolicy,
  'allow' | 'hold' | 'checks' | 'limits' | 'workflow'
> & {
  allow: string;
  hold: string;
  checks: string;
  workflow: string;
  limits: Record<keyof LandingPolicy['limits'], string>;
};
export const LIMITS: readonly {
  id: keyof LandingPolicy['limits'];
  label: string;
  hint: string;
  min: number;
  max: number;
}[] = [
  {
    id: 'repairs',
    label: 'Repairs',
    hint: 'Fixes and extra reviews one landing may start.',
    min: 0,
    max: 5,
  },
  { id: 'minutes', label: 'Minutes', hint: 'How long one landing may take.', min: 5, max: 1440 },
  { id: 'perDay', label: 'Merges a day', hint: 'In this project, by UTC day.', min: 1, max: 50 },
  { id: 'files', label: 'Files', hint: 'The most files one change may touch.', min: 1, max: 500 },
  { id: 'lines', label: 'Lines', hint: 'Added and removed together.', min: 1, max: 20_000 },
  {
    id: 'usageLeft',
    label: 'Usage kept, %',
    hint: 'A repair starts only while its provider has this much left. 0 turns this off.',
    min: 0,
    max: 90,
  },
];

export const draftOf = (policy: LandingPolicy): LandingDraft => ({
  ...policy,
  allow: policy.allow.join('\n'),
  hold: policy.hold.join('\n'),
  checks: policy.checks.join('\n'),
  workflow: policy.workflow ?? '',
  limits: Object.fromEntries(
    Object.entries(policy.limits).map(([name, value]) => [name, String(value)]),
  ) as LandingDraft['limits'],
});

const listOf = (text: string) => [
  ...new Set(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  ),
];
/** Where a rule the schema refused was typed, and what is wrong with it. */
const FIELDS: Record<string, string> = {
  base: 'The base branch is not a branch name CrewKite can use.',
  remote: 'The remote is not a name git uses.',
  allow: 'A path that may land is not a path inside the project.',
  hold: 'A path that stays held is not a path inside the project.',
  checks: 'A check is one command with plain words and no shell syntax.',
  workflow: 'Name a workflow file, such as release.yml.',
};

/** The rules the form holds, or the first thing to correct. */
export function policyOf(draft: LandingDraft): { policy: LandingPolicy } | { problem: string } {
  const limits: Record<string, number> = {};
  for (const { id, label, min, max } of LIMITS) {
    const typed = draft.limits[id].trim();
    const value = Number(typed);
    if (!/^\d+$/.test(typed) || value < min || value > max)
      return {
        problem: `${label} is a whole number from ${min} to ${max.toLocaleString('en-US')}.`,
      };
    limits[id] = value;
  }
  const parsed = LandingPolicySchema.safeParse({
    ...draft,
    remote: draft.remote.trim(),
    base: draft.base.trim(),
    allow: listOf(draft.allow),
    hold: listOf(draft.hold),
    checks: listOf(draft.checks),
    workflow: draft.workflow.trim() || null,
    limits,
  });
  if (parsed.success) return { policy: parsed.data };
  const [issue] = parsed.error.issues;
  const field = String(issue?.path[0] ?? 'workflow');
  return { problem: FIELDS[field] ?? 'One of these rules is not valid.' };
}

export const repositoryName = ({ host, owner, name }: GitHubRepository): string =>
  `${host === 'github.com' ? '' : `${host}/`}${owner}/${name}`;

const waits = (rule: 'hold' | 'allow') => (rule === 'hold' ? 'wait' : 'may land');

/**
 * The rules the person agrees to, in one paragraph beside `confirmation`. Another program can change
 * what the form was filled from, so the question itself names them.
 */
export const rulesLine = ({
  allow,
  hold,
  checks,
  reviewer,
  tests,
  dependencies,
  scheduled,
  limits,
}: LandingPolicy) =>
  [
    `May land: ${allow.join(', ') || 'any path'}`,
    `Your paths that wait: ${hold.join(', ') || 'none'}`,
    `Your checks: ${checks.join(', ') || 'only what the thread has'}`,
    `Reviewer: ${reviewer === 'any' ? 'any provider' : 'a provider that wrote none of the change'}`,
    `Changed tests: ${waits(tests)}`,
    `Dependencies: ${waits(dependencies)}`,
    `Scheduled runs: ${scheduled ? 'may land' : 'do not land'}`,
    `At most ${limits.perDay} a day, each up to ${limits.files} files, ${limits.lines.toLocaleString('en-US')} lines, ${limits.repairs} repairs and ${limits.minutes} minutes`,
    `Usage kept: ${limits.usageLeft}%.`,
  ].join('. ');

/**
 * What the person agrees to by saving a level that merges. Null for one that does not. The policy
 * carries the repository its remote names now, which the controller then holds the save to.
 */
export function confirmation(policy: LandingPolicy): string | null {
  if (!landingReaches(policy.level, 'merge')) return null;
  const { repository } = policy;
  const where = repository ? repositoryName(repository) : policy.remote;
  const then =
    policy.level === 'deploy' ? ` ${policy.workflow} then runs with whatever it can reach.` : '';
  return `Changes a model wrote go into ${policy.base} on ${where} with your GitHub account, and no person reads them first.${then} The checks GitHub requires on ${policy.base} are what stands in between. Your own checks run that code as you, with your files and sign-ins in reach.`;
}
