import { type LandingFinding, type LandingPolicy, MAX_LANDING_FINDINGS } from '@crewkite/contracts';
import { committedReader } from '../host/source.ts';
import { type LandingChange, pushedCommits, readChange, sideText } from './change.ts';
import { clean, findingsIn, secretIn } from './gate.ts';
import { checkFiles } from './runs.ts';

// Reads what a landing would send. The files that differ from the base are not all of it: a push
// sends every commit on the way there, so a key that one commit adds and the next takes out is on
// GitHub all the same. Each commit is therefore held to the same rules as the whole.

/** The largest program of a check that is followed to the files it names. */
const PROGRAM_BYTES = 1024 * 1024;

export type Push = {
  repository: string;
  /** The commit of the base the change is read against. */
  from: string;
  commit: string;
  change: LandingChange;
  policy: LandingPolicy;
  /** The commands of the landing's checks, with the scripts behind them. */
  commands: readonly string[];
  /** The files that loops of the project take their work from. */
  lists: ReadonlySet<string>;
};

/** Everything that waits for the person, cut to what a record holds. `more` counts the rest. */
export function judgePush(push: Push): { findings: LandingFinding[]; more: number } {
  const { repository, from, commit, change, policy, commands, lists } = push;
  const side = (oid: string) => sideText(repository, oid);
  const checks = checkFiles(
    committedReader(repository, from, PROGRAM_BYTES),
    commands,
    change.files.map(({ path }) => path),
  );
  const found = findingsIn({ change, policy, checks, lists, side, whole: true });
  const known = new Set(found.map(({ rule, path }) => `${rule}\0${path}`));
  const commits = pushedCommits(repository, from, commit);
  if (!commits)
    found.push({
      rule: 'size',
      path: null,
      detail: 'The branch holds more commits than one landing reads.',
    });
  for (const { id, parent, message } of commits ?? []) {
    const name = `Commit ${id.slice(0, 7)}`;
    const secret = message.split('\n').map(secretIn).find(Boolean);
    if (secret)
      found.push({ rule: 'secret', path: null, detail: `${name} has a message with ${secret}.` });
    if (parent === from && id === commit) continue;
    for (const { rule, path, detail } of findingsIn({
      change: readChange(repository, parent, id),
      policy,
      checks,
      lists,
      side,
      whole: false,
    })) {
      if (known.has(`${rule}\0${path}`)) continue;
      known.add(`${rule}\0${path}`);
      found.push({ rule, path, detail: clean(`${name} would be pushed too. ${detail}`, 300) });
    }
  }
  return {
    findings: found.slice(0, MAX_LANDING_FINDINGS),
    more: Math.max(0, found.length - MAX_LANDING_FINDINGS),
  };
}
