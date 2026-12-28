import type { LandingFinding } from '@crewkite/contracts';
import type { PackageChange } from '../github/effects.ts';
import type { LandingChange } from './change.ts';
import { clean, isManifest } from './gate.ts';
import { type LockRead, readLock } from './locks.ts';

// What GitHub's advisories say of the packages a change installs, for the rule that lets new ones
// land where no hole is known. The gate holds a package.json that asks for more than its lock file
// has, so the lock files are all there is to ask about.

export type PackageFile = { path: string; read: LockRead };
/** The files of a change that decide which packages are installed, and what each one adds. */
export const packageFiles = (
  { files }: LandingChange,
  side: (oid: string) => string | null,
): PackageFile[] =>
  files
    .filter(({ path }) => isManifest(path))
    .map(({ path, oldOid, newOid }) => ({
      path,
      read: readLock(path, side(oldOid), side(newOid)),
    }));

/** What keeps the packages of a change from landing, by what GitHub said of them. */
export function packageFindings(
  files: readonly PackageFile[],
  changes: readonly PackageChange[],
): LandingFinding[] {
  const added = changes.filter((change) => change.added);
  const finding = (path: string, detail: string): LandingFinding => ({
    rule: 'dependencies',
    path: clean(path, 1024),
    detail: clean(detail, 300),
  });
  return [
    ...added.flatMap(({ manifest, name, version, holes }) =>
      holes.map(({ id, severity, summary }) =>
        finding(manifest, `${name} ${version} has a known hole, ${id} (${severity}). ${summary}`),
      ),
    ),
    ...files.flatMap(({ path, read }) => {
      if ('reason' in read) return [finding(path, read.reason)];
      const named = new Set(
        added
          .filter(({ manifest }) => manifest.replace(/^\/+/, '') === path)
          .map(({ name, version }) => `${name}@${version}`),
      );
      // GitHub reads the file with a reader of its own. A package it did not see has no answer.
      const unseen = read.added.find((id) => !named.has(id));
      return unseen === undefined
        ? []
        : [finding(path, `GitHub did not name ${unseen}, so nothing says it is safe.`)];
    }),
  ];
}
