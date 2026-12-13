import {
  AnthropicNativeProfileSchema,
  type ChatCrew,
  ChatCrewSchema,
  type ChatFailure,
  type ChatFamily,
  type ChatMessage,
  type ChatModelSelection,
  type ChatRole,
  type ChatTurn,
  type Connection,
  type ConnectionsRead,
  MAX_PLAN_SLICES,
  NativeProfileSchema,
  type PlanRecipeGraph,
  PlanRecipeGraphSchema,
  PlanRecipeSchema,
} from '@crewkite/contracts';
import type { startController } from '@crewkite/controller';
import { createDemoFixtures } from '@crewkite/testkit';
import type { Task } from './manifest.ts';
import type { Account, CrewTask, RunCrew, Stall } from './report.ts';
import { type ScriptedPlan, type ScriptedRoute, scriptedAdapter } from './scripted.ts';

// The crew configurations of docs/bench.md. A crew run builds the crew and its flight mode on each
// thread and then drives the controller's own behavior: automatic handoff on a limit, the set
// pause and the person's Continue on set 2. Nothing here decides how work moves between accounts
// or stops at a budget.

export type CrewSetup = {
  crew: ChatCrew;
  graph?: PlanRecipeGraph;
  /** True for `crew-two-accounts`: set 2 holds a second OpenAI and a second Anthropic account. */
  secondAccounts: boolean;
};

/**
 * ADR 0075 leaves the move to set 2 to the person's click, so a live run asks the person and sends
 * Continue only on a yes. A scripted run has nobody to ask, and its fixtures answer yes. Either way
 * the answer is recorded with who gave it.
 */
export const choiceRule = (scripted: boolean) =>
  scripted
    ? 'When every provider in set 1 is at a limit and set 2 has room, the scripted run answers yes for the person once per task and sends Continue on set 2. The record says scripted-click.'
    : 'When every provider in set 1 is at a limit and set 2 has room, the runner asks you in the terminal and sends Continue on set 2 only when you answer yes. The record says person.';

const SECOND_ACCOUNT_FAMILIES: readonly ChatFamily[] = ['openai', 'anthropic'];

type CrewFile = ChatCrew & { graph?: PlanRecipeGraph };

export function benchRecipe(
  crew: ChatCrew,
  graph: PlanRecipeGraph,
  permissionPolicy: 'allow-all' | 'allow-edits',
  commands: string[],
) {
  return PlanRecipeSchema.parse({
    schema: 2,
    name: crew.name,
    description: '',
    shape: 'change',
    crew,
    graph,
    run: {
      flightMode: 'glide',
      permissionPolicy,
      handoff: { auto: true, mode: 'most-left' },
      maxSlices: MAX_PLAN_SLICES,
    },
    checks: commands.map((command) => ({ command })),
    trigger: { kind: 'manual' },
    budget: null,
    work: null,
  });
}

/** Validate the graph with the same rules as a saved recipe, before starting a controller. */
export function parseCrew(text: string): CrewFile {
  const { graph, ...crew } = ChatCrewSchema.safeExtend({
    graph: PlanRecipeGraphSchema.optional(),
  }).parse(JSON.parse(text));
  if (!graph) return crew;
  // At launch every stage command must also be a visible check of the task.
  const commands = [...new Set(Object.values(graph.checks ?? {}).flat())];
  benchRecipe(crew, graph, 'allow-edits', commands);
  return { ...crew, graph };
}

/** The setup a configuration names, from the crew the run was given. */
export function crewSetup(
  { graph, ...crew }: CrewFile,
  configuration: 'crew' | 'crew-two-accounts',
): CrewSetup {
  const secondAccounts = configuration === 'crew-two-accounts';
  if (
    secondAccounts &&
    !crewFamilies(crew).some((family) => SECOND_ACCOUNT_FAMILIES.includes(family))
  )
    throw new Error(
      'This crew uses no provider that takes a second account. Name an OpenAI or Anthropic member.',
    );
  return { crew, secondAccounts, ...(graph ? { graph } : {}) };
}

export const builderOf = (crew: ChatCrew): ChatModelSelection => {
  const builder = crew.members.find((member) => member.role === 'builder');
  if (!builder) throw new Error('A crew needs a builder.');
  return builder.selection;
};

