import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeLocalPlan, readLocalPlan } from './local-plan-intake.ts';
import { validatePlan } from './plan.ts';

const draft = {
  planId: 'p1',
  goal: 'Add optional repeatable tag filtering.',
  slices: [
    {
      id: 1,
      title: 'Export TagFilterSchema',
      brief: 'Export the schema from manifest.ts.',
      files: ['src/manifest.ts'],
      depends: [],
      difficulty: 'easy',
      readOnly: false,
      doneWhen: ['custom:1'],
    },
    {
      id: 2,
      title: 'Filter selected tasks',
      brief: 'Add the filter to selectTasks.',
      files: ['src/runner.ts'],
      depends: [1],
      difficulty: 'hard',
      readOnly: false,
      doneWhen: ['custom:1'],
    },
  ],
};

const revise = (value: object) => ({
  ...draft,
  slices: [draft.slices[0], { ...draft.slices[1], ...value }],
});
const fence = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

test('Local intake keeps an archived-style draft through framing and scope errors', () => {
  const rows = [
    { name: 'untagged fence', reply: fence(draft) },
    {
      name: 'raw final frame',
      reply: `<|channel|>analysis<|message|>Read the task.<|end|><|start|>assistant<|channel|>final <|constrain|>json plan<|message|>${fence(draft)}`,
    },
    { name: 'bold heading', reply: `**Plan**\n\nThe change has two steps.\n\n${fence(draft)}` },
    {
      name: 'oversized range',
      reply: fence(revise({ fileRanges: [{ path: 'src/runner.ts', start: 1, end: 312 }] })),
    },
    { name: 'duplicate path', reply: fence(revise({ files: ['src/runner.ts', 'src/runner.ts'] })) },
    { name: 'absolute path', reply: fence(revise({ files: ['/scratch/checkout/src/runner.ts'] })) },
    { name: 'unknown path', reply: fence(revise({ files: ['src/run.ts'] })), unknown: true },
    { name: 'invalid check ID', reply: fence(revise({ doneWhen: ['custom:8'] })) },
  ];
  const options = {
    directory: '/scratch/checkout',
    paths: ['src/manifest.ts', 'src/runner.ts', 'src/run.test.ts'],
    checks: ['custom:1'],
  };
  for (const row of rows) {
    const original = readLocalPlan(row.reply);
    assert.ok(original, row.name);
    let normalized = normalizeLocalPlan(original.draft, options);
    if (row.unknown) {
      assert.deepEqual(normalized.questions, [
        {
          slice: 1,
          path: 'src/run.ts',
          files: ['src/runner.ts', 'src/run.test.ts', 'src/manifest.ts'],
          allowNew: true,
        },
      ]);
      const bad = normalizeLocalPlan(original.draft, options, [
        {
          slice: 1,
          path: 'src/run.ts',
          chosen: 'elsewhere.ts',
        },
      ]);
      assert.equal(bad.questions.length, 1);
      normalized = normalizeLocalPlan(original.draft, options, [
        {
          slice: 1,
          path: 'src/run.ts',
          chosen: 'src/runner.ts',
        },
      ]);
      const resolved = normalizeLocalPlan(original.draft, {
        ...options,
        symbols: (path) => (path === 'src/runner.ts' ? ['selectTasks'] : []),
      });
      assert.deepEqual(resolved, normalized);
    }
    assert.deepEqual(normalized.questions, [], row.name);
    assert.deepEqual(validatePlan(normalized.draft, true), { plan: draft }, row.name);
  }

  // The recorded correction dropped the directory containing the existing manifest.
  const missing = 'packages/manifest.ts';
  const existing = 'packages/bench/src/manifest.ts';
  const wrongDirectory = { ...draft, slices: [{ ...draft.slices[0], files: [missing] }] };
  const tree = {
    ...options,
    paths: [...options.paths, existing, 'packages/README.md'],
  };
  const grounded = normalizeLocalPlan(wrongDirectory, tree);
  assert.deepEqual(grounded.questions, [
    {
      slice: 0,
      path: missing,
      files: [existing, 'src/manifest.ts', 'packages/README.md'],
      allowNew: true,
    },
  ]);
  const selected = (chosen: string | null) =>
    normalizeLocalPlan(wrongDirectory, tree, [{ slice: 0, path: missing, chosen }]);
  assert.deepEqual(selected(existing), {
    draft: { ...wrongDirectory, slices: [{ ...draft.slices[0], files: [existing] }] },
    questions: [],
  });
  assert.deepEqual(selected('other/manifest.ts'), grounded);
  assert.deepEqual(selected(null), { draft: wrongDirectory, questions: [] });
  const crowded = {
    ...tree,
    paths: [existing, ...Array.from({ length: 20 }, (_, index) => `pkg${index}/manifest.ts`)],
  };
  const [question] = normalizeLocalPlan(wrongDirectory, crowded).questions;
  assert.equal(question.files.length, 12);
  assert.equal(question.files[0], existing);

  const content = JSON.stringify(draft);
  assert.equal(readLocalPlan(`<|channel|>commentary to=functions.edit<|message|>${content}`), null);
  assert.equal(readLocalPlan(`An example of a plan object:\n\n${fence(draft)}`), null);
  assert.equal(readLocalPlan(`${fence(draft)}\n\n${fence(draft)}`), null);
});
