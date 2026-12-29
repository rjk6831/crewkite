import {
  type AssemblyLineRead,
  AssemblyLineReadSchema,
  LAST_STATION,
  type LandingLevel,
  type Line,
  type LineChange,
  type LineDays,
  type LineNumbers,
  STATIONS,
  type Station,
} from '@crewkite/contracts';
import { read, type ThreadSource } from '../thread/commands.ts';
import { spendText } from '../usage-presentation.ts';

// The words and the drawing of the assembly line. The controller says where a change stands, and
// nothing here works that out a second time.

export const readLine = (source: ThreadSource, days: LineDays): Promise<AssemblyLineRead> =>
  read(source, 'ReadAssemblyLine', { days }, AssemblyLineReadSchema);

export const DAYS: Record<LineDays, string> = {
  1: 'Last day',
  7: 'Last 7 days',
  30: 'Last 30 days',
};

export const STATION: Record<Station, { label: string; says: string }> = {
  build: { label: 'Build', says: 'A model writes the change in its own copy of the project.' },
  review: {
    label: 'Review',
    says: 'The reviewer of the crew reads the change and counts what it finds.',
  },
  fix: {
    label: 'Fix',
    says: 'What a review or a check found is fixed. A change with nothing to fix skips this.',
  },
  checks: {
    label: 'Checks',
    says: 'The rules, the security station and the checks of the project hold the change or let it on.',
  },
  queue: {
    label: 'Queue',
    says: 'The pull request is open. It waits for its turn, so no two changes merge at once.',
  },
  merge: { label: 'Merge', says: 'It is its turn. It merges once the checks on GitHub pass.' },
  watch: { label: 'Watch', says: 'The checks on the base run again with the change in it.' },
  deploy: { label: 'Deploy', says: 'The workflow named in the rules runs on the merge.' },
};

/** `skipped` is a station this change had no need of. */
export type Mark = 'past' | 'here' | 'skipped' | 'ahead';

/** The stations of a line that goes this far. */
export const stationsOf = (level: LandingLevel): Station[] =>
  STATIONS.slice(0, STATIONS.indexOf(LAST_STATION[level]) + 1);

/** How the track of one change draws each station of its line. */
export function track(
  { station, fixes }: Pick<LineChange, 'station' | 'fixes'>,
  level: LandingLevel,
): { station: Station; mark: Mark }[] {
  const stations = stationsOf(level);
  const here = stations.indexOf(station);
  return stations.map((entry, index) => {
    if (index >= here) return { station: entry, mark: index === here ? 'here' : 'ahead' };
    return { station: entry, mark: entry === 'fix' && !fixes ? 'skipped' : 'past' };
  });
}

/** How often the change was fixed, the fix that runs now included. */
export function fixesText({ station, fixes }: Pick<LineChange, 'station' | 'fixes'>): string {
  if (station === 'fix') return fixes > 1 ? `, fix ${fixes}` : '';
  if (!fixes) return '';
  return fixes === 1 ? ', after 1 fix' : `, after ${fixes} fixes`;
}

/** Changes that wait for the person, over every line. */
export const waiting = (read: AssemblyLineRead | null): number =>
  (read?.lines ?? []).flatMap(({ changes }) => changes).filter(({ state }) => state === 'waiting')
    .length;

const DAY = 1440;
/** A length of time in its two largest units, as in `3 h 10 min`. */
export function lengthText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const [size, big, unit, small] =
    minutes < DAY ? ([60, 'h', 1, 'min'] as const) : ([DAY, 'd', 60, 'h'] as const);
  const rest = Math.floor((minutes % size) / unit);
  const parts = [
    minutes >= size && `${Math.floor(minutes / size)} ${big}`,
    rest > 0 && `${rest} ${small}`,
  ].filter(Boolean);
  return parts.join(' ') || 'under 1 min';
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
function tokens(numbers: LineNumbers): string {
  const { tokensIn, tokensOut, tokensInTurns, tokensOutTurns, turns } = numbers;
  if (tokensIn === null && tokensOut === null) return 'Not reported';
  const text = [
    tokensIn !== null && `${compact.format(tokensIn)} in`,
    tokensOut !== null && `${compact.format(tokensOut)} out`,
  ]
    .filter(Boolean)
    .join(', ');
  const said = Math.min(tokensInTurns, tokensOutTurns);
  return said === turns ? text : `${text} (${said} of ${turns} turns)`;
}

/** `wide` is a value of more than one number. */
export type Fact = { label: string; value: string; says: string; wide?: true };
/** What the line did, as the numbers a person can check against the record. */
export function facts(numbers: LineNumbers): Fact[] {
  const { landed, takenBack, held, stopped, firstTime, repaired, entered, medianMs } = numbers;
  const { picked, unread } = numbers;
  const ended = landed + takenBack + held + stopped;
  const fact = (label: string, value: string | number, says: string): Fact => ({
    label,
    value: String(value),
    says,
  });
  return [
    fact('In', entered, 'Changes that got on the line. One that is started again counts once.'),
    fact('Out', landed, 'Changes that went as far as the rules let them.'),
    fact(
      'Right the first time',
      ended ? `${firstTime} of ${ended}` : 'None yet',
      'Landed with no fix and held by no gate, of all changes that came to an end.',
    ),
    fact('Repaired', repaired, 'Landed after a fix, or after a gate held them.'),
    fact('Taken back', takenBack, 'Merged, then taken back by CrewKite or by you.'),
    fact('Held for you', held, 'Did not pass, and wait for your decision.'),
    ...(picked
      ? [
          fact(
            'Spot checks',
            unread ? `${picked}, ${unread} to read` : picked,
            'Picked by chance to wait for you, although every gate let them through.',
          ),
        ]
      : []),
    ...(stopped
      ? [fact('Taken off by you', stopped, 'Stopped, kept out, accepted by hand or deleted.')]
      : []),
    ...(medianMs === null
      ? []
      : [
          fact(
            'Time per change',
            lengthText(medianMs),
            'From the first turn to the end. Half of the landed changes were faster.',
          ),
        ]),
    ...(numbers.turns
      ? [
          {
            ...fact(
              'Tokens',
              tokens(numbers),
              'What the clients reported for the changes that ended.',
            ),
            wide: true as const,
          },
        ]
      : []),
    ...(numbers.spend
      ? [
          {
            ...fact(
              'API cost',
              spendText(numbers.spend),
              'Turns on a subscription or on Local cost none.',
            ),
            wide: true as const,
          },
        ]
      : []),
  ];
}

/** Why nothing moves on this line, or null. */
export const stuck = ({ level, unconfirmed }: Pick<Line, 'level' | 'unconfirmed'>) =>
  unconfirmed ??
  (level === 'off' ? 'Landing is off here now. These changes left the line before that.' : null);
