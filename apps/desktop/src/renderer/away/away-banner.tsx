import type { AwayRead } from '@crewkite/contracts';
import { Sunrise, X } from 'lucide-react';
import { useState } from 'react';
import { type AwaySource, clock, comeBack, summary, unread } from './model.ts';
import { sentence } from './report.ts';

/**
 * One line over every page. While the person is marked as away it says so, since a person who is
 * here would wonder why nothing asks. Afterwards it says what happened, until they close it.
 */
export function AwayBanner({
  source,
  read,
  refresh,
  seen,
  onSeen,
  onOpen,
}: {
  source?: AwaySource;
  read: AwayRead | null;
  refresh: () => Promise<void>;
  /** The start of the last time away whose summary was closed. */
  seen: string | null;
  onSeen: (since: string) => void;
  onOpen: () => void;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  if (!read || !source) return null;
  const over = unread(read, seen);
  const active = read.active ? read.record : null;
  if (!active && !over) return null;
  const back = () =>
    comeBack(source).then(
      () => {
        setFailure(null);
        return refresh();
      },
      (error: unknown) => setFailure(error instanceof Error ? error.message : 'It did not end.'),
    );
  return (
    <div className="recovery-banner" role="status">
      <Sunrise size={15} aria-hidden="true" />
      <span>
        {active
          ? `Away until ${clock(active.until)}. Questions your permissions do not cover are refused.`
          : over && `While you were away: ${sentence(summary(over, read.changes))}`}
        {failure && ` ${failure}`}
      </span>
      {active ? (
        <button type="button" className="button secondary" onClick={() => void back()}>
          I am back
        </button>
      ) : (
        over && (
          <>
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                onSeen(over.since);
                onOpen();
              }}
            >
              See what happened
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss"
              onClick={() => onSeen(over.since)}
            >
              <X size={14} />
            </button>
          </>
        )
      )}
    </div>
  );
}
