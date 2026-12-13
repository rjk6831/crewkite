import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PlanRecipe, PlanRecipeSchema } from '@crewkite/contracts';
import { dryRun, graphCosts, setFinalEffort } from './graph-model.ts';
import { recipeChanges, recipeSteps, revertChange } from './model.ts';

const on = (family: string) => ({ family, model: `${family}-model`, effort: 'default' });
const recipe = (roles: string[], checks: string[], graph?: object, maxSlices = 4): PlanRecipe =>
  PlanRecipeSchema.parse({
    schema: graph ? 2 : 1,
    name: 'Split and build',
    description: '',
    shape: 'change',
    crew: {
      name: 'Crew',
      members: [
        { role: 'orchestrator', selection: on('anthropic') },
        { role: 'builder', selection: on('openai') },
        ...roles.map((role) => ({ role, selection: on('google') })),
      ],
    },
    run: {
      flightMode: 'balanced',
      permissionPolicy: 'ask',
      handoff: { auto: false, mode: 'most-left' },
      maxSlices,
    },
    checks: checks.map((command) => ({ command })),
    trigger: { kind: 'manual' },
    budget: null,
    work: null,
    ...(graph ? { graph } : {}),
  });

test('the cost lines and the dry run count only the steps a run reaches', () => {
  // Claim: a cost line names turns or runs for a step only when the Steps list shows that step,
  // and a stage the graph leaves out runs the recipe's own checks, so a recipe with none counts
  // no check and no fix. A line or a dry run that counts a step the run never reaches fails here.
  const all = ['reviewer', 'fixer', 'challenger'];
  const blank = recipe([], []);
  const checked = recipe([], ['pnpm test']);
  for (const [name, draft] of [
    ['a blank recipe', blank],
    ['checks and no reviewer', checked],
    ['the whole crew and no graph', recipe(all, ['pnpm test'])],
    ['each slice challenged', recipe(all, [], { steps: { challenge: { when: 'each-slice' } } })],
    [
      'no review and no fix',
      recipe(all, ['pnpm test'], {
        steps: { review: { rounds: 0 }, fix: { fixes: 0, by: 'builder' } },
      }),
    ],
    [
      'nothing asks for a fix',
      recipe(all, ['pnpm test'], {
        steps: { review: { rounds: 0 }, challenge: { when: 'never' } },
        checks: { slice: [] },
      }),
    ],
    ['a stage that names a check', recipe([], ['pnpm test'], { checks: { merge: [] } })],
  ] as const) {
    const steps = new Set(recipeSteps(draft).map((step) => step.key));
    const costs = graphCosts(draft);
    const counts = (line: string) => !line.startsWith('No ');
    assert.deepEqual(
      {
        review: counts(costs.review),
        fix: counts(costs.fix),
        slice: counts(costs.slice),
        merge: counts(costs.merge),
        each: costs.challenge.startsWith('Challenge each slice'),
        end: costs.challenge.startsWith('One challenge after the last slice'),
      },
      {
        review: steps.has('review'),
        fix: steps.has('fix'),
        slice: steps.has('check'),
        merge: steps.has('check-merge'),
        each: steps.has('challenge-slice'),
        end: steps.has('challenge'),
      },
      name,
    );
  }

  // Counted by hand on the five sample slices, four of which write. A blank recipe builds each
  // once. One check and no reviewer adds the check at every stage and two fixes to each write.
  assert.deepEqual(
    [graphCosts(blank).fix, graphCosts(blank).accept, dryRun(blank).total],
    [
      'No slice fixes, since the slice gate has no check and nothing reviews or challenges a slice.',
      'No check at Accept.',
      'At most 8 turns for these five slices and closing steps. The plan and any conflict resolve come on top.',
    ],
  );
  assert.deepEqual(
    [graphCosts(checked).fix, dryRun(checked).accept, dryRun(checked).total],
    [
      'Up to 8 slice fixes in a 4-slice run, by the builder that took each slice.',
      'Accept: pnpm test.',
      'At most 16 turns for these five slices and closing steps. The plan and any conflict resolve come on top.',
    ],
  );
  assert.equal(
    graphCosts(recipe(all, [], { steps: { challenge: { when: 'each-slice' } } }, 8)).challenge,
    'Challenge each slice adds up to 16 turns including retries to an 8-slice run.',
  );
});

test('closing efforts can be changed and reverted independently of slice efforts', () => {
  const saved = recipe(['reviewer', 'challenger'], []);
  const draft = structuredClone(saved);
  setFinalEffort(draft, 'review', 'xhigh');
  setFinalEffort(draft, 'challenge', 'high');
  assert.deepEqual(
    recipeChanges(saved, draft).map((row) => row.path),
    ['graph.final.review', 'graph.final.challenge'],
  );
  const preview = dryRun(draft);
  assert.deepEqual(
    preview.closing.map(({ step, selection }) => [step, selection.effort]),
    [
      ['review', 'xhigh'],
      ['challenge', 'high'],
      ['fix', 'default'],
    ],
  );
  assert.match(preview.total, /^At most 42 turns /);
  const reverted = revertChange(saved, draft, 'graph.final.review');
  assert.deepEqual(reverted.graph, { final: { challenge: { effort: 'high' } } });
  setFinalEffort(reverted, 'challenge', null);
  assert.equal(reverted.graph, undefined);
  assert.deepEqual(
    dryRun({ ...saved, shape: 'report' }).closing.map((row) => row.step),
    ['challenge'],
  );
});
