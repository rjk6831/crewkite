import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_LANDING_POLICY,
  type LandingPolicy,
  LandingPolicySchema,
  landingLoosens,
  type OrganizationRules,
  OrganizationRulesSchema,
  organizationLines,
  overOrganization,
  underOrganization,
} from './index.ts';

const wide: LandingPolicy = {
  ...DEFAULT_LANDING_POLICY,
  level: 'deploy',
  workflow: 'release.yml',
  repository: { host: 'github.com', owner: 'Crew-Kite', name: 'demo-shop' },
  hold: ['src/billing'],
  sites: ['registry.npmjs.org', '*.pypi.org'],
  reviewer: 'any',
  tests: 'allow',
  dependencies: 'allow',
  scheduled: true,
  limits: {
    repairs: 5,
    minutes: 1440,
    perDay: 50,
    files: 500,
    lines: 20_000,
    usageLeft: 0,
    spotCheck: 0,
  },
};
const rules = (landing: OrganizationRules['landing']) =>
  OrganizationRulesSchema.parse({ version: 1, organization: 'Acme Security', landing });
const over = (landing: OrganizationRules['landing'], policy = wide) =>
  overOrganization(policy, rules(landing)).map(({ id, says }) => `${id}: ${says}`);

test('each rule of an organization takes back what is looser, and says which one it is', () => {
  for (const [landing, expected, says] of [
    [{ level: 'merge' }, { level: 'merge' }, 'level: as far as a merge'],
    [{ level: 'off' }, { level: 'off' }, 'level: nothing'],
    [{ repositories: ['acme/*'] }, { level: 'branch' }, 'repositories: acme/*'],
    [{ repositories: [] }, { level: 'branch' }, 'repositories: none'],
    [{ sites: ['*.npmjs.org'] }, { sites: ['registry.npmjs.org'] }, 'sites: *.npmjs.org'],
    [{ sites: ['pypi.org'] }, { sites: [] }, 'sites: pypi.org'],
    [
      { reviewer: 'other-family' },
      { reviewer: 'other-family' },
      'reviewer: by a provider that wrote none of the change',
    ],
    [{ tests: 'hold' }, { tests: 'hold' }, 'tests: wait for you'],
    [
      { dependencies: 'known' },
      { dependencies: 'known' },
      'dependencies: may land if GitHub knows no hole',
    ],
    [{ dependencies: 'hold' }, { dependencies: 'hold' }, 'dependencies: wait for you'],
    [{ scheduled: false }, { scheduled: false }, 'scheduled: do not land'],
  ] as [OrganizationRules['landing'], Partial<LandingPolicy>, string][]) {
    assert.deepEqual(underOrganization(wide, rules(landing)), { ...wide, ...expected });
    assert.deepEqual(over(landing), [says]);
  }
  const limits = { repairs: 1, minutes: 5, perDay: 2, files: 3, lines: 4, usageLeft: 30 };
  assert.deepEqual(
    underOrganization(wide, rules({ limits: { ...limits, spotCheck: 10 } })).limits,
    {
      ...limits,
      spotCheck: 10,
    },
  );
  assert.deepEqual(over({ limits: { lines: 1000, usageLeft: 30, spotCheck: 1 } }), [
    'lines: 1,000 at most',
    'usageLeft: 30% at least',
    'spotCheck: every change',
  ]);
});

test('rules that are as tight or tighter stay as they are', () => {
  const landing: OrganizationRules['landing'] = {
    level: 'deploy',
    repositories: ['github.com/crew-kite/DEMO-shop'],
    hold: ['src/auth', 'src/billing'],
    sites: ['registry.npmjs.org', '*.pypi.org'],
    dependencies: 'allow',
    limits: { perDay: 50, spotCheck: 0 },
  };
  assert.deepEqual(over(landing), []);
  assert.deepEqual(underOrganization(wide, rules(landing)), {
    ...wide,
    hold: ['src/auth', 'src/billing'],
  });
  const tight = { ...wide, limits: { ...wide.limits, spotCheck: 2, usageLeft: 80 } };
  assert.deepEqual(over({ limits: { spotCheck: 10, usageLeft: 10 } }, tight), []);
  // A rule that limits nothing is not listed as one.
  assert.deepEqual(
    organizationLines(
      rules({ level: 'deploy', reviewer: 'any', nightPass: true, scheduled: true }),
    ),
    [],
  );
});

