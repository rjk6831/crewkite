import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnProcess, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { encodeFrame, FrameDecoder, ProtocolError } from '@crewkite/client';
import { connectController, createCommandKey, readControllerEndpoint } from '@crewkite/client/node';
import {
  type Approval,
  type Artifact,
  ArtifactSchema,
  type Attempt,
  AttemptSchema,
  type Candidate,
  type CheckEvent,
  type CheckResult,
  type CommandResult,
  CommandSchema,
  canonicalJson,
  GoogleAcpProfileSchema,
  MAX_FRAME_BYTES,
  type Observation,
  type Run,
  RunSchema,
  type Task,
  TaskSchema,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { CREWKITE_VERSION } from '@crewkite/contracts/version';
import { createTestClock, createTestIds } from '@crewkite/testkit';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { writeChallengeSolution } from '@crewkite/testkit/repository';
import { fakeWorkerPath } from '@crewkite/testkit/worker';
import { ArtifactFiles } from '../artifacts/index.ts';
import { Controller, type ControllerOptions } from '../commands/controller.ts';
import {
  CandidateEvidence,
  completedCheckDefinitionMatches,
  type NodeCheckDefinition,
} from '../evidence/index.ts';
import {
  journeyTitle,
  ToolchainDefinitionSchema,
  toolchainDefinitionHash,
  verificationStages,
} from '../evidence/toolchain-definition.ts';
import { type VerificationExecution, verificationCommand } from '../evidence/toolchain-verify.ts';
import {
  checkOwner,
  enrollCheckRoot,
  qualifiedWorkerExit,
  readCheckRoots,
  spawnCheckChild as spawn,
} from '../host/check-ownership.ts';
import { planFormatting } from '../host/format.ts';
import { signalGroup } from '../host/process-group.ts';
import { committedFiles, git, materialize, readFiles } from '../host/source.ts';
import {
  checkRootQuiescent,
  closedBefore,
  closedWithin,
  groupAbsent,
  OwnedCommand,
} from '../host/worker.ts';
import { replacementFixture as nativeSubscriptionFixture } from '../providers/anthropic/replacement-fixture.ts';
import { type AcpSetupProof, acpClientPin } from '../providers/google/acp/profile.ts';
import {
  type NativeProfileResolution,
  unavailableNativeProfile,
} from '../providers/openai/profile.ts';
import { fixture, fixtureModel } from '../providers/openai/replacement-fixture.ts';
import { serve as serveController } from '../server/index.ts';
import { fixtureClientHash, nativeWait, setup } from './controller-fixture.ts';

import {
  acceptsNativeCandidate,
  acceptsTransferredCandidate,
  commitFormatting,
  crashBeforeSettlement,
  installedBiome,
  linuxOwnershipUnqualified,
  localControllerFixture,
  macosToolchainOnly,
  nativeCandidate,
  patient,
  quickRoles,
  runtimeOwnedByAnotherUser,
  tabConfiguration,
  taskRevision,
} from './controller-test-support.ts';

test('an idempotent retry returns the receipt without creating another task', async (t) => {
  const { controller, draft } = await setup(t);
  const first = await controller.execute(draft, 'local-owner');
  const retry = await controller.execute(draft, 'local-owner');
  assert.equal(first.outcome, 'applied');
  assert.equal(retry.outcome, 'already-applied');
  assert.deepEqual(retry.entity, first.entity);
  assert.equal(controller.snapshot().tasks.length, 1);
  assert.equal(
    controller.store.eventsAfter('0').filter((event) => event.type === 'task.created').length,
    1,
  );
});

test('project validation refusals settle their exact receipt, and a new project is announced once', async (t) => {
  const { controller, command, directory, source } = await setup(t);
  const plain = join(directory, 'plain-folder');
  const longName = join(directory, 'p'.repeat(201));
  const valid = join(directory, 'another-project');
  const nested = join(source.directory, 'nested-folder');
  for (const path of [plain, longName, valid, nested]) mkdirSync(path);
  // Git on Windows makes no repository at a path this long, so there the folder is a plain one.
  const windows = process.platform === 'win32';
  for (const path of windows ? [valid] : [longName, valid]) git(path, ['init', '--quiet']);
  const before = controller.snapshot();
  for (const [path, reason] of [
    [join(directory, 'missing'), 'project-folder-unavailable'],
    [plain, 'project-folder-unavailable'],
    [nested, 'project-folder-unavailable'],
    [longName, windows ? 'project-folder-unavailable' : 'project-folder-name-invalid'],
  ]) {
    const request = command('RegisterProject', { path }, 0);
    const result = await controller.execute(request, 'local-owner');
    assert.equal(result.outcome, 'blocked');
    assert.equal(result.reason, reason);
    assert(result.next);
    assert.deepEqual(controller.store.receipt(request.key)?.result, result);
    assert.deepEqual(await controller.execute(request, 'local-owner'), result);
    const changed = { ...request, payload: { path: valid } };
    assert.equal(
      (await controller.execute(changed, 'local-owner')).reason,
      'idempotency-key-reused',
    );
    assert.equal(controller.snapshot().projects.length, before.projects.length);
    assert.equal(controller.store.cursor(), before.cursor);
  }
  const validRequest = command('RegisterProject', { path: valid }, 0);
  const result = await controller.execute(validRequest, 'local-owner');
  assert.equal(result.outcome, 'applied');
  const committedRetry = await controller.execute(validRequest, 'local-owner');
  assert.equal(committedRetry.outcome, 'already-applied');
  assert.deepEqual(committedRetry.entity, result.entity);
  assert.equal(controller.snapshot().projects.length, before.projects.length + 1);
  // Every client hears a new project once, whoever added it, so an open window lists it at once.
  const registered = controller.store
    .eventsAfter(before.cursor)
    .filter((event) => event.type === 'project.registered');
  assert.deepEqual(
    registered.map((event) => [event.taskId, event.payload]),
    [[null, result.entity]],
  );
});

test('task snapshots retain related evidence within the unchanged frame bound', async (t) => {
  const socketRoot = mkdtempSync(
    join(realpathSync(checkOwner()?.stateRoot ?? tmpdir()), 'ck-snap-'),
  );
  const { controller, command, draft, fixtures, clock, id } = await setup(t, {
    home: join(socketRoot, 'home'),
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    openAiUsageClient: () => unavailableNativeProfile(),
  });
  t.after(() => rmSync(socketRoot, { recursive: true, force: true }));
  const unrelatedArtifactId = id('art');
  const selected = TaskSchema.parse(
    (
      await controller.execute(
        {
          ...draft,
          payload: {
            ...(draft.payload as object),
            criteria: [...fixtures.task.criteria, unrelatedArtifactId],
          },
        },
        'local-owner',
      )
    ).entity,
  );
  const unrelated = TaskSchema.parse(
    (
      await controller.execute(
        command(
          'CreateTask',
          {
            projectId: selected.projectId,
            title: 'Unrelated task',
            outcome: 'Keep history',
            criteria: ['Retain history'],
          },
          0,
        ),
        'local-owner',
      )
    ).entity,
  );
  const records = [];
  for (const task of [selected, unrelated]) {
    const run = RunSchema.parse(
      (
        await controller.execute(
          command(
            'PrepareRun',
            {
              taskId: task.id,
              policy: { ...fixtures.policy, quality: 'quick', methods: [], effects: [] },
              roles: quickRoles(fixtures),
            },
            task.revision,
          ),
          'local-owner',
        )
      ).entity,
    );
    const attempt: Attempt = {
      id: id('att'),
      runId: run.id,
      routeId: run.roles[0].routeId,
      generation: 0,
      state: 'stopped',
      revision: 0,
    };
    const artifact: Artifact = {
      id: id('art'),
      hash: 'a'.repeat(64),
      bytes: 0,
      mediaType: 'application/json',
    };
    const log: Artifact = { ...artifact, id: id('art'), hash: 'b'.repeat(64) };
    const candidate: Candidate = {
      id: id('cnd'),
      taskId: task.id,
      hash: 'c'.repeat(64),
      artifactId: artifact.id,
      revision: 0,
    };
    const check: CheckResult = {
      candidateId: candidate.id,
      candidateHash: candidate.hash,
      definitionHash: 'd'.repeat(64),
      evaluator: 'fixture',
      passed: true,
      artifactId: log.id,
    };
    const approval: Approval = {
      approvalId: id('apr'),
      taskId: task.id,
      attemptId: attempt.id,
      generation: 0,
      action: 'accept-candidate',
      target: 'refs/heads/feat/checked',
      revision: 0,
      requester: 'controller',
      consequence: 'Accept the checked candidate.',
      status: 'pending',
    };
    const job = {
      taskId: task.id,
      runId: run.id,
      attemptId: attempt.id,
      generation: 0,
      routeId: attempt.routeId,
      candidateId: candidate.id,
      candidateHash: candidate.hash,
      methodId: 'keep-it-simple',
      cycle: 1,
      limitMinutes: 1,
      scripted: true,
    };
    controller.store.transaction(() => {
      controller.store.put('attempt', attempt.id, 0, attempt);
      controller.store.put('artifact', artifact.id, 0, artifact);
      controller.store.put('artifact', log.id, 0, log);
      controller.store.put('candidate', candidate.id, 0, candidate);
      controller.store.put('approval', approval.approvalId, 0, approval);
      controller.store.db
        .prepare('INSERT INTO evidence VALUES (?,?,?,?,?,?)')
        .run(
          candidate.id,
          'check',
          candidate.hash,
          check.definitionHash,
          check.evaluator,
          canonicalJson(check),
        );
      controller.store.db
        .prepare('INSERT INTO review_jobs VALUES (?,?,?)')
        .run(attempt.id, candidate.id, canonicalJson(job));
    });
    records.push({ task, run, attempt, candidate, check, approval, job, artifact, log });
  }
  controller.store.transaction(() => {
    for (let index = 0; index < 5000; index++) {
      const artifact: Artifact = {
        id: index === 0 ? unrelatedArtifactId : id('art'),
        hash: 'a'.repeat(64),
        bytes: 0,
        mediaType: 'x'.repeat(180),
      };
      controller.store.put('artifact', artifact.id, 0, artifact);
    }
  });
  const before = controller.snapshot();
  assert.equal(MAX_FRAME_BYTES, 1048576);
  const globalMessage = {
    type: 'result' as const,
    key: id('cmd'),
    result: { outcome: 'applied' as const, data: { kind: 'snapshot' as const, snapshot: before } },
  };
  assert(Buffer.byteLength(JSON.stringify(globalMessage)) > MAX_FRAME_BYTES);
  assert.throws(() => encodeFrame(globalMessage), ProtocolError);
  const cursor = controller.store.cursor();
  const receipts = controller.store.db.prepare('SELECT COUNT(*) AS n FROM receipts').get()?.n;
  const header = controller.workspaceState();
  assert.equal('tasks' in header, false);
  assert(header.localHardware);
  assert.equal(header.localHardware.sampledAt, clock.now());
  assert.deepEqual(Object.keys(header.localHardware).sort(), [
    'architecture',
    'availableMemoryBytes',
    'cpuModel',
    'logicalCores',
    'platform',
    'sampledAt',
    'totalMemoryBytes',
  ]);
  assert(
    header.localHardware.logicalCores === null ||
      (header.localHardware.logicalCores >= 1 && header.localHardware.logicalCores <= 4096),
  );
  assert(
    header.localHardware.availableMemoryBytes === null ||
      (header.localHardware.totalMemoryBytes !== null &&
        header.localHardware.availableMemoryBytes <= header.localHardware.totalMemoryBytes),
  );
  // Scoped reads must not materialize unrelated entity collections.
  const list = controller.store.list.bind(controller.store);
  controller.store.list = (kind) => {
    if (['task', 'project', 'run', 'attempt', 'candidate', 'approval', 'artifact'].includes(kind))
      throw Error(`Unbounded scoped collection: ${kind}`);
    return list(kind);
  };
  const server = await serveController(controller);
  const client = await connectController({
    ...readControllerEndpoint(controller.home),
    actor: { id: 'scoped-read', kind: 'cli' },
  });
  try {
    const workspace = await client.workspaceState();
    assert(workspace.localHardware);
    const { availableMemoryBytes: headerAvailableMemory, ...headerHardware } = header.localHardware;
    const { availableMemoryBytes: workspaceAvailableMemory, ...workspaceHardware } =
      workspace.localHardware;
    assert.deepEqual(workspaceHardware, headerHardware);
    assert(
      workspaceAvailableMemory === null ||
        (workspace.localHardware.totalMemoryBytes !== null &&
          workspaceAvailableMemory <= workspace.localHardware.totalMemoryBytes),
    );
    assert(headerAvailableMemory === null || headerAvailableMemory >= 0);
    assert.deepEqual(workspace.nativeConnections, header.nativeConnections);
    assert.equal(workspace.nativeConnections[0]?.state, 'unchecked');
    assert.deepEqual(workspace.googleAcpInstall, header.googleAcpInstall);
    assert.equal(workspace.googleAcpInstall?.state, 'idle');
    assert.deepEqual(
      workspace.usageReaders.map((reader) => reader.id),
      ['google-usage-v1', 'openai-usage-v1', 'anthropic-usage-v1'],
    );
    const projectStatus = await client.projectPage({
      stamp: workspace.stamp,
      projectId: selected.projectId,
    });
    assert.equal(projectStatus.projects[0].taskCount, 2);
    const taskStatus = await client.taskPage({ stamp: workspace.stamp, taskId: selected.id });
    assert.deepEqual(
      taskStatus.tasks.map((task) => task.id),
      [selected.id],
    );
    assert.equal(taskStatus.complete, true);
    for (const scope of [{ taskId: selected.id }, { approvalId: records[0].approval.approvalId }]) {
      const snapshot = await client.snapshot(scope);
      assert.deepEqual(
        snapshot.tasks.map((task) => task.id),
        [selected.id],
      );
      assert.deepEqual(snapshot.runs, [records[0].run]);
      assert.deepEqual(snapshot.attempts, [records[0].attempt]);
      assert.deepEqual(snapshot.candidates, [records[0].candidate]);
      assert.deepEqual(snapshot.evidence, [records[0].check]);
      assert.deepEqual(snapshot.approvals, [records[0].approval]);
      assert.deepEqual(snapshot.reviewJobs, [records[0].job]);
      assert.deepEqual(
        new Set(snapshot.artifacts.map((artifact) => artifact.id)),
        new Set([records[0].artifact.id, records[0].log.id]),
      );
      assert.deepEqual(snapshot.nativeConnections, workspace.nativeConnections);
      assert.deepEqual(snapshot.googleAcpInstall, workspace.googleAcpInstall);
      assert.deepEqual(snapshot.usageReaders, workspace.usageReaders);
      assert.deepEqual(snapshot.routes, before.routes);
      assert.deepEqual(snapshot.usage, before.usage);
      const message = {
        ...globalMessage,
        result: { ...globalMessage.result, data: { kind: 'snapshot' as const, snapshot } },
      };
      const frame = encodeFrame(message);
      assert(frame.byteLength <= MAX_FRAME_BYTES + 4);
      assert.deepEqual(new FrameDecoder().push(frame), [message]);
    }
    for (const scope of [{ taskId: id('tsk') }, { approvalId: id('apr') }]) {
      const snapshot = await client.snapshot(scope);
      for (const values of [
        snapshot.tasks,
        snapshot.runs,
        snapshot.attempts,
        snapshot.candidates,
        snapshot.approvals,
        snapshot.artifacts,
        snapshot.evidence,
        snapshot.reviewJobs,
      ])
        assert.equal(values?.length, 0);
    }
    assert.equal(
      CommandSchema.safeParse(
        command('GetSnapshot', { taskId: selected.id, approvalId: records[0].approval.approvalId }),
      ).success,
      false,
    );
    assert.equal(
      CommandSchema.safeParse(command('GetSnapshot', { taskId: selected.id, extra: true })).success,
      false,
    );
    controller.store.list = list;
    assert.deepEqual(controller.snapshot(), before);
    assert.equal(controller.store.cursor(), cursor);
    assert.equal(
      controller.store.db.prepare('SELECT COUNT(*) AS n FROM receipts').get()?.n,
      receipts,
    );
  } finally {
    client.close();
    await server.close();
  }
});

test('held metadata leaves stop replies reachable on the same authenticated socket', async (t) => {
  const socketRoot = mkdtempSync(
    join(realpathSync(checkOwner()?.stateRoot ?? tmpdir()), 'ck-meta-'),
  );
  const { controller, command, draft, fixtures } = await setup(t, {
    home: join(socketRoot, 'home'),
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
  });
  t.after(() => rmSync(socketRoot, { recursive: true, force: true }));
  for (const [kind, payload] of [
    ['GetArtifactRange', { artifactId: 'art_01ARZ3NDEKTSV4RRFFQ69G5FAV', offset: 0, limit: 65536 }],
    ['GetTaskActivityPage', { taskId: 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FAV', limit: 100 }],
    ['ObserveUsage', { family: 'google' }],
    ['RefreshAnthropicUsage', {}],
    ['StopAnthropicUsage', { operationId: createCommandKey() }],
    ['CheckNativeConnection', { family: 'anthropic', consent: 'explicit' }],
    ['InstallGoogleAcp', { profileId: 'google-acp-v1', consent: 'explicit' }],
    ['StopGoogleAcpInstall', { profileId: 'google-acp-v1', operationId: createCommandKey() }],
    ['InitializeGoogleAcp', { profileId: 'google-acp-v1', consent: 'explicit' }],
    [
      'AuthenticateGoogleAcp',
      {
        profileId: 'google-acp-v1',
        proofId: 'art_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        method: 'oauth-personal',
        consent: 'explicit',
      },
    ],
    [
      'DiscoverGoogleAcp',
      {
        profileId: 'google-acp-v1',
        proofId: 'art_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        consent: 'explicit',
      },
    ],
    ['StopGoogleAcpSetup', { profileId: 'google-acp-v1', operationId: createCommandKey() }],
  ] as const) {
    const task = TaskSchema.parse(
      (await controller.execute(command('CreateTask', draft.payload, 0), 'local-owner')).entity,
    );
    const run = RunSchema.parse(
      (
        await controller.execute(
          command(
            'PrepareRun',
            {
              taskId: task.id,
              policy: { ...fixtures.policy, quality: 'quick', methods: [], effects: [] },
              roles: quickRoles(fixtures),
            },
            task.revision,
          ),
          'local-owner',
        )
      ).entity,
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute = controller.execute.bind(controller);
    controller.execute = async (input, principal) => {
      const parsed = CommandSchema.parse(input);
      if (parsed.command === kind) {
        entered.resolve();
        await release.promise;
        return { outcome: 'blocked', reason: 'fixture-metadata-unavailable' };
      }
      return execute(input, principal);
    };
    const server = await serveController(controller);
    const client = await connectController({
      ...readControllerEndpoint(controller.home),
      actor: { id: 'terminal', kind: 'cli' },
    });
    try {
      const metadata = client.command(
        CommandSchema.parse(
          command(
            kind,
            payload,
            kind === 'GetArtifactRange' || kind === 'GetTaskActivityPage' ? undefined : 0,
          ),
        ),
      );
      await entered.promise;
      const current = controller.store.get<Task>('task', task.id);
      assert(current);
      const stopped = await Promise.race([
        client.command(
          CommandSchema.parse(
            command('StopRun', { taskId: task.id, runId: run.id }, current.revision),
          ),
        ),
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(() => reject(Error('Stop waited for metadata release.')), 2000);
          timer.unref();
          t.after(() => clearTimeout(timer));
        }),
      ]);
      assert.equal(stopped.outcome, 'applied');
      assert.equal(controller.store.get<Task>('task', task.id)?.state, 'stopped');
      release.resolve();
      assert.equal((await metadata).reason, 'fixture-metadata-unavailable');
    } finally {
      release.resolve();
      client.close();
      await server.close();
      controller.execute = execute;
    }
  }
});

test('reusing a command key with changed content cannot change its result', async (t) => {
  const { controller, draft } = await setup(t);
  const first = await controller.execute(draft, 'local-owner');
  const changed = {
    ...draft,
    payload: { ...(draft.payload as object), title: 'Changed criteria' },
  };
  assert.equal((await controller.execute(changed, 'local-owner')).reason, 'idempotency-key-reused');
  assert.deepEqual(controller.snapshot().tasks, [first.entity]);
});

test('repository verification launches with its sealed ten-minute check window', async (t) => {
  const { controller, command, draft, fixtures, directory, id } = await setup(t);
  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const policy = {
    ...fixtures.policy,
    quality: 'quick' as const,
    methods: [],
    limits: { ...fixtures.policy.limits, minutes: 12 },
    effects: fixtures.policy.effects.map((grant) => ({ ...grant, taskId: task.id })),
  };
  const prepared = await controller.execute(
    command('PrepareRun', { taskId: task.id, policy, roles: quickRoles(fixtures) }, 0),
    'local-owner',
  );
  assert.equal(prepared.outcome, 'applied', JSON.stringify(prepared));
  const run = RunSchema.parse(prepared.entity);
  const attempt = AttemptSchema.parse({
    id: id('att'),
    runId: run.id,
    routeId: fixtures.snapshot.routes[0].id,
    generation: 0,
    state: 'intent',
    revision: 0,
  });
  const admit = Reflect.get(controller, 'admitJob') as (
    value: Run,
    admitted: Attempt,
    path: string,
    maximumMinutes: number,
  ) => number;
  const calls: unknown[][] = [];
  const sentinel = Error('verification admission observed');
  Reflect.set(controller, 'admitJob', (...input: unknown[]) => {
    calls.push(input);
    throw sentinel;
  });
  const startVerification = Reflect.get(controller, 'startVerification') as (
    artifact: Artifact,
    plan: unknown,
    effects: (() => void)[],
  ) => CommandResult;
  const preparation = ArtifactSchema.parse({
    id: id('art'),
    hash: 'a'.repeat(64),
    bytes: 1,
    mediaType: 'application/vnd.crewkite.evaluation+json',
  });
  const plan = {
    run,
    candidate: { id: id('cnd'), hash: 'b'.repeat(64) },
    definition: {
      recipeId: 'crewkite-verify-v1',
      definitionHash: 'c'.repeat(64),
      entrypoints: { electron: 'node_modules/electron/index.js' },
    },
    verification: {},
    maximumCheckMinutes: 10,
  };
  assert.throws(
    () =>
      controller.store.transaction(() =>
        Reflect.apply(startVerification, controller, [preparation, plan, []]),
      ),
    sentinel,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], run);
  assert.equal((calls[0][1] as Attempt).runId, run.id);
  assert.equal(calls[0][2], join(controller.home, 'verification', (calls[0][1] as Attempt).id));
  assert.equal(calls[0][3], plan.maximumCheckMinutes);
  Reflect.set(controller, 'admitJob', admit);
  const minutes = controller.store.transaction(() =>
    Reflect.apply(admit, controller, [run, attempt, join(directory, 'verification-fixture'), 10]),
  );
  assert.equal(minutes, 10);
  assert.equal(
    controller.store.db
      .prepare(
        "SELECT minutes FROM reservations WHERE attempt_id=? AND window_id='local-execution'",
      )
      .get(attempt.id)?.minutes,
    10,
  );
  const deadline = Reflect.get(controller, 'jobDeadline') as (
    attemptId: string,
    maximumMinutes: number,
  ) => number;
  assert.equal(Reflect.apply(deadline, controller, [attempt.id, minutes]), 600_000);
});

test('a stale task revision leaves the current task and event cursor intact', async (t) => {
  const { controller, command, draft } = await setup(t);
  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const amend = {
    taskId: task.id,
    title: task.title,
    outcome: 'A bounded amendment.',
    criteria: task.criteria,
  };
  const updated = await controller.execute(command('AmendTask', amend, 0), 'local-owner');
  const cursor = controller.snapshot().cursor;
  const stale = await controller.execute(
    command('AmendTask', { ...amend, outcome: 'Stale amendment.' }, 0),
    'local-owner',
  );
  assert.equal(stale.outcome, 'stale-revision');
  assert.deepEqual(stale.entity, updated.entity);
  assert.equal(controller.snapshot().cursor, cursor);
  const receipts = controller.store.db
    .prepare('SELECT COUNT(*) AS count FROM receipts')
    .get()?.count;
  await controller.execute(command('GetSnapshot', {}), 'local-owner');
  await controller.execute(command('GetUsage', {}), 'local-owner');
  assert.deepEqual(await controller.execute(command('GetHealth', {}), 'local-owner'), {
    outcome: 'applied',
    data: { kind: 'health', status: 'ready', version: CREWKITE_VERSION, blockers: [] },
  });
  assert.equal(
    controller.store.db.prepare('SELECT COUNT(*) AS count FROM receipts').get()?.count,
    receipts,
  );
  assert.equal(
    (await controller.execute(command('GetSnapshot', {}), 'untrusted')).outcome,
    'denied',
  );
  assert.deepEqual(await controller.execute(command('GetHealth', {}), 'untrusted'), {
    outcome: 'denied',
    reason: 'unauthenticated-actor',
    next: 'Connect through the private authenticated socket.',
  });
  await controller.close();
  assert.deepEqual(await controller.execute(command('GetHealth', {}), 'local-owner'), {
    outcome: 'blocked',
    reason: 'controller-closing',
  });
});

test('a prepared draft is editable only before it has pending work', async (t) => {
  const { controller, command, draft, fixtures } = await setup(t);
  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const amend = {
    taskId: task.id,
    title: task.title,
    outcome: 'Revised before launch.',
    criteria: task.criteria,
  };
  const policy = { ...fixtures.policy, quality: 'quick', methods: [], effects: [] };
  const roles = quickRoles(fixtures);
  const prepare = () =>
    command(
      'PrepareRun',
      { taskId: task.id, policy, roles },
      controller.snapshot().tasks[0].revision,
    );
  const first = RunSchema.parse((await controller.execute(prepare(), 'local-owner')).entity);
  const second = RunSchema.parse((await controller.execute(prepare(), 'local-owner')).entity);
  assert.notEqual(first.id, second.id);
  assert.ok(controller.snapshot().runs.some((run) => run.id === first.id));
  assert.equal(controller.store.intents().length, 0);
  const edited = await controller.execute(
    command('AmendTask', amend, controller.snapshot().tasks[0].revision),
    'local-owner',
  );
  assert.equal(TaskSchema.parse(edited.entity).runId, null);
  assert.equal(TaskSchema.parse(edited.entity).next, 'Prepare the run.');
  const prepared = RunSchema.parse((await controller.execute(prepare(), 'local-owner')).entity);
  const attemptId = `att_${'0'.repeat(25)}1`;
  controller.store.transaction(() =>
    controller.store.put('attempt', attemptId, 0, {
      id: attemptId,
      runId: prepared.id,
      routeId: roles[0].routeId,
      generation: 0,
      state: 'intent',
      revision: 0,
    }),
  );
  for (const action of [
    prepare(),
    command('AmendTask', amend, controller.snapshot().tasks[0].revision),
  ])
    assert.equal((await controller.execute(action, 'local-owner')).reason, 'prepared-run-started');
  const approvalId = `apr_${'0'.repeat(25)}1`;
  controller.store.transaction(() => {
    controller.store.put('approval', approvalId, 0, {
      approvalId,
      taskId: task.id,
      attemptId,
      generation: 0,
      action: 'write-scratch',
      target: 'demo-shop',
      revision: 0,
      requester: 'Controller',
      consequence: 'One scratch allocation.',
      status: 'approved',
    });
    controller.store.db
      .prepare(
        "INSERT INTO pending_effects(approval_id,task_id,attempt_id,task_revision,effect_hash,request,state) VALUES (?,?,?,?,?,?,'approved')",
      )
      .run(
        approvalId,
        task.id,
        attemptId,
        controller.snapshot().tasks[0].revision,
        'a'.repeat(64),
        '{}',
      );
  });
  for (const action of [
    prepare(),
    command('AmendTask', amend, controller.snapshot().tasks[0].revision),
  ])
    assert.equal(
      (await controller.execute(action, 'local-owner')).reason,
      'draft-has-pending-work',
    );
  assert.equal(controller.store.intents().length, 0);
  assert.equal(controller.snapshot().tasks[0].runId, prepared.id);
});

test('new preparations enforce review floors and require eligible method roles', async (t) => {
  const { controller, command, draft, fixtures } = await setup(t);
  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const roles = [
    ...fixtures.roles,
    {
      role: 'reviewer',
      routeId: fixtures.snapshot.routes[0].id,
      pinned: true,
      approvedFallbacks: [],
    },
  ];
  for (const [quality, expected] of [
    ['quick', ['keep-it-simple']],
    ['standard', ['keep-it-simple', 'second-opinion']],
    ['thorough', ['keep-it-simple', 'second-opinion', 'challenge-assumptions']],
  ] as const) {
    const result = await controller.execute(
      command(
        'PrepareRun',
        {
          taskId: task.id,
          roles,
          policy: {
            ...fixtures.policy,
            quality,
            methods: [],
            effects: [],
            limits: { attempts: 5, minutes: 30, concurrency: 1 },
          },
        },
        controller.snapshot().tasks[0].revision,
      ),
      'local-owner',
    );
    const run = RunSchema.parse(result.entity);
    assert.deepEqual(
      run.policy.policy.methods?.map((method) => method.id),
      expected,
    );
    const reordered = await controller.execute(
      command(
        'PrepareRun',
        {
          taskId: task.id,
          roles,
          policy: {
            ...run.policy.policy,
            methods: [...(run.policy.policy.methods ?? [])].reverse(),
          },
        },
        controller.snapshot().tasks[0].revision,
      ),
      'local-owner',
    );
    assert.equal(RunSchema.parse(reordered.entity).policy.hash, run.policy.hash);
  }
  for (const [id, reason] of [
    ['second-opinion', 'review-role-ineligible'],
    ['round-robin', 'review-panel-unavailable'],
  ]) {
    const result = await controller.execute(
      command(
        'PrepareRun',
        {
          taskId: task.id,
          roles: quickRoles(fixtures),
          policy: {
            ...fixtures.policy,
            quality: 'quick',
            methods: [{ id, cycles: 1, reviewerRole: 'advisor' }],
          },
        },
        controller.snapshot().tasks[0].revision,
      ),
      'local-owner',
    );
    assert.equal(result.reason, reason);
  }
  const missing = await controller.execute(
    command(
      'PrepareRun',
      {
        taskId: task.id,
        roles: quickRoles(fixtures),
        policy: { ...fixtures.policy, quality: 'standard' },
      },
      controller.snapshot().tasks[0].revision,
    ),
    'local-owner',
  );
  assert.equal(missing.reason, 'review-role-missing');
  assert.equal(controller.store.intents().length, 0);
});

test('a committed launch intent survives restart without another launch', async (t) => {
  let launches = 0;
  const { controller, command, draft, fixtures, directory, clock, id, source } = await setup(t, {
    afterIntent: () => {
      launches++;
      throw new Error('Simulated crash after intent commit.');
    },
  });
  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const policy = {
    ...fixtures.policy,
    quality: 'quick',
    methods: [],
    effects: fixtures.policy.effects.map((grant) => ({ ...grant, taskId: task.id })),
  };
  const prepared = await controller.execute(
    command('PrepareRun', { taskId: task.id, policy, roles: quickRoles(fixtures) }, task.revision),
    'local-owner',
  );
  const run = RunSchema.parse(prepared.entity);
  const start = command('StartRun', { taskId: task.id, runId: run.id }, prepared.revision);
  await assert.rejects(controller.execute(start, 'local-owner'), /Simulated crash/);
  assert.equal(launches, 1);
  assert.equal(controller.store.intents().length, 1);
  assert.equal(controller.store.intents()[0].state, 'intent');
  assert.equal(controller.store.intents()[0].pid, null);
  assert.equal((await controller.execute(start, 'local-owner')).outcome, 'already-applied');
  assert.equal(launches, 1);
  assert.equal(controller.close(), undefined);
  const recovered = new Controller({
    home: join(directory, 'home'),
    now: clock.now,
    id,
    afterIntent: () => {
      launches++;
    },
  });
  assert.throws(
    () => new Controller({ home: join(directory, 'home'), now: clock.now, id }),
    /locked/,
  );
  const snapshot = recovered.snapshot();
  assert.equal(snapshot.tasks[0].state, 'unknown');
  assert.equal(recovered.store.intents()[0].state, 'outcome-unknown');
  assert.equal(
    (
      await recovered.execute(
        command('ResumeRun', { taskId: task.id, runId: run.id }, snapshot.tasks[0].revision),
        'local-owner',
      )
    ).reason,
    'writer-ownership-unknown',
  );
  assert.equal(launches, 1);
  materialize(
    join(directory, 'home', 'scratch', run.id),
    committedFiles(source.directory, run.source.base),
  );
  const owned = spawn(
    process.execPath,
    ['-e', "process.stdin.resume();process.stdout.write('ready\\n');"],
    { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: {} },
  );
  t.after(() => owned.stdin.end());
  await once(owned.stdout, 'data');
  const group = owned.pid;
  recovered.store.transaction(() =>
    recovered.store.db
      .prepare(
        "UPDATE launch_intents SET state='acknowledged',pid=?,process_group=? WHERE attempt_id=?",
      )
      .run(group as number, group as number, recovered.store.intents()[0].attempt_id),
  );
  recovered.close();
  const present = new Controller({ home: join(directory, 'home'), now: clock.now, id });
  assert.equal(present.snapshot().tasks[0].state, 'unknown');
  assert.equal(present.store.intents()[0].state, 'acknowledged');
  present.close();
  owned.stdin.end();
  await once(owned, 'exit');
  const absent = new Controller({
    home: join(directory, 'home'),
    now: clock.now,
    id,
    afterIntent: () => {
      launches++;
      throw new Error('Explicit resume reached admission.');
    },
  });
  assert.equal(absent.snapshot().tasks[0].state, 'interrupted');
  assert.equal(absent.store.intents()[0].finished_at, clock.now());
  const revision = absent.snapshot().tasks[0].revision;
  await assert.rejects(
    absent.execute(
      command('ResumeRun', { taskId: task.id, runId: run.id }, revision),
      'local-owner',
    ),
    /Explicit resume/,
  );
  assert.equal(launches, 2);
  absent.close();
  const phases = ['effective-features', 'metadata-preparation', 'app-server-task'] as const;
  for (const entry of [
    { sequence: 0, state: 'intent', unknown: true },
    { sequence: 1, state: 'intent', unknown: true },
    { sequence: 2, state: 'intent', unknown: true },
    { sequence: 2, state: 'owned-present', unknown: true },
    { sequence: 2, state: 'owned-absent', unknown: false },
    { sequence: 0, state: 'quiescent', unknown: false },
    { sequence: 1, state: 'quiescent', unknown: false },
    { sequence: 2, state: 'quiescent', unknown: false },
  ]) {
    let submissions = 0;
    const fixture = await setup(t, {
      afterIntent: () => {
        submissions++;
        throw new Error('Native fixture stopped after admission.');
      },
    });
    const task = TaskSchema.parse(
      (await fixture.controller.execute(fixture.draft, 'local-owner')).entity,
    );
    const prepared = await fixture.controller.execute(
      fixture.command(
        'PrepareRun',
        {
          taskId: task.id,
          policy: {
            ...fixture.fixtures.policy,
            quality: 'quick',
            methods: [],
            effects: fixture.fixtures.policy.effects.map((grant) => ({
              ...grant,
              taskId: task.id,
            })),
          },
          roles: quickRoles(fixture.fixtures),
        },
        task.revision,
      ),
      'local-owner',
    );
    const run = RunSchema.parse(prepared.entity);
    await assert.rejects(
      fixture.controller.execute(
        fixture.command('StartRun', { taskId: task.id, runId: run.id }, prepared.revision),
        'local-owner',
      ),
      /Native fixture stopped/,
    );
    const intent = fixture.controller.store.intents()[0];
    const nativeRoute = fixture.fixtures.snapshot.routes.find(
      (route) => route.id === intent.route_id,
    );
    assert(nativeRoute);
    fixture.controller.store.transaction(() =>
      fixture.controller.store.put('route', nativeRoute.id, 0, {
        ...nativeRoute,
        family: 'openai',
        fake: false,
        qualified: false,
      }),
    );

    const processes: Array<{ child: ReturnType<typeof spawn>; closed: Promise<void> }> = [];
    t.after(async () => {
      for (const process of processes) process.child.stdin?.end();
      await Promise.all(processes.map((process) => process.closed));
    });
    assert.throws(
      () =>
        fixture.controller.store.intendNativePhase(
          intent.attempt_id,
          0,
          phases[0],
          fixture.clock.now(),
        ),
      /require a transaction/,
    );
    for (let sequence = 0; sequence <= entry.sequence; sequence++) {
      fixture.controller.store.transaction(() => {
        assert.throws(
          () =>
            fixture.controller.store.intendNativePhase(
              intent.attempt_id,
              sequence + 1,
              phases[sequence],
              fixture.clock.now(),
            ),
          /preceding process/,
        );
        fixture.controller.store.intendNativePhase(
          intent.attempt_id,
          sequence,
          phases[sequence],
          fixture.clock.now(),
        );
      });
      if (sequence === entry.sequence && entry.state === 'intent') break;
      const child = spawn(
        process.execPath,
        ['-e', "process.stdin.resume();process.stdout.write('ready\\n');"],
        {
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {},
        },
      );
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      processes.push({ child, closed });
      await once(child.stdout, 'data');
      const group = child.pid as number;
      fixture.controller.store.transaction(() => {
        assert.throws(
          () => fixture.controller.store.ownNativePhase(intent.attempt_id, sequence, 0),
          /positive integer/,
        );
        fixture.controller.store.ownNativePhase(intent.attempt_id, sequence, group);
        assert.throws(
          () =>
            fixture.controller.store.intendNativePhase(
              intent.attempt_id,
              sequence + 1,
              phases[Math.min(2, sequence + 1)],
              fixture.clock.now(),
            ),
          /preceding process/,
        );
      });
      if (sequence === entry.sequence && entry.state === 'owned-present') break;
      child.stdin.end();
      await closed;
      if (sequence === entry.sequence && entry.state === 'owned-absent') break;
      fixture.controller.store.transaction(() => {
        assert.throws(
          () =>
            fixture.controller.store.finishNativePhase(
              intent.attempt_id,
              sequence,
              0,
              fixture.clock.now(),
            ),
          /ownership does not match/,
        );
        fixture.controller.store.finishNativePhase(
          intent.attempt_id,
          sequence,
          group,
          fixture.clock.now(),
        );
      });
    }
    fixture.controller.close();
    // The controller stays down for two hours before it recovers.
    fixture.clock.advance(7200000);
    const recovered = new Controller({
      home: join(fixture.directory, 'home'),
      now: fixture.clock.now,
      id: fixture.id,
      afterIntent: () => {
        submissions++;
      },
    });
    try {
      assert.equal(
        recovered.snapshot().tasks[0].state,
        entry.unknown ? 'unknown' : 'interrupted',
        `${entry.sequence}/${entry.state}`,
      );
      assert.equal(
        recovered.snapshot().candidates.length,
        0,
        'restart cannot apply or seal native output',
      );
      assert.equal(recovered.store.nativeProcesses(intent.attempt_id).length, entry.sequence + 1);
      assert.equal(
        recovered.store.db.prepare('SELECT COUNT(*) AS count FROM writer_leases').get()?.count,
        entry.unknown ? 1 : 0,
      );
      assert.equal(submissions, 1, 'restart cannot resubmit or advance a native phase');
      // The charge stops at the recorded closure. Without one it stops at the attempt limit
      // plus the cleanup reserve, and an unresolved intent stays open and charged in full.
      const charged = recovered.store.intents()[0].finished_at;
      if (entry.unknown) assert.equal(charged, null);
      else if (entry.state === 'quiescent')
        assert.equal(
          charged,
          recovered.store.nativeProcesses(intent.attempt_id).at(-1)?.quiescent_at,
        );
      else
        assert.equal(
          charged,
          new Date(Date.parse(intent.admitted_at as string) + 30 * 60000 + 60000).toISOString(),
        );
    } finally {
      recovered.close();
      for (const process of processes) process.child.stdin?.end();
      await Promise.all(processes.map((process) => process.closed));
    }
  }
});

test('a retained descendant blocks sealing and transfer after its leader exits', {
  skip: linuxOwnershipUnqualified,
}, async (t) => {
  for (const first of ['close', 'deadline', 'cancel'] as const) {
    const closed = Promise.withResolvers<void>();
    const boundary = Promise.withResolvers<void>();
    let observed: boolean | undefined;
    const proof = closedBefore(closed.promise, boundary.promise).then((value) => {
      observed = value;
      return value;
    });
    await Promise.resolve();
    assert.equal(observed, undefined, 'leader exit does not complete the stream proof');
    if (first === 'close') closed.resolve();
    else boundary.resolve();
    assert.equal(await proof, first === 'close', first);
    closed.resolve();
    boundary.resolve();
    assert.equal(await proof, first === 'close', 'late closure cannot rewrite the boundary');
  }
  const { controller, command, draft, fixtures } = await setup(t, {
    scenarioForRoute: () => 'stubborn',
  });
  for (const streams of ['inherit', 'ignore'] as const) {
    const descendant = `process.on('SIGUSR2',()=>process.exit(0)); setInterval(()=>{},10000); process.stdout.write('ready\\n');`;
    const leader = `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','pipe',${JSON.stringify(streams)}]}); child.stdout.once('data',chunk=>{process.stdout.write(chunk);process.exit(0);});`;
    const job = new OwnedCommand({
      argv: ['-e', leader],
      directory: controller.home,
      environmentHome: join(controller.home, `closure-${streams}`),
      onSpawn: () => {},
    });
    t.after(() => {
      if (!groupAbsent(job.group))
        try {
          signalGroup(job.group, 'SIGKILL');
        } catch {}
    });
    const exit = await nativeWait('retained command descendant', job.exited);
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    assert.equal(exit.quiescent, false);
    assert.equal(groupAbsent(job.group), false);
    const boundary = Promise.withResolvers<void>();
    let drained: boolean | undefined;
    const withinBudget = closedBefore(job.closed, boundary.promise).then((value) => {
      drained = value;
      return value;
    });
    if (streams === 'ignore') await nativeWait('closed command streams', job.closed);
    assert.equal(
      await job.quiescent((work, milliseconds) => {
        assert.equal(milliseconds, 1000);
        if (streams === 'inherit') queueMicrotask(work);
        return () => {};
      }),
      false,
      'a live descendant or retained stream cannot prove quiescence',
    );
    if (streams === 'inherit')
      assert.equal(drained, undefined, 'the old cleanup grace cannot spend the admitted deadline');
    signalGroup(job.group, process.platform === 'win32' ? 'SIGKILL' : 'SIGUSR2');
    await nativeWait('released command descendant', job.closed);
    if (streams === 'ignore') {
      let polling = true;
      try {
        await nativeWait(
          'released command group',
          new Promise<void>((resolve) => {
            const check = () => {
              if (groupAbsent(job.group)) resolve();
              else if (polling) setImmediate(check);
            };
            check();
          }),
          1000,
        );
      } finally {
        polling = false;
      }
    }
    assert.equal(await withinBudget, true, 'physical closure arrived before the owner boundary');
    boundary.resolve();
    assert.equal(await job.quiescent(), true);
    assert.equal(groupAbsent(job.group), true);
    assert.equal(exit.quiescent, false, 'the leader exit snapshot remains historical');
  }
  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const policy = {
    ...fixtures.policy,
    quality: 'quick',
    methods: [],
    effects: fixtures.policy.effects.map((grant) => ({ ...grant, taskId: task.id })),
  };
  const prepared = await controller.execute(
    command('PrepareRun', { taskId: task.id, policy, roles: quickRoles(fixtures) }, 0),
    'local-owner',
  );
  const run = RunSchema.parse(prepared.entity);
  const ready = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      if (event.type === 'attempt.output' && event.payload.text.includes('stubborn-child-ready')) {
        off();
        resolve();
      }
    });
  });
  await controller.execute(
    command('StartRun', { taskId: task.id, runId: run.id }, prepared.revision),
    'local-owner',
  );
  const group = controller.store.intents()[0].process_group;
  t.after(() => {
    if (group)
      try {
        signalGroup(group, 'SIGKILL');
      } catch {}
  });
  await ready;
  const unknown = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      if (event.type === 'ownership.unknown') {
        off();
        resolve();
      }
    });
  });
  const current = controller.snapshot().tasks[0];
  await controller.execute(
    command('StopRun', { taskId: task.id, runId: run.id }, current.revision),
    'local-owner',
  );
  await unknown;
  const stopped = controller.snapshot().tasks[0];
  assert.equal(stopped.state, 'unknown');
  assert.equal(controller.snapshot().attempts[0].state, 'unknown');
  assert.equal(
    (await controller.execute(command('GetChanges', { taskId: task.id }), 'local-owner')).reason,
    'writer-ownership-unknown',
  );
  assert.equal(
    (
      await controller.execute(
        command('ResumeRun', { taskId: task.id, runId: run.id }, stopped.revision),
        'local-owner',
      )
    ).reason,
    'writer-ownership-unknown',
  );
});

