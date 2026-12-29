import type { AwayFileAsk, AwayRead, NightPassRead } from '@crewkite/contracts';
import { ArrowLeft, Sunrise } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AskedFiles } from '../asked-files.tsx';
import { shortTime } from '../format-time.ts';
import {
  type AwaySource,
  answerFiles,
  askLine,
  clock,
  comeBack,
  leave,
  nextAt,
  sandboxLine,
  some,
  typedSites,
  until,
} from './model.ts';
import { closePass, openPass, type Picks, passLine, passProjects, readPass } from './night-pass.ts';
import { PassPicker } from './pass-picker.tsx';
import { RecordCard } from './record-card.tsx';
import './away.css';

// Leaving, being away and what happened meanwhile, on one page. The controller refuses the
// questions and keeps the record, and this page shows what it says.

const PAGE_READ_MS = 5_000;
const BACK_AT_KEY = 'crewkite-back-at-v1';
const SITES_KEY = 'crewkite-away-sites-v1';
const saved = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const keep = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {}
};

/** What leaving changes, each a fact a person can check in the morning. */
const RULES = [
  'What your permissions do not cover is refused at once. The model hears why and goes on without it.',
  'Commands run only in a sandbox. OpenAI has its own, with no network. Anthropic, Google and Local use the one CrewKite has. Grok edits files, and its commands are refused.',
  'Google and Grok start under rules of CrewKite in place of your own settings for them, so each edit asks CrewKite first.',
  'Your computer stays awake while something runs or a loop is due. A closed lid still puts a laptop to sleep.',
  'You can close the window. Quit asks first, because it ends the work.',
  'After a crash CrewKite starts again. Replies, crews and plans it cut off go on from the last finished step, and this page says when one cannot.',
  'Leaving allows nothing new, and by itself it accepts, pushes and merges nothing. Where you turned Landing on, it goes on by the rules you saved.',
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
            read={read}
            record={read.record}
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
  const [time, setTime] = useState(() => saved(BACK_AT_KEY) ?? '08:00');
  // On again each time. Leaving without the sandbox is a choice for one night, so nothing keeps it.
  const [sandbox, setSandbox] = useState(true);
  const [sites, setSites] = useState(() => saved(SITES_KEY) ?? '');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const back = nextAt(time);
  const active = read?.active ? read.record : null;
  const night = useNightPass(source, active?.since ?? null);
  const { picks, setPicks } = night;
  const choices = night.read?.choices ?? [];
  const chosen = passProjects(choices, picks);

  async function go() {
    const at = nextAt(time);
    const typed = typedSites(sandbox ? sites : '');
    if ('problem' in typed) throw new Error(typed.problem);
    if (!at) return;
    await leave(source, at, sandbox ? typed : null);
    keep(BACK_AT_KEY, time);
    if (sandbox) keep(SITES_KEY, typed.sites.join(', '));
    setSandbox(true);
    // The pass comes second, because it belongs to a time away. Without its yes I am still away.
    await refresh();
    if (chosen.length) await pass(at);
  }

  async function pass(end: string) {
    await openPass(source, end, chosen);
    setPicks({});
  }

  async function change(work: () => Promise<void>) {
    setBusy(true);
    setFailure(null);
    try {
      await work();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The controller did not answer.');
    } finally {
      await Promise.all([refresh(), night.refresh()]);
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
            again, so they wait for you. {sandboxLine(active)}
          </p>
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => void change(() => comeBack(source))}
          >
            I am back
          </button>
          {night.read?.pass ? (
            <div className="aw-controls aw-pass-open">
              <p>{passLine(night.read)}</p>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => void change(() => closePass(source))}
              >
                End the pass
              </button>
            </div>
          ) : (
            choices.length > 0 && (
              <>
                <PassPicker choices={choices} picks={picks} onPick={setPicks} />
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy || !chosen.length}
                  onClick={() => void change(() => pass(active.until))}
                >
                  Open the pass
                </button>
              </>
            )
          )}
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
            onClick={() => void change(go)}
          >
            {busy && sandbox ? 'Testing the sandbox' : 'Leave'}
          </button>
          <fieldset className="aw-sandbox" aria-label="Sandbox">
            <label>
              <input
                type="checkbox"
                checked={sandbox}
                onChange={(event) => setSandbox(event.target.checked)}
              />
              Run the project's checks and the models' commands in the sandbox
            </label>
            {sandbox ? (
              <label className="aw-sites" htmlFor={`${ids}-sites`}>
                Sites they may reach
                <input
                  id={`${ids}-sites`}
                  type="text"
                  value={sites}
                  placeholder="None, or registry.npmjs.org"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(event) => setSites(event.target.value)}
                />
              </label>
            ) : (
              <p>
                Where Landing is on, checks stay in the sandbox. In other projects, checks can read
                your files and reach the internet. Anthropic, Google and Local run no commands.
              </p>
            )}
            {sandbox && (
              <p>
                Project checks also use the sites allowed in Landing. On macOS, local services stay
                reachable.
              </p>
            )}
          </fieldset>
          {choices.length > 0 && <PassPicker choices={choices} picks={picks} onPick={setPicks} />}
        </div>
      )}
      {night.changed && (
        <p className="aw-asks" role="status">
          A project or loop changed. Check the remaining choices before you open the pass.
        </p>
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

/** The open night pass and what one can cover, read while the page is open. */
function useNightPass(source: AwaySource, since: string | null) {
  const [state, setState] = useState<{
    read: NightPassRead | null;
    picks: Picks;
    changed: boolean;
  }>({
    read: null,
    picks: {},
    changed: false,
  });
  const setPicks = (picks: Picks) => setState((before) => ({ ...before, picks, changed: false }));
  // A cancelled question can be retried until this time away ends.
  const previous = useRef(since);
  useEffect(() => {
    if (previous.current && previous.current !== since)
      setState((before) => ({ ...before, picks: {}, changed: false }));
    previous.current = since;
  }, [since]);
  const live = useRef(true);
  const refresh = useCallback(async () => {
    try {
      const read = await readPass(source);
      if (!live.current) return;
      setState(({ picks, changed }) => {
        if (read.pass) return { read, picks: {}, changed: false };
        const kept = passProjects(read.choices, picks);
        const dropped =
          kept.length !== Object.keys(picks).length ||
          kept.some(({ projectId, loops }) => picks[projectId].loops.length !== loops.length);
        return {
          read,
          picks: Object.fromEntries(kept.map((entry) => [entry.projectId, entry])),
          changed: changed || dropped,
        };
      });
    } catch {}
  }, [source]);
  useEffect(() => {
    live.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), PAGE_READ_MS);
    return () => {
      live.current = false;
      clearInterval(timer);
    };
  }, [refresh]);
  return { ...state, setPicks, refresh };
}

function workLine({ work }: AwayRead): string {
  const running = work.running ? `${some(work.running, 'thread')} running` : 'Nothing runs now';
  return work.next ? `${running}. Next start ${shortTime(work.next)}` : running;
}
