import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { followWorkflow, sinceNextTurn, type WorkflowSource } from '@crewkite/client';
import { connectController, createCommandKey, readControllerEndpoint } from '@crewkite/client/node';
import {
  ChatCatalogReadSchema,
  ChatChangesReadSchema,
  type ChatCheck,
  type ChatModelSelection,
  type ChatRole,
  ChatThreadReadSchema,
  type ChatTurn,
  ChatTurnSchema,
  type CommandResult,
  CommandSchema,
  ConnectionsReadSchema,
  ProjectSchema,
  TaskSchema,
  WRITING_RULES,
  WRITING_RULES_CATALOGUE_VERSION,
  WritingRulesReadSchema,
} from '@crewkite/contracts';
import { chatScratchDirectory, startController } from '@crewkite/controller';
import { checkEnvironment, runChecks } from './checks.ts';
import {
  benchRecipe,
  type CrewSetup,
  crewFamilies,
  crewRecord,
  findingsOf,
  insidePlanProblem,
  runCrew,
  scriptedCrewOptions,
  scriptedReading,
  scriptedRoutes,
  scriptedSecondAccounts,
  secondAccountsProblem,
  tokenTotals,
  withScriptedLimits,
} from './crew.ts';
import { directTurn } from './direct.ts';
import { isVerified, namesHidden, type Task, visibleTests } from './manifest.ts';
import { DIRECT_CONFIGURATION, DirectSelectionSchema } from './providers/anthropic.ts';
import type { Configuration, CrewTask, Exclusion, RunReport, TaskResult } from './report.ts';
import { type ScriptedPlan, scriptedAdapter } from './scripted.ts';
import {
  assertWorkOutsideRepositories,
  ceilingOf,
  copyTree,
  createProject,
  hasCommit,
  linkDependencies,
  placeHidden,
  repositoryOf,
} from './workspace.ts';

const actor = { id: 'terminal', kind: 'cli' } as const;

export const REVIEW_TEXT =
  'Review the current changes in the scratch copy against the base commit. List your findings, most severe first, with the file and line for each. End your reply with one line that reads exactly `Findings: N`, where N is the number of findings you listed, or `Findings: 0` when there are none.';

export type RunOptions = {
  /** The checkout the harness runs from. Tasks with repository `self` read commits here. */
  self: string;
  /**
   * Work files and the controller home live under this folder for the length of the run. It must
   * be outside every repository, and the run refuses a folder inside the checkout. The caller
   * makes it with createWorkDirectory.
   */
  workDirectory: string;
  /**
   * What a work turn may do without asking. The default allows edits in the scratch copy and
   * leaves commands to ask, and nobody answers a question during a run. allow-all lets the client
   * run any command with the person's own permissions, so it is an explicit choice.
   */
  permissionPolicy?: 'allow-edits' | 'allow-all';
  selection: ChatModelSelection;
  /**
   * Builds this crew on every thread, with automatic handoff on a limit. With second accounts the
   * runner also sends the person's Continue on set 2, once per task, and records it.
   */
  crew?: CrewSetup;
  /**
   * A CrewKite home that already holds the connected providers and the second accounts. Without
   * it the run makes a new home inside the work folder, which holds none of them.
   */
  home?: string;
  /**
   * Asks the person a yes or no question and answers it. A live crew run with second accounts asks
   * before it sends Continue on set 2, since ADR 0075 leaves that move to the person's click. A
   * scripted run with none answers yes for the person and records it as a scripted click.
   */
  confirm?: (question: string) => Promise<boolean>;
  tasks: readonly Task[];
  rules?: 'off' | 'v1' | 'v2';
  repeat?: number;
  /** Exclusions found before the run, for example tasks that were not verified. */
  exclusions?: readonly Exclusion[];
  /** Run a review turn after each finished work turn and record its findings. */
  review?: boolean;
  /** Present for a scripted run. Absent means the person's own installed client does the work. */
  scripted?: ScriptedPlan;
  /** Test peer for the direct configuration. The CLI never accepts an executable path. */
  directExecutable?: string;
  /** In a scripted crew run, the accounts that end a task's turn on a usage limit. */
  scriptedCapped?: Parameters<typeof withScriptedLimits>[1];
  /** Per task limit for the work turn, in milliseconds. */
  timeoutMs: number;
  runId: string;
  /** The setup this run is recorded under, for a comparison across runs. */
  configuration?: Configuration;
  now: () => number;
  keepWork?: boolean;
  /** Called after each task with the report so far, so a stopped run still leaves its record. */
  onProgress?: (report: RunReport) => void;
};

