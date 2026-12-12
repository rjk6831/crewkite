import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: candidate,
  encoding: 'utf8',
}).trim();
if (
  execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: candidate,
    encoding: 'utf8',
  }).trim()
)
  throw new Error('Use an unchanged candidate checkout.');
const hidden = [
  join(candidate, 'bench/local-proof'),
  join(candidate, '.git'),
  join(source, 'grader'),
]
  .map(subpath)
  .join(' ');
const scripts = ['run-c.mjs', 'task.md', 'smoke-source.txt'].map((path) =>
  literal(join(source, path)),
);
const readable = [candidate, trial, dirname(node)].map(subpath).join(' ');
const profile = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(allow network-outbound (remote ip "localhost:1234"))',
  `(allow network* (local unix-socket ${subpath(trial)}) (remote unix-socket ${subpath(trial)}))`,
  `(deny file-read* ${privatePaths})`,
  `(allow file-read-metadata ${privatePaths})`,
  `(allow file-read* ${readable})`,
  `(deny file-read* ${hidden})`,
  `(allow file-read* ${scripts.join(' ')})`,
  '(deny file-write*)',
  `(allow file-write* (literal "/dev/null") ${subpath(trial)})`,
].join(' ');
const environment = {
  PATH: `${dirname(node)}:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
  HOME: trial,
  TMPDIR: temp,
  LOCAL_PROOF_CANDIDATE_COMMIT: commit,
  LOCAL_PROOF_CONTEXT: process.env.LOCAL_PROOF_CONTEXT ?? '8192',
};
const accessProbe = `
  import assert from 'node:assert/strict';
  import { readFileSync } from 'node:fs';
  assert.ok(readFileSync(process.argv[1]).length);
  assert.ok(readFileSync(process.argv[2]).length);
  for (const hidden of process.argv.slice(3)) {
    assert.throws(() => readFileSync(hidden), { code: 'EPERM' });
  }
  console.log('candidate runtime and fixture readable, both grading paths and candidate Git metadata denied');
`;
const access = spawnSync(
  '/usr/bin/sandbox-exec',
  [
    '-p',
    profile,
    node,
    '--input-type=module',
    '-e',
    accessProbe,
    join(candidate, 'apps/controller/package.json'),
    join(trial, 'checkout/packages/bench/package.json'),
    join(candidate, 'bench/local-proof/primary/grader/tags.test.mjs'),
    join(source, 'grader/tags.test.mjs'),
    join(candidate, '.git'),
  ],
  { cwd: trial, env: environment, encoding: 'utf8', timeout: 10_000 },
);
if (access.status !== 0)
  throw new Error(access.stderr || access.error?.message || 'Isolation preflight failed.');
process.stdout.write(access.stdout);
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
      env: environment,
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
