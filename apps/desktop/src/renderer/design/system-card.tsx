import { ArrowRight } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { formatLocalTime } from '../format-time.ts';
import { type DesignRead, readDesignSystem, type ThreadSource } from '../thread/commands.ts';
import { useDesignSystems } from './context.ts';
import './design.css';

/** "Version 4, saved Nov 18, 2026, 2:02 PM", the line the card and the page share. */
export const versionLine = (record: { version: number; updatedAt: string }) =>
  `Version ${record.version}, saved ${formatLocalTime(record.updatedAt) ?? 'at an unknown time'}`;

/**
 * The design system's place in Settings: which version the project holds, and the way to the
 * Design page, where it is edited, sent to agents and enforced.
 */
export function DesignSystemCard({
  source,
  projectId,
}: {
  source: ThreadSource;
  projectId: string | null;
}) {
  const ids = useId();
  const { open, saved } = useDesignSystems();
  const [read, setRead] = useState<DesignRead | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a save on the Design page asks for a new read
  useEffect(() => {
    setRead(null);
    setNote(null);
    if (!projectId) return;
    let live = true;
    readDesignSystem(source, projectId).then(
      (next) => live && setRead(next),
      (failure: unknown) =>
        live &&
        setNote(
          failure instanceof Error ? failure.message : 'The design system could not be read.',
        ),
    );
    return () => {
      live = false;
    };
  }, [source, projectId, saved]);

  const record = read?.record ?? null;
  return (
    <section className="st-card" aria-labelledby={`${ids}-title`} id="settings-design-system">
      <header className="st-card-head">
        <h2 id={`${ids}-title`}>Design system</h2>
        <span className="st-detail">
          {record ? versionLine(record) : 'Tokens and rules for every writing turn'}
        </span>
      </header>
      {!projectId ? (
        <p className="st-note">Add a project to keep a design system for it.</p>
      ) : (
        <div className="st-rows">
          <div className="st-row">
            <div className="st-field">
              <span className="st-name">Design page</span>
              <small className="st-hint">
                {note ??
                  (!read
                    ? 'Reading the design system.'
                    : record
                      ? `${record.path}. ${record.delivery ? 'Writing turns get it.' : 'Writing turns do not get it.'} Enforcement is ${record.enforcement}.`
                      : 'No design system for this project yet.')}
              </small>
            </div>
            <div className="st-controls">
              <button
                type="button"
                className="button secondary"
                onClick={() => open({ projectId })}
              >
                Open Design
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
