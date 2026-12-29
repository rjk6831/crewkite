import {
  type NightPassChoice,
  type NightPassProject,
  type NightPassRead,
  NightPassReadSchema,
  OpenNightPassPayloadSchema,
} from '@crewkite/contracts';
import { shortTime } from '../format-time.ts';
import { type AwaySource, clock, send, some } from './model.ts';

/** Keep the rules and loop versions the person saw when they checked each box. */
export type Picks = Record<string, NightPassProject>;

export const pickProject = ({ projectId, rules }: NightPassChoice): NightPassProject => ({
  projectId,
  rules,
  loops: [],
  takeBack: true,
});

export async function readPass(source: AwaySource): Promise<NightPassRead> {
  const data = await send(source, { command: 'ReadNightPass', payload: {} });
  const { kind: _kind, ...rest } = (data ?? {}) as Record<string, unknown>;
  return NightPassReadSchema.parse(rest);
}

/** The picks as the pass names them. What cannot be covered now, or is gone, is left out. */
export const passProjects = (choices: NightPassChoice[], picks: Picks): NightPassProject[] =>
  choices.flatMap(({ projectId, rules, held, loops }) => {
    const named = picks[projectId];
    if (!named || held || named.rules !== rules) return [];
    return [
      {
        projectId,
        rules,
        loops: loops
          .filter(({ recipeId, versionHash }) =>
            named.loops.some(
              (loop) => loop.recipeId === recipeId && loop.versionHash === versionHash,
            ),
          )
          .map(({ recipeId, versionHash }) => ({ recipeId, versionHash })),
        takeBack: named.takeBack,
      },
    ];
  });

/** Opens a pass until this time. The app asks the person first, outside the page. */
export async function openPass(source: AwaySource, until: string, projects: NightPassProject[]) {
  const payload = OpenNightPassPayloadSchema.parse({ until, projects, again: null });
  await send(source, { command: 'OpenNightPass', payload, expectedRevision: 0 });
}

export async function closePass(source: AwaySource): Promise<void> {
  await send(source, { command: 'CloseNightPass', payload: {}, expectedRevision: 0 });
}

/** Where a project's changes go, and why they cannot now. */
export const choiceLine = ({ into, level, held }: NightPassChoice): string =>
  held ?? `Merges into ${into}${level === 'deploy' ? ', then deploys' : ''}`;

/** What the way back does, by what a merge may start. */
export const BACK_LABEL = 'Take a merge back when it breaks the base';
export const backLine = ({ level }: Pick<NightPassChoice, 'level'>): string =>
  `CrewKite merges a pull request that undoes it${level === 'deploy' ? ' and deploys again' : ''}. The project pauses either way.`;

export const loopLine = ({ name, next }: NightPassChoice['loops'][number]): string =>
  `The loop ${name}${next ? `, next ${shortTime(next)}` : ''}`;

const list = (names: string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** A project drops out of the choices when its rules stop allowing merges. The pass keeps its ID. */
export function passLine({ pass, choices }: NightPassRead): string | null {
  if (!pass) return null;
  const names: string[] = [];
  const changed: string[] = [];
  const held: string[] = [];
  let missing = 0;
  for (const { projectId, rules } of pass.projects) {
    const choice = choices.find((entry) => entry.projectId === projectId);
    if (!choice) missing++;
    else if (choice.rules !== rules) changed.push(choice.name);
    else if (choice.held) held.push(choice.name);
    else names.push(choice.name);
  }
  const until = clock(pass.until);
  const lines = [
    names.length
      ? `A night pass lets changes land in ${list(names)} until ${until}.`
      : `A night pass is open until ${until}.`,
  ];
  if (changed.length)
    lines.push(`The rules changed in ${list(changed)}. This pass no longer applies there.`);
  if (held.length) lines.push(`Landing is on hold in ${list(held)}.`);
  if (missing)
    lines.push(`The pass names ${some(missing, 'project')} no longer listed for merging.`);
  return lines.join(' ');
}

/** What a pass did in the time away that is over, or null. */
export function passedLine(names: string[], more = false): string | null {
  if (!names.length) return null;
  const line = `A night pass let changes land in ${list(names)}.`;
  return more ? `${line} The report leaves out further projects.` : line;
}
