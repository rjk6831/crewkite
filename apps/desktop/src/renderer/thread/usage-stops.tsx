import {
  type ChatModelSelection,
  type ChatThread,
  type MeteredFamily,
  USAGE_STOP_OVERSHOOT,
  type UsageForecastEntry,
  type UsageStop,
  type UsageStopAction,
  UsageStopActionSchema,
  usageForecastLine,
} from '@crewkite/contracts';
import { Fragment, useEffect, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { Select } from '../select.tsx';
import { FAMILY_DISPLAY_ORDER } from '../usage-presentation.ts';
import { readUsageForecast, setUsageStop, type ThreadSource } from './commands.ts';
import { InfoMark } from './role-info.tsx';
import { type StopNotes, stopNoteId } from './usage-stop-notes.ts';

// Usage stops and the usage forecast (ADR 0069). The controller keeps the stops and computes the
// forecast from turns it measured. The desktop sets one stop per edit and prints the forecast with
// the shared contracts line, so it reads the same as the command line.

/** The providers with a metered allowance, in the order a person sees providers everywhere. */
export const METERED: readonly MeteredFamily[] = FAMILY_DISPLAY_ORDER.filter(
  (family): family is MeteredFamily => family !== 'local',
);
const isMetered = (family: string): family is MeteredFamily =>
  (METERED as readonly string[]).includes(family);

/** The left a new stop starts at, when nothing above it sets one. */
const START_LEFT = 5;
const actions: { id: UsageStopAction; label: string }[] = [
  { id: 'pause', label: 'Pause' },
  { id: 'handoff', label: 'Hand off' },
  { id: 'stop', label: 'Stop' },
];
export const SAVED_CREW_STOPS = 'Stops belong to this thread. A saved crew keeps none.';
/** What the three actions do, for the mark beside the section's first line. */
const actionInfo = {
  name: 'Pause, Hand off and Stop',
  text: 'Pause starts no new turn on that provider and holds the queue. Hand off moves the work to the next provider, even with automatic handoff off. Stop ends a plan on every provider once its open turns finish. In a thread with no plan, Stop holds the queue like Pause.',
};

/** What a role with no stop of its own runs under, in the words its select shows. */
export const inheritedStop = (stop: UsageStop | undefined) =>
  stop
    ? `Same as the thread: ${actionName(stop.action).toLowerCase()} at ${stop.left}%`
    : 'Same as the thread: no stop';

const actionName = (id: UsageStopAction) => actions.find((action) => action.id === id)?.label ?? id;

/** Every stop a thread holds: its own, each crew role's and each named builder's. */
export function threadStops(thread: ChatThread | null): UsageStop[] {
  const crew = thread?.crew;
  return [
    ...(thread?.usageStops ?? []),
    ...(crew?.members.flatMap((member) => member.usageStops ?? []) ?? []),
    ...(crew?.builders?.flatMap((builder) => builder.usageStops ?? []) ?? []),
  ];
}

/** The crew control's words for the stops: one stop names its line, more are counted. */
export function stopsNote(stops: readonly UsageStop[]): string | null {
  if (stops.length === 0) return null;
  return stops.length === 1 ? `stop at ${stops[0].left}% left` : `${stops.length} stops`;
}

/**
 * The forecast lines of one read, keyed by provider. A read runs when `key` changes and not while
 * it is null, so a caller decides what makes the forecast stale, such as a finished turn, an
 * edited stop or another model picked. `selection` is the model the next send goes to, when the
 * caller knows it. The last answer stays in view while the next read runs. A refused read shows
 * no line, since a forecast nobody computed has nothing to say.
 */
export function useUsageForecast(
  source: ThreadSource,
  taskId: string | null,
  plan: boolean,
  key: string | null,
  selection: ChatModelSelection | null = null,
): UsageForecastEntry[] {
  const [entries, setEntries] = useState<UsageForecastEntry[]>([]);
  // The key names the selection, so the read runs again when it changes.
  const chosen = useRef(selection);
  chosen.current = selection;
  useEffect(() => {
    if (!taskId || key === null) return;
    let live = true;
    readUsageForecast(source, taskId, plan, chosen.current).then(
      (forecast) => {
        if (live) setEntries(forecast.entries);
      },
      () => {
        if (live) setEntries([]);
      },
    );
    return () => {
      live = false;
    };
  }, [source, taskId, plan, key]);
  return key === null ? [] : entries;
}

/** The forecast lines for one provider, in the order the controller sent them. */
export const forecastLines = (entries: readonly UsageForecastEntry[], family: string) =>
  entries.filter((entry) => entry.family === family).map(usageForecastLine);

/** Every provider's forecast lines, in display order. */
export const allForecastLines = (entries: readonly UsageForecastEntry[]) =>
  METERED.flatMap((family) => forecastLines(entries, family));

export type StopEdit = { left: number; action: UsageStopAction } | null;

/**
 * One provider's stop as a sentence with two fields: "When Anthropic reaches [5]% left: [Pause]".
 * With no stop set the percent is blank, so the row never reads as a stop in force, and each choice
 * names the percent it would set. The percent applies once an action is picked, so a person can set
 * either first. A percent out of range goes back to the one in force.
 */
function StopRow({
  id,
  family,
  stop,
  startLeft,
  empty,
  scope,
  describedBy,
  onChange,
}: {
  id: string;
  family: MeteredFamily;
  stop: UsageStop | undefined;
  startLeft: number;
  /** The choice that sets no stop here. */
  empty: string;
  /** Goes before the group's name for a screen reader, such as the role the stop belongs to. */
  scope: string;
  /** The id of a note beside the row, which a screen reader reads with the stop. */
  describedBy?: string;
  onChange: (edit: StopEdit) => void;
}) {
  const name = familyName(family);
  const shown = stop?.left ?? startLeft;
  const inForce = stop ? String(stop.left) : '';
  const [typed, setTyped] = useState(inForce);
  // Enter and the blur after it both commit, and the stop in view moves only when the controller
  // answers, so a percent already sent is not sent twice.
  const sent = useRef<number | null>(null);
  useEffect(() => {
    sent.current = null;
    setTyped(inForce);
  }, [inForce]);
  const value = Number(typed);
  const left = Number.isInteger(value) && value >= 1 && value <= 99 ? value : null;
  function commit() {
    if (left === null) return setTyped(inForce);
    if (!stop || left === stop.left || left === sent.current) return;
    sent.current = left;
    onChange({ left, action: stop.action });
  }
  return (
    <fieldset
      className="th-stop-row"
      aria-label={`${scope}${name} usage stop`}
      aria-describedby={describedBy}
    >
      <label className="th-stop-words" htmlFor={`${id}-left`}>
        {stop ? `When ${name} reaches` : `Stop for ${name} at`}
      </label>
      <span className="th-stop-amount">
        <input
          id={`${id}-left`}
          className="th-stop-left"
          type="number"
          inputMode="numeric"
          min={1}
          max={99}
          step={1}
          value={typed}
          aria-invalid={(typed !== '' && left === null) || undefined}
          onChange={(event) => setTyped(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            commit();
          }}
        />
        <label className="th-stop-words" htmlFor={`${id}-left`}>
          {stop ? '% left:' : '% left'}
        </label>
      </span>
      <Select
        aria-label={`When ${name} reaches ${left ?? shown}% left`}
        value={stop?.action ?? ''}
        onChange={(event) => {
          const action = UsageStopActionSchema.safeParse(event.target.value).data;
          onChange(action ? { left: left ?? shown, action } : null);
        }}
      >
        <option value="">{empty}</option>
        {actions.map((action) => (
          <option key={action.id} value={action.id}>
            {stop ? action.label : `${action.label} at ${left ?? shown}% left`}
          </option>
        ))}
      </Select>
    </fieldset>
  );
}

/**
 * Sends one stop edit and reports a refusal in the Crew tab's note. The controls stay enabled while
 * it runs, so focus stays where the person left it, and each edit names its whole stop.
 */
export const stopEditor =
  (source: ThreadSource, taskId: string, onNote: (note: string | null) => void) =>
  (input: Parameters<typeof setUsageStop>[2]) =>
    void setUsageStop(source, taskId, input).then(
      () => onNote(null),
      (failure: unknown) =>
        onNote(failure instanceof Error ? failure.message : 'The stop was not saved.'),
    );

/**
 * The thread's stops in the Crew tab: one row per metered provider, the provider's forecast for
 * the next send under its row, and the overshoot line once.
 */
export function ThreadStops({
  id,
  thread,
  entries,
  notes = {},
  onEdit,
}: {
  id: string;
  thread: ChatThread;
  entries: readonly UsageForecastEntry[];
  /** A provider's note, such as why it has no allowance to count down. */
  notes?: StopNotes;
  onEdit: (family: MeteredFamily, stop: StopEdit) => void;
}) {
  return (
    <fieldset className="th-stops">
      <legend>Usage stops</legend>
      <p className="th-muted">
        A stop acts between turns. {USAGE_STOP_OVERSHOOT} A low line such as 1% can run out before
        that turn ends. <InfoMark {...actionInfo} />
      </p>
      <p className="th-muted">
        These cover the whole thread. A role with a stop of its own, set under its model, uses that
        one.
      </p>
      {METERED.map((family) => (
        <div key={family} className="th-stop">
          <StopRow
            id={`${id}-${family}`}
            family={family}
            stop={thread.usageStops?.find((stop) => stop.family === family)}
            startLeft={START_LEFT}
            empty="No stop"
            scope="Thread: "
            describedBy={notes[family] ? stopNoteId(`${id}-${family}`) : undefined}
            onChange={(stop) => onEdit(family, stop)}
          />
          {notes[family] && (
            <p id={stopNoteId(`${id}-${family}`)} className="th-muted th-stop-note">
              {notes[family]}
            </p>
          )}
          {forecastLines(entries, family).map((line) => (
            <p key={line} className="th-muted th-stop-forecast">
              {line}
            </p>
          ))}
        </div>
      ))}
      <p className="th-muted">{SAVED_CREW_STOPS}</p>
    </fieldset>
  );
}

/**
 * The stop of one crew role or named builder, on the provider it runs on, plus any provider it
 * still holds a stop for after its model moved. With none of its own it uses the thread's stop.
 */
export function RoleStops({
  id,
  label,
  family,
  stops,
  thread,
  notes = {},
  onEdit,
}: {
  id: string;
  /** The role's or builder's name, for the controls' accessible names. */
  label: string;
  family: string;
  stops: readonly UsageStop[];
  thread: ChatThread;
  notes?: StopNotes;
  onEdit: (family: MeteredFamily, stop: StopEdit) => void;
}) {
  const families = [
    ...new Set([...(isMetered(family) ? [family] : []), ...stops.map((stop) => stop.family)]),
  ];
  if (families.length === 0) return null;
  const threadStop = (each: string) => thread.usageStops?.find((stop) => stop.family === each);
  return (
    <div className="th-stop-role">
      {families.map((each) => (
        <Fragment key={each}>
          <StopRow
            id={`${id}-${each}`}
            family={each}
            stop={stops.find((stop) => stop.family === each)}
            startLeft={threadStop(each)?.left ?? START_LEFT}
            empty={inheritedStop(threadStop(each))}
            scope={`${label}: `}
            describedBy={notes[each] ? stopNoteId(`${id}-${each}`) : undefined}
            onChange={(stop) => onEdit(each, stop)}
          />
          {notes[each] && (
            <p id={stopNoteId(`${id}-${each}`)} className="th-muted th-stop-note">
              {notes[each]}
            </p>
          )}
        </Fragment>
      ))}
    </div>
  );
}