const membersOf = (crew: ChatCrew): ChatCrew['members'] => [
  ...crew.members,
  ...(crew.builders ?? []).map((builder) => ({ ...builder, role: 'builder' as const })),
];

export const crewFamilies = (crew: ChatCrew): ChatFamily[] => [
  ...new Set(membersOf(crew).map((member) => member.selection.family)),
];

/** The crew as the run file records it. */
export function runCrew(setup: CrewSetup, scripted: boolean): RunCrew {
  return {
    name: setup.crew.name,
    ...(setup.graph ? { graph: setup.graph } : {}),
    members: membersOf(setup.crew).map((member) => ({
      ...(member.name ? { name: member.name } : {}),
      role: member.role,
      family: member.selection.family,
      model: member.selection.model,
      effort: member.selection.effort,
    })),
    secondAccounts: setup.secondAccounts,
    choiceRule: setup.secondAccounts ? choiceRule(scripted) : null,
  };
}

const providerName: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic' };
const nameOf = (family: string) => providerName[family] ?? family;

/**
 * What a run would launch, one line each, and nothing else: no controller starts, nothing signs
 * in, no credential is read and no provider is called.
 */
export function describeLaunch(input: {
  configuration: string;
  setup: CrewSetup;
  tasks: readonly string[];
  excluded: readonly string[];
  home: string | null;
  permissionPolicy: string;
  scripted: boolean;
  repeat?: number;
}): string[] {
  const { setup } = input;
  const name = (family: string, account: 1 | 2) => `${nameOf(family)} account ${account}`;
  const label = (member: ChatCrew['members'][number]) =>
    member.name ? `${member.role} ${member.name}` : member.role;
  const place = (member: ChatCrew['members'][number]) =>
    `${label(member)} on ${name(member.selection.family, 1)}`;
  const role = (member: ChatCrew['members'][number]) => {
    const { family, model, effort } = member.selection;
    const set2 =
      setup.secondAccounts && SECOND_ACCOUNT_FAMILIES.includes(family)
        ? `, set 2: ${name(family, 2)}`
        : '';
    return `  ${label(member).padEnd(10)} ${family} ${model} ${effort}. Set 1: ${name(family, 1)}, the first sign-in${set2}`;
  };
  return [
    input.scripted
      ? 'Dry run of a scripted run. Nothing was started.'
      : 'Dry run. Nothing was started: no controller, no sign-in, no credential read, no provider call.',
    `Configuration: ${input.configuration}`,
    `Crew ${setup.crew.name}, flight mode glide, automatic handoff on a limit:`,
    ...membersOf(setup.crew).map(role),
    setup.secondAccounts
      ? 'Account set 2 is OpenAI account 2 and Anthropic account 2. The run checks that each one the crew uses is ready in the home when it starts, and refuses to start when one is not.'
      : 'There is no account set 2. A limit on every provider ends the task at the limit.',
    setup.secondAccounts
      ? `Choice: ${choiceRule(input.scripted)}`
      : 'Choice: none. The runner sends nothing for the person.',
    `Home: ${input.home ?? 'a new folder under the system temporary directory, removed when the run ends'}`,
    `Permission policy: ${input.permissionPolicy}`,
    `Launches: ${input.tasks.length * (input.repeat ?? 1)}, each a new thread on set 1. Attempts per task: ${input.repeat ?? 1}. Finish each task before starting the next.`,
    ...input.tasks.map((task) => `  ${task}: ${membersOf(setup.crew).map(place).join(', ')}`),
    ...(input.excluded.length > 0 ? [`Left out before the run: ${input.excluded.join(', ')}`] : []),
  ];
}

/**
 * Why a home cannot run a two-account crew, or null. Every crew family that takes a second account
 * needs a ready subscription connection. The run sends nothing to a provider to find out. It reads
 * the records the controller already holds.
 */
export function secondAccountsProblem(
  read: Pick<ConnectionsRead, 'connections'>,
  families: readonly ChatFamily[],
): string | null {
  const needed = SECOND_ACCOUNT_FAMILIES.filter((family) => families.includes(family));
  const missing = needed.filter(
    (family) =>
      !read.connections.some(
        (value) =>
          value.family === family &&
          value.billingMode === 'subscription' &&
          value.readiness === 'ready' &&
          value.observedMode === 'subscription',
      ),
  );
  return missing.length === 0
    ? null
    : `No ready second account for ${missing.map(nameOf).join(' and ')} in this home. Add it with crewkite connections add --subscription, sign it in, and check it.`;
}

