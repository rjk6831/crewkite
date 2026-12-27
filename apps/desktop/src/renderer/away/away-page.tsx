import type { AwayCarry, AwayFileAsk, AwayRead, AwayRecord } from '@crewkite/contracts';
import { ArrowLeft, Sunrise } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { AskedFiles } from '../asked-files.tsx';
import { shortTime } from '../format-time.ts';
import {
  type AwaySource,
  answerFiles,
  askLine,
  clock,
  eventWord,
  nextAt,
  setAway,
  some,
  span,
  summary,
  until,
} from './model.ts';
import './away.css';

// Leaving, being away and what happened meanwhile, on one page. The controller refuses the
// questions and keeps the record, and this page shows what it says.

const PAGE_READ_MS = 5_000;
const BACK_AT_KEY = 'crewkite-back-at-v1';
const savedTime = () => {
  try {
    return localStorage.getItem(BACK_AT_KEY) ?? '08:00';
  } catch {
    return '08:00';
  }
};
const keepTime = (time: string) => {
  try {
    localStorage.setItem(BACK_AT_KEY, time);
  } catch {}
};

/** What leaving changes, each a fact a person can check in the morning. */
const RULES = [
  'What your permissions do not cover is refused at once. The model hears why and goes on without it.',
  'OpenAI runs commands only inside its sandbox, with no network. The other providers have none yet. They edit files, and in Balanced and Glide they run commands that only read the copy. Every other command is refused.',
  'Google and Grok start under rules of CrewKite in place of your own settings for them, so each edit asks CrewKite first.',
  'Your computer stays awake while something runs or a loop is due. A closed lid still puts a laptop to sleep.',
  'You can close the window. Quit asks first, because it ends the work.',
  'After a crash CrewKite starts again. Replies, crews and plans it cut off go on from the last finished step, and this page says when one cannot.',
  'Leaving allows nothing new. It accepts, pushes and merges nothing.',
];

export function AwayPage({
  source,
  read,
  refresh,
  hasThread,
  onOpenThread,
  onClose,
}: {
  source: AwaySource;
  read: AwayRead | null;
  refresh: () => Promise<void>;
  hasThread: (id: string) => boolean;
  onOpenThread: (id: string) => void;
  onClose: () => void;
}) {
  // The rest of the app reads once a minute. A person who looks at this page sees it move.
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), PAGE_READ_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  return (
    <div className="settings-page aw-page">
      <div className="st-column aw-column">
        <div className="st-title">
          <div>
            <h1>Away</h1>
            <p className="muted">Leave your threads and loops running while nobody is here.</p>
          </div>
          <button type="button" className="button secondary" onClick={onClose}>
            <ArrowLeft size={14} aria-hidden="true" /> Back to threads
          </button>
        </div>
        <LeaveCard source={source} read={read} refresh={refresh} />
        {read?.record && (
          <RecordCard
            record={read.record}
            active={read.active}
            hasThread={hasThread}
            onOpenThread={onOpenThread}
          />
        )}
      </div>
    </div>
  );
}

function LeaveCard({
  source,
  read,
  refresh,
}: {
  source: AwaySource;
  read: AwayRead | null;
  refresh: () => Promise<void>;
}) {
  const ids = useId();
  const [time, setTime] = useState(savedTime);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const back = nextAt(time);
  const active = read?.active ? read.record : null;

  async function change(at: string | null) {
    setBusy(true);
    setFailure(null);
    try {
      await setAway(source, at);
      if (at) keepTime(time);
      await refresh();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The controller did not answer.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`st-card aw-leave${active ? ' is-away' : ''}`} aria-labelledby={ids}>
      <header className="st-card-head">
        <Sunrise size={16} aria-hidden="true" />
        <h2 id={ids}>{active ? `Away until ${clock(active.until)}` : 'Leave it running'}</h2>
        <span className="st-detail" role="status">
          {read ? workLine(read) : 'Reading'}
        </span>
      </header>
      {read?.fileAsks?.length ? (
        <FileAsks
          source={source}
          asks={read.fileAsks}
          more={read.moreFileAsks ?? 0}
          refresh={refresh}
        />
      ) : null}
      {!active && (
        <p className="aw-asks">
          A turn already running keeps the settings it started with. Away rules apply to the next
          turn. Questions are refused at once, also in a running turn.
        </p>
      )}
      {active ? (
        <div className="aw-controls">
          <p>
            Questions are refused for another {until(active.until)}. Press this when you are here
            again, so they wait for you.
          </p>
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => void change(null)}
          >
            I am back
          </button>
        </div>
      ) : (
        <div className="aw-controls">
          <label htmlFor={`${ids}-time`}>
            Back at
            <input
              id={`${ids}-time`}
              type="time"
              value={time}
              onChange={(event) => setTime(event.target.value)}
            />
          </label>
          <span className="muted">{back ? `In ${until(back)}` : 'Pick a time'}</span>
          <button
            type="button"
            className="button primary"
            disabled={busy || !back || !read}
            onClick={() => void change(nextAt(time))}
          >
            Leave
          </button>
        </div>
      )}
      {read && askLine(read) && <p className="aw-asks">{askLine(read)}</p>}
      {read?.held?.map((line) => (
        <p key={line} className="aw-asks">
          {line}
        </p>
      ))}
      {failure && (
        <p className="st-error" role="alert">
          {failure}
        </p>
      )}
      <ul className="aw-rules">
        {RULES.map((rule) => (
          <li key={rule}>{rule}</li>
        ))}
      </ul>
    </section>
  );
}

