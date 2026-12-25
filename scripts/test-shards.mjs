// Seconds each heavy test file took on a hosted runner with three files running at once. Files
// that were not split are measured from the CI logs of one green run on main. The files cut
// out of the old combined, controller and service test files are estimates from those files'
// totals, until a CI run measures them, and so are the landing files. Any other file counts as
// `defaultWeight`. The figures only steer how files are dealt out to shards and which start first,
// so they can drift without breaking a run. A file that grows past its figure shows up as one shard
// finishing late.
// shortcut: a hard-coded table of seconds. Upgrade: write the per-file times from a CI run to a
// file and read them here.
export const defaultWeight = 2;
export const weights = new Map([
  ['apps/controller/src/store/controller-native.test.ts', 245],
  ['apps/controller/src/store/controller-quota.test.ts', 170],
  ['apps/controller/src/store/controller.test.ts', 156],
  ['apps/controller/src/chat/service.test.ts', 150],
  ['apps/controller/src/chat/service-slices.test.ts', 148],
  ['apps/controller/src/store/combined.test.ts', 140],
  ['apps/controller/src/store/combined-quota.test.ts', 134],
  ['packages/client/src/client.test.ts', 113],
  ['apps/controller/src/store/combined-paused.test.ts', 113],
  ['apps/controller/src/store/combined-recovered.test.ts', 92],
  ['apps/controller/src/chat/service-accept.test.ts', 91],
  ['apps/controller/src/landing/service-repairs.test.ts', 90],
  ['apps/controller/src/recipes/tracker.test.ts', 71],
  ['apps/controller/src/landing/service-stops.test.ts', 60],
  ['apps/controller/src/store/combined-checks.test.ts', 59],
  ['apps/controller/src/effects/ledger.test.ts', 45],
  ['apps/controller/src/host/integration-git.test.ts', 37],
  ['apps/controller/src/landing/service.test.ts', 35],
  ['apps/controller/src/landing/service-hostile.test.ts', 35],
  ['apps/controller/src/recipes/scheduler.test.ts', 30],
  ['apps/controller/src/notices/webhook.test.ts', 28],
  ['apps/controller/src/host/source.test.ts', 25],
  ['apps/controller/src/chat/scratch-copy.test.ts', 25],
  ['apps/controller/src/recipes/results.test.ts', 22],
  ['apps/controller/src/chat/usage-stop.test.ts', 21],
  ['apps/controller/src/commands/google-model-refresh.test.ts', 19],
  ['apps/controller/src/providers/google/acp/acp.test.ts', 18],
  ['apps/controller/src/design/screenshots.test.ts', 17],
  ['apps/controller/src/chat/account-routes.test.ts', 17],
  ['apps/controller/src/github/conflicts.test.ts', 16],
  ['apps/controller/src/chat/change-review.test.ts', 15],
  ['apps/controller/src/chat/git.test.ts', 13],
  ['apps/controller/src/recipes/start-rule.test.ts', 13],
  ['apps/controller/src/design/check.test.ts', 13],
  ['apps/controller/src/providers/google/chat.test.ts', 12],
  ['apps/controller/src/commands/explicit-connect.test.ts', 10],
]);

const weightOf = (file) => weights.get(file) ?? defaultWeight;

/** Heaviest first, so the longest files start while the runner still has idle slots. */
export function byWeight(files) {
  return [...files].sort(
    (left, right) => weightOf(right) - weightOf(left) || (left < right ? -1 : 1),
  );
}

/**
 * The files of one shard. Each file, heaviest first, goes to the shard with the least weight so
 * far, so the shards finish close together and every file lands in exactly one of them.
 */
export function shardFiles(files, index, total) {
  const loads = Array.from({ length: total }, () => 0);
  const taken = [];
  for (const file of byWeight(files)) {
    const target = loads.indexOf(Math.min(...loads));
    loads[target] += weightOf(file);
    if (target === index - 1) taken.push(file);
  }
  return taken;
}
