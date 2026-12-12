import { cpSync } from 'node:fs';
import { basename, join } from 'node:path';
import { checkEnvironment } from './checks.ts';
import { newDiagnostics } from './diagnostics.ts';
import type { Task } from './manifest.ts';
import type { TaskResult } from './report.ts';
import type { RunOptions } from './runner.ts';
import { newFindings } from './scanner.ts';
import { diffSize } from './size.ts';
import { ceilingOf, exportCommit, linkDependencies, repositoryOf } from './workspace.ts';

// Measure before grading. Neither the solution files nor an output from a check belongs in the diff.
export async function measure(
  task: Task,
  options: RunOptions,
  scratch: string,
): Promise<NonNullable<TaskResult['quality']>> {
  const root = join(options.workDirectory, 'quality', task.id);
  const base = join(root, 'base');
  const work = join(root, 'work');
  const repository = repositoryOf(task, options.self);
  exportCommit(repository, task.base, base);
  cpSync(scratch, work, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => !['.git', 'node_modules'].includes(basename(path)),
  });
  const { files, ...size } = diffSize(base, work);
  const env = checkEnvironment(root, ceilingOf(options.workDirectory));
  const findings =
    options.scripted || options.directExecutable !== undefined
      ? null
      : await newFindings(base, work, files, env);
  linkDependencies(repository, base);
  linkDependencies(repository, work);
  const diagnostics = await newDiagnostics(base, work, env);
  return { ...size, files: files.length, ...diagnostics, findings };
}
