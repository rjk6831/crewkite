import type { ChatLanding } from '@crewkite/contracts';
import { useState } from 'react';
import { ExternalLink } from '../external-link.tsx';
import type { ThreadSource } from '../thread/commands.ts';
import { startLanding, stopLanding } from './commands.ts';
import { landingLine, landingRuns, stateLabel } from './model.ts';
import './landing.css';

/**
 * The thread's landing over the composer, while it runs, waits for the person or is kept out.
 * One that landed says so in the thread itself. Stop works at any moment, and the controller asks
 * again before each write, so nothing goes out after it answers.
 */
export function LandingStrip({
  source,
  taskId,
  landing,
  busy: running,
}: {
  source: ThreadSource;
  taskId: string;
  landing: ChatLanding | null | undefined;
  /** A turn runs in the thread, so nothing can start. */
  busy: boolean;
}) {
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  if (!landing || landing.state === 'landed') return null;
  const send = async (work: () => Promise<unknown>) => {
    setSending(true);
    setRefused(null);
    try {
      await work();
    } catch (error) {
      setRefused(error instanceof Error ? error.message : 'The request was not accepted.');
    } finally {
      setSending(false);
    }
  };
  const live = landingRuns(landing);
  return (
    <section className="ld-strip" aria-label="Landing">
      <span className={`ld-state is-${live ? 'running' : landing.state}`}>
        {live ? 'Landing' : stateLabel(landing.state)}
      </span>
      <p role="status">{landingLine(landing)}</p>
      {landing.url && <ExternalLink href={landing.url}>Open on GitHub</ExternalLink>}
      {live ? (
        <button
          type="button"
          className="th-button"
          disabled={sending}
          onClick={() => void send(() => stopLanding(source, taskId))}
        >
          Stop landing
        </button>
      ) : (
        <>
          <button
            type="button"
            className="th-button"
            disabled={sending || running}
            title={running ? 'Start when the reply ends.' : undefined}
            onClick={() => void send(() => startLanding(source, taskId))}
          >
            {landing.state === 'held' ? 'Try again' : 'Land this thread'}
          </button>
          {landing.state === 'held' && (
            <button
              type="button"
              className="th-button"
              disabled={sending}
              title="Later changes in this thread wait for you too."
              onClick={() => void send(() => stopLanding(source, taskId))}
            >
              Keep out
            </button>
          )}
        </>
      )}
      {refused && (
        <p className="th-error" role="alert">
          {refused}
        </p>
      )}
    </section>
  );
}