/** What nobody can answer later: the threads that would act on a project's own files. */
function FileAsks({
  source,
  asks,
  more,
  refresh,
}: {
  source: AwaySource;
  asks: AwayFileAsk[];
  more: number;
  refresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  async function answer(ask: AwayFileAsk, choice: string) {
    setBusy(true);
    setFailure(null);
    try {
      await answerFiles(source, ask, choice);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The controller did not answer.');
    }
    await refresh();
    setBusy(false);
  }
  return (
    <>
      <h3 className="aw-heading">Answer before you leave</h3>
      <p className="muted">
        While you are away these questions are refused. OpenAI then goes on without the files, and
        Google does not start.
      </p>
      <ul className="aw-list">
        {asks.map((ask) => (
          <li key={`${ask.taskId} ${ask.requestId}`} className="aw-ask">
            <strong>{ask.title || 'Thread'}</strong>
            <p>{ask.question}</p>
            <AskedFiles files={ask.files} detail={ask.detail} />
            {ask.reason && <p>{ask.reason}</p>}
            <div className="aw-answers">
              {ask.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void answer(ask, option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ul>
      {more > 0 && <p className="muted">And {more} more.</p>}
      {failure && (
        <p className="st-error" role="alert">
          {failure}
        </p>
      )}
    </>
  );
}

function workLine({ work }: AwayRead): string {
  const running = work.running ? `${some(work.running, 'thread')} running` : 'Nothing runs now';
  return work.next ? `${running}. Next start ${shortTime(work.next)}` : running;
}

function RecordCard({
  record,
  active,
  hasThread,
  onOpenThread,
}: {
  record: AwayRecord;
  active: boolean;
  hasThread: (id: string) => boolean;
  onOpenThread: (id: string) => void;
}) {
  const ids = useId();
  // What needs a look before what finished, and the newest first in each.
  const events = [...record.events].sort(
    (a, b) =>
      Number(a.event === 'finished') - Number(b.event === 'finished') ||
      Date.parse(b.at) - Date.parse(a.at),
  );
  const title = (row: { taskId: string | null; title: string }) =>
    row.taskId && hasThread(row.taskId) ? (
      <button
        type="button"
        className="aw-open"
        onClick={() => row.taskId && onOpenThread(row.taskId)}
      >
        {row.title || 'Thread'}
      </button>
    ) : (
      <span className="aw-open">{row.title || 'Thread'}</span>
    );
  return (
    <section className="st-card" aria-labelledby={ids}>
      <header className="st-card-head">
        <h2 id={ids}>{active ? 'So far' : 'Last time away'}</h2>
        <span className="st-detail">
          {active ? `Since ${shortTime(record.since)}` : span(record)}
        </span>
      </header>
      <p className="aw-summary">{sentence(summary(record))}</p>
      {events.length > 0 && (
        <>
          <h3 className="aw-heading">Threads and loops</h3>
          <ul className="aw-list">
            {events.map((row) => (
              <li key={row.taskId ?? row.title} className={`aw-row is-${row.event}`}>
                <span className="aw-word">{eventWord(row.event)}</span>
                <div>
                  {title(row)}
                  <p>{capital(row.line)}</p>
                </div>
                <time dateTime={row.at}>{shortTime(row.at)}</time>
              </li>
            ))}
          </ul>
          {record.moreEvents > 0 && <p className="muted">And {record.moreEvents} more.</p>}
        </>
      )}
      {record.carried.length > 0 && (
        <>
          <h3 className="aw-heading">Cut off when CrewKite stopped</h3>
          <ul className="aw-list">
            {record.carried.map((row) => (
              <li key={row.taskId} className={`aw-row is-${row.state}`}>
                <span className="aw-word">{CARRIED[row.state]}</span>
                <div>
                  {title(row)}
                  <p>{row.line || carriedLine(row)}</p>
                </div>
                <time dateTime={row.at}>{shortTime(row.at)}</time>
              </li>
            ))}
          </ul>
        </>
      )}
      {record.refused.length > 0 && (
        <>
          <h3 className="aw-heading">Refused, because nobody was here to answer</h3>
          <ul className="aw-list">
            {record.refused.map((row) => (
              <li key={`${row.taskId} ${row.kind} ${row.question}`} className="aw-row">
                <span className="aw-word">{row.count > 1 ? `${row.count} times` : 'Once'}</span>
                <div>
                  {title(row)}
                  <p>{row.question}</p>
                </div>
                <time dateTime={row.at}>{shortTime(row.at)}</time>
              </li>
            ))}
          </ul>
          {record.moreRefused > 0 && <p className="muted">And {record.moreRefused} more.</p>}
        </>
      )}
    </section>
  );
}

const CARRIED: Record<AwayCarry['state'], string> = {
  waiting: 'About to go on',
  going: 'Went on',
  held: 'Waits for you',
};
const STEPS = { review: 'review', fix: 'round of fixes', challenge: 'challenge' } as const;

/** What went on by itself, for a row the controller gave no reason to hold. */
export function carriedLine({ what, step, slice, tries }: AwayCarry): string {
  const part =
    what === 'plan'
      ? slice === null
        ? 'The plan'
        : `Slice ${slice}`
      : `The ${step ? STEPS[step] : 'reply'}`;
  return `${part} went on from the last finished step${tries > 1 ? `, ${tries} times` : ''}.`;
}

/** The parts of a summary as one sentence. */
export const sentence = (parts: string[]) => `${capital(parts.join(', '))}.`;
const capital = (line: string) => `${line[0]?.toUpperCase() ?? ''}${line.slice(1)}`;