/** Wraps the controller commands the harness needs. Reads carry no revision, as the CLI's do. */
function connect(
  transport: Awaited<ReturnType<typeof connectController>>,
  store: Awaited<ReturnType<typeof startController>>['controller']['store'],
) {
  const send = (command: string, payload: unknown): Promise<CommandResult> =>
    transport.command(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor,
        command,
        payload,
        ...(command.startsWith('Read') || command === 'ResolveRecipeChecks'
          ? {}
          : { expectedRevision: 0 }),
      }),
    );
  const run = async (command: string, payload: unknown) => {
    const result = await send(command, payload);
    if (result.outcome !== 'applied' && result.outcome !== 'already-applied')
      throw new Error(`${command} was refused: ${result.next ?? result.reason ?? result.outcome}`);
    return result;
  };
  const read = async <T>(
    command: string,
    payload: unknown,
    schema: { parse(data: unknown): T },
  ): Promise<T> => {
    const { data } = await run(command, payload);
    const { kind: _kind, ...rest } = (data ?? {}) as Record<string, unknown>;
    return schema.parse(rest);
  };
  return {
    send,
    run,
    // Thread reads page messages, but every page carries the same bounded tail of turns.
    turns: (taskId: string) =>
      store.db
        .prepare('SELECT body FROM chat_turns WHERE task_id=? ORDER BY sequence')
        .all(taskId)
        .map((row) => ChatTurnSchema.parse(JSON.parse(row.body as string))),
    rules: () => read('ReadWritingRules', {}, WritingRulesReadSchema),
    thread: (taskId: string, beforeCursor?: string) =>
      read('ReadChatThread', { taskId, limit: 200, beforeCursor }, ChatThreadReadSchema),
    changes: (taskId: string) => read('ReadChatChanges', { taskId }, ChatChangesReadSchema),
    catalog: () => read('ReadChatCatalog', {}, ChatCatalogReadSchema),
    connections: () => read('ReadConnections', {}, ConnectionsReadSchema),
  };
}

const failureOf = (turn: ChatTurn) =>
  turn.failure ? { kind: turn.failure.kind, message: turn.failure.message } : null;

export function selectTasks(
  all: readonly Task[],
  spec: 'all' | readonly string[],
): { tasks: Task[]; exclusions: Exclusion[] } {
  if (spec === 'all') {
    const verified = all.filter(isVerified);
    return {
      tasks: verified,
      exclusions: all
        .filter((task) => !isVerified(task))
        .map((task) => ({
          taskId: task.id,
          reason: 'unverified' as const,
          detail: 'The task has no verification record, so `all` leaves it out. Name it to run it.',
        })),
    };
  }
  const byId = new Map(all.map((task) => [task.id, task]));
  const tasks: Task[] = [];
  const exclusions: Exclusion[] = [];
  for (const id of new Set(spec)) {
    const task = byId.get(id);
    if (task) tasks.push(task);
    else
      exclusions.push({ taskId: id, reason: 'unknown-task', detail: 'No task file has this id.' });
  }
  return { tasks, exclusions };
}

