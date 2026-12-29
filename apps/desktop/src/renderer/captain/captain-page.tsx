import {
  CAPTAIN_MESSAGE_CHARACTERS,
  CAPTAIN_QUESTION_CHARACTERS,
  type CaptainBoard,
  type CaptainSuggestion,
  type CaptainTurn,
} from '@crewkite/contracts';
import { ArrowLeft, CircleStop, SendHorizontal, Settings, Trash2 } from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Dialog } from '../components.tsx';
import { shortTime } from '../format-time.ts';
import { useCatalog } from '../settings/use-catalog.ts';
import type { ThreadSource } from '../thread/commands.ts';
import { unsentNewThread } from '../thread/composer.tsx';
import { FamilyMark } from '../thread/family-mark.tsx';
import { Markdown } from '../thread/markdown.tsx';
import { catalogLabels } from '../thread/model-labels.ts';
import {
  answerSuggestion,
  askCaptain,
  clearCaptain,
  type SuggestionResult,
  stopCaptain,
} from './commands.ts';
import { askLine, boardGroups, omittedLine, planLine, STARTERS, sentLine } from './model.ts';
import { useCaptain } from './use-captain.ts';
import '../thread/subagents.css';
import './captain.css';

const sentence = (failure: unknown) =>
  failure instanceof Error && failure.message
    ? failure.message
    : 'The controller did not accept this request.';

// A question half written survives a look at a thread. It lives as long as the window does.
let kept = '';

type DraftStatus = () => 'sending' | 'reading' | 'files' | null;

/**
 * Captain: every project's threads on one side and one conversation about them on the other. The
 * board costs no usage. Nothing is sent before the person asks, and a suggestion waits for a click.
 */
export function CaptainPage({
  source,
  header,
  draftStatus,
  onOpenThread,
  onStartThread,
  onOpenSettings,
  onClose,
}: {
  source: ThreadSource;
  /** What the sign-in and usage reads follow. */
  header: unknown;
  draftStatus: DraftStatus;
  onOpenThread: (taskId: string) => void;
  /** Opens New thread in a project with this text in its box. The person sends it. */
  onStartThread: (projectId: string, text: string) => void;
  onOpenSettings: () => void;
  onClose: () => void;
}) {
  const ids = useId();
  const { value, failure, reload } = useCaptain(source, header);
  const [note, setNote] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const { catalog } = useCatalog(source, header);
  const label = catalogLabels(catalog);
  const turns = value?.turns ?? [];
  const running = turns.find(({ state }) => state === 'running') ?? null;
  const { selection } = value?.settings ?? { selection: null };

  // The newest question sits at the top of the view with its answer under it, so an answer that
  // just arrived is read from its first line.
  const talk = useRef<HTMLDivElement>(null);
  const last = turns.at(-1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the newest turn is the trigger
  useLayoutEffect(() => {
    const element = talk.current;
    const newest = element?.lastElementChild;
    if (element && newest)
      element.scrollTop += newest.getBoundingClientRect().top - element.getBoundingClientRect().top;
  }, [last?.id, last?.state]);

  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setNote(null);
    try {
      await action();
      return true;
    } catch (error) {
      setNote(sentence(error));
      return false;
    }
  }

  return (
    <main className="captain-page" aria-labelledby={`${ids}-title`}>
      <div className="cp-top">
        <h1 id={`${ids}-title`}>Captain</h1>
        {selection && (
          <button
            type="button"
            className="cp-model"
            onClick={onOpenSettings}
            aria-label={`Captain runs on ${label(selection.family, selection.model)}. Change it in Settings.`}
          >
            <FamilyMark family={selection.family} />
            {label(selection.family, selection.model)}
            <Settings size={13} aria-hidden="true" />
          </button>
        )}
        <span className="cp-top-end">
          {turns.length > 0 &&
            (clearing ? (
              <>
                <span className="cp-dim">Delete every question and answer here?</span>
                <button
                  type="button"
                  className="button stop"
                  onClick={() => {
                    setClearing(false);
                    void act(() => clearCaptain(source));
                  }}
                >
                  Delete them
                </button>
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => setClearing(false)}
                >
                  Keep them
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button secondary"
                disabled={!!running}
                onClick={() => setClearing(true)}
              >
                <Trash2 size={14} aria-hidden="true" />
                Clear
              </button>
            ))}
          <button type="button" className="button secondary" onClick={onClose}>
            <ArrowLeft size={14} aria-hidden="true" />
            Back to threads
          </button>
        </span>
      </div>
      {failure && (
        <p className="cp-problem" role="status">
          {failure}{' '}
          <button type="button" className="cp-link" onClick={() => void reload()}>
            Try again
          </button>
        </p>
      )}
      {!value ? (
        !failure && (
          <p className="cp-dim" role="status">
            Reading your projects.
          </p>
        )
      ) : !value.settings.on || !value.board || !selection ? (
        <div className="cp-off">
          <p>
            Captain is off. Turn it on in Settings to see every project here and ask about them.
          </p>
          <button type="button" className="button primary" onClick={onOpenSettings}>
            Open Captain settings
          </button>
        </div>
      ) : (
        <div className="cp-columns">
          <Board board={value.board} onOpenThread={onOpenThread} />
          <section className="cp-talk" aria-label="Conversation with Captain">
            <div className="cp-turns" ref={talk}>
              {turns.length === 0 && (
                <div className="cp-empty">
                  <h2>Ask about your work</h2>
                  <p>
                    Captain reads where every thread stands. It can suggest a message, a new thread
                    or a thread to open, and each one waits for your click.
                  </p>
                </div>
              )}
              {turns.map((turn) => (
                <Turn
                  key={turn.id}
                  draftStatus={draftStatus}
                  turn={turn}
                  unsent={value.unsent.includes(turn.id)}
                  board={value.board}
                  modelLabel={label(turn.selection.family, turn.selection.model)}
                  onAnswer={(index, answer) => answerSuggestion(source, turn.id, index, answer)}
                  onOpenThread={onOpenThread}
                  onStartThread={onStartThread}
                />
              ))}
            </div>
            <Ask
              starters={turns.length === 0}
              hold={value.hold}
              about={askLine(value.board, selection.family)}
              running={!!running}
              note={note}
              onAsk={(text) => act(() => askCaptain(source, text))}
              onStop={() => running && void act(() => stopCaptain(source, running.id))}
            />
          </section>
        </div>
      )}
    </main>
  );
}

