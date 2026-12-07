import type { ChatFamily, WorkspaceState } from '@crewkite/contracts';
import { useEffect, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { connectInPlace, RAIL_TOAST_MS, railConnectLine } from '../local-setup-flow.ts';
import { familyModel, onFamilyDefaults } from '../settings/preferences.ts';
import { useCatalog, useConnections } from '../settings/use-catalog.ts';
import { formatSpan } from '../usage-gauges.tsx';
import { groupRailRows, railConnections, railFamilies } from '../usage-presentation.ts';
import type { ThreadSource } from './commands.ts';
import { FamilyMark } from './family-mark.tsx';

/**
 * One row per family the composer can use, plus a family whose usage reads before Connect. A
 * family with a five-hour and a weekly window gets a bar for each, and the reset line follows the
 * tightest. The rows come from the catalog the composer uses, so the rail and the picker agree.
 */
export function RailUsage({
  source,
  header,
  onOpenSettings,
  refresh,
}: {
  source: ThreadSource | undefined;
  header: WorkspaceState;
  /** Opens the Settings page on the family's card. */
  onOpenSettings?: (family: ChatFamily) => void;
  /** Reads the workspace again and returns it, so Connect can follow the Local setup. */
  refresh?: () => Promise<WorkspaceState>;
}) {
  const { catalog } = useCatalog(source, header);
  const connections = useConnections(source, header);
  const [now, setNow] = useState(Date.now);
  // A default model picked in Settings changes which windows count, so the rows redraw at once.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    const stop = onFamilyDefaults(() => setNow(Date.now()));
    return () => {
      window.clearInterval(timer);
      stop();
    };
  }, []);
  // A Local connect from the rail says how it went in a short toast over the rail, never in a
  // row, so the rail keeps its height. The detail stays on the Local card in Settings.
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
  const settings = (family: ChatFamily) => onOpenSettings?.(family);
  // Local connects here with the saved endpoint and auth mode. Settings opens only when no endpoint
  // is saved, or when the input operation is owned, which is the token window being up. While the
  // loopback probe holds the operation in intent, the rail stays where it is and says Connecting.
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
  return (
    <section className="rail-usage" aria-label="Provider allowance">
      <div className="rail-toast" role="status" aria-live="polite" hidden={!toast}>
        {toast}
      </div>
      {groupRailRows(rows).map((group) => {
        const half = group.kind === 'pair';
        const cells = half ? group.rows : [group.row];
        const drawn = cells.map((row) => (
          <div
            key={row.family}
            className={
              row.unavailable
                ? 'rail-usage-row is-unavailable'
                : row.needsConnect
                  ? 'rail-usage-row is-waiting'
                  : half
                    ? 'rail-usage-row is-half'
                    : 'rail-usage-row'
            }
            // A native title shows late and never on keyboard focus. The detail card shows on both.
            tabIndex={row.detail ? 0 : undefined}
          >
            {row.detail && (
              <span className="rail-usage-detail" aria-hidden="true">
                {row.detail}
              </span>
            )}
            <span className="rail-usage-label" title={familyName(row.family)}>
              <FamilyMark family={row.family} />
              {familyName(row.family)}
              {row.detail && <span className="th-sr">. {row.detail}</span>}
            </span>
            {row.unavailable ? (
              <span className="rail-usage-meter">
                <span className="rail-usage-bar" aria-hidden="true" />
                <span className="rail-usage-value is-unknown">Not on Linux</span>
              </span>
            ) : row.unreported ? (
              <span className="rail-usage-meter">
                <span className="rail-usage-value is-unknown" title="Usage not reported">
                  Usage not reported
                </span>
              </span>
            ) : row.unlimited ? (
              <span className="rail-usage-meter">
                <span className="rail-usage-unlimited" aria-hidden="true">
                  <span>∞</span>
                </span>
                {/* Local's Connect sits where "No limits" goes, so the row keeps one height before
                  and after it connects and the rail never moves. */}
                {row.family === 'local' && row.needsConnect && onOpenSettings ? (
                  <button
                    type="button"
                    className="rail-usage-connect rail-usage-value"
                    disabled={connecting}
                    onClick={() => connect('local')}
                  >
                    {connecting ? 'Connecting…' : 'Connect'}
                  </button>
                ) : (
                  <span className="rail-usage-value">No limits</span>
                )}
              </span>
            ) : (
              row.bars.map((bar) => (
                <span key={bar.text} className="rail-usage-meter">
                  <span className="rail-usage-bar" aria-hidden="true">
                    <span
                      className={`family-${row.family}`}
                      style={{ width: `${bar.percent ?? 0}%` }}
                    />
                  </span>
                  <span
                    className={
                      bar.percent === null ? 'rail-usage-value is-unknown' : 'rail-usage-value'
                    }
                    title={bar.text}
                  >
                    {half && bar.percent !== null ? `${Math.floor(bar.percent)}%` : bar.text}
                  </span>
                </span>
              ))
            )}
            {!row.unlimited && !row.setUp && row.bars.length > 0 && (
              <span className="rail-usage-reset">
                <span>
                  {row.resetsIn !== null
                    ? `resets in ${formatSpan(row.resetsIn, true)}`
                    : row.resetPassed
                      ? 'reset passed'
                      : 'reset unknown'}
                </span>
                {row.read && <span>{row.read}</span>}
              </span>
            )}
            {/* An API connection's spend sits on its own line under the allowance and never joins
              its percent. */}
            {railConnections(connections, row.family).map((line) => (
              <p key={line.connectionId} className="rail-usage-api">
                <span>{line.label}</span>
                <span>{line.spend}</span>
                {line.attention && <span>{line.attention}</span>}
              </p>
            ))}
            {row.setUp &&
              (onOpenSettings ? (
                <button
                  type="button"
                  className="rail-usage-connect"
                  onClick={() => settings('local')}
                >
                  Set up
                </button>
              ) : (
                <span className="rail-usage-reset">Set up in Settings</span>
              ))}
            {row.needsConnect &&
              !(row.family === 'local' && row.unlimited && onOpenSettings) &&
              (onOpenSettings ? (
                <button
                  type="button"
                  className="rail-usage-connect"
                  disabled={row.family === 'local' && connecting}
                  onClick={() => connect(row.family)}
                >
                  {row.family === 'local' && connecting ? 'Connecting…' : 'Connect'}
                </button>
              ) : (
                <span className="rail-usage-reset">Connect in Settings</span>
              ))}
          </div>
        ));
        return half ? (
          <section
            key="google-xai"
            className="rail-usage-pair"
            aria-label="Google and Grok allowance"
          >
            {drawn}
          </section>
        ) : (
          drawn
        );
      })}
    </section>
  );
}
