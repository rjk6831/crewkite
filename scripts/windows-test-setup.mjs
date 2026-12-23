import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

// Loaded before each test file on Windows, by test.mjs. A test removes its temporary folder while
// its database can still be open. macOS and Linux allow that and Windows answers EBUSY or EPERM.
// Such a folder then stays for the machine to clear. Every other removal fails as it always did.
const temporary = resolve(tmpdir()).toLowerCase();
const remove = fs.rmSync;
fs.rmSync = (path, options) => {
  try {
    return remove(path, options);
  } catch (error) {
    const root = typeof path === 'string' && dirname(resolve(path)).toLowerCase() === temporary;
    if (root && options?.recursive && ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) return;
    throw error;
  }
};
syncBuiltinESMExports();