test('candidate manifests expose sealed metadata without materializing file content', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-manifest-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const artifacts = new ArtifactFiles(join(directory, 'artifacts'));
  const metadata = new Map<string, Artifact>();
  const clock = createTestClock();
  const evidence = new CandidateEvidence({
    home: directory,
    artifacts,
    id: createTestIds(clock.now(), 1n),
    getArtifact: (id) => {
      const artifact = metadata.get(id);
      if (!artifact) throw Error('Missing fixture artifact.');
      return artifact;
    },
  });
  const content = Buffer.from('export const a = 1;\n');
  const file = {
    path: 'src/a.mjs',
    mode: '100644' as const,
    hash: createHash('sha256').update(content).digest('hex'),
    bytes: content.length,
    content,
  };
  const captured = evidence.capture({
    taskId: createTestIds(clock.now(), 100n)('tsk'),
    base: '1'.repeat(40),
    files: [file],
    existing: [],
  });
  for (const artifact of captured.artifacts) metadata.set(artifact.id, artifact);
  rmSync(join(artifacts.directory, file.hash));
  assert.deepEqual(evidence.describe(captured.candidate), {
    base: '1'.repeat(40),
    files: [{ path: file.path, mode: file.mode, hash: file.hash, bytes: file.bytes }],
  });
  assert.throws(() => evidence.read(captured.candidate));
});

