import type { ChatFamily, WorkspaceState } from '@crewkite/contracts';
import { Clock } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { connectInPlace, RAIL_TOAST_MS, railConnectLine } from '../local-setup-flow.ts';
import { familyModel, onFamilyDefaults } from '../settings/preferences.ts';
import { useCatalog, useClock } from '../settings/use-catalog.ts';
import { formatSpan } from '../usage-gauges.tsx';
import { type RailFamily, railConnected, railFamilies } from '../usage-presentation.ts';
import type { ThreadSource } from './commands.ts';
import { FamilyMark } from './family-mark.tsx';

const GOAL: readonly ChatFamily[] = ['google', 'xai', 'openai', 'anthropic', 'local'];

function tightest(row: RailFamily): number | null {
  const values = row.bars.flatMap((bar) => (bar.percent === null ? [] : [bar.percent]));
  return values.length === 0 ? null : Math.min(...values);
}

function resetLabel(ms: number | null) {
  if (ms === null) return '0h';
  return formatSpan(ms, true).replace(/ /g, '');
}

const SEP = ' \u00b7 ';

/** The provider's own window name, as the usage record labels it. */
export function windowPhrase(label: string) {
  const lower = label.trim().toLowerCase();
  if (lower === 'five-hour') return '5-hour window';
  return lower.endsWith('window') ? lower : `${lower} window`;
}

/** The sentence a line, half or tile speaks on hover, focus and to assistive tech. */
export function railDetail(row: RailFamily, model: string | null, windowLabel: string | null) {
  const name = familyName(row.family);
  if (!railConnected(row)) return `${name}${SEP}not connected`;
  if (row.family === 'local') return [name, 'no limits', model ?? 'model not chosen'].join(SEP);
  if (row.unreported) return [name, 'usage not reported'].join(SEP);
  const left = tightest(row);
  const reset =
    row.resetsIn === null ? 'reset time unknown' : `resets in ${formatSpan(row.resetsIn)}`;
  const window = windowLabel ? windowPhrase(windowLabel) : null;
  if (left === 0) return [name, 'nothing left', reset, window].filter(Boolean).join(SEP);
  const percent = left === null ? 'usage unknown' : `${Math.floor(left)}% left`;
  return [name, percent, reset, window].filter(Boolean).join(SEP);
}

function placeTip(button: HTMLElement) {
  const tip = button.querySelector<HTMLElement>('.rail-tip');
  if (!tip) return;
  const gap =
    Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--space-4')) ||
    8;
  const box = button.getBoundingClientRect();
  const tipBox = tip.getBoundingClientRect();
  const margin = gap;
  let top = box.top - tipBox.height - gap;
  if (top < margin) top = box.bottom + gap;
  let left = box.left;
  if (left + tipBox.width > window.innerWidth - margin)
    left = window.innerWidth - margin - tipBox.width;
  if (left < margin) left = margin;
  if (top + tipBox.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - margin - tipBox.height);
  }
  tip.style.top = `${top}px`;
  tip.style.left = `${left}px`;
}

/**
 * The provider rail. One short line per connected provider, in GOAL order, and a single Connect
 * line for the rest. Google and Grok share one line and split it when both are connected.
 */
