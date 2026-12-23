import assert from 'node:assert/strict';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodeFrame } from './index.ts';
import { ControllerClient, controllerProof, controllerSocketPlace } from './node.ts';
import {
  makePrivateFolder,
  openNoFollow,
  openSyncNoFollow,
  privateToUser,
} from './private-path.ts';

test('a file opened without following links refuses a link and never writes through one', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-link-')));
  try {
    const target = join(root, 'target');
    writeFileSync(target, 'kept');
    const file = openSyncNoFollow(target, constants.O_RDONLY);
    assert.equal(readFileSync(file, 'utf8'), 'kept');
    closeSync(file);
    const links: Array<[string, string]> = [
      ['link', target],
      ['dangling', join(root, 'missing')],
    ];
    for (const [name, to] of links) {
      const link = join(root, name);
      symlinkSync(to, link, 'file');
      for (const flags of [
        constants.O_RDONLY,
        constants.O_WRONLY | constants.O_CREAT,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      ]) {
        assert.throws(() => openSyncNoFollow(link, flags, 0o600), /ELOOP|EEXIST/);
        await assert.rejects(openNoFollow(link, flags, 0o600), /ELOOP|EEXIST/);
      }
    }
    assert.equal(existsSync(join(root, 'missing')), false);
    // A junction on Windows, which needs no special right to make. A link elsewhere.
    const folder = join(root, 'folder');
    makePrivateFolder(folder);
    const junction = join(root, 'junction');
    symlinkSync(folder, junction, 'junction');
    assert.equal(privateToUser(folder, lstatSync(folder)), true);
    assert.equal(privateToUser(junction, lstatSync(junction)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a Windows client keeps its token from a pipe that cannot prove it is the controller', {
  skip: process.platform !== 'win32',
}, async () => {
  const token = 'a'.repeat(64);
  const socketPath = controllerSocketPlace(tmpdir());
  // The impostor knows the name and another controller's answer, and not the token.
  const answers = [
    (nonce: string) => controllerProof('b'.repeat(64), socketPath, nonce),
    (nonce: string) => controllerProof(token, `${socketPath}-other`, nonce),
  ];
  for (const answer of answers) {
    let heard = '';
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        heard += chunk.toString('latin1');
        const nonce = /"nonce":"([a-f0-9]{64})"/.exec(heard)?.[1];
        if (nonce) socket.write(encodeFrame({ type: 'proof', protocol: 1, mac: answer(nonce) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = new ControllerClient({
      socketPath,
      token,
      actor: { id: 'terminal', kind: 'cli' },
    });
    await assert.rejects(client.connect(), /did not prove its identity/);
    assert.match(heard, /"type":"prove"/);
    assert.equal(heard.includes(token), false);
    await new Promise((resolve) => server.close(resolve));
  }
});