/**
 * Why the run could not say a task stayed inside the plan, or null. Spend beyond the plan is
 * recorded as zero, which is only true while no account may spend credits.
 */
export function insidePlanProblem(
  catalog: { families: readonly { family: ChatFamily; creditSpending?: boolean }[] },
  read: Pick<ConnectionsRead, 'connections'>,
): string | null {
  const on = [
    ...catalog.families
      .filter((entry) => entry.creditSpending === true)
      .map((e) => nameOf(e.family)),
    ...read.connections
      .filter((value) => value.billingMode === 'subscription' && value.creditSpending === true)
      .map((value) => `${nameOf(value.family)} account 2`),
  ];
  return on.length === 0
    ? null
    : `Credit spending is on for ${on.join(', ')}. Turn it off for the run, so a task's spend beyond the plan is zero.`;
}

/**
 * The account a turn ran on. A connection the turn names counts as account 2 only when it is a
 * subscription connection. An API connection is no account of a set, and a crew run has none.
 */
function accountOf(
  turn: Pick<ChatTurn, 'selection' | 'connectionId'>,
  connections: readonly Pick<Connection, 'connectionId' | 'billingMode'>[],
): Account {
  const { connectionId } = turn;
  if (
    connectionId &&
    connections.find((value) => value.connectionId === connectionId)?.billingMode !== 'subscription'
  )
    throw new Error(
      'A turn ran on an API connection. A crew run records subscription accounts only.',
    );
  return { family: turn.selection.family, account: connectionId ? 2 : 1 };
}

export const findingsOf = (text: string): number | null => {
  const match = /^Findings: (\d{1,6})\s*$/m.exec(text);
  return match ? Number(match[1]) : null;
};

const known = (values: readonly (number | null)[]) =>
  values.length > 0 && values.every((value) => value !== null)
    ? (values as number[]).reduce((total, value) => total + value, 0)
    : null;

const usage = (turn: ChatTurn) => ({
  // The Anthropic result reports cache reads and writes outside the input count.
  tokensIn:
    turn.selection.family === 'anthropic' && turn.tokens
      ? turn.tokens.input + (turn.tokens.cacheRead ?? 0) + (turn.tokens.cacheWrite ?? 0)
      : (turn.stats?.tokensIn ?? turn.tokens?.input ?? null),
  tokensOut: turn.stats?.tokensOut ?? turn.tokens?.output ?? null,
});

export function tokenTotals(turns: readonly ChatTurn[]) {
  return {
    tokensIn: known(turns.map((turn) => usage(turn).tokensIn)),
    tokensOut: known(turns.map((turn) => usage(turn).tokensOut)),
  };
}

/**
 * Reads a crew task's thread. Each turn keeps its account, each limit starts a stall that ends
 * when the next turn starts or, with none, when the run stops waiting, and each change of account
 * after a limit is a handoff. A choice names the turn it followed. A task's tokens are the sum
 * of its turns and read unknown when any turn reported none. A turn with no end yet counts to
 * `endedAt`, the time of this record.
 */
