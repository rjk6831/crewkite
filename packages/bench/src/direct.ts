import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { Task } from './manifest.ts';
import { runDirectClient } from './providers/anthropic.ts';
import type { TaskResult } from './report.ts';
import type { RunOptions } from './runner.ts';
import { ceilingOf, copyTree, exportCommit, repositoryOf } from './workspace.ts';

/** Both copies have the same tracked files and neither has a Git history to consult. */
export async function directTurn(task: Task, options: RunOptions, result: TaskResult) {
  const root = join(options.workDirectory, 'direct', task.id);
  const base = join(root, 'base');
  const directory = join(root, 'work');
  exportCommit(repositoryOf(task, options.self), task.base, base);
  copyTree(base, directory);
  const { state, failure, tokensIn, tokensOut, wallMs } = await runDirectClient({
    directory,
    text: task.text,
    selection: options.selection,
    timeoutMs: options.timeoutMs,
    ceiling: ceilingOf(options.workDirectory),
    executable: options.directExecutable,
  });
  result.turn = { state, failure };
  result.tokensIn = tokensIn;
  result.tokensOut = tokensOut;
  result.wallMs = wallMs;
  if (state !== 'done') {
    result.outcome = state;
    return null;
  }
  const diff = spawnSync(
    'git',
    ['diff', '--no-index', '--no-renames', '--name-only', '-z', '--', 'base', 'work'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  );
  if (diff.status !== 0 && diff.status !== 1) throw new Error('Could not count changed files.');
  result.changedFiles = diff.stdout.split('\0').filter(Boolean).length;
  return directory;
}
