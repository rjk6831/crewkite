import {
  type DesignScanValue,
  type DesignSystem,
  type ProjectDesignFindings,
  resolveTokens,
  type TaskSummary,
  type Token,
  type TokenGroup,
} from '@crewkite/contracts';
import { ChevronRight, MessageSquarePlus, Plus, RefreshCw } from 'lucide-react';
import { type CSSProperties, Fragment, type ReactNode, useId, useMemo, useState } from 'react';
import { heldThreads, type ProjectScan } from './design-band.tsx';
import { RULE_LABELS } from './findings.ts';
import { type ColorCheck, cssValue, valueText } from './model.ts';
import { Radios } from './tokens-sheet.tsx';

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;
const where = (value: DesignScanValue) =>
  `${plural(value.lines, 'place')} in ${plural(value.files, 'file')}`;
type Rule = DesignScanValue['rule'];
const valueKey = (value: DesignScanValue) => `${value.rule}:${value.found}`;

/**
 * The project scan as a ledger: one row per value that goes around the system, with where it sits
 * and the token closest to it. Each row starts a fix in a new thread or drafts the value as a token.
 * The scan reads committed files and records nothing, so a row here changes nothing until the
 * person picks one of those.
 */
export function FindingsLedger({
  scan,
  system,
  findings,
  thread,
  drafted,
  isColor,
  onFix,
  onAdd,
  onOpenThread,
}: {
  scan: ProjectScan;
  /** The saved version, for each nearest token's value. Null before version 1. */
  system: DesignSystem | null;
  findings: ProjectDesignFindings | null;
  thread: (taskId: string) => Pick<TaskSummary, 'title' | 'state'> | null;
  /** Whether the draft already holds the value as a new token, so it is not drafted twice. */
  drafted: (value: DesignScanValue) => boolean;
  isColor: ColorCheck;
  onFix: (value: DesignScanValue) => void;
  onAdd: (value: DesignScanValue) => void;
  onOpenThread: (taskId: string) => void;
}) {
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [rule, setRule] = useState<Rule | 'all'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const result = scan.scan?.result ?? null;
  const values = result?.values ?? [];
  // A rescan can leave the picked rule with no values. The filter then shows them all.
  const picked = rule !== 'all' && values.some((value) => value.rule === rule) ? rule : 'all';
  const shown = picked === 'all' ? values : values.filter((value) => value.rule === picked);
  const saved = useMemo(() => {
    try {
      return system ? resolveTokens(system) : null;
    } catch {
      return null;
    }
  }, [system]);
  const tokenText = (path: string) => {
    const group = path.slice(0, path.indexOf('.')) as TokenGroup;
    const token = (saved?.[group] as Record<string, Token> | undefined)?.[
      path.slice(group.length + 1)
    ];
    return token ? valueText(token) : null;
  };

  // Threads that hold an open finding and are not accepted yet, counted the way the band counts
  // them, so the two never disagree.
  const counts = useMemo(() => {
    const open = new Map<string, number>();
    for (const row of findings?.findings ?? [])
      if (row.state === 'open') open.set(row.taskId, (open.get(row.taskId) ?? 0) + 1);
    return [...open];
  }, [findings]);
  const held = heldThreads(findings, (taskId) => thread(taskId)?.state ?? null);
  const listed = counts.flatMap(([taskId, count]) => {
    const found = thread(taskId);
    return found && found.state !== 'accepted' ? [{ taskId, count, title: found.title }] : [];
  });

  const swatch = (text: string | null) => {
    const css = text ? cssValue('color', text, isColor) : null;
    return css ? (
      <span
        className="ds-chip is-small dp-chip"
        style={{ '--ds-swatch': css } as CSSProperties}
        aria-hidden="true"
      />
    ) : null;
  };

  let body: ReactNode;
  if (!system)
    body = (
      <p className="ds-hint">
        Save version 1, then the project scan looks for values that go around it.
      </p>
    );
  else if (!result)
    body = scan.running ? null : (
      <p className="ds-hint">The project has not been scanned against this version.</p>
    );
  else if (result.commit === null)
    body = <p className="ds-hint">The project has no commit to scan yet.</p>;
  else if (values.length === 0)
    body = (
      <p className="ds-hint">
        No value in the {plural(result.files, 'committed style file')} goes around the system.
      </p>
    );
  else
    body = (
      <div className="dp-table-frame">
        <table className="dp-ledger">
          <thead>
            <tr>
              <th scope="col" className="dp-th">
                <span className="ds-sr">Places</span>
              </th>
              <th scope="col" className="dp-th">
                Value
              </th>
              <th scope="col" className="dp-th">
                Rule
              </th>
              <th scope="col" className="dp-th">
                Where
              </th>
              <th scope="col" className="dp-th">
                Nearest token
              </th>
              <th scope="col" className="dp-th">
                <span className="ds-sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((value, index) => {
              const key = valueKey(value);
              const detailId = `${ids}-places-${index}`;
              const expanded = open === key;
              const near = value.nearestToken;
              const nearText = near ? tokenText(near) : null;
              const fix = near ? (
                <button
                  type="button"
                  className={expanded ? 'button primary' : 'dp-link'}
                  aria-label={expanded ? undefined : `Fix in a new thread, ${value.found}`}
                  onClick={() => onFix(value)}
                >
                  {expanded && <MessageSquarePlus size={13} aria-hidden="true" />}
                  {expanded
                    ? `Fix ${plural(value.lines, 'place')} in a new thread`
                    : 'Fix in a new thread'}
                </button>
              ) : null;
              const add = drafted(value) ? (
                <span className="dp-ref">In the draft</span>
              ) : (
                <button
                  type="button"
                  className={expanded ? 'button secondary' : 'dp-link'}
                  aria-label={expanded ? undefined : `Add as a token, ${value.found}`}
                  onClick={() => onAdd(value)}
                >
                  {expanded && <Plus size={13} aria-hidden="true" />}
                  {expanded ? `Add ${value.found} as a token` : 'Add as a token'}
                </button>
              );
              return (
                <Fragment key={key}>
                  <tr className={expanded ? 'is-open' : undefined}>
                    <td className="dp-td">
                      <button
                        type="button"
                        className="dp-expand"
                        aria-expanded={expanded}
                        aria-controls={detailId}
                        aria-label={`Places of ${value.found}`}
                        onClick={() => setOpen(expanded ? null : key)}
                      >
                        <ChevronRight size={14} aria-hidden="true" />
                      </button>
                    </td>
                    <td className="dp-td">
                      <span className="dp-value">
                        {value.rule === 'raw-color' && swatch(value.found)}
                        <code>{value.found}</code>
                      </span>
                    </td>
                    <td className="dp-td">{RULE_LABELS[value.rule]}</td>
                    <td className="dp-td">{where(value)}</td>
                    <td className="dp-td">
                      {near ? (
                        <span className="dp-value">
                          {value.rule === 'raw-color' && swatch(nearText)}
                          <code>{near}</code>
                          {nearText && <span className="dp-ref">{nearText}</span>}
                        </span>
                      ) : (
                        <span className="dp-ref">No close token</span>
                      )}
                    </td>
                    <td className="dp-td dp-ledger-actions">
                      {!expanded && (
                        <>
                          {fix}
                          {add}
                        </>
                      )}
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="dp-ledger-detail" id={detailId}>
                      <td className="dp-td" />
                      <td className="dp-td" colSpan={5}>
                        <ul className="dp-places" aria-label={`Places of ${value.found}`}>
                          {value.places.map((place) => (
                            <li key={`${place.file}:${place.line}`}>
                              <code>
                                {place.file}:{place.line}
                              </code>
                            </li>
                          ))}
                        </ul>
                        {value.lines > value.places.length && (
                          <p className="ds-hint">
                            The first {value.places.length} of {value.lines} places.
                          </p>
                        )}
                        <div className="dp-ledger-do">
                          {fix}
                          {add}
                          <span className="ds-hint">
                            {near
                              ? `The thread gets ${value.lines === value.places.length ? `the ${plural(value.lines, 'line')}` : `these ${plural(value.places.length, 'line')}`} and ${near} to use.`
                              : 'No token is close to this value. Add it as a token, or leave it.'}
                          </span>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        <p className="dp-ledger-foot">
          {result.total > values.length &&
            `Showing the first ${values.length} of ${result.total} values. `}
          A fix runs in a new thread and lands through Accept. Add as a token opens a draft on the
          Tokens tab.
        </p>
      </div>
    );

  const perRule = new Map<Rule, number>();
  for (const value of values) perRule.set(value.rule, (perRule.get(value.rule) ?? 0) + 1);
  // The scan's state sits in live regions that are always there, so a screen reader hears a rescan
  // start and fail.
  const running =
    system && scan.running
      ? result
        ? 'Scanning again. The rows are from the last scan until it ends.'
        : "Scanning the project's committed style files."
      : '';
  const failed =
    system && scan.error && !scan.running
      ? result
        ? `${scan.error} The rows are from the last scan that ran.`
        : scan.error
      : '';
  return (
    <div className="dp-ledger-tab">
      <div className="dp-toolbar">
        {values.length > 0 && (
          <fieldset className="dp-radio-set">
            <legend className="ds-sr">Rule</legend>
            <Radios
              name={`${ids}-rule`}
              value={picked}
              onPick={setRule}
              options={[
                {
                  id: 'all' as const,
                  label: (
                    <>
                      All <span className="dp-count">{values.length}</span>
                    </>
                  ),
                },
                ...[...perRule].map(([id, count]) => ({
                  id,
                  label: (
                    <>
                      {RULE_LABELS[id]} <span className="dp-count">{count}</span>
                    </>
                  ),
                })),
              ]}
            />
          </fieldset>
        )}
        {system && (
          <button
            type="button"
            className="button secondary dp-toolbar-end"
            disabled={scan.running}
            onClick={() => void scan.run()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {scan.running ? 'Scanning' : 'Scan again'}
          </button>
        )}
      </div>
      <p className="ds-hint dp-scan-state" role="status">
        {running}
      </p>
      <p className="ds-field-error dp-scan-state" role="alert">
        {failed}
      </p>
      {body}
      {held && listed.length > 0 && (
        <section className="dp-held-threads" aria-labelledby={`${ids}-held`}>
          <h3 id={`${ids}-held`}>
            Threads with open findings{' '}
            <span className="dp-count">
              {held.atLeast ? 'At least ' : ''}
              {held.count}
            </span>
          </h3>
          <ul>
            {listed.map((row) => (
              <li key={row.taskId}>
                <button
                  type="button"
                  className="dp-held-thread"
                  onClick={() => onOpenThread(row.taskId)}
                >
                  <span>
                    <strong>{row.title}</strong>
                    <span className="ds-hint">Opens the thread.</span>
                  </span>
                  <span className="dp-open-count">{row.count} open</span>
                </button>
              </li>
            ))}
          </ul>
          {held.atLeast && (
            <p className="ds-hint">
              Threads the rail has not loaded, or past the project's list, may hold more.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