test('whatever an organization writes, it never lets more through than the person did', () => {
  // A small generator with a fixed seed, so a failure can be run again.
  let seed = 7;
  const below = (count: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % count;
  };
  const one = <Value>(values: readonly Value[]) => values[below(values.length)] as Value;
  const some = <Value>(values: readonly Value[]) => values.filter(() => below(2));
  const maybe = <Value>(value: Value) => (below(2) ? value : undefined);
  const levels = ['off', 'branch', 'pull-request', 'merge', 'deploy'] as const;
  const limits = () => ({
    repairs: below(6),
    minutes: 5 + below(1000),
    perDay: 1 + below(50),
    files: 1 + below(500),
    lines: 1 + below(20_000),
    usageLeft: below(91),
    spotCheck: below(101),
  });
  const sites = ['a.dev', '*.a.dev', 'b.a.dev', '*.b.a.dev', 'c.dev'];
  const paths = ['src/a', 'src/b', 'infra', 'docs/**'];
  let changed = 0;
  for (let round = 0; round < 3000; round++) {
    const policy = LandingPolicySchema.parse({
      ...wide,
      level: one(levels),
      hold: some(paths),
      sites: some(sites),
      reviewer: one(['any', 'other-family']),
      tests: one(['hold', 'allow']),
      dependencies: one(['hold', 'known', 'allow']),
      scheduled: one([true, false]),
      limits: limits(),
    });
    const signed = rules(
      Object.fromEntries(
        Object.entries({
          level: maybe(one(levels)),
          repositories: maybe(some(['crew-kite/*', 'acme/demo-shop', 'ghe.dev/crew-kite/*'])),
          hold: maybe(some(paths)),
          sites: maybe(some(sites)),
          reviewer: maybe(one(['any', 'other-family'] as const)),
          tests: maybe(one(['hold', 'allow'] as const)),
          dependencies: maybe(one(['hold', 'known', 'allow'] as const)),
          scheduled: maybe(one([true, false])),
          limits: maybe(Object.fromEntries(Object.entries(limits()).filter(() => below(2)))),
        }).filter(([, value]) => value !== undefined),
      ),
    );
    const kept = underOrganization(policy, signed);
    assert.equal(landingLoosens(policy, kept), false, JSON.stringify([policy, signed]));
    assert.deepEqual(underOrganization(kept, signed), kept);
    assert.deepEqual(overOrganization(kept, signed), []);
    assert.ok(LandingPolicySchema.safeParse(kept).success);
    const differs =
      JSON.stringify({ ...kept, hold: [] }) !== JSON.stringify({ ...policy, hold: [] });
    assert.equal(overOrganization(policy, signed).length > 0, differs);
    if (differs) changed++;
  }
  assert.ok(changed > 1000, `${changed} rounds had something to take back`);
});

test('a name or a value this version does not know makes the rules unreadable', () => {
  const ok = (value: object) => OrganizationRulesSchema.safeParse(value).success;
  const base = { version: 1, organization: 'Acme Security', landing: {} };
  assert.ok(ok(base));
  for (const value of [
    { ...base, version: 2 },
    { ...base, organization: '' },
    { ...base, organization: 'Acme\nSecurity' },
    { ...base, more: 1 },
    { ...base, landing: { levl: 'merge' } },
    { ...base, landing: { level: 'ship' } },
    { ...base, landing: { limits: { perDya: 3 } } },
    { ...base, landing: { repositories: ['*'] } },
    { ...base, landing: { repositories: ['*/shop'] } },
    { ...base, landing: { hold: ['../other'] } },
    { ...base, landing: { hooks: { merge: { path: '/bin/may', sha256: null } } } },
    { ...base, log: { url: 'http://logs.acme.example/' } },
    { ...base, log: { url: 'https://me:secret@logs.acme.example/' } },
    { ...base, log: { required: true } },
  ])
    assert.ok(!ok(value), JSON.stringify(value));
});
