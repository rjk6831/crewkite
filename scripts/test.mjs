import { appendFileSync, globSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { finished } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { outcomeOf, sandboxOutcomes, sandboxRequired } from './sandbox-cases.mjs';
import { byWeight, shardFiles } from './test-shards.mjs';

const found = globSync(
  ['apps/**/*.test.{ts,mjs}', 'packages/**/*.test.{ts,mjs}', 'scripts/**/*.test.{ts,mjs}'],
  { exclude: ['**/node_modules/**', '**/out/**', '**/dist/**'] },
  // The weights are kept by forward slashes, which Windows also opens.
).map((file) => file.replaceAll('\\', '/'));
if (found.length === 0) throw new Error('No repository tests were found.');
let files = byWeight(found);
// CI splits the files across jobs so each fits its window. test-shards.mjs deals the files out by
// their measured weight, so the shards together run every file once and finish close together.
const shardSetting = process.env.CREWKITE_TEST_SHARD;
let shard;
if (shardSetting !== undefined) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shardSetting);
  if (!match || Number(match[1]) > Number(match[2]))
    throw new Error('CREWKITE_TEST_SHARD must read index/total, for example 1/2.');
  shard = { index: Number(match[1]), total: Number(match[2]) };
  files = shardFiles(found, shard.index, shard.total);
  process.stderr.write(`Test shard ${shard.index} of ${shard.total}: ${files.length} files.\n`);
}
const execArgv =
  process.platform === 'win32'
    ? ['--import', new URL('./windows-test-setup.mjs', import.meta.url).href]
    : [];
const tests = run({ files, concurrency: 3, execArgv });
const label = (value, limit) =>
  typeof value === 'string'
    ? Array.from(value.replace(/\p{Cc}/gu, ' ').toWellFormed())
        .slice(0, limit)
        .join('')
    : 'unknown';
// The report comes last, so a run that hits its time limit would otherwise lose every cause.
const reason = ({ details }) => {
  const error = details?.passed === false ? (details.error?.cause ?? details.error) : null;
  const at = /\((?:file:\/\/)?([^()]+\.(?:ts|mjs):\d+):\d+\)/.exec(error?.stack ?? '')?.[1];
  return error
    ? ` ${label(String(error.message ?? error), 400)}${at ? ` at ${at.split(/[\\/]/).slice(-2).join('/')}` : ''}`
    : '';
};
const progress = (phase, data) => {
  const path = typeof data.file === 'string' ? relative(process.cwd(), data.file) : '';
  const file =
    path && path !== '..' && !path.startsWith('../') && !isAbsolute(path)
      ? label(path, 240)
      : 'unknown';
  const outcome =
    phase === 'complete'
      ? ` (${data.details?.passed === true ? 'passed' : data.details?.passed === false ? 'failed' : 'unknown'})${reason(data)}`
      : '';
  process.stderr.write(`Verification ${phase}: ${file} :: ${label(data.name, 160)}${outcome}\n`);
};
// Execution events remain live while the ordered report waits for an earlier file.
tests.on('test:dequeue', (data) => progress('start', data));
tests.on('test:complete', (data) => progress('complete', data));
/** How each test at the top of its file ended. */
const results = new Map();
tests.on('test:complete', (data) => {
  if (data.nesting !== 0 || typeof data.file !== 'string') return;
  const file = relative(process.cwd(), data.file).replaceAll('\\', '/');
  if (!results.has(file)) results.set(file, new Map());
  results.get(file).set(data.name, outcomeOf(data));
});
tests.on('test:summary', ({ success }) => {
  if (!success) process.exitCode = 1;
});
const report = tests.compose(spec);
report.pipe(process.stdout);
await finished(report);

// A skip counts as a success above. Where the real sandbox has to be proven, it is a failure.
const outcomes = sandboxRequired() ? sandboxOutcomes(files, results) : [];
if (outcomes.length) {
  const lines = outcomes.map(({ file, name, outcome }) => `${outcome}: ${file} :: ${name}`);
  process.stderr.write(
    `Real sandbox tests on ${process.platform} ${process.arch}:\n${lines.join('\n')}\n`,
  );
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Real sandbox tests, ${process.platform} ${process.arch}\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`,
    );
  if (outcomes.some(({ outcome }) => outcome !== 'passed')) {
    process.stderr.write('A test of the real sandbox did not run and pass, so this run fails.\n');
    process.exitCode = 1;
  }
}