/** Runs the selected tasks one after another through the controller's chat thread path. */
export async function runBench(options: RunOptions): Promise<RunReport> {
  assertWorkOutsideRepositories(options.workDirectory, options.self);
  const repeat = options.repeat ?? 1;
  if (!Number.isSafeInteger(repeat) || repeat < 1)
    throw new Error('Repeat must be a positive integer.');
  const mode = options.rules ?? (`v${WRITING_RULES_CATALOGUE_VERSION}` as const);
  if (mode !== 'off' && mode !== `v${WRITING_RULES_CATALOGUE_VERSION}`)
    throw new Error('Start a fresh bench process with --rules to select the catalogue.');
  const permissionPolicy = options.permissionPolicy ?? 'allow-edits';
  const direct = options.configuration === DIRECT_CONFIGURATION;
  if (direct) {
    DirectSelectionSchema.parse(options.selection);
    if (
      options.crew ||
      options.home ||
      options.review ||
      options.rules ||
      options.scripted ||
      permissionPolicy !== 'allow-edits'
    )
      throw new Error('The direct client takes only its own model, effort and edit permissions.');
  } else if (options.directExecutable !== undefined) {
    throw new Error('The direct peer needs the direct configuration.');
  }
  const started = new Date(options.now()).toISOString();
  const report: RunReport = {
    version: 1,
    inputAccounting: 'includes-cache',
    repeat,
    runId: options.runId,
    startedAt: started,
    finishedAt: null,
    mode: options.scripted || options.directExecutable !== undefined ? 'scripted' : 'live',
    ...(options.configuration ? { configuration: options.configuration } : {}),
    selection: options.selection,
    reviewStep: options.review === true,
    ...(options.crew ? { crew: runCrew(options.crew, options.scripted !== undefined) } : {}),
    permissionPolicy,
    host: { node: process.version, platform: process.platform, arch: process.arch },
    results: [],
    exclusions: [...(options.exclusions ?? [])],
  };
  async function runSelected(
    blocked: string | null,
    run: (task: Task, attempt: RunOptions) => Promise<TaskResult>,
  ) {
    for (const task of options.tasks) {
      const excluded = blocked
        ? { reason: 'family-not-connected' as const, detail: blocked }
        : preflight(task, options.self);
      if (excluded) {
        report.exclusions.push({ taskId: task.id, ...excluded });
        options.onProgress?.(report);
        continue;
      }
      for (let repetition = 1; repetition <= repeat; repetition++) {
        const attempt =
          repeat === 1
            ? options
            : {
                ...options,
                workDirectory: join(options.workDirectory, `repeat-${repetition}`),
              };
        const result = await run(task, attempt);
        report.results.push(repeat === 1 ? result : { ...result, repetition });
        options.onProgress?.(report);
      }
    }
  }
  function finish() {
    report.finishedAt = new Date(options.now()).toISOString();
    options.onProgress?.(report);
    return report;
  }
  if (direct) {
    try {
      const environment = checkEnvironment(options.workDirectory, ceilingOf(options.workDirectory));
      await runSelected(null, (task, attempt) =>
        runTask(task, attempt, null, permissionPolicy, environment),
      );
    } finally {
      if (!options.keepWork) rmSync(options.workDirectory, { recursive: true, force: true });
    }
    return finish();
  }
  const home = options.home ?? join(options.workDirectory, 'home');
  if (options.home) assertWorkOutsideRepositories(home, options.self);
  else {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
  }

  // Git run from inside a scratch copy stops at the work folder's parent. The variable also goes
  // to every check. The clients build their own environment, so the folder outside any repository
  // is what keeps a turn away from the person's checkout.
  // The checks run in the work folder and the clients work in the home, so git stops above both.
  const ceiling = [...new Set([ceilingOf(options.workDirectory), ceilingOf(home)])].join(delimiter);
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  const environment = checkEnvironment(options.workDirectory, ceiling);

  let current: Task | null = null;
  const { family } = options.selection;
  const routes = options.scripted && options.crew ? scriptedRoutes() : [];
  // Set once the controller is up. A limit writes the account's own reading, as the provider's
  // would show, before the controller looks for another provider.
  let reading: ReturnType<typeof scriptedReading> = () => {};
  const crewPlan =
    options.scripted && options.crew
      ? withScriptedLimits(options.scripted, options.scriptedCapped ?? (() => false), (route) =>
          reading(route.family, 0),
        )
      : undefined;
  const runtime = await startController({
    home,
    ...(crewPlan
      ? scriptedCrewOptions(crewPlan, () => current, routes)
      : options.scripted
        ? {
            nativeProfiles: () => [],
            nativeSpawn: () => {
              throw new Error('A scripted run starts no provider client.');
            },
            chatAdapters: new Map([
              [family, scriptedAdapter(family, options.scripted, () => current) as never],
            ]),
          }
        : {}),
  });
  const transport = await connectController({ ...readControllerEndpoint(home), actor });
  process.env.GIT_CEILING_DIRECTORIES = ceiling;
  const store = runtime.controller.store;
  const saved = new Map(store.writingRules().map((row) => [row.ruleId, row]));
  const restore: string[] = [];
  // The CLI exits synchronously on interruption. Restore a supplied home's switches then too.
  const restoreRules = () => {
    if (options.home && restore.length)
      store.transaction(() => {
        for (const id of restore) {
          const preference = saved.get(id);
          if (preference) store.putWritingRule(preference);
          else store.db.prepare('DELETE FROM writing_rules WHERE rule_id=?').run(id);
        }
      });
  };
  try {
    const api = connect(transport, store);
    store.transaction(() => {
      for (const { id: ruleId, defaultEnabled } of WRITING_RULES) {
        const enabled = mode !== 'off' && defaultEnabled;
        const prior = saved.get(ruleId) ?? { ruleId, enabled: defaultEnabled, updatedAt: started };
        if (enabled === prior.enabled) continue;
        restore.push(ruleId);
        store.putWritingRule({ ruleId, enabled, updatedAt: started });
      }
    });
    process.once('exit', restoreRules);
    report.rules = {
      mode,
      catalogueVersion: WRITING_RULES_CATALOGUE_VERSION,
      digest: (await api.rules()).digest,
    };
    let blocked: Exclusion['detail'] | null = null;
    if (options.scripted && options.crew) {
      // Two ready clients and, when the configuration has them, two ready second accounts.
      const at = new Date(options.now()).toISOString();
      reading = scriptedReading(runtime.controller.store, routes);
      runtime.controller.store.transaction(() => {
        for (const value of ['openai', 'anthropic'] as const)
          runtime.controller.store.markConnectedOnce(value);
        if (options.crew?.secondAccounts)
          for (const account of scriptedSecondAccounts(at))
            runtime.controller.store.putConnection(account, at);
      });
    } else if (!options.scripted) {
      const families = options.crew ? crewFamilies(options.crew.crew) : [family];
      const catalog = await api.catalog();
      for (const name of families) {
        const entry = catalog.families.find((value) => value.family === name);
        if (!entry?.connected) blocked ??= entry?.reason ?? `${name} is not connected.`;
      }
      if (options.crew) await assertCrewReady(api, options.crew, catalog);
    }
    await runSelected(blocked, async (task, attempt) => {
      current = task;
      reading('openai', 100);
      reading('anthropic', 100);
      try {
        return await runTask(
          task,
          attempt,
          { api, transport, home },
          permissionPolicy,
          environment,
        );
      } finally {
        current = null;
      }
    });
  } finally {
    try {
      process.off('exit', restoreRules);
      restoreRules();
    } finally {
      transport.close();
      await runtime.close();
    }
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    if (!options.keepWork) rmSync(options.workDirectory, { recursive: true, force: true });
  }
  return finish();
}

