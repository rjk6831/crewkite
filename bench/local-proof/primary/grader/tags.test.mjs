import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const source = resolve(process.env.LOCAL_PROOF_FIXTURE, 'packages/bench/src');
const { TaskSchema } = await import(pathToFileURL(join(source, 'manifest.ts')).href);
const { selectTasks } = await import(pathToFileURL(join(source, 'runner.ts')).href);
const { RunReportSchema, renderMarkdown } = await import(
  pathToFileURL(join(source, 'report.ts')).href
);
const task = (id, tags, isVerified = true) =>
  TaskSchema.parse({
    id,
    title: 'Task for tag selection',
    text: 'This input is used for a selection check.',
    base: 'a'.repeat(40),
    solution: 'b'.repeat(40),
    difficulty: 'easy',
    tags,
    checks: [{ name: 'example', command: 'node' }],
    ...(isVerified
      ? {
          verification: {
            method: 'test',
            verifiedAt: '2026-01-01T00:00:00.000Z',
            node: 'v24.22.0',
            failedOnBase: ['example'],
            baseFailure: 'assertion',
            passedOnSolution: ['example'],
          },
        }
      : {}),
  });

test('a conjunctive filter keeps verification policy and ordered exclusion reasons', () => {
  const tasks = [
    task('first', ['client', 'composer']),
    task('unverified-one', [], false),
    task('mismatch-one', []),
    task('unverified-two', ['composer', 'client'], false),
    task('last-one', ['composer', 'client']),
  ];
  const tags = ['composer', 'client'];
  const automatic = selectTasks(tasks, 'all', tags);
  assert.deepEqual(
    automatic.tasks.map(({ id }) => id),
    ['first', 'last-one'],
  );
  const reasons = (items) =>
    Object.fromEntries(items.map(({ taskId, reason }) => [taskId, reason]));
  assert.deepEqual(reasons(automatic.exclusions), {
    'unverified-one': 'unverified',
    'mismatch-one': 'tag-mismatch',
    'unverified-two': 'unverified',
  });
  assert.match(
    automatic.exclusions.find(({ taskId }) => taskId === 'mismatch-one').detail,
    /composer.*client/,
  );
  const explicit = selectTasks(
    tasks,
    ['unverified-two', 'absent', 'first', 'unverified-two', 'mismatch-one'],
    tags,
  );
  assert.deepEqual(
    explicit.tasks.map(({ id }) => id),
    ['unverified-two', 'first'],
  );
  assert.deepEqual(reasons(explicit.exclusions), {
    absent: 'unknown-task',
    'mismatch-one': 'tag-mismatch',
  });
});

test('CLI records a no-results filter and old reports keep their original shape', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'local-proof-report-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const run = (...args) =>
    spawnSync(process.execPath, [join(source, 'cli.ts'), ...args], {
      cwd: resolve(process.env.LOCAL_PROOF_FIXTURE),
      encoding: 'utf8',
      timeout: 15_000,
    });
  const fixed = ['--family', 'local', '--scripted', '--tasks', 'all', '--out', out];
  assert.equal(run(...fixed, '--tag', 'BAD TAG').status, 2);
  assert.equal(run('verify', '--tag', 'missing').status, 2);
  assert.equal(run('report', '--tag', 'missing').status, 2);
  const filtered = run(...fixed, '--tag', 'missing', '--tag', 'client', '--tag', 'missing');
  assert.equal(filtered.status, 1, filtered.stderr);
  const files = readdirSync(out);
  const json = files.find((name) => name.endsWith('.json'));
  const md = files.find((name) => name.endsWith('.md'));
  assert.ok(json);
  assert.ok(md);
  const report = JSON.parse(readFileSync(join(out, json), 'utf8'));
  assert.deepEqual(report.tagFilter, ['missing', 'client']);
  assert.equal(report.results.length, 0);
  assert.equal(report.exclusions.length, 2);
  assert.ok(report.exclusions.every(({ reason }) => reason === 'tag-mismatch'));
  assert.match(readFileSync(join(out, md), 'utf8'), /^Tag filter: missing, client\.?$/m);
  const { tagFilter, ...oldReport } = report;
  const historic = RunReportSchema.parse({ ...oldReport, exclusions: [] });
  assert.equal(Object.hasOwn(historic, 'tagFilter'), false);
  assert.doesNotMatch(renderMarkdown(historic), /^Tag filter:/m);
});
