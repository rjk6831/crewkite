import { join } from 'node:path';
import type { Task } from './manifest.ts';
import { runDirectClient } from './providers/anthropic.ts';
import type { TaskResult } from './report.ts';
import type { RunOptions } from './runner.ts';
import { ceilingOf, exportCommit, repositoryOf } from './workspace.ts';

export async function directTurn(task: Task, options: RunOptions, result: TaskResult) {
  const directory = join(options.workDirectory, 'direct', task.id);
  exportCommit(repositoryOf(task, options.self), task.base, directory);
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
  return directory;
}
