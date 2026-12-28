import { groupAbsent } from './process-group.ts';

// The process groups that run the project's own code: checks, previews, saved commands and the
// workers. Such code runs as the person, so while one is alive a request that names the controller's
// token may be the code's and not the person's. A group stays listed until the system says that
// none of its processes is left, which includes one that outlived the command it came from.
const groups = new Set<number>();

export function runsProjectCode(group: number): void {
  if (group > 0) groups.add(group);
}

export function projectCodeRuns(): boolean {
  for (const group of groups) if (groupAbsent(group)) groups.delete(group);
  return groups.size > 0;
}