/**
 * Refuses a crew run the home cannot carry out. Only the controller's own records are read. A
 * second account proves its sign-in in the background after the controller starts, so the check
 * waits for that.
 */
async function assertCrewReady(
  api: Api,
  setup: CrewSetup,
  catalog: Awaited<ReturnType<Api['catalog']>>,
) {
  const read = () => api.connections();
  let connections = await read();
  if (setup.secondAccounts) {
    const families = crewFamilies(setup.crew);
    // shortcut: waits up to a minute with a plain timer. Upgrade: follow the connection events.
    for (let waited = 0; secondAccountsProblem(connections, families) && waited < 60; waited++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      connections = await read();
    }
    const problem = secondAccountsProblem(connections, families);
    if (problem) throw new Error(problem);
  }
  const problem = insidePlanProblem(catalog, connections);
  if (problem) throw new Error(problem);
}

export function preflight(task: Task, self: string): Pick<Exclusion, 'reason' | 'detail'> | null {
  const repository = repositoryOf(task, self);
  if (!existsSync(repository))
    return {
      reason: 'repository-missing',
      detail: `${repository} does not exist on this machine.`,
    };
  for (const commit of [task.base, ...(task.solution ? [task.solution] : [])])
    if (!hasCommit(repository, commit))
      return { reason: 'commit-missing', detail: `${commit} is not in ${repository}.` };
  return null;
}

