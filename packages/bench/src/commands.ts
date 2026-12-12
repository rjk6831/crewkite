import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import {
  CHAT_KNOWN_EFFORTS,
  ChatEffortSchema,
  ChatFamilySchema,
  type ChatModelSelection,
} from '@crewkite/contracts';
import {
  builderOf,
  type CrewSetup,
  crewFamilies,
  crewSetup,
  describeLaunch,
  parseCrew,
  SCRIPTED_CREW,
  scriptedLimits,
} from './crew.ts';
import { loadTasks, type Task } from './manifest.ts';
import { DIRECT_CONFIGURATION, DirectSelectionSchema } from './providers/anthropic.ts';
import {
  CONFIGURATIONS,
  type RunReport,
  RunReportSchema,
  renderComparison,
  renderMarkdown,
  summarize,
  writeRun,
} from './report.ts';
import { preflight, runBench, selectTasks } from './runner.ts';
import { oraclePlan } from './scripted.ts';
import { verificationRecord, verifyTask } from './verify.ts';
import { createWorkDirectory } from './workspace.ts';

const SELF = resolve(import.meta.dirname, '../../..');
const DEFAULT_TASKS = resolve(import.meta.dirname, '../tasks');

export const usage = `Usage: pnpm bench --family <family> --model <id> --effort <effort> --tasks <ids|all> [options]
       pnpm bench verify [--tasks <ids|all>] [--write]
       pnpm bench report <run.json>
       pnpm bench compare <run.json>...

Run options:
  --rules <off|v1|v2>      disable optional guidance or select catalogue defaults (v2 by default)
  --repeat <n>             run each selected task n times in fresh copies
  --review                 run a review turn after each finished task and record its findings
  --scripted               use the scripted adapter that writes each task's solution (no provider)
  --timeout-minutes <n>    limit for one work turn, default 30
  --out <folder>           where run files go, default internal/bench
  --keep                   keep the work folder, with each task's scratch copy and check copy
  --configuration <name>   label the run for a comparison: ${CONFIGURATIONS.join(', ')}
  --allow-all              let the client run any command during a task (default: edits only)
  --crew <file>            the crew a crew configuration builds: a JSON crew, as a saved crew holds it
  --home <folder>          a CrewKite home where the providers are connected, and any second accounts. Needed for a live crew run
  --dry-run                list crew or direct client launches and start nothing
  --configuration ${DIRECT_CONFIGURATION}  run the Anthropic client directly with --model and --effort
Every command takes --tasks-dir <folder> more than once to add task folders. The default folder is
packages/bench/tasks. A live run uses the clients installed on this machine through the normal
adapters. Task files, run files and the table are described in docs/bench.md.
`;

class UsageError extends Error {}

/**
 * Asks one question on the terminal. Anything but y or yes answers no, and so does an input that
 * is not a terminal or that closes before an answer, since readline never settles a question on
 * a closed input. Ctrl+C closes the question and runs `interrupt`.
 */
async function askAtTerminal(question: string, interrupt: () => void): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise<string>((resolve) => lines.once('close', () => resolve('')));
  lines.once('SIGINT', () => {
    lines.close();
    interrupt();
  });
  try {
    const answer = await Promise.race([lines.question(question).catch(() => ''), closed]);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    lines.close();
  }
}

function load(folders: readonly string[]): Task[] {
  const tasks = folders.flatMap((folder) => loadTasks(folder));
  const seen = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.id)) throw new UsageError(`Task id ${task.id} appears in two folders.`);
    seen.add(task.id);
  }
  return tasks;
}

const spec = (value: string | undefined): 'all' | string[] => {
  if (!value) throw new UsageError('Give --tasks as a comma separated list of ids, or all.');
  return value === 'all'
    ? 'all'
    : value
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
};

const stamp = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-|-$/g, '');

