import { chmodSync, copyFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Write a script a test starts as a program, and return the path that starts it. Windows starts no
 * script by its first line, so there a small program beside it does (scripts/build-windows-helper.mjs
 * builds it).
 */
export function writeProgram(path: string, source: string, mode = 0o755): string {
  writeFileSync(path, source);
  chmodSync(path, mode);
  if (process.platform !== 'win32') return path;
  const started = `${path}.exe`;
  copyFileSync(
    fileURLToPath(new URL('../../../out/crewkite-test-shim.exe', import.meta.url)),
    started,
  );
  return started;
}