test('candidate evidence requires unchanged bytes and completed checks', {
  timeout: 120000,
}, async (t) => {
  const { controller, command, draft, fixtures, directory, id, source } = await setup(t);
  const ownership = join(directory, 'ownership');
  mkdirSync(ownership);
  const owner = {
    version: 1 as const,
    directory: ownership,
    stateRoot: directory,
    electronExecutable: process.execPath,
    attemptId: id('att'),
    generation: 0,
    stage: 'node-tests' as const,
    parentGroup: 12345,
  };
  // Negative fixtures must close, but their nonzero exits are deliberate evidence.
  for (const code of [0, 3]) {
    const ticket = enrollCheckRoot('fixture', true, owner);
    const child = spawn(process.execPath, ['-e', `process.exit(${code})`], {
      detached: true,
      stdio: 'ignore',
    });
    ticket.acknowledge(child);
    await new Promise<void>((done, reject) => {
      child.once('error', reject);
      child.once('close', () => done());
    });
    const record = readCheckRoots(owner).find((row) => row.acknowledgment?.pid === child.pid);
    assert(record?.terminal);
    assert.equal(record.terminal.code, code);
    assert.equal(record.terminal.signal, null);
    assert.equal(record.acknowledgment?.group, child.pid);
    assert.equal(groupAbsent(child.pid ?? 0), true);
  }
  const attached = enrollCheckRoot('fixture', false, owner);
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  attached.acknowledge(child);
  await new Promise<void>((done) => child.once('close', () => done()));
  assert.equal(
    readCheckRoots(owner).find((row) => row.acknowledgment?.pid === child.pid)?.acknowledgment
      ?.group,
    owner.parentGroup,
  );
  const witnessDirectory = join(directory, 'worker-exit');
  mkdirSync(witnessDirectory);
  const witnessOwner = { ...owner, directory: witnessDirectory };
  const witnessTicket = enrollCheckRoot('worker', true, witnessOwner, fakeWorkerPath);
  assert(witnessTicket.preload);
  const witnessed = spawnProcess(
    process.execPath,
    [`--import=${witnessTicket.preload}`, fakeWorkerPath],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: witnessTicket.environment },
  );
  const witnessClosed = new Promise<void>((done) => witnessed.once('close', () => done()));
  witnessTicket.acknowledge(witnessed);
  witnessed.stdin.end();
  try {
    assert.equal(await closedWithin(witnessClosed, patient), true);
  } finally {
    if (!groupAbsent(witnessed.pid ?? 0)) signalGroup(witnessed.pid as number, 'SIGKILL');
    assert.equal(await closedWithin(witnessClosed, patient), true);
  }
  const witnessedRoot = readCheckRoots(witnessOwner)[0];
  assert.equal(witnessedRoot.terminal?.code, 2);
  assert.deepEqual(witnessedRoot.exitEvent, { type: 'fixture-exit', pid: witnessed.pid, code: 2 });
  assert.equal(qualifiedWorkerExit(witnessedRoot), true);
  assert.equal(groupAbsent(witnessed.pid ?? 0), true);
  const witnessPath = join(witnessDirectory, witnessedRoot.id);
  const witnessRows = readFileSync(witnessPath, 'utf8')
    .trimEnd()
    .split('\n')
    .map((row) => JSON.parse(row));
  const writeWitnessRows = (rows: unknown[]) =>
    writeFileSync(witnessPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  writeWitnessRows(witnessRows.slice(0, -1));
  const witnessedExit = readCheckRoots(witnessOwner)[0];
  assert.equal(witnessedExit.terminal, undefined);
  assert.equal(qualifiedWorkerExit(witnessedExit), true);
  for (const change of [
    (rows: typeof witnessRows) => {
      rows.splice(1, 1);
    },
    (rows: typeof witnessRows) => {
      rows[2].pid += 1;
    },
    (rows: typeof witnessRows) => {
      rows.push(rows[2]);
    },
    (rows: typeof witnessRows) => {
      rows[0].role = 'fixture';
    },
    (rows: typeof witnessRows) => {
      rows[0].owner.stage = 'policy';
    },
    (rows: typeof witnessRows) => {
      [rows[2], rows[3]] = [rows[3], rows[2]];
    },
  ]) {
    const rows = structuredClone(witnessRows);
    change(rows);
    writeWitnessRows(rows);
    assert.throws(() => readCheckRoots(witnessOwner));
  }
  writeWitnessRows(witnessRows);
  for (const acknowledge of [false, true]) {
    const pendingDirectory = join(directory, `worker-exit-${acknowledge}`);
    mkdirSync(pendingDirectory);
    const pendingOwner = { ...owner, directory: pendingDirectory };
    const ticket = enrollCheckRoot('worker', true, pendingOwner, fakeWorkerPath);
    assert(ticket.preload);
    const child = spawnProcess(process.execPath, [`--import=${ticket.preload}`, fakeWorkerPath], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: ticket.environment,
    });
    const closed = new Promise<void>((done) => child.once('close', () => done()));
    if (acknowledge) {
      ticket.acknowledge(child);
      child.kill('SIGKILL');
    } else child.stdin.end();
    try {
      assert.equal(await closedWithin(closed, patient), true);
    } finally {
      if (!groupAbsent(child.pid ?? 0)) signalGroup(child.pid as number, 'SIGKILL');
      assert.equal(await closedWithin(closed, patient), true);
    }
    const root = readCheckRoots(pendingOwner)[0];
    assert.equal(root.exitEvent, undefined);
    assert.equal(qualifiedWorkerExit(root), false);
    assert.equal(groupAbsent(child.pid ?? 0), true);
    if (acknowledge) {
      assert.equal(root.terminal?.signal, 'SIGKILL');
      const path = join(pendingDirectory, root.id);
      writeFileSync(
        path,
        `${readFileSync(path, 'utf8').trimEnd().split('\n').slice(0, -1).join('\n')}\n`,
      );
      const absentWithoutClose = readCheckRoots(pendingOwner)[0];
      assert.equal(absentWithoutClose.terminal, undefined);
      assert.equal(checkRootQuiescent(absentWithoutClose), true);
    }
  }
  const ineligibleDirectory = join(directory, 'worker-exit-ineligible');
  mkdirSync(ineligibleDirectory);
  for (const [role, detached, stage, entrypoint] of [
    ['worker', true, 'node-tests', `${fakeWorkerPath}.custom`],
    ['fixture', true, 'node-tests', fakeWorkerPath],
    ['worker', false, 'node-tests', fakeWorkerPath],
    ['worker', true, 'policy', fakeWorkerPath],
  ] as const) {
    const ticket = enrollCheckRoot(
      role,
      detached,
      { ...owner, directory: ineligibleDirectory, stage },
      entrypoint,
    );
    assert.equal(ticket.preload, undefined);
    ticket.failed();
  }
  const stageDirectory = join(directory, 'isolated-stage');
  mkdirSync(stageDirectory);
  const stageOwner = { ...owner, directory: stageDirectory, parentGroup: 0 };
  const stageTicket = enrollCheckRoot('stage', true, stageOwner);
  const helper = new URL('../host/check-ownership.ts', import.meta.url).href;
  const files = [0, 1].map((index) => {
    const path = join(directory, `stage-${index}.test.mjs`);
    writeFileSync(
      path,
      `
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { test as fixtureTest } from 'node:test';
import { checkOwner, spawnCheckChild } from ${JSON.stringify(helper)};
fixtureTest('attached fixture keeps the admitted stage group', async () => {
  const owner = checkOwner();
  assert(owner);
  assert.equal(process.env.CREWKITE_CHECK_STAGE_ROOT, undefined);
  writeFileSync(${JSON.stringify(join(directory, `stage-${index}.json`))}, JSON.stringify({pid:process.pid,group:owner.parentGroup}));
  const child = spawnCheckChild(process.execPath, ['-e', 'process.exit(0)'], {stdio:'ignore'});
  const [code,signal] = await once(child, 'close');
  assert.equal(code,0);
  assert.equal(signal,null);
});
`,
    );
    return path;
  });
  const stageChild = spawnProcess(process.execPath, [`--import=${helper}`, '--test', ...files], {
    detached: true,
    stdio: 'ignore',
    env: stageTicket.environment,
  });
  const stageClosed = new Promise<void>((done) => stageChild.once('close', () => done()));
  stageTicket.acknowledge(stageChild);
  try {
    assert.equal(await closedWithin(stageClosed, patient), true);
  } finally {
    if (!groupAbsent(stageChild.pid ?? 0)) signalGroup(stageChild.pid as number, 'SIGKILL');
    assert.equal(await closedWithin(stageClosed, patient), true);
  }
  assert.equal(stageChild.exitCode, 0);
  const stageRoots = readCheckRoots(stageOwner);
  assert.equal(stageRoots.length, 3);
  for (const root of stageRoots) {
    assert.equal(root.acknowledgment?.group, stageChild.pid);
    assert.equal(root.terminal?.code, 0);
  }
  for (const index of [0, 1]) {
    const observed = JSON.parse(readFileSync(join(directory, `stage-${index}.json`), 'utf8'));
    assert.notEqual(observed.pid, stageChild.pid);
    assert.equal(observed.group, stageChild.pid);
  }
  const unacknowledged = enrollCheckRoot('stage', true, stageOwner);
  const noAck = spawnProcess(process.execPath, [`--import=${helper}`, '-e', 'process.exit(0)'], {
    detached: true,
    stdio: 'ignore',
    env: unacknowledged.environment,
  });
  const noAckClosed = new Promise<void>((done) => noAck.once('close', () => done()));
  try {
    assert.equal(await closedWithin(noAckClosed, patient), true);
  } finally {
    if (!groupAbsent(noAck.pid ?? 0)) signalGroup(noAck.pid as number, 'SIGKILL');
    assert.equal(await closedWithin(noAckClosed, patient), true);
  }
  assert.notEqual(noAck.exitCode, 0);
  const unacknowledgedRoot = readCheckRoots(stageOwner).find((root) => !root.acknowledgment);
  assert(unacknowledgedRoot);
  assert.equal(checkRootQuiescent(unacknowledgedRoot), false);
  const faultDirectory = join(directory, 'ownership-fault');
  mkdirSync(faultDirectory);
  const faultOwner = { ...owner, directory: faultDirectory };
  const faultTicket = enrollCheckRoot('fixture', true, faultOwner);
  const faultChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const faultClosed = new Promise<void>((done) => faultChild.once('close', () => done()));
  const journalPath = join(faultDirectory, readdirSync(faultDirectory)[0]);
  rmSync(journalPath);
  mkdirSync(journalPath);
  const waitFaultClosed = () =>
    new Promise<void>((done, reject) => {
      const timer = setTimeout(
        () => reject(Error('Fault fixture closure exceeded its bound.')),
        2000,
      );
      void faultClosed.then(() => {
        clearTimeout(timer);
        done();
      });
    });
  try {
    assert.throws(() => faultTicket.acknowledge(faultChild), { code: 'EISDIR' });
    await waitFaultClosed();
    assert.equal(faultChild.exitCode, process.platform === 'win32' ? 1 : null);
    assert.equal(faultChild.signalCode, process.platform === 'win32' ? null : 'SIGKILL');
    assert.equal(groupAbsent(faultChild.pid ?? 0), true);
    assert.throws(() => readCheckRoots(faultOwner), /ownership record/);
  } finally {
    if (!groupAbsent(faultChild.pid ?? 0)) {
      try {
        signalGroup(faultChild.pid as number, 'SIGKILL');
      } catch {}
    }
    await waitFaultClosed();
  }
  const missingTicket = enrollCheckRoot('fixture', true, owner);
  const missing = spawn(join(directory, 'missing-executable'), [], {
    detached: true,
    stdio: 'ignore',
  });
  const missingClosed = new Promise<void>((done) => missing.once('close', () => done()));
  missingTicket.acknowledge(missing);
  assert.equal(await closedWithin(missingClosed, patient), true);
  const missingRecord = readCheckRoots(owner).find((row) => row.spawnFailed);
  assert(missingRecord);
  assert.equal(missing.pid, undefined);
  // The system's own code for a file that is not there.
  assert.equal(missingRecord.terminal?.code, process.platform === 'win32' ? -4058 : -2);
  assert.equal(missingRecord.acknowledgment, undefined);
  const absent = enrollCheckRoot('fixture', true, owner);
  absent.failed();
  assert.equal(readCheckRoots(owner).filter((row) => row.spawnFailed).length, 2);
  enrollCheckRoot('fixture', true, owner);
  assert.equal(
    readCheckRoots(owner).filter((row) => !row.acknowledgment && !row.spawnFailed).length,
    1,
  );

  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const policy = {
    ...fixtures.policy,
    quality: 'quick',
    methods: [],
    effects: [
      ...fixtures.policy.effects.map((grant) => ({ ...grant, taskId: task.id })),
      {
        taskId: task.id,
        action: 'run-review',
        target: 'keep-it-simple/cycle-1',
        expiresAt: fixtures.policy.effects[0].expiresAt,
        revoked: false,
        usesRemaining: 1,
      },
    ],
  };
  const prepared = await controller.execute(
    command('PrepareRun', { taskId: task.id, policy, roles: quickRoles(fixtures) }, 0),
    'local-owner',
  );
  const run = RunSchema.parse(prepared.entity);
  const ready = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      if (event.type === 'task.updated' && event.payload.state === 'ready') {
        off();
        resolve();
      }
    });
  });
  await controller.execute(
    command('StartRun', { taskId: task.id, runId: run.id }, prepared.revision),
    'local-owner',
  );
  await ready;
  const snapshot = controller.snapshot();
  assert.equal(snapshot.evidence.filter((check) => !check.review).length, 1);
  assert.equal(
    snapshot.evidence.filter((check) => check.review?.job.methodId === 'keep-it-simple').length,
    1,
  );
  assert.match(snapshot.tasks[0].next ?? '', /No independent review/);
  assert.equal(snapshot.evidence[0].passed, true);
  assert.equal(snapshot.evidence[0].candidateHash, snapshot.candidates[0].hash);
  appendFileSync(join(controller.home, 'scratch', run.id, 'net.mjs'), ' ');
  assert.equal(
    (
      await controller.execute(
        command(
          'AcceptCandidate',
          {
            taskId: task.id,
            candidateId: snapshot.candidates[0].id,
            destinationRef: 'refs/heads/feat/net-minor',
          },
          snapshot.tasks[0].revision,
        ),
        'local-owner',
      )
    ).reason,
    'candidate-binding-changed',
  );
  const scratch = join(controller.home, 'scratch', run.id);
  const module = join(scratch, 'net.mjs');
  writeFileSync(module, Buffer.concat([Buffer.from('process.exit(0);\n'), readFileSync(module)]));
  const metadata = new Map<string, Artifact>();
  const artifactFiles = new ArtifactFiles(join(directory, 'negative-artifacts'));
  const evidence = new CandidateEvidence({
    home: directory,
    artifacts: artifactFiles,
    id,
    getArtifact: (artifactId) => {
      const artifact = metadata.get(artifactId);
      if (!artifact) throw new Error('Missing fixture artifact.');
      return artifact;
    },
  });
  const captured = evidence.capture({
    taskId: task.id,
    base: source.base,
    files: readFiles(scratch),
    existing: [],
  });
  for (const artifact of captured.artifacts) metadata.set(artifact.id, artifact);
  const definition = evidence.describeChecks({
    candidate: captured.candidate,
    sourceFiles: committedFiles(source.directory, source.base),
    criteria: task.criteria,
  });
  assert.equal(definition.recipeId, 'node-tests-v1');
  type SyntheticDefinition = Extract<NodeCheckDefinition, { recipeId: 'node-tests-v1' }>;
  const withDigest = (value: SyntheticDefinition): SyntheticDefinition => {
    const {
      recipeId: _recipe,
      candidateId: _candidate,
      candidateHash: _hash,
      definitionHash: _definition,
      ...fields
    } = value;
    return { ...value, definitionHash: hashCanonical(fields) };
  };
  const historical = withDigest({
    ...definition,
    argv: definition.argv.map((argument, index) =>
      index === 1
        ? `--test-reporter=${join(directory, 'former-runtime', 'reporter.ts')}`
        : argument,
    ),
  });
  const historicalCases: {
    name: string;
    saved: SyntheticDefinition;
    current?: SyntheticDefinition;
    matches?: boolean;
  }[] = [
    { name: 'same runtime', saved: definition, matches: true },
    { name: 'identical relocated reporter', saved: historical, matches: true },
    { name: 'saved digest', saved: { ...historical, definitionHash: '0'.repeat(64) } },
    {
      name: 'relative reporter',
      saved: withDigest({
        ...historical,
        argv: historical.argv.map((value, index) =>
          index === 1 ? '--test-reporter=./reporter.ts' : value,
        ),
      }),
    },
    { name: 'reporter bytes', saved: withDigest({ ...historical, reporterHash: '0'.repeat(64) }) },
    { name: 'evaluator', saved: withDigest({ ...historical, evaluator: 'node:changed' }) },
    {
      name: 'flags',
      saved: withDigest({ ...historical, argv: ['--test-only', ...historical.argv.slice(1)] }),
    },
    {
      name: 'test scope',
      saved: withDigest({
        ...historical,
        collection: historical.collection.map((file, index) =>
          index === 0 ? { ...file, path: 'other.test.mjs' } : file,
        ),
        argv: historical.argv.map((value, index) => (index === 3 ? './other.test.mjs' : value)),
      }),
    },
    {
      name: 'criteria',
      saved: withDigest({ ...historical, criteria: [...historical.criteria, 'Changed criterion'] }),
    },
    {
      name: 'required tests',
      saved: withDigest({
        ...historical,
        required: { ...historical.required, count: historical.required.count + 1 },
      }),
    },
    { name: 'candidate', saved: { ...historical, candidateHash: '0'.repeat(64) } },
    {
      name: 'current reporter location',
      saved: historical,
      current: withDigest({ ...definition, argv: historical.argv }),
    },
  ];
  for (const row of historicalCases) {
    const current: SyntheticDefinition = row.current ?? definition;
    assert.equal(
      completedCheckDefinitionMatches(row.saved, current),
      row.matches ?? false,
      row.name,
    );
  }
  assert.throws(
    () =>
      evidence.prepareChecks({
        candidate: captured.candidate,
        sourceFiles: committedFiles(source.directory, source.base),
        criteria: task.criteria,
        expected: { ...definition, required: { ...definition.required, tests: [] } },
      }),
    /frozen check definition changed/,
  );
  const plan = evidence.prepareChecks({
    candidate: captured.candidate,
    sourceFiles: committedFiles(source.directory, source.base),
    criteria: task.criteria,
    expected: definition,
  });
  const output = execFileSync(process.execPath, plan.argv, {
    cwd: plan.directory,
    env: { PATH: process.env.PATH, LANG: 'C', HOME: controller.home },
    maxBuffer: 1024 * 1024,
  });
  assert.equal(
    evidence.recordCheck({ candidate: captured.candidate, plan, passed: true, output }).evidence
      .passed,
    false,
  );
  const outside = join(directory, 'outside.cjs');
  writeFileSync(outside, 'module.exports = 42;');
  const esm =
    "import {test} from 'node:test'; import assert from 'node:assert/strict'; test('value',()=>assert.equal(42,42));";
  const common =
    "const {test}=require('node:test'); const assert=require('node:assert/strict'); test('value',()=>assert.equal(require('./helper.cjs'),42));";
  for (const row of [
    {
      name: 'ESM and CommonJS',
      tests: { 'tests/日本 語.test.mjs': esm, 'check.cjs': common },
      passed: true,
    },
    {
      name: 'dynamic ESM',
      tests: {
        'check.mjs':
          "const {test}=await import('node:test'); const {default:value}=await import('./helper.cjs'); test('value',()=>{if(value!==42)throw Error('value');});",
      },
      passed: true,
    },
    {
      name: 'createRequire',
      tests: {
        'check.mjs':
          "import {test} from 'node:test'; import {createRequire} from 'node:module'; const require=createRequire(import.meta.url); test('value',()=>{if(require('./helper.cjs')!==42)throw Error('value');});",
      },
      passed: true,
    },
    {
      name: 'missing dependency',
      tests: { 'check.mjs': "import 'crewkite-missing-test-package';" },
    },
    { name: 'outside ESM', tests: { 'check.mjs': `import ${JSON.stringify(outside)}; ${esm}` } },
    {
      name: 'outside require',
      tests: { 'check.cjs': `require(${JSON.stringify(outside)}); ${common}` },
    },
    {
      name: 'outside createRequire',
      tests: {
        'check.mjs': `import {createRequire} from 'node:module'; createRequire(import.meta.url)(${JSON.stringify(outside)}); ${esm}`,
      },
    },
    { name: 'no tests', tests: { 'check.mjs': 'export const value=42;' } },
    { name: 'exit before registration', tests: { 'check.mjs': 'process.exit(0);' } },
    {
      name: 'exit after registration',
      tests: {
        'check.mjs': "import {test} from 'node:test'; test('lost',()=>{}); process.exit(0);",
      },
    },
    {
      name: 'exit inside test',
      tests: { 'check.mjs': "import {test} from 'node:test'; test('lost',()=>process.exit(0));" },
    },
    {
      name: 'one file without tests',
      tests: { 'check.mjs': esm, 'empty.mjs': 'export const value=42;' },
    },
    { name: 'changed evaluated copy', tests: { 'check.mjs': esm }, changeCopy: true },
  ]) {
    const contents = { ...row.tests, 'helper.cjs': 'module.exports = 42;' };
    const files = Object.entries(contents).map(([path, text]) => {
      const content = Buffer.from(text);
      return {
        path,
        mode: '100644' as const,
        bytes: content.length,
        hash: createHash('sha256').update(content).digest('hex'),
        content,
      };
    });
    const saved = evidence.capture({ taskId: task.id, base: source.base, files, existing: [] });
    for (const artifact of saved.artifacts) metadata.set(artifact.id, artifact);
    const selection = {
      recipeId: 'project-node-tests-v1' as const,
      testFiles: Object.keys(row.tests).reverse(),
    };
    const selected = evidence.describeChecks({
      candidate: saved.candidate,
      sourceFiles: files,
      criteria: task.criteria,
      selection,
    });
    assert.equal(selected.recipeId, 'project-node-tests-v1');
    assert.deepEqual(
      selected.collection.map((file) => file.path),
      [...selection.testFiles].sort(),
    );
    const check = evidence.prepareChecks({
      candidate: saved.candidate,
      sourceFiles: files,
      criteria: task.criteria,
      expected: selected,
    });
    const output = spawnSync(process.execPath, check.argv, {
      cwd: check.directory,
      env: { PATH: process.env.PATH, LANG: 'C', HOME: controller.home },
      maxBuffer: 1048576,
      timeout: 5000,
    });
    assert.equal(output.error, undefined, row.name);
    if (row.changeCopy) appendFileSync(join(check.directory, selection.testFiles[0]), '\n');
    assert.equal(
      evidence.recordCheck({
        candidate: saved.candidate,
        plan: check,
        passed: output.status === 0,
        output: output.stdout,
      }).evidence.passed,
      row.passed === true,
      row.name,
    );
    if (row.passed) {
      const digestDefinition = (value: typeof selected) => {
        const {
          recipeId: _recipe,
          candidateId: _candidate,
          candidateHash: _hash,
          definitionHash: _definition,
          ...fields
        } = value;
        return { ...value, definitionHash: hashCanonical(fields) };
      };
      const relocated = digestDefinition({
        ...selected,
        argv: selected.argv.map((argument, index) =>
          index === 0
            ? `--import=${join(directory, 'old', 'import-guard.ts')}`
            : index === 2
              ? `--test-reporter=${join(directory, 'old', 'reporter.ts')}`
              : argument,
        ),
      });
      assert.equal(completedCheckDefinitionMatches(relocated, selected), true);
      for (const changed of [
        { guardHash: '0'.repeat(64) },
        { reporterHash: '0'.repeat(64) },
        { required: { files: ['other.mjs'] } },
      ])
        assert.equal(
          completedCheckDefinitionMatches(digestDefinition({ ...relocated, ...changed }), selected),
          false,
        );
      const rows = output.stdout
        .toString('utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      const incomplete = Buffer.from(
        `${rows
          .filter((row) => row.type !== 'summary' || row.file === null)
          .map((row) => JSON.stringify(row))
          .join('\n')}\n`,
      );
      assert.equal(
        evidence.recordCheck({
          candidate: saved.candidate,
          plan: check,
          passed: true,
          output: incomplete,
        }).evidence.passed,
        false,
      );
      const altered = files.map((file) =>
        file.path === selection.testFiles[0]
          ? {
              ...file,
              content: Buffer.from('changed'),
              bytes: 7,
              hash: createHash('sha256').update('changed').digest('hex'),
            }
          : file,
      );
      assert.throws(
        () =>
          evidence.describeChecks({
            candidate: saved.candidate,
            sourceFiles: altered,
            criteria: task.criteria,
            selection,
          }),
        /selected committed Node test changed/,
      );
    }
  }
  const buildEntries = [
    { path: '.', kind: 'directory' as const, mode: 0o755 },
    ...['main', 'preload', 'renderer'].flatMap((path, index) => [
      { path, kind: 'directory' as const, mode: 0o755 },
      {
        path: `${path}/${['index.js', 'index.cjs', 'index.html'][index]}`,
        kind: 'file' as const,
        mode: 0o644,
        bytes: 1,
        hash: createHash('sha256').update('x').digest('hex'),
      },
    ]),
  ];
  const buildHash = createHash('sha256');
  for (const row of [{ version: 1, files: 3, bytes: 3 }, ...buildEntries])
    buildHash.update(`${JSON.stringify(row)}\n`);
  const build = {
    version: 1 as const,
    entries: buildEntries,
    files: 3,
    bytes: 3,
    hash: buildHash.digest('hex'),
  };
  const inventoryHash = createHash('sha256');
  for (const row of [{ version: 1, workspaces: [] }, { tree: build.hash }])
    inventoryHash.update(`${JSON.stringify(row)}\n`);
  const inventory = {
    version: 1,
    workspaces: [],
    projectFiles: [],
    buildDependencies: [],
    tree: build,
    hash: inventoryHash.digest('hex'),
  };
  const inventoryReference = artifactFiles.publish(Buffer.from(canonicalJson(inventory)));
  const executable = {
    path: join(directory, 'former-runtime', 'missing'),
    version: 'fixture-v1',
    sha256: fixtureClientHash,
  };
  const fields = {
    recipeId: 'crewkite-verify-v1' as const,
    candidateId: captured.candidate.id,
    candidateHash: captured.candidate.hash,
    evaluator: 'crewkite-verify-v1:fixture',
    criteria: task.criteria,
    baseline: definition.collection,
    baselineHash: hashCanonical(definition.collection),
    inventory: inventoryReference,
    toolchainHash: inventory.hash,
    lockHash: fixtureClientHash,
    platform: 'darwin' as const,
    arch: 'arm64' as const,
    executables: { node: executable, git: executable, electron: executable },
    mkfifo: { path: executable.path, sha256: executable.sha256 },
    entrypoints: {
      biome: 'node_modules/biome',
      types: 'node_modules/types.ts',
      build: 'node_modules/build.ts',
      desktop: 'node_modules/desktop.ts',
      electron: 'node_modules/electron',
    },
    collection: definition.collection.map((file) => ({
      ...file,
      tests: definition.required.tests,
    })),
    journey: { file: 'e2e/thread.spec.ts', title: journeyTitle, hash: fixtureClientHash } as const,
    stages: [...verificationStages] as [...typeof verificationStages],
    provenancePattern: 'fixture',
    maximumMinutes: 10 as const,
  };
  const verification = ToolchainDefinitionSchema.parse({
    ...fields,
    definitionHash: toolchainDefinitionHash(fields),
  });
  const frames = (file: string, names: string[]): CheckEvent[] => {
    const counts = {
      tests: names.length,
      passed: names.length,
      failed: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
      suites: 0,
    };
    return [
      { type: 'start', version: 1 },
      ...names.map((name) => ({
        type: 'test' as const,
        file,
        name,
        kind: 'test' as const,
        passed: true,
        skipped: false,
        todo: false,
      })),
      { type: 'summary', file, success: true, counts },
      { type: 'summary', file: null, success: true, counts },
      { type: 'end' },
    ];
  };
  const encoded = (rows: CheckEvent[]) =>
    Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`).toString('base64');
  const verificationOwner = { ...owner, directory: join(directory, 'verification-owner') };
  const execution: VerificationExecution = {
    version: 1,
    attemptId: owner.attemptId,
    generation: owner.generation,
    definitionHash: verification.definitionHash,
    stages: verificationStages.map((stage) => ({
      stage,
      commandHash: hashCanonical(verificationCommand(verification, stage)),
      code: 0,
      signal: null,
      closed: true,
      stdout:
        stage === 'node-tests'
          ? encoded(frames(definition.required.path, definition.required.tests))
          : stage === 'desktop'
            ? encoded(frames(verification.journey.file, [journeyTitle]))
            : '',
      stderr: '',
    })),
    roots: verificationStages.map((stage, index) => ({
      id: `00000000-0000-0000-0000-${String(index).padStart(12, '0')}.jsonl`,
      intent: {
        type: 'intent',
        owner: { ...verificationOwner, stage },
        role: 'stage',
        detached: true,
      },
      acknowledgment: {
        type: 'ack',
        pid: faultChild.pid as number,
        group: faultChild.pid as number,
      },
      terminal: { type: 'close', code: 0, signal: null },
      spawnFailed: false,
    })),
    quiescent: true,
    unchanged: true,
    build,
    failure: null,
  };
  const record = (value: VerificationExecution) => {
    const result = evidence.recordVerification({
      candidate: captured.candidate,
      definition: verification,
      execution: value,
      owner: verificationOwner,
    });
    for (const artifact of result.artifacts) metadata.set(artifact.id, artifact);
    return result;
  };
  const complete = record(execution);
  assert.equal(complete.evidence.passed, true);
  const workerExit = structuredClone(execution);
  workerExit.roots.push({
    ...witnessedExit,
    intent: { ...witnessedExit.intent, owner: { ...verificationOwner, stage: 'node-tests' } },
  });
  assert.equal(record(workerExit).evidence.passed, true);
  for (const change of [
    (value: VerificationExecution) => {
      value.roots[value.roots.length - 1].intent.role = 'stage';
    },
    (value: VerificationExecution) => {
      const event = value.roots[value.roots.length - 1].exitEvent;
      assert(event);
      event.pid += 1;
    },
    (value: VerificationExecution) => {
      delete value.roots[value.roots.length - 1].acknowledgment;
    },
  ]) {
    const value = structuredClone(workerExit);
    change(value);
    assert.throws(() => record(value));
  }
  const invalidClose = structuredClone(workerExit);
  invalidClose.roots[invalidClose.roots.length - 1].terminal = {
    type: 'close',
    code: null,
    signal: null,
  };
  assert.equal(record(invalidClose).evidence.passed, false);
  const failedSpawn = structuredClone(execution);
  failedSpawn.roots.push({
    ...missingRecord,
    intent: { ...missingRecord.intent, owner: verificationOwner },
  });
  assert.equal(record(failedSpawn).evidence.passed, true);
  const negativeStage = structuredClone(execution);
  negativeStage.stages[0].code = -2;
  assert.throws(() => record(negativeStage));
  const mutations: { name: string; change: (value: VerificationExecution) => void }[] = [
    { name: 'missing stage', change: (value) => void value.stages.pop() },
    {
      name: 'command binding',
      change: (value) => {
        value.stages[0].commandHash = fixtureClientHash;
      },
    },
    {
      name: 'failed stage',
      change: (value) => {
        value.stages[0].code = 1;
      },
    },
    {
      name: 'unclosed root',
      change: (value) => {
        delete value.roots[0].terminal;
      },
    },
    {
      name: 'unacknowledged root',
      change: (value) => {
        delete value.roots[0].acknowledgment;
      },
    },
    {
      name: 'wrong owner',
      change: (value) => {
        value.roots[0].intent.owner.generation += 1;
      },
    },
    {
      name: 'wrong candidate definition',
      change: (value) => {
        value.definitionHash = fixtureClientHash;
      },
    },
    {
      name: 'truncated Node report',
      change: (value) => {
        value.stages[3].stdout = encoded(
          frames(definition.required.path, definition.required.tests).slice(0, -1),
        );
      },
    },
    {
      name: 'wrong collected test',
      change: (value) => {
        value.stages[3].stdout = encoded(frames(definition.required.path, ['other']));
      },
    },
    {
      name: 'changed build inventory',
      change: (value) => {
        if (value.build) value.build = { ...value.build, hash: fixtureClientHash };
      },
    },
    {
      name: 'unfinished cleanup',
      change: (value) => {
        value.quiescent = false;
      },
    },
  ];
  for (const row of mutations) {
    const changed = structuredClone(execution);
    row.change(changed);
    assert.equal(record(changed).evidence.passed, false, row.name);
  }
  const reporter = new URL('../evidence/desktop-reporter.ts', import.meta.url).href;
  for (const scenario of [
    'passed',
    'retry',
    'expected failure',
    'extra case',
    'error',
    'missing exit',
  ]) {
    const output = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import Reporter from ${JSON.stringify(reporter)};
      const scenario = ${JSON.stringify(scenario)};
      const reporter = new Reporter();
      const test = { id: 'journey', title: ${JSON.stringify(journeyTitle)},
        location: { file: ${JSON.stringify(resolve('e2e/thread.spec.ts'))} },
        expectedStatus: scenario === 'expected failure' ? 'failed' : 'passed' };
      reporter.onBegin({}, { allTests: () => scenario === 'extra case' ? [test, test] : [test] });
      reporter.onTestEnd(test, { status: 'passed', retry: scenario === 'retry' ? 1 : 0, errors: [] });
      if (scenario === 'error') reporter.onError();
      reporter.onEnd({ status: 'passed' });
      if (scenario !== 'missing exit') await reporter.onExit();
    `,
      ],
      {
        env: {
          LANG: 'C',
          CREWKITE_CHECK_JOURNEY: JSON.stringify({
            file: verification.journey.file,
            title: verification.journey.title,
          }),
        },
        timeout: 5000,
        maxBuffer: 65536,
      },
    );
    assert.equal(output.error, undefined, scenario);
    assert.equal(output.status, 0, scenario);
    const changed = structuredClone(execution);
    changed.stages[5].stdout = output.stdout.toString('base64');
    assert.equal(record(changed).evidence.passed, scenario === 'passed', scenario);
  }
  const savedArtifact = metadata.get(complete.evidence.artifactId);
  assert(savedArtifact);
  const savedMetadata = JSON.parse(artifactFiles.read(savedArtifact.hash).toString('utf8'));
  const historicalInput = {
    candidate: captured.candidate,
    definition: verification,
    metadata: savedMetadata,
    owner: verificationOwner,
  };
  const kill = t.mock.method(process, 'kill', () => {
    throw Error('Historical evidence probed a PID.');
  });
  try {
    assert.equal(evidence.verificationMatches(historicalInput), true);
    assert.equal(kill.mock.callCount(), 0);
  } finally {
    kill.mock.restore();
  }
  assert.equal(
    evidence.verificationMatches({
      ...historicalInput,
      owner: { ...verificationOwner, generation: 1 },
    }),
    false,
  );
  const proofReference = savedMetadata.verification.artifact;
  metadata.set(proofReference.id, { ...proofReference, hash: fixtureClientHash });
  assert.equal(evidence.verificationMatches(historicalInput), false);

  await t.test(
    'capture formats changed files with the pinned formatter',
    { skip: macosToolchainOnly },
    async (t) => {
      // Capture formats changed files with the committed configuration before the hash exists.
      const biome = installedBiome();
      const authored = mkdtempSync(join(directory, 'authored-'));
      writeFileSync(join(authored, 'net.mjs'), '');
      writeChallengeSolution(authored);
      const authoredBytes = readFileSync(join(authored, 'net.mjs'));
      const formatRun = async (configuration: string) => {
        const formatting = await setup(t);
        commitFormatting(formatting.source.directory, configuration);
        const drafted = TaskSchema.parse(
          (await formatting.controller.execute(formatting.draft, 'local-owner')).entity,
        );
        const formattingPolicy = {
          ...formatting.fixtures.policy,
          quality: 'quick',
          methods: [],
          effects: [
            ...formatting.fixtures.policy.effects.map((grant) => ({
              ...grant,
              taskId: drafted.id,
            })),
            {
              taskId: drafted.id,
              action: 'run-review',
              target: 'keep-it-simple/cycle-1',
              expiresAt: formatting.fixtures.policy.effects[0].expiresAt,
              revoked: false,
              usesRemaining: 1,
            },
          ],
        };
        const scheduled = await formatting.controller.execute(
          formatting.command(
            'PrepareRun',
            {
              taskId: drafted.id,
              policy: formattingPolicy,
              roles: quickRoles(formatting.fixtures),
            },
            0,
          ),
          'local-owner',
        );
        const formattingRun = RunSchema.parse(scheduled.entity);
        const finished = new Promise<void>((resolve) => {
          const off = formatting.controller.subscribe((event) => {
            if (event.type === 'task.updated' && event.payload.state === 'ready') {
              off();
              resolve();
            }
          });
        });
        await formatting.controller.execute(
          formatting.command(
            'StartRun',
            { taskId: drafted.id, runId: formattingRun.id },
            scheduled.revision,
          ),
          'local-owner',
        );
        await finished;
        const { controller: owner } = formatting;
        const attemptId = owner.store
          .intents()
          .find((intent) => intent.run_id === formattingRun.id)?.attempt_id;
        const artifact = owner.store.receipt(`formatting:${attemptId}`)?.result.entity;
        return {
          snapshot: owner.snapshot(),
          base: formattingRun.source.base,
          source: formatting.source.directory,
          scratch: join(owner.home, 'scratch', formattingRun.id),
          receipt:
            artifact && 'hash' in artifact
              ? JSON.parse(
                  new ArtifactFiles(join(owner.home, 'artifacts'))
                    .read(artifact.hash)
                    .toString('utf8'),
                )
              : undefined,
        };
      };
      const hashOf = (base: string, files: ReturnType<typeof readFiles>) =>
        new CandidateEvidence({
          home: directory,
          artifacts: artifactFiles,
          id,
          getArtifact: () => {
            throw Error('The hash needs no artifacts.');
          },
        }).hash(base, files);
      const layout = await formatRun(tabConfiguration);
      const failure = await formatRun('{');
      await t.test(
        'a candidate whose only defect is layout passes biome check after capture',
        () => {
          const check = spawnSync(biome.binary, ['check', 'net.mjs'], {
            cwd: layout.scratch,
            encoding: 'utf8',
          });
          assert.equal(check.status, 0, check.stdout + check.stderr);
          assert.equal(layout.receipt?.status, 'formatted');
          assert.equal(layout.receipt.formatter.version, biome.version);
          assert.equal(
            layout.receipt.formatter.sha256,
            createHash('sha256').update(readFileSync(biome.binary)).digest('hex'),
          );
          assert.deepEqual(
            layout.receipt.files.map((file: { path: string }) => file.path),
            ['net.mjs'],
          );
        },
      );
      await t.test('a formatter failure leaves the bytes unchanged and is recorded', () => {
        assert.deepEqual(readFileSync(join(failure.scratch, 'net.mjs')), authoredBytes);
        assert.equal(failure.receipt?.status, 'failed');
        assert.match(failure.receipt.reason, /exited/);
        assert.deepEqual(failure.receipt.files, []);
        assert.equal(
          failure.snapshot.candidates[0].hash,
          hashOf(failure.base, readFiles(failure.scratch)),
        );
      });
      await t.test('the candidate hash equals the formatted bytes', () => {
        const formatted = spawnSync(biome.binary, ['format', '--stdin-file-path=net.mjs'], {
          cwd: layout.scratch,
          input: authoredBytes,
        });
        assert.equal(formatted.status, 0);
        assert.notDeepEqual(formatted.stdout, authoredBytes);
        const sealed = readFiles(layout.scratch);
        assert.deepEqual(sealed.find((file) => file.path === 'net.mjs')?.content, formatted.stdout);
        assert.equal(layout.snapshot.candidates[0].hash, hashOf(layout.base, sealed));
        assert.equal(layout.snapshot.evidence[0].candidateHash, layout.snapshot.candidates[0].hash);
        assert.deepEqual(layout.receipt?.files, [
          {
            path: 'net.mjs',
            before: createHash('sha256').update(authoredBytes).digest('hex'),
            after: createHash('sha256').update(formatted.stdout).digest('hex'),
          },
        ]);
      });
      await t.test(
        'a candidate configuration cannot replace the committed formatter policy',
        async () => {
          const candidateConfiguration = Buffer.from(
            '{"formatter":{"indentStyle":"space"},"linter":{"enabled":false}}\n',
          );
          const files = committedFiles(layout.source, layout.base).map((file) =>
            file.path === 'biome.json'
              ? {
                  ...file,
                  content: candidateConfiguration,
                  bytes: candidateConfiguration.length,
                  hash: createHash('sha256').update(candidateConfiguration).digest('hex'),
                }
              : file,
          );
          const planned = await planFormatting({
            runtime: resolve('.'),
            project: layout.source,
            base: layout.base,
            files,
            work: mkdtempSync(join(directory, 'format-policy-')),
            maximumBytes: 1024 * 1024,
          });
          assert.equal(planned.receipt.status, 'skipped');
          assert.equal(
            planned.receipt.reason,
            'The candidate changes the formatting configuration.',
          );
          assert.deepEqual(planned.outputs, []);
        },
      );
    },
  );
});

