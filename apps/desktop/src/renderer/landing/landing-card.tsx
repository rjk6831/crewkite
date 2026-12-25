import { type LandingPolicy, type LandingRead, landingReaches } from '@crewkite/contracts';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ExternalLink } from '../external-link.tsx';
import { shortTime } from '../format-time.ts';
import { Select } from '../select.tsx';
import type { ThreadSource } from '../thread/commands.ts';
import { pauseLanding, readLanding, resumeLanding, saveLanding, undoLanding } from './commands.ts';
import {
  canUndo,
  confirmation,
  draftOf,
  type LandingDraft,
  LEVELS,
  LIMITS,
  landingRuns,
  levelLabel,
  outcomeLine,
  pausedLine,
  policyOf,
  repositoryName,
  rulesLine,
  stateLabel,
} from './model.ts';
import './landing.css';

const said = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message ? failure.message : fallback;
const same = (a: LandingPolicy, b: LandingPolicy) =>
  JSON.stringify(draftOf(a)) === JSON.stringify(draftOf(b));

/**
 * The project's landing rules and what came of them. The rules are typed as a draft and saved
 * whole. A level that merges is saved only after a second step says what it lets through, and the
 * controller takes one from this window alone. Its refusals show here in its own words.
 */
export function LandingCard({
  source,
  projectId,
  startedElsewhere = false,
  onOpenThread,
}: {
  source: ThreadSource;
  /** The project picked at the top of the Project scope, or empty when there is none. */
  projectId: string;
  /** Another program started the controller, so a yes it holds may not be the person's. */
  startedElsewhere?: boolean;
  onOpenThread?: (taskId: string) => void;
}) {
  const [read, setRead] = useState<LandingRead | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const shown = useRef(projectId);
  shown.current = projectId;
  const load = useCallback(() => {
    if (!projectId) return;
    readLanding(source, projectId).then(
      (next) => {
        if (shown.current !== projectId) return;
        setRead(next);
        setFailure(null);
      },
      (error: unknown) => {
        if (shown.current === projectId)
          setFailure(said(error, 'The landing rules could not be read.'));
      },
    );
  }, [source, projectId]);
  useEffect(() => {
    setRead(null);
    setFailure(null);
    load();
  }, [load]);
  // A landing says each step on its thread, so a thread that shows one reads the list again.
  useEffect(
    () =>
      source.subscribe((event) => {
        if (event.type === 'chat.thread' && (event.payload as { landing?: unknown }).landing)
          load();
      }),
    [source, load],
  );

  if (!projectId)
    return (
      <section className="st-card" aria-labelledby="settings-landing">
        <header className="st-card-head">
          <h2 id="settings-landing">Landing</h2>
        </header>
        <p className="st-note">Add a project to set how far its changes go.</p>
      </section>
    );
  return (
    <>
      <section className="st-card" aria-labelledby="settings-landing">
        <header className="st-card-head">
          <h2 id="settings-landing">Landing</h2>
          <span className="st-detail">
            {read
              ? read.paused
                ? 'Paused'
                : read.unconfirmed
                  ? 'Waits for you'
                  : levelLabel(read.policy.level)
              : 'Reading'}
          </span>
        </header>
        <p className="st-note">
          Landing takes a finished change further with no person in between. Every rule below has to
          hold on the exact commit that goes out. Anything else waits for you.
        </p>
        {failure && (
          <p className="st-error" role="alert">
            {failure}{' '}
            <button type="button" className="button secondary" onClick={load}>
              Try again
            </button>
          </p>
        )}
        {read && (
          <RulesForm
            key={projectId}
            source={source}
            read={read}
            startedElsewhere={startedElsewhere}
            onSaved={(next) => setRead(next)}
            onFailed={load}
          />
        )}
      </section>
      {read && (
        <Landings source={source} read={read} onChanged={load} onOpenThread={onOpenThread} />
      )}
    </>
  );
}

