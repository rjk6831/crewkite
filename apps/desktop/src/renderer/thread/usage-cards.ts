import {
  accountName,
  type ChatCatalogEntry,
  type ChatCatalogRead,
  type ConnectionsRead,
  type Snapshot,
  type WorkspaceState,
} from '@crewkite/contracts';
import { useEffect, useState } from 'react';
import { familyName } from '../family-name.ts';
import { isApiConnection, secondAccount } from '../settings/connection-view.ts';
import type { UsageCard, UsageReading } from '../usage-gauges.tsx';
import {
  ANTHROPIC_USAGE_CARD_ID,
  anthropicUsageCard,
  FAMILY_DISPLAY_ORDER,
  localFacts,
  pastReset,
  projectUsagePresentation,
  type UsageGaugeCard,
  type UsageGaugeReading,
  usageCardFamily,
  windowLabel,
  xaiUsageCards,
} from '../usage-presentation.ts';

function usageReading(value: UsageGaugeReading, label = value.label): UsageReading {
  const { reserveNote, ...facts } = value;
  return {
    ...facts,
    label,
    ...(reserveNote === null ? {} : { reserveNote: 'See reserve details', note: reserveNote }),
  };
}

/** A card with three readings or fewer shows them all as dials of one size, side by side. */
const DIAL_LIMIT = 3;

/** The gauge cards the Usage page and the thread inspector both show. */
export function usageCards(
  scopes: readonly UsageGaugeCard[],
  snapshot: Pick<WorkspaceState, 'usageReaders' | 'providerConnections'>,
  nowMs: number,
): UsageCard[] {
  const cards: UsageCard[] = scopes.map((scope) => {
    const primary = [
      ...(scope.primary.weekly ? [usageReading(scope.primary.weekly, 'Weekly')] : []),
      ...(scope.primary.fiveHour ? [usageReading(scope.primary.fiveHour, 'Five-hour')] : []),
    ];
    const featured = scope.featured ? usageReading(scope.featured) : null;
    const auxiliary = scope.satellites
      .filter((reading) => reading !== scope.featured)
      .map((reading) => usageReading(reading));
    const all = [...primary, ...(featured ? [featured] : []), ...auxiliary];
    const even = all.length <= DIAL_LIMIT;
    return {
      id: scope.id,
      title: scope.label,
      tags: scope.fixture ? ['Fixture'] : undefined,
      notice: scope.notice ?? undefined,
      primary: even ? all : primary,
      featured: even ? null : featured,
      auxiliary: even ? [] : auxiliary,
      emptyText: 'No usage observations.',
    };
  });
  // A previous build could save a reading before this workspace connected the client.
  if (snapshot.providerConnections?.connectedOnce.includes('anthropic') !== false) {
    const nativeQuota = anthropicUsageCard(snapshot, nowMs);
    if (nativeQuota) cards.push(nativeQuota);
  }
  return cards;
}

/** Display time for gauges. A preview shows its fixtures at the time they were observed. */
export function useUsageClock(usage: Snapshot['usage'], preview: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (preview) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [preview]);
  return preview
    ? Math.max(0, ...usage.map(({ observation }) => Date.parse(observation.observedAt)))
    : now;
}

// A second subscription has its own windows. The provider reader and its Refresh button
// belong to the first sign-in, even if the second one is the only account on the rail.
function accountCard(
  id: string,
  title: string,
  windows: ChatCatalogEntry['remaining'],
  nowMs: number,
): UsageCard {
  const rows = windows.map((window, index): UsageReading => {
    const { windowId, observedAt, resetsAt, percent, label } = window;
    const period = label === 'weekly' ? 604800 : label === 'five-hour' ? 18000 : undefined;
    return {
      id: `${index}:${windowId}`,
      windowId,
      label: windowLabel(windowId, period),
      observedAt,
      resetsAt,
      remaining:
        percent === null || pastReset(resetsAt, nowMs) ? null : { unit: 'percent', value: percent },
      state: percent === null ? 'unknown' : 'reported',
    };
  });
  return { id, title, primary: rows.slice(0, DIAL_LIMIT), auxiliary: rows.slice(DIAL_LIMIT) };
}

const allReadings = (card: UsageCard) => [
  ...card.primary,
  ...(card.featured ? [card.featured] : []),
  ...(card.auxiliary ?? []),
];
const hasReadings = (card: UsageCard) => allReadings(card).length > 0;

