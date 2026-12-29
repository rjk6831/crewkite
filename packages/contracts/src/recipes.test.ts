import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatCrewSchema } from './chat.ts';
import { SavedCrewSchema } from './crews.ts';
import { hashCanonical } from './hash.ts';
import {
  IssueRefusalSchema,
  PlanRecipeSchema,
  type PlanScheduleNote,
  PlanScheduleNoteSchema,
  planScheduleLine,
} from './recipes.ts';

const member = (role: string, family: string) => ({
  role,
  selection: { family, model: 'model-a', effort: 'default' },
  allowSubagents: false,
});
const manual = {
  schema: 1,
  name: 'Build and review',
  description: '',
  shape: 'change',
  crew: {
    name: 'Two providers',
    members: [
      member('orchestrator', 'anthropic'),
      member('builder', 'openai'),
      member('fixer', 'local'),
    ],
  },
  run: {
    flightMode: 'balanced',
    permissionPolicy: 'ask',
    handoff: { auto: false, mode: 'most-left' },
    maxSlices: 4,
  },
  checks: [{ command: 'pnpm test' }],
  trigger: { kind: 'manual' },
  budget: null,
  work: null,
};
const interval = { kind: 'interval', everyMinutes: 60 };
const budget = { maxRuns: 5, maxUsedPercent: { anthropic: 80, openai: 70 }, maxWaiting: 3 };
const work = { kind: 'request', text: 'Fix the oldest failing test.' };
const scheduled = { ...manual, trigger: interval, budget, work };
const repository = { host: 'github.com', owner: 'acme', name: 'shop' };
const issues = { kind: 'issues', repository, label: 'crewkite' };

test('a schedule needs a budget, its work and a limit for every metered provider a run can reach, and a manual recipe holds neither', () => {
  for (const [name, recipe, valid] of [
    ['a manual recipe with no budget and no work', manual, true],
    ['a schedule with budget and work', scheduled, true],
    ['a loop on GitHub issues', { ...scheduled, schema: 2, work: issues }, true],
    ['the same in schema 1, which no older CrewKite reads', { ...scheduled, work: issues }, false],
    [
      'a label with spaces around it',
      { ...scheduled, schema: 2, work: { ...issues, label: ' crewkite' } },
      false,
    ],
    [
      'a repository that is a path',
      { ...scheduled, schema: 2, work: { ...issues, repository: { ...repository, name: '..' } } },
      false,
    ],
    ['a schedule with no budget', { ...scheduled, budget: null }, false],
    ['a schedule with no work', { ...scheduled, work: null }, false],
    ['a manual recipe that carries a budget', { ...manual, budget }, false],
    ['a manual recipe that carries work', { ...manual, work }, false],
    [
      // Local has no metered allowance, so only the two metered providers need a limit.
      'a budget that leaves out a metered provider the crew names',
      { ...scheduled, budget: { ...budget, maxUsedPercent: { openai: 70 } } },
      false,
    ],
    [
      // A handoff can move a step to Google, which this budget sets no limit for.
      'automatic handoff with a limit missing for a provider outside the crew',
      { ...scheduled, run: { ...manual.run, handoff: { auto: true, mode: 'most-left' } } },
      false,
    ],
    [
      // A named builder on Google can take a slice, so Google needs its limit too.
      'a named builder on a metered provider the budget leaves out',
      {
        ...scheduled,
        schema: 2,
        crew: {
          name: 'Two builders',
          members: scheduled.crew.members.map((entry) =>
            entry.role === 'builder' ? { ...entry, name: 'Main' } : entry,
          ),
          builders: [{ name: 'Spare', selection: { family: 'google', model: 'model-a' } }],
        },
      },
      false,
    ],
    [
      'automatic handoff with a limit for every metered provider',
      {
        ...scheduled,
        run: { ...manual.run, handoff: { auto: true, mode: 'most-left' } },
        budget: { ...budget, maxUsedPercent: { anthropic: 80, openai: 70, google: 60 } },
      },
      true,
    ],
    [
      'a crew with no orchestrator',
      { ...manual, crew: { name: 'Solo', members: [member('builder', 'openai')] } },
      false,
    ],
    // Manual flight mode runs no plan, so the crew, the checks and the slice limit would be ignored.
    ['manual flight mode', { ...manual, run: { ...manual.run, flightMode: 'manual' } }, false],
    ['a report with no challenger', { ...manual, shape: 'report' }, false],
    [
      'the same check command twice',
      { ...manual, checks: [{ command: 'pnpm test' }, { command: 'pnpm test' }] },
      false,
    ],
  ] as const)
    assert.equal(PlanRecipeSchema.safeParse(recipe).success, valid, name);
});

