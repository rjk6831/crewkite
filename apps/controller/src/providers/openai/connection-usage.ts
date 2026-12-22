import { performance } from 'node:perf_hooks';
import type { ChatCredits, ConnectionUsageWindow } from '@crewkite/contracts';
import { windowLabel } from '../../chat/catalog.ts';
import { OpenAiDiscovery, type OpenAiUsageWindow, openAiCreditReading } from './discovery.ts';
import { openAiModelRows } from './model-catalog.ts';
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

/**
 * One client read supplies the models, allowance and credits for the same sign-in. It sends
 * no prompt. An API key in that home fails the account check. An incomplete read returns null.
 * The caller can stop the read through `onHandle`.
 */
export async function readHomeUsage(
  launch: NativeLaunch,
  options: Omit<Parameters<typeof startNativeSession>[1], 'timeoutMs'> & {
    onHandle?: (handle: { stop: () => void; result: Promise<unknown> }) => void;
  },
): Promise<{
  models: ReturnType<typeof openAiModelRows>;
  windows: OpenAiUsageWindow[];
  credits: Omit<ChatCredits, 'observedAt'> | null;
} | null> {
  const { onHandle, ...rest } = options;
  const reports: OpenAiUsageWindow[][] = [];
  // Assigned in the callback, so the declared type keeps it from narrowing to null.
  let credits = null as ReturnType<typeof openAiCreditReading>;
  const now = rest.now ?? (() => performance.now());
  const handle = startNativeSession(
    { ...launch },
    { ...rest, timeoutMs: 20_000 },
    (remaining) =>
      new OpenAiDiscovery({
        now,
        timeoutMs: remaining,
        readConfiguration: true,
        includeHidden: true,
        configurationDirectory: launch.directory,
        onUsage: (usage) => {
          reports.push([...usage.windows]);
          credits = openAiCreditReading(usage) ?? credits;
        },
      }),
  );
  onHandle?.(handle);
  const outcome = await handle.result;
  if (!outcome.metadata || reports.length === 0) return null;
  const windows = new Map<string, OpenAiUsageWindow>();
  for (const report of reports) for (const window of report) windows.set(window.windowId, window);
  // A reached limit's reset is not kept: the catalog lifts it from the zero windows stored with it.
  return {
    models: openAiModelRows(outcome.metadata),
    windows: [...windows.values()],
    credits: credits && {
      state: credits.state,
      balance: credits.balance,
      limitReached: credits.limitReached,
    },
  };
}
