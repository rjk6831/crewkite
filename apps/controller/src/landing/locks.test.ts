import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLock, readLock, unlocked } from './locks.ts';

type Entry = Record<string, unknown>;
const REGISTRY = 'https://registry.npmjs.org';
/** A hash of its own for each text. */
const hash = (text: string) => `sha512-${Buffer.from(text.padEnd(64, '.')).toString('base64')}`;
const at = (name: string, version: string, registry = REGISTRY) =>
  `${registry}/${name}/-/${name.split('/').pop()}-${version}.tgz`;
const entry = (name: string, version: string, patch: Entry = {}): Entry => ({
  version,
  resolved: at(name, version),
  integrity: hash(`${name}@${version}`),
  ...patch,
});
const npm = (packages: Entry, root: Entry = {}, top: Entry = {}) =>
  JSON.stringify({
    name: 'shop',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'shop', dependencies: { left: '^1.0.0' }, ...root }, ...packages },
    ...top,
  });
const OLD = {
  'node_modules/left': entry('left', '1.0.0', { bin: { left: 'cli.js' } }),
  'node_modules/tool': entry('tool', '3.0.0', { bin: { check: 'check.js' } }),
};
const readNpm = (next: Entry, root?: Entry, top?: Entry) =>
  readLock('package-lock.json', npm(OLD), npm({ ...OLD, ...next }, root, top));
const reason = (read: ReturnType<typeof readLock>) => ('reason' in read ? read.reason : 'passed');

test('an npm lock file reads as the packages it adds', () => {
  const next = {
    'node_modules/left': entry('left', '2.0.0', { bin: { left: 'cli.js' } }),
    'node_modules/@pad/right': entry('@pad/right', '1.2.3-rc.1', { dev: true }),
    'node_modules/tool/node_modules/left': OLD['node_modules/left'],
  };
  assert.deepEqual(
    readNpm(next, { dependencies: { left: '^2.0.0', '@pad/right': '~1.2.3-rc.1' } }),
    {
      added: ['left@2.0.0', '@pad/right@1.2.3-rc.1'],
    },
  );
  // A package that goes adds nothing.
  assert.deepEqual(readLock('package-lock.json', npm(OLD), npm({})), { added: [] });
});

