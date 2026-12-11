import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { followWorkflow, sinceNextTurn, type WorkflowSource } from '@crewkite/client';
import { connectController, createCommandKey, readControllerEndpoint } from '@crewkite/client/node';
import {
  ChatCatalogReadSchema,
  ChatChangesReadSchema,
  type ChatModelSelection,
  type ChatRole,
  ChatThreadReadSchema,
  type ChatTurn,
  type CommandResult,
  CommandSchema,
  ConnectionsReadSchema,
  ProjectSchema,
  TaskSchema,
} from '@crewkite/contracts';
import { chatScratchDirectory, startController } from '@crewkite/controller';
import { checkEnvironment, runChecks } from './checks.ts';
import {
  builderOf,
  type CrewSetup,
  crewFamilies,
  crewRecord,
  insidePlanProblem,
  runCrew,
  scriptedCrewOptions,
  scriptedReading,
  scriptedRoutes,
  scriptedSecondAccounts,
  secondAccountsProblem,
  withScriptedLimits,
} from './crew.ts';
import { isVerified, type Task } from './manifest.ts';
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
  /** Exclusions found before the run, for example tasks that were not verified. */
  exclusions?: readonly Exclusion[];
  /** Run a review turn after each finished work turn and record its findings. */
  review?: boolean;
  /** Present for a scripted run. Absent means the person's own installed client does the work. */
  scripted?: ScriptedPlan;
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
function connect(transport: Awaited<ReturnType<typeof connectController>>) {
  const send = (command: string, payload: unknown): Promise<CommandResult> =>
    transport.command(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor,
        command,
        payload,
        ...(command.startsWith('Read') ? {} : { expectedRevision: 0 }),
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
    thread: (taskId: string) =>
      read('ReadChatThread', { taskId, limit: 200 }, ChatThreadReadSchema),
    changes: (taskId: string) => read('ReadChatChanges', { taskId }, ChatChangesReadSchema),
    catalog: () => read('ReadChatCatalog', {}, ChatCatalogReadSchema),
    connections: () => read('ReadConnections', {}, ConnectionsReadSchema),
  };
}

const findingsOf = (text: string): number | null => {
  const match = /^Findings: (\d{1,6})\s*$/m.exec(text);
  return match ? Number(match[1]) : null;
};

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
  const permissionPolicy = options.permissionPolicy ?? 'allow-edits';
  const started = new Date(options.now()).toISOString();
  const report: RunReport = {
    version: 1,
    runId: options.runId,
    startedAt: started,
    finishedAt: null,
    mode: options.scripted ? 'scripted' : 'live',
    ...(options.configuration ? { configuration: options.configuration } : {}),
    selection: options.selection,
    reviewStep: options.review === true,
    ...(options.crew ? { crew: runCrew(options.crew, options.scripted !== undefined) } : {}),
    permissionPolicy,
    host: { node: process.version, platform: process.platform, arch: process.arch },
    results: [],
    exclusions: [...(options.exclusions ?? [])],
  };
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
  try {
    const api = connect(transport);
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
    for (const task of options.tasks) {
      const excluded = blocked
        ? { reason: 'family-not-connected' as const, detail: blocked }
        : preflight(task, options.self);
      if (excluded) {
        report.exclusions.push({ taskId: task.id, ...excluded });
        options.onProgress?.(report);
        continue;
      }
      current = task;
      reading('openai', 100);
      reading('anthropic', 100);
      report.results.push(
        await runTask(task, options, api, transport, home, permissionPolicy, environment),
      );
      current = null;
      options.onProgress?.(report);
    }
  } finally {
    transport.close();
    await runtime.close();
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    if (!options.keepWork) rmSync(options.workDirectory, { recursive: true, force: true });
  }
  report.finishedAt = new Date(options.now()).toISOString();
  options.onProgress?.(report);
  return report;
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

