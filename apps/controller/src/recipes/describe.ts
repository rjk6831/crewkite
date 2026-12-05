import {
  type ChatModelSelection,
  type Command,
  type CommandResult,
  MAX_PLAN_RECIPE_CHECKS,
  MAX_PLAN_SLICES,
  type PlanRecipe,
  type PlanRecipeDescribed,
  PlanRecipeFieldSchema,
  PlanRecipeSchema,
  planRecipeSchemaFor,
} from '@crewkite/contracts';
import type { ChatTurnResult } from '../chat/adapter.ts';
import { answerJson } from '../design/describe.ts';
import { isObject } from '../design/import.ts';
import { RecipeRefused } from './service.ts';

// A recipe from the person's words asks the orchestrator once, in the turn a design draft runs.
// That turn starts read only with no grants, belongs to no thread and runs in an empty folder, and
// any ask it raises is denied. The answer is held to the recipe contract as it stands. One the
// contract refuses is refused with the contract's reason and nothing is kept, since a repaired
// recipe would run something no one wrote. A field the answer leaves out takes the value a new recipe starts with, and the
// draft names each one. Nothing is saved until the person reviews the draft and saves it.

type Payload = Extract<Command, { command: 'DraftRecipeFromDescription' }>['payload'];

/** Runs one read-only orchestrator turn on `selection`. */
export type DescribeTurn = (input: {
  projectId: string;
  selection: ChatModelSelection;
  systemContext: string;
  prompt: string;
  deadlineMs: number;
}) => Promise<ChatTurnResult>;

export type DescribeDeps = {
  projectPath: (projectId: string) => string | undefined;
  /** The controller's clock as an ISO time, so a once trigger can be set after it. */
  now: () => string;
  /** The model a project's own question runs on. Null when no provider can run it. */
  selection: () => ChatModelSelection | null;
  turn: DescribeTurn;
};

/** The person waits on the draft with the page open, so it gets three minutes, as a design draft. */
const DEADLINE_MS = 3 * 60_000;
const NEXT = 'Describe it again, or start from New recipe.';

const instruction = (
  selection: ChatModelSelection,
  now: string,
) => `You draft a recipe for a plan run from the person's description. A recipe keeps the setup of a run so it can run again: the crew, how the run asks, its checks and, for a loop, when it starts, its work and its budget. Work from the description alone. Do not read files or run commands. Answer with one JSON object in a fenced json block and nothing else.

Set only the top-level fields the description calls for. A top-level field you leave out takes its default, and the person sees which ones did. A field you set is taken as you write it, with nothing filled in, so a "run" with only "maxSlices" is refused. The whole answer is refused for any key this shape lacks or any value outside its bounds.

{
  "name": one line, at most 80 characters,
  "description": what the recipe is for, at most 1000 characters,
  "shape": "change" when the crew edits files and the run ends ready for Accept, or "report" when every slice only reads and the run ends with one message,
  "crew": {"name": one line, at most 60 characters, "members": [{"role": "orchestrator", "builder", "reviewer", "fixer" or "challenger", "selection": ${JSON.stringify(selection)}}]},
  "run": {"flightMode": "balanced" or "glide", "permissionPolicy": "ask", "allow-edits" or "allow-all", "handoff": {"auto": true or false, "mode": "most-left", "resets-first", "even-spend" or "local-first"}, "maxSlices": 1 to ${MAX_PLAN_SLICES}},
  "checks": [{"command": "pnpm test"}],
  "trigger": {"kind": "manual"}, {"kind": "interval", "everyMinutes": 15 to 10080}, {"kind": "once", "at": an ISO 8601 time after ${now}} or {"kind": "reset", "family": "openai", "anthropic" or "google"},
  "work": null, or {"kind": "request", "text": the request each run gets},
  "budget": null, or {"maxRuns": 1 to 1000, "maxUsedPercent": {"openai": 1 to 99, "anthropic": 1 to 99, "google": 1 to 99}, "maxWaiting": 1 to 20},
  "graph": {
    "steps": {"review": {"rounds": 0 to 3}, "fix": {"by": "fixer" or "builder", "fixes": 0 to 2}, "challenge": {"when": "end", "each-slice" or "never"}},
    "assign": [{"when": {"difficulty": "easy", "medium" or "hard", "readOnly": true or false, "fitsLocal": true or false}, "to": "fixer"}],
    "local": {"fallback": true or false},
    "checks": {"slice": [commands], "merge": [commands], "accept": [commands]}
  }
}

- The crew has an orchestrator and a builder, and may add a reviewer, a fixer and a challenger, each role once. Every member uses the selection shown. A report needs a challenger.
- A check is one plain command such as "pnpm test", with no shell operators, at most ${MAX_PLAN_RECIPE_CHECKS} checks, each once.
- A manual trigger has null work and a null budget. Any other trigger needs both, and its budget sets a limit for each provider the crew uses other than local.
- Leave graph out unless the description says how slices are reviewed, fixed, challenged or assigned, or which checks run where. A graph step needs its role in the crew, a rule sends slices to "fixer" only when the crew has one, and a stage of graph.checks names commands from "checks". Leave out any part of graph the description does not set.`;

