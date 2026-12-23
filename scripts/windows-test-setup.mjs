import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

// A build machine gives its temporary folder by a short name such as RUNNER~1. Git answers with the
// long one, so tests start from that.
process.env.TEMP = process.env.TMP = fs.realpathSync.native(tmpdir());

// Loaded before each test file on Windows, by test.mjs. A test removes its own folder, in the
// temporary folder or `internal`, while
// its database can still be open. macOS and Linux allow that and Windows answers EBUSY or EPERM.
// Such a folder then stays for the machine to clear. Every other removal fails as it always did.
const temporary = [tmpdir(), 'internal'].map((folder) => resolve(folder).toLowerCase());
const remove = fs.rmSync;
fs.rmSync = (path, options) => {
  try {
    return remove(path, options);
  } catch (error) {
    const root =
      typeof path === 'string' && temporary.includes(dirname(resolve(path)).toLowerCase());
    if (root && options?.recursive && ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) return;
    throw error;
  }
};
syncBuiltinESMExports();