test('acceptance creates one checked branch and preserves the original source', {
  skip: runtimeOwnedByAnotherUser,
}, async (t) => {
  for (const transfer of ['reserve', 'manual'] as const)
    await acceptsTransferredCandidate(t, transfer);
  await acceptsNativeCandidate(t);
});

test('a Local read selects the one eligible loaded model when none is picked', async (t) => {
  const context = await localControllerFixture(t);
  // Disconnect forgets the pick. The next connect and read find one eligible model and take it.
  await context.local('DisconnectLocal');
  assert.equal(context.setupState()?.selection, null);
  await context.local('BeginLocalConnectionInput', { consent: 'explicit' });
  await context.operationDone();
  assert.equal(context.setupState()?.selection, null, 'a connect alone picks nothing');
  await context.local('RefreshLocalModels', { consent: 'explicit' });
  await context.operationDone();
  const read = context.setupState();
  assert.equal(read?.selection?.selectionId, context.choice.selectionId);
  assert.equal(read?.selection?.observationHash, read?.observation?.observationHash);
  assert.equal(read?.reason, 'qualification-pending');
  // A pick that is gone stays cleared on that read, so the card can say which model left.
  context.mode('discovery-model-changed');
  await context.local('RefreshLocalModels', { consent: 'explicit' });
  await context.operationDone();
  assert.equal(context.setupState()?.selection, null);
});

