import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , candidateArg, archiveArg] = process.argv;
if (process.argv.length !== 4) {
  console.error('Usage: node replay-plans.mjs /path/to/candidate /path/to/archived/trials');
  process.exit(2);
}
const candidate = realpathSync(candidateArg);
const archive = realpathSync(archiveArg);
const git = (...args) => execFileSync('git', args, { cwd: candidate, encoding: 'utf8' });
const commit = git('rev-parse', 'HEAD').trim();
if (git('status', '--porcelain', '--untracked-files=no').trim())
  throw new Error('Use an unchanged candidate checkout.');
const load = (file) => import(pathToFileURL(join(candidate, file)).href);
const { readLocalPlan, normalizeLocalPlan } = await load(
  'apps/controller/src/chat/local-plan-intake.ts',
);
const { assignPlan, doneWhenProblem, ruledOut, validatePlan } = await load(
  'apps/controller/src/chat/plan.ts',
);
const { outlineRepo, resolveLocalSliceScope } = await load('apps/controller/src/chat/repo-map.ts');
const { localSliceFits } = await load('apps/controller/src/providers/local/budget.ts');
const model = { family: 'local', model: 'openai/gpt-oss-20b', effort: 'default' };
const checks = ['custom:1'];
const context = 8192;
const readPrimary = (name) => readFileSync(new URL(`../primary/${name}`, import.meta.url), 'utf8');
const [base, ...publicPaths] = readPrimary('source.txt').trimEnd().split('\n');
const contents = new Map(publicPaths.map((path) => [path, git('show', `${base}:${path}`)]));
contents.set('local-proof-smoke.mjs', readPrimary('smoke-source.txt'));
const paths = [...contents.keys()];
const files = Object.fromEntries(
  paths.map((path) => [path, { bytes: Buffer.byteLength(contents.get(path)), image: false }]),
);
const outline = outlineRepo({
  files: paths.map((path) => ({ path, bytes: files[path].bytes })),
  read: (path) => contents.get(path),
});
const symbols = new Map(
  outline.map(([path, ...lines]) => [
    path,
    lines.flatMap((line) => /^ {2}\S+ ([\w$]+)/.exec(line)?.[1] ?? []),
  ]),
);
const excluded = ruledOut(readPrimary('task.md'));
const targets = ['manifest.ts', 'cli.ts', 'runner.ts', 'report.ts'].map(
  (name) => `packages/bench/src/${name}`,
);
const trials = [
  'c1',
  'c3',
  'c4',
  ...['fixed', 'admit', 'json', 'frames', 'route', 'combined'].flatMap((cohort) =>
    [1, 2, 3].map((n) => `c-${cohort}-${n}`),
  ),
];

function replay(trial) {
  const read = (name) => readFileSync(join(archive, trial, name), 'utf8');
  const { scratch } = JSON.parse(read('runtime.json'));
  const fixture = join(archive, trial, 'checkout');
  for (const [path, expected] of contents) {
    if (readFileSync(join(fixture, path), 'utf8') !== expected)
      throw new Error(`The archived fixture differs from ${base}: ${trial}/${path}`);
  }
  const events = read('model-log.jsonl')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  const outputs = events.filter(({ data }) => data.type === 'llm.prediction.output');
  const drafts = outputs
    .map(({ data }, index) => ({ call: index + 1, parsed: readLocalPlan(data.output) }))
    .filter(({ parsed }) => parsed?.draft.slices?.length > 1);
  const first = drafts[0];
  if (!first) return { trial, draftCall: null, admitted: false, reason: 'No multi-slice draft.' };

  const { draft, questions } = normalizeLocalPlan(first.parsed.draft, {
    directory: scratch,
    paths,
    checks,
    symbols: (path) => symbols.get(path),
  });
  const row = { trial, draftCall: first.call, slices: draft.slices.length };
  const checked = validatePlan(draft, true);
  if (checked.error) return { ...row, admitted: false, reason: checked.error };
  if (questions.length) return { ...row, admitted: false, questions };
  const { plan } = checked;
  const checkProblem = doneWhenProblem(plan.slices, checks);
  if (checkProblem) return { ...row, admitted: false, reason: checkProblem };
  const { rows, unassigned } = assignPlan(plan, {
    families: [
      {
        family: 'local',
        connected: true,
        reason: null,
        defaultModel: model.model,
        models: [{ model: model.model, label: model.model }],
        remaining: [],
      },
    ],
    mode: 'most-left',
    now: 0,
    builder: model,
    fixer: null,
    autoHandoff: false,
    excluded,
    localContext: context,
    localSliceFits,
    files,
    localScope: (slice, contextLength) => resolveLocalSliceScope(fixture, slice, contextLength),
  });
  const coverage = new Set(
    plan.slices.filter(({ readOnly }) => !readOnly).flatMap(({ files }) => files),
  );
  const missing = targets.filter((path) => !coverage.has(path));
  const assignedToLocal = rows.every(
    ({ assignment }) => assignment?.family === 'local' && assignment.model === model.model,
  );
  return {
    ...row,
    admitted: assignedToLocal && !missing.length,
    assignedToLocal,
    missing,
    unassigned,
  };
}

const results = trials.map(replay);
const admitted = results.filter((row) => row.admitted).length;
console.log(
  JSON.stringify(
    {
      experiment: 'E0',
      scored: false,
      commit,
      base,
      calls: 0,
      context,
      trials: trials.length,
      drafts: results.filter(({ draftCall }) => draftCall !== null).length,
      admitted,
      results,
    },
    null,
    2,
  ),
);
process.exitCode = Number(admitted < 12);
