import type { ChatFamily, WorkspaceState } from '@crewkite/contracts';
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

function windowName(row: RailFamily) {
  const named = row.bars.find((bar) => bar.text.toLowerCase().includes('hour'))
    ? '5-hour window'
    : row.bars.find((bar) => bar.text.toLowerCase().includes('week'))
      ? 'weekly window'
      : 'allowance';
  return named;
}

/** The sentence a line, half or tile speaks on hover, focus and to assistive tech. */
export function railDetail(row: RailFamily, model: string | null) {
  const name = familyName(row.family);
  if (!railConnected(row)) return `${name}. Not connected.`;
  if (row.family === 'local') return `${name}. No limits. ${model ?? 'Model not chosen'}.`;
  if (row.unreported) return `${name}. Usage not reported.`;
  const left = tightest(row);
  if (left === 0)
    return `${name}. Nothing left. Resets in ${row.resetsIn === null ? 'an unknown time' : formatSpan(row.resetsIn)}. ${windowName(row)}.`;
  const percent = left === null ? 'usage unknown' : `${Math.floor(left)}% left`;
  const reset =
    row.resetsIn === null ? 'reset time unknown' : `resets in ${formatSpan(row.resetsIn)}`;
  return `${name}. ${percent}. ${reset}. ${windowName(row)}.`;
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
    const detail = railDetail(row, localModel);
    return (
      <button
        key={row.family}
        type="button"
        className="rail-line"
        aria-label={detail}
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
              {row.unreported || left === null
                ? '-'
                : limited
                  ? resetLabel(row.resetsIn)
                  : `${Math.floor(left)}%`}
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
              <FamilyMark family={family} />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
