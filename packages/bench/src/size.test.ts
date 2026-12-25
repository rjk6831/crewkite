import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { dependencyInput, diffSize } from './size.ts';

function snapshots(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bench-size-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, 'before');
  const work = join(root, 'after');
  mkdirSync(base);
  mkdirSync(work);
  return { base, work };
}

test('line totals include deleted and new files while binary changes only add a path', (t) => {
  const { base, work } = snapshots(t);
  // Git quotes a tab in a name. Windows allows none, so there the name has a letter Git quotes.
  const odd = process.platform === 'win32' ? 'aéb' : 'a\tb';
  writeFileSync(join(base, 'gone'), 'one\ntwo\n');
  writeFileSync(join(work, 'new file'), 'three\n');
  mkdirSync(join(base, 'src'));
  mkdirSync(join(work, 'src'));
  writeFileSync(join(base, 'src', odd), 'old\n');
  writeFileSync(join(work, 'src', odd), 'new\nextra\n');
  writeFileSync(join(base, 'image'), '\0a');
  writeFileSync(join(work, 'image'), '\0b');
  assert.deepEqual(diffSize(base, work), {
    added: 3,
    removed: 3,
    files: ['gone', 'image', 'new file', `src/${odd}`],
    dependenciesAdded: null,
  });
});

test('a package counts once across versions, nested installs and peer snapshots', (t) => {
  const { base, work } = snapshots(t);
  const pnpm = 'packages:\n  old@1.0.0: {}\n';
  writeFileSync(join(base, 'pnpm-lock.yaml'), pnpm);
  writeFileSync(
    join(work, 'pnpm-lock.yaml'),
    [
      'packages:',
      '  old@2.0.0: {}',
      '---',
      'packages:',
      "  '@scope/new@1.0.0': {}",
      "  '@scope/new@2.0.0': {}",
      'snapshots:',
      '  peer@1.0.0: {}',
    ].join('\n'),
  );
  assert.equal(diffSize(base, work).dependenciesAdded, 1);
  const npm = snapshots(t);
  writeFileSync(join(npm.base, 'package-lock.json'), '{"packages":{"node_modules/old":{}}}');
  const packages = {
    'node_modules/old': { version: '2' },
    'node_modules/old/node_modules/@scope/new': {},
    'node_modules/@scope/new': {},
    'node_modules/local': { link: true },
  };
  writeFileSync(join(npm.work, 'package-lock.json'), JSON.stringify({ packages }));
  assert.equal(diffSize(npm.base, npm.work).dependenciesAdded, 1);
});

test('a new lockfile can establish a count but a link cannot supply its contents', (t) => {
  const { base, work } = snapshots(t);
  const path = join(work, 'package-lock.json');
  writeFileSync(path, '{"packages":{"node_modules/a":{}}}');
  assert.equal(diffSize(base, work).dependenciesAdded, 1);
  symlinkSync(path, join(base, 'package-lock.json'));
  assert.equal(diffSize(base, work).dependenciesAdded, null);
});

test('unsupported and unreadable lock formats leave the dependency count unknown', (t) => {
  for (const [file, content] of [
    ['yarn.lock', ''],
    ['package-lock.json', '{'],
    ['pnpm-lock.yaml', 'packages:\n  unexpected: {}'],
  ]) {
    const { base, work } = snapshots(t);
    writeFileSync(join(work, file), content);
    assert.equal(diffSize(base, work).dependenciesAdded, null, file);
  }
});

test('a workspace dependency edit invalidates checks against the shared install', () => {
  for (const file of [
    'apps/client/package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'lib/yarn.lock',
  ])
    assert.equal(dependencyInput(file), true, file);
  assert.equal(dependencyInput('src/package.json.ts'), false);
});
