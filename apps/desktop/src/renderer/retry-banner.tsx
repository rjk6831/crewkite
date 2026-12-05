import type { CommandResult } from '@crewkite/contracts';
import { AlertTriangle, Check, X } from 'lucide-react';
import { useState } from 'react';
import { Dialog } from './components.tsx';

// The changes a person makes most often get their own words. Any other reads from its name.
const NAMES: Record<string, string> = {
  RenameChatThread: 'Renaming the thread',
  SendChatMessage: 'Sending the message',
  ConfigureChatThread: 'Saving the thread setting',
  RegisterProject: 'Adding the project',
  AcceptChatChanges: 'Accept',
  DiscardChatChange: 'Discarding the file change',
  RetryChatTurn: 'Running the message again',
};

/** The held change in words, such as "Renaming the thread" for RenameChatThread. */
export function heldName(command: string): string {
  const named = NAMES[command];
  if (named) return named;
  const words = command.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return `The ${words} change`;
}

/**
 * How a retry ended, in one line. Only a second lost answer keeps the change held, so the other
 * lines name the change, because the banner no longer does.
 */
export function retryLine(command: string, result: CommandResult | null): string {
  if (!result || result.outcome === 'applied' || result.outcome === 'already-applied')
    return `${heldName(command)} went through.`;
  if (result.outcome === 'outcome-unknown')
    return 'Still no answer. Check the thread, then retry or discard.';
  return `${heldName(command)} did not apply. ${result.next ?? 'Nothing changed.'}`;
}

/**
 * The window holds a change whose answer never came and refuses most other changes until it is
 * settled. Retry sends the same change again and says how it ended. Discard drops it after a
 * confirm that names it, sends nothing and changes no controller record.
 */
export function RetryBanner({
  held,
  disabled,
  retry,
  discard,
}: {
  held: string | null;
  disabled: boolean;
  retry: () => Promise<CommandResult | null>;
  discard: (command: string) => Promise<void>;
}) {
  // A line belongs to the change it was written for. A new hold starts without one.
  const [line, setLine] = useState<{ held: string; text: string; settled?: boolean } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const current = line && (!held || line.held === held) ? line : null;
  const shown = current?.text ?? null;
  if (!held && !shown) return null;
  async function send(name: string) {
    try {
      const result = await retry();
      const settled =
        !result || result.outcome === 'applied' || result.outcome === 'already-applied';
      setLine({ held: name, text: retryLine(name, result), settled });
    } catch (error) {
      setLine({
        held: name,
        text: error instanceof Error ? error.message : 'The retry did not start.',
      });
    }
  }
  async function drop(name: string) {
    setFailure(null);
    try {
      await discard(name);
      setConfirming(null);
      setLine({
        held: name,
        text: `${heldName(name)} was discarded. CrewKite will not send it again.`,
        settled: true,
      });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The change was not discarded.');
    }
  }
  return (
    <>
      <div className="recovery-banner" role="status">
        {!held && current?.settled ? (
          <Check size={15} aria-hidden="true" />
        ) : (
          <AlertTriangle size={15} aria-hidden="true" />
        )}
        <span>
          {held
            ? `${heldName(held)} got no answer from the controller. Retry sends the same change again.`
            : shown}
          {held && shown ? ` ${shown}` : ''}
        </span>
        {held ? (
          <>
            <button
              type="button"
              className="button secondary"
              disabled={disabled}
              onClick={() => void send(held)}
            >
              Retry exact command
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                setFailure(null);
                setConfirming(held);
              }}
            >
              Discard
            </button>
          </>
        ) : (
          <button
            type="button"
            className="icon-button"
            aria-label="Dismiss"
            onClick={() => setLine(null)}
          >
            <X size={14} />
          </button>
        )}
      </div>
      {confirming && (
        <Dialog title="Discard held change" onClose={() => setConfirming(null)}>
          <div className="rail-delete">
            <p>Discard {heldName(confirming).toLowerCase()}?</p>
            <p className="muted">
              CrewKite stops holding this change and will not send it again. If it reached the
              controller, the thread already shows it.
            </p>
            {failure && (
              <p className="rail-delete-error" role="alert">
                {failure}
              </p>
            )}
          </div>
          <div className="dialog-footer">
            <button type="button" className="button secondary" onClick={() => setConfirming(null)}>
              Cancel
            </button>
            <button type="button" className="button stop" onClick={() => void drop(confirming)}>
              Discard change
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
