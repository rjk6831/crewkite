import type { ChatPlanSliceRecord, ChatThread, PlanRecipeRun } from '@crewkite/contracts';
import { listChanges, STAMP_LISTING_MS } from '../chat/changes.ts';
import { commandWords, enabledChecks } from '../chat/checks.ts';
import { treeDigest } from '../chat/plan-lanes.ts';
import type { PlanChecks } from '../chat/plan-runner.ts';

type Feature = NonNullable<PlanRecipeRun['feature']>;

export function featureCommands(feature: Feature, thread: ChatThread) {
  const on = enabledChecks(thread);
  const checks = feature.checks.map((command) =>
    on.find((check) => check.command === commandWords(command)?.join(' ')),
  );
  if (checks.some((check) => !check) || new Set(checks).size !== checks.length) return null;
  return checks.flatMap((check) => (check ? [check] : []));
}

/** A passing lane check alone says nothing about the final merged bytes. */
export function verifiedFeature(
  feature: Feature,
  result: PlanChecks | null,
  thread: ChatThread,
  record: ChatPlanSliceRecord | undefined,
  copy: { project: string; directory: string; base: string } | null,
): { receipt: NonNullable<Feature['verified']>; changedFiles: number } | null {
  if (!copy || !record?.merged?.paths.length || result?.outcome !== 'passed') return null;
  const checks = featureCommands(feature, thread);
  if (!checks?.length) return null;
  try {
    const { project, directory, base } = copy;
    if (thread.flightMode === 'manual' || base !== record.base.commit) return null;
    const began = performance.now();
    const late = () => performance.now() - began > STAMP_LISTING_MS;
    const listing = listChanges(project, directory, base, late);
    const tree = treeDigest(listing.candidates);
    if (late() || !listing.files || tree !== record.base.tree) return null;
    const paths = new Set(listing.entries.map((entry) => entry.path));
    if (!record.merged.paths.some((path) => paths.has(path))) return null;
    const runs: string[] = [];
    for (const check of checks) {
      const run = result.runs.findLast((entry) => entry.checkId === check.id);
      if (
        run?.trigger !== 'combined' ||
        run.slice !== record.sliceId ||
        run.status !== 'passed' ||
        run.copy?.base !== base ||
        run.copy.tree !== tree
      )
        return null;
      runs.push(run.id);
    }
    return { receipt: { base, tree, runs }, changedFiles: listing.files };
  } catch {
    return null;
  }
}
