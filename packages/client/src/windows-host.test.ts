import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWindowsPrivateDirectory, windowsAccess } from './windows-host.ts';

const windowsOnly = { skip: process.platform !== 'win32' };
// Well-known IDs, since the names change with the Windows language.
const EVERYONE = '*S-1-1-0';
const USERS = '*S-1-5-32-545';
const grant = (path: string, entry: string) =>
  execFileSync('icacls', [path, '/grant', entry], { stdio: 'ignore' });

test(
  'a private Windows folder and what is created in it are closed to other people',
  windowsOnly,
  () => {
    const root = mkdtempSync(join(tmpdir(), 'crewkite-access-'));
    try {
      grant(root, `${USERS}:(OI)(CI)F`);
      const home = join(root, 'home é');
      assert.equal(createWindowsPrivateDirectory(home), true);
      assert.equal(createWindowsPrivateDirectory(home), false);
      const token = join(home, 'token');
      writeFileSync(token, 'x');
      mkdirSync(join(home, 'inner'));
      for (const path of [home, token, join(home, 'inner')]) {
        const access = windowsAccess(path);
        assert.notEqual(access.owner, 'other');
        assert.equal(access.sharedRead, false, path);
        assert.equal(access.sharedWrite, false, path);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('Windows access names every way another person can read or change a path', windowsOnly, () => {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-access-'));
  try {
    const home = join(root, 'home');
    createWindowsPrivateDirectory(home);
    const make = (name: string, entry?: string) => {
      const path = join(home, name);
      writeFileSync(path, 'x');
      if (entry) grant(path, entry);
      return path;
    };
    const cases = [
      { path: make('closed'), sharedRead: false, sharedWrite: false },
      { path: make('read', `${EVERYONE}:R`), sharedRead: true, sharedWrite: false },
      { path: make('write', `${USERS}:(WD)`), sharedRead: false, sharedWrite: true },
      { path: make('delete', `${USERS}:(D)`), sharedRead: false, sharedWrite: true },
      { path: make('rights', `${USERS}:(WDAC)`), sharedRead: false, sharedWrite: true },
      { path: make('all', `${EVERYONE}:F`), sharedRead: true, sharedWrite: true },
    ];
    for (const { path, ...expected } of cases) {
      const { sharedRead, sharedWrite } = windowsAccess(path);
      assert.deepEqual({ sharedRead, sharedWrite }, expected, path);
    }
    // A junction needs no special right to create, so it is the link an attacker would use.
    const junction = join(home, 'junction');
    symlinkSync(root, junction, 'junction');
    assert.equal(windowsAccess(junction).kind, 'link');
    linkSync(cases[0].path, join(home, 'second name'));
    assert.equal(windowsAccess(cases[0].path).links, 2);
    const program = windowsAccess(process.execPath);
    assert.deepEqual([program.kind, program.owner === 'other'], ['file', false]);
    assert.throws(() => windowsAccess(join(home, 'missing')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
