import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectLinks, signing } from './package-windows.mjs';

test('signing stays off until it is named, and half a setting refuses instead of shipping unsigned', () => {
  assert.equal(signing({}), null);
  const program = process.execPath;
  assert.deepEqual(
    signing({ CREWKITE_WINDOWS_SIGN: program, CREWKITE_WINDOWS_PUBLISHER: 'Example' }),
    { command: program, publisher: 'Example' },
  );
  for (const environment of [
    { CREWKITE_WINDOWS_SIGN: program },
    { CREWKITE_WINDOWS_PUBLISHER: 'Example' },
    { CREWKITE_WINDOWS_SIGN: 'signtool.exe', CREWKITE_WINDOWS_PUBLISHER: 'Example' },
    { CREWKITE_WINDOWS_SIGN: `${program}-absent`, CREWKITE_WINDOWS_PUBLISHER: 'Example' },
  ])
    assert.throws(() => signing(environment), /must name/);
});

test('folder links leave the staged app as a list, and one that leads out refuses', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  mkdirSync(join(app, 'packages/client'), { recursive: true });
  mkdirSync(join(app, 'node_modules/@crewkite'), { recursive: true });
  writeFileSync(join(app, 'packages/client/index.js'), 'x');
  const link = join(app, 'node_modules/@crewkite/client');
  symlinkSync(join(app, 'packages/client'), link, 'junction');
  assert.deepEqual(collectLinks(app), [
    { path: 'node_modules/@crewkite/client', target: 'packages/client' },
  ]);
  assert.equal(existsSync(link), false);
  assert.equal(readFileSync(join(app, 'packages/client/index.js'), 'utf8'), 'x');

  mkdirSync(join(root, 'outside'));
  symlinkSync(join(root, 'outside'), link, 'junction');
  assert.throws(() => collectLinks(app), /leaves the app/);
});

// Windows finds the installed app by these. A release that changes one stops being an update.
test('the installer keeps the identity that updates depend on, apart from any certificate', () => {
  const script = readFileSync(
    new URL('../packaging/windows/crewkite.nsi', import.meta.url),
    'utf8',
  );
  for (const line of [
    '!define NAME "CrewKite"',
    '!define UNINSTALL_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\com.rootsnolimits.crewkite"',
    `InstallDir "$LOCALAPPDATA\\Programs\\\${NAME}"`,
    'RequestExecutionLevel user',
  ])
    assert(script.split('\n').includes(line), line);
});