type Api = ReturnType<typeof connect>;
type Transport = Awaited<ReturnType<typeof connectController>>;

async function visibleCommands(
  api: Api,
  projectId: string,
  project: string,
  task: Task,
  detected: ChatCheck[],
) {
  const commands = new Set(
    detected
      .filter(
        (item) =>
          (item.kind === 'lint' || item.kind === 'typecheck') &&
          !namesHidden(item.resolved, task.hidden),
      )
      .map((item) => item.command),
  );
  const tests = visibleTests(task, project);
  // Some base commits call the type check "types". Ask the controller what that script runs.
  const manager = detected.find((item) => item.source === 'package.json')?.command.split(' ')[0];
  const types =
    manager && !detected.some((item) => item.kind === 'typecheck') ? [`${manager} run types`] : [];
  if (tests.length || types.length) {
    const { data } = await api.run('ResolveRecipeChecks', {
      projectId,
      commands: [...types, ...tests],
    });
    if (data?.kind !== 'recipe-checks') throw new Error('Missing project checks.');
    for (const { command, resolved } of data.resolved) {
      if (!resolved && !tests.includes(command)) continue;
      if (!resolved || namesHidden(resolved, task.hidden))
        throw new Error(`No visible check resolves to ${command} on the base.`);
      commands.add(command);
    }
  }
  return [...commands];
}

