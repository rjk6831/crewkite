import { accountName, type ChatCatalogEntry, windowAppliesTo } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import type { Store } from '../../store/index.ts';

type Reading = Pick<
  ChatCatalogEntry['remaining'][number],
  'windowId' | 'scope' | 'percent' | 'resetsAt' | 'observedAt'
>;

// A turn can report just one window. Keep the other readings from the same account, but
// never let a cached percentage outlive a reset or the reader's five-minute refresh interval.
export function usageNotice(
  store: Store,
  connectionId: string | undefined,
  model: string,
  cached: readonly Reading[],
  updates: readonly Reading[],
  now: number,
) {
  const windows = new Map<string, Reading>();
  for (const w of [...cached, ...updates]) {
    if (!w.observedAt) continue;
    const previous = windows.get(w.windowId)?.observedAt;
    if (previous && Date.parse(previous) > Date.parse(w.observedAt)) continue;
    windows.set(w.windowId, w);
  }
  const eligible = [...windows.values()].filter((w): w is Reading & { percent: number } => {
    if (w.percent === null || !w.observedAt || !windowAppliesTo(w, model)) return false;
    const age = now - Date.parse(w.observedAt);
    return age >= 0 && age <= 300_000 && (!w.resetsAt || Date.parse(w.resetsAt) > now);
  });
  // Any window can recover or gain a reset time, even when a different one is lowest.
  const [lowest] = eligible.sort((a, b) => a.percent - b.percent);
  let notice = null;
  for (const w of eligible) {
    const { windowId, percent, resetsAt } = w;
    const key = `anthropic-allowance:${hashCanonical([connectionId ?? 'primary', windowId])}`;
    const prior = store.receipt(key)?.result;
    const clear = () => store.db.prepare('DELETE FROM receipts WHERE command_key=?').run(key);
    if (percent > 15) {
      if (prior && !prior.next) store.transaction(clear);
      continue;
    }
    const threshold = percent === 0 ? 0 : percent <= 5 ? 5 : 15;
    const samePeriod = prior && (!prior.next || Date.parse(prior.next) > now);
    const show = w === lowest && (!samePeriod || Number(prior.reason) > threshold);
    // A revised reset estimate doesn't start a new period. Keep the first one we get.
    if (!show && !(samePeriod && !prior.next && resetsAt)) continue;
    const reset = resetsAt ?? (samePeriod ? prior.next : undefined);
    const reason = show ? String(threshold) : String(prior?.reason);
    store.transaction(() => {
      if (prior) clear();
      store.saveReceipt(key, hashCanonical([reason, reset ?? null]), 'local-owner', {
        outcome: 'applied',
        reason,
        ...(reset ? { next: reset } : {}),
      });
    });
    if (show) notice = { windowId, percent, reset };
  }
  if (!notice) return null;
  const { windowId, percent, reset } = notice;
  const account = accountName('Anthropic', connectionId ? 2 : 1);
  const label = windowId === 'five-hour' ? '5-hour' : windowId.replaceAll('-', ' ');
  const time =
    reset &&
    new Date(reset).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  return {
    level: percent <= 5 ? ('warning' as const) : ('info' as const),
    message: `${account} has ${percent}% left in the ${label} window.${time ? ` Resets ${time}.` : ''}`,
  };
}
