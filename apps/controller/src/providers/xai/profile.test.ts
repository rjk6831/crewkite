import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  assertXaiIdentity,
  resolveXaiClient,
  xaiPreviewReady,
  xaiStatusLine,
  xaiTurnEnvironment,
} from './profile.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function bin(directory: string, body: string, mode = 0o755) {
  const path = join(directory, 'grok');
  writeFileSync(path, body, { mode });
  return path;
}

const script = `#!${process.execPath}
process.stdout.write('grok 1.2.3\\n');
`;

// Claim: resolution finds grok on PATH, reports its version, and the status line names the
// computer. A shared-write copy and a home that is not the real home are refused.
test('resolution finds grok, names the computer, and refuses a shared-write copy or the wrong home', () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const root = mkdtempSync(resolve('internal/xai-profile-'));
  try {
    const path = bin(root, script);
    const found = resolveXaiClient(
      { HOME: userInfo().homedir, PATH: root },
      { directories: [root], host: { platform: 'linux', arch: 'x64' } },
    );
    assert.equal(found.client?.executable, path);
    assert.equal(found.client?.version, '1.2.3');
    assert.equal(found.client?.sha256, sha(script));
    assert.equal(
      found.line,
      xaiStatusLine({ installed: true, version: '1.2.3', platform: 'linux' }),
    );
    assert.match(
      xaiStatusLine({ installed: true, version: '1.2.3', platform: 'darwin' }),
      /on this Mac/,
    );
    chmodSync(path, 0o666);
    const shared = resolveXaiClient(
      { HOME: userInfo().homedir, PATH: root },
      { directories: [root], host: { platform: 'darwin', arch: 'arm64' } },
    );
    assert.equal(shared.client, null);
    assert.match(shared.line, /not one CrewKite can run/);
    assert.throws(() => xaiTurnEnvironment({ HOME: join(root, 'other') }), /native home/);
    const wrongHome = resolveXaiClient(
      { HOME: join(root, 'other'), PATH: root },
      { directories: [root], host: { platform: 'linux', arch: 'x64' } },
    );
    assert.equal(wrongHome.client, null);
    assert.match(wrongHome.line, /native home/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Claim: the official installer path is the home's .grok/bin, even when PATH does not list it.
// A probe that exits without a version says so with the exit code. A home with no binary says
// it was not found on PATH.
test('resolution finds grok in the home installer directory and reports a failed probe', () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const root = mkdtempSync(resolve('internal/xai-home-'));
  const host = { platform: 'linux' as const, arch: 'x64' as const };
  const home = join(root, 'home');
  const binDir = join(home, '.grok', 'bin');
  mkdirSync(binDir, { recursive: true });
  try {
    const path = bin(binDir, script);
    const found = resolveXaiClient(
      { HOME: home, PATH: '/usr/bin:/bin' },
      { host, accountHome: home },
    );
    assert.equal(found.client?.executable, realpathSync(path));
    assert.equal(found.client?.version, '1.2.3');

    const badHome = join(root, 'bad');
    const badBin = join(badHome, '.grok', 'bin');
    mkdirSync(badBin, { recursive: true });
    bin(badBin, `#!${process.execPath}\nprocess.exit(2);\n`);
    const failed = resolveXaiClient(
      { HOME: badHome, PATH: '/usr/bin:/bin' },
      { host, accountHome: badHome },
    );
    assert.equal(failed.client, null);
    assert.match(failed.line, /version probe failed with exit code 2/);

    const empty = join(root, 'empty');
    mkdirSync(empty);
    const missed = resolveXaiClient(
      { HOME: empty, PATH: '/usr/bin:/bin' },
      { host, accountHome: empty },
    );
    assert.equal(missed.client, null);
    assert.match(missed.line, /not found on PATH/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Claim: a digest that no longer matches the file is refused.
test('a recipe stays pending until the preview is acknowledged', () => {
  assert.equal(xaiPreviewReady(false), 'terms-pending');
  assert.equal(xaiPreviewReady(true), null);
});

test('a changed digest does not pass the identity check', () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const root = mkdtempSync(resolve('internal/xai-digest-'));
  try {
    const path = bin(root, script);
    assert.throws(
      () => assertXaiIdentity({ version: '1.2.3', sha256: 'ab'.repeat(32), executable: path }),
      /digest check/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