export function RailUsage({
  source,
  header,
  onOpenSettings,
  refresh,
}: {
  source: ThreadSource | undefined;
  header: WorkspaceState;
  onOpenSettings?: (family: ChatFamily) => void;
  refresh?: () => Promise<WorkspaceState>;
}) {
  const { catalog } = useCatalog(source, header);
  const now = useClock(null, 30_000);
  const [, refreshClock] = useState(0);
  useEffect(() => onFamilyDefaults(() => refreshClock((count) => count + 1)), []);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  const say = (text: string) => {
    window.clearTimeout(toastTimer.current);
    setToast(text);
    toastTimer.current = window.setTimeout(() => setToast(null), RAIL_TOAST_MS);
  };
  const [connecting, setConnecting] = useState(false);
  const attempt = useRef(0);
  const rows = railFamilies(catalog, now, {
    modelFor: (entry) => familyModel(entry),
    hardware: header.localHardware,
    localSetup: header.localSetup,
  });
  if (rows.length === 0) return null;
  const byFamily = new Map(rows.map((row) => [row.family, row]));
  const localEntry = catalog?.families.find((entry) => entry.family === 'local');
  const localModel = localEntry ? familyModel(localEntry) : null;
  const settings = (family: ChatFamily) => onOpenSettings?.(family);
  async function connectLocal() {
    const setup = header.localSetup;
    if (connecting) return;
    if (!source || !refresh || !setup) return settings('local');
    attempt.current += 1;
    const mine = attempt.current;
    setConnecting(true);
    window.clearTimeout(toastTimer.current);
    setToast(null);
    try {
      const result = await connectInPlace({
        setup,
        command: source.command,
        read: async () => (await refresh()).localSetup,
        wait: () => new Promise((resolve) => window.setTimeout(resolve, 1000)),
        active: () => attempt.current === mine,
      });
      if (result.kind === 'stopped') return;
      if (result.kind === 'settings') settings('local');
      else say(railConnectLine(result));
    } catch {
      say(railConnectLine(null));
    } finally {
      setConnecting(false);
    }
  }
  const connect = (family: ChatFamily) =>
    family === 'local' ? void connectLocal() : settings(family);
  const connected = (family: ChatFamily) => {
    const row = byFamily.get(family);
    return row ? railConnected(row) : false;
  };
  const google = byFamily.get('google');
  const grok = byFamily.get('xai');
  const split = connected('google') && connected('xai');
  const lines: ChatFamily[] = [];
  if (connected('google') || connected('xai')) lines.push('google');
  for (const family of ['openai', 'anthropic', 'local'] as const) {
    if (connected(family)) lines.push(family);
  }
  const waiting = GOAL.filter((family) => byFamily.has(family) && !connected(family));

  const cell = (row: RailFamily) => {
    const left = tightest(row);
    const limited = left === 0;
    const entry = catalog?.families.find((item) => item.family === row.family);
    const windows = entry?.remaining.filter((window) => window.percent !== null) ?? [];
    const shown =
      windows.find((window) => window.percent === left) ??
      windows.reduce<(typeof windows)[number] | null>(
        (best, window) =>
          best === null || (window.percent ?? 100) < (best.percent ?? 100) ? window : best,
        null,
      );
    const detail = railDetail(row, localModel, shown?.label ?? null);
    return (
      <button
        key={row.family}
        type="button"
        className="rail-line"
        aria-label={detail}
        onMouseEnter={(event) => placeTip(event.currentTarget)}
        onFocus={(event) => placeTip(event.currentTarget)}
        onClick={() => settings(row.family)}
      >
        <span className="rail-tip" aria-hidden="true">
          {detail}
        </span>
        <FamilyMark family={row.family} />
        {row.family === 'local' ? (
          <span className="rail-local">
            <span aria-hidden="true">∞</span>
            <span className="rail-model">{localModel ?? 'Local'}</span>
          </span>
        ) : (
          <>
            {row.unreported || left === null ? (
              <span className="rail-gap" />
            ) : (
              <span className="rail-bar" aria-hidden="true">
                <span
                  className={`family-${row.family}`}
                  style={{ width: limited ? '0%' : `${left}%` }}
                />
              </span>
            )}
            <span className={limited ? 'rail-percent is-limit' : 'rail-percent'}>
              {row.unreported || left === null ? (
                '-'
              ) : limited ? (
                <>
                  <Clock size={11} aria-hidden="true" />
                  {resetLabel(row.resetsIn)}
                </>
              ) : (
                `${Math.floor(left)}%`
              )}
            </span>
          </>
        )}
      </button>
    );
  };

  return (
    <section className="rail-usage" aria-label="Provider allowance">
      <div className="rail-toast" role="status" aria-live="polite" hidden={!toast}>
        {toast}
      </div>
      {lines.map((family) => {
        if (family === 'google' && split && google && grok) {
          return (
            <div key="g-split" className="rail-split">
              {cell(google)}
              <span className="rail-split-gap" />
              {cell(grok)}
            </div>
          );
        }
        const row =
          family === 'google' ? (connected('google') ? google : grok) : byFamily.get(family);
        return row ? cell(row) : null;
      })}
      {waiting.length > 0 && (
        <div className="rail-connect">
          <span>Connect</span>
          {waiting.map((family) => (
            <button
              key={family}
              type="button"
              className="rail-connect-tile"
              aria-label={`${familyName(family)}. Not connected.`}
              disabled={family === 'local' && connecting}
              onClick={() => connect(family)}
            >
              <FamilyMark family={family} connect />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
