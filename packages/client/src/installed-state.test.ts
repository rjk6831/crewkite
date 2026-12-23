import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { test } from 'node:test';
import {
  prepareInstalledState,
  preparePrivateStateDirectory,
  resolveInstalledState,
} from './installed-state.ts';

test('installed clients choose one state root and require complete isolated overrides', () => {
  for (const [platform, environment, root] of [
    ['darwin', {}, '/people/ray/Library/Application Support/CrewKite'],
    ['linux', {}, '/people/ray/.local/share/crewkite'],
    ['linux', { XDG_DATA_HOME: '' }, '/people/ray/.local/share/crewkite'],
    ['linux', { XDG_DATA_HOME: '/data with spaces' }, '/data with spaces/crewkite'],
    [
      'darwin',
      { CREWKITE_HOME: '/isolated/home', CREWKITE_PROFILE: '/isolated/profile' },
      '/isolated',
    ],
  ] as const) {
    assert.deepEqual(resolveInstalledState(environment, platform, '/people/ray'), {
      root,
      home: posix.join(root, 'home'),
      profile: posix.join(root, 'profile'),
    });
  }
  // The roaming folder would copy the state to other computers, so Windows takes the local one.
  for (const [environment, root] of [
    [{}, 'C:\\Users\\ray\\AppData\\Local\\CrewKite'],
    [{ LOCALAPPDATA: 'D:\\Local' }, 'D:\\Local\\CrewKite'],
    [{ CREWKITE_HOME: 'D:\\one\\home', CREWKITE_PROFILE: 'D:\\one\\profile' }, 'D:\\one'],
  ] as const)
    assert.deepEqual(resolveInstalledState(environment, 'win32', 'C:\\Users\\ray'), {
      root,
      home: win32.join(root, 'home'),
      profile: win32.join(root, 'profile'),
    });
  for (const environment of [
    { XDG_DATA_HOME: 'relative' },
    { CREWKITE_HOME: '/isolated/home' },
    { CREWKITE_PROFILE: '/isolated/profile' },
    { CREWKITE_HOME: '', CREWKITE_PROFILE: '' },
    { CREWKITE_HOME: 'relative/home', CREWKITE_PROFILE: 'relative/profile' },
    { CREWKITE_HOME: '/isolated/home', CREWKITE_PROFILE: '/elsewhere/profile' },
    { CREWKITE_HOME: '/isolated/home', CREWKITE_PROFILE: '/isolated/home/profile' },
  ])
    assert.throws(() => resolveInstalledState(environment, 'linux', '/people/ray'));
  assert.throws(
    () => resolveInstalledState({}, 'freebsd', '/people/ray'),
    /macOS, Linux and Windows/,
  );
});

test('installed state refuses linked or shared directories and application overlap', (t) => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-installed-')));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const state = (root: string) => ({
    root,
    home: join(root, 'home'),
    profile: join(root, 'profile'),
  });
  const valid = state(join(temporary, 'private state'));
  assert.deepEqual(prepareInstalledState(valid), valid);
  assert.deepEqual(prepareInstalledState(valid), valid);
  const provider = join(valid.root, 'providers/fixture/client-home');
  assert.equal(preparePrivateStateDirectory(valid.root, provider), provider);
  const escaped = join(temporary, 'escaped');
  assert.throws(
    () => preparePrivateStateDirectory(valid.root, escaped),
    /inside its selected root/,
  );
  assert.equal(existsSync(escaped), false);
  const shared = state(join(temporary, 'shared'));
  mkdirSync(shared.root, { mode: 0o700 });
  if (process.platform === 'win32')
    // S-1-1-0 is Everyone, by the name every language of Windows takes.
    execFileSync('icacls', [shared.root, '/grant', '*S-1-1-0:(OI)(CI)R']);
  else chmodSync(shared.root, 0o755);
  assert.throws(() => prepareInstalledState(shared), /private to their owner/);
  assert.equal(existsSync(shared.home), false);
  const linked = state(join(temporary, 'linked'));
  symlinkSync(valid.root, linked.root);
  assert.throws(() => prepareInstalledState(linked), /without links/);
  const parentLink = join(temporary, 'parent-link');
  symlinkSync(temporary, parentLink);
  assert.throws(() => prepareInstalledState(state(join(parentLink, 'nested'))), /without links/);
  assert.equal(existsSync(join(temporary, 'nested')), false);
  const payload = join(temporary, 'application');
  mkdirSync(payload);
  const overlap = state(join(payload, 'state'));
  assert.throws(() => prepareInstalledState(overlap, payload), /separate from application/);
  assert.equal(existsSync(overlap.root), false);
  assert.throws(
    () => prepareInstalledState(state(temporary), payload),
    /separate from application/,
  );
});
