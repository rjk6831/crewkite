import type { DesktopSource } from '@crewkite/client';
import { AnalyticsView } from '../analytics-view.tsx';
import type { ThreadSource } from '../thread/commands.ts';

/**
 * The usage numbers of one project: every thread of it added up, with a row for each thread. The
 * controller derives them from the records it already keeps. A thread has the same numbers in
 * its inspector.
 */
export function ProjectUsageCard({
  source,
  projectId,
  open,
}: {
  source: ThreadSource & Pick<DesktopSource, 'saveAnalytics'>;
  /** The project picked at the top of the Project scope, or empty when there is none. */
  projectId: string;
  /**
   * Whether the Usage section shows. The numbers are read each time it opens, so they are fresh
   * there and nothing is read for a section nobody opened.
   */
  open: boolean;
}) {
  return (
    <section className="st-card" aria-labelledby="settings-project-usage">
      <header className="st-card-head">
        <h2 id="settings-project-usage">Project usage</h2>
        <span className="st-detail">Read from this computer. Nothing is sent anywhere.</span>
      </header>
      <div className="st-rows">
        {!projectId ? (
          <p className="st-hint">No project is registered yet.</p>
        ) : (
          open && (
            <div className="st-row">
              <AnalyticsView
                key={projectId}
                source={source}
                input={{ scope: 'project', projectId }}
              />
            </div>
          )
        )}
      </div>
    </section>
  );
}