test('a recipe written to disk and read back keeps its hash, and the hash is over the parsed value', () => {
  // Parsing fills the effort and the waiting limit when the file leaves them out. A hash over the
  // file's own text would then differ from the record's, and the file would read as changed.
  const sparse = {
    ...scheduled,
    crew: {
      name: 'Two providers',
      members: scheduled.crew.members.map((entry) => ({
        ...entry,
        selection: { family: entry.selection.family, model: entry.selection.model },
      })),
    },
    budget: { maxRuns: 5, maxUsedPercent: budget.maxUsedPercent },
  };
  const parsed = PlanRecipeSchema.parse(sparse);
  const reread = PlanRecipeSchema.parse(JSON.parse(JSON.stringify(parsed, null, 2)));
  assert.equal(hashCanonical(reread), hashCanonical(parsed));
  assert.equal(hashCanonical(parsed), hashCanonical(PlanRecipeSchema.parse(scheduled)));
  assert.notEqual(hashCanonical(sparse), hashCanonical(parsed));
});

test('a schema 1 recipe parses to the value and the hash it had before schema 2', () => {
  // Saved versions are named by the hash of the parsed value. A schema 2 field that showed up in a
  // schema 1 parse, even as undefined, would mark every saved recipe changed and pause its loop.
  const file = {
    schema: 1,
    name: 'Nightly test fixes',
    description: 'Fix the oldest failing test.\nOne slice per failing file.',
    shape: 'change',
    crew: {
      name: 'Full crew',
      members: [
        {
          role: 'orchestrator',
          selection: { family: 'anthropic', model: 'model-o', effort: 'high' },
        },
        {
          role: 'builder',
          selection: { family: 'openai', model: 'model-b' },
          allowSubagents: false,
        },
        { role: 'reviewer', selection: { family: 'google', model: 'model-r', effort: 'medium' } },
        { role: 'fixer', selection: { family: 'local', model: 'model-f' } },
        {
          role: 'challenger',
          selection: { family: 'anthropic', model: 'model-c' },
          allowSubagents: true,
        },
      ],
    },
    run: {
      flightMode: 'glide',
      permissionPolicy: 'allow-edits',
      handoff: { auto: true, mode: 'even-spend' },
      maxSlices: 6,
    },
    checks: [{ command: 'pnpm test' }, { command: 'pnpm lint' }],
    trigger: { kind: 'reset', family: 'openai' },
    budget: { maxRuns: 30, maxUsedPercent: { openai: 80, anthropic: 70, google: 60 } },
    work: { kind: 'request', text: 'Fix the oldest failing test.' },
  };
  const [orchestrator, builder, reviewer, fixer, challenger] = file.crew.members;
  const parsed = PlanRecipeSchema.parse(file);
  assert.deepEqual(parsed, {
    ...file,
    crew: {
      ...file.crew,
      members: [
        orchestrator,
        { ...builder, selection: { ...builder?.selection, effort: 'default' } },
        reviewer,
        { ...fixer, selection: { ...fixer?.selection, effort: 'default' } },
        { ...challenger, selection: { ...challenger?.selection, effort: 'default' } },
      ],
    },
    budget: { ...file.budget, maxWaiting: 3 },
  });
  // Taken from this file parsed by the schema before schema 2 existed.
  assert.equal(
    hashCanonical(parsed),
    '3061d9347dd14f30322d0e8c61a8e057a15a4135798466885d401c3c8f228a57',
  );
});

