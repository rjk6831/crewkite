import type { ChatModelSelection } from '@crewkite/contracts';
import { ChevronRight, LoaderCircle, PanelRight, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { PermissionCard, TryWith } from './cards.tsx';
import type { TryWithChoice } from './file-fit.ts';
import { TurnRow } from './message-list.tsx';
import { useModelLabel } from './model-labels.ts';
import { ReplyMenu } from './reply-menu.tsx';
import {
  isSideOpen,
  type SideLine,
  setSideOpen,
  sideLine,
  sideRequest,
  sideWord,
} from './side-question.ts';
import type { ThreadItem, TurnView } from './thread-state.ts';
import { replySource } from './turn-fold.ts';

type SideItem = Extract<ThreadItem, { kind: 'side' }>;

const SPENT = 'Every connected provider has tried this question.';

/** The status words, and the reason when there is one. The line cuts it short; titles show it all. */
const statusText = (line: SideLine) =>
  line.reason ? `${sideWord[line.status]}: ${line.reason}` : sideWord[line.status];

/** The question as it fits in a line or a name. */
const short = (text: string, characters: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > characters ? `${line.slice(0, characters - 1)}…` : line;
};

/**
 * A side question where it was asked (ADR 0070). While it runs it is one line with Stop. Once it
 * settles it collapses to one line that names the model and how it ended, and the person can
 * expand it, open it in the side panel, retry it elsewhere or delete it. Expanded is remembered
 * per question on this device. A search result that lands on the block expands it.
 */
export function SideBlock({
  item,
  reveal = null,
  retryChoices,
  onStop,
  onRetry,
  onOpenSide,
  onDelete,
  onResolve,
  onOpenChanges,
}: {
  item: SideItem;
  /** The nonce of a search result that lands here. */
  reveal?: number | null;
  /** Other connected families, one model each, for a question that did not get an answer. */
  retryChoices: readonly TryWithChoice[];
  onStop: (turnId: string) => Promise<void>;
  onRetry: (turnId: string, selection: ChatModelSelection) => Promise<void>;
  onOpenSide: (key: string) => void;
  /** Resolves once the question is gone. Focus then moves on from the block. */
  onDelete: (turnId: string) => Promise<void>;
  onResolve: (turn: TurnView, requestId: string, choice: string) => Promise<void>;
  onOpenChanges: (path: string) => void;
}) {
  const label = useModelLabel();
  const newest = item.attempts[item.attempts.length - 1];
  const asked = item.key.slice('side:'.length);
  const line = sideLine(newest);
  const running = !newest.ended;
  const request = sideRequest(newest);
  const [open, setOpen] = useState(() => isSideOpen(asked));
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const bodyId = useId();
  const block = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  // When the answer lands, Stop goes away under the person's focus. Focus moves to the line that
  // takes its place.
  const wasRunning = useRef(running);
  useEffect(() => {
    const focus = document.activeElement;
    if (
      wasRunning.current &&
      !running &&
      (focus === document.body || block.current?.contains(focus ?? null))
    )
      toggle.current?.focus({ preventScroll: true });
    wasRunning.current = running;
  }, [running]);
  useEffect(() => {
    if (confirming) confirmButton.current?.focus({ preventScroll: true });
  }, [confirming]);
  // The match may sit in the answer, so a search result opens the block. It stays open after.
  useEffect(() => {
    if (reveal === null) return;
    setOpen(true);
    setSideOpen(asked, true);
  }, [reveal, asked]);
  const identity = newest.identity;
  const model = identity ? label(identity.family, identity.model) : '';
  const who = identity ? `${familyName(identity.family)} · ${model}` : 'Side question';
  const question = short(item.question, 80);
  const source = line.status === 'answered' ? replySource(newest.blocks) : '';
  function expand(next: boolean) {
    setOpen(next);
    setSideOpen(asked, next);
  }
  async function act(work: () => Promise<void>, failed: string) {
    setProblem(null);
    try {
      await work();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : failed);
    }
  }
  if (running)
    return (
      <div className="th-row th-side is-running" data-side={item.key} ref={block}>
        <div className="th-side-line">
          <LoaderCircle size={13} className="th-side-spin" aria-hidden="true" />
          <span className="th-side-label">
            Side question · {who} · {sideWord[line.status]}
          </span>
          <span className="th-side-question" title={item.question}>
            {question}
          </span>
          <button
            type="button"
            className="th-side-action"
            aria-label="Open on the side"
            onClick={() => onOpenSide(item.key)}
          >
            <PanelRight size={13} aria-hidden="true" />
            <span>Open on the side</span>
          </button>
          <button
            type="button"
            className="th-side-action"
            aria-label={`Stop side question: ${short(item.question, 60)}`}
            onClick={() => void act(() => onStop(newest.id), 'The side question did not stop.')}
          >
            Stop
          </button>
        </div>
        {/* Only the person can answer the ask, so it shows under the line while the attempt waits. */}
        {request && (
          <PermissionCard
            block={request}
            ended={false}
            onResolve={(requestId, choice) => onResolve(newest, requestId, choice)}
          />
        )}
        {problem && (
          <p className="th-error" role="alert">
            {problem}
          </p>
        )}
      </div>
    );
  const retry = line.status !== 'answered';
  return (
    <div className="th-row th-side" data-side={item.key} ref={block}>
      <div className="th-side-line">
        <button
          ref={toggle}
          type="button"
          className="th-side-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => expand(!open)}
        >
          <ChevronRight size={13} className="th-chevron" aria-hidden="true" />
          <span
            className="th-side-label"
            title={line.reason ? `Side question · ${who} · ${statusText(line)}` : undefined}
          >
            Side question · {who} · {statusText(line)}
          </span>
          {!line.reason && (
            <span className="th-side-question" title={item.question}>
              {question}
            </span>
          )}
        </button>
        <button
          type="button"
          className="th-side-action"
          aria-label="Open on the side"
          onClick={() => onOpenSide(item.key)}
        >
          <PanelRight size={13} aria-hidden="true" />
          <span>Open on the side</span>
        </button>
        {retry && (
          <div className="th-side-retry">
            <TryWith
              label="Retry on"
              spent={SPENT}
              choices={retryChoices}
              onRun={(selection) => onRetry(newest.id, selection)}
            />
          </div>
        )}
        <div ref={menu}>
          <ReplyMenu
            source={source}
            label="Side question actions"
            more={[{ label: 'Delete', onSelect: () => setConfirming(true) }]}
          />
        </div>
      </div>
      {confirming && (
        <fieldset
          className="th-side-confirm"
          aria-label="Delete side question"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            setConfirming(false);
            menu.current?.querySelector('button')?.focus({ preventScroll: true });
          }}
        >
          <span>Delete this side question? Its question and answer leave the thread.</span>
          <button
            ref={confirmButton}
            type="button"
            className="th-pill th-outline"
            onClick={() =>
              void act(() => onDelete(newest.id), 'The side question was not deleted.')
            }
          >
            Delete side question
          </button>
          <button
            type="button"
            className="th-pill"
            onClick={() => {
              setConfirming(false);
              menu.current?.querySelector('button')?.focus({ preventScroll: true });
            }}
          >
            Cancel
          </button>
        </fieldset>
      )}
      {problem && (
        <p className="th-error" role="alert">
          {problem}
        </p>
      )}
      <div id={bodyId} className="th-side-body" hidden={!open}>
        {open && (
          <SideAnswer
            item={item}
            asked={Boolean(line.reason)}
            onResolve={onResolve}
            onOpenChanges={onOpenChanges}
          />
        )}
      </div>
    </div>
  );
}

