import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { type TestContext, test } from 'node:test';
import { createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { setup } from '../store/controller-fixture.ts';

const selection = { family: 'openai', model: 'fixture-model', effort: 'default' } as const;

/**
 * A registered project whose default crew pins the orchestrator to a scripted family that answers
 * every turn with `answer`.
 */
async function project(t: TestContext, answer: string) {
  const adapter = createScriptedChatAdapter({
    family: 'openai',
    turns: [[{ kind: 'text', itemId: 'answer', chunks: [answer] }]],
  });
  const { controller, command, draft, source } = await setup(t, {
    chatAdapters: new Map([['openai', adapter]]),
  });
  const { projectId } = draft.payload as { projectId: string };
  const run = (name: string, payload: object) =>
    controller.execute(command(name, payload, 0), 'local-owner');
  const crew = {
    id: 'recipes',
    name: 'Recipes',
    members: [
      { role: 'builder', selection: null },
      { role: 'orchestrator', selection },
    ],
    flightMode: 'manual',
  };
  assert.equal((await run('SaveCrew', { crew })).outcome, 'applied');
  assert.equal((await run('SetDefaultCrew', { id: 'saved:recipes' })).outcome, 'applied');
  const kept = async () => {
    const read = await run('ReadRecipes', { projectId });
    return {
      recipes: read.data?.kind === 'recipes' ? read.data.recipes.length : null,
      files: execFileSync('git', ['status', '--porcelain'], { cwd: source.directory }).toString(),
    };
  };
  return { controller, command, projectId, adapter, run, kept };
}

test('a description runs one read-only orchestrator turn, and a valid answer becomes a draft that names its described and default fields', async (t) => {
  const crew = {
    name: 'Sweep',
    members: [
      { role: 'orchestrator', selection },
      { role: 'builder', selection },
      { role: 'fixer', selection },
    ],
  };
  const graph = {
    steps: { fix: { by: 'fixer', fixes: 1 } },
    checks: { accept: ['pnpm test'] },
  };
  const answer = `A nightly sweep.

\`\`\`json
${JSON.stringify({
  name: 'Nightly test sweep',
  description: 'Fix failing tests.',
  crew,
  checks: [{ command: 'pnpm test' }],
  graph,
})}
\`\`\``;
  const { projectId, adapter, run, kept } = await project(t, answer);
  const before = await kept();
  const description = 'Fix failing tests with one fix per slice, and run the tests at Accept.';

  const result = await run('DraftRecipeFromDescription', { projectId, description });

  // The fields the answer left out take the values a new recipe starts with, and say so.
  assert.deepEqual(result, {
    outcome: 'applied',
    data: {
      kind: 'recipe-described',
      recipe: {
        schema: 2,
        name: 'Nightly test sweep',
        description: 'Fix failing tests.',
        shape: 'change',
        crew,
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
        graph,
      },
      described: ['name', 'description', 'crew', 'checks', 'graph'],
      defaults: ['shape', 'run', 'trigger', 'work', 'budget'],
    },
  });
  assert.deepEqual(await kept(), before);

  assert.equal(adapter.requests.length, 1);
  const request = adapter.requests[0] as (typeof adapter.requests)[number] & {
    threadTools?: boolean;
  };
  assert.equal(request.role, 'orchestrator');
  assert.deepEqual(request.selection, selection);
  assert.deepEqual(
    [request.readOnly, request.permissionPolicy, request.permissionGrants, request.threadTools],
    [true, 'ask', [], false],
  );
  assert.match(request.prompt, /one fix per slice/);
});

test('an answer the recipe contract refuses is refused with its reason, nothing is kept, and a retried key runs no second turn', async (t) => {
  // A stray key is the case a lenient reader would drop and run. The contract refuses it whole.
  const { controller, command, projectId, adapter, kept } = await project(
    t,
    '```json\n{"name": "Sweep", "retries": 3}\n```',
  );
  const before = await kept();
  const draft = command(
    'DraftRecipeFromDescription',
    { projectId, description: 'Retry three times.' },
    0,
  );
  const refused = {
    outcome: 'blocked',
    reason: 'recipe-draft-invalid',
    next: 'The answer does not pass the recipe rules. Unrecognized key: "retries". Describe it again, or start from New recipe.',
  };

  assert.deepEqual(await controller.execute(draft, 'local-owner'), refused);
  assert.deepEqual(await controller.execute(draft, 'local-owner'), refused);
  assert.equal(adapter.requests.length, 1);
  assert.deepEqual(await kept(), before);
});
