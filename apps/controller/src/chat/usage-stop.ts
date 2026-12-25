import {
  type ChatCatalogEntry,
  type ChatFamily,
  type ChatRole,
  type ChatThread,
  familyName,
  type MeteredFamily,
  MeteredFamilySchema,
  type UsageStop,
  type UsageStopAction,
  windowAppliesTo,
} from '@crewkite/contracts';
import { judgeLine, memberReading, type Verdict } from '../recipes/start-rule.ts';

// Which usage stop a turn runs under and the lines its actions write (ADR 0069). The judge is the
// loop's own, `judgeLine` in the start rule, so a stop and a loop's limit read a reading the same
// way. The chat service waits for the reading and acts; everything here is pure.

/** How long a turn under a stop waits for a usage reading before it pauses. */
export const STOP_READ_MS = 2 * 60_000;
/** How often the wait asks for a reading again, so the 60 second read cooldown passes inside it. */
export const STOP_TICK_MS = 15_000;

/** A stop and whose it is, as the line names it: this thread, the reviewer, or a named builder. */
export type StopSetting = { stop: UsageStop; scope: string };

/** What a stop decided for a turn it kept back. Unknown always pauses, whatever the action. */
export type StopKept = {
  family: MeteredFamily;
  left: number;
  action: UsageStopAction;
  /** Whose stop it is, as the setting names it. */
  scope: string;
  unknown: boolean;
  /** Why, as one sentence: where the provider stands against the stop. */
  why: string;
};

/** What picks a turn's stop beside its role: its plan slice and its named builder. */
export type StopFacts = { slice?: number; builder?: string };

/** A turn's stop facts, with no key for a fact it lacks. */
export const stopFacts = (turn: { slice?: number; builder?: string }): StopFacts => ({
  ...(turn.slice === undefined ? {} : { slice: turn.slice }),
  ...(turn.builder === undefined ? {} : { builder: turn.builder }),
});

const CREW_ROLE: Partial<Record<ChatRole, 'builder' | 'reviewer' | 'challenger' | 'fixer'>> = {
  assistant: 'builder',
  reviewer: 'reviewer',
  challenger: 'challenger',
  fixer: 'fixer',
};

/**
 * The stop a turn on `family` runs under. A named builder's own stop comes first, then the crew
 * role's, then the thread's. A side question and an advisor's turn take the thread's. A plan
 * slice's read-only build runs as an ask, and it is the builder's turn all the same.
 */
export function stopFor(
  thread: Pick<ChatThread, 'usageStops' | 'crew'>,
  turn: { role: ChatRole } & StopFacts,
  family: ChatFamily,
): StopSetting | null {
  if (!MeteredFamilySchema.safeParse(family).success) return null;
  const pick = (stops: readonly UsageStop[] | undefined) =>
    stops?.find((stop) => stop.family === family);
  const crew = thread.crew;
  const role =
    turn.role === 'ask' && turn.slice !== undefined
      ? 'builder'
      : turn.role === 'orchestrator'
        ? 'orchestrator'
        : CREW_ROLE[turn.role];
  if (crew && role === 'builder' && turn.builder) {
    const own = pick(crew.builders?.find((builder) => builder.name === turn.builder)?.usageStops);
    if (own) return { stop: own, scope: turn.builder };
  }
  if (crew && role) {
    const own = pick(crew.members.find((member) => member.role === role)?.usageStops);
    if (own) return { stop: own, scope: `the ${role}` };
  }
  const own = pick(thread.usageStops);
  return own ? { stop: own, scope: 'this thread' } : null;
}

/**
 * A reading of `family` for `model` judged against a stop. `after` as in `judgeLine`, and it
 * holds for every window that limits the model: each window carries its own observed time, and
 * one read before `after` may no longer be the tightest, so the stop reads it as unknown.
 */
export function stopVerdict(
  setting: StopSetting,
  model: string,
  families: readonly ChatCatalogEntry[],
  at: string,
  after: string | null = null,
): Verdict {
  const reading = memberReading(setting.stop.family, model, families);
  const entry = families.find((value) => value.family === setting.stop.family);
  const reported = entry?.remaining.map((window) => window.windowId) ?? [];
  const seen = (entry?.remaining ?? []).flatMap((window) =>
    window.percent !== null && windowAppliesTo(window, model, reported)
      ? [window.observedAt ?? '']
      : [],
  );
  const behind = after !== null && seen.some((value) => !(Date.parse(value) >= Date.parse(after)));
  return judgeLine(
    behind ? { ...reading, observedAt: null } : reading,
    { kind: 'stop', left: setting.stop.left, scope: setting.scope },
    at,
    after,
  );
}

/** Where the provider stands against the stop and whose stop it is, as one sentence. */
export function stopWhy(verdict: Verdict, setting: StopSetting): string {
  const name = familyName[setting.stop.family];
  const stop = `the stop for ${setting.scope} at ${setting.stop.left}% left`;
  return verdict.kind === 'over'
    ? `${name} is at ${verdict.left ?? 0}% left, past ${stop}.`
    : `CrewKite has no current usage reading for ${name}, and ${stop} waits for one.`;
}