export function crewRecord(
  turns: readonly ChatTurn[],
  choices: CrewTask['choices'],
  endedAt: string,
  connections: readonly Pick<Connection, 'connectionId' | 'billingMode'>[],
  messages: readonly ChatMessage[] = [],
) {
  const replies = new Map(messages.map((message) => [message.id, message.text]));
  const main = turns
    .filter((turn) => turn.role !== 'ask' || turn.slice !== undefined)
    .sort((left, right) => left.sequence - right.sequence);
  const ms = (turn: ChatTurn) =>
    Math.max(0, Date.parse(turn.endedAt ?? endedAt) - Date.parse(turn.startedAt));
  const crew: CrewTask = {
    turns: main.map((turn) => ({
      sequence: turn.sequence,
      ...(turn.slice !== undefined ? { slice: turn.slice } : {}),
      step: turn.step ?? turn.role,
      effort: turn.selection.effort,
      findings: findingsOf(replies.get(turn.assistantMessageId ?? '') ?? ''),
      role: turn.role,
      ...accountOf(turn, connections),
      model: turn.selection.model,
      state: turn.state,
      stopReason: turn.stopReason ?? null,
      wallMs: ms(turn),
      ...usage(turn),
    })),
    handoffs: [],
    choices: [...choices],
  };
  const stalls: Stall[] = [];
  main.forEach((turn, at) => {
    if (turn.stopReason !== 'limit') return;
    const next = main.slice(at + 1).find((candidate) => candidate.slice === turn.slice);
    const from = accountOf(turn, connections);
    const to = next && accountOf(next, connections);
    if (next && to && (to.family !== from.family || to.account !== from.account))
      crew.handoffs.push({
        afterSequence: turn.sequence,
        from,
        to,
        how:
          choices.find((choice) => choice.afterSequence === turn.sequence)?.source ?? 'automatic',
      });
    stalls.push({
      startedAt: turn.endedAt ?? endedAt,
      endedAt: next ? next.startedAt : endedAt,
      at: from,
      resetsAt: turn.failure?.resetsAt ?? null,
      end: next ? 'resumed' : 'run-ended',
    });
  });
  // Parallel lanes overlap. Count each millisecond of work once and leave gaps to the stalls.
  let wallMs = 0;
  let through = -Infinity;
  for (const turn of main.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const end = Date.parse(turn.endedAt ?? endedAt);
    wallMs += Math.max(0, end - Math.max(through, Date.parse(turn.startedAt)));
    through = Math.max(through, end);
  }
  return {
    crew,
    stalls,
    wallMs,
    ...tokenTotals(main),
    // Subscription turns carry no spend. Credit spending is off for a run, so none went past the plan.
    spendUsd: main.every((turn) => turn.spend === null) ? 0 : null,
  };
}

// The scripted side. Two providers and, for the second-account configuration, a second account
// for each. A scripted limit names an account, and the controller does the rest.

const SCRIPTED_MODEL = { openai: 'scripted-openai', anthropic: 'scripted-anthropic' } as const;

/** The crew a scripted run builds when no crew file is given. */
export const SCRIPTED_CREW: ChatCrew = ChatCrewSchema.parse({
  name: 'scripted crew',
  members: [
    { role: 'builder', selection: { family: 'openai', model: SCRIPTED_MODEL.openai } },
    { role: 'reviewer', selection: { family: 'anthropic', model: SCRIPTED_MODEL.anthropic } },
  ],
});

/** When the scripted limits lift, which the failure names so the controller reads it as a cap. */
const RESETS_AT = '2099-01-01T00:00:00.000Z';

/**
 * Which scripted accounts are at a limit, by task order in the run, in a cycle of four. The first
 * task has no limit. The second has OpenAI account 1 capped, so its builder turn moves to
 * Anthropic. The third has both first sign-ins capped, which only a click on set 2 gets past. The
 * fourth lets the builder finish and caps every first sign-in for the reviewer. A made-up pattern:
 * it shows the mechanics and measures nothing.
 */
export function scriptedLimits(order: (task: Task) => number) {
  return (task: Task, route: ScriptedRoute, role: ChatRole) => {
    const case_ = order(task) % 4;
    if (route.account === 2) return false;
    if (case_ === 3) return role === 'reviewer';
    return case_ === 2 || (case_ === 1 && route.family === 'openai');
  };
}

/**
 * A plan that ends a capped account's turn on a usage limit and gives every other turn its
 * tokens. `onLimit` runs when a turn hits its limit, so the account's reading can show it spent.
 */
export function withScriptedLimits(
  inner: ScriptedPlan,
  capped: (task: Task, route: ScriptedRoute, role: ChatRole) => boolean,
  onLimit: (route: ScriptedRoute) => void = () => {},
): ScriptedPlan {
  return (task, role, route, checks) => {
    if (capped(task, route, role)) {
      onLimit(route);
      const failure: ChatFailure = {
        stage: 'stream',
        kind: 'usage-limit',
        message: 'The scripted limit is reached.',
        providerMessage: null,
        method: null,
        code: null,
        resetsAt: RESETS_AT,
        nextAction: 'Continue on another provider, or wait for the reset.',
      };
      return { steps: [{ kind: 'fail', stopReason: 'limit', failure }], tokens: { in: 0, out: 0 } };
    }
    const turn = inner(task, role, route, checks);
    return { ...turn, tokens: turn.tokens ?? { in: 1000, out: 200 } };
  };
}

