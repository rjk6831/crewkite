import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { receipt, trackModelLog } from './receipt.mjs';

const [arm, candidateArg, trialArg, mode] = process.argv.slice(2);
if (
  process.argv.length !== 6 ||
  !['E1', 'E2'].includes(arm) ||
  !['--run', '--preflight'].includes(mode)
) {
  console.error(
    'Usage: node launch.mjs E1|E2 /path/to/candidate /private/tmp/new-trial --run|--preflight',
  );
  process.exit(2);
}

const candidate = realpathSync(candidateArg);
const trial = resolve(trialArg);
const source = dirname(fileURLToPath(import.meta.url));
const primary = join(dirname(source), 'primary');
const node = realpathSync(process.execPath);
const home = homedir();
const preflight = mode === '--preflight';
const temp = join(trial, 'tmp');
if (!trial.startsWith('/private/tmp/') || realpathSync(dirname(trial)) !== dirname(trial)) {
  throw new Error('Use a new trial directory under a real /private/tmp parent.');
}
const git = (...args) => execFileSync('git', args, { cwd: candidate, encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
if (git('status', '--porcelain', '--untracked-files=no')) {
  throw new Error('Use an unchanged candidate checkout.');
}
execFileSync(node, [join(primary, 'prepare.mjs'), trial], { stdio: 'inherit' });
mkdirSync(temp);

const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
const literal = (path) => `(literal ${JSON.stringify(path)})`;
const privatePaths = [home, '/private/tmp', '/private/var/folders'].map(subpath).join(' ');
const hidden = [join(candidate, 'bench/local-proof'), join(candidate, '.git'), dirname(source)]
  .map(subpath)
  .join(' ');
const readable = [candidate, trial, dirname(node)].map(subpath).join(' ');
const scripts = [
  join(source, 'run.mjs'),
  join(primary, 'task.md'),
  join(primary, 'smoke-source.txt'),
  ...(arm === 'E1' ? [join(source, 'reference-plan.json')] : []),
]
  .map(literal)
  .join(' ');
const profile = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  ...(!preflight ? ['(allow network-outbound (remote ip "localhost:1234"))'] : []),
  `(allow network* (local unix-socket ${subpath(trial)}) (remote unix-socket ${subpath(trial)}))`,
  `(deny file-read* ${privatePaths})`,
  `(allow file-read-metadata ${privatePaths})`,
  `(allow file-read* ${readable})`,
  `(deny file-read* ${hidden})`,
  `(allow file-read* ${scripts})`,
  '(deny file-write*)',
  `(allow file-write* (literal "/dev/null") ${subpath(trial)})`,
].join(' ');
const environment = {
  PATH: `${dirname(node)}:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
  HOME: trial,
  TMPDIR: temp,
  LOCAL_PROOF_CANDIDATE_COMMIT: commit,
};
const accessProbe = `
  import assert from 'node:assert/strict';
  import { readFileSync } from 'node:fs';
  import { createRequire } from 'node:module';
  assert.ok(readFileSync(process.argv[1]).length);
  assert.ok(readFileSync(process.argv[2]).length);
  assert.throws(() => createRequire(process.argv[2]).resolve('zod'), { code: 'MODULE_NOT_FOUND' });
  for (const hidden of process.argv.slice(3)) {
    assert.throws(() => readFileSync(hidden), { code: 'EPERM' });
  }
  console.log('Runtime and fixture readable. Grader, candidate Git metadata and scratch package dependencies inaccessible.');
`;
const probe = spawnSync(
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
    join(primary, 'grader/tags.test.mjs'),
    join(candidate, '.git'),
    ...(arm === 'E2'
      ? [
          join(source, 'reference-plan.json'),
          join(candidate, 'bench/local-proof/diagnostics/reference-plan.json'),
        ]
      : []),
  ],
  { cwd: trial, env: environment, encoding: 'utf8', timeout: 10_000 },
);
if (probe.status !== 0) {
  throw new Error(probe.stderr || probe.error?.message || 'Isolation preflight failed.');
}
process.stdout.write(probe.stdout);

const childExit = (child) =>
  new Promise((done, reject) => {
    child.once('error', reject);
    child.once('exit', (status, signal) => done({ status, signal }));
  });
let observer;
let run;
let launchError;
try {
  if (!preflight) {
    const log = openSync(join(trial, 'model-log.jsonl'), 'wx');
    try {
      observer = trackModelLog(
        spawn(
          process.env.LOCAL_PROOF_LMS ?? join(home, '.lmstudio/bin/lms'),
          ['log', 'stream', '--source', 'model', '--stats', '--json'],
          { stdio: ['ignore', log, 'pipe'] },
        ),
      );
    } finally {
      closeSync(log);
    }
    const deadline = Promise.withResolvers();
    const timeout = setTimeout(
      () => deadline.reject(new Error('Model log stream did not open.')),
      10_000,
    );
    try {
      await Promise.race([
        observer.ready,
        observer.exited.then(({ status, signal, error }) => {
          throw new Error(`Model log stream closed: ${error ?? signal ?? status}`);
        }),
        deadline.promise,
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }
  const controller = spawn(
    '/usr/bin/sandbox-exec',
    ['-p', profile, node, join(source, 'run.mjs'), candidate, trial, arm, mode],
    { cwd: trial, env: environment, stdio: 'inherit' },
  );
  run = await childExit(controller);
} catch (error) {
  launchError = error.message;
} finally {
  await observer?.stop();
}

const checkoutSeed = join(trial, 'checkout');
const writeReceipt = (grading) => {
  const result = receipt(trial, {
    arm,
    commit,
    scored: false,
    preflight,
    run: run ?? null,
    launchError: launchError ?? null,
    observer: observer?.state ?? null,
    ...grading,
  });
  writeFileSync(join(trial, 'receipt.json'), `${JSON.stringify(result, null, 2)}\n`, {
    flag: 'wx',
  });
  console.log(`Receipt: ${join(trial, 'receipt.json')}`);
  return result;
};
if (launchError || run.signal) {
  writeReceipt({ checkout: checkoutSeed, gradeStatus: null });
  console.error(launchError ?? `The controller exited on ${run.signal}; grading withheld.`);
  process.exit(1);
}
if (preflight && run.status !== 0) process.exit(run.status ?? 1);

// The controller has exited. Only the protected grading process gets the public suite dependencies.
const dependencies = join(candidate, 'packages/bench/node_modules');
symlinkSync(dependencies, join(trial, 'node_modules'), 'dir');
const runtime = receipt(trial);
const scratch = runtime.runner?.scratch;
if (
  scratch &&
  existsSync(scratch) &&
  !realpathSync(scratch).startsWith(`${join(trial, 'home')}/`)
) {
  throw new Error('The runner reported a scratch path outside its trial home.');
}
const checkout = !preflight && scratch && existsSync(scratch) ? scratch : checkoutSeed;
const grade = spawnSync(node, [join(primary, 'run-grade.mjs'), checkout, candidate], {
  cwd: trial,
  encoding: 'utf8',
  timeout: 60_000,
});
const gradeLog = (grade.stdout ?? '') + (grade.stderr ?? '');
writeFileSync(join(trial, 'grade.log'), gradeLog, { flag: 'wx' });
const result = writeReceipt({
  checkout,
  gradeStatus: grade.status,
  gradeError: grade.error?.message ?? null,
});
process.exitCode = preflight
  ? Number(
      grade.status !== 1 ||
        result.grade.tests !== 9 ||
        result.grade.passed !== 7 ||
        result.grade.failed !== 2 ||
        !result.grade.originalsPassed,
    )
  : Number(!result.passed);
