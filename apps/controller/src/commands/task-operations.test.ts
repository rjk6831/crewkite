import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CommandSchema, type Task } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { ArtifactFiles } from '../artifacts/index.ts';
import { git } from '../host/source.ts';
import { groupAbsent } from '../host/worker.ts';
import { Store } from '../store/index.ts';
import { type TaskOperationCommand, TaskOperations } from './task-operations.ts';

test('explicit task operations retain local output and fixed GitHub reads without replay or global mutation ownership', {
  timeout: 15000,
}, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ck-task-operations-')));
  const repo = join(home, 'repository');
  mkdirSync(repo);
  git(repo, ['init', '--quiet']);
  writeFileSync(join(repo, 'source.txt'), 'committed source\n');
  writeFileSync(
    join(repo, 'check.mjs'),
    "import {writeFileSync} from 'node:fs'; writeFileSync('ready','ready'); console.log('retained command output, token=fixture1'); console.log('still running '.repeat(10_000)); setInterval(()=>{},1000);\n",
  );
  git(repo, ['add', '.']);
  git(repo, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  ]);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/example/project.git']);
  const base = git(repo, ['rev-parse', 'HEAD']).toString().trim();
  writeFileSync(join(repo, 'source.txt'), 'local change stays here\n');
  writeFileSync(join(repo, 'untracked.txt'), 'untracked stays here\n');
  const sourceStatus = git(repo, ['status', '--porcelain=v1', '-z']);
  const previousPath = process.env.PATH;
  let sequence = 0;
  const id = (prefix: string) => `${prefix}_${String(++sequence).padStart(26, '0')}`;
  let store = new Store(join(home, 'state.sqlite'));
  const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
  store.applyMigrations(migrations);
  const artifacts = new ArtifactFiles(join(home, 'artifacts'));
  const outputReady = Promise.withResolvers<void>();
  const publish = artifacts.publishStream.bind(artifacts);
  artifacts.publishStream = (source, options) =>
    publish(
      (async function* () {
        for await (const chunk of source) {
          outputReady.resolve();
          yield chunk;
        }
      })(),
      options,
    );

  const task: Task = {
    id: id('tsk'),
    projectId: id('prj'),
    title: 'Explicit local tool',
    outcome: 'Retain output',
    criteria: ['Owned work closes'],
    state: 'draft',
    revision: 0,
    runId: null,
    waitingReason: null,
    next: null,
  };
  store.transaction(() => {
    store.put('project', task.projectId, 0, { id: task.projectId, name: 'Fixture', revision: 0 });
    store.put('task', task.id, 0, task);
    store.db
      .prepare('INSERT INTO project_paths(project_id,path) VALUES (?,?)')
      .run(task.projectId, repo);
  });
  let operations = new TaskOperations({
    store,
    artifacts,
    home,
    now: () => new Date().toISOString(),
    id,
    event: () => {},
  });
  t.after(async () => {
    await operations.close();
    store.close();
    process.env.PATH = previousPath;
    rmSync(home, { recursive: true, force: true });
  });
  const command = (name: TaskOperationCommand['command'], payload: unknown) =>
    CommandSchema.parse({
      protocol: 1,
      key: id('cmd'),
      actor: { id: 'fixture', kind: 'cli' },
      ...(!name.startsWith('Get') ? { expectedRevision: 0 } : {}),
      command: name,
      payload,
    }) as TaskOperationCommand;
  const prepared = await operations.execute(
    command('PrepareProjectCommand', {
      taskId: task.id,
      recipe: 'test',
      executable: realpathSync(process.execPath),
      argv: ['check.mjs'],
      deadlineMs: 30000,
    }),
  );
  assert.equal(prepared.outcome, 'applied');
  assert(prepared.data?.kind === 'project-operation' && prepared.data.definition);
  const definition = prepared.data.definition;
  assert.equal(definition.source.dirtyCount, 1);
  assert.equal(definition.source.untrackedCount, 1);
  assert.equal(
    existsSync(definition.scratchRoot),
    false,
    'Prepare freezes metadata without copying source.',
  );
  const start = command('StartProjectCommand', {
    taskId: task.id,
    operationId: definition.id,
    definitionHash: prepared.data.operation.definition.hash,
    sourceConsent: 'explicit',
    nativeTrust: 'accepted',
    grant: {
      taskId: task.id,
      action: 'run-native-tools',
      target: prepared.data.operation.definition.hash,
      expiresAt: new Date(Date.now() + 35000).toISOString(),
      revoked: false,
      usesRemaining: 1,
    },
  });
  const started = operations.execute(start);
  // Observe the actual owned stdout stream, without filesystem watchers or a delay. The last part of
  // the output waits for what follows it, so the program prints more than that and keeps running.
  await outputReady.promise;
  assert.equal(readFileSync(join(definition.scratchRoot, 'ready'), 'utf8'), 'ready');
  assert.equal(
    readFileSync(join(definition.scratchRoot, 'source.txt'), 'utf8'),
    'committed source\n',
  );
  assert.equal(existsSync(join(definition.scratchRoot, 'untracked.txt')), false);
  const listing = await operations.execute(command('GetTaskOperations', { taskId: task.id }));
  assert(listing.data?.kind === 'task-operations');
  assert.equal(listing.data.operations[0]?.state, 'running');
  const otherTask = id('tsk');
  store.transaction(() => store.put('task', otherTask, 0, { ...task, id: otherTask }));
  const stopped = await operations.execute(
    command('StopProjectOperation', { taskId: task.id, operationId: definition.id }),
  );
  assert.equal(stopped.outcome, 'applied');
  const terminal = await started;
  assert.equal(terminal.reason, 'stopped');
  assert(terminal.data?.kind === 'project-operation');
  assert.equal(terminal.data.operation.state, 'cancelled');
  const stdout = terminal.data.operation.stdout;
  assert(stdout);
  assert.match(
    artifacts.read(stdout.hash).toString('utf8'),
    /^retained command output, token=\[redacted\]\nstill running /,
  );
  const journal = JSON.parse(
    store.db.prepare('SELECT body FROM task_operations WHERE operation_id=?').get(definition.id)
      ?.body as string,
  );
  assert.equal(journal.phases[0].state, 'closed');
  assert.equal(groupAbsent(journal.phases[0].group), true);
  assert.deepEqual(
    await operations.execute(start),
    terminal,
    'An exact retry returns the retained receipt without relaunching.',
  );
  assert.deepEqual(git(repo, ['status', '--porcelain=v1', '-z']), sourceStatus);

  const bin = join(home, 'bin');
  mkdirSync(bin);
  const gh = join(bin, programName('gh'));
  writeProgram(
    gh,
    `#!${realpathSync(process.execPath)}
const endpoint=process.argv.at(-1);
const allowsEscapes=process.argv.includes('--allow-escape-sequences');
if(endpoint.endsWith('/pulls/1')&&!allowsEscapes) console.log(JSON.stringify({number:1,head:{sha:'${base}'},state:'open',draft:false,html_url:'https://github.com/example/project/pull/1'}));
else if(endpoint.endsWith('/actions/jobs/88')&&!allowsEscapes) console.log(JSON.stringify({id:88,run_id:77,run_attempt:2,head_sha:'${base}',status:'completed',conclusion:'success',html_url:'https://github.com/example/project/actions/runs/77/job/88'}));
else if(endpoint.endsWith('/actions/jobs/88/logs')&&allowsEscapes) process.stdout.write(Buffer.from([27,91,51,49,109,102,97,105,108,101,100,27,91,48,109,10]));
else process.exitCode=3;
`,
    0o700,
  );
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
  const read = command('ReadGitHub', {
    taskId: task.id,
    request: {
      kind: 'pull-request',
      repository: { host: 'github.com', owner: 'example', name: 'project' },
      headSha: base,
      pullRequest: '1',
    },
  });
  const remote = await operations.execute(read);
  assert.equal(remote.outcome, 'applied', JSON.stringify(remote));
  assert(remote.data?.kind === 'project-operation');
  assert.equal(remote.data.operation.state, 'succeeded');
  assert.equal(remote.data.githubResult?.status, 'open');
  assert.equal(remote.data.githubResult?.url, 'https://github.com/example/project/pull/1');
  const remoteDefinition = JSON.parse(
    artifacts.read(remote.data.operation.definition.hash).toString('utf8'),
  );
  assert.deepEqual(remoteDefinition.argv, {
    metadata: [
      'api',
      '--method',
      'GET',
      '--hostname',
      'github.com',
      '--header',
      'Accept: application/vnd.github+json',
      '--header',
      'X-GitHub-Api-Version: 2022-11-28',
      '/repos/example/project/pulls/1',
    ],
    content: null,
  });
  assert(remote.data.operation.result);
  const result = JSON.parse(artifacts.read(remote.data.operation.result.hash).toString('utf8'));
  assert.equal(result.status, 'open');
  assert.equal(result.source.headSha, base);
  assert.equal((await operations.execute(read)).outcome, 'already-applied');
  const jobRead = command('ReadGitHub', {
    taskId: task.id,
    request: {
      kind: 'job-log',
      repository: { host: 'github.com', owner: 'example', name: 'project' },
      headSha: base,
      runId: '77',
      attempt: 2,
      jobId: '88',
    },
  });
  const jobRemote = await operations.execute(jobRead);
  assert.equal(jobRemote.outcome, 'applied', JSON.stringify(jobRemote));
  assert(jobRemote.data?.kind === 'project-operation');
  assert.equal(jobRemote.data.operation.state, 'succeeded');
  assert(jobRemote.data.operation.stdout);
  const jobDefinition = JSON.parse(
    artifacts.read(jobRemote.data.operation.definition.hash).toString('utf8'),
  );
  assert.deepEqual(jobDefinition.argv.content, [
    'api',
    '--method',
    'GET',
    '--hostname',
    'github.com',
    '--header',
    'Accept: application/vnd.github+json',
    '--header',
    'X-GitHub-Api-Version: 2022-11-28',
    '--allow-escape-sequences',
    '/repos/example/project/actions/jobs/88/logs',
  ]);
  const retainedLog = Buffer.from([
    27, 91, 51, 49, 109, 102, 97, 105, 108, 101, 100, 27, 91, 48, 109, 10,
  ]);
  assert(artifacts.read(jobRemote.data.operation.stdout.hash).equals(retainedLog));
  assert.equal(
    jobRemote.data.operation.stdout.hash,
    createHash('sha256').update(retainedLog).digest('hex'),
  );
  assert.deepEqual(await artifacts.verify(jobRemote.data.operation.stdout.hash), {
    hash: jobRemote.data.operation.stdout.hash,
    bytes: retainedLog.length,
  });
  const retainedRange = await artifacts.readRange(jobRemote.data.operation.stdout.hash, {
    offset: 0,
    limit: 8,
  });
  assert(retainedRange.bytes.equals(retainedLog.subarray(0, 8)));
  assert.equal(retainedRange.totalBytes, retainedLog.length);
  assert.equal(retainedRange.eof, false);
  const publishJson = artifacts.publish.bind(artifacts);
  let failResult = true;
  artifacts.publish = (bytes) => {
    const value = JSON.parse(bytes.toString('utf8'));
    if (failResult && value.state === 'complete') {
      failResult = false;
      throw Error('injected-result-publication-failure');
    }
    return publishJson(bytes);
  };
  const failedOutput = await operations.execute(command('ReadGitHub', read.payload));
  assert.equal(failedOutput.reason, 'operation-output-failed');
  assert(failedOutput.data?.kind === 'project-operation');
  assert.equal(
    failedOutput.data.operation.state,
    'failed',
    'Closed ownership does not become unknown after result storage failure.',
  );
  artifacts.publish = publishJson;
  assert.equal(operations.close(), undefined, 'Idle close stays synchronous.');
  store.close();
  store = new Store(join(home, 'state.sqlite'));
  store.applyMigrations(migrations);
  operations = new TaskOperations({
    store,
    artifacts,
    home,
    now: () => new Date().toISOString(),
    id,
    event: () => {},
  });
  operations.recover();
  assert.equal((await operations.execute(read)).outcome, 'already-applied');
});

