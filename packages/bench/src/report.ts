import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CheckResultSchema } from './checks.ts';

// One run is one JSON file. Every task the person asked for appears in it, either as a result or
// as an exclusion with its reason, so a reader can count what was left out.

const count = z.number().int().nonnegative();

// The four setups a comparison runs. A run file names the one it was recorded under.
export const CONFIGURATIONS = ['subscription-alone', 'crew', 'crew-two-accounts', 'local'] as const;
export type Configuration = (typeof CONFIGURATIONS)[number];
const LABELS: Record<Configuration, string> = {
  'subscription-alone': 'One subscription alone',
  crew: 'The crew',
  'crew-two-accounts': 'The crew with a second account',
  local: 'Local',
};

/** One stretch where the run waited at a provider limit. */
const StallSchema = z.strictObject({ startedAt: z.iso.datetime(), endedAt: z.iso.datetime() });

const ReviewSchema = z.strictObject({
  state: z.enum(['done', 'stopped', 'failed', 'timed-out']),
  /** The number the reviewer stated on its `Findings: N` line. Null when it stated none. */
  findings: count.nullable(),
  wallMs: count,
  tokensIn: count.nullable(),
  tokensOut: count.nullable(),
  text: z.string().max(20_000),
});

export const TaskResultSchema = z.strictObject({
  taskId: z.string(),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  /** False when the task carries no verification record and was named by id. */
  verified: z.boolean(),
  /** How the checks failed on the base when the task was verified. Null with no record. */
  baseFailure: z.enum(['assertion', 'missing-module']).nullable(),
  outcome: z.enum(['passed', 'failed', 'errored', 'timed-out']),
  turn: z.strictObject({
    state: z.enum(['done', 'stopped', 'failed', 'timed-out', 'not-started']),
    failure: z.strictObject({ kind: z.string(), message: z.string() }).nullable(),
  }),
  wallMs: count,
  /** Null where the client reported nothing. A missing report is never counted as zero. */
  tokensIn: count.nullable(),
  tokensOut: count.nullable(),
  changedFiles: count.nullable(),
  checks: z.array(CheckResultSchema),
  review: ReviewSchema.nullable(),
  /** Filled by hand after a later pass over the accepted changes. Null means not looked at yet. */
  bugsFoundAfter: count.nullable(),
  /**
   * Dollars charged beyond the plan for this task, from the provider's own report: credits or API
   * spend. Zero means the task stayed inside the plan. Missing or null means nothing was reported,
   * which is never counted as zero.
   */
  spendUsd: z.number().nonnegative().nullable().optional(),
  /** The stretches this task waited at a limit. Filled by hand from the thread's own record. */
  stalls: z.array(StallSchema).optional(),
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

export const ExclusionSchema = z.strictObject({
  taskId: z.string(),
  reason: z.enum([
    'unverified',
    'unknown-task',
    'repository-missing',
    'commit-missing',
    'family-not-connected',
  ]),
  detail: z.string().max(1000),
});
export type Exclusion = z.infer<typeof ExclusionSchema>;

export const RunReportSchema = z.strictObject({
  version: z.literal(1),
  runId: z.string(),
  startedAt: z.iso.datetime(),
  /** Null while the run is still going. */
  finishedAt: z.iso.datetime().nullable(),
  mode: z.enum(['scripted', 'live']),
  /** The setup this run was recorded under. Missing in a run that is not part of a comparison. */
  configuration: z.enum(CONFIGURATIONS).optional(),
  selection: z.strictObject({ family: z.string(), model: z.string(), effort: z.string() }),
  reviewStep: z.boolean(),
  /** The thread permission policy every turn of the run used. */
  permissionPolicy: z.enum(['allow-edits', 'allow-all']),
  host: z.strictObject({ node: z.string(), platform: z.string(), arch: z.string() }),
  results: z.array(TaskResultSchema),
  exclusions: z.array(ExclusionSchema),
});
export type RunReport = z.infer<typeof RunReportSchema>;

const sum = (values: readonly (number | null)[]) => {
  const known = values.filter((value): value is number => value !== null);
  return {
    total: known.reduce((left, right) => left + right, 0),
    unknown: values.length - known.length,
  };
};

/** Counts that go with every claim made from a run. */
export function summarize(report: RunReport) {
  const outcomes = (name: TaskResult['outcome']) =>
    report.results.filter((result) => result.outcome === name).length;
  return {
    requested: report.results.length + report.exclusions.length,
    ran: report.results.length,
    passed: outcomes('passed'),
    failed: outcomes('failed'),
    errored: outcomes('errored'),
    timedOut: outcomes('timed-out'),
    excluded: report.exclusions.length,
    wallMs: report.results.reduce((total, result) => total + result.wallMs, 0),
    tokensIn: sum(report.results.map((result) => result.tokensIn)),
    tokensOut: sum(report.results.map((result) => result.tokensOut)),
    reviewTokensIn: sum(report.results.map((result) => result.review?.tokensIn ?? null)),
    reviewTokensOut: sum(report.results.map((result) => result.review?.tokensOut ?? null)),
    assertionBase: report.results.filter((result) => result.baseFailure === 'assertion').length,
    missingModuleBase: report.results.filter((result) => result.baseFailure === 'missing-module')
      .length,
    unrecordedBase: report.results.filter((result) => result.baseFailure === null).length,
  };
}

const cell = (value: string | number | null, unknown = 'unknown') =>
  value === null ? unknown : String(value).replace(/\|/g, '/').replace(/\s+/g, ' ');
const seconds = (ms: number) => (ms / 1000).toFixed(1);

export function renderMarkdown(report: RunReport): string {
  const { family, model, effort } = report.selection;
  const total = summarize(report);
  const columns = [
    'Task',
    'Difficulty',
    'Base failure',
    'Outcome',
    'Checks passed',
    'Wall s',
    'Tokens in',
    'Tokens out',
    'Review findings',
    ...(report.reviewStep ? ['Review tokens in', 'Review tokens out'] : []),
    'Bugs found after',
  ];
  const lines = [
    `# Bench run ${report.runId}`,
    '',
    `Family ${family}, model ${model}, effort ${effort}. Mode ${report.mode}. Started ${report.startedAt}${report.finishedAt ? '' : ', still running'}. Review step ${report.reviewStep ? 'on' : 'off'}. Permission policy ${report.permissionPolicy}.`,
    '',
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...report.results
      .map((result) =>
        [
          result.verified ? result.taskId : `${result.taskId} (unverified)`,
          result.difficulty,
          cell(result.baseFailure, 'not recorded'),
          result.outcome,
          `${result.checks.filter((check) => check.passed).length}/${result.checks.length}`,
          seconds(result.wallMs),
          cell(result.tokensIn),
          cell(result.tokensOut),
          result.review ? cell(result.review.findings) : 'no review',
          ...(report.reviewStep
            ? [
                result.review ? cell(result.review.tokensIn) : 'no review',
                result.review ? cell(result.review.tokensOut) : 'no review',
              ]
            : []),
          cell(result.bugsFoundAfter, 'not checked'),
        ].join(' | '),
      )
      .map((row) => `| ${row} |`),
    '',
    `Requested ${total.requested}, ran ${total.ran}, passed ${total.passed}, failed ${total.failed}, errored ${total.errored}, timed out ${total.timedOut}, excluded ${total.excluded}.`,
    `Tokens in ${total.tokensIn.total} known and ${total.tokensIn.unknown} unknown. Tokens out ${total.tokensOut.total} known and ${total.tokensOut.unknown} unknown. Wall time ${seconds(total.wallMs)} s.`,
    ...(report.reviewStep
      ? [
          `Review tokens in ${total.reviewTokensIn.total} known and ${total.reviewTokensIn.unknown} unknown. Review tokens out ${total.reviewTokensOut.total} known and ${total.reviewTokensOut.unknown} unknown.`,
        ]
      : []),
    `Base failure of the tasks that ran: ${total.assertionBase} assertion, ${total.missingModuleBase} missing module, ${total.unrecordedBase} not recorded. A missing module means the hidden test needs a module or an export the change adds, so the base could not load it.`,
  ];
  const failures = report.results.filter((result) => result.turn.failure);
  if (failures.length > 0)
    lines.push(
      '',
      '## Failures',
      '',
      '| Task | Kind | Message |',
      '| --- | --- | --- |',
      ...failures.map(
        (result) =>
          `| ${result.taskId} | ${cell(result.turn.failure?.kind ?? null)} | ${cell(result.turn.failure?.message ?? null)} |`,
      ),
    );
  if (report.exclusions.length > 0)
    lines.push(
      '',
      '## Exclusions',
      '',
      '| Task | Reason | Detail |',
      '| --- | --- | --- |',
      ...report.exclusions.map(
        (item) => `| ${item.taskId} | ${item.reason} | ${cell(item.detail)} |`,
      ),
    );
  return `${lines.join('\n')}\n`;
}

/** Writes the run's JSON file and its table, named by run id, and returns both paths. */
export function writeRun(directory: string, report: RunReport): { json: string; markdown: string } {
  mkdirSync(directory, { recursive: true });
  const json = join(directory, `${report.runId}.json`);
  const markdown = join(directory, `${report.runId}.md`);
  writeFileSync(json, `${JSON.stringify(RunReportSchema.parse(report), null, 2)}\n`);
  writeFileSync(markdown, renderMarkdown(report));
  return { json, markdown };
}

/** The time a task spent waiting at limits: the sum of its stalled intervals. */
export const stalledMs = (result: Pick<TaskResult, 'stalls'>) =>
  (result.stalls ?? []).reduce(
    (total, stall) => total + Math.max(0, Date.parse(stall.endedAt) - Date.parse(stall.startedAt)),
    0,
  );

/** One line of the comparison: every run recorded under one configuration, added together. */
export function compare(reports: readonly RunReport[]) {
  return CONFIGURATIONS.flatMap((configuration) => {
    const runs = reports.filter((report) => report.configuration === configuration);
    if (runs.length === 0) return [];
    // A scripted run says nothing about a model, so it never shares a row with a live one.
    if (new Set(runs.map((run) => run.mode)).size > 1)
      throw new Error(`Configuration ${configuration} mixes scripted and live runs.`);
    const results = runs.flatMap((report) => report.results);
    const solved = results.filter((result) => result.outcome === 'passed').length;
    const spend = sum(results.map((result) => result.spendUsd ?? null));
    return [
      {
        configuration,
        scripted: runs[0]?.mode === 'scripted',
        requested: runs.reduce((total, run) => total + summarize(run).requested, 0),
        ran: results.length,
        solved,
        spend,
        /** Null when nothing was solved or no task reported its spend. */
        costPerSolved:
          solved === 0 || spend.unknown === results.length ? null : spend.total / solved,
        tokens: {
          in: sum(results.map((result) => result.tokensIn)),
          out: sum(results.map((result) => result.tokensOut)),
        },
        wallMs: results.reduce((total, result) => total + result.wallMs, 0),
        stalledMs: results.reduce((total, result) => total + stalledMs(result), 0),
      },
    ];
  });
}

const known = (value: { total: number; unknown: number }, tasks: number) =>
  value.unknown === tasks
    ? 'not reported'
    : `${value.total}${value.unknown > 0 ? ` (${value.unknown} unreported)` : ''}`;

export function renderComparison(reports: readonly RunReport[]): string {
  const unlabeled = reports.filter((report) => report.configuration === undefined);
  if (unlabeled.length > 0)
    throw new Error(`Run ${unlabeled[0]?.runId} names no configuration, so it cannot be compared.`);
  const columns = [
    'Configuration',
    'Tasks run',
    'Solved',
    'Cost per solved task',
    'Tokens in',
    'Tokens out',
    'Wall time',
    'Stalled at limits',
  ];
  const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;
  const rows = compare(reports).map((row) => [
    `${LABELS[row.configuration]}${row.scripted ? ' (scripted)' : ''}`,
    `${row.ran} of ${row.requested}`,
    String(row.solved),
    row.solved === 0
      ? 'none solved'
      : row.costPerSolved === null
        ? 'not reported'
        : `$${row.costPerSolved.toFixed(2)}${row.spend.unknown > 0 ? ` (${row.spend.unknown} tasks unreported)` : ''}`,
    known(row.tokens.in, row.ran),
    known(row.tokens.out, row.ran),
    minutes(row.wallMs),
    minutes(row.stalledMs),
  ]);
  return `${[
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ].join('\n')}\n`;
}
