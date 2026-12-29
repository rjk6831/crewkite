import { type LandingLevel, landingReaches } from './chat-landing.ts';
import type { GitHubRepository } from './github-effects.ts';
import {
  LANDING_DEPENDENCIES,
  LANDING_GATES,
  type LandingPolicy,
  type OrganizationRules,
} from './landing.ts';

// What the rules of an organization do to the ones a person saved. They only ever take away: the
// result lets nothing through that the person's own rules hold (Proposed ADR 0102).

const lower = (one: LandingLevel, other: LandingLevel): LandingLevel =>
  landingReaches(one, other) ? other : one;

/** Whether a list of sites covers one, which can be a pattern itself. */
const covers = (sites: readonly string[], site: string) =>
  sites.some(
    (entry) => entry === site || (entry.startsWith('*.') && site.endsWith(entry.slice(1))),
  );

const mayReach = (repositories: readonly string[], repository: GitHubRepository | null) =>
  !!repository &&
  repositories.some((entry) => {
    const [name, owner, host = 'github.com'] = entry.toLowerCase().split('/').reverse();
    return (
      host === repository.host.toLowerCase() &&
      owner === repository.owner.toLowerCase() &&
      (name === '*' || name === repository.name.toLowerCase())
    );
  });

/** The person's rules, with every one that is looser than the organization lets it be taken back. */
export function underOrganization(
  policy: LandingPolicy,
  { landing: most }: OrganizationRules,
): LandingPolicy {
  const { limits: own } = policy;
  const limits = most.limits ?? {};
  const atMost = (name: 'repairs' | 'minutes' | 'perDay' | 'files' | 'lines') =>
    Math.min(own[name], limits[name] ?? own[name]);
  const share = limits.spotCheck || own.spotCheck;
  const level = lower(policy.level, most.level ?? policy.level);
  return {
    ...policy,
    level:
      !most.repositories || mayReach(most.repositories, policy.repository)
        ? level
        : lower(level, 'branch'),
    hold: [...new Set([...(most.hold ?? []), ...policy.hold])],
    sites: policy.sites.filter((site) => !most.sites || covers(most.sites, site)),
    reviewer: most.reviewer === 'other-family' ? 'other-family' : policy.reviewer,
    tests: most.tests === 'hold' ? 'hold' : policy.tests,
    dependencies:
      LANDING_DEPENDENCIES[
        Math.min(
          LANDING_DEPENDENCIES.indexOf(policy.dependencies),
          LANDING_DEPENDENCIES.indexOf(most.dependencies ?? 'allow'),
        )
      ] ?? 'hold',
    scheduled: policy.scheduled && most.scheduled !== false,
    limits: {
      repairs: atMost('repairs'),
      minutes: atMost('minutes'),
      perDay: atMost('perDay'),
      files: atMost('files'),
      lines: atMost('lines'),
      usageLeft: Math.max(own.usageLeft, limits.usageLeft ?? 0),
      spotCheck: own.spotCheck ? Math.min(own.spotCheck, share) : share,
    },
  };
}

/** One rule of an organization, in the words the settings, the command line and a refusal use. */
export type OrganizationLine = { id: string; label: string; says: string };

const AS_FAR_AS: Record<LandingLevel, string> = {
  off: 'nothing',
  branch: 'as far as a local branch',
  'pull-request': 'as far as a pull request',
  merge: 'as far as a merge',
  deploy: 'as far as a deploy',
};
const GATE_WORDS = { push: 'Before a push', merge: 'Before a merge', deploy: 'Before a deploy' };

/** Every rule that limits something, in the order of the form. */
export function organizationLines({ landing: most, log }: OrganizationRules): OrganizationLine[] {
  const { limits = {}, hooks = {} } = most;
  const line = (id: string, label: string, says: string | false | undefined) =>
    says ? [{ id, label, says }] : [];
  const number = (id: keyof typeof limits, label: string, words: (value: string) => string) => {
    const value = limits[id];
    return line(id, label, value !== undefined && words(value.toLocaleString('en-US')));
  };
  const upTo = (value: string) => `${value} at most`;
  return [
    ...line('level', 'Changes go', most.level && most.level !== 'deploy' && AS_FAR_AS[most.level]),
    ...line(
      'repositories',
      'Repositories',
      most.repositories && (most.repositories.join(', ') || 'none'),
    ),
    ...line('hold', 'Paths that wait for you', most.hold?.join(', ')),
    ...line('sites', 'Sites the checks reach', most.sites && (most.sites.join(', ') || 'none')),
    ...line(
      'reviewer',
      'Review',
      most.reviewer === 'other-family' && 'by a provider that wrote none of the change',
    ),
    ...line('tests', 'Changed tests', most.tests === 'hold' && 'wait for you'),
    ...line(
      'dependencies',
      'Dependencies',
      (most.dependencies === 'hold' && 'wait for you') ||
        (most.dependencies === 'known' && 'may land if GitHub knows no hole'),
    ),
    ...line('scheduled', 'Scheduled runs', most.scheduled === false && 'do not land'),
    ...line('nightPass', 'Night pass', most.nightPass === false && 'not allowed'),
    ...LANDING_GATES.flatMap((gate) => line(`hook-${gate}`, GATE_WORDS[gate], hooks[gate]?.path)),
    ...number('repairs', 'Repairs', upTo),
    ...number('minutes', 'Minutes', upTo),
    ...number('perDay', 'Merges a day', upTo),
    ...number('files', 'Files', upTo),
    ...number('lines', 'Lines', upTo),
    ...line('usageLeft', 'Usage kept', !!limits.usageLeft && `${limits.usageLeft}% at least`),
    ...line(
      'spotCheck',
      'Spot check',
      !!limits.spotCheck &&
        (limits.spotCheck === 1
          ? 'every change'
          : `one change in ${limits.spotCheck}, or more of them`),
    ),
    ...line(
      'log',
      'The record goes to',
      log &&
        `${new URL(log.url).host}${log.required ? ', and has to be there before a merge' : ''}`,
    ),
  ];
}

/** The rules of the organization that these are looser than. Its own paths need no typing. */
export function overOrganization(
  policy: LandingPolicy,
  rules: OrganizationRules,
): OrganizationLine[] {
  const kept = underOrganization(policy, rules);
  const over = new Set<string>(
    (['sites', 'reviewer', 'tests', 'dependencies', 'scheduled'] as const).filter(
      (name) => String(kept[name]) !== String(policy[name]),
    ),
  );
  for (const name of Object.keys(kept.limits) as (keyof LandingPolicy['limits'])[])
    if (kept.limits[name] !== policy.limits[name]) over.add(name);
  if (kept.level !== policy.level)
    over.add(
      landingReaches(rules.landing.level ?? 'deploy', policy.level) ? 'repositories' : 'level',
    );
  return organizationLines(rules).filter(({ id }) => over.has(id));
}
