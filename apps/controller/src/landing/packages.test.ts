import assert from 'node:assert/strict';
import { test } from 'node:test';
import { landingWorld, SUM, writes } from './landing-test-support.ts';
import { packageFindings } from './packages.ts';

const timeout = 60_000;
const LOCK = 'https://registry.npmjs.org';
const lock = (name: string, version: string) =>
  JSON.stringify(
    {
      lockfileVersion: 3,
      packages: {
        [`node_modules/${name}`]: {
          version,
          resolved: `${LOCK}/${name}/-/${name}-${version}.tgz`,
          integrity: `sha512-${Buffer.alloc(64, version).toString('base64')}`,
        },
      },
    },
    null,
    2,
  );
const row = (patch: object = {}) => ({
  change_type: 'added',
  manifest: 'package-lock.json',
  ecosystem: 'npm',
  name: 'left',
  version: '2.0.0',
  vulnerabilities: [],
  ...patch,
});
const HOLE = {
  severity: 'high',
  advisory_ghsa_id: 'GHSA-aaaa-bbbb-cccc',
  advisory_summary: 'Runs what a visitor types',
  advisory_url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
};

/** A change that updates one package, under rules that ask GitHub about it. */
async function update(
  t: Parameters<typeof landingWorld>[0],
  hub: { packages?: object[]; down?: string[] },
) {
  const w = await landingWorld(t, {
    builder: [writes({ 'src/total.mjs': SUM, 'package-lock.json': lock('left', '2.0.0') })],
    files: { 'package-lock.json': lock('left', '1.0.0') },
    policy: { dependencies: 'known' },
  });
  w.hub(hub);
  const landing = await w.work();
  return { w, landing };
}
const merged = (w: Awaited<ReturnType<typeof update>>['w']) =>
  w.writes().some(({ path }) => path.endsWith('/merge'));

test('a new package lands once GitHub knows no hole in it, asked about the exact commits', {
  timeout,
}, async (t) => {
  const { w, landing } = await update(t, {
    packages: [row(), row({ change_type: 'removed', version: '1.0.0', vulnerabilities: [HOLE] })],
  });
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  const asked = w.calls().filter(({ path }) => path.includes('dependency-graph'));
  assert.deepEqual(
    asked.map(({ path }) => decodeURIComponent(path)),
    [`/repos/crew-kite/demo-shop/dependency-graph/compare/${landing.onto}...${landing.commit}`],
  );
  assert.ok(w.events(landing.id).includes('GitHub knows no hole in the 1 package this adds.'));
});

test('a package with a known hole is held and named, and nothing merges', {
  timeout,
}, async (t) => {
  const { w, landing } = await update(t, { packages: [row({ vulnerabilities: [HOLE] })] });
  assert.equal(landing.state, 'held');
  assert.deepEqual(landing.findings, [
    {
      rule: 'dependencies',
      path: 'package-lock.json',
      detail: 'left 2.0.0 has a known hole, GHSA-aaaa-bbbb-cccc (high). Runs what a visitor types',
    },
  ]);
  assert.equal(merged(w), false);
});

const answers: [string, Parameters<typeof update>[1], RegExp][] = [
  ['cannot be asked', { down: ['GET dependency-graph'] }, /^GitHub did not say which packages/],
  ['does not name a package', { packages: [] }, /GitHub did not name left@2\.0\.0/],
  ['answers in another shape', { packages: [{ name: 'left' }] }, /a way CrewKite does not know/],
];
for (const [what, hub, reason] of answers)
  test(`a change is held when GitHub ${what}`, { timeout }, async (t) => {
    const { w, landing } = await update(t, hub);
    assert.equal(landing.state, 'held');
    assert.match(landing.reason ?? '', reason);
    assert.equal(merged(w), false);
  });

test('each package a lock file adds needs an answer of its own', () => {
  const change = { added: true, manifest: '/api/pnpm-lock.yaml', name: 'x', version: '1.0.0' };
  const answer = [{ ...change, holes: [] }];
  const find = (path: string, read: { added: string[] } | { reason: string }) =>
    packageFindings([{ path, read }], answer).map(({ detail }) => detail);
  assert.deepEqual(find('api/pnpm-lock.yaml', { added: ['x@1.0.0'] }), []);
  assert.deepEqual(find('api/pnpm-lock.yaml', { added: [] }), []);
  const unseen = (id: string) => [`GitHub did not name ${id}, so nothing says it is safe.`];
  assert.deepEqual(
    find('api/pnpm-lock.yaml', { added: ['x@1.0.0', 'x@1.0.1'] }),
    unseen('x@1.0.1'),
  );
  // What GitHub read in one file says nothing about another.
  assert.deepEqual(find('pnpm-lock.yaml', { added: ['x@1.0.0'] }), unseen('x@1.0.0'));
  assert.deepEqual(find('api/pnpm-lock.yaml', { reason: 'Odd.' }), ['Odd.']);
});