/** The value a new recipe starts with in every field, the editor's blank recipe on `selection`. */
const blank = (selection: ChatModelSelection): Omit<PlanRecipe, 'schema'> => ({
  name: 'Recipe',
  description: '',
  shape: 'change',
  crew: {
    name: 'Crew',
    members: [
      { role: 'orchestrator', selection },
      { role: 'builder', selection },
    ],
  },
  run: {
    flightMode: 'balanced',
    permissionPolicy: 'ask',
    handoff: { auto: false, mode: 'most-left' },
    maxSlices: 4,
  },
  checks: [],
  trigger: { kind: 'manual' },
  budget: null,
  work: null,
});

/**
 * Asks for a recipe and holds the answer to the contract. A refusal says why there is none: no
 * orchestrator ready, a usage limit, a turn that failed, an answer with no JSON object, or the
 * contract's first problem with the answer. Nothing retries, and nothing moves to another
 * provider or to credits.
 */
export async function describeRecipe(
  deps: DescribeDeps,
  payload: Payload,
): Promise<PlanRecipeDescribed> {
  if (!deps.projectPath(payload.projectId))
    throw new RecipeRefused('project-not-found', 'Choose a registered project.');
  const selection = deps.selection();
  if (!selection)
    throw new RecipeRefused(
      'provider-not-connected',
      'No orchestrator is ready to draft. Connect a provider in Settings, then describe it again.',
    );
  const result = await deps.turn({
    projectId: payload.projectId,
    selection,
    systemContext: instruction(selection, deps.now()),
    prompt: ['Description:', payload.description].join('\n'),
    deadlineMs: DEADLINE_MS,
  });
  const said = result.failure?.message ?? 'The draft stopped before it finished.';
  if (result.stopReason === 'limit')
    throw new RecipeRefused(
      'recipe-draft-limit',
      `${said} Try again after the reset, or start from New recipe.`,
    );
  if (result.stopReason !== 'done')
    throw new RecipeRefused('recipe-draft-failed', `${said} ${NEXT}`);
  const answer = answerJson(result.assistantText);
  if (!isObject(answer))
    throw new RecipeRefused('recipe-draft-unreadable', `The answer held no recipe. ${NEXT}`);
  // Schema 2 holds every recipe schema 1 does, so the answer is read on it unless it names its
  // own, and the draft then takes the lowest schema that holds it.
  const parsed = PlanRecipeSchema.safeParse({ ...blank(selection), schema: 2, ...answer });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.map(String).join('.');
    // A key or a message from the answer may hold control characters. The line stays one line.
    const problem = `${where ? `${where}: ` : ''}${issue?.message ?? 'Not a recipe.'}`
      .replace(/[\p{Cc}\u2028\u2029]/gu, ' ')
      .slice(0, 300)
      .toWellFormed()
      .replace(/[^.]$/, '$&.');
    throw new RecipeRefused(
      'recipe-draft-invalid',
      `The answer does not pass the recipe rules. ${problem} ${NEXT}`,
    );
  }
  const recipe = Object.hasOwn(answer, 'schema')
    ? parsed.data
    : PlanRecipeSchema.parse({ ...parsed.data, schema: planRecipeSchemaFor(parsed.data) });
  const fields = PlanRecipeFieldSchema.options;
  return {
    recipe,
    described: fields.filter((field) => Object.hasOwn(answer, field)),
    defaults: fields.filter((field) => !Object.hasOwn(answer, field)),
  };
}

/**
 * Asks before the command's transaction opens, so a slow model holds up no other command, then
 * answers the command inside it with what the model gave. The receipt keeps that answer, so a
 * retried key asks no model again.
 */
export class RecipeDescriptions {
  private readonly deps: DescribeDeps;
  private drafted?: { payload: Payload; outcome: PlanRecipeDescribed | RecipeRefused };

  constructor(deps: DescribeDeps) {
    this.deps = deps;
  }

  async describing(payload: Payload, commit: () => CommandResult): Promise<CommandResult> {
    let outcome: PlanRecipeDescribed | RecipeRefused;
    try {
      outcome = await describeRecipe(this.deps, payload);
    } catch (failure) {
      if (!(failure instanceof RecipeRefused)) throw failure;
      outcome = failure;
    }
    this.drafted = { payload, outcome };
    try {
      return commit();
    } finally {
      this.drafted = undefined;
    }
  }

  /** The outcome `describing` got for this payload. A draft saves nothing. */
  command(payload: Payload): CommandResult {
    const outcome = this.drafted?.payload === payload ? this.drafted.outcome : undefined;
    if (!outcome) return { outcome: 'blocked', reason: 'recipe-draft-failed', next: NEXT };
    if (outcome instanceof RecipeRefused)
      return { outcome: 'blocked', reason: outcome.reason, next: outcome.next };
    return { outcome: 'applied', data: { kind: 'recipe-described', ...outcome } };
  }
}