test('Local reads keep the selection while its model key is loaded and clear it otherwise', async (t) => {
  const context = await localControllerFixture(t);
  const selected = context.setupState();
  assert(selected?.selection);
  assert(selected.setupHash);
  const refresh = async (mode: string) => {
    context.mode(mode);
    await context.local('RefreshLocalModels', { consent: 'explicit' });
    await context.operationDone();
    return context.setupState();
  };
  // Each row is the runtime's state at the read and whether the selection survives it.
  const rows: [label: string, step: () => Promise<unknown>, kept: boolean][] = [
    ['same instance', () => refresh('completed'), true],
    [
      'instance reloaded under the same model key',
      () => refresh('discovery-instance-changed'),
      true,
    ],
    [
      'connect again on the connected setup',
      async () => {
        const shown = context.setupState();
        // A repeat Connect, or a resend after a lost answer, starts nothing and keeps the pick.
        const again = await context.local('BeginLocalConnectionInput', { consent: 'explicit' });
        assert.equal(again.outcome, 'applied');
        const between = context.setupState();
        assert.equal(between?.operation, null);
        assert.equal(between?.observation?.observationHash, shown?.observation?.observationHash);
        assert.equal(between?.observationStale ?? false, false);
        assert.equal(between?.selection?.selectionId, selected.selection?.selectionId);
        assert.equal(between?.revision, shown?.revision);
        return refresh('completed');
      },
      true,
    ],
    ['another model loaded in its place', () => refresh('discovery-model-changed'), false],
  ];
  for (const [label, step, kept] of rows) {
    const before = Date.parse(context.clock.now());
    await step();
    const after = context.setupState();
    assert(after?.observedAt, label);
    assert(Date.parse(after.observedAt) >= before, label);
    assert.equal(
      after.selection?.selectionId ?? null,
      kept ? selected.selection.selectionId : null,
      label,
    );
    assert.equal(after.reason, kept ? 'qualification-pending' : 'model-selection-required', label);
    assert.equal(after.contextTokens, kept ? context.choice.contextLength : null, label);
  }

  // After a restart the token is gone. The last read stays, marked by when it was read.
  // The relaunched controller meets a runtime with auth off on loopback.
  context.options.localProbe = async () => true;
  const last = context.setupState();
  const reopened = await context.reopen();
  const cached = reopened.snapshot().localSetup;
  assert.equal(cached?.connected, false);
  assert.equal(cached?.observation?.observationHash, last?.observation?.observationHash);
  assert.equal(cached?.observedAt, last?.observedAt);

  // Connect then needs no token window and no token.
  await reopened.execute(
    context.command('BeginLocalConnectionInput', { consent: 'explicit' }, cached?.revision),
    'local-owner',
  );
  await (reopened as unknown as { localOperation?: { done: Promise<void> } }).localOperation?.done;
  const open = reopened.snapshot().localSetup;
  // The probe never writes the saved mode. It shows on the connection.
  assert.equal(open?.authMode, 'token');
  assert.equal(open?.connectedWithoutToken, true);
  assert.equal(open?.connected, true);
  assert.equal(open?.secretConfigured, false);
  assert.equal(open?.operation, null);
  assert.equal(open?.observation?.observationHash, last?.observation?.observationHash);
  assert.equal(open?.observationStale, true);

  // A remembered token: the desktop supplies it after a disconnect, the next connect uses it with
  // no token window, and it reaches no journal row, snapshot or file in the controller home.
  {
    const canary = 'remembered-token-canary-4471';
    const supply = (actor: 'desktop' | 'cli', name: string, payload: object) =>
      reopened.execute(
        { ...context.command(name, payload), actor: { id: 'terminal', kind: actor } },
        'local-owner',
      );
    const local = (name: string, payload: object = {}) =>
      reopened.execute(
        context.command(name, payload, reopened.snapshot().localSetup?.revision ?? 0),
        'local-owner',
      );
    const done = () =>
      (reopened as unknown as { localOperation?: { done: Promise<void> } }).localOperation?.done;
    // A cold runtime misses the first probe and answers the second: no window opens.
    const options = (
      reopened as unknown as {
        options: { localProbe: () => Promise<boolean | 'token-required' | 'unavailable'> };
      }
    ).options;
    let probes = 0;
    options.localProbe = async () => ++probes > 1;
    await local('BeginLocalConnectionInput', { consent: 'explicit' });
    await done();
    assert.equal(probes, 2);
    assert.equal(reopened.snapshot().localSetup?.connectedWithoutToken, true);
    assert.equal(reopened.snapshot().localSetup?.operation, null);
    // A runtime that never answers, or fails with no word on auth, opens no token window. The
    // connect ends as failed after three timed out probes, or at once after a refusal.
    for (const [answer, tries] of [
      [false, 3],
      ['unavailable', 1],
    ] as const) {
      await local('DisconnectLocal');
      probes = 0;
      options.localProbe = async () => {
        probes++;
        return answer;
      };
      await local('BeginLocalConnectionInput', { consent: 'explicit' });
      await done();
      assert.equal(probes, tries, String(answer));
      const failed = reopened.snapshot().localSetup;
      assert.equal(failed?.operation, null, String(answer));
      assert.equal(failed?.connected, false, String(answer));
      assert.equal(failed?.reason, 'connection-unavailable', String(answer));
    }
    // A saved none mode meeting a runtime that wants a token opens the window and keeps the mode.
    await local('DisconnectLocal');
    await local('ConfigureLocal', { endpoint: 'ws://127.0.0.1:12345', authMode: 'none' });
    options.localProbe = async () => 'token-required';
    await local('BeginLocalConnectionInput', { consent: 'explicit' });
    assert.equal(reopened.snapshot().localSetup?.operation?.kind, 'input');
    assert.equal(reopened.snapshot().localSetup?.authMode, 'none');
    await done();
    assert.equal(reopened.snapshot().localSetup?.authMode, 'none');
    assert.equal(reopened.snapshot().localSetup?.connectedWithoutToken, undefined);
    assert.equal(reopened.snapshot().localSetup?.operation, null);
    await local('ConfigureLocal', { endpoint: 'ws://127.0.0.1:12345', authMode: 'token' });
    await local('DisconnectLocal');
    (
      reopened as unknown as { options: { localProbe: () => Promise<boolean> } }
    ).options.localProbe = async () => false;
    // The desktop reads the revision for its connect before it hands the token over.
    const built = reopened.snapshot().localSetup?.revision ?? 0;
    assert.equal((await supply('cli', 'SupplyLocalToken', { token: canary })).outcome, 'denied');
    assert.equal(
      (await supply('desktop', 'SupplyLocalToken', { token: canary })).outcome,
      'applied',
    );
    const read = await supply('desktop', 'ReadLocalToken', {});
    assert.deepEqual(read.data, { kind: 'local-token', token: canary });
    const begun = await reopened.execute(
      context.command('BeginLocalConnectionInput', { consent: 'explicit' }, built),
      'local-owner',
    );
    assert.equal(begun.outcome, 'applied');
    await done();
    const connected = reopened.snapshot().localSetup;
    assert.equal(connected?.connected, true);
    assert.equal(connected?.secretConfigured, true);
    assert.equal(connected?.connectedWithoutToken, false);
    assert.equal(connected?.operation, null);
    assert.equal(JSON.stringify(reopened.snapshot()).includes(canary), false);
    // Files only: the thread tools socket lives in the home too and holds nothing at rest.
    const held = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? held(join(directory, entry.name))
          : entry.isFile() && readFileSync(join(directory, entry.name)).includes(canary)
            ? [entry.name]
            : [],
      );
    assert.deepEqual(held(reopened.home), []);
  }
});

test('Local preparation freezes every authority and refuses changed effects after reopen', async (t) => {
  for (const authority of ['guided', 'balanced', 'autopilot'] as const) {
    await t.test(authority, async (t) => {
      const context = await localControllerFixture(t, 'completed', 'none', undefined, authority);
      assert.equal(context.run.policy.policy.authority, authority);
      assert.equal(context.controller.store.intents().length, 0);

      const reopened = await context.reopen();
      const retained = reopened.store.get<Run>('run', context.run.id);
      assert(retained);
      assert.equal(retained.policy.policy.authority, authority);
      assert.equal(
        reopened.snapshot().nativeRuns.find((run) => run.runId === context.run.id)?.stage,
        'prepared',
      );
      assert.equal(reopened.store.intents().length, 0);

      const changedPolicy = {
        ...retained.policy.policy,
        effects: retained.policy.policy.effects.map((grant) =>
          grant.action === 'write-scratch' ? { ...grant, usesRemaining: 0 as const } : grant,
        ),
      };
      reopened.store.transaction(() =>
        reopened.store.put('run', retained.id, retained.revision, {
          ...retained,
          policy: { policy: changedPolicy, hash: hashCanonical(changedPolicy) },
        }),
      );
      const refused = await reopened.execute(context.start, 'local-owner');
      assert.equal(refused.outcome, 'blocked');
      assert.equal(refused.reason, 'local-start-unavailable');
      assert.equal(reopened.store.intents().length, 0);
    });
  }
});

