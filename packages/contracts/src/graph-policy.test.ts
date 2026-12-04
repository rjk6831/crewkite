import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCrew, ChatFamily } from './chat.ts';
import { dryRunGraph, type GraphSlice, pickByRules, resolveGraphPolicy } from './graph-policy.ts';
import type { PlanAssignRule } from './recipes.ts';

const on = (family: ChatFamily, model = `${family}-model`) => ({
  family,
  model,
  effort: 'default',
});
const full: ChatCrew = {
  name: 'Full crew',
  members: [
    { role: 'orchestrator', selection: on('anthropic') },
    { role: 'builder', selection: on('openai') },
    { role: 'reviewer', selection: on('google') },
    { role: 'fixer', selection: on('anthropic') },
    { role: 'challenger', selection: on('anthropic') },
  ],
};

test('with no graph the policy keeps the runner as it was', () => {
  const runner = {
    builders: [{ name: null, selection: on('openai') }],
    fixer: on('anthropic'),
    reviewRounds: 3,
    fixBy: 'fixer',
    fixLimit: 2,
    challenge: 'end',
    assign: null,
    localFallback: true,
    checks: { slice: null, merge: null, accept: null },
  };
  const solo: ChatCrew = { name: 'Solo', members: full.members.slice(0, 2) };
  for (const [name, recipe, crew, expected] of [
    ['a thread with no recipe', null, full, runner],
    ['a schema 2 recipe with no graph', {}, full, runner],
    ['a graph that sets nothing', { graph: {} }, full, runner],
    // No reviewer means no review, no fixer means the builder fixes, and no challenger means none.
    [
      'a crew of an orchestrator and a builder',
      null,
      solo,
      { ...runner, fixer: null, reviewRounds: 0, fixBy: 'builder', challenge: 'never' },
    ],
  ] as const)
    assert.deepEqual(resolveGraphPolicy(recipe, crew), expected, name);
});

test('the first assignment rule that matches takes the slice', () => {
  const assign: PlanAssignRule[] = [
    { when: { readOnly: true, fitsLocal: true }, to: 'On device' },
    { when: { difficulty: 'hard' }, to: 'fixer' },
    { when: { difficulty: 'hard', readOnly: false }, to: 'Main' },
    { when: { difficulty: 'easy' }, to: 'Spare' },
  ];
  const slice = (difficulty: GraphSlice['difficulty'], readOnly: boolean, fitsLocal: boolean) => ({
    difficulty,
    readOnly,
    fitsLocal,
  });
  for (const [name, value, expected] of [
    [
      'an easy slice that reads and fits Local',
      slice('easy', true, true),
      { to: 'On device', rule: 0 },
    ],
    [
      'a hard slice that reads and fits Local',
      slice('hard', true, true),
      { to: 'On device', rule: 0 },
    ],
    ['a hard slice that writes', slice('hard', false, true), { to: 'fixer', rule: 1 }],
    ['an easy slice that writes', slice('easy', false, false), { to: 'Spare', rule: 3 }],
    ['a medium slice that writes', slice('medium', false, true), null],
  ] as const)
    assert.deepEqual(pickByRules(value, { assign }), expected, name);
  assert.equal(pickByRules(slice('easy', true, true), { assign: null }), null);
});

test('the dry run of a mixed plan says who builds each slice and counts the most turns', () => {
  const crew: ChatCrew = {
    ...full,
    members: full.members.map((member) =>
      member.role === 'builder' ? { ...member, name: 'Main' } : member,
    ),
    builders: [{ name: 'On device', selection: on('local') }],
  };
  const sample: GraphSlice[] = [
    { difficulty: 'easy', readOnly: false, fitsLocal: true },
    { difficulty: 'hard', readOnly: false, fitsLocal: false },
    { difficulty: 'medium', readOnly: true, fitsLocal: true },
    { difficulty: 'easy', readOnly: true, fitsLocal: false },
    { difficulty: 'medium', readOnly: false, fitsLocal: true },
  ];
  const run = dryRunGraph(
    resolveGraphPolicy(
      {
        graph: {
          steps: {
            review: { rounds: 1 },
            fix: { by: 'fixer', fixes: 2 },
            challenge: { when: 'each-slice' },
          },
          assign: [
            { when: { readOnly: true }, to: 'On device' },
            { when: { difficulty: 'hard' }, to: 'fixer' },
          ],
          checks: { slice: ['pnpm lint'], accept: ['pnpm test'] },
        },
      },
      crew,
    ),
    sample,
  );
  assert.deepEqual(
    run.slices.map((row) => [
      row.to?.name ?? row.to?.role,
      row.rule,
      row.local.tried,
      row.local.fallback?.name ?? null,
      row.turns,
    ]),
    [
      // Build, one review, two fixes and the slice's challenge.
      ['Main', null, false, null, 5],
      ['fixer', 1, false, null, 5],
      // A Local build that outgrows the window is one more turn before Main builds it again.
      ['On device', 0, true, 'Main', 2],
      // The fit check passes the rule's Local pick over, so Main builds it.
      ['Main', 0, false, null, 1],
      ['Main', null, false, null, 5],
    ],
  );
  assert.deepEqual(run.slices[0]?.checks, { slice: ['pnpm lint'], merge: null });
  assert.deepEqual(run.slices[2]?.checks, { slice: [], merge: [] });
  assert.deepEqual(run.accept, ['pnpm test']);
  assert.equal(run.turns, 18);
  // With no graph a hard slice goes to the fixer, each writing slice takes a build, three reviews
  // and two fixes, and the challenger runs once at the end.
  const before = dryRunGraph(resolveGraphPolicy(null, full), sample);
  assert.deepEqual(
    before.slices.map((row) => row.to?.role),
    ['builder', 'fixer', 'builder', 'builder', 'builder'],
  );
  assert.equal(before.turns, 3 * 6 + 2 + 1);
});
