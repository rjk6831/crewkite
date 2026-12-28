import type { AwayRead, AwayRecord } from '@crewkite/contracts';
import { type ReactNode, useId, useState } from 'react';
import { ExternalLink } from '../external-link.tsx';
import { shortTime } from '../format-time.ts';
import { eventWord, span, summary } from './model.ts';
import { passedLine } from './night-pass.ts';
import {
  byProject,
  CARRIED,
  capital,
  carriedLine,
  changeWord,
  ended,
  reportText,
  sentence,
  times,
} from './report.ts';

/** What happened in the time away that runs, or in the last one. */
export function RecordCard({
  read,
  record,
  hasThread,
  onOpenThread,
}: {
  read: AwayRead;
  record: AwayRecord;
  hasThread: (id: string) => boolean;
  onOpenThread: (id: string) => void;
}) {
  const ids = useId();
  const [said, setSaid] = useState('');
  const { active, changes } = read;
  const projects = byProject(read);
  const events = ended(record, changes);

  async function copy() {
    try {
      await navigator.clipboard.writeText(reportText(record, read));
      setSaid('Report copied');
    } catch {
      setSaid('The report was not copied. Select its text on this page.');
    }
  }

  const row = (
    key: string,
    look: string,
    word: string,
    { taskId, title, at }: { taskId: string | null; title: string; at: string },
    line: string,
    link?: ReactNode,
  ) => (
    <li key={key} className={`aw-row ${look}`}>
      <span className="aw-word">{word}</span>
      <div>
        {taskId && hasThread(taskId) ? (
          <button type="button" className="aw-open" onClick={() => onOpenThread(taskId)}>
            {title || 'Thread'}
          </button>
        ) : (
          <span className="aw-open">{title || 'Thread'}</span>
        )}
        <p>
          {line} {link}
        </p>
      </div>
      <time dateTime={at}>{shortTime(at)}</time>
    </li>
  );

  return (
    <section className="st-card" aria-labelledby={ids}>
      <header className="st-card-head">
        <h2 id={ids}>{active ? 'So far' : 'Last time away'}</h2>
        <span className="st-detail">
          {active ? `Since ${shortTime(record.since)}` : span(record)}
        </span>
      </header>
      <div className="aw-report">
        <p className="aw-summary">{sentence(summary(record, changes))}</p>
        <span className="muted" role="status">
          {said}
        </span>
        <button type="button" className="button secondary" onClick={() => void copy()}>
          Copy the report
        </button>
      </div>
      {!active && record.nightPass.length > 0 && (
        <p className="aw-asks">{passedLine(record.nightPass, record.morePassProjects)}</p>
      )}
      {projects.map(({ project, stop, changes }) => (
        <Part key={project} title={`Changes in ${project}`}>
          {stop && (
            <li className="aw-row is-stopped">
              <span className="aw-word">Landing stopped</span>
              <div>
                <p className="aw-stop">{stop.reason}</p>
              </div>
              <time dateTime={stop.at}>{shortTime(stop.at)}</time>
            </li>
          )}
          {changes.map((change) =>
            row(
              change.landingId,
              change.takenBack ? 'is-held' : `is-${change.state}`,
              changeWord(change),
              change,
              change.line,
              change.url && <ExternalLink href={change.url}>Pull request</ExternalLink>,
            ),
          )}
        </Part>
      ))}
      {read.moreChanges > 0 && <p className="muted">And {read.moreChanges} more changes.</p>}
      {events.length > 0 && (
        <Part title="Threads and loops" more={record.moreEvents}>
          {events.map((entry) =>
            row(
              entry.taskId ?? entry.title,
              `is-${entry.event}`,
              eventWord(entry.event),
              entry,
              capital(entry.line),
            ),
          )}
        </Part>
      )}
      {record.carried.length > 0 && (
        <Part title="Cut off when CrewKite stopped">
          {record.carried.map((entry) =>
            row(entry.taskId, `is-${entry.state}`, CARRIED[entry.state], entry, carriedLine(entry)),
          )}
        </Part>
      )}
      {record.refused.length > 0 && (
        <Part title="Refused, because nobody was here to answer" more={record.moreRefused}>
          {record.refused.map((entry) =>
            row(
              `${entry.taskId} ${entry.kind} ${entry.question}`,
              '',
              times(entry.count),
              entry,
              entry.question,
            ),
          )}
        </Part>
      )}
    </section>
  );
}

function Part({
  title,
  more = 0,
  children,
}: {
  title: string;
  more?: number;
  children: ReactNode;
}) {
  return (
    <>
      <h3 className="aw-heading">{title}</h3>
      <ul className="aw-list">{children}</ul>
      {more > 0 && <p className="muted">And {more} more.</p>}
    </>
  );
}