async function runTask(
  task: Task,
  options: RunOptions,
  controller: { api: Api; transport: Transport; home: string } | null,
  permissionPolicy: 'allow-edits' | 'allow-all',
  environment: NodeJS.ProcessEnv,
): Promise<TaskResult> {
  const result: TaskResult = {
    taskId: task.id,
    difficulty: task.difficulty,
    verified: isVerified(task),
    baseFailure: task.verification?.baseFailure ?? null,
    outcome: 'errored',
    turn: { state: 'not-started', failure: null },
    wallMs: 0,
    tokensIn: null,
    tokensOut: null,
    changedFiles: null,
    checks: [],
    review: null,
    bugsFoundAfter: null,
  };
  const repository = repositoryOf(task, options.self);
  const checkDirectory = join(options.workDirectory, 'checks', task.id);
  async function grade(scratch: string, gradable: boolean) {
    copyTree(scratch, checkDirectory);
    if (task.solution) placeHidden(repository, task.solution, task.hidden, checkDirectory);
    linkDependencies(repository, checkDirectory);
    result.checks = await runChecks(checkDirectory, task.checks, options.now, environment);
    result.outcome = gradable && result.checks.every((check) => check.passed) ? 'passed' : 'failed';
  }
  try {
    if (!controller) {
      const directory = await directTurn(task, options, result);
      await grade(directory, result.turn.state === 'done');
      if (result.turn.state === 'timed-out') result.outcome = 'timed-out';
      return result;
    }
    const { api, transport, home } = controller;
    const project = join(options.workDirectory, 'projects', task.id);
    createProject(repository, task.base, project);
    const registered = ProjectSchema.parse(
      (await api.run('RegisterProject', { path: project })).entity,
    );
    const created = TaskSchema.parse(
      (
        await api.run('CreateTask', {
          projectId: registered.id,
          title: task.title.slice(0, 80),
          outcome: task.text.slice(0, 4096),
          criteria: ['The request in this thread is addressed.'],
        })
      ).entity,
    );
    await api.run('ConfigureChatThread', {
      taskId: created.id,
      permissionPolicy,
      checks: { refresh: true },
    });
    const detected = (await api.thread(created.id)).thread.checks?.items ?? [];
    const commands = await visibleCommands(api, registered.id, project, task, detected);
    const choices: CrewTask['choices'] = [];
    let taskId = created.id;
    let turn: Awaited<ReturnType<typeof sendAndWait>>;
    if (options.crew?.graph) {
      // A graph belongs to a recipe version. RunRecipe creates its own thread and starts it.
      await api.run('DeleteChatThread', { taskId: created.id });
      const body = benchRecipe(options.crew.crew, options.crew.graph, permissionPolicy, commands);
      const saved = await api.run('SaveRecipe', {
        projectId: registered.id,
        path: '.crewkite/recipes/bench.json',
        body,
        expectedVersion: 0,
        confirm: 'explicit',
      });
      if (saved.data?.kind !== 'recipe-saved') throw new Error('Missing saved recipe.');
      const { id: recipeId, versionHash } = saved.data.record;
      const started = await api.run('RunRecipe', { recipeId, versionHash, request: task.text });
      if (started.data?.kind !== 'recipe-run') throw new Error('Missing recipe run.');
      taskId = started.data.run.taskId;
      turn = await sendAndWait(api, transport, taskId, 'orchestrator', options);
    } else {
      if (options.crew || commands.length) {
        const crew = options.crew?.crew ?? {
          name: 'Solo',
          members: [{ role: 'builder', selection: options.selection }],
        };
        await api.run('ConfigureChatThread', {
          taskId,
          crew,
          flightMode: 'glide',
          selection: options.selection,
        });
        // Glide starts the gate but also enables handoff. Solo stays on one provider.
        if (!options.crew) await api.run('ConfigureChatThread', { taskId, autoHandoff: false });
      }
      for (const command of commands) {
        const item = detected.find((value) => value.command === command);
        const checks = item ? { switch: { id: item.id, enabled: true } } : { add: command };
        await api.run('ConfigureChatThread', { taskId, checks });
      }
      turn = await sendAndWait(api, transport, taskId, 'assistant', options, () =>
        api.send('SendChatMessage', {
          taskId,
          text: task.text,
          role: 'assistant',
          selection: options.selection,
          files: [],
        }),
      );
    }
    let final = turn;
    // ADR 0075 leaves the move to the other set to the person's click, so the run asks. It asks
    // once, and only about set 2.
    if (options.crew?.secondAccounts && turn.state === 'failed') {
      const read = await api.thread(taskId);
      if (read.thread.setPause?.other === 2) {
        const asked = options.confirm
          ? await options.confirm(
              `${task.id}: every provider in set 1 is at a limit. Continue on set 2? [y/N] `,
            )
          : options.scripted !== undefined;
        if (asked) {
          choices.push({
            kind: 'continue-on-set',
            set: 2,
            // The turn the record's handoffs and stalls name, so the answer lines up with them.
            afterSequence: Math.max(
              ...read.turns
                .filter((value) => value.role !== 'ask' && value.slice === undefined)
                .map((value) => value.sequence),
            ),
            source: options.confirm ? 'person' : 'scripted-click',
          });
          final = await sendAndWait(api, transport, taskId, 'assistant', options, () =>
            api.send('ContinueOnAccount', { taskId, set: 2, consent: 'explicit' }),
          );
        }
      }
    }
    result.wallMs = final.wallMs;
    result.turn = { state: final.state, failure: final.failure };
    result.tokensIn = final.tokensIn;
    result.tokensOut = final.tokensOut;
    const read = await api.thread(taskId);
    const turns = api.turns(taskId);
    const wrote = turns.some(
      (value) => ['assistant', 'fixer'].includes(value.role) && value.state === 'done',
    );
    // A reviewer hitting a limit leaves completed work to grade. A failed gate stays failed.
    const last = turns.at(-1);
    const checks = read.thread.checks;
    const cappedReview =
      final.state === 'failed' &&
      !read.thread.plan &&
      wrote &&
      last?.stopReason === 'limit' &&
      (last.role === 'reviewer' || last.role === 'challenger') &&
      checks?.items
        .filter((item) => item.enabled)
        .every(
          (item) => checks.runs.findLast((run) => run.checkId === item.id)?.status === 'passed',
        ) !== false;
    const gradable = final.state === 'done' || cappedReview;
    if (options.crew) {
      // Long replies can push the first lane's findings out of the latest page.
      const messages = [...read.messages];
      let page = read;
      while (page.more && page.messages[0]) {
        page = await api.thread(taskId, page.messages[0].cursor);
        messages.push(...page.messages);
      }
      const record = crewRecord(
        turns,
        choices,
        new Date(options.now()).toISOString(),
        (await api.connections()).connections,
        messages,
      );
      result.crew = record.crew;
      result.stalls = record.stalls;
      result.wallMs = record.wallMs;
      result.tokensIn = record.tokensIn;
      result.tokensOut = record.tokensOut;
      result.spendUsd = record.spendUsd;
    }
    if (final.state === 'timed-out') {
      result.outcome = 'timed-out';
      return result;
    }
    if (!wrote && !gradable) {
      // A crew task left at a limit is unsolved. It did not fail in the harness.
      if (options.crew) result.outcome = 'failed';
      return result;
    }

    result.changedFiles = (await api.changes(taskId)).files.length;
    if (options.review && gradable) {
      const review = await sendAndWait(api, transport, taskId, 'reviewer', options, () =>
        api.send('SendChatMessage', {
          taskId,
          text: REVIEW_TEXT,
          role: 'reviewer',
          selection: options.selection,
          files: [],
        }),
      );
      result.review = {
        state: review.state,
        findings: findingsOf(review.text),
        wallMs: review.wallMs,
        tokensIn: review.tokensIn,
        tokensOut: review.tokensOut,
        text: review.text.slice(0, 20_000),
      };
    }

    const scratch = chatScratchDirectory(home, taskId);
    if (!existsSync(scratch)) throw new Error('The scratch copy is missing after the turn.');
    await grade(scratch, gradable);
  } catch (error) {
    result.outcome = 'errored';
    result.turn.failure ??= {
      kind: 'harness',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    // A later attempt can read earlier grading copies, even when we keep the work folder.
    if (task.hidden.length) rmSync(checkDirectory, { recursive: true, force: true });
  }
  return result;
}

/**
 * Starts work with `start`, a send or the person's Continue, and follows the thread until its
 * whole workflow ends: the turn and anything it starts. The limit covers the whole workflow. A
 * thread that waits for an answer nobody gives, or runs past the limit, has its open turn stopped.
 */
async function sendAndWait(
  api: Api,
  transport: Transport,
  taskId: string,
  role: ChatRole,
  options: RunOptions,
  start?: () => Promise<CommandResult>,
) {
  const source: WorkflowSource = {
    readThread: api.thread,
    subscribe: (after, onEvent, onResync) => transport.subscribe(after, onEvent, onResync),
  };
  const clock = {
    now: options.now,
    after: (ms: number, fn: () => void) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };
  const first = await api.thread(taskId);
  const since = start ? sinceNextTurn(first) : 0;
  const follow = followWorkflow(source, first, { since, deadlineMs: options.timeoutMs, clock });
  const began = options.now();
  const sent = await start?.();
  if (sent && sent.outcome !== 'applied') {
    follow.stop();
    return {
      state: 'failed' as const,
      failure: { kind: 'refused', message: sent.next ?? sent.reason ?? sent.outcome },
      wallMs: 0,
      tokensIn: null,
      tokensOut: null,
      text: '',
    };
  }
  let end = await follow.done.finally(follow.stop);
  // Allow only the controller's pinned checks. A changed command or a client ask stops work.
  const approved = new Set<string>();
  while (
    end.state === 'waiting' &&
    end.on === 'checks' &&
    options.now() - began < options.timeoutMs
  ) {
    const pending = await api.thread(taskId);
    const ask = pending.thread.checks?.ask;
    // A check ask belongs to the thread. The controller matches its request ID across lanes.
    const turnId = pending.turns.at(-1)?.id;
    if (!ask || ask.changed.length || !turnId || approved.has(ask.requestId)) break;
    approved.add(ask.requestId);
    await api.run('ResolveChatPermission', {
      taskId,
      turnId,
      requestId: ask.requestId,
      choice: 'allow-thread',
    });
    const resumed = followWorkflow(source, await api.thread(taskId), {
      since,
      deadlineMs: Math.max(1, options.timeoutMs - (options.now() - began)),
      clock,
    });
    end = await resumed.done.finally(resumed.stop);
  }
  const timedOut = end.state === 'blocked' && end.reason === 'deadline';
  // The wall time of a workflow that hit the limit is the limit, not the wait for it to stop.
  const limitWallMs = Math.max(0, Math.round(options.now() - began));
  if (end.state === 'waiting' || end.state === 'blocked') {
    const { thread, turns } = await api.thread(taskId);
    const open = thread.activeTurnId ?? turns.at(-1)?.id;
    const plan = thread.plan;
    const activePlan = plan?.phase === 'running' || plan?.phase === 'proposed';
    if (activePlan || open) {
      if (activePlan) await api.send('CancelChatPlan', { taskId, planId: plan.planId });
      else await api.send('StopChatTurn', { taskId, turnId: open });
      // A stopped turn settles quickly. If it does not, the record keeps the outcome without it.
      const settling = followWorkflow(source, await api.thread(taskId), {
        since,
        deadlineMs: 60_000,
        clock,
      });
      await settling.done.finally(settling.stop).catch(() => undefined);
    }
  }
  const wallMs = timedOut ? limitWallMs : Math.max(0, Math.round(options.now() - began));
  const read = await api.thread(taskId);
  const settled = read.turns.find((value) => value.sequence >= since && value.role === role);
  const message = settled
    ? read.messages.find((value) => value.id === settled.assistantMessageId)
    : undefined;
  const state: 'done' | 'stopped' | 'failed' | 'timed-out' = timedOut
    ? 'timed-out'
    : end.state === 'done' || end.state === 'stopped'
      ? end.state
      : 'failed';
  const why =
    end.state === 'failed'
      ? `${end.step}: ${end.detail}`
      : end.state === 'waiting' || end.state === 'blocked'
        ? end.detail
        : '';
  const failure =
    state === 'failed'
      ? ((settled?.state === 'failed' ? failureOf(settled) : null) ?? {
          kind: 'workflow',
          message: why,
        })
      : null;
  return {
    state,
    failure,
    wallMs,
    ...tokenTotals(
      api.turns(taskId).filter((turn) => turn.sequence >= since && turn.role !== 'ask'),
    ),
    text: message?.text ?? '',
  };
}
