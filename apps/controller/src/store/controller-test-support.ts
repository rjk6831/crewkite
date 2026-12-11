import assert from 'node:assert/strict';
import type { SpawnOptionsWithoutStdio, spawn as spawnProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import {
  type Approval,
  type Artifact,
  ArtifactSchema,
  type Attempt,
  type CheckResult,
  canonicalJson,
  type Run,
  RunSchema,
  type Task,
  TaskSchema,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import type { createDemoFixtures } from '@crewkite/testkit';
import { syntheticCheckDefinition, writeChallengeSolution } from '@crewkite/testkit/repository';
import { ArtifactFiles } from '../artifacts/index.ts';
import { Controller, type ControllerOptions } from '../commands/controller.ts';
import { biomePackageName } from '../host/biome-package.ts';
import { spawnCheckChild as spawn } from '../host/check-ownership.ts';
import { refValue } from '../host/publication.ts';
import { git, inspectSource, readFiles } from '../host/source.ts';
import { defaultSchedule, type Schedule } from '../host/worker.ts';
import { localStructuredOutput } from '../providers/local/profile.ts';
import {
  type NativeProfileResolution,
  unavailableNativeProfile,
} from '../providers/openai/profile.ts';
import { fixture, fixtureModel } from '../providers/openai/replacement-fixture.ts';
import {
  binding,
  fixtureClientHash,
  nativeSetup,
  nativeWait,
  setup,
} from './controller-fixture.ts';

// A crash before settlement leaves the intent open, the lease and reservation held, the attempt
// running and no settlement record. The rows below rebuild exactly that from a settled attempt.
export function crashBeforeSettlement(controller: Controller, attemptId: string) {
  const { store } = controller;
  const intent = store.intents().find((value) => value.attempt_id === attemptId);
  const attempt = store.get<Attempt>('attempt', attemptId);
  const task = store.get<Task>('task', intent?.task_id ?? '');
  assert(intent && attempt && task);
  store.transaction(() => {
    store.put('attempt', attempt.id, attempt.revision + 1, {
      ...attempt,
      state: 'running',
      revision: attempt.revision + 1,
    });
    store.put('task', task.id, task.revision + 1, {
      ...task,
      state: 'running',
      revision: task.revision + 1,
    });
    store.db
      .prepare("UPDATE launch_intents SET state='acknowledged',finished_at=NULL WHERE attempt_id=?")
      .run(attemptId);
    store.db
      .prepare('INSERT INTO writer_leases(task_id,attempt_id,generation) VALUES (?,?,?)')
      .run(task.id, attemptId, intent.generation);
    store.db
      .prepare(
        "INSERT INTO reservations(attempt_id,route_id,window_id,unit,value,launches,minutes) VALUES (?,?,'held','minutes',0,1,5)",
      )
      .run(attemptId, intent.route_id);
    store.db
      .prepare('DELETE FROM receipts WHERE command_key=?')
      .run(`native-unknown-settled:${attemptId}`);
  });
}

// The verify recipe and its formatter pin the macOS arm64 toolchain.
export const macosToolchainOnly =
  process.platform !== 'darwin' && 'the verify recipe pins the macOS arm64 toolchain';

export const linuxOwnershipUnqualified =
  process.platform !== 'darwin' &&
  'Linux process ownership is unqualified: a group is not yet gone when its streams close, and an orphan that init never reaps keeps the group present';

// The native client check refuses an executable owned by another user, and these fixtures use the
// test runtime as the client.
export const runtimeOwnedByAnotherUser =
  process.getuid?.() !== statSync(process.execPath).uid &&
  'the native client check requires a runtime owned by the user running the tests';

export function installedBiome() {
  const manifest = createRequire(resolve('package.json')).resolve('@biomejs/biome/package.json');
  const platformPackage = biomePackageName();
  if (!platformPackage) throw new Error('No Biome build exists for this computer.');
  return {
    version: JSON.parse(readFileSync(manifest, 'utf8')).version as string,
    binary: join(
      dirname(createRequire(manifest).resolve(`${platformPackage}/package.json`)),
      'biome',
    ),
  };
}

// Returns the database to the shape a fresh database has at user_version 4, whatever later
// migrations added. The expected shape comes from the first four migration files applied to a
// temp database, so a new migration needs no edit here. Triggers go first, then indexes, then
// virtual tables (which take their shadow tables along), then plain tables with the tables that
// reference others dropped before the tables they reference. Foreign keys stay off meanwhile.
export function dropBeyondVersionFour(db: DatabaseSync, migrationsDirectory: string) {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-version-four-'));
  const fresh = new DatabaseSync(join(directory, 'state.sqlite'));
  try {
    for (const file of readdirSync(migrationsDirectory)
      .filter((name) => /^\d{3}-[a-z0-9-]+\.sql$/.test(name) && Number(name.slice(0, 3)) <= 4)
      .sort())
      fresh.exec(readFileSync(join(migrationsDirectory, file), 'utf8'));
    const objects = (database: DatabaseSync) =>
      database
        .prepare(
          "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
        )
        .all() as { type: string; name: string; sql: string }[];
    const kept = new Set(objects(fresh).map((object) => `${object.type}:${object.name}`));
    const extra = (type: string) =>
      objects(db).filter((object) => object.type === type && !kept.has(`${type}:${object.name}`));
    const foreignKeys = db.prepare('PRAGMA foreign_keys').get()?.foreign_keys;
    db.exec('PRAGMA foreign_keys=OFF');
    for (const trigger of extra('trigger')) db.exec(`DROP TRIGGER "${trigger.name}"`);
    for (const index of extra('index')) db.exec(`DROP INDEX "${index.name}"`);
    for (const table of extra('table').filter((object) => /^CREATE VIRTUAL/i.test(object.sql)))
      db.exec(`DROP TABLE "${table.name}"`);
    const tables = extra('table').map((object) => object.name);
    const parents = new Map(
      tables.map((name) => [
        name,
        (db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as { table: string }[]).map(
          (key) => key.table,
        ),
      ]),
    );
    while (tables.length) {
      const next = tables.findIndex(
        (name) => !tables.some((other) => other !== name && parents.get(other)?.includes(name)),
      );
      db.exec(`DROP TABLE "${tables.splice(next < 0 ? 0 : next, 1)[0]}"`);
    }
    db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`);
    db.exec('PRAGMA user_version=4');
  } finally {
    fresh.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

// Tabs differ from the layout the fixture writers produce, so their bytes carry a layout defect.
export const tabConfiguration =
  '{"formatter":{"indentStyle":"tab"},"linter":{"enabled":false},"assist":{"enabled":false}}\n';

export function commitFormatting(root: string, configuration: string) {
  writeFileSync(join(root, 'biome.json'), configuration);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ devDependencies: { '@biomejs/biome': installedBiome().version } }),
  );
  git(root, ['add', '--', 'biome.json', 'package.json']);
  git(
    root,
    ['commit', '--quiet', '-m', 'test: configure formatting', '--', 'biome.json', 'package.json'],
    undefined,
    { name: 'CrewKite fixture', email: 'fixture@example.invalid', at: '2026-10-15T17:00:00Z' },
  );
}

export function quickRoles(fixtures: ReturnType<typeof createDemoFixtures>) {
  return [
    ...fixtures.roles,
    {
      role: 'advisor' as const,
      routeId: fixtures.snapshot.routes[0].id,
      pinned: false,
      approvedFallbacks: [],
    },
  ];
}

// A loaded machine can take longer than the one second closedWithin allows a worker to close. This
// test checks what the close records, so each wait gets a minute. A worker that never closes still
// fails the assertion, and the finally block kills its group.
export const patient: Schedule = (work) => defaultSchedule(work, 60000);

export async function acceptsNativeCandidate(t: TestContext) {
  const context = await nativeSetup(t, 'google-checked', {
    identity: { name: 'Fixture owner', email: 'owner@example.invalid' },
  });
  let controller = context.controller;
  const { command, task, source, clock, appointment } = context;
  const original = inspectSource(task.projectId, source.directory);
  const index = readFileSync(join(source.directory, '.git', 'index'));
  const sentinels = source.sentinels.map((file) => ({
    ...file,
    bytes: readFileSync(join(source.directory, file.path)),
    mode: lstatSync(join(source.directory, file.path)).mode & 0o777,
  }));
  const revision = () => controller.snapshot().tasks[0].revision;
  const retained = nativeCandidate(controller);
  const handoffPolicy = {
    ...appointment.policy,
    unknownUsage: {
      rule: 'fixed-allowance' as const,
      allowance: { launches: 2, minutes: appointment.policy.limits.minutes },
    },
  };
  const handoffTargets = [
    { profileId: 'openai-file-v1', creditPolicy: 'ordinary' },
    { profileId: 'google-file-v1', creditPolicy: 'ordinary' },
  ];
  const prepared = await controller.execute(
    command(
      'PrepareNativeRun',
      {
        taskId: task.id,
        profileId: context.reviewerProfile.facts.id,
        targetPath: 'net.mjs',
        policy: handoffPolicy,
        handoffTargets,
        consent: 'explicit',
      },
      revision(),
    ),
    'local-owner',
  );
  assert.equal(prepared.outcome, 'applied');
  const run = RunSchema.parse(prepared.entity);
  assert.equal(
    (
      await controller.execute(
        command(
          'StartRun',
          {
            taskId: task.id,
            runId: run.id,
          },
          revision(),
        ),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
  await context.wait('native acceptance candidate', retained);
  const firstIntent = controller.store.intents().find((value) => value.run_id === run.id);
  assert(firstIntent);
  const firstBytes = readFiles(firstIntent.scratch_path);
  const firstCandidate = controller.snapshot().candidates.at(-1);
  assert(firstCandidate);
  assert.deepEqual(controller.snapshot().nativeRuns[0]?.handoff?.targets, handoffTargets);
  assert.deepEqual(
    controller.store.get<ReturnType<typeof RunSchema.parse>>('run', run.id)?.roles,
    run.roles,
  );
  const transferPayload = {
    taskId: task.id,
    runId: run.id,
    fromAttemptId: firstIntent.attempt_id,
    profileId: 'google-file-v1',
    creditPolicy: 'ordinary',
    consent: 'explicit',
    permissionMode: 'request-review',
    billingAttestation: {
      source: 'user-attested',
      subscriptionLoginConfirmed: true,
      paidExtraUsageDisabled: true,
    },
  };
  for (const change of [
    { fromAttemptId: context.id('att') },
    { profileId: 'anthropic-file-v1', permissionMode: undefined },
  ]) {
    const input = { ...transferPayload, ...change };
    if (input.permissionMode === undefined) delete input.permissionMode;
    assert.equal(
      (await controller.execute(command('PrepareNativeHandoff', input, revision()), 'local-owner'))
        .outcome,
      'blocked',
    );
  }
  const transfer = command('PrepareNativeHandoff', transferPayload, revision());
  assert.equal((await controller.execute(transfer, 'local-owner')).outcome, 'applied');
  assert.equal((await controller.execute(transfer, 'local-owner')).outcome, 'already-applied');
  const pending = controller.snapshot().nativeRuns[0]?.handoff?.pending;
  assert(pending?.start.available);
  assert.equal(pending.baseHash, firstBytes.find((file) => file.path === 'net.mjs')?.hash);
  assert.notEqual(pending.baseHash, appointment.target.baseHash);
  controller = await context.restart();
  assert.deepEqual(controller.snapshot().nativeRuns[0]?.handoff?.pending, pending);
  const transferred = nativeCandidate(controller);
  const startTransfer = command(
    'StartNativeHandoff',
    { taskId: task.id, runId: run.id, preparationId: pending.preparationId },
    revision(),
  );
  assert.equal((await controller.execute(startTransfer, 'local-owner')).outcome, 'applied');
  assert.equal((await controller.execute(startTransfer, 'local-owner')).outcome, 'already-applied');
  await context.wait('manual native successor candidate', transferred);
  const writerIntents = controller.store.intents().filter((value) => value.run_id === run.id);
  assert.equal(writerIntents.length, 2);
  const successor = writerIntents.at(-1);
  assert(successor);
  assert.notEqual(successor.scratch_path, firstIntent.scratch_path);
  assert.equal(successor.generation, 1);
  assert.deepEqual(readFiles(firstIntent.scratch_path), firstBytes);
  assert.equal(
    controller.store.receipt(`candidate:${firstIntent.attempt_id}`)?.hash,
    firstCandidate.hash,
  );
  const currentRun = RunSchema.parse(controller.store.get('run', run.id));
  assert.deepEqual(currentRun.roles, run.roles);
  assert.deepEqual(currentRun.policy, run.policy);
  assert.equal(currentRun.roles[0].pinned, true);
  assert.deepEqual(currentRun.roles[0].approvedFallbacks, []);
  assert(controller.store.receipt(`native-handoff-consumed:${successor.attempt_id}`));
  assert.equal(
    (
      await controller.execute(
        command('StartNativeHandoff', startTransfer.payload, revision()),
        'local-owner',
      )
    ).outcome,
    'blocked',
  );
  const candidate = controller.snapshot().candidates.at(-1);
  assert(candidate);
  const evaluation = await controller.execute(
    command(
      'PrepareCandidateEvaluation',
      {
        taskId: task.id,
        candidateId: candidate.id,
        checkRecipeId: 'node-tests-v1',
        reviewer: {
          profileId: context.reviewerProfile.facts.id,
          methodId: 'keep-it-simple',
          cycles: 1,
        },
        creditPolicy: 'existing-credits',
        consent: 'explicit',
        grants: [
          { action: 'run-check', target: 'node --test' },
          { action: 'run-review', target: 'keep-it-simple/cycle-1' },
        ].map((grant) => ({
          ...grant,
          taskId: task.id,
          revoked: false,
          usesRemaining: 1,
          expiresAt: new Date(Date.parse(clock.now()) + 86400000).toISOString(),
        })),
      },
      revision(),
    ),
    'local-owner',
  );
  const preparation = ArtifactSchema.parse(evaluation.entity);
  const evaluationPayload = {
    taskId: task.id,
    candidateId: candidate.id,
    preparationId: preparation.id,
  };
  for (const action of ['StartCandidateEvaluation', 'StartCandidateReview']) {
    const finished = Promise.withResolvers<void>();
    const off = context.observe(controller, (event) => {
      if (
        event.type === 'task.updated' &&
        ['stopped', 'ready', 'failed', 'unknown'].includes(event.payload.state)
      )
        finished.resolve();
    });
    assert.equal(
      (await controller.execute(command(action, evaluationPayload, revision()), 'local-owner'))
        .outcome,
      'applied',
    );
    await context.wait(`native acceptance ${action}`, finished.promise);
    off();
  }
  const checked = controller.snapshot();
  assert.equal(checked.tasks[0].state, 'ready');
  assert.equal(checked.candidateEvaluations[0]?.localAcceptance.available, true);
  assert.equal(context.submissions(), 3);
  const destinationRef = 'refs/heads/feat/native-checked';
  const payload = { taskId: task.id, candidateId: candidate.id, destinationRef };
  const evidence = checked.evidence.find((value) => value.review);
  assert(evidence?.review && !evidence.review.job.scripted);
  const job = evidence.review.job;
  const reviewPhases = controller.store.nativeProcesses(job.attemptId);
  const reviewRoute = checked.routes.find((route) => route.id === job.routeId);
  assert(reviewRoute);
  // A reviewer-family mutation must leave the frozen writer routes intact.
  assert.notEqual(reviewRoute.id, run.roles[0].routeId);
  assert.notEqual(reviewRoute.id, successor.route_id);
  const quiescentAt = reviewPhases[2]?.quiescent_at;
  assert(quiescentAt);
  const check = checked.evidence.find((value) => !value.review);
  assert(check);
  const resultKey = `native-review-result:${job.attemptId}`;
  const resultReceipt = controller.store.receipt(resultKey);
  assert(resultReceipt);
  const artifactFiles = new ArtifactFiles(join(controller.home, 'artifacts'));
  const metadata = JSON.parse(
    artifactFiles.read((resultReceipt.result.entity as Artifact).hash).toString('utf8'),
  );
  const changed = { ...metadata, review: { ...metadata.review, bindingHash: '0'.repeat(64) } };
  const altered = {
    ...artifactFiles.publish(Buffer.from(canonicalJson(changed))),
    id: context.id('art'),
    mediaType: 'application/vnd.crewkite.native+json',
  };
  const scratchTarget = join(successor.scratch_path, 'net.mjs');
  const targetBytes = readFileSync(scratchTarget);
  for (const boundary of ['candidate', 'check', 'job', 'result', 'phase', 'review-family']) {
    controller.store.transaction(() => {
      if (boundary === 'check')
        controller.store.db
          .prepare("UPDATE evidence SET body=? WHERE candidate_id=? AND kind='check'")
          .run(canonicalJson({ ...check, definitionHash: '0'.repeat(64) }), candidate.id);
      if (boundary === 'job')
        controller.store.db
          .prepare('UPDATE review_jobs SET body=? WHERE attempt_id=?')
          .run(canonicalJson({ ...job, generation: job.generation + 1 }), job.attemptId);
      if (boundary === 'result') {
        controller.store.put('artifact', altered.id, 0, altered);
        controller.store.db
          .prepare('UPDATE receipts SET request_hash=?,result=? WHERE command_key=?')
          .run(altered.hash, canonicalJson({ outcome: 'applied', entity: altered }), resultKey);
      }
      if (boundary === 'phase')
        controller.store.db
          .prepare(
            "UPDATE native_processes SET state='owned',quiescent_at=NULL WHERE attempt_id=? AND sequence=2",
          )
          .run(job.attemptId);
      if (boundary === 'review-family') {
        controller.store.put('route', reviewRoute.id, 0, { ...reviewRoute, family: 'anthropic' });
        controller.store.db
          .prepare('DELETE FROM native_processes WHERE attempt_id=? AND sequence=2')
          .run(job.attemptId);
        controller.store.db
          .prepare(
            "UPDATE native_processes SET phase=CASE sequence WHEN 0 THEN 'auth-status' ELSE 'native-task' END WHERE attempt_id=?",
          )
          .run(job.attemptId);
      }
    });
    if (boundary === 'candidate') appendFileSync(scratchTarget, '\n');
    if (boundary === 'review-family') {
      const phases = controller.store.nativeProcesses(job.attemptId);
      assert.deepEqual(
        phases.map((phase) => phase.phase),
        ['auth-status', 'native-task'],
      );
      assert(phases.every((phase) => phase.state === 'quiescent'));
    }

    assert.equal(
      controller.snapshot().candidateEvaluations[0]?.localAcceptance.available,
      false,
      boundary,
    );
    assert.equal(
      (await controller.execute(command('AcceptCandidate', payload, revision()), 'local-owner'))
        .outcome,
      'blocked',
      boundary,
    );
    assert.equal(controller.snapshot().approvals.length, 0);
    writeFileSync(scratchTarget, targetBytes);
    controller.store.transaction(() => {
      if (boundary === 'check')
        controller.store.db
          .prepare("UPDATE evidence SET body=? WHERE candidate_id=? AND kind='check'")
          .run(canonicalJson(check), candidate.id);
      if (boundary === 'job')
        controller.store.db
          .prepare('UPDATE review_jobs SET body=? WHERE attempt_id=?')
          .run(canonicalJson(job), job.attemptId);
      if (boundary === 'result')
        controller.store.db
          .prepare('UPDATE receipts SET request_hash=?,result=? WHERE command_key=?')
          .run(resultReceipt.hash, canonicalJson(resultReceipt.result), resultKey);
      if (boundary === 'phase')
        controller.store.db
          .prepare(
            "UPDATE native_processes SET state='quiescent',quiescent_at=? WHERE attempt_id=? AND sequence=2",
          )
          .run(quiescentAt, job.attemptId);
      if (boundary === 'review-family') {
        controller.store.put('route', reviewRoute.id, 0, reviewRoute);
        controller.store.db
          .prepare('DELETE FROM native_processes WHERE attempt_id=?')
          .run(job.attemptId);
        for (const phase of reviewPhases)
          controller.store.db
            .prepare(
              'INSERT INTO native_processes(attempt_id,sequence,phase,state,pid,process_group,intent_at,quiescent_at) VALUES (?,?,?,?,?,?,?,?)',
            )
            .run(
              phase.attempt_id,
              phase.sequence,
              phase.phase,
              phase.state,
              phase.pid,
              phase.process_group,
              phase.intent_at,
              phase.quiescent_at,
            );
      }
    });
  }
  clock.advance(86400001);
  context.fixtureProfile.facts.available = false;
  context.fixtureProfile.facts.reason = 'client-unavailable';
  assert.equal(controller.snapshot().candidateEvaluations[0]?.localAcceptance.available, true);
  const ask = command('AcceptCandidate', payload, revision());
  const asked = await controller.execute(ask, 'local-owner');
  const approval = controller.snapshot().approvals.find((value) => value.status === 'pending');
  assert(approval);
  assert.equal(approval.action, 'accept-candidate');
  assert.equal(approval.target, destinationRef);
  assert.equal(approval.attemptId, successor.attempt_id);
  assert.equal(
    controller.snapshot().candidateEvaluations[0]?.localAcceptance.reason,
    'approval-pending',
  );
  const sourceTarget = join(source.directory, 'net.mjs');
  const sourceBytes = readFileSync(sourceTarget);
  appendFileSync(sourceTarget, '\n');
  assert.equal(
    (
      await controller.execute(
        command(
          'ResolveApproval',
          { binding: binding(approval), decision: 'approved' },
          asked.revision,
        ),
        'local-owner',
      )
    ).outcome,
    'blocked',
  );
  assert.equal(
    controller.snapshot().approvals.find((value) => value.approvalId === approval.approvalId)
      ?.status,
    'pending',
  );
  writeFileSync(sourceTarget, sourceBytes);
  const accept = command(
    'ResolveApproval',
    { binding: binding(approval), decision: 'approved' },
    revision(),
  );
  assert.equal((await controller.execute(accept, 'local-owner')).outcome, 'applied');
  assert.equal((await controller.execute(accept, 'local-owner')).outcome, 'already-applied');
  assert.equal(controller.snapshot().tasks[0].state, 'accepted');
  const commit = git(source.directory, ['rev-parse', destinationRef]).toString().trim();
  assert.equal(
    git(source.directory, ['rev-parse', `${commit}^`])
      .toString()
      .trim(),
    run.source.base,
  );
  assert.deepEqual(git(source.directory, ['show', `${destinationRef}:net.mjs`]), targetBytes);
  assert.equal(
    controller.store.db.prepare('SELECT COUNT(*) AS count FROM publications').get()?.count,
    1,
  );
  for (const boundary of ['changed-source', 'missing-ref', 'conflict', 'existing-ref']) {
    if (
      (boundary === 'changed-source' || boundary === 'missing-ref') &&
      refValue(source.directory, destinationRef) !== null
    )
      git(source.directory, ['update-ref', '-d', destinationRef, commit]);
    if (boundary === 'changed-source' || boundary === 'existing-ref')
      appendFileSync(sourceTarget, '\n');
    if (boundary === 'conflict')
      git(source.directory, ['update-ref', destinationRef, run.source.base, commit]);
    controller.store.transaction(() =>
      controller.store.db
        .prepare("UPDATE publications SET state='prepared' WHERE candidate_id=?")
        .run(candidate.id),
    );
    controller = await context.restart();
    const observed = refValue(source.directory, destinationRef);
    if (boundary === 'changed-source') {
      assert.equal(observed, null);
      writeFileSync(sourceTarget, sourceBytes);
    } else if (boundary === 'conflict') {
      assert.equal(observed, run.source.base);
      git(source.directory, ['update-ref', destinationRef, commit, run.source.base]);
    } else assert.equal(observed, commit);
    if (boundary === 'existing-ref') writeFileSync(sourceTarget, sourceBytes);
    assert.equal(context.submissions(), 3);
    assert.equal(controller.snapshot().attempts.length, 4);
  }
  assert.deepEqual(inspectSource(task.projectId, source.directory), original);
  assert.deepEqual(readFileSync(join(source.directory, '.git', 'index')), index);
  for (const file of sentinels) {
    assert.deepEqual(readFileSync(join(source.directory, file.path)), file.bytes);
    assert.equal(lstatSync(join(source.directory, file.path)).mode & 0o777, file.mode);
  }
}

export async function acceptsTransferredCandidate(t: TestContext, transfer: 'reserve' | 'manual') {
  const identity = { name: 'Fixture owner', email: 'owner@example.invalid' };
  let { controller, command, draft, fixtures, source, directory, clock, id } = await setup(t, {
    identity,
    scenarioForRoute: (route, generation) =>
      (route.family === 'anthropic' && generation === 0) ||
      (transfer === 'manual' && generation === 1)
        ? 'approval-reserve'
        : 'complete',
  });
  let base = source.base;
  const tree = git(source.directory, ['rev-parse', `${base}^{tree}`])
    .toString()
    .trim();
  for (let index = 0; index < 2; index++) {
    const next = git(
      source.directory,
      ['commit-tree', tree, '-p', base],
      `fixture history ${index}\n`,
      { ...identity, at: clock.now() },
    )
      .toString()
      .trim();
    git(source.directory, ['update-ref', 'refs/heads/main', next, base]);
    base = next;
  }
  const canary = join(directory, 'filter-executed');
  writeFileSync(join(source.directory, '.gitattributes'), '*.mjs filter=canary\n');
  git(source.directory, ['config', 'filter.canary.clean', `touch '${canary}'`]);
  const index = readFileSync(join(source.directory, '.git', 'index'));
  const sentinels = source.sentinels.map((file) => ({
    path: file.path,
    bytes: readFileSync(join(source.directory, file.path)),
    mode: lstatSync(join(source.directory, file.path)).mode & 0o777,
  }));
  const task = TaskSchema.parse((await controller.execute(draft, 'local-owner')).entity);
  const methods = ['second-opinion', 'keep-it-simple'] as const;
  const policy = {
    ...fixtures.policy,
    limits: { attempts: transfer === 'manual' ? 6 : 5, minutes: 30, concurrency: 1 },
    effects: [
      ...fixtures.policy.effects
        .filter((grant) => !['run-check', 'accept-candidate'].includes(grant.action))
        .map((grant) => ({
          ...grant,
          taskId: task.id,
          target: grant.action === 'export-patch' ? task.id : grant.target,
        })),
      ...methods.map((method) => ({
        taskId: task.id,
        action: 'run-review',
        target: `${method}/cycle-1`,
        expiresAt: fixtures.policy.effects[0].expiresAt,
        revoked: false,
        usesRemaining: 1,
      })),
    ],
  };
  const roles = [
    ...fixtures.roles.map((role) => ({ ...role, pinned: transfer === 'manual' })),
    {
      role: 'reviewer',
      routeId: fixtures.snapshot.routes[0].id,
      pinned: true,
      approvedFallbacks: [],
    },
  ];
  const ungranted = {
    ...policy,
    effects: policy.effects.filter((grant) => grant.action !== 'write-scratch'),
  };
  const planned = await controller.execute(
    command('PrepareRun', { taskId: task.id, policy: ungranted, roles }, 0),
    'local-owner',
  );
  const plannedRun = RunSchema.parse(planned.entity);
  const waiting = await controller.execute(
    command('StartRun', { taskId: task.id, runId: plannedRun.id }, planned.revision),
    'local-owner',
  );
  const cancelled = controller
    .snapshot()
    .approvals.find((value) => value.status === 'pending') as Approval;
  const stopped = await controller.execute(
    command('StopRun', { taskId: task.id, runId: plannedRun.id }, waiting.revision),
    'local-owner',
  );
  assert.equal(
    controller.snapshot().approvals.filter((value) => value.status === 'pending').length,
    0,
  );
  assert.equal(
    (
      await controller.execute(
        command(
          'ResolveApproval',
          { binding: binding(cancelled), decision: 'approved' },
          stopped.revision,
        ),
        'local-owner',
      )
    ).reason,
    'approval-not-pending',
  );
  const prepared = await controller.execute(
    command(
      'PrepareRun',
      { taskId: task.id, policy, roles },
      controller.snapshot().tasks[0].revision,
    ),
    'local-owner',
  );
  const run = RunSchema.parse(prepared.entity);
  const nextApproval = () =>
    new Promise<Approval>((resolve) => {
      const off = controller.subscribe((event) => {
        if (event.type === 'approval.requested' && event.payload.action === 'run-check') {
          off();
          resolve(event.payload);
        }
      });
    });
  if (transfer === 'manual')
    assert.equal(
      (
        await controller.execute(
          command(
            'SwitchRoute',
            { taskId: task.id, runId: run.id, routeId: fixtures.snapshot.routes[0].id },
            prepared.revision,
          ),
          'local-owner',
        )
      ).reason,
      'switch-needs-writer',
    );
  const approvalReady = nextApproval();
  const completion = () =>
    new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => {
        if (
          event.type === 'task.updated' &&
          ['ready', 'failed', 'unknown'].includes(event.payload.state)
        ) {
          off();
          resolve();
        }
      });
    });
  let completed = completion();
  await controller.execute(
    command('StartRun', { taskId: task.id, runId: run.id }, prepared.revision),
    'local-owner',
  );
  let approval = await approvalReady;
  if (transfer === 'manual') {
    const target = fixtures.snapshot.routes[0].id;
    const unrelated = fixtures.snapshot.routes[2].id;
    assert.equal(
      (
        await controller.execute(
          command(
            'SwitchRoute',
            { taskId: task.id, runId: run.id, routeId: unrelated },
            controller.snapshot().tasks[0].revision,
          ),
          'local-owner',
        )
      ).reason,
      'route-not-approved',
    );
    assert.equal(
      (
        await controller.execute(
          command(
            'SwitchRoute',
            { taskId: task.id, runId: run.id, routeId: target },
            controller.snapshot().tasks[0].revision,
          ),
          'local-owner',
        )
      ).reason,
      'route-not-admissible',
    );
    assert.equal(controller.snapshot().tasks[0].state, 'waiting');
    const primary = fixtures.snapshot.usage[1].observation;
    const setPrimary = (value: number) =>
      controller.store.transaction(() =>
        controller.store.put('window', `${primary.routeId}/${primary.windowId}`, 0, {
          ...primary,
          remaining: { value, unit: 'percent' },
        }),
      );
    setPrimary(5);
    const restorePin = controller.subscribe((event) => {
      if (event.type === 'attempt.stopped' && event.payload.generation === 0) {
        restorePin();
        setPrimary(30);
      }
    });
    const targetBlocked = new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => {
        if (
          event.type === 'task.updated' &&
          event.payload.state === 'stopped' &&
          event.payload.next?.includes('Admissions are paused')
        ) {
          off();
          resolve();
        }
      });
    });
    const switchCommand = command(
      'SwitchRoute',
      { taskId: task.id, runId: run.id, routeId: target },
      controller.snapshot().tasks[0].revision,
    );
    assert.equal((await controller.execute(switchCommand, 'local-owner')).outcome, 'applied');
    assert.equal(
      (await controller.execute(switchCommand, 'local-owner')).outcome,
      'already-applied',
    );
    assert.equal(
      (
        await controller.execute(
          command(
            'PauseAdmissions',
            { taskId: task.id, runId: run.id },
            controller.snapshot().tasks[0].revision,
          ),
          'local-owner',
        )
      ).outcome,
      'applied',
    );
    await targetBlocked;
    assert.equal(controller.snapshot().tasks[0].state, 'stopped');
    assert.ok(controller.store.receipt(`paused:${run.id}`));
    assert.equal(
      (
        await controller.execute(
          command(
            'ResumeRun',
            { taskId: task.id, runId: run.id },
            controller.snapshot().tasks[0].revision,
          ),
          'local-owner',
        )
      ).reason,
      'route-not-admissible',
    );
    assert.equal(controller.store.intents().filter((intent) => intent.run_id === run.id).length, 1);
    assert.equal(controller.store.receipt(`switch:${run.id}`)?.result.outcome, 'outcome-unknown');
    const home = controller.home;
    controller.close();
    controller = new Controller({
      home,
      now: clock.now,
      id,
      identity,
      scenarioForRoute: (_route, generation) =>
        generation === 1 ? 'approval-reserve' : 'complete',
    });
    t.after(() => controller.close());
    assert.equal(controller.store.intents().filter((intent) => intent.run_id === run.id).length, 1);
    controller.store.transaction(() =>
      controller.store.put('window', `${primary.routeId}/${primary.windowId}`, 0, {
        ...primary,
        remaining: { value: 5, unit: 'percent' },
      }),
    );
    completed = completion();
    const checkApproval = nextApproval();
    const resumed = await controller.execute(
      command(
        'ResumeRun',
        { taskId: task.id, runId: run.id },
        controller.snapshot().tasks[0].revision,
      ),
      'local-owner',
    );
    assert.equal(resumed.outcome, 'applied');
    approval = await checkApproval;
    setPrimary(30);
    const finalApproval = nextApproval();
    const secondSwitch = command(
      'SwitchRoute',
      { taskId: task.id, runId: run.id, routeId: primary.routeId },
      controller.snapshot().tasks[0].revision,
    );
    assert.equal((await controller.execute(secondSwitch, 'local-owner')).outcome, 'applied');
    assert.equal(
      (await controller.execute(secondSwitch, 'local-owner')).outcome,
      'already-applied',
    );
    approval = await finalApproval;
    assert.equal(
      controller
        .snapshot()
        .approvals.find(
          (item) =>
            item.approvalId !== approval.approvalId && item.attemptId !== cancelled.attemptId,
        )?.status,
      'denied',
    );
  }
  const approved = await controller.execute(
    command(
      'ResolveApproval',
      { binding: binding(approval), decision: 'approved' },
      controller.snapshot().tasks[0].revision,
    ),
    'local-owner',
  );
  assert.equal(approved.outcome, 'applied');
  await completed;
  const snapshot = controller.snapshot();
  assert.equal(
    snapshot.tasks[0].state,
    'ready',
    snapshot.tasks[0].next ?? 'Task did not become ready.',
  );
  assert.equal(
    snapshot.attempts.filter((attempt) => attempt.runId === run.id).length,
    transfer === 'manual' ? 6 : 5,
  );
  assert.deepEqual(snapshot.runs.find((value) => value.id === run.id)?.policy, run.policy);
  assert.deepEqual(snapshot.runs.find((value) => value.id === run.id)?.roles, run.roles);
  if (transfer === 'manual') {
    assert.equal(controller.store.receipt(`switch:${run.id}`)?.result.outcome, 'applied');
    assert.deepEqual(
      controller.store
        .intents()
        .filter((intent) => intent.scratch_path === join(controller.home, 'scratch', run.id))
        .map((intent) => intent.route_id),
      [
        fixtures.snapshot.routes[1].id,
        fixtures.snapshot.routes[0].id,
        fixtures.snapshot.routes[1].id,
      ],
    );
  }
  assert.equal(snapshot.evidence.filter((check) => check.review).length, 2);
  assert.ok(snapshot.evidence.every((check) => check.passed));
  const handoffs = controller.store
    .eventsAfter('0')
    .filter((event) => event.type === 'handoff.sealed');
  assert.equal(handoffs.length, transfer === 'manual' ? 4 : 1);
  assert.ok(handoffs[0].payload.packet.artifacts.length > 3);
  assert.deepEqual(
    controller.store
      .intents()
      .filter((intent) => intent.scratch_path === join(controller.home, 'scratch', run.id))
      .map((intent) => intent.generation),
    transfer === 'manual' ? [0, 1, 2] : [0, 1],
  );
  const candidate = snapshot.candidates[0];
  const writer = controller.store
    .intents()
    .filter(
      (intent) =>
        intent.run_id === run.id &&
        intent.scratch_path === join(controller.home, 'scratch', run.id),
    )
    .at(-1);
  assert.ok(writer);
  for (const check of snapshot.evidence.filter((check) => check.review)) {
    assert(check.review && 'writerAttemptId' in check.review.job);
    assert.equal(check.review.job.writerAttemptId, writer.attempt_id);
    assert.equal(check.review.job.writerRouteId, writer.route_id);
  }
  if (transfer === 'reserve') {
    const check = snapshot.evidence.find((check) => check.review) as CheckResult;
    assert.ok(check.review);
    const blocked = async () => {
      const result = await controller.execute(
        command(
          'AcceptCandidate',
          {
            taskId: task.id,
            candidateId: candidate.id,
            destinationRef: 'refs/heads/feat/invalid-review',
          },
          snapshot.tasks[0].revision,
        ),
        'local-owner',
      );
      assert.equal(result.reason, 'selected-review-not-complete');
      assert.equal(controller.snapshot().tasks[0].state, 'ready');
    };
    const receiptKey = `candidate:${writer.attempt_id}`;
    const receipt = controller.store.receipt(receiptKey);
    assert.ok(receipt);
    controller.store.db
      .prepare('UPDATE receipts SET request_hash=? WHERE command_key=?')
      .run('a'.repeat(64), receiptKey);
    try {
      await blocked();
    } finally {
      controller.store.db
        .prepare('UPDATE receipts SET request_hash=? WHERE command_key=?')
        .run(receipt.hash, receiptKey);
    }
    const original = controller.store.get<Attempt>('attempt', writer.attempt_id);
    assert.ok(original);
    controller.store.transaction(() =>
      controller.store.put('attempt', writer.attempt_id, 0, {
        ...original,
        routeId: fixtures.snapshot.routes[2].id,
      }),
    );
    try {
      await blocked();
    } finally {
      controller.store.transaction(() =>
        controller.store.put('attempt', writer.attempt_id, 0, original),
      );
    }
    assert('writerAttemptId' in check.review.job);
    const {
      writerAttemptId: _writerAttemptId,
      writerRouteId: _writerRouteId,
      ...legacyJob
    } = check.review.job;
    const legacyReview = { ...check.review, job: legacyJob };
    const stripped = { ...check, review: legacyReview };
    const updateBody = controller.store.db.prepare(
      'UPDATE evidence SET body=? WHERE candidate_id=? AND definition_hash=?',
    );
    updateBody.run(canonicalJson(stripped), candidate.id, check.definitionHash);
    try {
      await blocked();
    } finally {
      updateBody.run(canonicalJson(check), candidate.id, check.definitionHash);
    }
    const artifact = {
      id: id('art'),
      ...new ArtifactFiles(join(controller.home, 'artifacts')).publish(
        Buffer.from(canonicalJson(legacyReview)),
      ),
      mediaType: 'application/json',
    };
    const legacyCheck = {
      ...stripped,
      artifactId: artifact.id,
      definitionHash: hashCanonical({
        methodId: legacyJob.methodId,
        cycle: legacyJob.cycle,
        routeId: legacyJob.routeId,
        policyHash: run.policy.hash,
      }),
    };
    controller.store.transaction(() => {
      controller.store.put('artifact', artifact.id, 0, artifact);
      controller.store.db
        .prepare('UPDATE review_jobs SET body=? WHERE attempt_id=?')
        .run(canonicalJson(legacyJob), legacyJob.attemptId);
      controller.store.db
        .prepare(
          'UPDATE evidence SET definition_hash=?,body=? WHERE candidate_id=? AND definition_hash=?',
        )
        .run(
          legacyCheck.definitionHash,
          canonicalJson(legacyCheck),
          candidate.id,
          check.definitionHash,
        );
    });
  }
  git(source.directory, ['update-ref', 'refs/heads/feat/existing', base, '0'.repeat(40)]);
  assert.equal(
    (
      await controller.execute(
        command(
          'AcceptCandidate',
          {
            taskId: task.id,
            candidateId: candidate.id,
            destinationRef: 'refs/heads/feat/existing',
          },
          snapshot.tasks[0].revision,
        ),
        'local-owner',
      )
    ).reason,
    'destination-ref-exists',
  );
  const asked = await controller.execute(
    command(
      'AcceptCandidate',
      { taskId: task.id, candidateId: candidate.id, destinationRef: 'refs/heads/feat/net-minor' },
      snapshot.tasks[0].revision,
    ),
    'local-owner',
  );
  const acceptApproval = controller
    .snapshot()
    .approvals.find(
      (value) => value.action === 'accept-candidate' && value.status === 'pending',
    ) as Approval;
  const accept = command(
    'ResolveApproval',
    { binding: binding(acceptApproval), decision: 'approved' },
    asked.revision,
  );
  const accepted = await controller.execute(accept, 'local-owner');
  assert.equal(accepted.outcome, 'applied');
  assert.equal(TaskSchema.parse(accepted.entity).state, 'accepted');
  const commit = git(source.directory, ['rev-parse', 'refs/heads/feat/net-minor'])
    .toString()
    .trim();
  assert.equal(
    git(source.directory, ['rev-parse', `${commit}^`])
      .toString()
      .trim(),
    base,
  );
  assert.equal((await controller.execute(accept, 'local-owner')).outcome, 'already-applied');
  assert.equal(
    git(source.directory, ['rev-parse', 'refs/heads/feat/net-minor']).toString().trim(),
    commit,
  );
  assert.equal(
    git(source.directory, ['rev-parse', 'refs/heads/feat/existing']).toString().trim(),
    base,
  );
  const exported = await controller.execute(
    command(
      'ExportPatch',
      { taskId: task.id, candidateId: candidate.id },
      controller.snapshot().tasks[0].revision,
    ),
    'local-owner',
  );
  const artifact = ArtifactSchema.parse(exported.entity);
  const chunk = await controller.execute(
    command('GetArtifact', { artifactId: artifact.id, offset: 0, limit: 65536 }),
    'local-owner',
  );
  assert.equal(chunk.data?.kind, 'artifact');
  if (chunk.data?.kind === 'artifact')
    assert.match(Buffer.from(chunk.data.content, 'base64').toString(), /netMinor/);
  for (const resolution of ['denied', 'stop', 'approved'] as const) {
    const askedExport = await controller.execute(
      command(
        'ExportPatch',
        { taskId: task.id, candidateId: candidate.id },
        controller.snapshot().tasks[0].revision,
      ),
      'local-owner',
    );
    const exportApproval = controller
      .snapshot()
      .approvals.find(
        (value) => value.action === 'export-patch' && value.status === 'pending',
      ) as Approval;
    assert.ok(exportApproval);
    assert.equal(controller.snapshot().tasks[0].waitingReason, 'approval');
    if (resolution === 'stop')
      await controller.execute(
        command('StopRun', { taskId: task.id, runId: run.id }, askedExport.revision),
        'local-owner',
      );
    else {
      const result = await controller.execute(
        command(
          'ResolveApproval',
          { binding: binding(exportApproval), decision: resolution },
          askedExport.revision,
        ),
        'local-owner',
      );
      assert.equal(result.outcome, 'applied');
      if (resolution === 'approved') ArtifactSchema.parse(result.entity);
    }
    assert.equal(controller.snapshot().tasks[0].state, 'accepted');
    assert.equal(controller.snapshot().tasks[0].waitingReason, null);
    assert.equal(
      controller.snapshot().approvals.filter((value) => value.status === 'pending').length,
      0,
    );
  }
  assert.deepEqual(readFileSync(join(source.directory, '.git', 'index')), index);
  for (const sentinel of sentinels) {
    assert.deepEqual(readFileSync(join(source.directory, sentinel.path)), sentinel.bytes);
    assert.equal(lstatSync(join(source.directory, sentinel.path)).mode & 0o777, sentinel.mode);
  }
  assert.equal(existsSync(canary), false);
  controller.close();
}

export function taskRevision(controller: Controller, taskId: string): number {
  return TaskSchema.parse(controller.store.get('task', taskId)).revision;
}

export async function nativeRows<T>(rows: readonly T[], run: (row: T) => Promise<void>) {
  let next = 0;
  let failed = false;
  let failure: unknown;
  const work = async () => {
    try {
      while (!failed && next < rows.length) await run(rows[next++]);
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
  };
  await Promise.allSettled([work(), work()]);
  if (failed) throw failure;
}

export function nativeCandidate(controller: Controller) {
  const candidate = Promise.withResolvers<void>();
  let settled = false;
  const off = controller.subscribe((event) => {
    if (event.type === 'candidate.sealed') {
      settled = true;
      off();
      candidate.resolve();
    }
    if (
      event.type === 'task.updated' &&
      ['stopped', 'interrupted', 'failed', 'unknown'].includes(event.payload.state)
    ) {
      // Successful capture follows the stopped event in the same call stack.
      queueMicrotask(() => {
        if (settled) return;
        settled = true;
        off();
        candidate.reject(
          new Error(`Native fixture ended ${event.payload.state} without a sealed candidate.`),
        );
      });
    }
  });
  return candidate.promise;
}

export async function localControllerFixture(
  t: TestContext,
  initialMode = 'completed',
  authMode: 'token' | 'none' = 'token',
  formatting?: string,
  authority: Run['policy']['policy']['authority'] = 'guided',
) {
  let mode = initialMode;
  let context: Awaited<ReturnType<typeof setup>>;
  let reopened: Controller | undefined;
  let submissions = 0;
  const submitted = Promise.withResolvers<void>();
  const children: Promise<void>[] = [];
  const runtime = { connectorId: 'local-sdk-v1', version: 'fixture-runtime', build: 1 };
  const identity = {
    modelKey: 'fixture-model',
    displayName: 'Local fixture',
    format: 'gguf',
    sizeBytes: 1234,
    quantization: null,
    selectedVariant: null,
    metadataHash: hashCanonical({ model: 'fixture-model', path: 'owned-fixture' }),
  };
  const choice = {
    selectionId: hashCanonical({ runtime, metadataHash: identity.metadataHash }),
    identity,
    instanceReference: 'fixture-instance',
    contextLength: 8192,
    state: 'loaded-eligible',
    reasons: [],
    qualification: 'unqualified',
  };
  const observed = {
    version: 1,
    runtime,
    models: [choice],
    residentLlms: 1,
    embeddingInstances: 0,
  };
  const observation = { ...observed, observationHash: hashCanonical(observed) };
  const changedChoice = { ...choice, instanceReference: 'replacement-instance' };
  const changedObserved = { ...observed, models: [changedChoice] };
  const changedObservation = {
    ...changedObserved,
    observationHash: hashCanonical(changedObserved),
  };
  const otherIdentity = {
    ...identity,
    modelKey: 'other-model',
    metadataHash: hashCanonical({ model: 'other-model', path: 'owned-fixture' }),
  };
  const otherObserved = {
    ...observed,
    models: [
      {
        ...choice,
        identity: otherIdentity,
        selectionId: hashCanonical({ runtime, metadataHash: otherIdentity.metadataHash }),
      },
    ],
  };
  const otherObservation = { ...otherObserved, observationHash: hashCanonical(otherObserved) };
  const secret = 'private-controller-local-canary';
  const inputPeer = `
const fs=require('node:fs'); const mode=process.argv[1]; let pending=Buffer.alloc(0);
process.stdin.on('data',part=>{pending=Buffer.concat([pending,part]);if(pending.length<4||pending.length<4+pending.readUInt32BE(0))return;
const prompt=JSON.parse(pending.subarray(4,4+pending.readUInt32BE(0)));pending=Buffer.alloc(0);
const body=Buffer.from(JSON.stringify({binding:prompt.binding,outcome:'submitted',secret:${JSON.stringify(secret)}}));const header=Buffer.alloc(4);header.writeUInt32BE(body.length);
const finish=()=>{fs.writeSync(3,Buffer.concat([header,body]));process.stdin.destroy();};if(mode==='input-hold')process.stdin.once('end',finish);else finish();});`;
  const clientPeer = `
const {createInterface}=require('node:readline');const mode=process.argv[1];const observation=mode==='discovery-instance-changed'?${JSON.stringify(changedObservation)}:mode==='discovery-model-changed'?${JSON.stringify(otherObservation)}:${JSON.stringify(observation)};
let plan;const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');
const finish=value=>{emit(value);process.stdin.destroy();};
createInterface({input:process.stdin}).on('line',line=>{const value=JSON.parse(line);
if(!plan){plan=value;if(plan.kind==='discovery'){finish({type:'discovery',terminal:mode==='discovery-failed'?{kind:'unavailable',binding:plan.binding,reason:'transport'}:{kind:'observed',binding:plan.binding,observation}});return;}emit({type:'ready',binding:plan.binding});return;}
const content=process.argv[2];const proof={stopReason:value==='stop'?'userStopped':'eosFound',promptTokens:1,predictedTokens:1,renderedPromptTokens:1,outputBytes:Buffer.byteLength(content),contextLength:8192,maxTokens:plan.maximumOutputTokens??2048,contextOverflowPolicy:'stopAtLimit',draftModel:'',structured:{schemaHash:plan.fixtureSchemaHash,reasoningBytes:0,nonReasoningBytes:Buffer.byteLength(content)}};
if(mode==='wrong-output-limit')proof.maxTokens=2048;
if(value==='submit'&&mode==='output-limit'){proof.stopReason='maxPredictedTokensReached';proof.predictedTokens=plan.maximumOutputTokens;finish({type:'terminal',terminal:{kind:'failed',binding:plan.binding,reason:'limit',proof}});return;}
if(value==='submit'&&mode==='hold')return;
if(value==='submit'&&mode==='client-loss'){process.stdin.destroy();return;}
if(value==='submit'&&mode==='unknown'){finish({type:'terminal',terminal:{kind:'unknown',binding:plan.binding,reason:'ownership'}});return;}
if(value==='submit'&&mode==='configuration-unknown'){finish({type:'terminal',terminal:{kind:'unknown',binding:plan.binding,reason:'configuration',detail:{version:1,stage:'terminal',check:'draft-disabled',status:'missing'}}});return;}
if(value==='submit'&&mode==='configuration-failed'){finish({type:'terminal',terminal:{kind:'failed',binding:plan.binding,reason:'configuration',proof,detail:{version:1,stage:'terminal',check:'draft-disabled',status:'missing'}}});return;}
if(value==='stop'){finish({type:'terminal',terminal:{kind:'stopped',binding:plan.binding,proof}});return;}
if(value==='submit')finish({type:'terminal',terminal:{kind:'completed',binding:plan.binding,proof,proposal:{version:1,attemptId:plan.binding.attemptId,path:plan.binding.path,baseHash:plan.binding.baseHash,content}}});});`;
  const spawnClient = ((
    executable: string,
    _args: readonly string[],
    settings: SpawnOptionsWithoutStdio,
  ) => {
    let content = 'export function netMinor() { return 0; }\n';
    if (mode === 'checked') {
      const solution = join(context.directory, 'local-solution');
      mkdirSync(solution, { recursive: true });
      writeFileSync(join(solution, 'net.mjs'), '');
      writeChallengeSolution(solution);
      content = readFileSync(join(solution, 'net.mjs'), 'utf8');
    }
    const child = spawn(executable, ['-e', clientPeer, mode, content], settings);
    children.push(new Promise<void>((done) => child.once('close', () => done())));
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array) => {
      let input = chunk;
      for (const line of Buffer.from(chunk).toString().trim().split('\n')) {
        if (!line) continue;
        const value = JSON.parse(line);
        if (value === 'submit') {
          submissions++;
          submitted.resolve();
          const intent = context.controller.store.intents().at(-1);
          assert(intent);
          assert(context.controller.store.receipt(`native-submission:${intent.attempt_id}`));
        } else if (typeof value === 'object') {
          if (authMode === 'none') {
            assert.equal(value.authMode, 'none');
            assert.equal('token' in value, false);
          }
          const local = context.controller.store.localControl() as {
            operation?: { state: string };
          };
          if (value.kind === 'discovery') assert.equal(local.operation?.state, 'owned');
          else {
            assert.equal(
              context.controller.store.nativeProcesses(value.binding.attemptId)[0]?.state,
              'owned',
            );
            // The writer reads the committed check that imports its target, and nothing else.
            assert.deepEqual(
              value.tests.map((file: { path: string; content: string }) => [
                file.path,
                createHash('sha256').update(file.content).digest('hex'),
              ]),
              [[syntheticCheckDefinition.path, syntheticCheckDefinition.hash]],
            );
            input = `${JSON.stringify({
              ...value,
              fixtureSchemaHash: localStructuredOutput(value.binding).schemaHash,
            })}\n`;
          }
        }
      }
      return write(input);
    }) as typeof child.stdin.write;
    return child;
  }) as typeof spawnProcess;
  const reviewer = {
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
    ...(initialMode === 'checked'
      ? ({
          identity: { name: 'Fixture owner', email: 'owner@example.invalid' },
          nativeProfile: () => reviewer,
          nativeSpawn: (executable, args, settings) => {
            const activeController = reopened ?? context.controller;
            const phase =
              args.at(-1) === 'list'
                ? 'features'
                : activeController.store
                      .intents()
                      .flatMap((intent) =>
                        activeController.store.nativeProcesses(intent.attempt_id),
                      )
                      .filter((value) => value.state === 'intent')
                      .at(-1)?.phase === 'metadata-preparation'
                  ? 'prepare'
                  : 'task';
            const script = fixture
              .replace(
                'const path = message.params.outputSchema.properties.path.const;',
                'const path = message.params.outputSchema.properties.path?.const;',
              )
              .replace(
                'const edit = {version:1,attemptId:message.params.outputSchema.properties.attemptId.const,path,baseHash:message.params.outputSchema.properties.baseHash.const,content:content(path)};',
                "const edit = {version:1,bindingHash:message.params.outputSchema.properties.bindingHash.const,methodId:message.params.outputSchema.properties.methodId.const,cycle:1,outcome:'passed',findings:[],summary:'The Local replacement meets its bounded criteria.'};",
              );
            const child = spawn(executable, ['-e', script, 'success', phase], settings);
            children.push(new Promise<void>((done) => child.once('close', () => done())));
            return child;
          },
        } satisfies Partial<ControllerOptions>)
      : {}),
    // The saved mode names the setup. The probe decides the connection: the none rows run
    // against a runtime with auth off and the token rows against one that wants a token.
    localProbe: async () => (authMode === 'none' ? true : 'token-required'),
    localInputHelper:
      authMode === 'none'
        ? undefined
        : {
            root: resolve('internal'),
            sha256: 'a'.repeat(64),
            sourceHash: 'b'.repeat(64),
            target: 'darwin-arm64',
          },
    localInput: {
      platform: 'darwin',
      arch: 'arm64',
      verifyHelper: () => process.execPath,
      launch: (executable, settings) => {
        assert.equal(authMode, 'token', 'No-authentication mode must not open secure input.');
        assert.equal(
          (context.controller.store.localControl() as { operation?: { state: string } }).operation
            ?.state,
          'intent',
        );
        const child = spawn(executable, ['-e', inputPeer, mode], settings);
        children.push(new Promise<void>((done) => child.once('close', () => done())));
        return {
          group: child.pid ?? 0,
          input: child.stdin,
          output: child.stdio[3],
          onSpawn: (handler) => {
            child.once('spawn', handler);
          },
          onError: (handler) => {
            child.once('error', handler);
          },
          onClose: (handler) => {
            child.once('close', handler);
          },
        };
      },
    },
    localDiscovery: { spawn: spawnClient },
    localWriter: { spawn: spawnClient },
    afterIntent: () => {
      if (mode === 'intent-restart') throw Error('Local intent interrupted.');
    },
  };
  context = await setup(t, options, async (controller) => {
    await reopened?.close();
    await controller.close();
    await Promise.all(children);
  });
  const { controller, command, fixtures } = context;
  if (formatting) commitFormatting(context.source.directory, formatting);
  const setupState = () => controller.snapshot().localSetup;
  const local = (name: string, payload: object = {}) =>
    controller.execute(command(name, payload, setupState()?.revision ?? 0), 'local-owner');
  const operationDone = async () => {
    const operation = (controller as unknown as { localOperation?: { done: Promise<void> } })
      .localOperation;
    assert(operation);
    await nativeWait('Local metadata operation', operation.done);
  };
  await local('ConfigureLocal', {
    endpoint: 'ws://127.0.0.1:12345',
    ...(authMode === 'none' ? { authMode } : {}),
  });
  const connectionRevision = setupState()?.connectionRevision;
  const begin = command(
    'BeginLocalConnectionInput',
    { consent: 'explicit' },
    setupState()?.revision,
  );
  assert.equal((await controller.execute(begin, 'local-owner')).outcome, 'applied');
  assert.equal(setupState()?.operation?.kind, 'input');
  assert.equal((await controller.execute(begin, 'local-owner')).outcome, 'already-applied');
  await operationDone();
  assert.equal(setupState()?.secretConfigured, authMode === 'token');
  assert.equal(setupState()?.connectedWithoutToken, authMode === 'none');
  assert.equal(setupState()?.connected, true);
  await local('RefreshLocalModels', { consent: 'explicit' });
  assert.equal(setupState()?.operation?.kind, 'discovery');
  await operationDone();
  assert.equal(setupState()?.connectionRevision, connectionRevision);
  assert.equal(setupState()?.secretConfigured, authMode === 'token');
  assert.equal(setupState()?.observation?.observationHash, observation.observationHash);
  assert.equal(
    (
      await local('SelectLocalModel', {
        selectionId: choice.selectionId,
        observationHash: 'f'.repeat(64),
      })
    ).reason,
    'local-selection-stale',
  );
  await local('SelectLocalModel', {
    selectionId: choice.selectionId,
    observationHash: observation.observationHash,
  });
  assert.equal(setupState()?.reason, 'qualification-pending');
  assert.equal(setupState()?.connectionRevision, connectionRevision);
  const task = TaskSchema.parse((await controller.execute(context.draft, 'local-owner')).entity);
  const policy = {
    ...fixtures.policy,
    authority,
    quality: 'quick',
    methods: [{ id: 'keep-it-simple', cycles: 1, reviewerRole: 'advisor' }],
    limits: { attempts: 3, minutes: 5, concurrency: 1 },
    reserves: [],
    unknownUsage: { rule: 'fixed-allowance', allowance: { launches: 3, minutes: 5 } },
    effects: fixtures.policy.effects.map((grant) => ({
      ...grant,
      taskId: task.id,
      target: grant.action === 'export-patch' ? task.id : grant.target,
    })),
  };
  const revision = () => controller.store.get<{ revision: number }>('task', task.id)?.revision;
  const prepare = () =>
    controller.execute(
      command(
        'PrepareNativeRun',
        {
          taskId: task.id,
          profileId: 'local-file-v1',
          targetPath: 'net.mjs',
          policy,
          consent: 'explicit',
        },
        revision(),
      ),
      'local-owner',
    );
  const prepared = await prepare();
  assert.equal(prepared.outcome, 'applied', JSON.stringify(prepared));
  const run = RunSchema.parse(prepared.entity);
  const terminal = Promise.withResolvers<void>();
  const off = controller.subscribe((event) => {
    if (
      event.type === 'task.updated' &&
      event.taskId === task.id &&
      ['stopped', 'interrupted', 'unknown'].includes(event.payload.state)
    )
      terminal.resolve();
  });
  t.after(off);
  const start = command('StartRun', { taskId: task.id, runId: run.id }, revision());
  const started = () => controller.execute(start, 'local-owner');
  const reopen = async () => {
    await controller.close();
    reopened = new Controller({
      ...options,
      home: controller.home,
      now: context.clock.now,
      id: context.id,
    });
    return reopened;
  };
  return {
    ...context,
    options,
    local,
    operationDone,
    setupState,
    task,
    run,
    start,
    started,
    terminal: terminal.promise,
    prepare,
    mode: (value: string) => {
      mode = value;
    },
    submissions: () => submissions,
    submitted: submitted.promise,
    reopen,
    secret,
    choice,
    observation,
  };
}
