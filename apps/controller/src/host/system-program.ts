import { realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { changedByOthers } from '@crewkite/client/private-path';
import { programFile } from '@crewkite/client/windows-host';

/**
 * The computer's own copy of a tool. macOS and Linux keep it in /usr/bin. Windows ships none, so it
 * is the first one on the path that other users cannot change, in a folder they cannot change. The
 * Microsoft Store leaves empty stand-ins on the path, which are passed over.
 */
export function systemProgram(name: string): string {
  if (process.platform !== 'win32') return join('/usr/bin', name);
  // Python on Windows is installed as python.exe.
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute))
    for (const file of name === 'python3' ? ['python3', 'python'] : [name])
      try {
        const path = realpathSync(join(directory, programFile(file)));
        const state = statSync(path);
        if (!state.isFile() || state.size === 0) continue;
        if (changedByOthers(path, state) || changedByOthers(dirname(path), statSync(dirname(path))))
          continue;
        return path;
      } catch {}
  throw Error(`Could not find ${name} on this computer.`);
}
