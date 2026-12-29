import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Organization } from './organization.ts';

// Claims: a computer without the files has no organization, and one with any of them lets nothing
// land until the files are the administrator's alone and the signature fits every byte.

const skip = process.platform === 'win32' && 'No rules are read there, since landing is off.';
const RULES = JSON.stringify({
  version: 1,
  organization: 'Acme Security',
  landing: { level: 'merge', limits: { perDay: 3 } },
});

/** A folder like the one of the system, in which the account of this test is the administrator. */
function computer(t: TestContext) {
  // The line ends at 300 characters and names the folder twice. The temporary folder of a Mac alone
  // has about 60, and the system's own folder is shorter than that.
  const top = realpathSync(mkdtempSync(join(skip ? tmpdir() : '/tmp', 'ck-organization-')));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const folder = join(top, 'etc', 'crewkite');
  const owner = process.getuid?.() as number;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const put = (name: string, bytes: string | Buffer) => {
    writeFileSync(join(folder, name), bytes, { mode: 0o644 });
    chmodSync(join(folder, name), 0o644);
  };
  const signed = (rules = RULES, key: KeyObject = privateKey) => {
    mkdirSync(folder, { recursive: true, mode: 0o755 });
    put('organization.json', rules);
    put('organization.sig', sign(null, Buffer.from(rules), key));
    put('organization.pub', publicKey.export({ type: 'spki', format: 'pem' }));
  };
  const organization = new Organization({ folder, owner, top });
  const problem = () => {
    const read = organization.read();
    assert.equal(read?.rules, null);
    return read?.problem ?? '';
  };
  return { top, folder, owner, organization, problem, put, signed };
}

test('signed rules are read, and a computer without the files has none', { skip }, (t) => {
  const { folder, organization, signed } = computer(t);
  assert.equal(organization.read(), null);
  mkdirSync(folder, { recursive: true });
  assert.equal(organization.read(), null);
  signed();
  const read = organization.read();
  assert.equal(read?.rules?.organization, 'Acme Security');
  assert.equal(read?.rules?.landing.limits?.perDay, 3);
  assert.match(read?.digest ?? '', /^[a-f0-9]{64}$/);
  // New rules count at the next look, with no restart.
  signed(RULES.replace('"perDay":3', '"perDay":1'));
  assert.equal(organization.read()?.rules?.landing.limits?.perDay, 1);
});

test('files that do not check out are a problem, and never no rules', { skip }, (t) => {
  const { folder, organization, problem, put, signed } = computer(t);
  const other = generateKeyPairSync('ed25519');
  for (const [name, change, says] of [
    [
      'no signature',
      () => unlinkSync(join(folder, 'organization.sig')),
      /organization\.sig is missing/,
    ],
    ['no key', () => unlinkSync(join(folder, 'organization.pub')), /organization\.pub is missing/],
    [
      'no rules',
      () => unlinkSync(join(folder, 'organization.json')),
      /organization\.json is missing/,
    ],
    [
      'one byte more',
      () => put('organization.json', `${RULES} `),
      /organization\.sig is not the signature of these rules/,
    ],
    [
      'another signer',
      () => signed(RULES, other.privateKey),
      /is not the signature of these rules/,
    ],
    ['an empty signature', () => put('organization.sig', ''), /is not the signature/],
    [
      'no real key',
      () => put('organization.pub', 'hello'),
      /organization\.pub holds no public key/,
    ],
    [
      'a key of another kind',
      () =>
        put(
          'organization.pub',
          generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
            type: 'spki',
            format: 'pem',
          }),
        ),
      /organization\.pub is no Ed25519 key/,
    ],
    ['no JSON', () => signed('{'), /organization\.json is no JSON/],
    [
      'a rule from a later version',
      () => signed(RULES.replace('"level"', '"levels"')),
      /This version of CrewKite cannot read landing\.levels in organization\.json/,
    ],
    [
      'a value out of range',
      () => signed(RULES.replace('"perDay":3', '"perDay":0')),
      /cannot read landing\.limits\.perDay in/,
    ],
    ['too much', () => signed(`${RULES}${' '.repeat(70_000)}`), /organization\.json is too large/],
  ] as [string, () => void, RegExp][]) {
    signed();
    assert.equal(organization.read()?.problem, null, name);
    change();
    assert.match(problem(), says, name);
    assert.match(problem(), /do not check out, so nothing lands on this computer\./, name);
  }
  signed();
  assert.equal(organization.read()?.problem, null, 'it reads again once the files are right');
});

test('files that someone else could change count for nothing', { skip }, (t) => {
  const { top, folder, owner, organization, problem, signed } = computer(t);
  signed();
  const etc = join(top, 'etc');
  for (const path of [join(folder, 'organization.pub'), folder, etc]) {
    const mode = path.endsWith('.pub') ? 0o644 : 0o755;
    for (const open of [0o020, 0o002]) {
      chmodSync(path, mode | open);
      assert.equal(
        problem().endsWith(`An account that is no administrator can change ${path}.`),
        true,
        problem(),
      );
    }
    chmodSync(path, mode);
  }
  assert.equal(organization.read()?.problem, null);
  const asOther = new Organization({ folder, owner: owner + 1, top });
  assert.match(asOther.read()?.problem ?? '', /An account that is no administrator can change/);
  // A link leads to files that belong to somebody else.
  renameSync(folder, join(top, 'elsewhere'));
  symlinkSync(join(top, 'elsewhere'), folder);
  assert.match(problem(), /is a link or no plain file/);
});

test('the commands of the guide make files that check out', { skip }, (t) => {
  const { folder, organization, put } = computer(t);
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' });
  try {
    if (!/^OpenSSL (?:[3-9]|\d\d)\./.test(String(openssl('version'))))
      return t.skip('No OpenSSL 3.');
  } catch {
    return t.skip('No OpenSSL.');
  }
  mkdirSync(folder, { recursive: true, mode: 0o755 });
  put('organization.json', RULES);
  const file = (name: string) => join(folder, name);
  openssl('genpkey', '-algorithm', 'ed25519', '-out', file('key.pem'));
  openssl('pkey', '-in', file('key.pem'), '-pubout', '-out', file('organization.pub'));
  openssl(
    ...['pkeyutl', '-sign', '-rawin', '-inkey', file('key.pem')],
    ...['-in', file('organization.json'), '-out', file('organization.sig')],
  );
  assert.equal(readFileSync(file('organization.sig')).length, 64);
  for (const name of ['organization.pub', 'organization.sig']) chmodSync(file(name), 0o644);
  assert.equal(organization.read()?.rules?.organization, 'Acme Security');
});