test('an npm entry waits when it could fetch another package than it names', () => {
  const left = (patch: Entry) =>
    reason(readNpm({ 'node_modules/left': entry('left', '2.0.0', patch) }));
  const cases: [string, RegExp][] = [
    [left({ resolved: at('evil', '2.0.0') }), /fetched from .*evil-2\.0\.0\.tgz/],
    [left({ resolved: at('left', '1.0.0') }), /not its place in a registry/],
    [left({ resolved: at('left', '2.0.0', 'https://registry.example.test') }), /not its place/],
    [left({ resolved: at('left', '2.0.0', 'http://registry.npmjs.org') }), /not its place/],
    [left({ resolved: 'git+ssh://git@github.com/someone/left.git#0123' }), /not its place/],
    [left({ resolved: 'packages/left', link: true }), /names no place/],
    [left({ inBundle: true }), /names no place/],
    [left({ resolved: undefined }), /names no place/],
    [left({ name: 'evil' }), /stands for another package, "evil"/],
    [left({ version: 'latest' }), /no plain name and version/],
    [left({ integrity: undefined }), /no hash/],
    [left({ integrity: 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=' }), /no hash/],
    [left({ integrity: hash('tool@3.0.0') }), /hash of another package/],
    [left({ hasInstallScript: true }), /runs a program of its own/],
    [left({ bin: { left: 'other.js' } }), /from other files/],
    [left({ bin: { left: 'cli.js', check: 'cli.js' } }), /under other names/],
  ];
  for (const [said, expected] of cases) assert.match(said, expected);
  const added = { 'node_modules/new': entry('new', '1.0.0', { bin: { check: 'ok.js' } }) };
  assert.match(reason(readNpm(added)), /under other names/);
  const same = { 'node_modules/left': entry('left', '1.0.0', { integrity: hash('else') }) };
  assert.match(reason(readNpm(same)), /another hash than before/);
});

test('an npm lock file waits when more than its packages changed', () => {
  assert.match(reason(readNpm({}, { workspaces: ['packages/*'] })), /touches workspaces/);
  assert.match(
    reason(readNpm({}, { dependencies: { left: 'npm:evil@1.0.0' } })),
    /no plain version/,
  );
  assert.match(reason(readNpm({ 'packages/new': { version: '1.0.0' } })), /came as a new entry/);
  assert.match(reason(readNpm({}, {}, { name: 'other' })), /touches name/);
  assert.match(reason(readNpm({}, {}, { lockfileVersion: 2 })), /version 3/);
  assert.match(reason(readLock('package-lock.json', npm(OLD), '{')), /version 3/);
  assert.match(reason(readLock('package-lock.json', null, npm(OLD))), /came or went/);
});

test('a registry the project already uses stays allowed', () => {
  const own = 'https://npm.example.test/all';
  const before = {
    'node_modules/left': entry('left', '1.0.0', { resolved: at('left', '1.0.0', own) }),
  };
  const after = (registry: string) => ({
    'node_modules/left': entry('left', '2.0.0', { resolved: at('left', '2.0.0', registry) }),
  });
  const read = (registry: string) =>
    readLock('package-lock.json', npm(before), npm(after(registry)));
  assert.deepEqual(read(own), { added: ['left@2.0.0'] });
  assert.match(reason(read('https://npm.example.test/other')), /not its place/);
});

const pnpm = ({
  asks = '^1.0.0',
  version = '1.0.0',
  id = `left@${version}`,
  resolution = `{integrity: ${hash(id)}}`,
  body = '',
  snapshot = '',
  top = '',
}: Record<string, string>) => `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 10.0.0
        version: 10.0.0

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
${top}
importers:

  .:
    dependencies:
      '@shop/core':
        specifier: workspace:*
        version: link:packages/core
      left:
        specifier: ${asks}
        version: ${version}(right@1.0.0)

packages:

  ${id}:
    resolution: ${resolution}
    engines: {node: '>=18'}
    peerDependencies:
      right: '>=1'
${body}
  right@1.0.0:
    resolution: {integrity: ${hash('right@1.0.0')}}

snapshots:

  ${id}(right@1.0.0):
    dependencies:
      right: 1.0.0
${snapshot}
  right@1.0.0: {}
`;
const readPnpm = (next: Record<string, string>) =>
  readLock('pnpm-lock.yaml', pnpm({}), pnpm({ asks: '^2.0.0', version: '2.0.0', ...next }));

test('a pnpm lock file reads as the packages it adds', () => {
  assert.deepEqual(readPnpm({}), { added: ['left@2.0.0'] });
  assert.deepEqual(
    readPnpm({ body: "    deprecated: 'It''s old: use right'\n    hasBin: true\n" }),
    {
      added: ['left@2.0.0'],
    },
  );
});

test('a pnpm entry waits when it could fetch another package than it names', () => {
  const good = hash('left@2.0.0');
  const cases: [Record<string, string>, RegExp][] = [
    [
      { resolution: `{integrity: ${good}, tarball: ${at('evil', '1.0.0')}}` },
      /cannot match left@2/,
    ],
    [{ resolution: `\n      tarball: ${at('evil', '1.0.0')}` }, /cannot match left@2/],
    [{ body: '    name: evil\n    version: 1.0.0\n' }, /cannot match left@2\.0\.0, for name: evil/],
    [{ body: '    engines: {node: 1, #}\n' }, /cannot match/],
    [{ body: '    deprecated: |\n      more\n' }, /cannot match/],
    [{ body: '    deprecated: &a x\n' }, /cannot match/],
    [{ id: "'left@2.0.0" }, /cannot match/],
    [{ id: 'left@file:left' }, /cannot match/],
    [{ resolution: `{integrity: ${hash('right@1.0.0')}}` }, /hash of another package/],
    [{ snapshot: '      other: evil@1.0.0\n' }, /cannot match/],
    [{ snapshot: '    patched: true\n' }, /cannot match/],
    [{ asks: 'npm:evil@1.0.0' }, /asked for as npm:evil@1\.0\.0/],
    [{ asks: 'latest' }, /no plain version/],
    [{ top: 'overrides:\n  right: 0.1.0\n' }, /touches overrides:/],
    [{ top: 'settings:\n  other: true\n' }, /cannot read/],
  ];
  for (const [next, expected] of cases)
    assert.match(reason(readPnpm(next)), expected, JSON.stringify(next));
  const moved = pnpm({}).replaceAll('10.0.0', '10.0.1');
  assert.match(reason(readLock('pnpm-lock.yaml', pnpm({}), moved)), /moves pnpm itself/);
});

test('every other lock file waits', () => {
  for (const path of ['yarn.lock', 'bun.lock', 'Cargo.lock', 'go.mod', 'pnpm-workspace.yaml']) {
    assert.equal(isLock(path), false);
    assert.match(reason(readLock(path, 'a', 'b')), /package-lock\.json and pnpm-lock\.yaml only/);
  }
});

test('a package.json asks for no more than a lock file beside or above it has', () => {
  const file = (path: string, before: string, after: string) => ({ path, before, after });
  const asks = (range: string) => JSON.stringify({ dependencies: { left: range } });
  const update = file('package.json', asks('^1.0.0'), asks('^2.0.0'));
  const next = npm(OLD, { dependencies: { left: '^2.0.0' } });
  assert.equal(unlocked(update, [file('package-lock.json', npm(OLD), next)]), null);
  assert.equal(
    unlocked(update, [file('pnpm-lock.yaml', '', pnpm({ asks: '^2.0.0', version: '2.0.0' }))]),
    null,
  );
  assert.match(unlocked(update, []) ?? '', /No lock file in this change has left/);
  assert.match(
    unlocked(update, [file('package-lock.json', npm(OLD), npm(OLD))]) ?? '',
    /No lock file/,
  );
  // The lock file of one folder says nothing about another one's.
  assert.match(
    unlocked({ ...update, path: 'api/package.json' }, [
      file('package-lock.json', npm(OLD), next),
    ]) ?? '',
    /No lock file/,
  );
  const inside = npm({ api: { dependencies: { left: '^2.0.0' } } });
  assert.equal(
    unlocked({ ...update, path: 'api/package.json' }, [file('package-lock.json', '', inside)]),
    null,
  );
  // A dependency that goes needs no line in the lock file.
  assert.equal(unlocked(file('package.json', asks('^1.0.0'), '{}'), []), null);
});

test('a range that is long or odd is read at once', () => {
  const started = performance.now();
  for (const range of ['1'.repeat(50_000), '1 '.repeat(20_000), '1.x '.repeat(20_000)])
    assert.match(reason(readNpm({}, { dependencies: { left: `${range}!` } })), /no plain version/);
  assert.ok(performance.now() - started < 2_000);
});
