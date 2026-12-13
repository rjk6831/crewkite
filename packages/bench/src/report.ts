import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PlanRecipeGraphSchema } from '@crewkite/contracts';
import { z } from 'zod';
import { CheckResultSchema } from './checks.ts';
import { DIRECT_CONFIGURATION } from './providers/anthropic.ts';

// One run is one JSON file. Every task the person asked for appears in it, either as a result or
// as an exclusion with its reason, so a reader can count what was left out.

const count = z.number().int().nonnegative();
const ordinal = z.number().int().positive();

// A run file names the setup it was recorded under.
export const CONFIGURATIONS = [
  'subscription-alone',
  'crew',
  'crew-two-accounts',
  'local',
  DIRECT_CONFIGURATION,
] as const;
export type Configuration = (typeof CONFIGURATIONS)[number];
const LABELS: Record<Configuration, string> = {
  'subscription-alone': 'One subscription alone',
  crew: 'The crew',
  'crew-two-accounts': 'The crew with a second account',
  local: 'Local',
  [DIRECT_CONFIGURATION]: 'Anthropic direct client',
};

const AccountSchema = z.strictObject({
  family: z.string(),
  /** 1 is the provider's first sign-in, 2 its second account (ADR 0075). */
  account: z.union([z.literal(1), z.literal(2)]),
});
export type Account = z.infer<typeof AccountSchema>;

/**
 * One stretch where the run waited at a provider limit. A hand-filled stall has only its two
 * times. A stall the runner recorded also names the account that reached the limit and how the
 * wait ended: `resumed` when another turn started, `run-ended` when nothing did.
 */
const StallSchema = z.strictObject({
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime(),
  at: AccountSchema.optional(),
  resetsAt: z.iso.datetime().nullable().optional(),
  end: z.enum(['resumed', 'run-ended']).optional(),
});
export type Stall = z.infer<typeof StallSchema>;

/** One turn of a crew run, with the account it ran on. */
const CrewTurnSchema = z.strictObject({
  sequence: count,
  role: z.string(),
  ...AccountSchema.shape,
  slice: ordinal.optional(),
  step: z.string().optional(),
  model: z.string(),
  effort: z.string().optional(),
  state: z.string(),
  stopReason: z.enum(['done', 'stopped', 'limit', 'error']).nullable(),
  wallMs: count,
  tokensIn: count.nullable(),
  tokensOut: count.nullable(),
  findings: count.nullable().optional(),
});

/**
 * What a crew run did on one task: every turn with its account, every move to another account
 * and every choice the runner made for the person.
 */
export const CrewTaskSchema = z.strictObject({
  turns: z.array(CrewTurnSchema),
  handoffs: z.array(
    z.strictObject({
      /** The turn that ended on the limit. */
      afterSequence: count,
      from: AccountSchema,
      to: AccountSchema,
      how: z.enum(['automatic', 'scripted-click', 'person']),
    }),
  ),
  /**
   * Each Continue on set 2 the run sent. `person` is a live yes at the terminal prompt. A scripted
   * run has nobody to ask, and its fixtures answer with `scripted-click`.
   */
  choices: z.array(
    z.strictObject({
      kind: z.literal('continue-on-set'),
      set: z.literal(2),
      afterSequence: count,
      source: z.enum(['person', 'scripted-click']),
    }),
  ),
});
export type CrewTask = z.infer<typeof CrewTaskSchema>;

