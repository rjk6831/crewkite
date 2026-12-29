import {
  LINE_DAYS,
  type Line,
  type LineChange,
  type LineDays,
  STATIONS,
} from '@crewkite/contracts';
import { ArrowLeft, Factory } from 'lucide-react';
import { useId, useState } from 'react';
import { Empty } from '../empty-state.tsx';
import { ExternalLink } from '../external-link.tsx';
import { shortTime } from '../format-time.ts';
import { levelLabel, pausedLine } from '../landing/model.ts';
import type { ThreadSource } from '../thread/commands.ts';
import { DAYS, facts, fixesText, STATION, stationsOf, stuck, track } from './model.ts';
import { useLine } from './use-line.ts';
import './line.css';

/**
 * The assembly line: one card for each project that has Landing on, with every change at its
 * station and what the line did in the last days. It only shows. What moves a change is in the
 * thread and in the rules of the project.
 */
export function LinePage({
  source,
  hasThread,
  onOpenThread,
  onClose,
}: {
  source: ThreadSource;
  hasThread: (id: string) => boolean;
  onOpenThread: (id: string) => void;
  onClose: () => void;
}) {
  const [days, setDays] = useState<LineDays>(7);
  const { value, failure } = useLine(source, days, { follow: true });
  const open = (change: Pick<LineChange, 'taskId' | 'title'>) =>
    hasThread(change.taskId) ? (
      <button type="button" className="al-open" onClick={() => onOpenThread(change.taskId)}>
        {change.title || 'Thread'}
      </button>
    ) : (
      <span className="al-open">{change.title || 'Thread'}</span>
    );
  return (
    <main className="settings-page al-page" aria-labelledby="al-title">
      <div className="st-column">
        <div className="st-title">
          <div>
            <h1 id="al-title">Assembly line</h1>
            <p className="muted">Every change on its way out, and the station it stands at.</p>
          </div>
          <div className="al-top">
            <fieldset className="al-days" aria-label="Days the numbers cover">
              {LINE_DAYS.map((entry) => (
                <button
                  key={entry}
                  type="button"
                  aria-pressed={entry === days}
                  onClick={() => setDays(entry)}
                >
                  {DAYS[entry]}
                </button>
              ))}
            </fieldset>
            <button type="button" className="button secondary" onClick={onClose}>
              <ArrowLeft size={14} aria-hidden="true" /> Back to threads
            </button>
          </div>
        </div>
        {failure && (
          <p className="st-error" role="alert">
            {failure}
          </p>
        )}
        {value?.lines.length === 0 && (
          <Empty icon={<Factory size={20} aria-hidden="true" />} title="No line runs yet">
            A project gets one when you turn Landing on for it, under Settings &gt; Project &gt;
            Landing.
          </Empty>
        )}
        {value?.lines.map((line) => (
          <LineCard key={line.projectId} line={line} open={open} />
        ))}
        {!!value?.moreLines && <p className="muted">And {value.moreLines} more projects.</p>}
        {!!value?.lines.length && (
          <details className="al-about">
            <summary>What each station does</summary>
            <dl>
              {STATIONS.map((station) => (
                <div key={station}>
                  <dt>{STATION[station].label}</dt>
                  <dd>{STATION[station].says}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </div>
    </main>
  );
}

function LineCard({
  line,
  open,
}: {
  line: Line;
  open: (change: Pick<LineChange, 'taskId' | 'title'>) => React.ReactNode;
}) {
  const ids = useId();
  const paused = pausedLine(line);
  const still = paused ?? stuck(line);
  return (
    <section className="st-card al-card" aria-labelledby={ids}>
      <header className="st-card-head">
        <h2 id={ids}>{line.name}</h2>
        <span className="st-detail">{levelLabel(line.level)}</span>
      </header>
      {still && <p className="al-still">{still}</p>}
      <dl className="al-facts">
        {facts(line.numbers).map(({ label, value, says, wide }) => (
          <div key={label} title={says} className={wide && 'is-wide'}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {line.changes.length > 0 && (
        <div
          className="al-board"
          style={{ '--al-stations': stationsOf(line.level).length } as React.CSSProperties}
        >
          <div className="al-stations" aria-hidden="true">
            <span />
            {stationsOf(line.level).map((station) => (
              <span key={station}>{STATION[station].label}</span>
            ))}
          </div>
          <ol>
            {line.changes.map((change) => (
              <li key={change.taskId} className={`is-${change.state}`}>
                <div className="al-change">
                  {open(change)}
                  <p>
                    <strong>
                      {STATION[change.station].label}
                      {change.state === 'waiting' && ', waits for you'}
                    </strong>{' '}
                    {change.line}{' '}
                    {change.url && <ExternalLink href={change.url}>Pull request</ExternalLink>}
                  </p>
                  <p className="al-since">
                    Since <time dateTime={change.since}>{shortTime(change.since)}</time>
                    {fixesText(change)}
                  </p>
                </div>
                <div className="al-track" aria-hidden="true">
                  {track(change, line.level).map(({ station, mark }) => (
                    <i key={station} className={`is-${mark}`} />
                  ))}
                </div>
              </li>
            ))}
          </ol>
          {line.moreChanges > 0 && <p className="muted">And {line.moreChanges} more changes.</p>}
        </div>
      )}
      {line.changes.length === 0 && line.level !== 'off' && (
        <p className="al-idle">Nothing is on the line. The next change you ask for starts it.</p>
      )}
      {line.done.length > 0 && (
        <>
          <h3 className="al-heading">Off the line</h3>
          <ul className="al-done">
            {line.done.map((change) => (
              <li key={`${change.taskId} ${change.at}`}>
                <span className={change.takenBack ? 'is-back' : 'is-landed'}>
                  {change.takenBack ? 'Taken back' : 'Landed'}
                </span>
                <div>
                  {open(change)}
                  <p>
                    {change.line}{' '}
                    {change.url && <ExternalLink href={change.url}>Pull request</ExternalLink>}
                  </p>
                </div>
                <time dateTime={change.at}>{shortTime(change.at)}</time>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