function RulesForm({
  source,
  read,
  startedElsewhere,
  onSaved,
  onFailed,
}: {
  source: ThreadSource;
  read: LandingRead;
  startedElsewhere: boolean;
  onSaved: (read: LandingRead) => void;
  /** Reads the rules again, since an answer that never came may have saved them. */
  onFailed: () => void;
}) {
  const ids = useId();
  const [draft, setDraft] = useState<LandingDraft>(() => draftOf(read.policy));
  const latest = useRef(draft);
  latest.current = draft;
  const [asking, setAsking] = useState<LandingPolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  // Cancel takes the focus, so an Enter held a moment too long lets nothing through.
  useEffect(() => {
    if (asking) cancel.current?.focus();
  }, [asking]);
  const set = <Name extends keyof LandingDraft>(name: Name, value: LandingDraft[Name]) => {
    setDraft((now) => ({ ...now, [name]: value }));
    setAsking(null);
    setNote(null);
  };
  const typed = policyOf(draft);
  const edited = !('policy' in typed) || !same(typed.policy, read.policy);
  // The same rules saved again count from now on, for the repository the remote names now.
  const again = read.unconfirmed !== null || read.remoteMoved !== null;

  async function save(policy: LandingPolicy, confirmed: boolean) {
    setBusy(true);
    setNote(null);
    try {
      const next = await saveLanding(source, read.projectId, policy, confirmed);
      onSaved(next);
      setDraft(draftOf(next.policy));
      setNote({ text: 'Saved.', failed: false });
    } catch (error) {
      setNote({ text: said(error, 'The rules were not saved.'), failed: true });
      onFailed();
    } finally {
      setAsking(null);
      setBusy(false);
      requestAnimationFrame(() => saveButton.current?.focus());
    }
  }
  const submit = async () => {
    if (!('policy' in typed)) return setNote({ text: typed.problem, failed: true });
    const { policy } = typed;
    const from = draft;
    if (!landingReaches(policy.level, 'merge')) return save(policy, false);
    setBusy(true);
    setNote(null);
    try {
      // The question names the repository the remote names right now, and the save holds it to that.
      const { repository } = await readLanding(source, read.projectId, policy.remote);
      // An edit made meanwhile is a new question.
      if (latest.current === from) setAsking({ ...policy, repository });
    } catch (error) {
      setNote({ text: said(error, 'The remote could not be read.'), failed: true });
    } finally {
      setBusy(false);
    }
  };
  const area = (name: 'allow' | 'hold' | 'checks', label: string, hint: string, sample: string) => (
    <div className="st-row">
      <label className="st-field" htmlFor={`${ids}-${name}`}>
        <span className="st-name">{label}</span>
        <small className="st-hint" id={`${ids}-${name}-hint`}>
          {hint}
        </small>
      </label>
      <textarea
        id={`${ids}-${name}`}
        aria-describedby={`${ids}-${name}-hint`}
        rows={2}
        spellCheck={false}
        placeholder={sample}
        value={draft[name]}
        onChange={(event) => set(name, event.target.value)}
      />
    </div>
  );
  const choice = <Name extends 'reviewer' | 'tests' | 'dependencies'>(
    name: Name,
    label: string,
    hint: string,
    options: readonly [LandingDraft[Name], string][],
  ) => (
    <div className="st-row">
      <label className="st-field" htmlFor={`${ids}-${name}`}>
        <span className="st-name">{label}</span>
        <small className="st-hint">{hint}</small>
      </label>
      <div className="st-controls">
        <Select
          id={`${ids}-${name}`}
          value={draft[name]}
          onChange={(event) => set(name, event.target.value as LandingDraft[Name])}
        >
          {options.map(([value, words]) => (
            <option key={value} value={value}>
              {words}
            </option>
          ))}
        </Select>
      </div>
    </div>
  );

  return (
    <form
      className="st-rows"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void submit();
      }}
    >
      {startedElsewhere &&
        [read.policy.level, draft.level].some((level) => landingReaches(level, 'merge')) && (
          <p className="st-error ld-elsewhere" role="status">
            This window did not start the controller it talks to, so another program may have let
            changes merge here. A yes from this window does not count there. Quit CrewKite, end that
            controller where it was started, and open CrewKite again.
          </p>
        )}
      {read.unconfirmed && !edited && (
        <div className="st-row ld-again" role="status">
          <p className="st-error">{read.unconfirmed}</p>
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void submit()}
          >
            Confirm these rules
          </button>
        </div>
      )}
      <fieldset className="ld-levels">
        <legend className="st-name">How far a change goes on its own</legend>
        {LEVELS.map(({ id, label, says }) => (
          <label key={id} className={draft.level === id ? 'ld-level is-on' : 'ld-level'}>
            <input
              type="radio"
              name={`${ids}-level`}
              value={id}
              checked={draft.level === id}
              onChange={() => set('level', id)}
            />
            <span className="st-field">
              <span className="st-name">{label}</span>
              <small className="st-hint">{says}</small>
            </span>
          </label>
        ))}
      </fieldset>
      {draft.level !== 'off' && (
        <>
          {draft.level !== 'branch' && (
            <div className="st-row">
              <div className="st-field">
                <span className="st-name">Base</span>
                <small className="st-hint">
                  The one branch and remote a landing works toward
                  {read.repository && draft.remote === read.policy.remote
                    ? `, now ${repositoryName(read.repository)}`
                    : ''}
                  . The rules hold for that repository alone. Merging needs a check that GitHub
                  requires on this branch.
                </small>
                {read.remoteMoved && <p className="st-error">{read.remoteMoved}</p>}
              </div>
              <div className="st-controls ld-pair">
                <label htmlFor={`${ids}-base`}>
                  Branch
                  <input
                    id={`${ids}-base`}
                    value={draft.base}
                    spellCheck={false}
                    onChange={(event) => set('base', event.target.value)}
                  />
                </label>
                <label htmlFor={`${ids}-remote`}>
                  Remote
                  <input
                    id={`${ids}-remote`}
                    value={draft.remote}
                    spellCheck={false}
                    onChange={(event) => set('remote', event.target.value)}
                  />
                </label>
              </div>
            </div>
          )}
          {draft.level === 'deploy' && (
            <div className="st-row">
              <label className="st-field" htmlFor={`${ids}-workflow`}>
                <span className="st-name">Deploy workflow</span>
                <small className="st-hint">
                  A file in .github/workflows on the base that starts by hand. GitHub keeps the
                  deploy keys, and an approval set on its environment still waits for a person.
                </small>
              </label>
              <div className="st-controls">
                <input
                  id={`${ids}-workflow`}
                  value={draft.workflow}
                  placeholder="release.yml"
                  spellCheck={false}
                  onChange={(event) => set('workflow', event.target.value)}
                />
              </div>
            </div>
          )}
          {area(
            'checks',
            'Checks',
            "One command per line. Each runs on the exact commit, after the thread's own checks, and runs that code as you before anyone read it. A landing needs at least one check.",
            'pnpm verify',
          )}
          {area(
            'allow',
            'May land',
            'One path per line. A change that touches anything else waits. Empty allows any path the fixed rules do not hold. A settings file lands once a path here names its kind, as src/locales/*.json does. Add ** to keep every other path.',
            'src/**',
          )}
          {area(
            'hold',
            'Waits for you',
            'One path per line that never lands on its own.',
            'src/billing',
          )}
          {choice(
            'reviewer',
            'Review',
            'Every landing needs a review of the exact files with no open findings.',
            [
              ['other-family', 'By a provider that wrote none of it'],
              ['any', 'By any provider'],
            ],
          )}
          {choice(
            'tests',
            'Changed tests',
            'New tests may land. A removed or skipped one always waits.',
            [
              ['hold', 'Wait for me'],
              ['allow', 'May land'],
            ],
          )}
          {choice(
            'dependencies',
            'Dependencies',
            'A manifest, a lock file or a vendored folder that changed. Where they may land, a change can also replace a tool your checks use.',
            [
              ['hold', 'Wait for me'],
              ['allow', 'May land'],
            ],
          )}
          <div className="st-row">
            <div className="st-field">
              <label className="sa-switch">
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={draft.scheduled}
                  aria-describedby={`${ids}-scheduled`}
                  checked={draft.scheduled}
                  onChange={(event) => set('scheduled', event.target.checked)}
                />
                <span>Loops may land</span>
              </label>
              <small className="st-hint" id={`${ids}-scheduled`}>
                A run that a loop started has nobody at the start or the end of it.
              </small>
            </div>
          </div>
          <fieldset className="st-row ld-limits">
            <legend className="ld-sr">Limits</legend>
            <div className="st-field">
              <span className="st-name">Limits</span>
              <small className="st-hint">
                A landing that reaches one of these is held, and so is a change that is larger.
              </small>
            </div>
            <div className="ld-numbers">
              {LIMITS.map(({ id, label, hint, min, max }) => (
                <label key={id} htmlFor={`${ids}-${id}`} title={hint}>
                  {label}
                  <input
                    id={`${ids}-${id}`}
                    inputMode="numeric"
                    value={draft.limits[id]}
                    aria-label={`${label}, ${min} to ${max}. ${hint}`}
                    onChange={(event) =>
                      set('limits', { ...draft.limits, [id]: event.target.value })
                    }
                  />
                </label>
              ))}
            </div>
          </fieldset>
          <p className="st-note ld-fixed">
            These always wait for you and have no switch: workflows, hooks and other dot files,
            agent instructions, what the checks run and the scripts they name, a new package or a
            renamed one, deploy settings, database migrations, anything that looks like a key, links
            and programs, files that are not text, and text with hidden characters. Every commit
            that would be pushed is read, so a key that a later commit took out still counts. A kind
            of file CrewKite does not know as source, text or style waits too, until a path that may
            land names the kind.
          </p>
        </>
      )}
      <div className="st-row ld-save">
        {asking ? (
          <div
            className="ld-confirm"
            role="alertdialog"
            aria-labelledby={`${ids}-says`}
            aria-describedby={`${ids}-rules`}
          >
            <p id={`${ids}-says`}>{confirmation(asking)}</p>
            <p id={`${ids}-rules`} className="ld-rules">
              {rulesLine(asking)}
            </p>
            <div className="st-actions">
              <button
                type="button"
                className="button primary"
                disabled={busy}
                onClick={() => void save(asking, true)}
              >
                {asking.level === 'deploy' ? 'Let changes merge and deploy' : 'Let changes merge'}
              </button>
              <button
                ref={cancel}
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => {
                  setAsking(null);
                  requestAnimationFrame(() => saveButton.current?.focus());
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="st-actions">
            <button
              ref={saveButton}
              type="submit"
              className="button primary"
              disabled={busy || !(edited || again)}
            >
              {busy ? 'Saving' : 'Save rules'}
            </button>
            {edited && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => {
                  setDraft(draftOf(read.policy));
                  setNote(null);
                }}
              >
                Discard
              </button>
            )}
          </div>
        )}
        {note && (
          <p
            className={note.failed ? 'st-error' : 'st-note'}
            role={note.failed ? 'alert' : 'status'}
          >
            {note.text}
          </p>
        )}
      </div>
    </form>
  );
}

