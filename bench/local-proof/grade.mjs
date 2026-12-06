import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3) {
  console.error('Usage: node grade.mjs /path/to/completed/checkout');
  process.exit(2);
}
const fixture = resolve(process.argv[2]);
const suites = [
  ['--test'],
  ['--test', fileURLToPath(new URL('./grader/promotion.test.mjs', import.meta.url))],
];
let status = 0;
for (const args of suites) {
  const result = spawnSync(process.execPath, args, {
    cwd: fixture,
    env: { ...process.env, LOCAL_PROOF_FIXTURE: fixture },
    stdio: 'inherit',
  });
  if (result.error) console.error(result.error);
  if (result.status !== 0) status = 1;
}
process.exitCode = status;