type ControllerOptions = Parameters<typeof startController>[0];
type Store = Awaited<ReturnType<typeof startController>>['controller']['store'];

/** The two fake routes the usage readings of the first sign-ins hang on. */
export const scriptedRoutes = () =>
  createDemoFixtures(new Date().toISOString()).snapshot.routes.slice(0, 2);

/**
 * Writes the weekly reading of a first sign-in. A provider shows 100 until a turn hits its limit,
 * as a real reading does, and 0 after, which keeps the controller from picking it again.
 */
export function scriptedReading(store: Store, routes: ReturnType<typeof scriptedRoutes>) {
  return (family: ChatFamily, percent: number) => {
    const route = routes.find((value) => value.family === family);
    if (!route) return;
    store.transaction(() =>
      store.put('window', `${route.id}/weekly`, 0, {
        routeId: route.id,
        windowId: 'weekly',
        kind: 'weekly',
        remaining: { value: percent, unit: 'percent' },
        resetsAt: RESETS_AT,
        observedAt: new Date().toISOString(),
        source: 'fixture',
        confidence: 'reported',
      }),
    );
  };
}

/**
 * Controller options for a scripted crew run: a ready OpenAI and Anthropic client in the catalog,
 * a scripted adapter for each, and no provider process anywhere.
 */
export function scriptedCrewOptions(
  plan: ScriptedPlan,
  current: () => Task | null,
  routes: ReturnType<typeof scriptedRoutes>,
): Partial<ControllerOptions> {
  const openai = NativeProfileSchema.options[0].parse({
    id: 'openai-file-v1',
    family: 'openai',
    displayName: 'Scripted OpenAI',
    clientVersion: '0.0.0',
    model: SCRIPTED_MODEL.openai,
    effort: 'low',
    accountClass: 'pro',
    serviceTier: 'default',
    qualifiedAt: null,
    creditPolicies: ['ordinary'],
    maximumTaskMs: 300000,
    maximumFileBytes: 65536,
    maximumSubmissions: 1,
    available: true,
    reason: 'available',
  });
  const anthropic = AnthropicNativeProfileSchema.parse({
    id: 'anthropic-file-v1',
    family: 'anthropic',
    displayName: 'Scripted Anthropic',
    clientVersion: '0.0.0',
    model: SCRIPTED_MODEL.anthropic,
    effort: 'medium',
    effectiveEffort: 'unknown',
    accountClass: 'unknown',
    serviceTier: 'unknown',
    billingBasis: 'requires-user-attestation',
    qualifiedAt: null,
    creditPolicies: ['ordinary'],
    maximumTaskMs: 300000,
    maximumFileBytes: 65536,
    maximumSubmissions: 1,
    available: true,
    reason: 'available',
  });
  return {
    routes,
    nativeProfiles: () => [{ facts: openai }, { facts: anthropic }] as never,
    anthropicModels: [
      {
        value: SCRIPTED_MODEL.anthropic,
        model: SCRIPTED_MODEL.anthropic,
        label: 'Scripted Anthropic',
        efforts: [],
      },
    ],
    nativeSpawn: () => {
      throw new Error('A scripted run starts no provider client.');
    },
    chatAdapters: new Map([
      ['openai', scriptedAdapter('openai', plan, current) as never],
      ['anthropic', scriptedAdapter('anthropic', plan, current) as never],
    ]),
  };
}

/** The connection records of a scripted second account, ready and signed in as a subscription. */
export function scriptedSecondAccounts(at: string): Connection[] {
  return SECOND_ACCOUNT_FAMILIES.map((family, index) => ({
    connectionId: `con_01KA00000000000000000000A${index + 1}`,
    family: family as 'openai' | 'anthropic',
    backend: 'native-client',
    billingMode: 'subscription',
    profileId: `account-scripted-${family}`,
    keepConnected: false,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'subscription',
    observedAt: at,
  }));
}