function Board({
  board,
  onOpenThread,
}: {
  board: CaptainBoard;
  onOpenThread: (taskId: string) => void;
}) {
  const ids = useId();
  const groups = boardGroups(board);
  const omitted = omittedLine(board);
  return (
    <section className="cp-board" aria-label="Every project">
      {groups.length === 0 && (
        <p className="cp-dim">No thread has run yet in the projects Captain reads.</p>
      )}
      {groups.map((group) => (
        <section key={group.state} aria-labelledby={`${ids}-${group.state}`}>
          <h2 id={`${ids}-${group.state}`} className="cp-group" data-state={group.state}>
            {group.label}
            <span>{group.threads.length}</span>
          </h2>
          <ul className="cp-threads">
            {group.threads.map((thread) => (
              <li key={thread.taskId}>
                <button
                  type="button"
                  className="cp-thread"
                  onClick={() => onOpenThread(thread.taskId)}
                >
                  <span className="cp-thread-title">{thread.title}</span>
                  <span className="cp-thread-line">{thread.line}</span>
                  <span className="cp-thread-facts">
                    <span>{thread.project}</span>
                    {planLine(thread) && <span>{planLine(thread)}</span>}
                    <span>
                      {thread.resetsAt && Date.parse(thread.resetsAt) > Date.now()
                        ? `Resets ${shortTime(thread.resetsAt)}`
                        : shortTime(thread.at)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {omitted && <p className="cp-dim">{omitted}</p>}
    </section>
  );
}

type Answer = Parameters<typeof answerSuggestion>[3];

function Turn({
  turn,
  draftStatus,
  unsent,
  board,
  modelLabel,
  onAnswer,
  onOpenThread,
  onStartThread,
}: {
  turn: CaptainTurn;
  draftStatus: DraftStatus;
  /** Later questions leave this one out. */
  unsent: boolean;
  board: CaptainBoard | null;
  modelLabel: string;
  onAnswer: (index: number, answer: Answer) => Promise<SuggestionResult>;
  onOpenThread: (taskId: string) => void;
  onStartThread: (projectId: string, text: string) => void;
}) {
  const reset = turn.state === 'limit' && turn.resetsAt ? shortTime(turn.resetsAt) : null;
  const sent = sentLine(turn);
  return (
    <article className="cp-turn">
      <p className="cp-question">{turn.question}</p>
      {turn.state === 'running' ? (
        <p className="cp-running" role="status">
          <span className="sa-pulse" aria-hidden="true" />
          Captain is answering on {modelLabel}.
        </p>
      ) : (
        <>
          {turn.answer && <Markdown text={turn.answer} />}
          {turn.note && (
            <p className="cp-note" data-state={turn.state} role="status">
              {turn.note}
              {reset && ` The limit resets ${reset}.`}
            </p>
          )}
          {turn.suggestions.map((suggestion, index) => (
            <Suggestion
              // biome-ignore lint/suspicious/noArrayIndexKey: a suggestion is known by its place
              key={index}
              draftStatus={draftStatus}
              suggestion={suggestion}
              project={
                suggestion.kind === 'start'
                  ? (board?.projects.find(({ projectId }) => projectId === suggestion.projectId)
                      ?.name ?? null)
                  : null
              }
              onAnswer={(answer) => onAnswer(index, answer)}
              onOpenThread={onOpenThread}
              onStartThread={onStartThread}
            />
          ))}
          <p className="cp-dim">
            {[modelLabel, shortTime(turn.endedAt ?? turn.startedAt), sent]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {unsent && (
            <p className="cp-dim">
              Captain no longer sends this one, because a project it covered is off or removed.
            </p>
          )}
        </>
      )}
    </article>
  );
}

const ANSWERED: Record<CaptainSuggestion['kind'], string> = {
  message: 'Sent',
  start: 'Opened in New thread',
  open: 'Opened',
};

/**
 * One thing Captain suggests. A message can be edited before it is sent, and it is sent the way
 * the thread's own box sends it, so the thread's permissions and account stay in charge.
 */
function Suggestion({
  suggestion,
  draftStatus,
  project,
  onAnswer,
  onOpenThread,
  onStartThread,
}: {
  suggestion: CaptainSuggestion;
  draftStatus: DraftStatus;
  project: string | null;
  onAnswer: (answer: Answer) => Promise<SuggestionResult>;
  onOpenThread: (taskId: string) => void;
  onStartThread: (projectId: string, text: string) => void;
}) {
  const ids = useId();
  const [text, setText] = useState(suggestion.kind === 'open' ? '' : suggestion.text);
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState<'message' | 'files' | null>(null);
  const card = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [said, setSaid] = useState<{ line: string; moved: boolean } | null>(null);
  const answer = async (value: Answer): Promise<boolean> => {
    setBusy(true);
    try {
      const result = await onAnswer(value);
      setSaid(
        result.ok
          ? result.next
            ? { line: result.next, moved: false }
            : null
          : { line: result.next, moved: result.moved },
      );
      return result.ok;
    } catch (error) {
      setSaid({ line: sentence(error), moved: false });
      return false;
    } finally {
      setBusy(false);
    }
  };
  function keepDraft() {
    setReplacing(null);
    requestAnimationFrame(() => opener.current?.focus());
  }
  async function openSuggestion() {
    if (suggestion.kind === 'message') return;
    // Answering closes the suggestion, so ask about the draft before recording a choice.
    if (suggestion.kind === 'start') {
      const status = draftStatus();
      if (status === 'sending') {
        setSaid({ line: 'The first message is still sending. Try again shortly.', moved: false });
        return;
      }
      if (status === 'reading') {
        setSaid({ line: 'Files are still loading. Try again shortly.', moved: false });
        return;
      }
      if (!replacing && (status === 'files' || unsentNewThread())) {
        setSaid(null);
        setReplacing(status ?? 'message');
        return;
      }
    }
    setReplacing(null);
    if (!(await answer({ kind: 'used' }))) return;
    if (suggestion.kind === 'start') {
      // A late reply must leave a new draft alone if the person already left Captain.
      if (card.current) onStartThread(suggestion.projectId, suggestion.text);
    } else onOpenThread(suggestion.taskId);
  }
  const heading =
    suggestion.kind === 'message'
      ? `Message to ${suggestion.title}`
      : suggestion.kind === 'start'
        ? `New thread${project ? ` in ${project}` : ''}: ${suggestion.title}`
        : suggestion.title;
  const taskId = suggestion.kind === 'start' ? null : suggestion.taskId;
  const open = suggestion.state === 'open';
  return (
    <section
      ref={card}
      className="cp-suggestion"
      data-state={suggestion.state}
      aria-labelledby={ids}
    >
      <h3 id={ids}>{heading}</h3>
      <p>{suggestion.why}</p>
      {suggestion.kind === 'message' && open && (
        <textarea
          aria-label={`Message to ${suggestion.title}`}
          rows={3}
          maxLength={CAPTAIN_MESSAGE_CHARACTERS}
          value={text}
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
        />
      )}
      {(suggestion.kind === 'start' || (suggestion.kind === 'message' && !open)) && (
        <blockquote>{suggestion.text}</blockquote>
      )}
      {said && (
        <p className="cp-note" role="status">
          {said.line}
        </p>
      )}
      <div className="cp-actions">
        {!open ? (
          <span className="cp-dim">
            {suggestion.state === 'used' ? ANSWERED[suggestion.kind] : 'Dismissed'}
          </span>
        ) : suggestion.kind === 'message' ? (
          <button
            type="button"
            className="button primary"
            disabled={busy || !text.trim()}
            onClick={() =>
              void answer({ kind: 'send', text: text.trim(), ...(said?.moved && { anyway: true }) })
            }
          >
            {said?.moved ? 'Send anyway' : 'Send'}
          </button>
        ) : (
          <button
            ref={opener}
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => void openSuggestion()}
          >
            {suggestion.kind === 'start' ? 'Open in New thread' : 'Open thread'}
          </button>
        )}
        {taskId && (suggestion.kind === 'message' || !open) && (
          <button type="button" className="button secondary" onClick={() => onOpenThread(taskId)}>
            Open thread
          </button>
        )}
        {open && (
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void answer({ kind: 'dismiss' })}
          >
            Dismiss
          </button>
        )}
      </div>
      {open && replacing && (
        <Dialog title="Replace the unsent new-thread message?" onClose={keepDraft}>
          <div className="dialog-footer">
            {replacing === 'files' && <span>This also clears the files from the draft.</span>}
            <button type="button" className="button secondary" onClick={keepDraft}>
              Cancel
            </button>
            <button type="button" className="button stop" onClick={() => void openSuggestion()}>
              Replace
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function Ask({
  starters,
  hold,
  about,
  running,
  note,
  onAsk,
  onStop,
}: {
  starters: boolean;
  /** Why a question cannot start now. */
  hold: string | null;
  /** What a question sends, and to whom. */
  about: string;
  running: boolean;
  note: string | null;
  onAsk: (text: string) => Promise<boolean>;
  onStop: () => void;
}) {
  const ids = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(kept);
  const [busy, setBusy] = useState(false);
  const change = (next: string) => {
    kept = next;
    setText(next);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: the box resizes when its text changes
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
  }, [text]);
  const ready = !hold && !running && !busy && text.trim() !== '';
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!ready) return;
    setBusy(true);
    if (await onAsk(text.trim())) change('');
    setBusy(false);
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  }
  return (
    <form className="cp-ask" onSubmit={submit}>
      {starters && (
        <div className="cp-starters">
          {STARTERS.map((starter) => (
            <button
              key={starter}
              type="button"
              className="button secondary"
              onClick={() => {
                change(starter);
                field.current?.focus();
              }}
            >
              {starter}
            </button>
          ))}
        </div>
      )}
      {(hold || note) && (
        <p className="cp-note" role="status">
          {note ?? hold}
        </p>
      )}
      <div className="cp-box">
        <textarea
          ref={field}
          rows={1}
          aria-label="Ask Captain"
          aria-describedby={`${ids}-about`}
          placeholder="Ask about your projects"
          maxLength={CAPTAIN_QUESTION_CHARACTERS}
          value={text}
          onChange={(event) => change(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {running ? (
          <button type="button" className="button stop" onClick={onStop}>
            <CircleStop size={14} aria-hidden="true" />
            Stop
          </button>
        ) : (
          <button type="submit" className="button primary" disabled={!ready}>
            <SendHorizontal size={14} aria-hidden="true" />
            Ask
          </button>
        )}
      </div>
      <p className="cp-dim" id={`${ids}-about`}>
        {about}
      </p>
    </form>
  );
}
