import { execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [candidateArg, trialArg, mode] = process.argv.slice(2);
if (!candidateArg || !trialArg || (mode !== undefined && mode !== '--preflight')) {
  console.error(
    'Usage: node launch-c.mjs /path/to/1.0-candidate /path/to/prepared/trial [--preflight]',
  );
  process.exit(2);
}
const candidate = realpathSync(resolve(candidateArg));
const trial = realpathSync(resolve(trialArg));
const source = dirname(fileURLToPath(import.meta.url));
const temp = join(trial, 'tmp');
const node = realpathSync(process.execPath);
const home = homedir();
mkdirSync(temp, { recursive: true });
const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
const literal = (path) => `(literal ${JSON.stringify(path)})`;
const privatePaths = [home, '/private/tmp', '/private/var/folders'].map(subpath).join(' ');
const projectGit = execFileSync(
  'git',
  ['rev-parse', '--path-format=absolute', '--git-common-dir'],
  { cwd: candidate, encoding: 'utf8' },
).trim();
const scripts = ['run-c.mjs', 'task.md', 'smoke-source.txt'].map((path) =>
  literal(join(source, path)),
);
const readable = [candidate, trial, dirname(node), projectGit]
  .map(subpath)
  .concat(scripts)
  .join(' ');
const profile = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(allow network-outbound (remote ip "localhost:1234"))',
  `(allow network* (local unix-socket ${subpath(trial)}) (remote unix-socket ${subpath(trial)}))`,
  `(deny file-read* ${privatePaths})`,
  `(allow file-read-metadata ${privatePaths})`,
  `(allow file-read* ${readable})`,
  '(deny file-write*)',
  `(allow file-write* (literal "/dev/null") ${subpath(trial)})`,
].join(' ');
let observer;
if (mode !== '--preflight') {
  const lms = process.env.LOCAL_PROOF_LMS ?? join(home, '.lmstudio/bin/lms');
  const log = openSync(join(trial, 'model-log.jsonl'), 'wx');
  observer = spawn(lms, ['log', 'stream', '--source', 'model', '--stats', '--json'], {
    stdio: ['ignore', log, 'pipe'],
  });
  closeSync(log);
  await new Promise((ready, reject) => {
    observer.once('error', reject);
    observer.once('exit', (status) => reject(new Error(`Model log stream closed: ${status}`)));
    observer.stderr.on('data', (chunk) => {
      if (chunk.toString().includes('Streaming logs from LM Studio')) ready();
    });
  });
}
try {
  const controller = spawn(
    '/usr/bin/sandbox-exec',
    ['-p', profile, node, join(source, 'run-c.mjs'), candidate, trial, ...(mode ? [mode] : [])],
    {
      cwd: trial,
      env: {
        PATH: `${dirname(node)}:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: trial,
        TMPDIR: temp,
      },
      stdio: 'inherit',
    },
  );
  const status = await new Promise((done, reject) => {
    controller.once('error', reject);
    controller.once('exit', done);
  });
  process.exitCode = status === 0 ? 0 : 1;
} finally {
  observer?.kill('SIGINT');
}