export async function main(
  args: string[],
  log: (line: string) => void = console.log,
): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        family: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        tasks: { type: 'string' },
        rules: { type: 'string' },
        repeat: { type: 'string' },
        review: { type: 'boolean' },
        scripted: { type: 'boolean' },
        write: { type: 'boolean' },
        keep: { type: 'boolean' },
        'allow-all': { type: 'boolean' },
        out: { type: 'string' },
        configuration: { type: 'string' },
        crew: { type: 'string' },
        home: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'tasks-dir': { type: 'string', multiple: true },
        'timeout-minutes': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      log(usage);
      return 0;
    }
    const folders = (values['tasks-dir'] ?? []).map((folder) => resolve(folder));
    const all = load([DEFAULT_TASKS, ...folders]);
    const [command] = positionals;

    if (command === 'report') {
      const file = positionals[1];
      if (!file) throw new UsageError('Give the run file to render.');
      const report = RunReportSchema.parse(JSON.parse(readFileSync(resolve(file), 'utf8')));
      writeFileSync(resolve(file).replace(/\.json$/, '.md'), renderMarkdown(report));
      log(`Wrote ${resolve(file).replace(/\.json$/, '.md')}`);
      return 0;
    }

    if (command === 'compare') {
      if (positionals.length < 2) throw new UsageError('Give one or more run files to compare.');
      log(
        renderComparison(
          positionals
            .slice(1)
            .map((file) => RunReportSchema.parse(JSON.parse(readFileSync(resolve(file), 'utf8')))),
        ),
      );
      return 0;
    }

    if (command === 'verify') {
      const wanted = values.tasks ? spec(values.tasks) : 'all';
      const named = wanted === 'all' ? all : selectTasks(all, wanted).tasks;
      let failed = wanted === 'all' ? 0 : wanted.length - named.length;
      if (failed > 0) log(`${failed} named task ids have no file.`);
      for (const task of named) {
        const outcome = await verifyTask(task, { self: SELF });
        log(
          outcome.ok
            ? `${task.id}: verified (failed on base: ${outcome.failedOnBase.join(', ')})`
            : `${task.id}: NOT verified. ${outcome.reason}`,
        );
        if (!outcome.ok) {
          failed += 1;
          continue;
        }
        if (values.write) {
          const file = [DEFAULT_TASKS, ...folders]
            .map((folder) => join(folder, `${task.id}.json`))
            .find((path) => {
              try {
                readFileSync(path);
                return true;
              } catch {
                return false;
              }
            });
          if (!file) continue;
          const raw = JSON.parse(readFileSync(file, 'utf8'));
          raw.verification = verificationRecord(outcome, new Date().toISOString());
          writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
        }
      }
      return failed === 0 ? 0 : 1;
    }

    if (command) throw new UsageError(`Unknown command ${command}.`);
    const rules = values.rules ?? 'v2';
    if (rules !== 'off' && rules !== 'v1' && rules !== 'v2')
      throw new UsageError('Give --rules as off, v1 or v2.');
    const repeat = Number(values.repeat ?? 1);
    if (!Number.isSafeInteger(repeat) || repeat < 1 || !/^[1-9]\d*$/.test(values.repeat ?? '1'))
      throw new UsageError('Give --repeat as a positive integer.');
    const configuration = values.configuration;
    if (
      configuration !== undefined &&
      !(CONFIGURATIONS as readonly string[]).includes(configuration)
    )
      throw new UsageError(`Give --configuration as one of ${CONFIGURATIONS.join(', ')}.`);
    const crewConfiguration =
      configuration === 'crew' || configuration === 'crew-two-accounts' ? configuration : null;
    const direct = configuration === DIRECT_CONFIGURATION;
    if (
      direct &&
      (values.home ||
        values['allow-all'] ||
        values.rules ||
        values.review ||
        values.scripted ||
        values.crew)
    )
      throw new UsageError(
        'The direct client takes no controller home, crew, rules, review, scripted mode or command grants.',
      );
    if (!crewConfiguration && !direct && (values.crew || values['dry-run']))
      throw new UsageError(
        '--crew and --dry-run belong to --configuration crew or crew-two-accounts.',
      );
    if (values.scripted && values.home)
      throw new UsageError('A scripted run makes its own home, so it takes no --home.');
    if (values.home && !existsSync(resolve(values.home)))
      throw new UsageError(`The home ${values.home} does not exist.`);
    // The controller finds the provider folders and clients through the environment, not through
    // the home it is given, so the two have to name the same folder.
    if (values.home && resolve(process.env.CREWKITE_HOME ?? '') !== resolve(values.home))
      throw new UsageError(
        `Set CREWKITE_HOME to ${resolve(values.home)} for this run, so the provider folders and clients come from that home.`,
      );
    let setup: CrewSetup | undefined;
    let selection: ChatModelSelection;
    if (direct) {
      const chosen = DirectSelectionSchema.safeParse({
        family: values.family ?? 'anthropic',
        model: values.model,
        effort: values.effort,
      });
      if (!chosen.success)
        throw new UsageError(
          'Give an Anthropic model and its supported --effort for the direct client.',
        );
      selection = chosen.data;
    } else if (crewConfiguration) {
      if (values.family || values.model || values.effort || values.review)
        throw new UsageError(
          'A crew run takes its models from the crew and runs its own review step.',
        );
      if (!values.crew && !values.scripted) throw new UsageError('Give --crew <file>.');
      // A new home has no provider connected, so a live run on one would exclude every task.
      if (!values.scripted && !values.home)
        throw new UsageError(
          'A live crew run needs --home, a CrewKite home where the providers are connected.',
        );
      let crew: typeof SCRIPTED_CREW;
      try {
        crew = values.crew ? parseCrew(readFileSync(resolve(values.crew), 'utf8')) : SCRIPTED_CREW;
      } catch (error) {
        throw new UsageError(
          `The crew file does not hold a usable crew. ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (
        values.scripted &&
        crewFamilies(crew).some((name) => !['openai', 'anthropic'].includes(name))
      )
        throw new UsageError('A scripted crew run has an OpenAI and an Anthropic client only.');
      setup = crewSetup(crew, crewConfiguration);
      selection = builderOf(crew);
    } else {
      const family = ChatFamilySchema.safeParse(values.family);
      if (!family.success)
        throw new UsageError(`Give --family as one of ${ChatFamilySchema.options.join(', ')}.`);
      const model = values.model ?? (values.scripted ? 'model-a' : undefined);
      if (!model) throw new UsageError('Give --model.');
      const effort = ChatEffortSchema.safeParse(
        values.effort ?? (values.scripted ? 'default' : undefined),
      );
      if (!effort.success)
        throw new UsageError(
          `Give --effort as a level the client names, such as ${CHAT_KNOWN_EFFORTS.join(', ')}.`,
        );
      selection = { family: family.data, model, effort: effort.data };
    }
    const minutes = Number(values['timeout-minutes'] ?? 30);
    if (!Number.isFinite(minutes) || minutes <= 0)
      throw new UsageError('Give --timeout-minutes as a positive number.');

    const picked = selectTasks(all, spec(values.tasks));
    const allowAll = values['allow-all'] === true;
    if (direct) {
      log(
        'The direct client allows file edits. Turn off extra usage at the provider before running.',
      );
      if (values['dry-run']) {
        log(
          `Dry run. No client started. Model ${selection.model}, effort ${selection.effort}, ${repeat} per task.`,
        );
        for (const task of picked.tasks)
          log(`${task.id}: ${preflight(task, SELF)?.detail ?? task.base}`);
        for (const item of picked.exclusions) log(`${item.taskId}: ${item.detail}`);
        return 0;
      }
    }
    if (values['dry-run'] && setup) {
      const left = picked.tasks.flatMap((task) => {
        const why = preflight(task, SELF);
        return why ? [{ taskId: task.id, ...why }] : [];
      });
      const gone = new Set(left.map((item) => item.taskId));
      log(`Writing rules: ${rules}. Repetitions per task: ${repeat}.`);
      for (const line of describeLaunch({
        configuration: configuration ?? '',
        setup,
        tasks: picked.tasks.filter((task) => !gone.has(task.id)).map((task) => task.id),
        repeat,
        excluded: [...picked.exclusions, ...left].map((item) => `${item.taskId} (${item.reason})`),
        home: values.home ? resolve(values.home) : null,
        permissionPolicy: allowAll ? 'allow-all' : 'allow-edits',
        scripted: values.scripted === true,
      }))
        log(line);
      return 0;
    }
    const out = resolve(values.out ?? join(SELF, 'internal/bench'));
    const startedAt = Date.now();
    const runId = `${stamp(startedAt)}-${
      crewConfiguration
        ? `${crewConfiguration}-${slug(selection.model)}`
        : `${selection.family}-${slug(selection.model)}-${selection.effort}`
    }-${direct ? DIRECT_CONFIGURATION : rules}`;
    const write = (report: RunReport) => void writeRun(out, report);
    // The work folder holds each task's scratch copy, so it goes under the system temporary
    // directory, outside this checkout and every other repository. Only run files go in `out`.
    const workDirectory = createWorkDirectory();
    const keep = values.keep === true;
    if (allowAll)
      log(
        'Warning: --allow-all lets the client run any command in each task with your own permissions.',
      );
    const interrupt = () => {
      if (!keep) rmSync(workDirectory, { recursive: true, force: true });
      process.exit(130);
    };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    let report: RunReport;
    try {
      report = await runBench({
        self: SELF,
        workDirectory,
        permissionPolicy: allowAll ? 'allow-all' : 'allow-edits',
        selection,
        ...(setup ? { crew: setup } : {}),
        ...(values.home ? { home: resolve(values.home) } : {}),
        ...(setup?.secondAccounts && !values.scripted
          ? { confirm: (question: string) => askAtTerminal(question, interrupt) }
          : {}),
        tasks: picked.tasks,
        ...(!direct ? { rules } : {}),
        repeat,
        exclusions: picked.exclusions,
        review: values.review === true,
        ...(values.scripted ? { scripted: oraclePlan(SELF) } : {}),
        ...(values.scripted && setup
          ? { scriptedCapped: scriptedLimits((task) => picked.tasks.indexOf(task)) }
          : {}),
        timeoutMs: minutes * 60_000,
        runId,
        ...(configuration
          ? { configuration: configuration as (typeof CONFIGURATIONS)[number] }
          : {}),
        now: Date.now,
        keepWork: keep,
        onProgress: write,
      });
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      if (!keep) rmSync(workDirectory, { recursive: true, force: true });
    }
    write(report);
    if (keep) log(`Work folder kept at ${workDirectory}.`);
    const total = summarize(report);
    log(
      `${runId}: ran ${total.ran} of ${total.requested}, passed ${total.passed}, excluded ${total.excluded}. Files are in ${out}.`,
    );
    return total.ran === 0 ? 1 : 0;
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
    ) {
      console.error(`${(error as Error).message}\n\n${usage}`);
      return 2;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
