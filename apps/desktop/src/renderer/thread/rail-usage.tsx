import type { ChatFamily, WorkspaceState } from '@crewkite/contracts';
import { ChevronDown, Clock, Minus, Plus } from 'lucide-react';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { familyName } from '../components.tsx';
import {
  connectInPlace,
  observeOpenConnection,
  RAIL_TOAST_MS,
  REOBSERVE_MS,
  railConnectLine,
} from '../local-setup-flow.ts';
import { familyModel, onFamilyDefaults } from '../settings/preferences.ts';
import { useCatalog, useClock, useConnections } from '../settings/use-catalog.ts';
import {
  formatSpan,
  type RailCell,
  type RailFamily,
  railConnect,
  railDetail,
  railFamilies,
  railGroups,
  tightest,
} from '../usage-presentation.ts';
import type { ThreadSource } from './commands.ts';
import { FamilyMark } from './family-mark.tsx';

function resetLabel(ms: number | null) {
  if (ms === null) return '0h';
  return formatSpan(ms, true).replace(/ /g, '');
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

/** Choose the longest figure that fits. The tooltip and accessible name keep the full reading. */
function RailFigure({ forms, className }: { forms: readonly string[]; className: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const key = forms.join('\n');
  const [fit, setFit] = useState({ key, at: 0 });
  const at = fit.key === key ? fit.at : 0;
  useLayoutEffect(() => {
    const node = ref.current;
    if (node && at < forms.length - 1 && node.scrollWidth > node.clientWidth)
      setFit({ key, at: at + 1 });
  });
  useEffect(() => {
    const line = ref.current?.closest('.rail-line');
    if (!line) return;
    const observer = new ResizeObserver(() => setFit({ key, at: 0 }));
    observer.observe(line);
    return () => observer.disconnect();
  }, [key]);
  return (
    <span ref={ref} className={className}>
      {forms[at]}
    </span>
  );
}

/**
 * Reads the loaded model again when the window gets focus and when a Local turn ends, since the
 * person loads and ejects models in another app. At most one read in 15 seconds, as in the picker.
 */
function useLocalReread(
  source: ThreadSource | undefined,
  refresh: (() => Promise<WorkspaceState>) | undefined,
  idle: boolean,
) {
  const last = useRef(0);
  const wasIdle = useRef(true);
  useEffect(() => {
    const turnEnded = idle && !wasIdle.current;
    wasIdle.current = idle;
    if (!source || !refresh || !idle) return;
    const read = () => {
      if (Date.now() - last.current < REOBSERVE_MS) return;
      last.current = Date.now();
      // A failed read keeps the last model, and the Local card has the reason.
      observeOpenConnection(async () => (await refresh()).localSetup, source.command).catch(
        () => {},
      );
    };
    if (turnEnded) read();
    window.addEventListener('focus', read);
    return () => window.removeEventListener('focus', read);
  }, [source, refresh, idle]);
}

// The bar is 4px and its two strands are 2px each, so the bar opens into the loop with no seam.
const strands =
  'M0 6C5 6 7.5 2.5 11.6 2.5C13.6 2.5 15 3.5 18 7C21 10.5 22.4 11.5 24.4 11.5a4.5 4.5 0 0 0 0-9C20 2.5 16 11.5 11.6 11.5C7.5 11.5 5 8 0 8';

/**
 * Local as a gauge that never runs down: the loaded model in the middle of a full bar that ends in
 * an infinity sign where the other rows write a percent. The bar is empty when nothing is loaded.
 * A light runs around the sign while a Local turn is open.
 */
function LocalRail({ row, running }: { row: RailFamily; running: boolean }) {
  const model = row.local;
  return (
    <span
      className={`rail-local${model ? '' : ' is-empty'}${running ? ' is-running' : ''}`}
      aria-hidden="true"
    >
      <span className="rail-local-bar" />
      <RailFigure
        className="rail-local-name"
        forms={model?.forms ?? [row.localIdle ?? 'No model loaded']}
      />
      <span className="rail-local-flow">
        <span className="rail-local-bar" />
        <svg
          className="rail-local-sign"
          viewBox="0 0 30 14"
          width="30"
          height="14"
          aria-hidden="true"
          focusable="false"
        >
          <path d={strands} />
          {running && <path className="rail-local-light" d={strands} pathLength="100" />}
        </svg>
      </span>
    </span>
  );
}

/**
 * The provider rail. One short line per provider with an account, in GOAL order, and a single
 * Connect line for the rest. A line holds one cell, or two side by side: Google and Grok, or two
 * accounts of OpenAI or Anthropic.
 */
export function RailUsage({
  source,
  header,
  settingsRow,
  hideConnect,
  onHideConnect,
  onOpenSettings,
  refresh,
}: {
  source: ThreadSource | undefined;
  header: WorkspaceState;
  settingsRow: HTMLDivElement | null;
  hideConnect: boolean;
  onHideConnect: (hide: boolean) => void;
  onOpenSettings?: (family: ChatFamily | 'api-cap', account?: 1 | 2 | null) => void;
  refresh?: () => Promise<WorkspaceState>;
}) {
  const { catalog } = useCatalog(source, header);
  const connections = useConnections(source, header);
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
  const moveFocus = useRef(false);
  const localRunning = connections?.activeRoutes?.includes('local') === true;
  useLocalReread(source, refresh, header.localSetup?.connected === true && !localRunning);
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
  const groups = railGroups(rows, catalog, connections, now, {
    modelFor: (entry) => familyModel(entry),
    hardware: header.localHardware,
    localSetup: header.localSetup,
    localModel,
  });
  const { tiles, visibility } = railConnect(rows, connections?.connections ?? [], hideConnect);

  const cell = (item: RailCell, split = false) => {
    const open = (
      <span className="rail-tip" aria-hidden="true">
        {item.detail}
      </span>
    );
    const props = {
      type: 'button' as const,
      className: 'rail-line',
      'aria-label': item.detail,
      onMouseEnter: (event: { currentTarget: HTMLElement }) => placeTip(event.currentTarget),
      onFocus: (event: { currentTarget: HTMLElement }) => placeTip(event.currentTarget),
      onClick: () =>
        item.kind === 'api'
          ? onOpenSettings?.('api-cap')
          : onOpenSettings?.(item.family, item.account),
    };
    if (item.kind === 'api')
      return (
        <button key={item.key} {...props} data-kind="api" data-tone={item.figure.tone}>
          {open}
          <FamilyMark family={item.family} />
          <span className="rail-api">
            <span className="rail-api-tag">API</span>
            {item.figure.fill !== null && (
              <span className="rail-bar rail-api-bar" aria-hidden="true">
                <span
                  className={`family-${item.family}`}
                  style={{ width: `${item.figure.fill * 100}%` }}
                />
              </span>
            )}
            <RailFigure
              className="rail-api-spend"
              forms={split ? item.figure.compact : item.figure.forms}
            />
          </span>
        </button>
      );
    const { row } = item;
    const left = tightest(row);
    // With a period beside the bar, the reset time fits only in the tooltip.
    const label = row.meter?.label ?? row.singlePeriod;
    const showReset = left === 0 && !label;
    const period = split && label === 'week' ? 'wk' : split && label === '5 h' ? '5h' : label;
    const bar =
      row.unreported || left === null ? (
        <span className="rail-gap" />
      ) : (
        <span className="rail-bar" aria-hidden="true">
          <span className={`family-${row.family}`} style={{ width: `${left}%` }} />
        </span>
      );
    return (
      <button
        key={item.key}
        {...props}
        className={
          row.consumptionForms && (row.unreported || left === null)
            ? 'rail-line is-consumption'
            : 'rail-line'
        }
      >
        {open}
        <FamilyMark family={row.family} numeral={item.account === 2 ? 2 : null} />
        {row.family === 'local' ? (
          <LocalRail row={row} running={item.running === true} />
        ) : (
          <>
            {period ? (
              <span className="rail-meter" aria-hidden="true">
                <span className="rail-period">{period}</span>
                {bar}
              </span>
            ) : (
              bar
            )}
            <span className={showReset ? 'rail-percent is-limit' : 'rail-percent'}>
              {row.unreported || left === null ? (
                // Grok with no plan reading shows CrewKite's own token count, never a percent.
                row.consumptionForms ? (
                  <RailFigure className="rail-consumption" forms={row.consumptionForms} />
                ) : (
                  (row.consumption ?? '-')
                )
              ) : showReset ? (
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

  const hidden = visibility === 'hidden';
  const action = hidden ? 'Show Connect' : 'Hide Connect';
  const control = tiles.length > 0 && visibility !== 'fixed' && (
    <button
      type="button"
      ref={(button) => {
        if (button && moveFocus.current) {
          moveFocus.current = false;
          button.focus();
        }
      }}
      className="icon-button"
      title={action}
      aria-label={action}
      onClick={() => {
        moveFocus.current = true;
        onHideConnect(!hidden);
      }}
    >
      {hidden ? <Plus size={16} aria-hidden="true" /> : <Minus size={14} aria-hidden="true" />}
    </button>
  );
  return (
    <>
      {hidden && settingsRow && createPortal(control, settingsRow)}
      {(groups.length > 0 || (tiles.length > 0 && !hidden) || toast) && (
        <section className="rail-usage" aria-label="Provider allowance">
          <div className="rail-toast" role="status" aria-live="polite" hidden={!toast}>
            {toast}
          </div>
          {groups.map((group) =>
            group.cells.length === 2 ? (
              <div key={group.key} className="rail-split">
                {cell(group.cells[0], true)}
                <span className="rail-split-gap" />
                {cell(group.cells[1], true)}
              </div>
            ) : (
              <Fragment key={group.key}>{cell(group.cells[0])}</Fragment>
            ),
          )}
          {!hidden && tiles.length > 0 && (
            <div className="rail-shortcuts">
              <div className="rail-connect">
                <span>Connect</span>
                {tiles.map((family) => {
                  if (family === 'shared-g') return <SharedG key={family} open={settings} />;
                  const row = byFamily.get(family);
                  const detail = row ? railDetail(row, localModel, null) : familyName(family);
                  return (
                    <button
                      key={family}
                      type="button"
                      className="rail-connect-tile"
                      aria-label={detail}
                      title={detail}
                      disabled={family === 'local' && connecting}
                      onClick={() => connect(family)}
                    >
                      <FamilyMark family={family} connect />
                    </button>
                  );
                })}
              </div>
              {control}
            </div>
          )}
        </section>
      )}
    </>
  );
}

function SharedG({ open }: { open: (family: ChatFamily) => void }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = 'Connect Google or Grok';
  return (
    <>
      <button
        className="rail-connect-tile rail-choice"
        type="button"
        ref={trigger}
        popoverTarget={id}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
      >
        <FamilyMark family="google" connect />
        <ChevronDown size={10} aria-hidden="true" />
      </button>
      <div
        id={id}
        ref={menu}
        role="menu"
        aria-label={label}
        className="rail-options"
        popover="auto"
        onToggle={(event) => {
          if ((event.nativeEvent as ToggleEvent).newState === 'open')
            menu.current?.querySelector('button')?.focus();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' || event.key === 'Tab') {
            if (event.key === 'Escape') event.preventDefault();
            menu.current?.hidePopover();
            trigger.current?.focus();
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            event.currentTarget.querySelector<HTMLButtonElement>('button:not(:focus)')?.focus();
          }
          event.stopPropagation();
        }}
      >
        {(['google', 'xai'] as const).map((family) => (
          <button
            type="button"
            className="rail-option"
            role="menuitem"
            aria-label={familyName(family)}
            key={family}
            onClick={() => {
              menu.current?.hidePopover();
              open(family);
            }}
          >
            <FamilyMark family={family} connect />
            {familyName(family)}
          </button>
        ))}
      </div>
    </>
  );
}
