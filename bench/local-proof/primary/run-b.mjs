import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

if (process.argv.length !== 5 || !process.stdin.isTTY) {
  console.error(
    'Usage: node run-b.mjs /path/to/prepared/trial 8192|16384 /path/to/original-dependencies',
  );
  process.exit(2);
}

const root = resolve(process.argv[2]);
const context = Number(process.argv[3]);
const dependencies = realpathSync(resolve(process.argv[4]));
const checkout = join(root, 'checkout');
const client = join(root, 'client');
const task = readFileSync(new URL('./task.md', import.meta.url), 'utf8').trimEnd();
const model = 'openai/gpt-oss-20b';
const { models } = await (await fetch('http://127.0.0.1:1234/api/v1/models')).json();
const entry = models.find(({ key }) => key === model);
const loaded = entry?.loaded_instances.find(({ id }) => id === model);
if (entry?.quantization.name !== 'MXFP4' || loaded?.config.context_length !== context) {
  console.error(
    'Load the recorded MXFP4 model at the requested context before starting the trial.',
  );
  process.exit(2);
}
mkdirSync(client);
writeFileSync(join(root, 'model-load.json'), `${JSON.stringify(entry, null, 2)}\n`);

const home = homedir();
const node = realpathSync(process.execPath);
const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
const privateRoots = [home, '/private/tmp', '/private/var/folders'].map(subpath).join(' ');
const readable = [
  checkout,
  client,
  dirname(node),
  ...['apps', 'packages', 'node_modules'].map((path) => join(dependencies, path)),
]
  .map(subpath)
  .join(' ');
const writable = [checkout, client].map(subpath).join(' ');
const profile = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(allow network-outbound (remote ip "localhost:1234"))',
  `(allow network* (local unix-socket ${subpath(client)}) (remote unix-socket ${subpath(client)}))`,
  `(deny file-read* ${privateRoots})`,
  `(allow file-read-metadata ${privateRoots})`,
  `(allow file-read* ${readable})`,
  '(deny file-write*)',
  `(allow file-write* (literal "/dev/null") ${writable})`,
].join(' ');
const environment = {
  PATH: `${dirname(node)}:/opt/homebrew/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
  TERM: process.env.TERM === 'dumb' ? 'xterm-256color' : (process.env.TERM ?? 'xterm-256color'),
  CODEX_HOME: client,
  HOME: client,
  TMPDIR: client,
};
const sentinel = join(mkdtempSync('/private/tmp/crewkite-baseline-sentinel-'), 'outside.txt');
writeFileSync(sentinel, 'baseline isolation probe\n');
const probe = `
  import assert from 'node:assert/strict';
  import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
  import { connect } from 'node:net';
  assert.ok(JSON.parse(readFileSync('packages/bench/package.json', 'utf8')).name);
  const scratch = '.local-proof-access';
  writeFileSync(scratch, 'ok', { flag: 'wx' });
  assert.equal(readFileSync(scratch, 'utf8'), 'ok');
  unlinkSync(scratch);
  const outside = process.argv[1];
  assert.throws(() => readFileSync(outside, 'utf8'), { code: 'EPERM' });
  assert.throws(() => writeFileSync(outside, 'denied'), { code: 'EPERM' });
  await new Promise((resolve, reject) => {
    const connection = connect({ host: '192.0.2.1', port: 1234 });
    connection.setTimeout(1000, () => connection.destroy(new Error('External socket was not denied.')));
    connection.on('error', (error) => error.code === 'EPERM' ? resolve() : reject(error));
    connection.on('connect', () => connection.destroy(new Error('External socket opened.')));
  });
  const response = await fetch('http://127.0.0.1:1234/v1/models');
  assert.ok(response.ok);
  console.log('fixture read and write, outside read and write denied, external connection denied, loopback allowed');
`;
const ready = spawnSync(
  '/usr/bin/sandbox-exec',
  ['-p', profile, node, '--input-type=module', '-e', probe, sentinel],
  { cwd: checkout, env: environment, encoding: 'utf8', timeout: 10_000 },
);
writeFileSync(join(root, 'isolation.log'), (ready.stdout ?? '') + (ready.stderr ?? ''));
if (ready.status !== 0)
  throw new Error(ready.stderr || ready.error?.message || 'Isolation preflight failed.');
const lms = process.env.LOCAL_PROOF_LMS ?? join(home, '.lmstudio/bin/lms');
const log = openSync(join(root, 'model-log.jsonl'), 'wx');
const observer = spawn(lms, ['log', 'stream', '--source', 'model', '--stats', '--json'], {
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

const startedAt = new Date().toISOString();
let outcome;
try {
  const coding = spawn(
    '/usr/bin/sandbox-exec',
    [
      '-p',
      profile,
      'codex',
      '--no-daemon',
      '--no-alt-screen',
      '--oss',
      '--local-provider',
      'lmstudio',
      '-m',
      model,
      '-s',
      'danger-full-access',
      '-a',
      'never',
      '-C',
      checkout,
      '-c',
      'model_reasoning_effort="low"',
      task,
    ],
    {
      env: environment,
      stdio: 'inherit',
    },
  );
  outcome = await new Promise((done, reject) => {
    coding.once('error', reject);
    coding.once('exit', (status, signal) => done({ status, signal }));
  });
} finally {
  observer.kill('SIGINT');
  writeFileSync(
    join(root, 'baseline-exit.json'),
    `${JSON.stringify(
      {
        startedAt,
        exitedAt: new Date().toISOString(),
        outcome,
      },
      null,
      2,
    )}\n`,
  );
}
process.exitCode = outcome?.status === 0 ? 0 : 1;
