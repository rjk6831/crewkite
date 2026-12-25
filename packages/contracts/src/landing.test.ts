import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_LANDING_POLICY,
  type LandingPolicy,
  LandingPolicySchema,
  landingLoosens,
  landingReaches,
} from './index.ts';

const merge: LandingPolicy = {
  ...DEFAULT_LANDING_POLICY,
  level: 'merge',
  allow: ['src/**', 'docs/**'],
  hold: ['src/billing'],
  checks: ['pnpm verify'],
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

test('every edit that lets more through counts as looser', () => {
  for (const patch of [
    { level: 'deploy', workflow: 'release.yml' },
    { base: 'release' },
    { remote: 'fork' },
    { allow: [] },
    { allow: ['src/**', 'docs/**', 'infra/**'] },
    { hold: [] },
    { checks: [] },
    { checks: ['true'] },
    { reviewer: 'any' },
    { tests: 'allow' },
    { dependencies: 'allow' },
    { scheduled: true },
    limits({ repairs: 3 }),
    limits({ minutes: 90 }),
    limits({ perDay: 6 }),
    limits({ files: 41 }),
    limits({ lines: 1001 }),
    limits({ usageLeft: 10 }),
  ] as Partial<LandingPolicy>[])
    assert.equal(landingLoosens(merge, { ...merge, ...patch }), true, JSON.stringify(patch));
  assert.equal(landingLoosens(DEFAULT_LANDING_POLICY, { ...merge, level: 'branch' }), true);
});

test('an edit that lets less through, or nothing, does not', () => {
  for (const patch of [
    {},
    { level: 'off' },
    { level: 'branch' },
    { allow: ['src/**'] },
    { hold: ['src/billing', 'src/auth'] },
    { checks: ['pnpm verify', 'pnpm lint'] },
    limits({ repairs: 0, minutes: 5, perDay: 1, files: 1, lines: 1, usageLeft: 90 }),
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
