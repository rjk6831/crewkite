import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The name a test program goes by on this computer: `git`, or `git.exe` on Windows. */
export const programName = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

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
}