test('a graph or named builders need schema 2, and a graph names only what its crew and checks hold', () => {
  const local = { family: 'local', model: 'model-l', effort: 'default' };
  const crew = {
    name: 'Two builders',
    members: [
      member('orchestrator', 'anthropic'),
      { ...member('builder', 'openai'), name: 'Main' },
      member('reviewer', 'google'),
      member('fixer', 'anthropic'),
      member('challenger', 'anthropic'),
    ],
    builders: [{ name: 'On device', selection: local }],
  };
  const graph = {
    steps: {
      review: { rounds: 1 },
      fix: { by: 'fixer', fixes: 2 },
      challenge: { when: 'each-slice' },
    },
    assign: [
      { when: { readOnly: true }, to: 'On device' },
      { when: { difficulty: 'hard' }, to: 'fixer' },
    ],
    local: { fallback: true },
    checks: { slice: ['pnpm lint'], merge: [], accept: ['pnpm test', 'pnpm lint'] },
  };
  const named = {
    ...manual,
    schema: 2,
    crew,
    checks: [{ command: 'pnpm test' }, { command: 'pnpm lint' }],
    graph,
  };
  const without = (role: string) => ({
    ...crew,
    members: crew.members.filter((entry) => entry.role !== role),
  });
  for (const [name, recipe, valid] of [
    ['a schema 2 recipe with named builders and a graph', named, true],
    ['the same recipe as schema 1', { ...named, schema: 1 }, false],
    ['schema 1 with named builders and no graph', { ...named, schema: 1, graph: undefined }, false],
    [
      'schema 1 with a graph and no named builders',
      { ...manual, graph: { local: { fallback: true } } },
      false,
    ],
    ['schema 2 with no graph', { ...manual, schema: 2 }, true],
    [
      'a rule that names a builder the crew does not have',
      { ...named, graph: { ...graph, assign: [{ when: {}, to: 'Spare' }] } },
      false,
    ],
    [
      'a rule that sends slices to a fixer the crew does not have',
      { ...named, crew: without('fixer'), graph: { ...graph, steps: {} } },
      false,
    ],
    // The first rule matches hard slices too, since it names no difficulty.
    [
      'every read-only slice to Local with the fallback off',
      { ...named, graph: { ...graph, local: { fallback: false } } },
      false,
    ],
    [
      'easy slices to Local with the fallback off',
      {
        ...named,
        graph: {
          ...graph,
          assign: [{ when: { difficulty: 'easy' }, to: 'On device' }],
          local: { fallback: false },
        },
      },
      true,
    ],
    [
      'a check stage that names a check the recipe does not hold',
      { ...named, graph: { ...graph, checks: { slice: ['pnpm build'] } } },
      false,
    ],
    ['review rounds with no reviewer in the crew', { ...named, crew: without('reviewer') }, false],
    [
      'a report that challenges each slice',
      { ...named, shape: 'report', graph: { steps: { challenge: { when: 'each-slice' } } } },
      false,
    ],
  ] as const)
    assert.equal(PlanRecipeSchema.safeParse(recipe).success, valid, name);
});

test('a builder name is short and plain, and each builder of a crew has its own', () => {
  const selection = { family: 'openai', model: 'model-a', effort: 'default' };
  const crew = (main: string | undefined, ...extra: string[]) => ({
    name: 'Crew',
    members: [{ role: 'builder', ...(main === undefined ? {} : { name: main }), selection }],
    ...(extra.length ? { builders: extra.map((name) => ({ name, selection })) } : {}),
  });
  for (const [name, value, valid] of [
    ['letters, digits, spaces and hyphens', crew('Main', 'Local helper-2', 'Élan'), true],
    ['a lone builder with a name', crew('Main'), true],
    ['a name that starts with a digit', crew('Main', '2nd'), false],
    ['a name that ends in a space', crew('Main', 'Fast '), false],
    ['a name of 25 characters', crew('Main', 'A'.repeat(25)), false],
    ['a name with other punctuation', crew('Main', 'Fast_one'), false],
    // A rule sends slices to the fixer by that word.
    ['a builder named fixer', crew('Main', 'Fixer'), false],
    ['two names that differ only in case', crew('Main', 'main'), false],
    ['named builders beside an unnamed builder', crew(undefined, 'Fast'), false],
    ['three named builders beside the builder', crew('Main', 'One', 'Two', 'Three'), false],
    ['an empty list of named builders', { ...crew('Main'), builders: [] }, false],
    [
      'a name on a role other than the builder',
      {
        ...crew('Main'),
        members: [...crew('Main').members, { role: 'reviewer', name: 'Eyes', selection }],
      },
      false,
    ],
  ] as const)
    assert.equal(ChatCrewSchema.safeParse(value).success, valid, name);
  // A saved crew keeps the same rules, and a named builder there may wait for its model.
  const saved = { id: 'two', name: 'Two', flightMode: 'balanced' };
  assert.equal(
    SavedCrewSchema.safeParse({
      ...saved,
      ...crew('Main'),
      name: 'Two',
      builders: [{ name: 'Spare', selection: null }],
    }).success,
    true,
  );
  assert.equal(
    SavedCrewSchema.safeParse({ ...saved, ...crew('Main', 'main'), name: 'Two' }).success,
    false,
  );
});