/** The crew a run built, written once at the top of the run file. */
export const RunCrewSchema = z.strictObject({
  name: z.string(),
  members: z.array(
    z.strictObject({
      role: z.string(),
      name: z.string().optional(),
      family: z.string(),
      model: z.string(),
      effort: z.string(),
    }),
  ),
  graph: PlanRecipeGraphSchema.optional(),
  /** True when set 2 holds a second OpenAI and a second Anthropic account. */
  secondAccounts: z.boolean(),
  /** How the runner chooses for the person, in words. Null when it chooses nothing. */
  choiceRule: z.string().nullable(),
});
export type RunCrew = z.infer<typeof RunCrewSchema>;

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
  repetition: ordinal.optional(),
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
  quality: z
    .strictObject({
      added: count,
      removed: count,
      files: count,
      dependenciesAdded: count.nullable(),
      lint: count.nullable(),
      types: count.nullable(),
      findings: z.strictObject({ error: count, warning: count, info: count }).nullable(),
    })
    .optional(),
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
  /**
   * The stretches this task waited at a limit. A crew run records them from the thread. Any other
   * run leaves them for me to fill in by hand from the thread's own record.
   */
  stalls: z.array(StallSchema).optional(),
  /** Present in a crew run only. */
  crew: CrewTaskSchema.optional(),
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

const RulesSchema = z.strictObject({
  mode: z.enum(['off', 'v1', 'v2']),
  catalogueVersion: count,
  digest: z.string().min(1),
});
type Rules = z.infer<typeof RulesSchema>;