test('a catalog read with no stored model list starts one model read and the picker lists the models it returns', async (t) => {
  const profile = {
    ...unavailableNativeProfile(),
    facts: {
      ...unavailableNativeProfile().facts,
      available: true,
      reason: 'available',
      model: fixtureModel,
      clientVersion: process.version,
    },
    client: { executable: process.execPath, version: process.version, sha256: fixtureClientHash },
    environment: { ...process.env },
    locationHash: '1'.repeat(64),
  } satisfies NativeProfileResolution;
  const phases: string[] = [];
  const { controller, command } = await setup(t, {
    nativeProfiles: () => [profile],
    nativeSpawn: (executable, args, options) => {
      const phase = args.at(-1) === 'list' ? 'features' : 'app-server';
      phases.push(phase);
      return spawn(executable, ['-e', fixture, 'success', phase], options);
    },
  });
  const openAi = async () => {
    const { data } = await controller.execute(command('ReadChatCatalog', {}), 'local-owner');
    assert(data?.kind === 'chat-catalog');
    return data.families.find((entry) => entry.family === 'openai');
  };
  // The model read starts the OpenAI client, so it runs on a device that connected OpenAI.
  controller.store.transaction(() => controller.store.markConnectedOnce('openai'));
  const ended = new Promise<unknown>((resolve) => {
    const stop = controller.subscribe((event) => {
      if (event.type !== 'chat.catalog') return;
      stop();
      resolve(event.payload);
    });
  });
  assert.deepEqual((await openAi())?.models, []);
  assert.deepEqual((await openAi())?.models, [], 'a read while one runs starts no other');
  assert.deepEqual(await ended, { family: 'openai', models: 1, reason: null });
  const stored = controller.nativeRecord('chat-model-catalog:openai', 32768).value as {
    profileId: string;
    models: unknown[];
  };
  assert.equal(stored.profileId, profile.facts.id);
  assert.deepEqual(stored.models, [
    { model: fixtureModel, efforts: ['low'], defaultEffort: 'low' },
  ]);
  const listed = await openAi();
  assert.deepEqual(
    listed?.models.map((entry) => entry.model),
    [fixtureModel],
  );
  assert.equal(listed?.defaultModel, fixtureModel);
  // One read is the feature check and one app-server. A fresh list starts nothing more.
  assert.deepEqual(phases, ['features', 'app-server']);
});

