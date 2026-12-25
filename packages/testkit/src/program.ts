import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The name a test program goes by on this computer: `git`, or `git.exe` on Windows. */
export const programName = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/**
 * Give a path the access a mode describes. A Windows file has an access list, so there the mode's
 * group and other bits decide what everyone may do (S-1-1-0 is Everyone in any language), and a
 * mode the owner may not write denies it.
 */
export function setMode(path: string, mode: number): void {
  if (process.platform !== 'win32') {
    chmodSync(path, mode);
    return;
  }
  const list = (...args: string[]) => execFileSync('icacls', [path, ...args], { stdio: 'pipe' });
  list('/remove', '*S-1-1-0');
  const everyone = [mode & 0o044 && 'RD', mode & 0o022 && 'WD,AD'].filter(Boolean);
  if (everyone.length) list('/grant', `*S-1-1-0:(${everyone.join(',')})`);
  else if (!(mode & 0o200)) list('/deny', '*S-1-1-0:(WD,AD)');
}

/** The script `writeProgram` wrote: the file itself, or on Windows the one beside the starter. */
export const programScript = (path: string) =>
  process.platform === 'win32' ? path.replace(/\.exe$/, '') : path;

/**
 * Write a script a test starts as a program. Windows starts no script by its first line, so there
 * `path` ends in `.exe`, the script goes beside it and a small program starts it
 * (scripts/build-windows-helper.mjs builds that). The script's bytes also follow the program's own,
 * so two scripts never share a digest.
 */
export function writeProgram(path: string, source: string, mode = 0o755): void {
  if (process.platform !== 'win32') {
    writeFileSync(path, source, { mode });
    chmodSync(path, mode);
    return;
  }
  if (!path.endsWith('.exe')) throw new Error('A Windows test program needs programName().');
  writeFileSync(path.slice(0, -4), source);
  const shim = readFileSync(
    fileURLToPath(new URL('../../../out/crewkite-test-shim.exe', import.meta.url)),
  );
  writeFileSync(path, Buffer.concat([shim, Buffer.from(source)]));
  if (mode & 0o022) setMode(path, mode);
}