export function inspectorCards(
  header: Pick<
    WorkspaceState,
    | 'routes'
    | 'usage'
    | 'usageReaders'
    | 'providerConnections'
    | 'googleMetadataHolds'
    | 'localHardware'
    | 'localSetup'
  >,
  catalog: ChatCatalogRead | null,
  read: ConnectionsRead | null,
  nowMs: number,
) {
  const scopes = projectUsagePresentation(header, null, nowMs);
  const familyOf = new Map(scopes.map((scope) => [scope.id, scope.family]));
  const primary = usageCards(scopes, header, nowMs);
  const fixtureIds = new Set(scopes.filter((scope) => scope.fixture).map((scope) => scope.id));
  const groups = FAMILY_DISPLAY_ORDER.map((family) => ({
    family,
    cards: [] as UsageCard[],
    apis: read?.connections.filter((row) => row.family === family && isApiConnection(row)) ?? [],
  }));
  for (const { family, cards } of groups) {
    const entry = catalog?.families.find((row) => row.family === family);
    if (family === 'xai') {
      if (entry?.enabled) cards.push(...xaiUsageCards(entry));
      continue;
    }
    if (family === 'local') {
      if (entry?.connected) {
        const hardware = header.localHardware;
        const facts = localFacts(hardware, header.localSetup, entry.lastTurnStats);
        const total = hardware?.totalMemoryBytes;
        const free = hardware?.availableMemoryBytes;
        cards.push({
          id: 'local',
          title: 'Local',
          scope: facts.model ?? entry.defaultModel ?? undefined,
          primary: [],
          emptyText: 'Runs on this computer without a subscription allowance.',
          resources: [
            {
              id: 'memory',
              label: 'Memory',
              value: facts.memory ?? 'Unknown',
              used: total != null && free != null ? total - free : undefined,
              total: total ?? undefined,
            },
            ...(facts.speed ? [{ id: 'speed', label: 'Last turn', value: facts.speed }] : []),
          ],
        });
      }
      continue;
    }
    const second = secondAccount(read, family);
    const name = familyName(family);
    const first = primary.filter((card) => usageCardFamily(card.id, familyOf) === family);
    const native = first.find((card) => card.id === ANTHROPIC_USAGE_CARD_ID);
    const fixtures = first.filter((card) => fixtureIds.has(card.id));
    const routes = first.filter((card) => card !== native && !fixtureIds.has(card.id));
    const live = routes.filter(hasReadings);
    const current = live.length ? live : routes.slice(0, 1);
    // A report can carry paid credits even when it has no allowance windows. An
    // unverified report stays separate from both the route and the catalog fallback.
    const separate = native?.tags?.length && (hasReadings(native) || native.credits?.length);
    if (native && !separate) {
      if (!live.length) current.splice(0, current.length, native);
      else {
        const seen = new Set(live.flatMap(allReadings).map((row) => row.windowId));
        const extra = allReadings(native).filter((row) => !seen.has(row.windowId));
        const base = live[0];
        current[0] = {
          ...base,
          credits: native.credits,
          auxiliary: [...(base.auxiliary ?? []), ...extra],
          notice: [base.notice, native.notice].filter(Boolean).join(' ') || undefined,
        };
      }
    }
    if (
      entry?.connected &&
      !fixtures.length &&
      !current.some(hasReadings) &&
      (entry.remaining.length || !current.length)
    ) {
      const fallback = accountCard(family, name, entry.remaining, nowMs);
      const base = current[0];
      familyOf.set(family, family);
      current[0] = {
        ...base,
        ...fallback,
        notice: base?.notice === 'No usage observations.' ? undefined : base?.notice,
      };
    }
    for (const card of current) {
      cards.push(second ? { ...card, title: accountName(name, 1) } : card);
    }
    if (native && separate) cards.push({ ...native, id: 'anthropic:unverified' });
    cards.push(...fixtures);
    if (!second) continue;
    const usage = read?.usage?.find((value) => value.connectionId === second.connectionId);
    const ready = second.readiness === 'ready';
    const other = accountCard(
      second.connectionId,
      accountName(name, 2),
      ready ? (usage?.windows ?? []) : [],
      nowMs,
    );
    other.scope = second.label;
    if (!ready)
      other.emptyText =
        second.readiness === 'disconnected' ? 'Not connected.' : 'Check sign-in in Settings.';
    cards.push(other);
  }
  return { groups: groups.filter((group) => group.cards.length || group.apis.length), familyOf };
}