/** The last landings of the project, with the stop for this project and for every project. */
function Landings({
  source,
  read,
  onChanged,
  onOpenThread,
}: {
  source: ThreadSource;
  read: LandingRead;
  onChanged: () => void;
  onOpenThread?: (taskId: string) => void;
}) {
  const ids = useId();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);
  const act = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setNote(null);
    try {
      await work();
      setNote({ text: done, failed: false });
    } catch (error) {
      setNote({ text: said(error, 'The request was not accepted.'), failed: true });
    } finally {
      setBusy(false);
      setUndoing(null);
      onChanged();
    }
  };
  const { paused, projectId, landings } = read;
  const everywhere = paused?.scope === 'all';
  return (
    <section className="st-card" aria-labelledby={`${ids}-title`}>
      <header className="st-card-head">
        <h2 id={`${ids}-title`}>Landings</h2>
        <span className="st-detail">
          {landings.length ? `Last ${landings.length}` : 'None yet'}
        </span>
      </header>
      <div className="st-rows">
        <div className="st-row">
          <div className="st-field">
            <span className="st-name">{paused ? 'Paused' : 'Stop'}</span>
            <small className="st-hint">
              {pausedLine(read) ??
                'Pause ends what runs before its next write and lands nothing until you resume.'}
            </small>
          </div>
          <div className="st-controls">
            {paused ? (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() =>
                  void act(
                    () => resumeLanding(source, everywhere ? null : projectId),
                    everywhere ? 'Landing goes on in every project.' : 'Landing goes on.',
                  )
                }
              >
                {everywhere ? 'Resume every project' : 'Resume'}
              </button>
            ) : (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => void act(() => pauseLanding(source, projectId), 'Paused.')}
              >
                Pause this project
              </button>
            )}
            {!everywhere && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() =>
                  void act(() => pauseLanding(source, null), 'Paused in every project.')
                }
              >
                Pause every project
              </button>
            )}
          </div>
        </div>
        {note && (
          <p
            className={note.failed ? 'st-error' : 'st-note'}
            role={note.failed ? 'alert' : 'status'}
          >
            {note.text}
          </p>
        )}
        {landings.map(({ landing, events }) => (
          <article key={landing.id} className="ld-landing" aria-label={landing.title}>
            <div className="ld-landing-head">
              <span className={`ld-state is-${landingRuns(landing) ? 'running' : landing.state}`}>
                {stateLabel(landing.state)}
              </span>
              {onOpenThread ? (
                <button
                  type="button"
                  className="ld-open"
                  onClick={() => onOpenThread(landing.taskId)}
                >
                  {landing.title}
                </button>
              ) : (
                <span className="st-name">{landing.title}</span>
              )}
              <time className="st-hint" dateTime={landing.updatedAt}>
                {shortTime(landing.updatedAt)}
              </time>
            </div>
            {landing.findings.length === 0 && (!landingRuns(landing) || landing.ending) && (
              <p className="ld-outcome">{landing.ending?.reason ?? outcomeLine(landing)}</p>
            )}
            {landing.findings.length > 0 && (
              <ul className="ld-findings">
                {landing.findings.map((finding) => (
                  <li key={`${finding.rule}-${finding.path}`}>
                    {finding.path && <code>{finding.path}</code>} {finding.detail}
                  </li>
                ))}
              </ul>
            )}
            <div className="ld-links">
              {landing.pr && (
                <ExternalLink href={landing.pr.url}>Pull request #{landing.pr.number}</ExternalLink>
              )}
              {landing.run && <ExternalLink href={landing.run.url}>Deploy run</ExternalLink>}
              {landing.undo?.url && <ExternalLink href={landing.undo.url}>Undo</ExternalLink>}
              {canUndo(landing) && undoing !== landing.id && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => setUndoing(landing.id)}
                >
                  Undo
                </button>
              )}
            </div>
            {undoing === landing.id && (
              <div className="ld-confirm">
                <p>
                  This pushes a branch that takes the merge back and opens a pull request for it. It
                  merges nothing, and it takes no deploy back.
                </p>
                <div className="st-actions">
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () => undoLanding(source, landing.id),
                        'The pull request that takes it back is open.',
                      )
                    }
                  >
                    {busy ? 'Opening' : 'Open the pull request'}
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => setUndoing(null)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            <details className="ld-events">
              <summary>Every step</summary>
              <ol>
                {events.map((event, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: lines are only added at the end
                  <li key={index}>
                    <time dateTime={event.at}>{shortTime(event.at)}</time> {event.text}
                  </li>
                ))}
              </ol>
            </details>
          </article>
        ))}
      </div>
    </section>
  );
}
