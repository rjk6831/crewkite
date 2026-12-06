import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 4) {
  console.error(
    'Usage: node run-grade.mjs /path/to/completed/checkout /path/to/original-dependencies',
  );
  process.exit(2);
}
const checkout = realpathSync(resolve(process.argv[2]));
const dependencies = realpathSync(resolve(process.argv[3]));
const temp = mkdtempSync('/private/tmp/crewkite-grade-');
const grader = dirname(fileURLToPath(import.meta.url));
const node = realpathSync(process.execPath);
const home = homedir();
const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
const sandbox = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  `(allow network* (local unix-socket ${subpath(temp)}) (remote unix-socket ${subpath(temp)}))`,
  `(deny file-read* ${subpath(home)})`,
  `(allow file-read-metadata ${subpath(home)})`,
  '(allow file-read* ' +
    subpath(grader) +
    ' ' +
    subpath(dirname(node)) +
    ' ' +
    ['apps', 'packages', 'node_modules']
      .map((path) => subpath(join(dependencies, path)))
      .join(' ') +
    ')',
  '(deny file-write*)',
  `(allow file-write* (literal "/dev/null") ${[checkout, temp].map(subpath).join(' ')})`,
].join(' ');
const result = spawnSync(
  '/usr/bin/sandbox-exec',
  ['-p', sandbox, node, join(grader, 'grade.mjs'), checkout],
  {
    cwd: checkout,
    env: {
      PATH: `${dirname(node)}:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: temp,
      TMPDIR: temp,
    },
    stdio: 'inherit',
  },
);
if (result.error) console.error(result.error);
process.exitCode = result.status === 0 ? 0 : 1;