/**
 * The newest attempt in full with its whole reason, and earlier attempts as one line each. The
 * block and the side panel both show it. The question shows when the line above does not.
 */
export function SideAnswer({
  item,
  asked,
  onResolve,
  onOpenChanges,
}: {
  item: SideItem;
  asked: boolean;
  onResolve: (turn: TurnView, requestId: string, choice: string) => Promise<void>;
  onOpenChanges: (path: string) => void;
}) {
  const label = useModelLabel();
  const newest = item.attempts[item.attempts.length - 1];
  const reason = sideLine(newest).reason;
  return (
    <>
      {asked && <div className="th-side-asked">{item.question}</div>}
      {reason && <p className="th-side-reason">{reason}</p>}
      {item.attempts.slice(0, -1).map((attempt) => {
        const line = sideLine(attempt);
        const identity = attempt.identity;
        return (
          <p key={attempt.id} className="th-muted th-side-earlier">
            {identity
              ? `${familyName(identity.family)} · ${label(identity.family, identity.model)}`
              : 'Earlier attempt'}{' '}
            · {sideWord[line.status]}
            {line.reason && `: ${line.reason}`}
          </p>
        );
      })}
      <TurnRow turn={newest} bare onResolve={onResolve} onOpenChanges={onOpenChanges} />
    </>
  );
}

/**
 * The side question in the inspector, beside the running thread. While it runs the answer streams
 * here with Stop. Settled, it offers what the line offers, without Delete. Close takes the tab away
 * and leaves the question in the thread.
 */
export function SidePanel({
  item,
  retryChoices,
  onStop,
  onRetry,
  onResolve,
  onOpenChanges,
  onClose,
}: {
  item: SideItem;
  retryChoices: readonly TryWithChoice[];
  onStop: (turnId: string) => Promise<void>;
  onRetry: (turnId: string, selection: ChatModelSelection) => Promise<void>;
  onResolve: (turn: TurnView, requestId: string, choice: string) => Promise<void>;
  onOpenChanges: (path: string) => void;
  onClose: () => void;
}) {
  const label = useModelLabel();
  const newest = item.attempts[item.attempts.length - 1];
  const line = sideLine(newest);
  const identity = newest.identity;
  const who = identity
    ? `${familyName(identity.family)} · ${label(identity.family, identity.model)}`
    : '';
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="th-side-panel" data-side={item.key}>
      <div className="th-side-line">
        <span className="th-side-label" title={line.reason ? statusText(line) : undefined}>
          {who} · {statusText(line)}
        </span>
        {!newest.ended && (
          <button
            type="button"
            className="th-side-action"
            aria-label={`Stop side question: ${short(item.question, 60)}`}
            onClick={() =>
              void onStop(newest.id).catch((failure: unknown) =>
                setProblem(
                  failure instanceof Error ? failure.message : 'The side question did not stop.',
                ),
              )
            }
          >
            Stop
          </button>
        )}
        {newest.ended && line.status !== 'answered' && (
          <TryWith
            label="Retry on"
            spent={SPENT}
            choices={retryChoices}
            onRun={(selection) => onRetry(newest.id, selection)}
          />
        )}
        {line.status === 'answered' && (
          <ReplyMenu source={replySource(newest.blocks)} label="Side question actions" />
        )}
        <button
          type="button"
          className="th-icon th-side-close"
          aria-label="Close side question"
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      {problem && (
        <p className="th-error" role="alert">
          {problem}
        </p>
      )}
      <SideAnswer item={item} asked onResolve={onResolve} onOpenChanges={onOpenChanges} />
    </div>
  );
}
