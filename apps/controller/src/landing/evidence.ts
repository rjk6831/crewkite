import {
  type AcceptanceAttempt,
  familyName,
  type Landing,
  type LandingFact,
  type LandingHook,
  type LandingPolicy,
  landingReaches,
  type OrganizationRead,
  type PlanRecipeRun,
  repositoryName,
} from '@crewkite/contracts';
import type { LandingFacts, LandingThreads } from '../chat/landing-port.ts';
import { clean } from './gate.ts';
import { policyDigest } from './records.ts';
import { count } from './words.ts';

// What the record keeps of a change beside its words (Proposed ADR 0096): who asked, under which
// rules, which models wrote and reviewed it, what ran on which commit and what let it merge. Each
// value comes from the controller's own records or from an answer of GitHub.

const facts = (values: Partial<Record<LandingFact['name'], string | null>>): LandingFact[] =>
  (Object.entries(values) as [LandingFact['name'], string | null][]).flatMap(([name, value]) =>
    value ? [{ name, value: clean(value, 600) }] : [],
  );

/** What the thread was asked for, and the rules and the yes the landing starts under. */
export const startFacts = (
  { policy, onto, commit }: Landing,
  asked: ReturnType<LandingThreads['landingAsked']>,
  run: PlanRecipeRun | undefined,
  yes: string | null,
  organization: OrganizationRead | null,
): LandingFact[] =>
  facts({
    request: `${run ? `The loop ${run.recipeId} at version ${run.versionHash}, ` : ''}${run?.issue ? `issue ${run.issue.number} of ${repositoryName(run.issue.repository)} that ${run.issue.by} labelled at ${run.issue.labeledAt}, ` : ''}${count(asked.messages, 'message')} with the fingerprint ${asked.digest}`,
    rules: `${policy.level}, fingerprint ${policyDigest(policy)}`,
    organization:
      organization?.rules &&
      `${organization.rules.organization}, fingerprint ${organization.digest}`,
    yes,
    base: onto,
    commit,
  });

/** The base the change was read against, who wrote it and who read it. */
export function gateFacts(
  onto: string,
  writers: LandingFacts['writers'],
  review: LandingFacts['review'],
): LandingFact[] {
  const turns = new Map<string, number>();
  for (const { family, model, role } of writers) {
    const who = `${familyName[family]} ${model} as ${role}`;
    turns.set(who, (turns.get(who) ?? 0) + 1);
  }
  return facts({
    base: onto,
    models: [...turns].map(([who, times]) => `${who}, ${count(times, 'turn')}`).join('. '),
    review: review
      ? `${familyName[review.family]} ${review.model} left nothing open in ${review.turnId}`
      : 'The review of the same change before the base moved',
  });
}

/** The commit the checks passed on, and what held them. */
export const checkedFacts = (
  { commit, requiredChecks }: AcceptanceAttempt,
  { sites }: LandingPolicy,
): LandingFact[] =>
  facts({
    commit,
    checks: requiredChecks.map(({ label, status }) => `${label} ${status}`).join(', '),
    sandbox: `They ran in CrewKite's sandbox, which reached ${sites.length ? sites.join(', ') : 'no site'}`,
  });

export const hookFacts = ({ path, sha256 }: LandingHook): LandingFact[] =>
  facts({ hook: `${path}, fingerprint ${sha256}` });
export const scanFacts = (
  { path, sha256 }: LandingHook,
  { commit, tree, result }: NonNullable<Landing['scan']>,
): LandingFact[] =>
  facts({
    commit,
    scanner: `${{ passed: 'Passed', failed: 'Failed', 'not-run': 'Did not run' }[result]} on the files of tree ${tree}. ${path}, fingerprint ${sha256}`,
  });
export const mergeFacts = (merge: string, yes: string | null): LandingFact[] =>
  facts({ merge, yes });
export const pullFacts = (url: string): LandingFact[] => facts({ 'pull-request': url });
export const deployFacts = (url: string): LandingFact[] => facts({ deploy: url });

/** What let changes merge at that moment. A level that merges nothing needs no yes. */
export function yesWords(
  policy: LandingPolicy,
  confirmed: boolean,
  passUntil: string | null,
): string | null {
  if (!landingReaches(policy.level, 'merge')) return null;
  if (confirmed) return 'You confirmed the rules in the CrewKite window';
  return passUntil ? `The night pass, open until ${passUntil}` : null;
}
