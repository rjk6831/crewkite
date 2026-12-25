import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { pathAccess } from './private-path.ts';

/**
 * For tests: the path has exactly this mode. A Windows file has no mode, so there a private one has
 * to be closed to every other user, and one that other users may read claims nothing.
 */
export function assertMode(path: string, mode: number, message?: string): void {
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(path).mode & 0o777, mode, message);
    return;
  }
  if (mode & 0o077) return;
  const access = pathAccess(path);
  assert.ok(access, message ?? 'The access list could not be read.');
  assert.deepEqual([access.sharedRead, access.sharedWrite], [false, false], message);
}
