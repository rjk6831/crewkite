import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectController, readControllerEndpoint } from '@crewkite/client/node';
import {
  type Approval,
  type Artifact,
  ArtifactSchema,
  type Candidate,
  CommandSchema,
  canonicalJson,
  LocalNativeProfileSchema,
  RunSchema,
  type Task,
  TaskSchema,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { ArtifactFiles } from '../artifacts/index.ts';
import { Controller, type NativePilotAppointment } from '../commands/controller.ts';
import { checkOwner } from '../host/check-ownership.ts';
import { committedFiles, git, inspectSource, readFiles } from '../host/source.ts';
import { groupAbsent, OwnedCommand } from '../host/worker.ts';
import { fixtureContent } from '../providers/openai/replacement-fixture.ts';
import { serve as serveController } from '../server/index.ts';
import { binding, nativeSetup, nativeWait } from './controller-fixture.ts';

import {
  dropBeyondVersionFour,
  localControllerFixture,
  macosToolchainOnly,
  nativeCandidate,
  nativeRows,
  quickRoles,
  tabConfiguration,
  taskRevision,
} from './controller-test-support.ts';

// Says how the reviewer program ended, for a failure that nobody can look at again. It never
// throws, so the count that failed stays the reported error.
function reviewCompletion(controller: Controller, attemptId: string): string {
  try {
    const receipt = controller.store.receipt(`native-review-completion:${attemptId}`);
    if (!receipt) return 'no completion receipt';
    const { hash } = ArtifactSchema.parse(receipt.result.entity);
    const { reason, quiescent } = JSON.parse(
      new ArtifactFiles(join(controller.home, 'artifacts')).read(hash).toString('utf8'),
    );
    return `completion reason ${String(reason).slice(0, 40)}, quiescent ${typeof quiescent === 'boolean' ? quiescent : 'missing'}`;
  } catch {
    return 'completion receipt unreadable';
  }
}

test('an appointed native proposal is retained and applied once after every phase stops', async (t) => {
  const local = await nativeSetup(t, 'success', {
    nativeProfiles: () => [
      {
        facts: LocalNativeProfileSchema.parse({
          id: 'local-file-v1',
          family: 'local',
          displayName: 'Local fixture',
          sdkVersion: '2.1.0',
          model: 'local-fixture',
          modelBinding: {
            setupHash: 'a'.repeat(64),
            modelKey: 'local-fixture',
            instanceReference: 'local-instance',
            modelSizeBytes: 1,
            artifactSha256: 'b'.repeat(64),
            quantization: 'Q4_K_M',
          },
          billing: 'local',
          contextLength: 8192,
          maximumOutputTokens: 2048,
          qualifiedAt: null,
          maximumTaskMs: 300000,
          maximumFileBytes: 65536,
          maximumSubmissions: 1,
          available: true,
          reason: 'qualification-pending',
        }),
      },
    ],
  });
  const beforeLocal = local.controller.snapshot();
  const refusedLocal = await local.controller.execute(
    local.command(
      'PrepareNativeRun',
      {
        taskId: local.task.id,
        profileId: 'local-file-v1',
        targetPath: 'net.mjs',
        policy: local.appointment.policy,
        consent: 'explicit',
      },
      local.task.revision,
    ),
    'local-owner',
  );
  assert.equal(refusedLocal.outcome, 'blocked');
  assert.equal(refusedLocal.reason, 'local-model-unavailable');
  assert.deepEqual(local.controller.snapshot(), beforeLocal);
  assert.equal(local.controller.store.intents().length, 0);
  const withoutToken = await localControllerFixture(t, 'checked', 'none');
  assert.equal((await withoutToken.started()).outcome, 'applied');
  await nativeWait('Local no-authentication completed writer', withoutToken.terminal);
  assert.equal(withoutToken.submissions(), 1);
  assert.equal(
    withoutToken.controller.snapshot().tasks.find((value) => value.id === withoutToken.task.id)
      ?.state,
    'stopped',
  );
  const noneCandidate = withoutToken.controller
    .snapshot()
    .candidates.find((value) => value.taskId === withoutToken.task.id);
  assert(noneCandidate);
  const evaluateLocal = (
    fixture: Awaited<ReturnType<typeof localControllerFixture>>,
    candidate: Candidate,
  ) =>
    fixture.controller.execute(
      fixture.command(
        'PrepareCandidateEvaluation',
        {
          taskId: fixture.task.id,
          candidateId: candidate.id,
          checkRecipeId: 'node-tests-v1',
          reviewer: { profileId: 'openai-file-v1', methodId: 'keep-it-simple', cycles: 1 },
          consent: 'explicit',
          grants: [
            { action: 'run-check', target: 'node --test' },
            { action: 'run-review', target: 'keep-it-simple/cycle-1' },
          ].map((grant) => ({
            ...grant,
            taskId: fixture.task.id,
            revoked: false,
            usesRemaining: 1,
            expiresAt: new Date(Date.parse(fixture.clock.now()) + 86400000).toISOString(),
          })),
        },
        taskRevision(fixture.controller, fixture.task.id),
      ),
      'local-owner',
    );
  const noneEvaluation = await evaluateLocal(withoutToken, noneCandidate);
  assert.equal(noneEvaluation.outcome, 'applied', JSON.stringify(noneEvaluation));
  const formattedLocal = await localControllerFixture(t, 'checked', 'none', tabConfiguration);
  assert.equal((await formattedLocal.started()).outcome, 'applied');
  await nativeWait('Local formatted writer', formattedLocal.terminal);
  await t.test(
    'a formatted Local candidate still traces to its completed replacement',
    { skip: macosToolchainOnly },
    async () => {
      const formattedCandidate = formattedLocal.controller
        .snapshot()
        .candidates.find((value) => value.taskId === formattedLocal.task.id);
      assert(formattedCandidate);
      const formattedAttempt = formattedLocal.controller.store.intents().at(-1);
      const formattedReceipt = formattedLocal.controller.store.receipt(
        `formatting:${formattedAttempt?.attempt_id}`,
      );
      assert(formattedReceipt?.result.entity && 'hash' in formattedReceipt.result.entity);
      assert.equal(
        JSON.parse(
          new ArtifactFiles(join(formattedLocal.controller.home, 'artifacts'))
            .read(formattedReceipt.result.entity.hash)
            .toString('utf8'),
        ).status,
        'formatted',
        new ArtifactFiles(join(formattedLocal.controller.home, 'artifacts'))
          .read(formattedReceipt.result.entity.hash)
          .toString('utf8'),
      );
      const formattedEvaluation = await evaluateLocal(formattedLocal, formattedCandidate);
      assert.equal(formattedEvaluation.outcome, 'applied', JSON.stringify(formattedEvaluation));
    },
  );
  withoutToken.mode('discovery-failed');
  await withoutToken.local('RefreshLocalModels', { consent: 'explicit' });
  await withoutToken.operationDone();
  assert.equal(withoutToken.setupState()?.connected, false);
  assert.equal(withoutToken.setupState()?.reason, 'connection-unavailable');
  assert.equal(withoutToken.setupState()?.secretConfigured, false);
  await withoutToken.local('BeginLocalConnectionInput', { consent: 'explicit' });
  await withoutToken.operationDone();
  assert.equal(withoutToken.setupState()?.connected, true);
  assert.equal(withoutToken.setupState()?.operation, null);
  const noneReopened = await withoutToken.reopen();
  assert.equal(noneReopened.snapshot().localSetup?.connected, true);
  assert.equal(noneReopened.snapshot().localSetup?.secretConfigured, false);
  const noneRevision = noneReopened.snapshot().localSetup?.connectionRevision;
  const noneHash = noneReopened.snapshot().localSetup?.connectionHash;
  const changedMode = await noneReopened.execute(
    withoutToken.command(
      'ConfigureLocal',
      { endpoint: 'ws://127.0.0.1:12345', authMode: 'token' },
      noneReopened.snapshot().localSetup?.revision,
    ),
    'local-owner',
  );
  assert.equal(changedMode.outcome, 'applied');
  assert.equal(noneReopened.snapshot().localSetup?.connected, false);
  assert.equal(noneReopened.snapshot().localSetup?.authMode, 'token');
  assert.equal(
    noneReopened.snapshot().localSetup?.connectionRevision,
    (noneRevision as number) + 1,
  );
  assert.notEqual(noneReopened.snapshot().localSetup?.connectionHash, noneHash);
  assert.equal(noneReopened.snapshot().localSetup?.selection, null);
  const connectedLocal = await localControllerFixture(t, 'checked');
  const currentProfile = connectedLocal.controller
    .snapshot()
    .nativeProfiles.find((value) => value.id === 'local-file-v1');
  assert(currentProfile && 'maximumOutputTokens' in currentProfile);
  // 8,192 context: 30 percent is the floor, and reasoning takes half of it.
  assert.equal(currentProfile.maximumOutputTokens, 2458);
  assert.equal(currentProfile.reasoningBudgetTokens, 1229);
  assert.equal((await connectedLocal.started()).outcome, 'applied');
  connectedLocal.clock.advance(60000);
  await nativeWait('Local completed writer', connectedLocal.terminal);
  assert.equal(connectedLocal.submissions(), 1);
  assert.equal(
    connectedLocal.controller.snapshot().tasks.find((task) => task.id === connectedLocal.task.id)
      ?.state,
    'stopped',
  );
  const localCandidate = connectedLocal.controller
    .snapshot()
    .candidates.find((candidate) => candidate.taskId === connectedLocal.task.id);
  assert(localCandidate);
  assert.equal(connectedLocal.controller.snapshot().evidence.length, 0);
  const exportedLocal = await connectedLocal.controller.execute(
    connectedLocal.command(
      'ExportPatch',
      {
        taskId: connectedLocal.task.id,
        candidateId: localCandidate.id,
      },
      connectedLocal.controller.store.get<{ revision: number }>('task', connectedLocal.task.id)
        ?.revision,
    ),
    'local-owner',
  );
  assert.equal(exportedLocal.outcome, 'applied');
  ArtifactSchema.parse(exportedLocal.entity);
  assert.equal(
    (await connectedLocal.controller.execute(connectedLocal.start, 'local-owner')).outcome,
    'already-applied',
  );
  const originalLocalRun = structuredClone(
    connectedLocal.controller.store.get('run', connectedLocal.run.id),
  );
  const allowance = await connectedLocal.controller.execute(
    connectedLocal.command('GetTaskConversationState', {
      taskId: connectedLocal.task.id,
    }),
    'local-owner',
  );
  assert.equal(allowance.data?.kind, 'conversation-state');
  if (allowance.data?.kind === 'conversation-state') {
    assert.equal(allowance.data.state.purpose, 'execution');
    assert.equal(allowance.data.state.budget, null);
  }
  assert.deepEqual(
    connectedLocal.controller.store.get('run', connectedLocal.run.id),
    originalLocalRun,
  );
  const retainedLocal = await connectedLocal.reopen();
  assert.equal(retainedLocal.snapshot().localSetup?.secretConfigured, false);
  assert.equal(retainedLocal.snapshot().localSetup?.generation, 'idle');
  assert.equal(
    retainedLocal.snapshot().candidates.find((candidate) => candidate.id === localCandidate.id)
      ?.hash,
    localCandidate.hash,
  );
  assert.equal(connectedLocal.submissions(), 1);
  const localRevision = () => taskRevision(retainedLocal, connectedLocal.task.id);
  const localSend = (name: string, payload: object) =>
    retainedLocal.execute(connectedLocal.command(name, payload, localRevision()), 'local-owner');
  const localPayload = {
    taskId: connectedLocal.task.id,
    candidateId: localCandidate.id,
    checkRecipeId: 'node-tests-v1',
    reviewer: { profileId: 'openai-file-v1', methodId: 'keep-it-simple', cycles: 1 },
    consent: 'explicit',
    grants: [
      { action: 'run-check', target: 'node --test' },
      { action: 'run-review', target: 'keep-it-simple/cycle-1' },
    ].map((grant) => ({
      ...grant,
      taskId: connectedLocal.task.id,
      revoked: false,
      usesRemaining: 1,
      expiresAt: new Date(Date.parse(connectedLocal.clock.now()) + 86400000).toISOString(),
    })),
  };
  const localIntent = retainedLocal.store
    .intents()
    .find((intent) => intent.run_id === connectedLocal.run.id);
  assert(localIntent);
  const terminalReceipt = retainedLocal.store.receipt(`local-terminal:${localIntent.attempt_id}`);
  assert(terminalReceipt);
  const terminalArtifact = ArtifactSchema.parse(terminalReceipt.result.entity);
  const files = new ArtifactFiles(join(retainedLocal.home, 'artifacts'));
  const terminalBytes = files.read(terminalArtifact.hash);
  const terminalProof = JSON.parse(terminalBytes.toString());
  for (const change of [
    { known: false },
    { terminal: { ...terminalProof.terminal, kind: 'unknown', reason: 'ownership' } },
    { bindingHash: '0'.repeat(64) },
    {
      terminal: {
        ...terminalProof.terminal,
        binding: { ...terminalProof.terminal.binding, generation: localIntent.generation + 1 },
      },
    },
  ]) {
    const altered = {
      id: connectedLocal.id('art'),
      ...files.publish(Buffer.from(canonicalJson({ ...terminalProof, ...change }))),
      mediaType: 'application/vnd.crewkite.native+json',
    };
    retainedLocal.store.transaction(() => {
      retainedLocal.store.put('artifact', altered.id, 0, altered);
      retainedLocal.store.db
        .prepare('UPDATE receipts SET result=? WHERE command_key=?')
        .run(
          canonicalJson({ outcome: 'applied', entity: altered }),
          `local-terminal:${localIntent.attempt_id}`,
        );
    });
    assert.equal((await localSend('PrepareCandidateEvaluation', localPayload)).outcome, 'blocked');
  }
  retainedLocal.store.transaction(() =>
    retainedLocal.store.db
      .prepare('UPDATE receipts SET result=? WHERE command_key=?')
      .run(canonicalJson(terminalReceipt.result), `local-terminal:${localIntent.attempt_id}`),
  );
  writeFileSync(join(retainedLocal.home, 'artifacts', terminalArtifact.hash), '{}');
  assert.equal((await localSend('PrepareCandidateEvaluation', localPayload)).outcome, 'blocked');
  writeFileSync(join(retainedLocal.home, 'artifacts', terminalArtifact.hash), terminalBytes);
  const localScratch = join(retainedLocal.home, 'scratch', connectedLocal.run.id, 'net.mjs');
  const retainedLocalBytes = readFileSync(localScratch);
  appendFileSync(localScratch, '\n');
  assert.equal((await localSend('PrepareCandidateEvaluation', localPayload)).outcome, 'blocked');
  writeFileSync(localScratch, retainedLocalBytes);
  const originalTask = retainedLocal.store.get<Task>('task', connectedLocal.task.id);
  assert(originalTask);
  const otherRun = { ...connectedLocal.run, id: connectedLocal.id('run') };
  retainedLocal.store.transaction(() => {
    retainedLocal.store.put('run', otherRun.id, 0, otherRun);
    retainedLocal.store.put('task', originalTask.id, originalTask.revision, {
      ...originalTask,
      runId: otherRun.id,
    });
  });
  assert.equal((await localSend('PrepareCandidateEvaluation', localPayload)).outcome, 'blocked');
  retainedLocal.store.transaction(() =>
    retainedLocal.store.put('task', originalTask.id, originalTask.revision, originalTask),
  );
  const localEvaluation = await localSend('PrepareCandidateEvaluation', localPayload);
  assert.equal(localEvaluation.outcome, 'applied', JSON.stringify(localEvaluation));
  const localPreparation = ArtifactSchema.parse(localEvaluation.entity);
  const localStart = {
    taskId: connectedLocal.task.id,
    candidateId: localCandidate.id,
    preparationId: localPreparation.id,
  };
  for (const action of ['StartCandidateEvaluation', 'StartCandidateReview']) {
    const finished = Promise.withResolvers<void>();
    const off = retainedLocal.subscribe((event) => {
      if (
        event.type === 'task.updated' &&
        ['stopped', 'ready', 'failed', 'unknown'].includes(event.payload.state)
      )
        finished.resolve();
    });
    const started = await localSend(action, localStart);
    assert.equal(started.outcome, 'applied', JSON.stringify(started));
    await nativeWait(`Local ${action} completion`, finished.promise);
    off();
  }
  assert.equal(
    retainedLocal.snapshot().tasks.find((task) => task.id === originalTask.id)?.state,
    'ready',
  );
  assert.equal(retainedLocal.snapshot().candidateEvaluations[0]?.localAcceptance.available, true);
  assert.equal(
    retainedLocal.store.receipt(`native-completion:${localIntent.attempt_id}`),
    undefined,
  );
  assert.equal(connectedLocal.submissions(), 1);
  const destinationRef = 'refs/heads/feat/local-checked';
  const askedLocal = await localSend('AcceptCandidate', {
    taskId: originalTask.id,
    candidateId: localCandidate.id,
    destinationRef,
  });
  const localApproval = retainedLocal
    .snapshot()
    .approvals.find((value) => value.status === 'pending');
  assert(localApproval);
  assert.equal(localApproval.attemptId, localIntent.attempt_id);
  assert.equal(
    (await localSend('ResolveApproval', { binding: binding(localApproval), decision: 'approved' }))
      .outcome,
    'applied',
    JSON.stringify(askedLocal),
  );
  assert.equal(
    retainedLocal.snapshot().tasks.find((task) => task.id === originalTask.id)?.state,
    'accepted',
  );
  const localAccepted = git(connectedLocal.source.directory, ['rev-parse', destinationRef])
    .toString()
    .trim();
  assert.equal(
    git(connectedLocal.source.directory, ['rev-parse', `${localAccepted}^`])
      .toString()
      .trim(),
    connectedLocal.run.source.base,
  );
  assert.equal(
    git(connectedLocal.source.directory, ['show', `${destinationRef}:net.mjs`]).toString(),
    readFileSync(join(retainedLocal.home, 'scratch', connectedLocal.run.id, 'net.mjs'), 'utf8'),
  );
  const checkPermissionMode = async (permissionMode: string) => {
    const context = await nativeSetup(t, `google-${permissionMode}`);
    let controller = context.controller;
    const { task, command, appointment } = context;
    const payload = {
      taskId: task.id,
      profileId: context.fixtureProfile.facts.id,
      targetPath: 'net.mjs',
      policy: appointment.policy,
      consent: 'explicit',
      permissionMode,
      billingAttestation: {
        source: 'user-attested',
        subscriptionLoginConfirmed: true,
        paidExtraUsageDisabled: true,
      },
    };
    let prepared = await controller.execute(
      command('PrepareNativeRun', payload, task.revision),
      'local-owner',
    );
    assert.equal(prepared.outcome, 'applied');
    const before = controller.snapshot();
    assert.equal(
      (
        await controller.execute(
          command(
            'PrepareNativeRun',
            {
              ...payload,
              consent: 'saved',
              permissionMode: permissionMode === 'strict' ? 'request-review' : 'strict',
            },
            taskRevision(controller, task.id),
          ),
          'local-owner',
        )
      ).outcome,
      'blocked',
    );
    assert.deepEqual(controller.snapshot(), before);
    prepared = await controller.execute(
      command(
        'PrepareNativeRun',
        { ...payload, consent: 'saved' },
        taskRevision(controller, task.id),
      ),
      'local-owner',
    );
    assert.equal(prepared.outcome, 'applied');
    const run = RunSchema.parse(prepared.entity);
    assert.equal(
      controller.snapshot().routes.filter((route) => route.family === 'google' && !route.fake)
        .length,
      1,
    );
    controller = await context.restart();
    const retained = nativeCandidate(controller);
    const start = command(
      'StartRun',
      { taskId: task.id, runId: run.id },
      taskRevision(controller, task.id),
    );
    assert.equal((await controller.execute(start, 'local-owner')).outcome, 'applied');
    await context.wait(`Google ${permissionMode} candidate`, retained);
    assert.equal((await controller.execute(start, 'local-owner')).outcome, 'already-applied');
    assert.equal(context.submissions(), 1);
    assert.equal(context.children.length, 2);
    const attempt = controller.snapshot().attempts[0];
    assert(controller.store.nativePhasesComplete(attempt.id, 'google'));
    assert.equal(controller.store.nativePhasesComplete(attempt.id, 'anthropic'), false);
    assert.equal(
      controller.store.receipt(`native-application:${attempt.id}`)?.result.outcome,
      'applied',
    );
    const artifact = ArtifactSchema.parse(
      controller.store.receipt(`native-config:${attempt.id}`)?.result.entity,
    );
    const observed = JSON.parse(
      new ArtifactFiles(join(controller.home, 'artifacts')).read(artifact.hash).toString(),
    );
    assert.equal(observed.metadata.permissionMode, permissionMode);
    assert.equal(observed.metadata.creditFallback, 'disabled');
    assert.equal(observed.metadata.account, 'unknown');
    assert.equal(observed.metadata.billing, 'unknown');
    assert.equal(observed.billingAttestationHash, hashCanonical(payload.billingAttestation));
    assert.deepEqual(inspectSource(task.projectId, context.source.directory), run.source);
    controller = await context.restart();
    assert.equal(context.submissions(), 1);
    assert.equal(controller.snapshot().attempts.length, 1);
  };
  await nativeRows(
    ['request-review', 'strict', 'always-proceed', 'proceed-in-sandbox'],
    checkPermissionMode,
  );

  const retain = async ({
    consent,
    path,
    publicRun,
  }: {
    consent: 'explicit' | 'policy';
    path: string;
    publicRun: boolean;
  }) => {
    console.error(
      `Native fixture row: retained/${consent}/${path}/${publicRun ? 'public' : 'private'}`,
    );
    const context = await nativeSetup(t, 'success', {}, path);
    const {
      controller: initialController,
      appointment,
      task,
      command,
      source,
      clock,
      id,
    } = context;
    let controller = initialController;
    appointment.id += `-${consent}`;
    appointment.consent.source = consent;
    const committedTargets = committedFiles(source.directory, appointment.consent.sourceBase);
    for (const change of [
      { maximumSubmissions: 2 },
      { target: { ...appointment.target, baseHash: '0'.repeat(64) } },
      ...[
        'missing.md',
        '../outside.md',
        'docs/\nfile.md',
        'docs/\ud800.md',
        ...(path !== 'net.mjs' ? ['docs/zero.txt', 'docs/invalid.txt', 'docs/large.txt'] : []),
      ].map((path) => ({
        target: {
          path,
          baseHash:
            committedTargets.find((file) => file.path === path)?.hash ??
            appointment.target.baseHash,
        },
      })),
      { consent: { ...appointment.consent, nativeTrust: 'denied' } },
      { consent: { ...appointment.consent, policyHash: '0'.repeat(64) } },
      { expiresAt: clock.now() },
      { route: { ...appointment.route, fake: true } },
      { route: { ...appointment.route, qualified: true } },
      {
        policy: {
          ...appointment.policy,
          reserves: [
            { routeId: appointment.route.id, windowId: 'weekly', value: 5, unit: 'percent' },
          ],
        },
      },
      {
        policy: {
          ...appointment.policy,
          unknownUsage: { rule: 'fixed-allowance', allowance: { launches: 0, minutes: 5 } },
        },
      },
    ]) {
      assert.equal(
        controller.startNativePilot({
          ...appointment,
          ...change,
          ...('policy' in change
            ? { consent: { ...appointment.consent, policyHash: hashCanonical(change.policy) } }
            : {}),
        } as NativePilotAppointment).outcome,
        'blocked',
      );
      assert.equal(controller.store.intents().length, 0);
    }
    assert.equal(
      (await controller.execute(command('StartNativePilot', appointment), 'local-owner')).outcome,
      'unsupported',
    );
    assert(!controller.snapshot().routes.some((route) => route.id === appointment.route.id));
    const frozen = structuredClone(appointment);
    let startCommand: ReturnType<typeof command> | undefined;
    let nativeRouteId = frozen.route.id;
    if (publicRun) {
      const payload = {
        taskId: task.id,
        profileId: context.fixtureProfile.facts.id,
        targetPath: path,
        policy: frozen.policy,
        consent: 'explicit',
      };
      const before = controller.snapshot();
      for (const change of [
        { consent: 'saved' },
        { targetPath: 'missing.md' },
        { policy: { ...frozen.policy, effects: [] } },
        { policy: { ...frozen.policy, limits: { ...frozen.policy.limits, attempts: 1 } } },
      ]) {
        assert.equal(
          (
            await controller.execute(
              command('PrepareNativeRun', { ...payload, ...change }, task.revision),
              'local-owner',
            )
          ).outcome,
          'blocked',
        );
        assert.deepEqual(controller.snapshot(), before);
      }
      const prepare = command('PrepareNativeRun', payload, task.revision);
      let prepared = await controller.execute(prepare, 'local-owner');
      assert.equal(prepared.outcome, 'applied', JSON.stringify(prepared));
      assert.equal((await controller.execute(prepare, 'local-owner')).outcome, 'already-applied');
      assert.equal(context.children.length, 0);
      assert.equal(controller.store.intents().length, 0);
      if (consent === 'explicit') {
        const ordinaryRoute = RunSchema.parse(prepared.entity).roles[0].routeId;
        const count = controller.snapshot().routes.length;
        const beforeCredit = controller.snapshot();
        assert.equal(
          (
            await controller.execute(
              command(
                'PrepareNativeRun',
                { ...payload, creditPolicy: 'existing-credits', consent: 'saved' },
                taskRevision(controller, task.id),
              ),
              'local-owner',
            )
          ).outcome,
          'blocked',
        );
        assert.deepEqual(controller.snapshot(), beforeCredit);
        const credit = await controller.execute(
          command(
            'PrepareNativeRun',
            { ...payload, creditPolicy: 'existing-credits' },
            taskRevision(controller, task.id),
          ),
          'local-owner',
        );
        assert.equal(credit.outcome, 'applied');
        assert.notEqual(RunSchema.parse(credit.entity).roles[0].routeId, ordinaryRoute);
        assert.equal(controller.snapshot().routes.length, count + 1);
        prepared = await controller.execute(
          command(
            'PrepareNativeRun',
            { ...payload, consent: 'saved' },
            taskRevision(controller, task.id),
          ),
          'local-owner',
        );
        assert.equal(prepared.outcome, 'applied');
        assert.equal(RunSchema.parse(prepared.entity).roles[0].routeId, ordinaryRoute);
        assert.equal(controller.snapshot().routes.length, count + 1);
      }
      if (consent === 'policy') {
        const routeId = RunSchema.parse(prepared.entity).roles[0].routeId;
        const routeCount = controller.snapshot().routes.length;
        prepared = await controller.execute(
          command(
            'PrepareNativeRun',
            { ...payload, consent: 'saved' },
            taskRevision(controller, task.id),
          ),
          'local-owner',
        );
        assert.equal(prepared.outcome, 'applied');
        assert.equal(RunSchema.parse(prepared.entity).roles[0].routeId, routeId);
        assert.equal(controller.snapshot().routes.length, routeCount);
        controller = await context.restart();
      }
      const preview = RunSchema.parse(prepared.entity);
      nativeRouteId = preview.roles[0].routeId;
      assert.equal(
        controller.snapshot().nativeRuns.find((value) => value.runId === preview.id)?.stage,
        'prepared',
      );
      const plan = controller.store.receipt(`native-run:${preview.id}`)?.result.entity as Artifact;
      const retained = JSON.parse(
        new ArtifactFiles(join(controller.home, 'artifacts')).read(plan.hash).toString(),
      );
      assert.equal(retained.appointment.creditPolicy, 'ordinary');
      assert.equal(
        retained.appointment.expiresAt,
        frozen.policy.effects.find((grant) => grant.action === 'write-scratch')?.expiresAt,
      );
      startCommand = command(
        'StartRun',
        { taskId: task.id, runId: preview.id },
        taskRevision(controller, task.id),
      );
    }
    const sealed = nativeCandidate(controller);
    let activeReplay: Promise<unknown> | undefined;
    context.onInput((message) => {
      if (message.method === 'turn/start') {
        const intents = controller.store.intents().length;
        const submissions = context.submissions();
        const processes = context.children.length;
        if (startCommand)
          activeReplay = controller
            .execute(startCommand, 'local-owner')
            .then((result) => assert.equal(result.outcome, 'already-applied'));
        else assert.equal(controller.startNativePilot(frozen).outcome, 'already-applied');
        assert.equal(controller.store.intents().length, intents);
        assert.equal(context.submissions(), submissions);
        assert.equal(context.children.length, processes);
      }
    });
    assert.equal(
      startCommand
        ? (await controller.execute(startCommand, 'local-owner')).outcome
        : controller.startNativePilot(appointment).outcome,
      'applied',
    );
    appointment.consent.nativeTrust = 'denied' as 'accepted';
    appointment.policy.effects.length = 0;
    appointment.route.qualified = true;
    appointment.target.path = 'docs/other.md';
    appointment.target.baseHash = '0'.repeat(64);
    await context.wait('candidate', sealed);
    if (activeReplay) await context.wait('active replay', activeReplay);
    const run = controller.snapshot().runs.at(-1);
    assert(run);
    const attempt = controller.store.intents()[0];
    assert.equal(context.submissions(), 1);
    assert.equal(context.children.length, 3);
    const completion = controller.store.receipt(`native-completion:${attempt.attempt_id}`)?.result
      .entity as Artifact;
    const facts = JSON.parse(
      new ArtifactFiles(join(controller.home, 'artifacts')).read(completion.hash).toString(),
    );
    assert.equal(facts.reason, null);
    assert.equal(facts.quiescent, true);
    if (!publicRun && consent === 'explicit' && path === 'net.mjs') {
      const previous = controller.store.nativeProcesses(attempt.attempt_id);
      controller.store.db.exec('ALTER TABLE native_processes RENAME TO native_processes_saved');
      controller.store.db.exec(
        readFileSync(
          new URL('../../migrations/004-native-attempt-ownership.sql', import.meta.url),
          'utf8',
        ),
      );
      controller.store.db.exec('INSERT INTO native_processes SELECT * FROM native_processes_saved');
      dropBeyondVersionFour(
        controller.store.db,
        fileURLToPath(new URL('../../migrations/', import.meta.url)),
      );
      controller.store.applyMigrations(
        fileURLToPath(new URL('../../migrations/', import.meta.url)),
      );
      assert.deepEqual(controller.store.nativeProcesses(attempt.attempt_id), previous);
      assert.equal(
        controller.store.db.prepare('PRAGMA user_version').get()?.user_version,
        readdirSync(new URL('../../migrations/', import.meta.url)).filter((name) =>
          /^\d{3}-[a-z0-9-]+\.sql$/.test(name),
        ).length,
      );
      assert.equal(
        controller.store.db.prepare('SELECT count(*) AS count FROM activity_output').get()?.count,
        0,
      );
      assert.equal('enabled' in controller.store.googleUsageReader(), false);
      assert.deepEqual(controller.store.googleMetadataOperations(), []);
      assert.equal(controller.store.googleAcpSetup().state, 'uninitialized');
    }

    assert(
      controller.store
        .nativeProcesses(attempt.attempt_id)
        .every((phase) => phase.state === 'quiescent' && groupAbsent(phase.process_group)),
    );
    assert.equal(
      controller.store.receipt(`native-application:${attempt.attempt_id}`)?.result.outcome,
      'applied',
    );
    assert.equal(controller.snapshot().tasks[0].state, 'stopped');
    assert.equal(
      controller.snapshot().routes.find((route) => route.id === nativeRouteId)?.qualified,
      false,
    );
    assert.equal(
      controller.snapshot().routes.find((route) => route.id === nativeRouteId)?.fake,
      false,
    );
    assert.equal(
      startCommand
        ? (await controller.execute(startCommand, 'local-owner')).outcome
        : controller.startNativePilot(frozen).outcome,
      'already-applied',
    );
    if (!publicRun)
      assert.equal(
        controller.startNativePilot({ ...frozen, creditPolicy: 'existing-credits' }).outcome,
        'denied',
      );
    assert.equal(
      controller.snapshot().nativeRuns.find((value) => value.runId === run.id)?.stage,
      'retain-only',
    );
    const candidate = controller.store.list<Candidate>('candidate').at(-1);
    assert(candidate);
    const expected = committedFiles(source.directory, run.source.base).map(
      ({ content: _content, ...file }) => file,
    );
    const actual = readFiles(join(controller.home, 'scratch', run.id)).map(
      ({ content: _content, ...file }) => file,
    );
    assert.deepEqual(
      actual.filter((file) => file.path !== frozen.target.path),
      expected.filter((file) => file.path !== frozen.target.path),
    );
    assert.equal(
      controller.store.db.prepare('SELECT COUNT(*) AS count FROM evidence').get()?.count,
      0,
    );
    assert.equal(
      readFileSync(join(controller.home, 'scratch', run.id, frozen.target.path), 'utf8'),
      fixtureContent(frozen.target.path),
    );
    assert.equal(
      git(source.directory, ['show', `${run.source.base}:${frozen.target.path}`]).toString(),
      readFileSync(join(source.directory, frozen.target.path), 'utf8'),
    );
    for (const kind of ['command', 'accept', 'check', 'review']) {
      const approval: Approval = {
        approvalId: id('apr'),
        taskId: task.id,
        attemptId: attempt.attempt_id,
        generation: 0,
        action: 'run-check',
        target: 'node --test',
        revision: 0,
        requester: 'Controller',
        consequence: 'A synthetic pending continuation.',
        status: 'pending',
      };
      const {
        status: _status,
        requester: _requester,
        consequence: _consequence,
        ...binding
      } = approval;
      const request = { kind };
      controller.store.transaction(() => {
        controller.store.put('approval', approval.approvalId, 0, approval);
        controller.store.db
          .prepare(
            "INSERT INTO pending_effects(approval_id,task_id,attempt_id,task_revision,effect_hash,request,state) VALUES (?,?,?,?,?,?,'pending')",
          )
          .run(
            approval.approvalId,
            task.id,
            attempt.attempt_id,
            taskRevision(controller, task.id),
            hashCanonical(request),
            canonicalJson(request),
          );
      });
      assert.equal(
        (
          await controller.execute(
            command(
              'ResolveApproval',
              { binding, decision: 'approved' },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          )
        ).reason,
        'native-pilot-retain-only',
      );
      assert.equal(
        controller.store.get<Approval>('approval', approval.approvalId)?.status,
        'pending',
      );
      assert.equal(
        (
          await controller.execute(
            command(
              'ResolveApproval',
              { binding, decision: 'denied' },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          )
        ).outcome,
        'applied',
      );
    }
    assert.equal(controller.store.intents().length, 1);
    assert.equal(
      controller.store.db.prepare('SELECT COUNT(*) AS count FROM evidence').get()?.count,
      0,
    );
    const changes = await controller.execute(
      command('GetChanges', { taskId: task.id }),
      'local-owner',
    );
    assert.equal(changes.data?.kind, 'changes');
    const proposal = controller.store.receipt(`native-proposal:${attempt.attempt_id}`)?.result
      .entity as Artifact;
    const retained = await controller.execute(
      command('GetArtifact', { artifactId: proposal.id, offset: 0, limit: 65536 }),
      'local-owner',
    );
    assert.equal(retained.data?.kind, 'artifact');
    const exported = await controller.execute(
      command(
        'ExportPatch',
        { taskId: task.id, candidateId: candidate.id },
        taskRevision(controller, task.id),
      ),
      'local-owner',
    );
    assert.equal(exported.outcome, 'applied');
    const patch = ArtifactSchema.parse(exported.entity);
    for (const name of ['StartRun', 'ResumeRun', 'SwitchRoute', 'AcceptCandidate'] as const) {
      const payload: Record<string, unknown> =
        name === 'AcceptCandidate'
          ? {
              taskId: task.id,
              candidateId: candidate.id,
              destinationRef: 'refs/heads/feat/native-fixture',
            }
          : {
              taskId: task.id,
              runId: run.id,
              ...(name === 'SwitchRoute'
                ? { routeId: context.fixtures.snapshot.routes[0].id }
                : {}),
            };
      assert.equal(
        (
          await controller.execute(
            command(name, payload, taskRevision(controller, task.id)),
            'local-owner',
          )
        ).reason,
        'native-pilot-retain-only',
      );
    }
    await nativeWait(
      'controller close',
      Promise.resolve().then(() => controller.close()),
      10_000,
    );
    console.error('Native fixture stage: ordinary reopen');
    const reopened = new Controller({
      home: controller.home,
      now: clock.now,
      id,
      scenarioForRoute: () => 'approval',
    });
    try {
      assert.equal(
        startCommand
          ? (await reopened.execute(startCommand, 'local-owner')).outcome
          : reopened.startNativePilot(frozen).outcome,
        'already-applied',
      );
      assert.equal(
        (
          await reopened.execute(
            command(
              'ResumeRun',
              { taskId: task.id, runId: run.id },
              taskRevision(reopened, task.id),
            ),
            'local-owner',
          )
        ).reason,
        'native-pilot-retain-only',
      );
      const chunk = await reopened.execute(
        command('GetArtifact', { artifactId: patch.id, offset: 0, limit: 65536 }),
        'local-owner',
      );
      assert.equal(chunk.data?.kind, 'artifact');
      assert.equal(reopened.store.intents().length, 1);
      const amended = await reopened.execute(
        command(
          'AmendTask',
          { taskId: task.id, title: task.title, outcome: task.outcome, criteria: task.criteria },
          taskRevision(reopened, task.id),
        ),
        'local-owner',
      );
      assert.equal(amended.outcome, 'applied');
      assert.equal(TaskSchema.parse(amended.entity).runId, null);
      assert(reopened.store.receipt(`native-run:${run.id}`));
      const freshPolicy = {
        ...frozen.policy,
        methods: frozen.policy.methods?.map((method) => ({
          ...method,
          reviewerRole: 'advisor' as const,
        })),
        effects: frozen.policy.effects.map((grant) => ({
          ...grant,
          expiresAt: new Date(Date.parse(grant.expiresAt) + 1).toISOString(),
        })),
      };
      const prepared = await reopened.execute(
        command(
          'PrepareRun',
          { taskId: task.id, policy: freshPolicy, roles: quickRoles(context.fixtures) },
          taskRevision(reopened, task.id),
        ),
        'local-owner',
      );
      assert.equal(prepared.outcome, 'applied', JSON.stringify(prepared));
      const ordinary = RunSchema.parse(prepared.entity);
      const resealed = nativeCandidate(reopened);
      let stopped: Promise<unknown> | undefined;
      const off = context.observe(reopened, (event) => {
        if (event.type === 'attempt.output' && event.payload.attemptId !== attempt.attempt_id) {
          off();
          writeFileSync(
            join(reopened.home, 'scratch', ordinary.id, 'net.mjs'),
            git(source.directory, ['show', `${run.source.base}:net.mjs`]),
          );
          writeFileSync(
            join(reopened.home, 'scratch', ordinary.id, frozen.target.path),
            fixtureContent(frozen.target.path),
          );
          stopped = reopened.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: ordinary.id },
              taskRevision(reopened, task.id),
            ),
            'local-owner',
          );
        }
      });
      assert.equal(
        (
          await reopened.execute(
            command('StartRun', { taskId: task.id, runId: ordinary.id }, prepared.revision),
            'local-owner',
          )
        ).outcome,
        'applied',
      );
      await context.wait('ordinary candidate', resealed);
      if (stopped) await context.wait('ordinary stop', stopped);
      const ordinaryCandidate = reopened.snapshot().candidates.at(-1);
      assert(ordinaryCandidate);
      assert.equal(ordinaryCandidate.hash, candidate.hash);
      assert.notEqual(ordinaryCandidate.id, candidate.id);
      assert.equal(
        (
          await reopened.execute(
            command(
              'AcceptCandidate',
              {
                taskId: task.id,
                candidateId: candidate.id,
                destinationRef: 'refs/heads/feat/native-fixture',
              },
              taskRevision(reopened, task.id),
            ),
            'local-owner',
          )
        ).reason,
        'candidate-not-current',
      );
    } finally {
      await nativeWait(
        'reopened close',
        Promise.resolve().then(() => reopened.close()),
        10_000,
      );
    }
  };
  // One case at a time. After Stop the ordinary worker has one second to end, and a second case in
  // this process can hold the event loop for longer. The exit then goes unseen until it is too late.
  for (const row of [
    { consent: 'explicit', path: 'net.mjs', publicRun: false },
    { consent: 'policy', path: 'net.mjs', publicRun: false },
    { consent: 'explicit', path: 'docs/providers.md', publicRun: false },
    { consent: 'policy', path: 'docs/案内.md', publicRun: false },
    { consent: 'explicit', path: 'docs/providers.md', publicRun: true },
    { consent: 'policy', path: 'docs/案内.md', publicRun: true },
  ] as const)
    await retain(row);

  const evaluate = async (scenario: string) => {
    const repositoryScenario = scenario.startsWith('repository-');
    const anthropicScenario =
      scenario === 'anthropic-checked' || scenario === 'anthropic-review-metadata-owned';
    const googleScenario = scenario === 'google-checked';
    const passedReview =
      scenario === 'checked' ||
      scenario === 'project-checked' ||
      scenario === 'repository-checked' ||
      scenario === 'repository-recovered' ||
      anthropicScenario ||
      googleScenario;
    console.error(`Native fixture row: evaluation/${scenario}`);
    const inventoryEntered = Promise.withResolvers<void>();
    const inventoryRelease = Promise.withResolvers<void>();
    let inventoryCalls = 0;
    let inventorySignal: AbortSignal | undefined;
    const socketRoot = repositoryScenario
      ? mkdtempSync(join(realpathSync(checkOwner()?.stateRoot ?? tmpdir()), 'ck-socket-'))
      : undefined;
    const context = await nativeSetup(
      t,
      anthropicScenario || googleScenario
        ? anthropicScenario
          ? 'anthropic-checked'
          : 'google-checked'
        : repositoryScenario
          ? 'repository-checked'
          : scenario === 'failed'
            ? 'success'
            : scenario === 'review-blocked'
              ? 'checked-blocked'
              : 'checked',
      scenario === 'repository-checked'
        ? {
            home: join(socketRoot as string, 'home'),
            googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
            prepareVerification: async (input) => {
              inventoryCalls++;
              inventorySignal = input.budget.signal;
              inventoryEntered.resolve();
              await inventoryRelease.promise;
              throw Error(
                input.budget.signal?.aborted
                  ? 'cancelled inventory'
                  : 'incomplete inventory fixture',
              );
            },
          }
        : scenario === 'repository-recovered'
          ? { home: join(socketRoot as string, 'home') }
          : {},
    );
    if (socketRoot)
      t.after(async () => {
        inventoryRelease.resolve();
        await context.controller.close();
        rmSync(socketRoot, { recursive: true, force: true });
      });
    let controller = context.controller;
    if (repositoryScenario) {
      context.appointment.policy.limits.minutes = 16;
      assert.equal(context.appointment.policy.unknownUsage.rule, 'fixed-allowance');
      if (context.appointment.policy.unknownUsage.rule === 'fixed-allowance')
        context.appointment.policy.unknownUsage.allowance.minutes = 16;
    }

    const { command, task, appointment, clock } = context;
    const retained = nativeCandidate(controller);
    if (passedReview) {
      if (repositoryScenario) {
        const payload = {
          taskId: task.id,
          profileId: context.fixtureProfile.facts.id,
          policy: appointment.policy,
          consent: 'explicit',
        };
        for (const change of [
          {
            policy: {
              ...appointment.policy,
              effects: appointment.policy.effects.filter(
                (grant) => grant.action !== 'run-native-tools',
              ),
            },
          },
          {
            policy: {
              ...appointment.policy,
              effects: appointment.policy.effects.map((grant) =>
                grant.action === 'run-native-tools' ? { ...grant, revoked: true } : grant,
              ),
            },
          },
          {
            policy: {
              ...appointment.policy,
              effects: appointment.policy.effects.map((grant) =>
                grant.action === 'run-native-tools'
                  ? { ...grant, target: 'another-project' }
                  : grant,
              ),
            },
          },
          { consent: 'saved' },
        ]) {
          const before = controller.snapshot();
          assert.equal(
            (
              await controller.execute(
                command('PrepareNativeRun', { ...payload, ...change }, task.revision),
                'local-owner',
              )
            ).outcome,
            'blocked',
          );
          assert.deepEqual(controller.snapshot(), before);
          assert.equal(controller.store.intents().length, 0);
        }
      }
      const prepared = await controller.execute(
        command(
          'PrepareNativeRun',
          {
            taskId: task.id,
            profileId: context.fixtureProfile.facts.id,
            ...(anthropicScenario || googleScenario
              ? {
                  billingAttestation: {
                    source: 'user-attested',
                    subscriptionLoginConfirmed: true,
                    paidExtraUsageDisabled: true,
                  },
                }
              : {}),
            ...(googleScenario ? { permissionMode: 'request-review' } : {}),
            ...(repositoryScenario ? {} : { targetPath: 'net.mjs' }),
            policy: appointment.policy,
            consent: 'explicit',
          },
          task.revision,
        ),
        'local-owner',
      );
      assert.equal(prepared.outcome, 'applied');
      const nativeRun = RunSchema.parse(prepared.entity);
      // A sixteen-minute repository run keeps eleven minutes for evaluation, so the floor applies.
      assert.equal(
        controller.snapshot().nativeRuns.find((value) => value.runId === nativeRun.id)
          ?.maximumTaskMs,
        300000,
      );
      if (scenario === 'repository-checked') {
        const tools = appointment.policy.effects.find(
          (grant) => grant.action === 'run-native-tools',
        );
        assert(tools);
        assert.equal(controller.snapshot().nativeRuns[0].expiresAt, tools.expiresAt);
        const key = `grant:${hashCanonical({ taskId: tools.taskId, action: tools.action, target: tools.target, expiresAt: tools.expiresAt })}`;
        assert.equal(controller.store.receipt(key), undefined);
      }
      assert.equal(
        (
          await controller.execute(
            command('StartRun', { taskId: task.id, runId: nativeRun.id }, prepared.revision),
            'local-owner',
          )
        ).outcome,
        'applied',
      );
    } else assert.equal(controller.startNativePilot(appointment).outcome, 'applied');
    await context.wait(`${scenario} candidate`, retained);
    const run = controller.snapshot().runs.at(-1);
    const candidate = controller.snapshot().candidates.at(-1);
    assert(run && candidate);
    const revision = () => taskRevision(controller, task.id);
    if (scenario === 'repository-recovered') {
      const intent = controller.store.intents()[0];
      assert(intent);
      const completionKey = `native-completion:${intent.attempt_id}`;
      const oldCompletion = ArtifactSchema.parse(
        controller.store.receipt(completionKey)?.result.entity,
      );
      const artifactFiles = new ArtifactFiles(join(controller.home, 'artifacts'));
      const completionBody = JSON.parse(artifactFiles.read(oldCompletion.hash).toString('utf8'));
      const published = artifactFiles.publish(
        Buffer.from(canonicalJson({ ...completionBody, reason: 'protocol' })),
      );
      const completion = ArtifactSchema.parse({ ...oldCompletion, ...published });
      controller.store.transaction(() => {
        controller.store.put('artifact', completion.id, 1, completion);
        controller.store.db
          .prepare('UPDATE receipts SET request_hash=?,result=? WHERE command_key=?')
          .run(
            completion.hash,
            canonicalJson({ outcome: 'applied', entity: completion }),
            completionKey,
          );
        controller.store.db
          .prepare('DELETE FROM receipts WHERE command_key IN (?,?)')
          .run(`native-capture:${intent.attempt_id}`, `native-proposal:${intent.attempt_id}`);
        const current = controller.store.get<Task>('task', task.id) as Task;
        controller.store.put('task', current.id, current.revision + 1, {
          ...current,
          state: 'running',
          revision: current.revision + 1,
          next: 'Native work is running.',
        });
      });
      controller = await context.restart();
      assert.equal(
        (
          await controller.execute(
            command('StopRun', { taskId: task.id, runId: run.id }, revision()),
            'local-owner',
          )
        ).outcome,
        'applied',
      );
      assert.equal(controller.store.receipt(`native-prepared:${run.id}`), undefined);
      assert.equal(
        controller.store.receipt(`native-recovery:${intent.attempt_id}`)?.result.outcome,
        'applied',
      );
    }
    const originalRun = structuredClone(run);
    const payload = {
      taskId: task.id,
      candidateId: candidate.id,
      checkRecipeId: scenario === 'project-checked' ? 'project-node-tests-v1' : 'node-tests-v1',
      ...(scenario === 'project-checked' ? { testFiles: ['net.test.mjs'] } : {}),
      reviewer: {
        profileId: context.reviewerProfile.facts.id,
        methodId: 'keep-it-simple',
        cycles: 1,
      },
      consent: 'explicit',
      grants: [
        {
          taskId: task.id,
          action: 'run-check',
          target: 'node --test',
          expiresAt: new Date(Date.parse(clock.now()) + 86400000).toISOString(),
          revoked: false,
          usesRemaining: 1,
        },
        {
          taskId: task.id,
          action: 'run-review',
          target: 'keep-it-simple/cycle-1',
          expiresAt: new Date(Date.parse(clock.now()) + 86400000).toISOString(),
          revoked: false,
          usesRemaining: 1,
        },
      ],
    };
    if (scenario === 'repository-checked') {
      const policy = process.env.PROVENANCE_PATTERN;
      process.env.PROVENANCE_PATTERN = 'private fixture identity';
      const server = await serveController(controller);
      const client = await connectController({
        ...readControllerEndpoint(controller.home),
        actor: { id: 'terminal', kind: 'cli' },
        timeoutMs: 2000,
      });
      const send = (input: unknown) => client.command(CommandSchema.parse(input));
      const fixedPayload = {
        ...payload,
        checkRecipeId: 'crewkite-verify-v1',
        grants: payload.grants.map((grant) =>
          grant.action === 'run-check' ? { ...grant, target: 'crewkite verify' } : grant,
        ),
      };
      const preparing = command('PrepareCandidateEvaluation', fixedPayload, revision());
      const artifactsBefore = controller.store.list('artifact').length;
      const pending = send(preparing);
      let repeat: Promise<unknown> | undefined;
      try {
        await context.wait('verification inventory entered', inventoryEntered.promise);
        repeat = controller.execute(preparing, 'local-owner');
        assert.equal(inventoryCalls, 1);
        assert.equal(
          (
            await controller.execute(
              { ...preparing, payload: { ...fixedPayload, consent: 'saved' } },
              'local-owner',
            )
          ).reason,
          'idempotency-key-reused',
        );
        assert.equal(
          (
            await controller.execute(
              { ...preparing, command: 'StopRun', payload: { taskId: task.id, runId: run.id } },
              'local-owner',
            )
          ).reason,
          'idempotency-key-reused',
        );
        assert.equal(
          (await send(command('PrepareCandidateEvaluation', fixedPayload, revision()))).reason,
          'verification-preparation-busy',
        );
        const read = await send(command('GetSnapshot', {}));
        assert.equal(read.outcome, 'applied');
        assert(read.data?.kind === 'snapshot');
        assert(read.data.snapshot.tasks.some((value) => value.id === task.id));
        assert.equal(controller.store.receipt(preparing.key), undefined);
        const stopped = await send(
          command('StopRun', { taskId: task.id, runId: run.id }, revision()),
        );
        assert.equal(stopped.outcome, 'applied');
        assert.equal(inventorySignal?.aborted, true);
        inventoryRelease.resolve();
        const result = await context.wait('cancelled verification preparation', pending);
        assert.equal(result.outcome, 'stale-revision');
        assert.deepEqual(await context.wait('joined verification preparation', repeat), result);
        assert.equal(inventoryCalls, 1);
        assert.equal(controller.store.receipt(`evaluation-ready:${run.id}`), undefined);
        assert.equal(controller.store.list('artifact').length, artifactsBefore);
        assert.equal(
          (await send(command('PrepareCandidateEvaluation', fixedPayload, revision()))).reason,
          'verification-preparation-unavailable',
        );
        assert.equal(inventoryCalls, 2);
      } finally {
        inventoryRelease.resolve();
        await Promise.allSettled([pending, ...(repeat ? [repeat] : [])]);
        client.close();
        await server.close();
        if (policy === undefined) delete process.env.PROVENANCE_PATTERN;
        else process.env.PROVENANCE_PATTERN = policy;
      }
    }
    if (scenario === 'checked') {
      for (const change of [
        { consent: 'saved' },
        { reviewer: { ...payload.reviewer, methodId: 'second-opinion' } },
        {
          grants: payload.grants.map((grant, index) =>
            index ? grant : { ...grant, revoked: true },
          ),
        },
        {
          grants: payload.grants.map((grant, index) =>
            index ? grant : { ...grant, action: 'accept-candidate' },
          ),
        },
      ]) {
        const before = controller.snapshot();
        assert.equal(
          (
            await controller.execute(
              command('PrepareCandidateEvaluation', { ...payload, ...change }, revision()),
              'local-owner',
            )
          ).outcome,
          'blocked',
        );
        assert.deepEqual(controller.snapshot(), before);
      }
    }
    if (anthropicScenario || googleScenario) {
      assert.deepEqual(
        controller.store
          .nativeProcesses(controller.snapshot().attempts[0].id)
          .map((phase) => phase.phase),
        [googleScenario ? 'google-config' : 'auth-status', 'native-task'],
      );
      assert.equal(
        (
          await controller.execute(
            command(
              'PrepareCandidateEvaluation',
              {
                ...payload,
                reviewer: { ...payload.reviewer, profileId: context.fixtureProfile.facts.id },
              },
              revision(),
            ),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
    }
    if (repositoryScenario) {
      const before = controller.snapshot();
      assert.equal(
        (
          await controller.execute(
            command(
              'PrepareCandidateEvaluation',
              {
                ...payload,
                reviewer: { ...payload.reviewer, profileId: context.fixtureProfile.facts.id },
              },
              revision(),
            ),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
      assert.deepEqual(controller.snapshot(), before);
    }
    const prepare = command('PrepareCandidateEvaluation', payload, revision());
    const prepared = await controller.execute(prepare, 'local-owner');
    assert.equal(prepared.outcome, 'applied');
    let artifact = ArtifactSchema.parse(prepared.entity);
    assert.equal((await controller.execute(prepare, 'local-owner')).outcome, 'already-applied');
    assert.equal(controller.snapshot().attempts.length, 1);
    assert.equal(controller.snapshot().evidence.length, 0);
    assert.deepEqual(controller.snapshot().runs.at(-1), originalRun);
    const preview = controller.snapshot().candidateEvaluations[0];
    assert.equal(preview?.preparationId, artifact.id);
    assert.equal(preview.stage, 'prepared');
    assert.equal(preview.recipe, payload.checkRecipeId);
    assert.deepEqual(
      preview.testFiles.map((file) => file.path),
      scenario === 'project-checked' ? ['net.test.mjs'] : [],
    );
    assert.deepEqual(preview.checkStart, { available: true, reason: 'available' });
    assert.deepEqual(preview.reviewStart, { available: false, reason: 'checks-required' });
    assert.equal(preview.creditPolicy, 'ordinary');
    assert.equal(preview.reviewer.independence, 'process-only');
    if (repositoryScenario) {
      assert(preview.repository);
      assert.equal(preview.target, undefined);
      assert.deepEqual(preview.repository, controller.snapshot().nativeRuns[0].repository);
      assert.equal(
        controller.store.receipt(`native-application:${controller.store.intents()[0].attempt_id}`),
        undefined,
      );
      const writerAttemptId = controller.store.intents()[0].attempt_id;
      assert.equal(
        controller.store.receipt(
          `${scenario === 'repository-recovered' ? 'native-recovery' : 'native-capture'}:${writerAttemptId}`,
        )?.result.outcome,
        'applied',
      );
      // The completion record counts the command output the writer saw and ignored.
      const completion = ArtifactSchema.parse(
        controller.store.receipt(`native-completion:${controller.store.intents()[0].attempt_id}`)
          ?.result.entity,
      );
      assert.deepEqual(
        JSON.parse(
          new ArtifactFiles(join(controller.home, 'artifacts')).read(completion.hash).toString(),
        ).ignoredNotifications,
        { [createHash('sha256').update('item/commandExecution/outputDelta').digest('hex')]: 3 },
      );
    } else {
      assert(preview.target);
      assert.equal(preview.target.baseHash, appointment.target.baseHash);
      assert.notEqual(preview.target.candidateContentHash, preview.candidateHash);
    }
    const readState = () => ({
      cursor: controller.store.cursor(),
      receipts: controller.store.db.prepare('SELECT COUNT(*) AS count FROM receipts').get()?.count,
      artifacts: controller.store.list('artifact').length,
      intents: controller.store.intents().length,
    });
    const beforeRead = readState();
    assert.deepEqual(controller.snapshot().candidateEvaluations[0], preview);
    assert.deepEqual(readState(), beforeRead);
    const startPayload = () => ({
      taskId: task.id,
      candidateId: candidate.id,
      preparationId: artifact.id,
    });
    if (scenario === 'checked') {
      assert.equal(
        (
          await controller.execute(
            command('PrepareCandidateEvaluation', { ...payload, consent: 'saved' }, revision()),
            'local-owner',
          )
        ).outcome,
        'applied',
      );
      const latest = controller.store.receipt(`evaluation-ready:${run.id}`)?.result.entity;
      artifact = ArtifactSchema.parse(latest);
      context.fixtureProfile.facts.creditPolicies = ['existing-credits'];
      assert.equal(
        (
          await controller.execute(
            command('StartCandidateEvaluation', startPayload(), revision()),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
      assert.equal(controller.snapshot().attempts.length, 1);
      context.fixtureProfile.facts.creditPolicies = ['ordinary', 'existing-credits'];
      await controller.execute(
        command('StopRun', { taskId: task.id, runId: run.id }, revision()),
        'local-owner',
      );
      assert.equal(
        (
          await controller.execute(
            command('StartCandidateEvaluation', startPayload(), revision()),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
      const renewed = await controller.execute(
        command('PrepareCandidateEvaluation', payload, revision()),
        'local-owner',
      );
      artifact = ArtifactSchema.parse(renewed.entity);
      controller = await context.restart();
    }
    let checkLaunches = 0;
    let expiredAtClose = false;
    let replay: Promise<unknown> | undefined;
    const finished = Promise.withResolvers<void>();
    const off = context.observe(controller, (event) => {
      if (event.type === 'attempt.launched') {
        checkLaunches++;
        if (scenario === 'check-drain-expired')
          queueMicrotask(() => {
            const jobs = Reflect.get(controller, 'jobs') as Map<string, OwnedCommand>;
            const job = jobs.get(event.payload.id);
            assert(job instanceof OwnedCommand);
            job.child.once('close', () => {
              clock.advance(60001);
              expiredAtClose = true;
            });
          });
        replay = controller
          .execute(command('StartCandidateEvaluation', startPayload(), revision()), 'local-owner')
          .then((result) => assert.equal(result.outcome, 'already-applied'));
      }
      if (event.type === 'task.updated' && event.payload.state === 'checking') {
        if (scenario === 'expired-intent') clock.advance(86400001);
        if (scenario === 'revoked-intent') {
          const artifactFiles = new ArtifactFiles(join(controller.home, 'artifacts'));
          const plan = JSON.parse(artifactFiles.read(artifact.hash).toString('utf8'));
          controller.store.transaction(() =>
            controller.store.db
              .prepare('DELETE FROM receipts WHERE command_key=?')
              .run(`evaluation-consent:${plan.scopeHash}`),
          );
        }
      }
      if (
        scenario === 'stop-intent' &&
        event.type === 'task.updated' &&
        event.payload.state === 'checking'
      )
        void controller
          .execute(
            command('StopRun', { taskId: task.id, runId: run.id }, event.payload.revision),
            'local-owner',
          )
          .then((result) => assert.equal(result.outcome, 'applied'));
      if (event.type === 'task.updated') {
        if (['interrupted', 'unknown'].includes(event.payload.state))
          finished.reject(new Error(`Check fixture ended ${event.payload.state}.`));
        if (['stopped', 'failed'].includes(event.payload.state)) finished.resolve();
      }
    });
    const started = await controller.execute(
      command('StartCandidateEvaluation', startPayload(), revision()),
      'local-owner',
    );
    assert.equal(started.outcome, 'applied');
    await context.wait(`${scenario} check completion`, finished.promise);
    if (replay) await context.wait(`${scenario} replay`, replay);
    off();
    assert.equal(checkLaunches, scenario.endsWith('intent') ? 0 : 1);
    const snapshot = controller.snapshot();
    assert.equal(snapshot.attempts.length, 2);
    assert.equal(context.submissions(), 1);
    assert.equal(context.children.length, anthropicScenario || googleScenario ? 2 : 3);
    assert.equal(snapshot.reviewJobs?.length, 0);
    assert.equal(snapshot.evidence.length, scenario.endsWith('intent') ? 0 : 1);
    if (!scenario.endsWith('intent')) {
      assert.equal(
        snapshot.evidence[0].passed,
        scenario !== 'failed' && scenario !== 'check-drain-expired',
      );
      assert.equal(snapshot.evidence[0].evaluator.startsWith('node:'), true);
      const intent = controller.store.intents().at(-1);
      assert(intent);
      const route = snapshot.routes.find((route) => route.id === intent.route_id);
      assert.equal(route?.fake, false);
      assert.equal(route?.qualified, false);
      assert.equal(route?.family, 'local');
      if (scenario === 'check-drain-expired') {
        assert.equal(expiredAtClose, true);
        assert.equal(intent.state, 'stopped');
        assert.equal(snapshot.tasks[0].state, 'failed');
        const metadata = controller.store.get<Artifact>(
          'artifact',
          snapshot.evidence[0].artifactId,
        );
        assert(metadata);
        const proof = JSON.parse(
          new ArtifactFiles(join(controller.home, 'artifacts'))
            .read(metadata.hash)
            .toString('utf8'),
        );
        assert.equal(proof.complete, true, 'expiry does not erase the complete Node report');
        assert.equal(proof.unchanged, true);
      }
    }
    assert.deepEqual(snapshot.runs.at(-1), originalRun);
    assert.notEqual(snapshot.tasks[0].state, 'ready');
    const evaluationPreview = snapshot.candidateEvaluations[0];
    assert(evaluationPreview);
    assert.equal(evaluationPreview.checkStart.available, false);
    assert.equal(
      evaluationPreview.stage,
      scenario.endsWith('intent')
        ? 'blocked'
        : scenario === 'failed' || scenario === 'check-drain-expired'
          ? 'check-failed'
          : 'awaiting-review',
    );
    assert.equal(
      evaluationPreview.reviewStart.available,
      !scenario.endsWith('intent') && scenario !== 'failed' && scenario !== 'check-drain-expired',
    );
    const reviewPayload = startPayload();
    const shouldReview = passedReview || scenario.startsWith('review-');
    if (!shouldReview) {
      assert.equal(
        (
          await controller.execute(
            command('StartCandidateReview', reviewPayload, revision()),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
    } else {
      const artifacts = new ArtifactFiles(join(controller.home, 'artifacts'));
      const evaluation = JSON.parse(artifacts.read(artifact.hash).toString('utf8'));
      if (scenario === 'checked') {
        const grant = evaluation.grants.find(
          (value: { action: string }) => value.action === 'run-review',
        );
        const grantKey = `grant:${hashCanonical({ taskId: grant.taskId, action: grant.action, target: grant.target, expiresAt: grant.expiresAt })}`;
        const consentKey = `evaluation-consent:${evaluation.scopeHash}`;
        const consent = controller.store.receipt(consentKey);
        assert(consent);
        const check = controller.snapshot().evidence.find((value) => !value.review);
        assert(check);
        for (const boundary of [
          'used-grant',
          'revoked-consent',
          'changed-check',
          'changed-profile',
          'review-budget',
        ]) {
          if (boundary === 'used-grant')
            controller.store.transaction(() =>
              controller.store.saveReceipt(grantKey, hashCanonical(grant), 'local-owner', {
                outcome: 'applied',
                entity: run,
              }),
            );
          if (boundary === 'revoked-consent')
            controller.store.transaction(() =>
              controller.store.db
                .prepare('DELETE FROM receipts WHERE command_key=?')
                .run(consentKey),
            );
          if (boundary === 'changed-check')
            controller.store.transaction(() =>
              controller.store.db
                .prepare("UPDATE evidence SET body=? WHERE candidate_id=? AND kind='check'")
                .run(canonicalJson({ ...check, definitionHash: '0'.repeat(64) }), candidate.id),
            );
          if (boundary === 'changed-profile')
            context.fixtureProfile.facts.creditPolicies = ['existing-credits'];
          const charged = controller.store.intents()[0];
          if (boundary === 'review-budget')
            controller.store.transaction(() =>
              controller.store.db
                .prepare('UPDATE launch_intents SET admitted_at=? WHERE attempt_id=?')
                .run(
                  new Date(
                    Date.parse(charged.finished_at as string) -
                      run.policy.policy.limits.minutes * 60000,
                  ).toISOString(),
                  charged.attempt_id,
                ),
            );
          const before = controller.snapshot();
          assert.equal(before.candidateEvaluations[0]?.reviewStart.available, false);
          assert.equal(
            before.candidateEvaluations[0]?.reviewStart.reason,
            boundary === 'used-grant'
              ? 'grant-unavailable'
              : boundary === 'revoked-consent'
                ? 'consent-unavailable'
                : boundary === 'changed-profile'
                  ? 'profile-unavailable'
                  : boundary === 'review-budget'
                    ? 'budget-exhausted'
                    : 'checks-required',
          );
          assert.equal(
            (
              await controller.execute(
                command('StartCandidateReview', reviewPayload, revision()),
                'local-owner',
              )
            ).outcome,
            'blocked',
            boundary,
          );
          assert.deepEqual(controller.snapshot(), before);
          assert.equal(context.submissions(), 1);
          assert.equal(context.children.length, 3);
          if (boundary === 'used-grant')
            controller.store.transaction(() =>
              controller.store.db.prepare('DELETE FROM receipts WHERE command_key=?').run(grantKey),
            );
          if (boundary === 'revoked-consent')
            controller.store.transaction(() =>
              controller.store.saveReceipt(
                consentKey,
                consent.hash,
                consent.principal,
                consent.result,
              ),
            );
          if (boundary === 'changed-check')
            controller.store.transaction(() =>
              controller.store.db
                .prepare("UPDATE evidence SET body=? WHERE candidate_id=? AND kind='check'")
                .run(canonicalJson(check), candidate.id),
            );
          if (boundary === 'changed-profile')
            context.fixtureProfile.facts.creditPolicies = ['ordinary', 'existing-credits'];
          if (boundary === 'review-budget')
            controller.store.transaction(() =>
              controller.store.db
                .prepare('UPDATE launch_intents SET admitted_at=? WHERE attempt_id=?')
                .run(charged.admitted_at, charged.attempt_id),
            );
        }
      }
      let reviewReplay: Promise<unknown> | undefined;
      let closing: Promise<void> | undefined;
      let stop: Promise<unknown> | undefined;
      const reviewed = Promise.withResolvers<void>();
      const offReview = context.observe(controller, (event) => {
        if (event.type === 'attempt.launched')
          reviewReplay = controller
            .execute(command('StartCandidateReview', reviewPayload, revision()), 'local-owner')
            .then((result) => assert.equal(result.outcome, 'already-applied'));
        if (
          event.type === 'task.updated' &&
          ['stopped', 'ready', 'failed', 'unknown'].includes(event.payload.state)
        )
          reviewed.resolve();
      });
      if (scenario === 'review-journal-read')
        context.onSpawn((phase) => {
          if (phase === 'task')
            context.children.at(-1)?.once('close', () =>
              queueMicrotask(() => {
                controller.store.db.exec(
                  'ALTER TABLE native_processes RENAME TO native_processes_unreadable',
                );
              }),
            );
        });
      context.onWritten((message) => {
        if (message.method !== 'turn/start' || context.submissions() !== 2) return;
        if (scenario === 'review-stop')
          stop = controller
            .execute(
              command('StopRun', { taskId: task.id, runId: run.id }, revision()),
              'local-owner',
            )
            .then((result) => assert.equal(result.outcome, 'applied'));
        if (scenario === 'review-close') closing = Promise.resolve(controller.close());
      });
      const reviewStart = command('StartCandidateReview', reviewPayload, revision());
      if (scenario === 'anthropic-review-metadata-owned') {
        const privateApi = controller as unknown as {
          saveOpenAiUsage: (value: {
            id: string;
            state: 'owned';
            attemptedAt: string;
            profileHash: string;
            groups: number[];
          }) => void;
        };
        controller.store.transaction(() =>
          privateApi.saveOpenAiUsage({
            id: context.id('cmd'),
            state: 'owned',
            attemptedAt: clock.now(),
            profileHash: '0'.repeat(64),
            groups: [123],
          }),
        );
        const routeReceipt = 'native-review-profile-route:openai-file-v1:existing-credits';
        assert.equal(controller.store.receipt(routeReceipt), undefined);
        const before = controller.snapshot();
        const intents = controller.store.intents().length;
        const refused = await controller.execute(reviewStart, 'local-owner');
        assert.equal(refused.outcome, 'blocked');
        assert.equal(refused.reason, 'openai-metadata-ownership-pending');
        assert(controller.store.receipt(reviewStart.key), 'the expected refusal is durable');
        assert.deepEqual(controller.snapshot(), before);
        assert.equal(controller.store.intents().length, intents);
        assert.equal(controller.snapshot().reviewJobs?.length, 0);
        assert.equal(controller.store.receipt(routeReceipt), undefined);
        offReview();
        return;
      }
      assert.equal((await controller.execute(reviewStart, 'local-owner')).outcome, 'applied');
      await context.wait(`${scenario} review completion`, reviewed.promise);
      if (reviewReplay) await context.wait(`${scenario} review replay`, reviewReplay);
      if (stop) await context.wait(`${scenario} review stop`, stop);
      if (closing) await context.wait(`${scenario} review close`, closing);
      offReview();
      if (scenario === 'review-close') controller = await context.restart();
      if (scenario === 'review-journal-read') {
        assert.equal(controller.snapshot().tasks[0].state, 'unknown');
        assert.equal(
          controller.store.db.prepare('SELECT COUNT(*) AS count FROM writer_leases').get()?.count,
          1,
        );
        assert.equal(
          controller.store.db.prepare('SELECT COUNT(*) AS count FROM reservations').get()?.count,
          1,
        );
        assert.equal(
          (
            await controller.execute(
              command('StopRun', { taskId: task.id, runId: run.id }, revision()),
              'local-owner',
            )
          ).reason,
          'writer-ownership-unknown',
        );
        assert.equal(controller.snapshot().tasks[0].state, 'unknown');
        controller.store.db.exec(
          'ALTER TABLE native_processes_unreadable RENAME TO native_processes',
        );
      }
      const result = controller.snapshot();
      const job = result.reviewJobs?.at(-1);
      assert(job && !job.scripted);
      if (scenario === 'repository-checked') {
        const artifact = ArtifactSchema.parse(
          controller.store.receipt(`native-review-input:${job.attemptId}`)?.result.entity,
        );
        const saved = JSON.parse(
          new ArtifactFiles(join(controller.home, 'artifacts'))
            .read(artifact.hash)
            .toString('utf8'),
        );
        assert.equal(saved.input.repository.candidateManifestHash, candidate.hash);
        assert.deepEqual(
          saved.input.repository.changes.map((change: { path: string }) => change.path),
          ['cli.mjs', 'docs/日本語.md', 'index.html', 'net.mjs'],
        );
        assert.equal(
          saved.input.repository.changes.find(
            (change: { path: string }) => change.path === 'index.html',
          ).candidate,
          null,
        );
        assert.equal(
          saved.input.repository.changes.find(
            (change: { path: string }) => change.path === 'docs/日本語.md',
          ).original,
          null,
        );
      }

      assert('writerAttemptId' in job);
      assert.equal(job.writerAttemptId, result.attempts[0].id);
      assert.equal(job.candidateId, candidate.id);
      assert.equal(job.preparationId, artifact.id);
      assert.equal(job.independence, 'process-only');
      assert.equal(context.submissions(), 2, scenario);
      assert.equal(context.children.length, anthropicScenario || googleScenario ? 5 : 6);
      assert.equal(result.attempts.length, 3);
      assert.equal(result.candidates.length, 1);
      assert.deepEqual(result.runs.at(-1), originalRun);
      const reviews = result.evidence.filter((value) => value.review).length;
      const expectedReviews = scenario === 'review-journal-read' ? 0 : 1;
      assert.equal(
        reviews,
        expectedReviews,
        reviews === expectedReviews
          ? undefined
          : `${scenario}: ${reviews} !== ${expectedReviews} saved reviews, ${reviewCompletion(controller, job.attemptId)}`,
      );
      const review = result.evidence.find((value) => value.review);
      if (scenario !== 'review-journal-read') {
        assert(review);
        assert.equal(review.passed, passedReview);
        assert.equal(review.evaluator.startsWith('native:openai:'), true);
        assert.equal(review.review?.job.scripted, false);
      }
      assert(controller.store.receipt(`native-review-submission:${job.attemptId}`));
      assert.equal(
        !!controller.store.receipt(`native-review-completion:${job.attemptId}`),
        scenario !== 'review-journal-read',
      );
      assert.equal(controller.store.receipt(`native-application:${job.attemptId}`), undefined);
      assert.equal(controller.store.receipt(`candidate:${job.attemptId}`), undefined);
      assert(
        controller.store
          .nativeProcesses(job.attemptId)
          .every(
            (phase) =>
              (scenario === 'review-journal-read' || phase.state === 'quiescent') &&
              groupAbsent(phase.process_group),
          ),
      );
      assert.equal(result.tasks[0].state === 'ready', passedReview);
      const retainedPreview = result.candidateEvaluations[0];
      assert(retainedPreview);
      assert.equal(
        retainedPreview.stage,
        scenario === 'review-journal-read' ? 'blocked' : 'reviewed',
      );
      assert.equal(retainedPreview.reviewStart.available, false);
      assert.equal(
        retainedPreview.review?.outcome,
        scenario === 'review-journal-read' ? undefined : passedReview ? 'passed' : 'blocked',
      );
      assert.equal(
        retainedPreview.remainingBudgets.attempts,
        appointment.policy.limits.attempts - 3,
      );
      if (scenario === 'checked') {
        clock.advance(86400001);
        const expiredPreview = controller.snapshot().candidateEvaluations[0];
        assert.equal(expiredPreview?.stage, 'reviewed');
        assert.deepEqual(expiredPreview.check, retainedPreview.check);
        assert.deepEqual(expiredPreview.review, retainedPreview.review);
        assert.equal(expiredPreview.reviewStart.available, false);
      }
      assert.equal(
        (
          await controller.execute(
            command('StartCandidateReview', reviewPayload, revision()),
            'local-owner',
          )
        ).outcome,
        'already-applied',
      );
      controller = await context.restart();
      assert.equal(
        (
          await controller.execute(
            command('StartCandidateReview', reviewPayload, revision()),
            'local-owner',
          )
        ).outcome,
        'already-applied',
      );
      assert.equal(controller.snapshot().attempts.length, 3);
      assert.equal(context.submissions(), 2);
      assert.equal(
        controller.store.db.prepare('SELECT COUNT(*) AS count FROM publications').get()?.count,
        0,
      );
    }
    assert.equal(
      (
        await controller.execute(
          command(
            'AcceptCandidate',
            {
              taskId: task.id,
              candidateId: candidate.id,
              destinationRef: 'refs/heads/feat/native-evaluated',
            },
            revision(),
          ),
          'local-owner',
        )
      ).reason,
      passedReview ? 'policy-identity' : 'native-pilot-retain-only',
    );
    controller = await context.restart();
    const intents = controller.store.intents().length;
    assert.equal(
      (
        await controller.execute(
          command('StartCandidateEvaluation', startPayload(), revision()),
          'local-owner',
        )
      ).outcome,
      'already-applied',
    );
    assert.equal(controller.store.intents().length, intents);
    assert.equal(context.submissions(), shouldReview ? 2 : 1);
  };
  await nativeRows(['checked', 'project-checked'], evaluate);
  // This row changes process-wide policy. Both row pools stay outside its lifetime.
  await evaluate('repository-checked');
  await evaluate('repository-recovered');
  await nativeRows(
    [
      'anthropic-checked',
      'google-checked',
      'failed',
      'check-drain-expired',
      'stop-intent',
      'expired-intent',
      'revoked-intent',
      'review-blocked',
      'anthropic-review-metadata-owned',
      'review-stop',
      'review-journal-read',
    ],
    evaluate,
  );
  // This row closes CrewKite in the middle of a review. A row beside it would hold the event loop
  // while the reviewer program ends, so the last look at that program could come before its exit.
  await evaluate('review-close');

  const prepareBoundary = async (boundary: string) => {
    console.error(`Native fixture row: preparation/${boundary}`);
    const context = await nativeSetup(t);
    const { controller, appointment, task, command, clock } = context;
    if (boundary === 'credit-unavailable')
      context.fixtureProfile.facts.creditPolicies = ['ordinary'];
    const policy = structuredClone(appointment.policy);
    if (boundary === 'oversized-plan')
      while (policy.effects.length < 100)
        policy.effects.push({
          ...policy.effects[0],
          action: 'run-check',
          target: `${'界'.repeat(2000)}${policy.effects.length}`,
        });
    if (boundary === 'unrelated-expired-grant')
      for (const grant of policy.effects)
        if (grant.action !== 'write-scratch') grant.expiresAt = clock.now();
    const payload = {
      taskId: task.id,
      profileId: context.fixtureProfile.facts.id,
      targetPath: 'net.mjs',
      policy,
      consent: 'explicit',
      creditPolicy:
        boundary === 'credit-unavailable' || boundary === 'credit-withdrawn'
          ? 'existing-credits'
          : 'ordinary',
    };
    const before = controller.snapshot();
    assert(
      Buffer.byteLength(canonicalJson(command('PrepareNativeRun', payload, task.revision))) <
        1024 * 1024,
    );
    const prepared = await controller.execute(
      command('PrepareNativeRun', payload, task.revision),
      'local-owner',
    );
    if (boundary === 'oversized-plan' || boundary === 'credit-unavailable') {
      assert.equal(prepared.outcome, 'blocked');
      assert.deepEqual(controller.snapshot(), before);
      assert.equal(controller.store.intents().length, 0);
      return;
    }
    assert.equal(prepared.outcome, 'applied', JSON.stringify(prepared));
    assert.equal(context.children.length, 0);
    const run = RunSchema.parse(prepared.entity);
    if (boundary === 'unrelated-expired-grant') return;
    if (boundary === 'stop-prepared') {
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
      assert.equal(
        controller.snapshot().nativeRuns.find((value) => value.runId === run.id)?.stage,
        'retain-only',
      );
    }
    if (boundary === 'credit-withdrawn') context.fixtureProfile.facts.creditPolicies = ['ordinary'];
    if (boundary === 'model-changed') context.fixtureProfile.facts.model = 'changed-profile-model';
    if (boundary === 'client-changed')
      context.fixtureProfile.client = {
        ...(context.fixtureProfile.client as NonNullable<typeof context.fixtureProfile.client>),
        sha256: '0'.repeat(64),
      };
    if (boundary === 'expired')
      clock.advance(
        Date.parse(
          appointment.policy.effects.find((grant) => grant.action === 'write-scratch')
            ?.expiresAt as string,
        ) -
          Date.parse(clock.now()) +
          1,
      );
    if (boundary === 'context-changed') {
      await controller.execute(
        command(
          'AmendTask',
          {
            taskId: task.id,
            title: `${task.title} changed`,
            outcome: task.outcome,
            criteria: task.criteria,
          },
          taskRevision(controller, task.id),
        ),
        'local-owner',
      );
      assert.equal(
        (
          await controller.execute(
            command(
              'PrepareNativeRun',
              { ...payload, consent: 'saved' },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
    }
    if (boundary === 'consent-revoked')
      controller.store.db
        .prepare("UPDATE receipts SET result=? WHERE command_key LIKE 'native-consent:%'")
        .run(canonicalJson({ outcome: 'denied', reason: 'consent-revoked' }));
    assert.equal(
      (
        await controller.execute(
          command(
            'StartRun',
            { taskId: task.id, runId: run.id },
            taskRevision(controller, task.id),
          ),
          'local-owner',
        )
      ).outcome,
      'blocked',
    );
    assert.equal(context.children.length, 0);
    assert.equal(controller.store.intents().length, 0);
  };
  await nativeRows(
    [
      'stop-prepared',
      'client-changed',
      'model-changed',
      'credit-withdrawn',
      'consent-revoked',
      'expired',
      'context-changed',
      'unrelated-expired-grant',
      'oversized-plan',
      'credit-unavailable',
    ],
    prepareBoundary,
  );

  {
    console.error('Native fixture row: parallel tasks');
    const context = await nativeSetup(t, 'hold');
    const { controller, appointment, task, command } = context;
    const payload = {
      taskId: task.id,
      profileId: context.fixtureProfile.facts.id,
      targetPath: appointment.target.path,
      policy: appointment.policy,
      consent: 'explicit',
    };
    const prepared = await controller.execute(
      command('PrepareNativeRun', payload, task.revision),
      'local-owner',
    );
    assert.equal(prepared.outcome, 'applied');
    const first = RunSchema.parse(prepared.entity);
    assert.equal(
      (
        await controller.execute(
          command(
            'StartRun',
            { taskId: task.id, runId: first.id },
            taskRevision(controller, task.id),
          ),
          'local-owner',
        )
      ).outcome,
      'applied',
    );
    await context.wait('submission ready', context.ready);
    const secondTask = TaskSchema.parse(
      (
        await controller.execute(
          command(
            'CreateTask',
            {
              projectId: task.projectId,
              title: 'A separate bounded native task',
              outcome: task.outcome,
              criteria: task.criteria,
            },
            0,
          ),
          'local-owner',
        )
      ).entity,
    );
    const policy = {
      ...appointment.policy,
      effects: appointment.policy.effects.map((grant) => ({
        ...grant,
        taskId: secondTask.id,
        ...(grant.action === 'export-patch' ? { target: secondTask.id } : {}),
      })),
    };
    const secondPrepared = await controller.execute(
      command(
        'PrepareNativeRun',
        { ...payload, taskId: secondTask.id, policy },
        secondTask.revision,
      ),
      'local-owner',
    );
    assert.equal(secondPrepared.outcome, 'applied');
    const second = RunSchema.parse(secondPrepared.entity);
    assert.equal(second.roles[0].routeId, first.roles[0].routeId);
    const submitted = Promise.withResolvers<void>();
    context.onInput((message) => {
      if (message.method === 'turn/start' && context.submissions() === 2) submitted.resolve();
    });
    assert.equal(
      (
        await controller.execute(
          command(
            'StartRun',
            { taskId: secondTask.id, runId: second.id },
            taskRevision(controller, secondTask.id),
          ),
          'local-owner',
        )
      ).outcome,
      'applied',
    );
    await context.wait('second submission', submitted.promise);
    assert.equal(controller.store.intents().length, 2);
    assert.equal(
      controller.store.db.prepare('SELECT COUNT(*) AS count FROM writer_leases').get()?.count,
      2,
    );
    await nativeWait(
      'controller close',
      Promise.resolve().then(() => controller.close()),
      10_000,
    );
    assert.equal(context.submissions(), 2);
  }
});
