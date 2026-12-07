import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
