import {
  type AccountSet,
  accountName,
  type ChatCatalogRead,
  type ChatFamily,
  type ChatModelSelection,
  type ChatThread,
  CONNECTION_COPY,
  chosenSetLine,
  continueOnSetLabel,
} from '@crewkite/contracts';
import { useEffect, useState } from 'react';
import { familyName } from '../components.tsx';
import { ExternalLink } from '../external-link.tsx';
import { shortTime } from '../format-time.ts';
import {
  configureThread,
  continueOnAccount,
  handoffThread,
  readCatalog,
  type ThreadSource,
} from './commands.ts';
import { type LimitOffer, offerChoices, resetStart, startTime } from './handoff-offer.ts';
import './handoff-card.css';

const reason = (failure: unknown, fallback: string) =>
  failure instanceof Error ? failure.message : fallback;

// The last item of the thread after a provider stops on a usage limit, so it scrolls with the
// messages. One button per other connected family. A button sends one command,
// HandoffChatThread; the controller moves the thread and runs the stopped message again on the
// new provider, so the thread keeps a single copy of it. The parent keys the card by turn.
export function LimitOfferCard({
  source,
  taskId,
  offer,
  startAt,
}: {
  source: ThreadSource;
  taskId: string;
  offer: LimitOffer;
  /** The thread's start at reset, when the person asked for one. */
  startAt?: ChatThread['startAt'];
}) {
  const [catalog, setCatalog] = useState<ChatCatalogRead | null>(null);
  const [busy, setBusy] = useState<ChatFamily | 'wait' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    readCatalog(source, taskId).then(
      (value) => active && setCatalog(value),
      (failure: unknown) =>
        active && setProblem(reason(failure, 'The provider list could not be read.')),
    );
    return () => {
      active = false;
    };
  }, [source, taskId]);

  async function choose(selection: ChatModelSelection) {
    setBusy(selection.family);
    setProblem(null);
    try {
      await handoffThread(source, { taskId, selection, reason: 'limit' });
    } catch (failure) {
      setProblem(reason(failure, 'The thread did not move.'));
    } finally {
      setBusy(null);
    }
  }

  async function wait(on: boolean) {
    setBusy('wait');
    setProblem(null);
    try {
      await configureThread(source, { taskId, startAtReset: on });
    } catch (failure) {
      setProblem(reason(failure, 'The start was not changed.'));
    } finally {
      setBusy(null);
    }
  }

  if (!catalog && !problem) return null;
  const resets = startAt
    ? startAt.at
    : catalog
      ? resetStart(catalog, offer.family, Date.now())
      : null;
  const choices = catalog ? offerChoices(catalog, offer.family, offer.mode) : [];
  return (
    <section className="th-row th-offer" aria-label="Continue on another provider">
      {catalog && choices.length === 0 && (
        <p className="th-muted">
          No other provider is connected. Connect one in Settings or wait for the reset.
        </p>
      )}
      {choices.length > 0 && (
        <>
          <p>Send your last message again on another provider.</p>
          <div className="th-offer-options">
            {choices.map((choice) => (
              <button
                key={choice.family}
                type="button"
                className="th-offer-option"
                title={choice.selection.model}
                disabled={busy !== null}
                onClick={() => void choose(choice.selection)}
              >
                <span>Continue on {familyName(choice.family)}</span>
                <span className="th-muted">
                  {choice.percent === null ? 'Allowance unknown' : `${choice.percent}% left`}
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      {startAt && (
        <p>
          Starts at {startTime(startAt.at)} when the {familyName(startAt.family)} window resets.{' '}
          <button
            type="button"
            className="th-offer-option"
            disabled={busy !== null}
            onClick={() => void wait(false)}
          >
            Cancel
          </button>
        </p>
      )}
      {!startAt && resets && (
        <div className="th-offer-options">
          <button
            type="button"
            className="th-offer-option"
            disabled={busy !== null}
            onClick={() => void wait(true)}
          >
            <span>Start at reset</span>
            <span className="th-muted">
              {startTime(resets)} when {familyName(offer.family)} resets
            </span>
          </button>
        </div>
      )}
      {problem && (
        <p className="th-error" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

// Each provider's own page for the allowance an account reports. A provider with none has no link.
const USAGE_PAGES: Partial<Record<ChatFamily, string>> = {
  openai: 'https://chatgpt.com/codex/settings/usage',
  anthropic: 'https://claude.ai/settings/usage',
};

type SetPause = NonNullable<ChatThread['setPause']>;

/**
 * The last item of the thread after every provider in its set reached a limit. It names each
 * capped account with its reset and links to the provider's own usage page. The thread paused
 * with its checkpoint, so nothing runs until I choose: Continue on the other set, Wait for reset
 * or a provider by hand. Continue is offered only when the other set has an account with room.
 * After a continue the card reads the line the handoff leaves. The parent keys it by turn.
 */
export function SetPauseCard({
  source,
  taskId,
  set,
  pause,
  chosen,
  startAt,
  handoffMode,
  onContinued,
}: {
  source: ThreadSource;
  taskId: string;
  /** The set the thread ran on when it paused. */
  set: AccountSet;
  pause: SetPause | null;
  /** The set the person moved to, once they did. */
  chosen: AccountSet | null;
  startAt?: ChatThread['startAt'];
  handoffMode?: ChatThread['handoffMode'];
  onContinued: (set: AccountSet) => void;
}) {
  const [busy, setBusy] = useState<AccountSet | ChatFamily | 'wait' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<ChatCatalogRead | null>(null);
  const [byHand, setByHand] = useState(false);
  useEffect(() => {
    if (!byHand || catalog) return;
    let active = true;
    readCatalog(source, taskId).then(
      (value) => active && setCatalog(value),
      (failure: unknown) =>
        active && setProblem(reason(failure, 'The provider list could not be read.')),
    );
    return () => {
      active = false;
    };
  }, [byHand, catalog, source, taskId]);

  if (chosen !== null)
    return (
      <section className="th-row th-offer" aria-label="Account set">
        <p role="status">{chosenSetLine(chosen)}</p>
      </section>
    );
  if (!pause) return null;
  const capped = new Set(pause.capped.map(({ family }) => family));
  const choices = catalog
    ? [...capped]
        .flatMap((family) => offerChoices(catalog, family, handoffMode))
        .filter(
          (choice, at, all) =>
            !capped.has(choice.family) &&
            all.findIndex((other) => other.family === choice.family) === at,
        )
    : [];

  async function run<T>(key: typeof busy, step: () => Promise<T>, fallback: string) {
    setBusy(key);
    setProblem(null);
    try {
      return await step();
    } catch (failure) {
      setProblem(reason(failure, fallback));
      return undefined;
    } finally {
      setBusy(null);
    }
  }
  async function carryOn(other: AccountSet) {
    const done = await run(
      other,
      () => continueOnAccount(source, taskId, other),
      'The thread did not move.',
    );
    if (done) onContinued(other);
  }
  return (
    <section className="th-row th-offer" aria-label="Every provider in this set reached its limit">
      <p>Every provider on set {set} reached its limit. The thread paused with its checkpoint.</p>
      <ul className="th-offer-capped" aria-label="Capped accounts">
        {pause.capped.map(({ family, account, resetsAt }) => {
          const page = USAGE_PAGES[family];
          return (
            <li key={`${family}-${account}`}>
              <span className="th-offer-account">{accountName(familyName(family), account)}</span>
              <span className="th-muted">
                {resetsAt ? `Resets ${shortTime(resetsAt)}` : 'Reset time unknown'}
              </span>
              {page && <ExternalLink href={page}>{familyName(family)} usage page</ExternalLink>}
            </li>
          );
        })}
      </ul>
      <div className="th-offer-options">
        {pause.other !== null && (
          <button
            type="button"
            className="th-offer-option"
            disabled={busy !== null}
            onClick={() => void carryOn(pause.other as AccountSet)}
          >
            {continueOnSetLabel(pause.other)}
          </button>
        )}
        {startAt ? (
          <button
            type="button"
            className="th-offer-option"
            disabled={busy !== null}
            onClick={() =>
              void run(
                'wait',
                () => configureThread(source, { taskId, startAtReset: false }),
                'The start was not changed.',
              )
            }
          >
            Cancel the wait
          </button>
        ) : (
          <button
            type="button"
            className="th-offer-option"
            disabled={busy !== null}
            onClick={() =>
              void run(
                'wait',
                () => configureThread(source, { taskId, startAtReset: true }),
                'The start was not changed.',
              )
            }
          >
            {CONNECTION_COPY.waitForReset}
          </button>
        )}
        <button
          type="button"
          className="th-offer-option"
          aria-expanded={byHand}
          disabled={busy !== null}
          onClick={() => setByHand(!byHand)}
        >
          {CONNECTION_COPY.chooseByHand}
        </button>
      </div>
      {startAt && (
        <p>
          Starts at {startTime(startAt.at)} when the {familyName(startAt.family)} window resets.
        </p>
      )}
      {byHand && catalog && choices.length === 0 && (
        <p className="th-muted">No other provider is connected. Connect one in Settings.</p>
      )}
      {byHand && choices.length > 0 && (
        <div className="th-offer-options">
          {choices.map((choice) => (
            <button
              key={choice.family}
              type="button"
              className="th-offer-option"
              title={choice.selection.model}
              disabled={busy !== null}
              onClick={() =>
                void run(
                  choice.family,
                  () =>
                    handoffThread(source, {
                      taskId,
                      selection: choice.selection,
                      reason: 'manual',
                    }),
                  'The thread did not move.',
                )
              }
            >
              <span>Continue on {familyName(choice.family)}</span>
              <span className="th-muted">
                {choice.percent === null ? 'Allowance unknown' : `${choice.percent}% left`}
              </span>
            </button>
          ))}
        </div>
      )}
      {problem && (
        <p className="th-error" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
