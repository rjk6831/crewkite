import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3) {
  console.error('Usage: node grade.mjs /path/to/completed/checkout');
  process.exit(2);
}
const fixture = resolve(process.argv[2]);
const cases = [
  fileURLToPath(new URL('./grader/tags.test.mjs', import.meta.url)),
  'packages/bench/src/manifest.test.ts',
  'packages/bench/src/run.test.ts',
];
const result = spawnSync(process.execPath, ['--test', ...cases], {
  cwd: fixture,
  env: { ...process.env, LOCAL_PROOF_FIXTURE: fixture },
  stdio: 'inherit',
});
if (result.error) console.error(result.error);
process.exitCode = result.status === 0 ? 0 : 1;
