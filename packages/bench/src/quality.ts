import { cpSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { checkEnvironment } from './checks.ts';
import { newDiagnostics } from './diagnostics.ts';
import type { Task } from './manifest.ts';
import type { TaskResult } from './report.ts';
import type { RunOptions } from './runner.ts';
import { newFindings } from './scanner.ts';
import { dependencyInput, diffSize } from './size.ts';
import { ceilingOf, exportCommit, git, linkDependencies, repositoryOf } from './workspace.ts';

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
  // Ignore new build output while keeping changes to tracked files that match an ignore rule.
  const index = join(root, 'index.git');
  git(root, ['init', '--bare', '-q', index]);
  const args = ['--git-dir', index, '-c', 'core.excludesFile=/dev/null'];
  git(base, [...args, '--work-tree', base, 'add', '-f', '--', '.']);
  const ignored = git(work, [
    ...args,
    '--work-tree',
    work,
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
  ]);
  for (const file of ignored.toString().split('\0')) if (file) unlinkSync(join(work, file));
  const { files, ...size } = diffSize(base, work);
  const env = checkEnvironment(root, ceilingOf(options.workDirectory));
  const findings =
    options.scripted || options.directExecutable !== undefined
      ? null
      : await newFindings(base, work, files, env);
  if (files.some(dependencyInput))
    return { ...size, files: files.length, lint: null, types: null, findings };
  linkDependencies(repository, base);
  linkDependencies(repository, work);
  const diagnostics = await newDiagnostics(base, work, env);
  return { ...size, files: files.length, ...diagnostics, findings };
}