export const RunReportSchema = z.strictObject({
  version: z.literal(1),
  runId: z.string(),
  startedAt: z.iso.datetime(),
  /** Null while the run is still going. */
  finishedAt: z.iso.datetime().nullable(),
  mode: z.enum(['scripted', 'live']),
  /** The setup this run was recorded under. Missing in a run that is not part of a comparison. */
  configuration: z.enum(CONFIGURATIONS).optional(),
  inputAccounting: z.literal('includes-cache').optional(),
  rules: RulesSchema.optional(),
  repeat: ordinal.optional(),
  selection: z.strictObject({ family: z.string(), model: z.string(), effort: z.string() }),
  reviewStep: z.boolean(),
  /** Present in a crew run only. */
  crew: RunCrewSchema.optional(),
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
const rulesLabel = (rules: Rules) =>
  `rules ${rules.mode}, catalogue ${rules.catalogueVersion}, ${cell(rules.digest)}`;
const taskLabel = ({ taskId, repetition }: TaskResult) =>
  repetition === undefined ? cell(taskId) : `${cell(taskId)} (repetition ${repetition})`;
const tableLines = (
  columns: readonly string[],
  rows: readonly (readonly (string | number)[])[],
) => [
  `| ${columns.join(' | ')} |`,
  `| ${columns.map(() => '---').join(' | ')} |`,
  ...rows.map((row) => `| ${row.join(' | ')} |`),
];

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
    `${report.crew ? `Crew ${report.crew.name}` : `Family ${family}, model ${model}, effort ${effort}`}. Mode ${report.mode}. Started ${report.startedAt}${report.finishedAt ? '' : ', still running'}. Review step ${report.reviewStep ? 'on' : 'off'}. Permission policy ${report.permissionPolicy}.`,
    ...(report.rules ? [`Recorded ${rulesLabel(report.rules)}.`] : []),
    ...(report.repeat === undefined ? [] : [`Repetitions per task ${report.repeat}.`]),
    '',
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...report.results
      .map((result) =>
        [
          result.verified ? taskLabel(result) : `${taskLabel(result)} (unverified)`,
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
  if (report.mode === 'scripted')
    lines.push(
      '',
      'This is a scripted run. Its numbers come from fixtures and say nothing about any model.',
    );
  if (report.results.some((row) => row.quality)) {
    lines.push(
      '',
      '## Final diff',
      '',
      ...tableLines(
        [
          'Task',
          'Files',
          'Added',
          'Removed',
          'New dependencies',
          'New lint errors',
          'New type errors',
          'New errors / warnings / info from Semgrep',
        ],
        report.results.map((row) => {
          const q = row.quality;
          return [
            taskLabel(row),
            cell(q?.files ?? null),
            cell(q?.added ?? null),
            cell(q?.removed ?? null),
            cell(q?.dependenciesAdded ?? null),
            cell(q?.lint ?? null),
            cell(q?.types ?? null),
            q?.findings
              ? [q.findings.error, q.findings.warning, q.findings.info].join(' / ')
              : 'unknown',
          ];
        }),
      ),
    );
  }
  if (report.crew) lines.push(...crewLines(report, report.crew));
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
          `| ${taskLabel(result)} | ${cell(result.turn.failure?.kind ?? null)} | ${cell(result.turn.failure?.message ?? null)} |`,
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

const accountName = (account: Account) => `${account.family} ${account.account}`;

function crewLines(report: RunReport, crew: RunCrew): string[] {
  const columns = [
    'Task',
    'Turn',
    'Slice',
    'Step',
    'Role',
    'Account',
    'Model',
    'Effort',
    'State',
    'Stop reason',
    'Wall s',
    'Tokens in',
    'Tokens out',
    'Findings',
  ];
  const rows = report.results.flatMap((result) =>
    (result.crew?.turns ?? []).map((turn) => [
      taskLabel(result),
      turn.sequence,
      cell(turn.slice ?? null, ''),
      cell(turn.step ?? null, ''),
      cell(turn.role),
      cell(accountName(turn)),
      cell(turn.model),
      cell(turn.effort ?? null, ''),
      cell(turn.state),
      cell(turn.stopReason),
      seconds(turn.wallMs),
      cell(turn.tokensIn),
      cell(turn.tokensOut),
      cell(turn.findings ?? null, ''),
    ]),
  );
  const notes = report.results.flatMap((result) => [
    ...(result.crew?.handoffs ?? []).map(
      (move) =>
        `- ${taskLabel(result)}: after turn ${move.afterSequence} the work moved from ${accountName(move.from)} to ${accountName(move.to)}, ${move.how}.`,
    ),
    ...(result.crew?.choices ?? []).map(
      (choice) =>
        `- ${taskLabel(result)}: continue on set ${choice.set} after turn ${choice.afterSequence}, answered by ${choice.source === 'person' ? 'me at the prompt' : 'the scripted run'}.`,
    ),
    ...(result.stalls ?? []).map(
      (stall) =>
        `- ${taskLabel(result)}: stalled ${seconds(Math.max(0, Date.parse(stall.endedAt) - Date.parse(stall.startedAt)))} s at ${stall.at ? accountName(stall.at) : 'a limit'}, ${stall.end ?? 'ended'}.`,
    ),
  ]);
  return [
    '',
    '## Crew',
    '',
    `${crew.name}: ${crew.members.map((member) => `${member.name ?? member.role} on ${member.family} ${member.model} at ${member.effort}`).join(', ')}. Second accounts ${crew.secondAccounts ? 'in set 2' : 'none'}.${crew.choiceRule ? ` ${crew.choiceRule}` : ''}`,
    '',
    ...tableLines(columns, rows),
    ...(notes.length ? ['', ...notes] : []),
  ];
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

function spread(values: readonly (number | null)[]) {
  const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return {
    min: sorted[0],
    median: (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2,
    max: sorted[sorted.length - 1],
    unknown: values.length - sorted.length,
  };
}

function taskSpreads(results: readonly TaskResult[], repeatedRun: boolean) {
  const byTask = new Map<string, TaskResult[]>();
  for (const result of results) {
    const attempts = byTask.get(result.taskId);
    if (attempts) attempts.push(result);
    else byTask.set(result.taskId, [result]);
  }
  return [...byTask]
    .filter(([, attempts]) => repeatedRun || attempts.length > 1)
    .map(([taskId, attempts]) => {
      const outcomes = { passed: 0, failed: 0, errored: 0, 'timed-out': 0 };
      for (const attempt of attempts) outcomes[attempt.outcome] += 1;
      return {
        taskId,
        attempts: attempts.length,
        outcomes,
        wallMs: spread(attempts.map((attempt) => attempt.wallMs)),
        tokensIn: spread(attempts.map((attempt) => attempt.tokensIn)),
        tokensOut: spread(attempts.map((attempt) => attempt.tokensOut)),
      };
    });
}

/** Add together runs recorded with the same configuration and rules. */
export function compare(reports: readonly RunReport[]) {
  return CONFIGURATIONS.flatMap((configuration) => {
    const byRules = new Map<string, RunReport[]>();
    for (const report of reports) {
      if (report.configuration !== configuration) continue;
      const rules = report.rules;
      const key = JSON.stringify([
        report.inputAccounting,
        rules?.mode,
        rules?.catalogueVersion,
        rules?.digest,
      ]);
      const runs = byRules.get(key);
      if (runs) runs.push(report);
      else byRules.set(key, [report]);
    }
    return [...byRules.values()].map((runs) => {
      const { mode, rules, inputAccounting } = runs[0];
      // A scripted run says nothing about a model, so it never shares a row with a live one.
      if (runs.some((run) => run.mode !== mode))
        throw new Error(`Configuration ${configuration} mixes scripted and live runs.`);
      const results = runs.flatMap((report) => report.results);
      const solved = results.filter((result) => result.outcome === 'passed').length;
      const spend = sum(results.map((result) => result.spendUsd ?? null));
      return {
        configuration,
        inputAccounting,
        rules,
        scripted: mode === 'scripted',
        /** Set 2 moves a scripted run answered for the person. Zero in a live run. */
        scriptedClicks: results.reduce(
          (total, result) =>
            total +
            (result.crew?.choices.filter((choice) => choice.source === 'scripted-click').length ??
              0),
          0,
        ),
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
        taskSpreads: taskSpreads(
          results,
          runs.some((run) => (run.repeat ?? 1) > 1),
        ),
      };
    });
  });
}

const known = (value: { total: number; unknown: number }, tasks: number) =>
  value.unknown === tasks
    ? 'not reported'
    : `${value.total}${value.unknown > 0 ? ` (${value.unknown} unreported)` : ''}`;

const spreadText = (
  value: ReturnType<typeof spread>,
  format: (value: number) => string = String,
) =>
  value === null
    ? 'not reported'
    : `${[value.min, value.median, value.max].map(format).join(' / ')}${value.unknown > 0 ? ` (${value.unknown} unreported)` : ''}`;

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
  const comparison = compare(reports);
  const label = (row: (typeof comparison)[number]) =>
    `${LABELS[row.configuration]}${row.rules ? ` (${rulesLabel(row.rules)})` : ''}${row.scripted ? ' (scripted)' : ''}${!row.inputAccounting && comparison.some((other) => other.inputAccounting) ? ' (legacy input counts)' : ''}`;
  const rows = comparison.map((row) => [
    `${label(row)}${row.scriptedClicks > 0 ? ` (${row.scriptedClicks} scripted set 2 clicks)` : ''}`,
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
  const lines = tableLines(columns, rows);
  const repeated = comparison.flatMap((row) =>
    row.taskSpreads.map((task) => [
      label(row),
      cell(task.taskId),
      task.attempts,
      task.outcomes.passed,
      task.outcomes.failed,
      task.outcomes.errored,
      task.outcomes['timed-out'],
      spreadText(task.wallMs, seconds),
      spreadText(task.tokensIn),
      spreadText(task.tokensOut),
    ]),
  );
  if (repeated.length > 0) {
    lines.push(
      '',
      '## Repeated tasks',
      '',
      'Wall time and tokens show the minimum, median and maximum across reported attempts.',
      '',
      ...tableLines(
        [
          'Configuration',
          'Task',
          'Attempts',
          'Solved',
          'Failed',
          'Errored',
          'Timed out',
          'Wall s',
          'Tokens in',
          'Tokens out',
        ],
        repeated,
      ),
    );
  }
  return `${lines.join('\n')}\n`;
}
