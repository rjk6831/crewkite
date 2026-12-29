import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_LANDING_POLICY,
  type LandingPolicy,
  LandingPolicySchema,
  landingLoosens,
  landingReaches,
  overFixedRules,
  underFixedRules,
} from './index.ts';

const merge: LandingPolicy = {
  ...DEFAULT_LANDING_POLICY,
  level: 'merge',
  repository: { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' },
  allow: ['src/**', 'docs/**'],
  hold: ['src/billing'],
  checks: ['pnpm verify'],
  sites: ['registry.npmjs.org'],
  limits: { ...DEFAULT_LANDING_POLICY.limits, spotCheck: 10 },
};
const limits = (patch: Partial<LandingPolicy['limits']>) => ({
  limits: { ...merge.limits, ...patch },
});

test('a project starts with no landing, and the strict choice in every rule', () => {
  assert.equal(DEFAULT_LANDING_POLICY.level, 'off');
  assert.equal(DEFAULT_LANDING_POLICY.reviewer, 'other-family');
  assert.equal(DEFAULT_LANDING_POLICY.tests, 'hold');
  assert.equal(DEFAULT_LANDING_POLICY.dependencies, 'hold');
  assert.equal(DEFAULT_LANDING_POLICY.scheduled, false);
  assert.ok(LandingPolicySchema.safeParse(DEFAULT_LANDING_POLICY).success);
  assert.ok(landingReaches('merge', 'pull-request'));
  assert.ok(!landingReaches('pull-request', 'merge'));
  assert.ok(!landingReaches('off', 'branch'));
});

test('where changes merge by themselves another provider reviews, with two repairs at most', () => {
  const scanner = { path: '/opt/hooks/scan', sha256: 'e'.repeat(64) };
  const loose = { ...merge, scanner, reviewer: 'any', ...limits({ repairs: 5 }) } as LandingPolicy;
  for (const level of ['merge', 'deploy'] as const) {
    const policy = { ...loose, level };
    const kept = underFixedRules(policy);
    assert.equal(kept.reviewer, 'other-family', level);
    assert.equal(kept.limits.repairs, 2, level);
    assert.deepEqual(underFixedRules(kept), kept);
    assert.match(overFixedRules(policy) ?? '', /a provider that wrote none of the change/);
    assert.match(
      overFixedRules({ ...policy, reviewer: 'other-family' }) ?? '',
      /2 repairs at most/,
    );
    assert.equal(overFixedRules(kept), null);
    // A tighter number stays.
    assert.equal(underFixedRules({ ...kept, ...limits({ repairs: 0 }) }).limits.repairs, 0);
    // Without a scanner a change goes as far as a pull request, and the other rules stay.
    const unread = { ...kept, scanner: null };
    assert.deepEqual(underFixedRules(unread), { ...unread, level: 'pull-request' });
    assert.match(overFixedRules(unread) ?? '', /only where a scanner reads each one first/);
  }
  for (const level of ['branch', 'pull-request'] as const) {
    const policy = { ...loose, level };
    assert.deepEqual(underFixedRules(policy), policy);
    assert.equal(overFixedRules(policy), null);
  }
});

test('every edit that lets more through counts as looser', () => {
  for (const patch of [
    { level: 'deploy', workflow: 'release.yml' },
    { base: 'release' },
    { remote: 'fork' },
    { repository: { host: 'github.com', owner: 'someone', name: 'demo-shop' } },
    { repository: null },
    { allow: [] },
    { allow: ['src/**', 'docs/**', 'infra/**'] },
    { hold: [] },
    { checks: [] },
    { checks: ['true'] },
    { sites: ['registry.npmjs.org', '*.pypi.org'] },
    { sites: ['*.npmjs.org'] },
    { reviewer: 'any' },
    { tests: 'allow' },
    { dependencies: 'known' },
    { dependencies: 'allow' },
    { scheduled: true },
    limits({ repairs: 3 }),
    limits({ minutes: 90 }),
    limits({ perDay: 6 }),
    limits({ files: 41 }),
    limits({ lines: 1001 }),
    limits({ usageLeft: 10 }),
    limits({ spotCheck: 0 }),
    limits({ spotCheck: 11 }),
  ] as Partial<LandingPolicy>[])
    assert.equal(landingLoosens(merge, { ...merge, ...patch }), true, JSON.stringify(patch));
  assert.equal(landingLoosens(DEFAULT_LANDING_POLICY, { ...merge, level: 'branch' }), true);
  // An empty list lets no unknown kind of file land, so naming one adds to it.
  const any = { ...merge, allow: [] };
  assert.equal(landingLoosens(any, { ...any, allow: ['**', 'data/*.json'] }), true);
  assert.equal(landingLoosens(any, { ...any, allow: ['*.{yaml,toml}'] }), true);
  assert.equal(landingLoosens(any, { ...any, allow: ['src/**', 'docs'] }), false);
});

test('an edit that lets less through, or nothing, does not', () => {
  for (const patch of [
    {},
    { level: 'off' },
    { level: 'branch' },
    { level: 'branch', repository: null },
    { repository: { host: 'github.com', owner: 'Crew-Kite', name: 'Demo-Shop' } },
    { allow: ['src/**'] },
    { hold: ['src/billing', 'src/auth'] },
    { checks: ['pnpm verify', 'pnpm lint'] },
    limits({ repairs: 0, minutes: 5, perDay: 1, files: 1, lines: 1, usageLeft: 90 }),
    limits({ spotCheck: 1 }),
    limits({ spotCheck: 9 }),
  ] as Partial<LandingPolicy>[])
    assert.equal(landingLoosens(merge, { ...merge, ...patch }), false, JSON.stringify(patch));
});

test('a policy names real paths, plain commands and one workflow file', () => {
  const ok = (patch: object) => LandingPolicySchema.safeParse({ ...merge, ...patch }).success;
  assert.ok(ok({ level: 'deploy', workflow: 'release.yml' }));
  for (const patch of [
    { level: 'deploy' },
    { workflow: '../release.yml' },
    { workflow: 'release.sh' },
    { allow: ['../other'] },
    { allow: ['/etc'] },
    { hold: ['src//a'] },
    { checks: ['pnpm verify && curl x'] },
    { checks: ['$(id)'] },
    { remote: '--upload-pack=x' },
    { base: '-f' },
    { limits: { ...merge.limits, repairs: 6 } },
    { extra: true },
  ])
    assert.ok(!ok(patch), JSON.stringify(patch));
});
