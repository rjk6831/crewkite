import {
  type ChatLanding,
  type GitHubRepository,
  LANDING_GATES,
  type Landing,
  type LandingFact,
  type LandingGate,
  type LandingLevel,
  type LandingPolicy,
  LandingPolicySchema,
  type LandingRead,
  type LandingRecordCheck,
  type LandingState,
  landingReaches,
  MERGING_REPAIRS,
  overFixedRules,
  RUNNING_LANDING,
} from '@crewkite/contracts';
import { typedSites } from '../away/model.ts';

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
    says: 'Landing creates a local branch and stops before the push. Reviews and checks can still send data.',
  },
  {
    id: 'pull-request',
    label: 'Open a pull request',
    says: 'The branch is pushed and a pull request opens. A person merges it.',
  },
  {
    id: 'merge',
    label: 'Merge',
    says: 'You approve these rules once. Until you quit CrewKite, changes can merge without another click after the required checks pass. A spot check or a hold waits for you.',
  },
  {
    id: 'deploy',
    label: 'Merge and deploy',
    says: 'The same approval covers deploys. A spot check or a hold waits for you before the merge. After the merge and its checks, CrewKite starts the workflow you name without another click.',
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
export function landingLine(
  landing: Pick<ChatLanding, 'state' | 'level' | 'reason' | 'inLine'>,
): string {
  // One that runs has a reason only once something ended it while a write was out.
  if (landingRuns(landing) && landing.reason) return landing.reason;
  if (landing.inLine && landing.state === 'waiting')
    return 'In line to merge. Another change of this project goes first.';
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

export const FACT_LABELS: Record<LandingFact['name'], string> = {
  request: 'Asked for',
  rules: 'Rules',
  organization: 'Organization',
  yes: 'Your yes',
  base: 'Base',
  models: 'Written by',
  review: 'Review',
  commit: 'Commit',
  checks: 'Checks',
  sandbox: 'Sandbox',
  scanner: 'Scanner',
  hook: 'Hook',
  'pull-request': 'Pull request',
  merge: 'Merge',
  deploy: 'Deploy',
};

const some = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;
/** What a check of the record came to. A record that does not fit names where to look. */
export function recordNote(check: LandingRecordCheck): { text: string; failed: boolean } {
  const { broken, lines, unsigned, pulls } = check;
  if (broken)
    return {
      text: `Something other than CrewKite changed this record. The first line that does not fit belongs to "${broken.title}"${broken.at ? ` and says ${broken.at}` : ''}. ${some(lines, 'line', 'lines')} before it fit.`,
      failed: true,
    };
  const by = (says: (typeof pulls)[number]['says']) => pulls.filter((pull) => pull.says === says);
  const other = by('other');
  if (other.length)
    return {
      text: `The lines fit each other, and ${other.map(({ number }) => `pull request #${number}`).join(', ')} on GitHub names a line this record does not hold. Something other than CrewKite changed the record or that text.`,
      failed: true,
    };
  if (!lines) return { text: 'The record holds no line to check yet.', failed: false };
  return {
    text: [
      `${some(lines, 'line fits', 'lines fit')} together.`,
      by('same').length &&
        `${some(by('same').length, 'pull request on GitHub names a line', 'pull requests on GitHub name lines')} of this record.`,
      by('unread').length &&
        `${some(by('unread').length, 'pull request', 'pull requests')} could not be read.`,
      by('none').length &&
        `${some(by('none').length, 'pull request names', 'pull requests name')} no line.`,
      unsigned && `${some(unsigned, 'older line has', 'older lines have')} no fingerprint.`,
    ]
      .filter(Boolean)
      .join(' '),
    failed: false,
  };
}

export const pausedLine = (read: Pick<LandingRead, 'paused'>): string | null => {
  const { paused } = read;
  if (!paused) return null;
  const where = paused.scope === 'all' ? 'Paused in every project' : 'Paused in this project';
  return paused.by === 'landing' ? `${where} after a problem. ${paused.reason}` : `${where}.`;
};

/** The form as typed. Lists are one entry per line, and numbers are text until they are read. */
export type LandingDraft = Omit<
  LandingPolicy,
  'allow' | 'hold' | 'checks' | 'sites' | 'limits' | 'workflow' | 'hooks' | 'scanner'
> & {
  allow: string;
  hold: string;
  checks: string;
  sites: string;
  workflow: string;
  limits: Record<keyof LandingPolicy['limits'], string>;
  hooks: Record<LandingGate, string>;
  /** Empty for a project that has none. */
  scanner: string;
};
/** What a project with no scanner gives up, said before anything starts. */
export const NO_SCANNER =
  'This project has no scanner. Its changes go as far as a pull request and wait there for you.';
/** When each hook is asked. */
export const GATE_LABELS: Record<LandingGate, string> = {
  push: 'Before a push',
  merge: 'Before a merge',
  deploy: 'Before a deploy',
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
  {
    id: 'spotCheck',
    label: 'Spot check, one in',
    hint: 'One change in this many waits for you, although every gate let it through. 0 for none, 1 for all.',
    min: 0,
    max: 100,
  },
];
/** The most a limit goes to at a level. */
export const mostAt = (level: LandingLevel, { id, max }: (typeof LIMITS)[number]): number =>
  id === 'repairs' && landingReaches(level, 'merge') ? MERGING_REPAIRS : max;
/** How many changes a person reads by chance, in words. */
export const spotCheckWords = (oneIn: number): string =>
  ({ 0: 'none', 1: 'every change' })[oneIn] ?? `one change in ${oneIn}`;

export const draftOf = (policy: LandingPolicy): LandingDraft => ({
  ...policy,
  allow: policy.allow.join('\n'),
  hold: policy.hold.join('\n'),
  checks: policy.checks.join('\n'),
  sites: policy.sites.join('\n'),
  workflow: policy.workflow ?? '',
  hooks: {
    push: policy.hooks.push?.path ?? '',
    merge: policy.hooks.merge?.path ?? '',
    deploy: policy.hooks.deploy?.path ?? '',
  },
  scanner: policy.scanner?.path ?? '',
  limits: Object.fromEntries(
    Object.entries(policy.limits).map(([name, value]) => [name, String(value)]),
  ) as LandingDraft['limits'],
});

/** The draft at another level, with what that level fixes. */
export const atLevel = (draft: LandingDraft, level: LandingLevel): LandingDraft => {
  if (!landingReaches(level, 'merge')) return { ...draft, level };
  const { limits } = draft;
  const repairs = Number(limits.repairs) > MERGING_REPAIRS ? `${MERGING_REPAIRS}` : limits.repairs;
  return { ...draft, level, reviewer: 'other-family', limits: { ...limits, repairs } };
};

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
  hooks: 'A hook is the full path of a program, such as /usr/local/bin/may-merge.',
  scanner: 'The scanner is the full path of a program, such as /usr/local/bin/scan-change.',
};

/** The rules the form holds, or the first thing to correct. */
export function policyOf(draft: LandingDraft): { policy: LandingPolicy } | { problem: string } {
  const limits: Record<string, number> = {};
  for (const limit of LIMITS) {
    const { id, label, min } = limit;
    const max = mostAt(draft.level, limit);
    const typed = draft.limits[id].trim();
    const value = Number(typed);
    if (!/^\d+$/.test(typed) || value < min || value > max)
      return {
        problem: `${label} is a whole number from ${min} to ${max.toLocaleString('en-US')}.`,
      };
    limits[id] = value;
  }
  const listed = typedSites(draft.sites);
  if ('problem' in listed) return listed;
  // The controller reads the file as it saves, so no fingerprint comes from here.
  const hook = (path: string) => (path.trim() ? { path: path.trim(), sha256: null } : null);
  const parsed = LandingPolicySchema.safeParse({
    ...draft,
    remote: draft.remote.trim(),
    base: draft.base.trim(),
    allow: listOf(draft.allow),
    hold: listOf(draft.hold),
    checks: listOf(draft.checks),
    sites: listed.sites,
    workflow: draft.workflow.trim() || null,
    hooks: {
      push: hook(draft.hooks.push),
      merge: hook(draft.hooks.merge),
      deploy: hook(draft.hooks.deploy),
    },
    scanner: hook(draft.scanner),
    limits,
  });
  if (parsed.success) {
    const fixed = overFixedRules(parsed.data);
    return fixed ? { problem: fixed } : { policy: parsed.data };
  }
  const [issue] = parsed.error.issues;
  const field = String(issue?.path[0] ?? 'workflow');
  return { problem: FIELDS[field] ?? 'One of these rules is not valid.' };
}

export const repositoryName = ({ host, owner, name }: GitHubRepository): string =>
  `${host === 'github.com' ? '' : `${host}/`}${owner}/${name}`;

const waits = (rule: LandingPolicy['dependencies']) =>
  ({ hold: 'wait', known: 'may land if GitHub knows no hole', allow: 'may land' })[rule];

/**
 * The rules the person agrees to, in one paragraph beside `confirmation`. Another program can change
 * what the form was filled from, so the question itself names them.
 */
export const rulesLine = ({
  allow,
  hold,
  checks,
  sites,
  reviewer,
  tests,
  dependencies,
  scheduled,
  limits,
  hooks,
  scanner,
}: LandingPolicy) =>
  [
    `May land: ${allow.join(', ') || 'any path'}`,
    `Your paths that wait: ${hold.join(', ') || 'none'}`,
    `Your checks: ${checks.join(', ') || 'only what the thread has'}`,
    `Sites the checks reach: ${sites.join(', ') || 'none'}`,
    `Reviewer: ${reviewer === 'any' ? 'any provider' : 'a provider that wrote none of the change'}`,
    `Changed tests: ${waits(tests)}`,
    `Dependencies: ${waits(dependencies)}`,
    `Scheduled runs: ${scheduled ? 'may land' : 'do not land'}`,
    `Scanner: ${scanner ? scanner.path : 'none'}`,
    `Your hooks: ${LANDING_GATES.flatMap((gate) => (hooks[gate] ? [`${hooks[gate].path} ${GATE_LABELS[gate].toLowerCase()}`] : [])).join(', ') || 'none'}`,
    `At most ${limits.perDay} a day, each up to ${limits.files} files, ${limits.lines.toLocaleString('en-US')} lines, ${limits.repairs} repairs and ${limits.minutes} minutes`,
    `Spot check: ${spotCheckWords(limits.spotCheck)}`,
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
  const { spotCheck } = policy.limits;
  const read =
    spotCheck === 1
      ? '. Each one waits for you first.'
      : spotCheck
        ? `. About ${spotCheckWords(spotCheck)} waits for you first, and no person reads the others.`
        : ', and no person reads them first.';
  const then =
    policy.level === 'deploy' ? ` ${policy.workflow} then runs with whatever it can reach.` : '';
  const mine = [
    policy.scanner ? 'scanner' : null,
    Object.values(policy.hooks).some(Boolean) ? 'hooks' : null,
  ].filter(Boolean);
  const outside = mine.length
    ? ` Your ${mine.join(' and your ')} ${mine.at(-1) === 'hooks' ? 'run' : 'runs'} as you, outside that sandbox.`
    : '';
  const once =
    spotCheck === 1
      ? ''
      : `This one approval covers every merge${policy.level === 'deploy' ? ' and deploy' : ''} inside the rules below, until you quit CrewKite. What the rules hold still waits for you. `;
  return `${once}Changes a model wrote go into ${policy.base} on ${where} with your GitHub account${read}${then} Each change must pass your rules, review and the checks GitHub requires on ${policy.base}. Your own checks run that code in a sandbox. They can read files in /tmp and send data to sites you allow here or in Away. On macOS they can reach local services too. The sandbox hides your home folder and provider sign-ins.${outside}`;
}
