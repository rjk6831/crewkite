export { type CheckResult, runChecks } from './checks.ts';
export { main as runCli } from './cli.ts';
export { loadTasks, type Task, TaskSchema } from './manifest.ts';
export {
  compare,
  type RunReport,
  RunReportSchema,
  renderComparison,
  renderMarkdown,
  stalledMs,
  summarize,
  writeRun,
} from './report.ts';
export { runBench, selectTasks } from './runner.ts';
export { type VerifyOutcome, verifyTask } from './verify.ts';
