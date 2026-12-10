import { performance } from 'node:perf_hooks';
import type { ConnectionUsageWindow } from '@crewkite/contracts';
import { windowLabel } from '../../chat/catalog.ts';
import {
  type OpenAiCredits,
  OpenAiDiscovery,
  type OpenAiUsage,
  type OpenAiUsageWindow,
  openAiCreditReading,
} from './discovery.ts';
import { type NativeLaunch, startNativeSession } from './native-discovery.ts';

/**
 * The windows one account's own read reported, in the shape the catalog's windows use. The read
 * just landed, so every window is observed at `readAt`.
 */
export function connectionUsageWindows(
  windows: readonly OpenAiUsageWindow[],
  readAt: string,
): ConnectionUsageWindow[] {
  return [...windows]
    .sort((left, right) => left.windowId.localeCompare(right.windowId))
    .slice(0, 8)
    .map((window) => ({
      windowId: window.windowId,
      label: windowLabel({ ...window, observedAt: readAt }),
      percent: window.remaining?.unit === 'percent' ? window.remaining.value : null,
      resetsAt: window.resetsAt,
      observedAt: readAt,
      ...(window.semantics ? { scope: window.semantics.scope } : {}),
    }));
}

export type ConnectionUsageRead = {
  windows: OpenAiUsageWindow[];
  credits: ReturnType<typeof openAiCreditReading>;
};

/**
 * One home's quota read through the client's app-server: the account check, the rate limits and
 * the model list, all in the home the launch names. A home signed in with an API key fails the
 * account check, so it reads nothing. Null when the read ended before it finished. It sends no
 * prompt.
 */
export async function readHomeUsage(
  launch: NativeLaunch,
  options: Omit<Parameters<typeof startNativeSession>[1], 'timeoutMs'>,
): Promise<ConnectionUsageRead | null> {
  const reports: OpenAiUsage[] = [];
  const now = options.now ?? (() => performance.now());
  const handle = startNativeSession(
    launch,
    { ...options, timeoutMs: 20_000 },
    (remaining) =>
      new OpenAiDiscovery({
        now,
        timeoutMs: remaining,
        readConfiguration: true,
        configurationDirectory: launch.directory,
        onUsage: (usage) => reports.push(usage),
      }),
  );
  const outcome = await handle.result;
  if (!outcome.metadata || reports.length === 0) return null;
  // A read lists every bucket in one report. A later update merges into it.
  const windows = new Map<string, OpenAiUsageWindow>();
  const credits: OpenAiCredits[] = [];
  for (const report of reports) {
    for (const window of report.windows) windows.set(window.windowId, window);
    credits.push(...report.credits);
  }
  return {
    windows: [...windows.values()],
    credits: openAiCreditReading({ complete: true, windows: [...windows.values()], credits }),
  };
}
