import type { AwayRecord } from '@crewkite/contracts';

const HOUR = 3_600_000;

/**
 * ?preview=1&state=away-on shows a person marked as away, and state=away-over the morning after,
 * with one thread of each kind. The threads are made up.
 */
export function awayPreview(state: string | null, threadId: string): AwayRecord | null {
  if (state !== 'away-on' && state !== 'away-over') return null;
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * HOUR).toISOString();
  const other = (last: string) => `tsk_01J0000000000000000000000${last}`;
  const over = state === 'away-over';
  return {
    since: at(over ? -9 : -1),
    until: at(over ? -0.5 : 8),
    ended: null,
    refused: [
      {
        taskId: threadId,
        title: 'Move the audit log to its own table',
        at: at(-0.8),
        kind: 'other',
        question: 'Fetch https://www.sqlite.org/lang_altertable.html?',
        count: over ? 3 : 1,
      },
    ],
    moreRefused: 0,
    events: over
      ? [
          {
            taskId: threadId,
            title: 'Move the audit log to its own table',
            at: at(-3),
            event: 'finished',
            line: 'The plan is done. 4 of 4 slices finished and their checks passed.',
          },
          {
            taskId: other('A'),
            title: 'Add rate limits to the public API',
            at: at(-5),
            event: 'limit',
            line: 'Slice 3 stopped at a usage limit, and no other family in its set could take over.',
          },
          {
            taskId: null,
            title: 'Dependency updates',
            at: at(-7),
            event: 'finished',
            line: 'The run finished and its checks passed.',
          },
        ]
      : [],
    moreEvents: 0,
    restarts: over ? 1 : 0,
    carried: over
      ? [
          {
            taskId: threadId,
            title: 'Move the audit log to its own table',
            at: at(-6),
            what: 'plan',
            turnId: null,
            step: null,
            slice: null,
            tries: 1,
            state: 'going',
            line: '',
          },
        ]
      : [],
  };
}
