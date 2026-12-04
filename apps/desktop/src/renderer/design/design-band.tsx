import type {
  DesignEnforcement,
  DesignProjectScan,
  DesignSystemRecord,
  ProjectDesignFindings,
  TaskSummary,
} from '@crewkite/contracts';
import { AlertTriangle, ChevronDown, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { shortTime } from '../format-time.ts';
import {
  type DesignRead,
  readProjectDesignFindings,
  scanDesignProject,
  setDesignEnforcement,
  type ThreadSource,
} from '../thread/commands.ts';
import { versionLine } from './system-card.tsx';

/** Off, Report and Refuse, each with the one line that says what it does to a thread. */
export const ENFORCEMENT: readonly { id: DesignEnforcement; label: string; text: string }[] = [
  { id: 'off', label: 'Off', text: 'No design check runs after a writing turn.' },
  { id: 'report', label: 'Report', text: 'Findings show, and nothing is refused.' },
  { id: 'refuse', label: 'Refuse', text: 'Accept is refused while a finding is open.' },
];

type TaskState = TaskSummary['state'];
const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

/**
 * The project scan, read when the page opens and again on request or after a save. It reads the
 * committed style files and records nothing, so a scan never changes what a thread sees.
 */
export function useProjectScan(
  source: ThreadSource,
  projectId: string,
  versionHash: string | null,
) {
  const [scan, setScan] = useState<{ result: DesignProjectScan; at: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  // Scans can overlap, a save's rescan and Scan again, and answer out of order. Only the newest
  // request's answer lands, so an older scan never replaces a newer one.
  const latest = useRef(0);
  const run = useCallback(async () => {
    const request = ++latest.current;
    const newest = () => live.current && request === latest.current;
    setRunning(true);
    setError(null);
    try {
      const result = await scanDesignProject(source, projectId);
      if (newest()) setScan({ result, at: new Date().toISOString() });
    } catch (failure) {
      if (newest())
        setError(failure instanceof Error ? failure.message : 'The project scan did not run.');
    } finally {
      if (newest()) setRunning(false);
    }
  }, [source, projectId]);
  // A new saved version changes what counts as going around the system, so the scan runs again.
  useEffect(() => {
    if (versionHash) void run();
  }, [versionHash, run]);
  // A scan read against an older version says nothing about this one.
  const current = scan && scan.result.versionHash === versionHash ? scan : null;
  return { scan: current, error, running, run };
}
export type ProjectScan = ReturnType<typeof useProjectScan>;

/** The project's findings across its threads, for the thread counts beside enforcement. */
export function useProjectFindings(source: ThreadSource, projectId: string, key: unknown) {
  const [findings, setFindings] = useState<ProjectDesignFindings | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names every change that can move a count
  useEffect(() => {
    let live = true;
    readProjectDesignFindings(source, projectId).then(
      (next) => live && setFindings(next),
      () => live && setFindings(null),
    );
    return () => {
      live = false;
    };
  }, [source, projectId, key]);
  return findings;
}

/**
 * Threads Refuse would hold: those with an open finding that are not accepted yet. The project's
 * list stops at its bound, and a thread the rail has not loaded has no known state, so either
 * makes the count a floor.
 */
export function heldThreads(
  findings: ProjectDesignFindings | null,
  threadState: (taskId: string) => TaskState | null,
): { count: number; atLeast: boolean } | null {
  if (!findings) return null;
  const open = new Set(
    findings.findings.filter((row) => row.state === 'open').map((row) => row.taskId),
  );
  let count = 0;
  let unknown = false;
  for (const taskId of open) {
    const state = threadState(taskId);
    if (state === null) unknown = true;
    else if (state !== 'accepted') count++;
  }
  return { count, atLeast: unknown || findings.total > findings.findings.length };
}
const threadCount = (held: { count: number; atLeast: boolean }) =>
  `${held.atLeast ? 'At least ' : ''}${plural(held.count, 'thread')}`;
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** A line the band shows under one fact after an action there: what happened, or what failed. */
export type BandNote = {
  cell: 'source' | 'delivery' | 'enforcement';
  text: string;
  error: boolean;
};

/**
 * Off, Report and Refuse as a menu of three. Arrow keys move between them; a click, Enter or Space
 * picks one, so passing over Refuse never holds a thread.
 */
function EnforcementControl({
  source,
  record,
  held,
  labelId,
  onChanged,
  onNote,
}: {
  source: ThreadSource;
  record: DesignSystemRecord;
  held: { count: number; atLeast: boolean } | null;
  /** The cell heading, so the button reads as Enforcement and its mode. */
  labelId: string;
  onChanged: () => Promise<unknown>;
  onNote: (note: BandNote) => void;
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const current = ENFORCEMENT.find((mode) => mode.id === record.enforcement) ?? ENFORCEMENT[1];
  async function pick(next: DesignEnforcement) {
    panel.current?.hidePopover();
    trigger.current?.focus();
    if (next === record.enforcement) return;
    setBusy(true);
    try {
      await setDesignEnforcement(source, record.projectId, next);
      await onChanged();
      onNote({
        cell: 'enforcement',
        text: `Switched to ${ENFORCEMENT.find((mode) => mode.id === next)?.label ?? next}.`,
        error: false,
      });
    } catch (failure) {
      onNote({
        cell: 'enforcement',
        text: failure instanceof Error ? failure.message : 'Enforcement did not change.',
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }
  const items = () => [
    ...(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []),
  ];
  return (
    <>
      <button
        ref={trigger}
        type="button"
        id={`dp-enforce-button-${id}`}
        className="dp-mode-button"
        disabled={busy}
        aria-haspopup="menu"
        aria-labelledby={`${labelId} dp-enforce-button-${id}`}
        popoverTarget={`dp-enforce-${id}`}
        style={{ anchorName: `--dp-enforce-${id}` }}
      >
        {current?.label}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      <div
        ref={panel}
        id={`dp-enforce-${id}`}
        popover="auto"
        className="dp-popover dp-enforce"
        style={{ positionAnchor: `--dp-enforce-${id}` }}
        onToggle={(event) => {
          if ((event.nativeEvent as ToggleEvent).newState === 'open')
            panel.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
        }}
      >
        <div
          role="menu"
          aria-label="Enforcement"
          className="dp-options"
          onKeyDown={(event) => {
            const list = items();
            const at = list.indexOf(document.activeElement as HTMLButtonElement);
            const to =
              event.key === 'ArrowDown'
                ? (at + 1) % list.length
                : event.key === 'ArrowUp'
                  ? (at - 1 + list.length) % list.length
                  : event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? list.length - 1
                      : null;
            if (to === null) return;
            event.preventDefault();
            list[to]?.focus();
          }}
        >
          {ENFORCEMENT.map((mode) => (
            <button
              key={mode.id}
              type="button"
              role="menuitemradio"
              aria-checked={mode.id === record.enforcement}
              tabIndex={mode.id === record.enforcement ? 0 : -1}
              className={mode.id === record.enforcement ? 'dp-option is-on' : 'dp-option'}
              onClick={() => void pick(mode.id)}
            >
              <span className="dp-option-mark" aria-hidden="true" />
              <span className="dp-option-text">
                <strong>{mode.label}</strong>
                <span>{mode.text}</span>
                {mode.id === 'refuse' && held && held.count > 0 && (
                  <span className="dp-held">
                    {record.enforcement === 'refuse'
                      ? `${threadCount(held)} ${held.count === 1 && !held.atLeast ? 'is' : 'are'} held now.`
                      : `${threadCount(held)} would be held now.`}
                  </span>
                )}
              </span>
              {mode.id === record.enforcement && <span className="dp-now">Now</span>}
            </button>
          ))}
        </div>
        <p className="dp-popover-foot">A first saved version starts in Report.</p>
      </div>
    </>
  );
}

function fileState(read: DesignRead): string {
  switch (read.file) {
    case 'changed':
      return 'The file on disk differs from it.';
    case 'missing':
      return 'The file is not on disk.';
    case 'invalid':
      return 'The file on disk does not read as a design system.';
    default:
      return 'The file on disk matches it.';
  }
}

/**
 * The four facts above the tabs: where the system lives, whether writing turns get it, how strict
 * the project is, and what the last project scan found.
 */
export function DesignBand({
  source,
  read,
  record,
  scan,
  findings,
  threadState,
  delivering,
  note,
  onDeliver,
  onImportAgain,
  onChanged,
  onNote,
}: {
  source: ThreadSource;
  read: DesignRead;
  record: DesignSystemRecord;
  scan: ProjectScan;
  findings: ProjectDesignFindings | null;
  threadState: (taskId: string) => TaskState | null;
  delivering: boolean;
  note: BandNote | null;
  onDeliver: (enabled: boolean) => void;
  onImportAgain: () => void;
  onChanged: () => Promise<unknown>;
  onNote: (note: BandNote) => void;
}) {
  const ids = useId();
  const held = heldThreads(findings, threadState);
  const result = scan.scan?.result ?? null;
  const mode = ENFORCEMENT.find((item) => item.id === record.enforcement);
  const noteFor = (cell: BandNote['cell']) =>
    note?.cell === cell && (
      <p className={note.error ? 'dp-cell-line is-error' : 'dp-cell-line is-note'} role="status">
        {note.text}
      </p>
    );
  return (
    <section className="dp-band" aria-label="Design system status">
      <div className="dp-cell">
        <div className="dp-cell-head">
          <h2>Source</h2>
          <button type="button" className="dp-link" onClick={onImportAgain}>
            Import again
          </button>
        </div>
        <code className="dp-cell-main">{record.path}</code>
        <p className="dp-cell-line">{`${versionLine(record)}. ${fileState(read)}`}</p>
        {noteFor('source')}
      </div>
      <div className="dp-cell">
        <div className="dp-cell-head">
          <h2 id={`${ids}-delivery`}>Sent to agents</h2>
          <label className="sa-switch">
            <input
              type="checkbox"
              role="switch"
              aria-labelledby={`${ids}-delivery`}
              checked={record.delivery}
              aria-checked={record.delivery}
              disabled={delivering}
              onChange={(event) => onDeliver(event.target.checked)}
            />
          </label>
        </div>
        <p className="dp-cell-main">
          {record.delivery
            ? `Every writing turn gets version ${record.version}.`
            : 'Writing turns do not get it.'}
        </p>
        <p className="dp-cell-line">The tokens, the modes and the rules go as one brief.</p>
        {noteFor('delivery')}
      </div>
      <div className="dp-cell">
        <div className="dp-cell-head">
          <h2 id={`${ids}-enforcement`}>Enforcement</h2>
          <EnforcementControl
            source={source}
            record={record}
            held={held}
            labelId={`${ids}-enforcement`}
            onChanged={onChanged}
            onNote={onNote}
          />
        </div>
        <p className="dp-cell-main">{mode?.text}</p>
        <p className="dp-cell-line">
          {held === null
            ? 'Reading the threads.'
            : held.count === 0 && !held.atLeast
              ? 'No open thread has an open finding.'
              : `${sentence(threadCount(held))} ${held.count === 1 && !held.atLeast ? 'has' : 'have'} open findings.`}
        </p>
        {noteFor('enforcement')}
      </div>
      <div className="dp-cell">
        <div className="dp-cell-head">
          <h2>Project scan</h2>
          <button
            type="button"
            className="dp-link"
            disabled={scan.running}
            onClick={() => void scan.run()}
          >
            <RefreshCw size={12} aria-hidden="true" className={scan.running ? 'spin' : undefined} />
            Scan again
          </button>
        </div>
        {scan.error ? (
          <p className="dp-cell-main is-error">{scan.error}</p>
        ) : !result ? (
          <p className="dp-cell-main">Reading the committed style files.</p>
        ) : result.commit === null ? (
          <p className="dp-cell-main">The project has no commit to scan yet.</p>
        ) : (
          <p className="dp-cell-main">
            {result.total > 0 && <AlertTriangle size={13} aria-hidden="true" />}
            {result.total === 0
              ? 'No value goes around the system.'
              : `${plural(result.total, 'value')} ${result.total === 1 ? 'goes' : 'go'} around it.`}
          </p>
        )}
        {scan.scan && result?.commit && (
          <p className="dp-cell-line">
            {`Scanned ${plural(result.files, 'style file')} at ${shortTime(scan.scan.at)}.`}
            {result.skipped > 0 && ` ${plural(result.skipped, 'file')} left unread.`}
          </p>
        )}
      </div>
    </section>
  );
}
