import { spawnSync } from 'node:child_process'

const paths = [
  'packages/bench/src/manifest.ts',
  'packages/bench/src/runner.ts',
  'packages/bench/src/report.ts',
  'packages/bench/src/cli.ts'
]
for (const path of paths) {
  const check = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' })
  if (check.status !== 0) process.exit(1)
}