test('an acp scratch permission binds one live action and crash recovery cannot invent completion', {
  skip: runtimeOwnedByAnotherUser,
}, async (t) => {
  for (const row of [
    'approved',
    'hunk-approved',
    'hunk-after-mismatch',
    'hunk-brain-write',
    'no-change',
    'unapproved-write',
    'outside-completed',
    'denied',
    'stop',
    'eof',
    'eof-restart',
    'preflight',
    'refresh-missing',
    'refresh-stale',
    'refresh-unknown',
    'refresh-reset',
    'fresh-zero',
    'refresh-zero',
    'cooldown',
    'invalid-read',
    'unavailable',
    'active-owner',
    'unknown-owner',
    'stop-read',
    'close-read',
    'deadline-read',
    'source-read',
    'proof-read',
    'profile-read',
    'unrelated-read',
    'reserve',
    'missing-reserve',
  ] as const) {
    const hunk = row.startsWith('hunk-');
    const hunkAction = hunk || ['approved', 'denied', 'stop'].includes(row);
    const scenario =
      row === 'approved' || row === 'denied' || row === 'stop' || row === 'hunk-approved'
        ? 'hunk'
        : row === 'hunk-after-mismatch' || row === 'hunk-brain-write' || row === 'outside-completed'
          ? row
          : row === 'no-change'
            ? 'activity-locations'
            : row === 'unapproved-write'
              ? 'complete'
              : row === 'eof' || row === 'eof-restart'
                ? 'eof-cancel'
                : 'permission';
    const fixtureHome = mkdtempSync(resolve('internal/acp-controller-'));
    t.after(() => rmSync(fixtureHome, { recursive: true, force: true }));
    const executable = join(fixtureHome, programName('peer'));
    const peer = new URL('../../../../packages/testkit/src/providers/acp-peer.ts', import.meta.url)
      .href;
    writeProgram(
      executable,
      `#!${process.execPath}\nimport {runAcpPeer} from ${JSON.stringify(peer)};runAcpPeer(${JSON.stringify(scenario)},true);\n`,
      0o500,
    );
    const harness = '#!/bin/sh\nexit 99\n';
    writeFileSync(join(fixtureHome, 'localharness_external'), harness, { mode: 0o500 });
    const client = {
      executable,
      harnessSha256: createHash('sha256').update(harness).digest('hex'),
      version: '1.4.0' as const,
      signerTeamId: 'TESTTEAM01',
      sha256: createHash('sha256').update(readFileSync(executable)).digest('hex'),
    };
    const mapping = {
      client: acpClientPin(client),
      harnessSha256: client.harnessSha256,
      surface: 'config' as const,
      configId: 'mode-slot',
      valueId: 'fixture-review',
      semantics: 'request-review' as const,
      evidenceHash: 'e'.repeat(64),
    };
    let liveController: Controller | undefined;
    let interruptSetup = false;
    let setupStop: Promise<CommandResult> | undefined;
    let quotaReads = 0;
    let acpLaunches = 0;
    let profileAvailable = true;
    let quotaAction: (() => void) | undefined;
    let quotaReset = '2026-10-24T17:00:00.000Z';
    let quotaClientChanged = false;
    let quotaHome = userInfo().homedir;
    let quotaInvalid = false;
    let quotaZero = false;
    const openAiFileProfile = {
      ...unavailableNativeProfile(),
      facts: {
        ...unavailableNativeProfile().facts,
        available: true,
        reason: 'available',
        model: fixtureModel,
        clientVersion: process.version,
      },
      client: { executable: process.execPath, sha256: fixtureClientHash, version: process.version },
      environment: { ...process.env },
      locationHash: '1'.repeat(64),
    } satisfies NativeProfileResolution;
    const options: Partial<ControllerOptions> = {
      nativeProfiles: () => (row === 'approved' ? [openAiFileProfile] : []),
      googleUsageClient: () =>
        row === 'unavailable'
          ? { available: false, reason: 'client-unavailable' }
          : {
              available: true,
              reason: 'available',
              client: {
                executable: process.execPath,
                version: '1.4.0',
                sha256: quotaClientChanged ? '0'.repeat(64) : fixtureClientHash,
              },
              environment: { HOME: quotaHome },
            },
      googleUsageSpawn: (_executable, args, spawnOptions) => {
        quotaReads++;
        assert.equal(args[1], '/usage');
        assert.equal(liveController?.store.intents().length, 0);
        assert.equal(liveController?.store.googleMetadataOperations().at(-1)?.state, 'intent');
        const report = {
          status: 'SUCCESS',
          num_turns: 0,
          command: {
            data: {
              groups: [
                {
                  buckets: [
                    {
                      id: 'quota',
                      remaining_fraction: 0.8,
                      reset_time: quotaReset,
                    },
                    {
                      id: 'satellite',
                      remaining_fraction: row === 'refresh-zero' || quotaZero ? 0 : 0.7,
                      reset_time: quotaReset,
                    },
                  ],
                },
              ],
            },
          },
        };
        const child = spawn(
          process.execPath,
          [
            '-e',
            `process.stdout.write(${JSON.stringify(JSON.stringify(row === 'invalid-read' || quotaInvalid ? {} : report))})`,
          ],
          spawnOptions,
        );
        if (quotaAction) queueMicrotask(quotaAction);
        return child;
      },
      googleAcp: {
        reviewMappings: [mapping],
        toolMappings: [
          hunkAction
            ? {
                client: { ...acpClientPin(client), harnessSha256: client.harnessSha256 },
                toolTitle: 'Run replace_file_content?',
                schema: 'replace-hunk-v1',
                evidenceHash: 'f'.repeat(64),
              }
            : {
                client: acpClientPin(client),
                toolName: 'fixture-replace',
                schema: 'replace-target-v1',
                evidenceHash: 'f'.repeat(64),
              },
        ],
        spawn: (...args) => {
          acpLaunches++;
          const child = spawn(...args);
          if (interruptSetup) {
            interruptSetup = false;
            queueMicrotask(() => {
              const current = liveController?.store.googleAcpSetup();
              assert(current?.operationId);
              setupStop = liveController?.execute(
                CommandSchema.parse({
                  protocol: 1,
                  key: liveController.id('cmd'),
                  actor: { id: 'terminal', kind: 'cli' },
                  command: 'StopGoogleAcpSetup',
                  expectedRevision: current.revision,
                  payload: { profileId: 'google-acp-v1', operationId: current.operationId },
                }),
                'local-owner',
              );
            });
          }
          return child;
        },
        resolve: (proof: AcpSetupProof | null) => {
          const config = proof?.configOptions ?? null;
          const available =
            profileAvailable && !!proof?.reviewMode && proof.auth.status === 'authenticated';
          return {
            client,
            environment: { HOME: userInfo().homedir, PATH: process.env.PATH },
            facts: GoogleAcpProfileSchema.parse({
              id: 'google-acp-v1',
              family: 'google',
              displayName: 'Google ACP single-file proposal',
              clientVersion: '1.4.0',
              model: config?.model.currentValue ?? 'unknown',
              effort: config?.thoughtLevel?.currentValue ?? 'unknown',
              effortSupported: config?.thoughtLevel?.supported ?? [],
              effectiveEffort: 'unknown',
              accountClass: 'unknown',
              serviceTier: 'unknown',
              billingBasis: 'requires-user-attestation',
              qualifiedAt: null,
              creditPolicies: ['ordinary'],
              permissionModes: ['request-review'],
              maximumTaskMs: 600000,
              maximumFileBytes: 65536,
              maximumSubmissions: 1,
              available,
              reason: available ? 'qualification-pending' : 'acp-capability-missing',
              configOptions: config,
              capabilities: proof?.capabilities ?? null,
            }),
          };
        },
      },
    };
    const context = await setup(t, options);
    let controller = context.controller;
    liveController = controller;
    const { command, source, fixtures, clock, id } = context;
    const original = 'export const total = 0;\n';
    writeFileSync(join(source.directory, 'net.mjs'), original);
    git(source.directory, ['add', 'net.mjs']);
    git(source.directory, [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-m',
      'fixture target',
    ]);
    if (row === 'stop') {
      interruptSetup = true;
      const firstSetup = command(
        'InitializeGoogleAcp',
        { profileId: 'google-acp-v1', consent: 'explicit' },
        controller.store.googleAcpSetup().revision,
      );
      assert.equal(
        (await controller.execute(firstSetup, 'local-owner')).reason,
        'acp-setup-stopped',
      );
      assert.equal((await setupStop)?.outcome, 'applied');
      assert.equal(controller.store.googleAcpSetup().state, 'blocked');
      assert.equal(controller.store.googleMetadataOperations().at(-1)?.state, 'quiescent');
      assert.equal(
        (await controller.execute(firstSetup, 'local-owner')).reason,
        'acp-setup-stopped',
      );
    }
    for (const name of ['InitializeGoogleAcp', 'AuthenticateGoogleAcp', 'DiscoverGoogleAcp']) {
      const setup = controller.store.googleAcpSetup();
      const input = command(
        name,
        {
          profileId: 'google-acp-v1',
          consent: 'explicit',
          ...(name === 'InitializeGoogleAcp' ? {} : { proofId: setup.proofId }),
          ...(name === 'AuthenticateGoogleAcp' ? { method: 'oauth-personal' } : {}),
        },
        setup.revision,
      );
      const first = controller.execute(input, 'local-owner');
      const retry = controller.execute(input, 'local-owner');
      assert.deepEqual(await first, await retry);
      assert.equal((await first).outcome, 'applied', canonicalJson(await first));
      if (name === 'AuthenticateGoogleAcp') {
        assert.equal(controller.store.googleAcpSetup().state, 'discovery-required');
        assert.equal(controller.store.googleAcpSetup().auth.status, 'authenticated');
      }
      assert.equal((await controller.execute(input, 'local-owner')).outcome, 'already-applied');
    }
    assert.equal(controller.store.googleAcpSetup().state, 'ready');
    assert.equal(controller.store.googleMetadataOperations().length, row === 'stop' ? 4 : 3);
    assert(controller.store.googleMetadataOperations().every((row) => row.state === 'quiescent'));
    const setupLaunches = acpLaunches;
    let appointedRouteId: string | undefined;
    if (row === 'reserve' || row === 'missing-reserve') {
      appointedRouteId = id('rte');
      await controller.close();
      controller = new Controller({
        ...options,
        home: context.controller.home,
        now: clock.now,
        id: (prefix) => (prefix === 'rte' ? (appointedRouteId as string) : id(prefix)),
      });
      liveController = controller;
    }
    const task = TaskSchema.parse((await controller.execute(context.draft, 'local-owner')).entity);
    const policy = {
      ...fixtures.policy,
      quality: 'quick',
      ...(row === 'fresh-zero'
        ? { unknownUsage: { rule: 'fixed-allowance', allowance: { launches: 10, minutes: 5 } } }
        : {}),
      methods: [{ id: 'keep-it-simple', cycles: 1, reviewerRole: 'reviewer' }],
      reserves: appointedRouteId
        ? [
            {
              routeId: appointedRouteId,
              windowId: row === 'missing-reserve' ? 'missing' : 'quota',
              value: 25,
              unit: 'percent',
            },
          ]
        : [],
      limits: { attempts: 4, minutes: 5, concurrency: 1 },
      effects: fixtures.policy.effects.map((grant) => ({ ...grant, taskId: task.id })),
    };
    const prepareAcpTask = (
      target: ReturnType<typeof TaskSchema.parse>,
      maximumTaskMs?: 300000 | 600000,
      minutes = 5,
      contextLines?: { start: number; end: number },
    ) =>
      command(
        'PrepareNativeRun',
        {
          taskId: target.id,
          profileId: 'google-acp-v1',
          ...(maximumTaskMs === undefined ? {} : { maximumTaskMs }),
          ...(contextLines === undefined ? {} : { contextLines }),
          proofId: controller.store.googleAcpSetup().proofId,
          modelId: 'fixture-model',
          thoughtLevelId: 'fixture-low',
          targetPath: 'net.mjs',
          consent: 'explicit',
          permissionMode: 'request-review',
          billingAttestation: {
            source: 'user-attested',
            subscriptionLoginConfirmed: true,
            paidExtraUsageDisabled: true,
            quotaAccountConfirmed: true,
          },
          policy: {
            ...policy,
            limits: { ...policy.limits, minutes },
            effects: policy.effects.map((grant) => ({ ...grant, taskId: target.id })),
          },
        },
        target.revision,
      );
    if (row === 'approved') {
      const frozen: { runId: string; maximumTaskMs: number }[] = [];
      for (const maximumTaskMs of [undefined, 300000, 600000] as const) {
        const deadlineTask = TaskSchema.parse(
          (
            await controller.execute(
              command(
                'CreateTask',
                {
                  projectId: task.projectId,
                  title: `Saved deadline ${maximumTaskMs ?? 'default'}`,
                  outcome: task.outcome,
                  criteria: task.criteria,
                },
                0,
              ),
              'local-owner',
            )
          ).entity,
        );
        if (maximumTaskMs === 600000) {
          const before = controller.snapshot();
          assert.equal(
            (await controller.execute(prepareAcpTask(deadlineTask, maximumTaskMs), 'local-owner'))
              .outcome,
            'blocked',
          );
          assert.deepEqual(controller.snapshot(), before);
        }
        const result = await controller.execute(
          prepareAcpTask(deadlineTask, maximumTaskMs, 10),
          'local-owner',
        );
        assert.equal(result.outcome, 'applied');
        const run = RunSchema.parse(result.entity);
        frozen.push({ runId: run.id, maximumTaskMs: maximumTaskMs ?? 300000 });
        for (const saved of frozen)
          assert.equal(
            controller.snapshot().nativeRuns.find((value) => value.runId === saved.runId)
              ?.maximumTaskMs,
            saved.maximumTaskMs,
          );
      }
      const contextTask = TaskSchema.parse(
        (
          await controller.execute(
            command(
              'CreateTask',
              {
                projectId: task.projectId,
                title: 'Bind an initial target context window',
                outcome: task.outcome,
                criteria: task.criteria,
              },
              0,
            ),
            'local-owner',
          )
        ).entity,
      );
      const beforeContext = controller.snapshot();
      assert.equal(
        (
          await controller.execute(
            prepareAcpTask(contextTask, undefined, 5, { start: 1, end: 99999 }),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
      assert.deepEqual(controller.snapshot(), beforeContext);
      const windowCommand = prepareAcpTask(contextTask, undefined, 5, { start: 1, end: 1 });
      const noConsent = command(
        'PrepareNativeRun',
        {
          ...(windowCommand.payload as Record<string, unknown>),
          consent: 'saved',
        },
        contextTask.revision,
      );
      assert.equal((await controller.execute(noConsent, 'local-owner')).outcome, 'blocked');
      assert.deepEqual(controller.snapshot(), beforeContext);
      // A project that commits a hook of Google's client gets no run, since the client would run it.
      mkdirSync(join(source.directory, '.agents'));
      writeFileSync(join(source.directory, '.agents/hooks.json'), '{}');
      const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test'];
      git(source.directory, ['add', '.agents']);
      git(source.directory, [...identity, 'commit', '-m', 'fixture hook']);
      const hooked = prepareAcpTask(contextTask, undefined, 5, { start: 1, end: 1 });
      const held = await controller.execute(hooked, 'local-owner');
      assert.equal(held.reason, 'acp-project-runs-files');
      assert.match(held.next ?? '', /^Google's client runs \.agents\/hooks\.json /);
      assert.deepEqual(controller.snapshot(), beforeContext);
      git(source.directory, ['reset', '--hard', 'HEAD~1']);
      const contextResult = await controller.execute(windowCommand, 'local-owner');
      assert.equal(contextResult.outcome, 'applied');
      const contextRun = RunSchema.parse(contextResult.entity);
      assert.deepEqual(
        controller.snapshot().nativeRuns.find((value) => value.runId === contextRun.id)
          ?.contextLines,
        { start: 1, end: 1 },
      );
      const currentContextTask = controller
        .snapshot()
        .tasks.find((value) => value.id === contextTask.id) as typeof contextTask;
      const beforeChangedContext = controller.snapshot();
      const changedWindow = prepareAcpTask(currentContextTask, undefined, 5);
      assert.equal(
        (
          await controller.execute(
            {
              ...changedWindow,
              payload: { ...(changedWindow.payload as Record<string, unknown>), consent: 'saved' },
            },
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
      assert.deepEqual(controller.snapshot(), beforeChangedContext);
      for (const saved of frozen)
        assert.equal(
          Object.hasOwn(
            controller.snapshot().nativeRuns.find((value) => value.runId === saved.runId) ?? {},
            'contextLines',
          ),
          false,
        );
      assert.equal(controller.store.intents().length, 0);
      assert.equal(acpLaunches, setupLaunches);
      for (const change of [
        'same',
        'client',
        'home',
        'setup',
        'reader',
        'attempt',
        'authority',
        'active',
        'unknown',
        'stale',
        'reset',
        'zero',
        'failed',
        'restart',
      ]) {
        clock.advance(60001);
        quotaZero = change === 'zero';
        quotaReset = new Date(
          Date.parse(clock.now()) + (change === 'reset' ? 0 : 3600000),
        ).toISOString();
        const read = controller.refreshGoogleUsage('start');
        assert(read);
        assert.equal((await read).outcome, 'applied', change);
        const reader = controller.store.googleUsageReader();
        const setup = controller.store.googleAcpSetup();
        const originalReport = controller.store
          .list<Observation>('window')
          .filter((window) => window.observedAt === reader.last_observed_at);
        const originalRoute = originalReport[0]?.routeId;
        const buckets = originalReport.filter((window) => window.routeId === originalRoute);
        assert.equal(buckets.length, 2);
        const blocker = id('cmd');
        if (change === 'client') quotaClientChanged = true;
        if (change === 'home') quotaHome = join(userInfo().homedir, 'changed');
        if (change === 'stale') clock.advance(300001);
        if (change === 'failed') {
          clock.advance(60001);
          quotaInvalid = true;
          assert.equal((await controller.refreshGoogleUsage('start'))?.reason, 'usage-read-failed');
          quotaInvalid = false;
        }
        controller.store.transaction(() => {
          if (change === 'setup')
            controller.store.putGoogleAcpSetup({ ...setup, revision: setup.revision + 1 });
          if (change === 'reader')
            controller.store.recordGoogleUsageObservation(
              new Date(Date.parse(clock.now()) + 1).toISOString(),
            );
          if (change === 'attempt')
            controller.store.recordGoogleUsageAttempt(
              new Date(Date.parse(clock.now()) - 1).toISOString(),
            );
          if (change === 'authority')
            controller.store.db
              .prepare('UPDATE google_usage_reader SET authority_revision=authority_revision+1')
              .run();
          if (change === 'active' || change === 'unknown') {
            controller.store.beginGoogleMetadata(
              blocker,
              'usage',
              reader.authority_revision,
              clock.now(),
            );
            if (change === 'unknown') controller.store.unknownGoogleMetadata(blocker);
          }
        });
        if (change === 'restart') {
          await controller.close();
          controller = new Controller({ ...options, home: controller.home, now: clock.now, id });
          liveController = controller;
        }
        const target = TaskSchema.parse(
          (
            await controller.execute(
              command(
                'CreateTask',
                {
                  projectId: task.projectId,
                  title: `Quota attachment ${change}`,
                  outcome: task.outcome,
                  criteria: task.criteria,
                },
                0,
              ),
              'local-owner',
            )
          ).entity,
        );
        const before = controller.store.googleUsageReader();
        const reads = quotaReads;
        const result = await controller.execute(prepareAcpTask(target), 'local-owner');
        assert.equal(result.outcome, 'applied', canonicalJson(result));
        const prepared = RunSchema.parse(result.entity);
        const attached = controller.store
          .list<Observation>('window')
          .filter((window) => window.routeId === prepared.roles[0].routeId);
        assert.deepEqual(
          attached,
          ['same', 'zero'].includes(change)
            ? buckets.map((window) => ({ ...window, routeId: prepared.roles[0].routeId }))
            : [],
          change,
        );
        assert.deepEqual(controller.store.googleUsageReader(), before, change);
        assert.equal(quotaReads, reads, change);
        if (change === 'zero') {
          assert.equal(
            (
              await controller.execute(
                command(
                  'StartRun',
                  {
                    taskId: target.id,
                    runId: prepared.id,
                  },
                  taskRevision(controller, target.id),
                ),
                'local-owner',
              )
            ).reason,
            'capacity-unavailable',
          );
          assert.equal(quotaReads, reads);
          assert.equal(controller.store.intents().length, 0);
        }
        quotaClientChanged = false;
        quotaHome = userInfo().homedir;
        quotaZero = false;
        controller.store.transaction(() => {
          if (change === 'setup') controller.store.putGoogleAcpSetup(setup);
          if (change === 'authority')
            controller.store.db
              .prepare('UPDATE google_usage_reader SET authority_revision=?')
              .run(reader.authority_revision);
          // Remove only the injected blocker after proving attachment refused it.
          if (change === 'active' || change === 'unknown')
            controller.store.db
              .prepare('DELETE FROM google_metadata_operations WHERE command_id=?')
              .run(blocker);
        });
      }
      clock.advance(60001);
      quotaReset = new Date(Date.parse(clock.now()) + 3600000).toISOString();
      assert.equal((await controller.refreshGoogleUsage('start'))?.outcome, 'applied');
    }
    const preparationQuotaReads = quotaReads;
    const prepared = await controller.execute(prepareAcpTask(task), 'local-owner');
    assert.equal(prepared.outcome, 'applied', canonicalJson(prepared));
    const run = RunSchema.parse(prepared.entity);
    const start = () =>
      command('StartRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id));
    quotaReset = new Date(Date.parse(clock.now()) + 3600000).toISOString();
    const autoRefresh = ![
      'approved',
      'denied',
      'stop',
      'eof',
      'eof-restart',
      'preflight',
      'fresh-zero',
      'reserve',
    ].includes(row);
    controller.store.transaction(() => {
      controller.store.recordGoogleUsageObservation(clock.now());
      const observation = {
        routeId: run.roles[0].routeId,
        windowId: 'quota',
        kind: 'weekly',
        remaining:
          row === 'refresh-unknown'
            ? null
            : { value: row === 'fresh-zero' ? 0 : row === 'reserve' ? 20 : 80, unit: 'percent' },
        resetsAt: row === 'refresh-reset' ? clock.now() : quotaReset,
        observedAt:
          autoRefresh && row !== 'refresh-unknown' && row !== 'refresh-reset'
            ? new Date(Date.parse(clock.now()) - 300001).toISOString()
            : clock.now(),
        source: 'client',
        confidence: 'reported',
      };
      if (row !== 'refresh-missing' && row !== 'refresh-zero')
        controller.store.put('window', `${run.roles[0].routeId}/quota`, 0, observation);
      if (row === 'fresh-zero')
        controller.store.put('window', `${run.roles[0].routeId}/old`, 0, {
          ...observation,
          windowId: 'old',
          remaining: null,
        });
      if (row === 'cooldown' || row === 'approved')
        controller.store.recordGoogleUsageAttempt(clock.now());
      if (row === 'active-owner' || row === 'unknown-owner') {
        const key = id('cmd');
        controller.store.beginGoogleMetadata(
          key,
          'usage',
          controller.store.googleUsageReader().authority_revision,
          clock.now(),
        );
        if (row === 'unknown-owner') controller.store.unknownGoogleMetadata(key);
      }
    });
    let closeDuringRead: Promise<void> | undefined;
    let cancellation: Promise<unknown> | undefined;
    if (
      [
        'stop-read',
        'close-read',
        'deadline-read',
        'source-read',
        'proof-read',
        'profile-read',
      ].includes(row)
    )
      quotaAction = () => {
        if (row === 'stop-read')
          cancellation = controller.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: run.id },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          );
        if (row === 'close-read') closeDuringRead = Promise.resolve(controller.close());
        if (row === 'deadline-read') clock.advance(30001);
        if (row === 'profile-read') profileAvailable = false;
        if (row === 'source-read')
          writeFileSync(join(source.directory, 'net.mjs'), 'source changed');
        if (row === 'proof-read')
          controller.store.transaction(() => {
            const setup = controller.store.googleAcpSetup();
            controller.store.putGoogleAcpSetup({ ...setup, revision: setup.revision + 1 });
          });
      };
    if (row === 'unrelated-read') {
      let pendingStart: Promise<CommandResult> | undefined;
      let pendingStop: Promise<CommandResult> | undefined;
      quotaAction = () => {
        pendingStart = controller.execute(start(), 'local-owner');
        pendingStop = controller.execute(
          command('StopRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
          'local-owner',
        );
      };
      const manual = await controller.execute(
        command('ObserveUsage', { family: 'google' }, 0),
        'local-owner',
      );
      assert.equal(manual.outcome, 'applied');
      assert.equal((await pendingStop)?.outcome, 'applied');
      assert.notEqual((await pendingStart)?.outcome, 'applied');
      assert.equal(controller.store.intents().length, 0);
      assert.equal(controller.store.googleMetadataOperations().at(-1)?.state, 'quiescent');
      assert.equal(quotaReads, 1);
      assert.equal(acpLaunches, setupLaunches);
      await controller.close();
      continue;
    }
    const blockedRows = [
      'fresh-zero',
      'reserve',
      'refresh-zero',
      'missing-reserve',
      'cooldown',
      'invalid-read',
      'unavailable',
      'active-owner',
      'unknown-owner',
      'stop-read',
      'close-read',
      'deadline-read',
      'source-read',
      'proof-read',
      'profile-read',
    ];
    if (blockedRows.includes(row)) {
      const before = controller.snapshot().usage;
      const input = start();
      const first = controller.execute(input, 'local-owner');
      const repeated = controller.execute(input, 'local-owner');
      const refused = await first;
      assert.deepEqual(await repeated, refused);
      assert.notEqual(refused.outcome, 'applied', row);
      if (cancellation) await cancellation;
      if (closeDuringRead) {
        await closeDuringRead;
        controller = new Controller({
          ...options,
          home: context.controller.home,
          now: clock.now,
          id,
        });
        liveController = controller;
      }
      assert.equal(controller.store.intents().length, 0, row);
      assert.equal(acpLaunches, setupLaunches, row);
      assert.equal(controller.store.receipt(input.key)?.hash, hashCanonical(input));
      assert.deepEqual(await controller.execute(input, 'local-owner'), refused);
      assert.equal(
        quotaReads,
        [
          'fresh-zero',
          'reserve',
          'cooldown',
          'unavailable',
          'active-owner',
          'unknown-owner',
        ].includes(row)
          ? 0
          : 1,
        row,
      );
      if (['invalid-read', 'unavailable', 'cooldown', 'stop-read', 'close-read'].includes(row))
        assert.deepEqual(controller.snapshot().usage, before, row);
      if (['invalid-read', 'unavailable', 'stop-read', 'close-read'].includes(row))
        assert.equal(controller.store.googleUsageReader().last_attempt_at, context.clock.now());
      if (row === 'invalid-read' || row === 'unavailable') {
        const beforeRetry = quotaReads;
        assert.equal(
          (await controller.execute(start(), 'local-owner')).reason,
          'usage-reader-cooldown',
        );
        assert.equal(quotaReads, beforeRetry);
      }
      if (row === 'unknown-owner') {
        await controller.close();
        controller = new Controller({
          ...options,
          home: context.controller.home,
          now: clock.now,
          id,
        });
        liveController = controller;
        assert.equal(
          (await controller.execute(start(), 'local-owner')).reason,
          'google-ownership-unknown',
        );
        assert.equal(quotaReads, 0);
      }
      if (row === 'cooldown') assert.equal(refused.reason, 'usage-reader-cooldown');
      if (row === 'unknown-owner') assert.equal(refused.reason, 'google-ownership-unknown');
      if (row === 'active-owner') assert.equal(refused.reason, 'google-operation-active');
      if (row === 'deadline-read') assert.equal(refused.reason, 'acp-start-deadline');
      await controller.close();
      continue;
    }
    if (row === 'preflight') {
      const input = start();
      const pending = controller.execute(input, 'local-owner');
      assert.equal(
        (
          await controller.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: run.id },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          )
        ).outcome,
        'applied',
      );
      const refused = await pending;
      assert.notEqual(refused.outcome, 'applied');
      assert.deepEqual(await controller.execute(input, 'local-owner'), refused);
      assert.equal(
        (
          await controller.execute(
            { ...input, payload: { taskId: task.id, runId: id('run') } },
            'local-owner',
          )
        ).reason,
        'idempotency-key-reused',
      );
      assert.equal(controller.store.intents().length, 0);
      assert.equal(controller.store.receipt(input.key)?.hash, hashCanonical(input));
      await controller.close();
      continue;
    }
    const permission = Promise.withResolvers<Approval>();
    const readyToCancel = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<string>();
    const off = controller.subscribe((event) => {
      if (event.type === 'approval.requested') permission.resolve(event.payload);
      if (event.type === 'attempt.output' && event.payload.text === 'fixture-ready-to-cancel')
        readyToCancel.resolve();
      if (
        event.type === 'task.updated' &&
        ['stopped', 'interrupted', 'unknown'].includes(event.payload.state)
      )
        ended.resolve(event.payload.state);
    });
    t.after(off);
    const input = start();
    const first = controller.execute(input, 'local-owner');
    const retry = controller.execute(input, 'local-owner');
    assert.equal(
      (
        await controller.execute(
          command(
            'StopRun',
            { taskId: task.id, runId: id('run') },
            taskRevision(controller, task.id),
          ),
          'local-owner',
        )
      ).reason,
      'run-not-current',
    );
    assert.equal((await controller.execute(start(), 'local-owner')).reason, 'acp-start-preparing');
    assert.deepEqual(await first, await retry);
    assert.equal((await first).outcome, 'applied', canonicalJson(await first));
    assert.equal(quotaReads - preparationQuotaReads, autoRefresh ? 1 : 0, row);
    if (autoRefresh) {
      assert.equal(controller.store.googleMetadataOperations().at(-1)?.kind, 'usage');
      assert.equal(controller.store.googleMetadataOperations().at(-1)?.state, 'quiescent');
      assert.equal(
        controller
          .snapshot()
          .usage.filter(({ observation }) => observation.routeId === run.roles[0].routeId).length,
        2,
      );
      assert.equal(controller.store.intents().length, 1);
    }
    if (row === 'no-change' || row === 'unapproved-write' || row === 'outside-completed') {
      // A clean end_turn without an approved change closes known. Untouched scratch has
      // nothing to review; an unapproved write stays retained and unverified. A file
      // change reported complete outside scratch leaves the turn unverified the same way.
      assert.equal(await nativeWait('acp turn without change', ended.promise), 'interrupted');
      const attemptId = controller.store.intents()[0].attempt_id;
      assert(controller.store.receipt(`native-acp-terminal:${attemptId}`));
      assert.equal(controller.store.receipt(`native-acp-capture:${attemptId}`), undefined);
      assert.equal(controller.store.get<Attempt>('attempt', attemptId)?.state, 'stopped');
      const snapshot = controller.snapshot();
      if (row !== 'outside-completed')
        assert.equal(
          snapshot.candidates.some((value) => value.taskId === task.id),
          row === 'unapproved-write',
        );
      assert.equal(
        snapshot.tasks.find((value) => value.id === task.id)?.next,
        row === 'no-change'
          ? 'Native turn ended without an approved change. Nothing was captured.'
          : 'Native work is unverified. Inspect retained changes.',
      );
      assert.equal(
        controller.store.transaction(() =>
          controller.store.googleStartBlocker(run.roles[0].routeId),
        ),
        undefined,
      );
      await controller.close();
      continue;
    }
    if (row === 'eof' || row === 'eof-restart') {
      await nativeWait('acp cancellation readiness', readyToCancel.promise);
      const settled = Promise.withResolvers<void>();
      const offSettled = controller.subscribe((event) => {
        if (event.type === 'task.updated' && event.payload.state === 'interrupted')
          settled.resolve();
      });
      t.after(offSettled);
      assert.equal(
        (
          await controller.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: run.id },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          )
        ).outcome,
        'applied',
      );
      await nativeWait('acp eof settlement', settled.promise);
      const attemptId = controller.store.intents()[0].attempt_id;
      const gate = () =>
        controller.store.transaction(() =>
          controller.store.googleStartBlocker(run.roles[0].routeId),
        );
      const held = (table: string) =>
        controller.store.db
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE attempt_id=?`)
          .get(attemptId)?.n;
      const intentRow = () =>
        controller.store.intents().find((value) => value.attempt_id === attemptId);
      const recorded = controller.store.nativeProcesses(attemptId);
      const quiescentAt = recorded.at(-1)?.quiescent_at;
      assert(quiescentAt);
      // The writer exited before any terminal response and its group is absent. The turn
      // settles in the same controller with no restart or Stop, keeps its unknown outcome and
      // holds nothing.
      assert.equal(controller.store.get<Attempt>('attempt', attemptId)?.state, 'unknown');
      assert.equal(controller.store.receipt(`native-acp-terminal:${attemptId}`), undefined);
      assert.equal(controller.store.receipt(`native-acp-capture:${attemptId}`), undefined);
      assert.equal(intentRow()?.state, 'stopped');
      assert.equal(intentRow()?.finished_at, quiescentAt);
      for (const table of ['writer_leases', 'reservations']) assert.equal(held(table), 0, table);
      for (const key of ['native-submission', 'native-completion', 'native-unknown-settled'])
        assert(controller.store.receipt(`${key}:${attemptId}`), key);
      assert.deepEqual(controller.store.nativeProcesses(attemptId), recorded);
      assert(!controller.snapshot().candidates.some((value) => value.taskId === task.id));
      assert.equal(
        controller.snapshot().tasks.find((value) => value.id === task.id)?.state,
        'interrupted',
      );
      assert.equal(gate(), undefined);
      const launches = acpLaunches;
      const restart = async () => {
        await controller.close();
        controller = new Controller({
          ...options,
          home: context.controller.home,
          now: clock.now,
          id,
        });
      };
      const refusedStart = async () => {
        assert.notEqual((await controller.execute(start(), 'local-owner')).outcome, 'applied');
        assert.equal(acpLaunches, launches, 'a settled turn cannot submit again');
      };
      if (row === 'eof') {
        await refusedStart();
        await restart();
        assert.equal(controller.store.get<Attempt>('attempt', attemptId)?.state, 'unknown');
        assert.equal(gate(), undefined);
        await controller.close();
        continue;
      }
      // A crash before settlement leaves the intent open with the lease and reservations
      // held. Recovery first meets a group that is still present.
      crashBeforeSettlement(controller, attemptId);
      const holder = spawnProcess(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        detached: true,
        stdio: 'ignore',
      });
      const exited = once(holder, 'exit');
      t.after(() => holder.kill('SIGKILL'));
      const phaseGroup = (pid: number, group: number) =>
        controller.store.db
          .prepare(
            'UPDATE native_processes SET pid=?,process_group=? WHERE attempt_id=? AND sequence=0',
          )
          .run(pid, group, attemptId);
      phaseGroup(holder.pid as number, holder.pid as number);
      clock.advance(3600000);
      await restart();
      const stopUnknown = () =>
        controller.execute(
          command('StopRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
          'local-owner',
        );
      assert.equal(controller.store.get<Attempt>('attempt', attemptId)?.state, 'unknown');
      assert.equal(intentRow()?.state, 'outcome-unknown');
      assert.equal(gate(), 'google-ownership-unknown');
      for (const table of ['writer_leases', 'reservations']) assert(Number(held(table)) > 0, table);
      assert.equal((await stopUnknown()).reason, 'writer-ownership-unknown');
      assert.equal(gate(), 'google-ownership-unknown');
      assert.equal(controller.store.receipt(`native-unknown-settled:${attemptId}`), undefined);
      holder.kill('SIGKILL');
      await exited;
      phaseGroup(recorded[0].pid as number, recorded[0].process_group as number);
      // Shutdown proof is on record, so the charge stops there and not at the later Stop.
      assert.equal((await stopUnknown()).outcome, 'applied');
      assert.notEqual(clock.now(), quiescentAt);
      assert.equal(controller.store.get<Attempt>('attempt', attemptId)?.state, 'unknown');
      assert.equal(intentRow()?.finished_at, quiescentAt);
      for (const table of ['writer_leases', 'reservations']) assert.equal(held(table), 0, table);
      assert.deepEqual(controller.store.nativeProcesses(attemptId), recorded);
      assert.equal(controller.store.receipt(`native-acp-terminal:${attemptId}`), undefined);
      assert.equal(gate(), undefined);
      await refusedStart();
      // Recovery without a recorded closure charges through the attempt limit and the cleanup
      // reserve, not through the hour the controller was down.
      crashBeforeSettlement(controller, attemptId);
      controller.store.db
        .prepare(
          "UPDATE native_processes SET state='owned',quiescent_at=NULL WHERE attempt_id=? AND sequence=0",
        )
        .run(attemptId);
      clock.advance(3600000);
      await restart();
      assert.equal(controller.store.get<Attempt>('attempt', attemptId)?.state, 'unknown');
      assert.equal(intentRow()?.state, 'stopped');
      const admittedAt = Date.parse(intentRow()?.admitted_at as string);
      assert.equal(intentRow()?.finished_at, new Date(admittedAt + 300000 + 60000).toISOString());
      for (const table of ['writer_leases', 'reservations']) assert.equal(held(table), 0, table);
      assert(controller.store.receipt(`native-unknown-settled:${attemptId}`));
      assert.equal(controller.store.receipt(`native-acp-terminal:${attemptId}`), undefined);
      assert.equal(controller.store.receipt(`native-acp-capture:${attemptId}`), undefined);
      assert(!controller.snapshot().candidates.some((value) => value.taskId === task.id));
      assert.equal(
        controller.snapshot().tasks.find((value) => value.id === task.id)?.state,
        'interrupted',
      );
      assert.equal(gate(), undefined);
      await refusedStart();
      await controller.close();
      continue;
    }
    const approval = await nativeWait(
      `acp permission/${row}`,
      Promise.race([
        permission.promise,
        ended.promise.then((state) => {
          throw new Error(`ACP fixture ended ${state} before requesting permission for ${row}.`);
        }),
      ]),
    );
    assert.equal(approval.action, 'write-scratch');
    assert.equal(approval.target, 'net.mjs');
    assert.equal(approval.acpTarget?.kind, 'allow_once');
    const action = JSON.parse(approval.consequence);
    const expectedContent = 'export const total = 1;\n';
    assert.equal(action.type, hunkAction ? 'replace-hunk' : 'replace-target');
    assert.equal(action.oldText, hunkAction ? '0' : original);
    assert.equal(action.newText, hunkAction ? '1' : expectedContent);
    if (hunkAction) {
      assert.equal(action.baseHash, createHash('sha256').update(original).digest('hex'));
      assert.equal(action.afterHash, createHash('sha256').update(expectedContent).digest('hex'));
      assert.equal(action.mode, '100644');
    }
    assert(Buffer.byteLength(approval.consequence) <= 4096);
    const {
      requester: _requester,
      consequence: _consequence,
      status: _status,
      ...binding
    } = approval;
    const resolveApproval = (value: unknown = binding) =>
      command(
        'ResolveApproval',
        { binding: value, decision: 'approved' },
        taskRevision(controller, task.id),
      );
    assert.equal(
      (
        await controller.execute(
          resolveApproval({
            ...binding,
            acpTarget: { ...binding.acpTarget, kind: 'allow_always' },
          }),
          'local-owner',
        )
      ).outcome,
      'unsupported',
    );
    assert.equal(
      (
        await controller.execute(
          resolveApproval({ ...binding, generation: binding.generation + 1 }),
          'local-owner',
        )
      ).outcome,
      'denied',
    );
    const intent = controller.store.intents()[0];
    assert.equal(controller.store.nativeProfileId(intent.attempt_id), 'google-acp-v1');
    assert.deepEqual(
      controller.store.nativeProcesses(intent.attempt_id).map((phase) => phase.phase),
      ['google-acp-task'],
    );
    writeFileSync(join(intent.scratch_path, 'net.mjs'), 'changed');
    assert.equal((await controller.execute(resolveApproval(), 'local-owner')).outcome, 'blocked');
    writeFileSync(join(intent.scratch_path, 'net.mjs'), original);
    if (row !== 'approved' && !hunk) {
      const terminal = Promise.withResolvers<void>();
      const offTerminal = controller.subscribe((event) => {
        if (
          event.type === 'task.updated' &&
          ['interrupted', 'unknown', 'stopped'].includes(event.payload.state)
        )
          terminal.resolve();
      });
      t.after(offTerminal);
      const ending =
        row === 'denied'
          ? command(
              'ResolveApproval',
              { binding, decision: 'denied' },
              taskRevision(controller, task.id),
            )
          : command(
              'StopRun',
              { taskId: task.id, runId: run.id },
              taskRevision(controller, task.id),
            );
      assert.equal((await controller.execute(ending, 'local-owner')).outcome, 'applied');
      await nativeWait(`acp ${row}`, terminal.promise);
      assert.equal(controller.store.receipt(`native-acp-capture:${intent.attempt_id}`), undefined);
      await controller.close();
      controller = new Controller({
        ...options,
        home: context.controller.home,
        now: clock.now,
        id,
      });
      assert.equal(controller.store.get<Attempt>('attempt', intent.attempt_id)?.state, 'stopped');
      assert.equal(controller.store.intents().length, 1);
      assert.equal(
        controller.store.get<Approval>('approval', approval.approvalId)?.status,
        'denied',
      );
      assert.equal(readFileSync(join(source.directory, 'net.mjs'), 'utf8'), original);
      await controller.close();
      continue;
    }
    const sealed = nativeCandidate(controller);
    assert.equal((await controller.execute(resolveApproval(), 'local-owner')).outcome, 'applied');
    await nativeWait('acp capture', sealed);
    assert.equal(controller.store.intents().length, 1);
    if (row === 'hunk-after-mismatch') {
      assert.equal(controller.store.receipt(`native-acp-capture:${intent.attempt_id}`), undefined);
      assert.equal(controller.snapshot().tasks[0].state, 'interrupted');
      assert.equal(
        controller.store.get<Approval>('approval', approval.approvalId)?.status,
        'approved',
      );
      assert.equal(controller.store.get<Attempt>('attempt', intent.attempt_id)?.state, 'stopped');
      assert.equal(readFileSync(join(source.directory, 'net.mjs'), 'utf8'), original);
      assert.equal(
        readFileSync(join(intent.scratch_path, 'net.mjs'), 'utf8'),
        'export const total = 2;\n',
      );
      await controller.close();
      controller = new Controller({
        ...options,
        home: context.controller.home,
        now: clock.now,
        id,
      });
      assert.equal(controller.store.receipt(`native-acp-capture:${intent.attempt_id}`), undefined);
      assert.equal(controller.store.get<Attempt>('attempt', intent.attempt_id)?.state, 'stopped');
      assert.equal(controller.snapshot().tasks[0].state, 'interrupted');
      assert.equal(controller.store.intents().length, 1);
      await controller.close();
      continue;
    }
    const completionArtifact = controller.store.receipt(`native-completion:${intent.attempt_id}`)
      ?.result.entity as Artifact;
    const completion = JSON.parse(
      new ArtifactFiles(join(controller.home, 'artifacts'))
        .read(completionArtifact.hash)
        .toString(),
    );
    assert.equal(completion.reason, null);
    assert.equal(completion.quiescent, true);
    assert.equal(completion.diagnostic, null);
    assert.equal(completion.exitCode, 0);
    assert.equal(completion.signal, null);
    assert(completion.stdoutBytes > 0);
    assert.equal(completion.stderrBytes, 0);
    assert.equal(completion.trailingUpdates, 0);
    // The rejected note write is counted in the record and never became an approval.
    assert.equal(completion.rejectedOutsideWrites, row === 'hunk-brain-write' ? 1 : 0);
    if (row === 'hunk-brain-write')
      assert.equal(controller.store.list<Approval>('approval').length, 1);
    assert.equal(completion.openToolCount, 0);
    assert.deepEqual(completion.openToolKinds, []);
    assert(controller.store.receipt(`native-acp-capture:${intent.attempt_id}`));
    assert.equal(controller.snapshot().tasks[0].state, 'stopped');
    assert.equal(readFileSync(join(source.directory, 'net.mjs'), 'utf8'), original);
    assert.equal(readFileSync(join(intent.scratch_path, 'net.mjs'), 'utf8'), expectedContent);
    assert.equal((await controller.execute(input, 'local-owner')).outcome, 'already-applied');
    await controller.close();
    controller = new Controller({ ...options, home: context.controller.home, now: clock.now, id });
    assert.equal(controller.snapshot().tasks[0].state, 'stopped');
    assert.equal(controller.store.intents().length, 1);
    const currentSetup = controller.store.googleAcpSetup();
    const orphanSetup = command(
      'InitializeGoogleAcp',
      { profileId: 'google-acp-v1', consent: 'explicit' },
      currentSetup.revision,
    );
    controller.store.transaction(() => {
      controller.store.putGoogleAcpSetup({
        ...currentSetup,
        revision: currentSetup.revision + 1,
        state: 'initializing',
        operationId: orphanSetup.key,
      });
      controller.store.beginGoogleMetadata(
        orphanSetup.key,
        'acp-initialize',
        currentSetup.revision + 1,
        clock.now(),
      );
      controller.store.saveReceipt(orphanSetup.key, hashCanonical(orphanSetup), 'local-owner', {
        outcome: 'outcome-unknown',
        reason: 'acp-setup-pending',
      });
    });
    assert.equal(
      (await controller.execute(orphanSetup, 'local-owner')).reason,
      'google-ownership-unknown',
    );
    assert.equal(controller.store.googleAcpSetup().state, 'unknown');
    assert.equal(controller.store.googleMetadataOperations().at(-1)?.state, 'unknown');
    controller.store.transaction(() => {
      controller.store.db
        .prepare('DELETE FROM receipts WHERE command_key=?')
        .run(`native-acp-terminal:${intent.attempt_id}`);
      const attempt = controller.store.get<Attempt>('attempt', intent.attempt_id) as Attempt;
      controller.store.put('attempt', attempt.id, attempt.revision + 1, {
        ...attempt,
        state: 'running',
        revision: attempt.revision + 1,
      });
      controller.store.db
        .prepare(
          "UPDATE launch_intents SET state='acknowledged',finished_at=NULL WHERE attempt_id=?",
        )
        .run(attempt.id);
    });
    await controller.close();
    controller = new Controller({ ...options, home: context.controller.home, now: clock.now, id });
    // Every recorded group is absent, so recovery settles the turn without inventing a
    // terminal response. The outcome stays unknown and the writer no longer holds the intent.
    // The orphan setup step above recorded no group, so startup recovery leaves it holding the
    // gate on its own: it may have spawned a process the journal cannot name.
    assert.equal(controller.store.googleMetadataOperations().at(-1)?.state, 'unknown');
    assert.equal(controller.store.googleAcpSetup().state, 'unknown');
    assert.equal(controller.store.get<Attempt>('attempt', intent.attempt_id)?.state, 'unknown');
    assert.equal(controller.store.receipt(`native-acp-terminal:${intent.attempt_id}`), undefined);
    assert(controller.store.receipt(`native-unknown-settled:${intent.attempt_id}`));
    assert.equal(
      controller.store.intents().find((value) => value.attempt_id === intent.attempt_id)?.state,
      'stopped',
    );
    assert.equal(controller.store.intents().filter((value) => value.state !== 'stopped').length, 0);
    await controller.close();
  }
});

test('native connection checks retain ownership without blocking unrelated tasks', async (t) => {
  const { AnthropicNativeProfileSchema } = await import('@crewkite/contracts');
  let launches = 0;
  let child: import('node:child_process').ChildProcessWithoutNullStreams | undefined;
  const signals = mkdtempSync(join(tmpdir(), 'ck-connection-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  const go = join(signals, 'go');
  const ready = Promise.withResolvers<void>();
  const base = unavailableNativeProfile();
  const profile = {
    ...base,
    facts: AnthropicNativeProfileSchema.parse({
      ...base.facts,
      id: 'anthropic-file-v1',
      family: 'anthropic',
      accountClass: 'unknown',
      serviceTier: 'unknown',
      creditPolicies: ['ordinary'],
      effort: 'medium',
      effectiveEffort: 'unknown',
      billingBasis: 'requires-user-attestation',
      maximumFileBytes: 65536,
      available: true,
      reason: 'qualification-pending',
    }),
    client: { executable: process.execPath, sha256: fixtureClientHash, version: process.version },
    environment: { ...process.env },
    locationHash: '2'.repeat(64),
  } satisfies NativeProfileResolution;
  const options: Partial<ControllerOptions> = {
    nativeProfiles: () => [profile],
    nativeSpawn: (_executable, args, spawnOptions) => {
      assert.deepEqual(args, ['auth', 'status']);
      launches++;
      const ownedChild = spawn(
        process.execPath,
        [
          '-e',
          `
        const {MessageChannel}=require('node:worker_threads');
        const channel=new MessageChannel();channel.port1.on('message',()=>{});
        const wait = setInterval(() => {
          if (!require('node:fs').existsSync(${JSON.stringify(go)})) return;
          clearInterval(wait);
          ${nativeSubscriptionFixture(args, { content: '' })}
          setImmediate(()=>process.exit(0));
        }, 10);
        process.stderr.write('ready');
        process.stdin.resume();
      `,
        ],
        spawnOptions,
      );
      child = ownedChild;
      ownedChild.stderr.once('data', () => ready.resolve());
      return ownedChild;
    },
  };
  let controller: Controller;
  const context = await setup(t, options, () => controller.close());
  controller = context.controller;
  const input = context.command(
    'CheckNativeConnection',
    { family: 'anthropic', consent: 'explicit' },
    0,
  );
  const pending = controller.execute(input, 'local-owner');
  await ready.promise;
  assert.equal(controller.snapshot().nativeConnections[0]?.state, 'checking');
  assert.equal(
    (await controller.execute({ ...context.draft, key: input.key }, 'local-owner')).outcome,
    'denied',
  );
  assert.equal((await controller.execute(context.draft, 'local-owner')).outcome, 'applied');
  assert.equal(
    (
      await controller.execute(
        context.command('CheckNativeConnection', input.payload, 0),
        'local-owner',
      )
    ).outcome,
    'blocked',
  );
  assert.ok(child);
  // A file answers the fixture, because Windows has no signal a program can catch.
  writeFileSync(go, '');
  assert.equal((await pending).outcome, 'applied');
  const status = controller.snapshot().nativeConnections[0];
  assert.ok(status);
  assert.equal(status.state, 'signed-in');
  assert.equal(status.billing, 'unknown');
  assert.equal(status.quota, 'unknown');
  assert.equal(status.qualified, false);
  assert.equal(JSON.stringify(status).includes('discard'), false);
  assert.equal((await controller.execute(input, 'local-owner')).outcome, 'already-applied');
  assert.equal(launches, 1);
  const owned = controller.store.db
    .prepare("SELECT command_key FROM receipts WHERE command_key LIKE 'native-connection:%:owned'")
    .all();
  assert.equal(owned.length, 1);
  controller.store.db
    .prepare('DELETE FROM receipts WHERE command_key=? OR command_key=?')
    .run(input.key, `native-connection:${input.key}:complete`);
  await controller.close();
  controller = new Controller({
    ...options,
    home: join(context.directory, 'home'),
    now: context.clock.now,
    id: context.id,
  });
  const recoveredSnapshot = await controller.execute(
    context.command('GetSnapshot', {}),
    'local-owner',
  );
  assert.equal(recoveredSnapshot.data?.kind, 'snapshot');
  if (recoveredSnapshot.data?.kind !== 'snapshot') throw Error('Expected recovered snapshot.');
  assert.equal(recoveredSnapshot.data.snapshot.nativeConnections[0]?.state, 'blocked');
  assert.equal(
    (await controller.execute(input, 'local-owner')).reason,
    'anthropic-connection-interrupted',
  );
  assert.equal(launches, 1);
  // Retain only the pre-spawn intent, as a crash can leave it without closure proof.
  controller.store.db
    .prepare(
      "DELETE FROM receipts WHERE command_key=? OR (command_key LIKE 'native-connection:%' AND command_key NOT LIKE '%:intent')",
    )
    .run(input.key);
  await controller.close();
  controller = new Controller({
    ...options,
    home: join(context.directory, 'home'),
    now: context.clock.now,
    id: context.id,
  });
  assert.equal(controller.snapshot().nativeConnections[0]?.state, 'unknown');
  assert.equal(
    (
      await controller.execute(
        context.command('CheckNativeConnection', input.payload, 0),
        'local-owner',
      )
    ).outcome,
    'blocked',
  );
  assert.equal(launches, 1);
  assert.equal(
    (
      await controller.execute(
        context.command(
          'CreateTask',
          { ...(context.draft.payload as Record<string, unknown>), title: 'Independent work' },
          0,
        ),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
});

test('official installation can stop and recover without blocking project work', async (t) => {
  let started = Promise.withResolvers<void>();
  let downloads = 0;
  const options: Partial<ControllerOptions> = {
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    googleAcpInstall: {
      fetch: (async (_url: unknown, init?: RequestInit) => {
        downloads++;
        assert.ok(init?.signal);
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          if (init.signal?.aborted) reject(Error('cancelled'));
          else
            init.signal?.addEventListener('abort', () => reject(Error('cancelled')), {
              once: true,
            });
        });
        throw Error('No download result was expected.');
      }) as typeof fetch,
    },
  };
  let controller: Controller;
  const context = await setup(t, options, () => controller.close());
  controller = context.controller;
  const input = context.command(
    'InstallGoogleAcp',
    { profileId: 'google-acp-v1', consent: 'explicit' },
    0,
  );
  const pending = controller.execute(input, 'local-owner');
  await started.promise;
  assert.equal(controller.snapshot().googleAcpInstall?.state, 'installing');
  assert.equal((await controller.execute(context.draft, 'local-owner')).outcome, 'applied');
  assert.equal(
    (await controller.execute({ ...context.draft, key: input.key }, 'local-owner')).outcome,
    'denied',
  );
  assert.equal(
    (
      await controller.execute(
        context.command(
          'InitializeGoogleAcp',
          { profileId: 'google-acp-v1', consent: 'explicit' },
          0,
        ),
        'local-owner',
      )
    ).reason,
    'google-install-active',
  );
  const stop = context.command(
    'StopGoogleAcpInstall',
    { profileId: 'google-acp-v1', operationId: input.key },
    0,
  );
  const result = await controller.execute(stop, 'local-owner');
  assert.equal(result.data?.kind, 'google-acp-install');
  assert.equal(result.reason, 'cancelled');
  await pending;
  assert.equal(controller.snapshot().googleAcpInstall?.state, 'blocked');
  assert.equal((await controller.execute(input, 'local-owner')).reason, 'cancelled');
  assert.equal(downloads, 1);
  controller.store.db
    .prepare('DELETE FROM receipts WHERE command_key=? OR (command_key LIKE ? AND command_key<>?)')
    .run(input.key, `google-acp-install:${input.key}:%`, `google-acp-install:${input.key}:0`);
  await controller.close();
  const reopen = () =>
    new Controller({
      ...options,
      home: join(context.directory, 'home'),
      now: context.clock.now,
      id: context.id,
    });
  controller = reopen();
  const snapshot = await controller.execute(context.command('GetSnapshot', {}), 'local-owner');
  if (snapshot.data?.kind !== 'snapshot') throw Error('Expected installation snapshot.');
  assert.equal(snapshot.data.snapshot.googleAcpInstall?.reason, 'google-install-interrupted');
  assert.equal(
    (await controller.execute(input, 'local-owner')).reason,
    'google-install-interrupted',
  );
  assert.equal(downloads, 1);
  started = Promise.withResolvers<void>();
  const fresh = controller.execute(
    context.command('InstallGoogleAcp', input.payload, 0),
    'local-owner',
  );
  await started.promise;
  await controller.close();
  assert.equal((await fresh).reason, 'cancelled');
  controller = reopen();
  assert.equal(controller.snapshot().googleAcpInstall?.state, 'blocked');
  assert.equal(downloads, 2);
});