async function runTask(
  task: Task,
  options: RunOptions,
  api: Api,
  transport: Transport,
  home: string,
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
  try {
    const repository = repositoryOf(task, options.self);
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
    // Nobody is there to answer a question, so a command the policy does not allow waits for the
    // limit and the turn is recorded as timed out.
    await api.run('ConfigureChatThread', { taskId: created.id, permissionPolicy });
    // Glide runs the chain to its end and turns automatic handoff on, so a limit moves the work.
    if (options.crew)
      await api.run('ConfigureChatThread', {
        taskId: created.id,
        crew: options.crew.crew,
        flightMode: 'glide',
        selection: builderOf(options.crew.crew),
      });

    const choices: CrewTask['choices'] = [];
    const turn = await sendAndWait(api, transport, created.id, 'assistant', options, () =>
      api.send('SendChatMessage', {
        taskId: created.id,
        text: task.text,
        role: 'assistant',
        selection: options.selection,
        files: [],
      }),
    );
    let final = turn;
    // ADR 0075 leaves the move to the other set to the person's click, so the run asks. It asks
    // once, and only about set 2.
    if (options.crew?.secondAccounts && turn.state === 'failed') {
      const read = await api.thread(created.id);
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
          final = await sendAndWait(api, transport, created.id, 'assistant', options, () =>
            api.send('ContinueOnAccount', { taskId: created.id, set: 2, consent: 'explicit' }),
          );
        }
      }
    }
    result.wallMs = final.wallMs;
    result.turn = { state: final.state, failure: final.failure };
    result.tokensIn = final.tokensIn;
    result.tokensOut = final.tokensOut;
    let worked = final.state === 'done';
    if (options.crew) {
      const read = await api.thread(created.id);
      const record = crewRecord(
        read.turns,
        choices,
        new Date(options.now()).toISOString(),
        (await api.connections()).connections,
      );
      result.crew = record.crew;
      result.stalls = record.stalls;
      result.wallMs = record.wallMs;
      result.tokensIn = record.tokensIn;
      result.tokensOut = record.tokensOut;
      result.spendUsd = record.spendUsd;
      // A crew task whose builder finished is checked even when a later step stopped at a limit.
      worked ||= read.turns.some(
        (value) => ['assistant', 'fixer'].includes(value.role) && value.state === 'done',
      );
    }
    if (final.state === 'timed-out') {
      result.outcome = 'timed-out';
      return result;
    }
    if (!worked) {
      // A crew task left at a limit is unsolved. It did not fail in the harness.
      if (options.crew) result.outcome = 'failed';
      return result;
    }

    result.changedFiles = (await api.changes(created.id)).files.length;
    if (options.review) {
      const review = await sendAndWait(api, transport, created.id, 'reviewer', options, () =>
        api.send('SendChatMessage', {
          taskId: created.id,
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

    const scratch = chatScratchDirectory(home, created.id);
    if (!existsSync(scratch)) throw new Error('The scratch copy is missing after the turn.');
    const checkDirectory = join(options.workDirectory, 'checks', task.id);
    copyTree(scratch, checkDirectory);
    if (task.solution) placeHidden(repository, task.solution, task.hidden, checkDirectory);
    linkDependencies(repository, checkDirectory);
    result.checks = await runChecks(checkDirectory, task.checks, options.now, environment);
    result.outcome = result.checks.every((check) => check.passed) ? 'passed' : 'failed';
  } catch (error) {
    result.outcome = 'errored';
    result.turn.failure ??= {
      kind: 'harness',
      message: error instanceof Error ? error.message : String(error),
    };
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
  start: () => Promise<CommandResult>,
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
  const since = sinceNextTurn(first);
  const follow = followWorkflow(source, first, { since, deadlineMs: options.timeoutMs, clock });
  const began = options.now();
  const sent = await start();
  if (sent.outcome !== 'applied') {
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
  const end = await follow.done.finally(follow.stop);
  const timedOut = end.state === 'blocked' && end.reason === 'deadline';
  // The wall time of a workflow that hit the limit is the limit, not the wait for it to stop.
  const limitWallMs = Math.max(0, Math.round(options.now() - began));
  if (end.state === 'waiting' || end.state === 'blocked') {
    const open = (await api.thread(taskId)).thread.activeTurnId;
    if (open) {
      await api.send('StopChatTurn', { taskId, turnId: open });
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
    tokensIn: settled?.stats?.tokensIn ?? null,
    tokensOut: settled?.stats?.tokensOut ?? null,
    text: message?.text ?? '',
  };
}