/** The same for a provider that itself reported its limit, whatever the last reading says. */
export const limitWhy = (setting: StopSetting) =>
  `${familyName[setting.stop.family]} reached its usage limit, past the stop for ${setting.scope} at ${setting.stop.left}% left.`;

/** The line a pause writes in a thread. */
export const pauseLine = (family: MeteredFamily) =>
  `Paused. No new turn starts on ${familyName[family]}. Lower or clear the stop in Crew, switch provider, or run it when the window resets.`;

/** The line the stop action writes in a thread. */
export const stoppedLine = (kept: StopKept) =>
  `Stopped. ${kept.why} The turn that crossed it finished.`;

/**
 * Why a stop's handoff did not move the work: no taker, or, for a plan slice, an Accept still
 * running.
 */
export const NO_TAKER_WHY = 'No other provider can take this step.';
export const ACCEPTING_WHY = 'Accept is running, so the work stays where it is.';

/** The line a thread writes when no provider can take its message. */
export const NO_TAKER = `Paused. ${NO_TAKER_WHY}`;

/**
 * The line while a turn waits for a reading, written once when its first wait starts. A side
 * question never waits for the turns running on its provider, and its line says so.
 */
export const waitingLine = (family: MeteredFamily, side = false) =>
  side
    ? `Waiting for ${familyName[family]}'s usage reading before the side question. It does not wait for the turns running there.`
    : `Waiting for ${familyName[family]}'s usage reading before the next turn.`;

/** What a side question's kept-back line adds while other turns run on its provider. */
export const sideReading = (family: MeteredFamily) =>
  `The side question judged the newest reading after the last finished turn, so the turns still running on ${familyName[family]} are not in it.`;

/** The line naming writes with no settled result when a stop moves work, or empty for none. */
export const openEffectsLine = (names: readonly string[]) =>
  names.length ? `Writes with no settled result: ${names.join(', ')}. Check them in Changes.` : '';

type Crew = NonNullable<ChatThread['crew']>;
type StopEdit = {
  family: MeteredFamily;
  role?: string;
  builder?: string;
  stop: { left: number; action: UsageStopAction } | null;
};

/** The list with `family`'s stop replaced, or removed for null. An empty list is no list. */
function withStop(
  stops: readonly UsageStop[] | undefined,
  family: MeteredFamily,
  stop: StopEdit['stop'],
): UsageStop[] | undefined {
  const next = (stops ?? []).filter((value) => value.family !== family);
  if (stop) next.push({ family, ...stop });
  return next.length ? next : undefined;
}

/** A crew member or builder with its stops set, and with no key at all when it has none. */
function stopsOn<T extends { usageStops?: UsageStop[] }>(value: T, stops: UsageStop[] | undefined) {
  const { usageStops: _old, ...rest } = value;
  return (stops ? { ...rest, usageStops: stops } : rest) as T;
}

/**
 * A crew sent whole keeps the stops of the roles and named builders it keeps, unless it sets
 * their stops itself. The crew editor sends the crew it last read, so without this an edit made
 * before a stop's edit came back would drop the stop.
 */
export function keepStops(next: Crew | null, before: Crew | null): Crew | null {
  if (!next || !before || next === before) return next;
  return {
    ...next,
    members: next.members.map((member) =>
      member.usageStops !== undefined
        ? member
        : stopsOn(member, before.members.find((old) => old.role === member.role)?.usageStops),
    ),
    ...(next.builders
      ? {
          builders: next.builders.map((builder) =>
            builder.usageStops !== undefined
              ? builder
              : stopsOn(
                  builder,
                  before.builders?.find((old) => old.name === builder.name)?.usageStops,
                ),
          ),
        }
      : {}),
  };
}

/** One stop edit applied to the crew and the thread's own stops, or why it cannot apply. */
export function editStops(
  crew: Crew | null,
  thread: UsageStop[] | undefined,
  edit: StopEdit | undefined,
): { crew: Crew | null; thread: UsageStop[] | undefined } | { error: string } {
  if (!edit) return { crew, thread };
  if (edit.builder !== undefined) {
    const builders = crew?.builders ?? [];
    if (!crew || !builders.some((builder) => builder.name === edit.builder))
      return { error: `The crew has no builder named ${edit.builder}.` };
    return {
      thread,
      crew: {
        ...crew,
        builders: builders.map((builder) =>
          builder.name === edit.builder
            ? stopsOn(builder, withStop(builder.usageStops, edit.family, edit.stop))
            : builder,
        ),
      },
    };
  }
  if (edit.role !== undefined) {
    if (!crew?.members.some((member) => member.role === edit.role))
      return { error: `The crew has no ${edit.role}.` };
    return {
      thread,
      crew: {
        ...crew,
        members: crew.members.map((member) =>
          member.role === edit.role
            ? stopsOn(member, withStop(member.usageStops, edit.family, edit.stop))
            : member,
        ),
      },
    };
  }
  return { crew, thread: withStop(thread, edit.family, edit.stop) };
}
