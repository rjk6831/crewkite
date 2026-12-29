import type { AwayCarry, AwayChange, AwayRead, AwayRecord, AwayStop } from '@crewkite/contracts';
import { shortTime } from '../format-time.ts';
import { stateLabel } from '../landing/model.ts';
import { endings, eventWord, span, summary, wentWell } from './model.ts';
import { passedLine } from './night-pass.ts';

// The report of a time away: what landed in each project, how the threads and loops ended, what a
// restart cut off and what was refused. The page shows it, and it can be copied as text.

export type ProjectNight = { project: string; stop: AwayStop | null; changes: AwayChange[] };

export const changeWord = ({ state, takenBack }: AwayChange): string =>
  takenBack ? 'Taken back' : stateLabel(state);

/** What needs a look before what went well, and the newest first in each. */
const order =
  <Row extends { at: string }>(well: (row: Row) => boolean) =>
  (a: Row, b: Row) =>
    Number(well(a)) - Number(well(b)) || Date.parse(b.at) - Date.parse(a.at);

/** What landing did, by project. A project where it stopped comes first. */
export function byProject({ changes, stops }: Pick<AwayRead, 'changes' | 'stops'>): ProjectNight[] {
  return [...new Set([...stops, ...changes].map(({ project }) => project))].map((project) => ({
    project,
    stop: stops.find((stop) => stop.project === project) ?? null,
    changes: changes
      .filter((change) => change.project === project)
      .sort(order(({ state, takenBack }) => state === 'landed' && !takenBack)),
  }));
}

/** The threads and loops that ended, apart from the changes above. */
export const ended = (record: AwayRecord, changes: AwayChange[]) =>
  endings(record, changes).sort(order(({ event }) => wentWell(event)));

export const CARRIED: Record<AwayCarry['state'], string> = {
  waiting: 'About to go on',
  going: 'Went on',
  held: 'Waits for you',
};
const STEPS = { review: 'review', fix: 'round of fixes', challenge: 'challenge' } as const;

/** Why cut off work is held, or what went on by itself. */
export function carriedLine({ line, what, step, slice, tries }: AwayCarry): string {
  if (line) return line;
  const part =
    what === 'plan'
      ? slice === null
        ? 'The plan'
        : `Slice ${slice}`
      : `The ${step ? STEPS[step] : 'reply'}`;
  return `${part} went on from the last finished step${tries > 1 ? `, ${tries} times` : ''}.`;
}

export const times = (count: number) => (count > 1 ? `${count} times` : 'Once');
export const capital = (line: string) => `${line[0]?.toUpperCase() ?? ''}${line.slice(1)}`;
/** The parts of a summary as one sentence. */
export const sentence = (parts: string[]) => `${capital(parts.join(', '))}.`;

/** The whole report as text, to keep or to send to someone. */
export function reportText(
  record: AwayRecord,
  { changes, moreChanges, stops }: Pick<AwayRead, 'changes' | 'moreChanges' | 'stops'>,
): string {
  const row = (word: string, title: string, at: string, line: string) =>
    `- ${word}: ${title || 'Thread'} (${shortTime(at)}). ${line}`;
  const more = (count: number) => (count ? [`- And ${count} more.`] : []);
  const parts: (readonly [string, readonly string[]])[] = [
    ...byProject({ changes, stops }).map(
      ({ project, stop, changes }) =>
        [
          `Changes in ${project}`,
          [
            ...(stop ? [`- Landing stopped (${shortTime(stop.at)}). ${stop.reason}`] : []),
            ...changes.map((change) =>
              [row(changeWord(change), change.title, change.at, change.line), change.url]
                .filter(Boolean)
                .join(' '),
            ),
          ],
        ] as const,
    ),
    ['More changes', more(moreChanges)],
    [
      'Threads and loops',
      [
        ...ended(record, changes).map(({ event, title, at, line }) =>
          row(eventWord(event), title, at, capital(line)),
        ),
        ...more(record.moreEvents),
      ],
    ],
    [
      'Cut off when CrewKite stopped',
      record.carried.map((entry) =>
        row(CARRIED[entry.state], entry.title, entry.at, carriedLine(entry)),
      ),
    ],
    [
      'Refused, because nobody was here to answer',
      [
        ...record.refused.map(({ count, title, at, question }) =>
          row(times(count), title, at, question),
        ),
        ...more(record.moreRefused),
      ],
    ],
  ];
  const passed = passedLine(record.nightPass, record.morePassProjects);
  return [
    `CrewKite, ${span(record)}\n${sentence(summary(record, changes))}${passed ? ` ${passed}` : ''}`,
    ...parts.flatMap(([title, lines]) => (lines.length ? [`${title}\n${lines.join('\n')}`] : [])),
  ].join('\n\n');
}