test('a GitHub read binds to the thread accepted commit as well as the checkout head', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ck-github-accepted-')));
  const repo = join(home, 'repository');
  mkdirSync(repo);
  git(repo, ['init', '--quiet']);
  writeFileSync(join(repo, 'source.txt'), 'one\n');
  git(repo, ['add', '.']);
  const commit = (message: string) => {
    git(repo, [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      message,
    ]);
    return git(repo, ['rev-parse', 'HEAD']).toString().trim();
  };
  const accepted = commit('accepted');
  git(repo, ['branch', 'crewkite/accepted']);
  const head = commit('checkout head');
  git(repo, ['remote', 'add', 'origin', 'https://github.com/example/project.git']);
  const previousPath = process.env.PATH;
  let sequence = 0;
  const id = (prefix: string) => `${prefix}_${String(++sequence).padStart(26, '0')}`;
  const store = new Store(join(home, 'state.sqlite'));
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  const task: Task = {
    id: id('tsk'),
    projectId: id('prj'),
    title: 'Accepted commit read',
    outcome: 'Read CI',
    criteria: ['Bound to the accepted commit'],
    state: 'draft',
    revision: 0,
    runId: null,
    waitingReason: null,
    next: null,
  };
  store.transaction(() => {
    store.put('project', task.projectId, 0, { id: task.projectId, name: 'Fixture', revision: 0 });
    store.put('task', task.id, 0, task);
    store.db
      .prepare('INSERT INTO project_paths(project_id,path) VALUES (?,?)')
      .run(task.projectId, repo);
    store.db.prepare('INSERT INTO chat_threads(task_id,body) VALUES (?,?)').run(
      task.id,
      JSON.stringify({
        taskId: task.id,
        scratchReady: true,
        base: head,
        selection: null,
        lastAcceptance: { branch: 'crewkite/accepted', at: 'now', fileCount: 1, commit: accepted },
      }),
    );
  });
  const operations = new TaskOperations({
    store,
    artifacts: new ArtifactFiles(join(home, 'artifacts')),
    home,
    now: () => new Date().toISOString(),
    id,
    event: () => {},
  });
  t.after(async () => {
    await operations.close();
    store.close();
    process.env.PATH = previousPath;
    rmSync(home, { recursive: true, force: true });
  });
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeProgram(
    join(bin, programName('gh')),
    `#!${realpathSync(process.execPath)}
console.log(JSON.stringify({number:1,head:{sha:'${accepted}'},state:'open',draft:false,html_url:'https://github.com/example/project/pull/1'}));
`,
    0o700,
  );
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
  const read = (headSha: string) =>
    operations.execute(
      CommandSchema.parse({
        protocol: 1,
        key: id('cmd'),
        actor: { id: 'fixture', kind: 'cli' },
        expectedRevision: 0,
        command: 'ReadGitHub',
        payload: {
          taskId: task.id,
          request: {
            kind: 'pull-request',
            repository: { host: 'github.com', owner: 'example', name: 'project' },
            headSha,
            pullRequest: '1',
          },
        },
      }) as TaskOperationCommand,
    );
  assert.equal((await read(accepted)).outcome, 'applied');
  const refused = await read('3'.repeat(40));
  assert.equal(refused.outcome, 'blocked');
  assert.match(refused.next ?? '', /accepted chat commit/);
});