test('every schedule note reads as one plain line', () => {
  const at = '2026-11-18T08:00:00.000Z';
  const notes: PlanScheduleNote[] = [
    { code: 'run-limit', at, runs: 5 },
    { code: 'dry-runs', at },
    { code: 'once-done', at },
    { code: 'checklist-done', at, path: 'TODO.md' },
    { code: 'features-verified', at },
    { code: 'by-person', at },
    { code: 'waiting-limit', at, waiting: 1 },
    { code: 'waiting-limit', at, waiting: 3 },
    { code: 'recipe-changed', at },
    { code: 'recipe-missing', at },
    { code: 'recipe-invalid', at },
    { code: 'checklist-unreadable', at, path: 'TODO.md' },
    { code: 'checklist-unreadable', at, path: 'TODO.md', line: 12 },
    { code: 'issues-none', at, repository, label: 'crewkite' },
    ...IssueRefusalSchema.options.map((why) => ({
      code: 'issues-none' as const,
      at,
      repository,
      label: 'crewkite',
      passed: { number: 12, why, count: 1 },
    })),
    { code: 'issues-unread', at, reason: 'gh could not start.' },
    { code: 'start-refused', at, reason: 'This project has no commit yet.' },
    { code: 'run-active', at },
    { code: 'allowance-unknown', at, family: 'anthropic' },
    { code: 'reset-unknown', at, family: 'anthropic' },
    { code: 'allowance-limit', at, family: 'openai', used: 86, limit: 80 },
    { code: 'not-connected', at, family: 'local' },
    { code: 'model-unknown', at, family: 'openai' },
    { code: 'terms-pending', at, family: 'google' },
    { code: 'missed', at, runs: 1 },
    { code: 'missed', at, runs: 4 },
  ];
  // A code added to the contract with no sample here would ship a line nobody read.
  assert.deepEqual(
    [...new Set(notes.map((note) => note.code))].sort(),
    PlanScheduleNoteSchema.options.map((option) => option.shape.code.value).sort(),
  );
  for (const note of notes) {
    const line = planScheduleLine(PlanScheduleNoteSchema.parse(note));
    assert.match(line, /^[A-Z][^\n]*\.$/, note.code);
    assert.doesNotMatch(line, /undefined|\$\{/, note.code);
  }
  assert.equal(
    planScheduleLine({ code: 'waiting-limit', at, waiting: 1 }),
    'Paused. 1 run is waiting for you.',
  );
  assert.equal(
    planScheduleLine({
      code: 'issues-none',
      at,
      repository: { ...repository, host: 'git.example.com' },
      label: 'crewkite',
      passed: { number: 12, why: 'long', count: 3 },
    }),
    'Did not start. Issue 12 of git.example.com/acme/shop is longer than a request can be. Shorten it, then label it again. 2 more issues wait too.',
  );
  assert.equal(
    planScheduleLine({ code: 'allowance-limit', at, family: 'openai', used: 86, limit: 80 }),
    'Did not start. OpenAI is at 86% used. The limit for this loop is 80%.',
  );
});
