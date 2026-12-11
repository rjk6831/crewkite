import assert from 'node:assert/strict';
import { spawn as spawnProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { connectController, readControllerEndpoint } from '@crewkite/client/node';
import {
  ArtifactSchema,
  type Attempt,
  type CommandResult,
  canonicalJson,
  GoogleAcpSetupSchema,
  type Observation,
  type Run,
  RunSchema,
  type Task,
  TaskSchema,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { ArtifactFiles } from '../artifacts/index.ts';
import { Controller, type ControllerOptions } from '../commands/controller.ts';
import { checkOwner, spawnCheckChild as spawn } from '../host/check-ownership.ts';
import { git, inspectSource } from '../host/source.ts';
import { groupAbsent } from '../host/worker.ts';
import { GoogleFlashQuotaModelId } from '../providers/google/native-writer.ts';
import {
  type NativeProfileResolution,
  unavailableNativeProfile,
} from '../providers/openai/profile.ts';
import { fixture, fixtureModel } from '../providers/openai/replacement-fixture.ts';
import { serve as serveController } from '../server/index.ts';
import {
  acknowledgeGoogleTerms,
  fixtureClientHash,
  nativeSetup,
  nativeWait,
  setup,
} from './controller-fixture.ts';

import {
  crashBeforeSettlement,
  localControllerFixture,
  nativeCandidate,
  taskRevision,
} from './controller-test-support.ts';

test('stop or restart cannot submit or apply late native work', async (t) => {
  for (const row of [
    'stop',
    'disconnect',
    'admission-stop',
    'input-cancel',
    'input-disconnect',
    'input-intent-restart',
    'configuration-unknown',
    'configuration-failed',
    'output-limit',
    'wrong-output-limit',
    'unknown',
    'client-loss',
    'missing-terminal',
    'missing-preparation',
    'corrupt-terminal',
    'intent-restart',
  ]) {
    const mode =
      row === 'stop' || row === 'disconnect'
        ? 'hold'
        : row === 'missing-terminal' || row === 'missing-preparation' || row === 'corrupt-terminal'
          ? 'unknown'
          : row;
    const context = await localControllerFixture(t, mode);
    const { controller, command, task, run } = context;
    if (row === 'input-intent-restart') {
      const control = controller.store.localControl() as Record<string, unknown>;
      const setup = context.setupState();
      assert(setup?.connectionHash);
      const operationId = context.id('cmd');
      controller.store.transaction(() =>
        controller.store.putLocalControl({
          ...control,
          revision: setup.revision + 1,
          operation: {
            kind: 'input',
            state: 'intent',
            group: null,
            revoked: false,
            clientQuiescent: false,
            binding: {
              version: 2,
              operationId,
              nonce: 'c'.repeat(64),
              connectionHash: setup.connectionHash,
              connectionRevision: setup.connectionRevision,
            },
          },
        }),
      );
      const reopened = await context.reopen();
      const retained = reopened.snapshot().localSetup;
      assert.equal(retained?.operation?.state, 'unknown');
      assert.equal(retained?.operation?.operationId, operationId);
      assert.equal(retained?.secretConfigured, false);
      assert.equal(
        (
          await reopened.execute(
            command('BeginLocalConnectionInput', { consent: 'explicit' }, retained?.revision),
            'local-owner',
          )
        ).reason,
        'local-operation-unknown',
      );
      assert.equal(context.submissions(), 0);
      assert.equal(reopened.store.intents().length, 0);
      continue;
    }
    if (row === 'input-cancel' || row === 'input-disconnect') {
      context.mode('input-hold');
      // Connect on a connected setup with a current read does nothing. A stale read makes it
      // open the token window, which is the state these rows stop from.
      const control = controller.store.localControl() as Record<string, unknown>;
      controller.store.transaction(() =>
        controller.store.putLocalControl({
          ...control,
          revision: (control.revision as number) + 1,
          observationStale: true,
        }),
      );
      const before = context.setupState();
      await context.local('BeginLocalConnectionInput', { consent: 'explicit' });
      const operation = context.setupState()?.operation;
      assert(operation && operation.kind === 'input');
      assert.equal((await context.started()).outcome, 'blocked');
      assert.equal(controller.store.intents().length, 0);
      if (row === 'input-cancel')
        await context.local('CancelLocalConnectionInput', { operationId: operation.operationId });
      else await context.local('DisconnectLocal');
      await context.operationDone();
      assert.equal(context.setupState()?.secretConfigured, false);
      assert.equal(context.setupState()?.operation, null);
      // Closing the token window is a known outcome: not connected, and nothing left to resolve.
      assert.equal(context.setupState()?.connected, false);
      assert.notEqual(context.setupState()?.reason, 'input-unknown');
      assert.notEqual(context.setupState()?.reason, 'input-active');
      assert.equal(context.submissions(), 0);
      assert.equal(
        context.setupState()?.connectionRevision,
        (before?.connectionRevision ?? 0) + (row === 'input-disconnect' ? 1 : 0),
      );
      continue;
    }
    let stoppedAtAdmission: Promise<CommandResult> | undefined;
    if (row === 'admission-stop') {
      const off = controller.subscribe((event) => {
        if (event.type === 'run.admitted' && event.taskId === task.id) {
          off();
          stoppedAtAdmission = controller.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: run.id },
              controller.store.get<{ revision: number }>('task', task.id)?.revision,
            ),
            'local-owner',
          );
        }
      });
      t.after(off);
    }
    if (row === 'intent-restart')
      await assert.rejects(context.started(), /Local intent interrupted/);
    else {
      assert.equal((await context.started()).outcome, 'applied');
      if (row === 'stop' || row === 'disconnect') {
        await nativeWait('Local submission before Stop', context.submitted);
        assert.equal(
          (await context.local('RefreshLocalModels', { consent: 'explicit' })).reason,
          'generation-active',
        );
        assert.equal(
          (await context.local('ConfigureLocal', { endpoint: 'ws://127.0.0.1:23456' })).reason,
          'generation-active',
        );
        if (row === 'stop')
          await controller.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: run.id },
              controller.store.get<{ revision: number }>('task', task.id)?.revision,
            ),
            'local-owner',
          );
        else await context.local('DisconnectLocal');
      }
      await nativeWait(`Local ${row} terminal`, context.terminal);
      if (stoppedAtAdmission) assert.equal((await stoppedAtAdmission).outcome, 'applied');
    }
    const intent = controller.store.intents().find((value) => value.run_id === run.id);
    assert(intent);
    // These rows end with no terminal proof. Their client group is gone, so each one settles as
    // unknown and holds nothing. Only a launch that never recorded a process keeps its lease.
    const unproven = [
      'configuration-unknown',
      'wrong-output-limit',
      'unknown',
      'client-loss',
      'missing-terminal',
      'corrupt-terminal',
      'missing-preparation',
    ].includes(row);
    const count = (store: Controller['store'], table: string) =>
      store.db
        .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE attempt_id=?`)
        .get(intent.attempt_id)?.count;
    const settledAs = (store: Controller['store']) => {
      assert.equal(store.get<Attempt>('attempt', intent.attempt_id)?.state, 'unknown');
      assert.equal(
        store.intents().find((value) => value.attempt_id === intent.attempt_id)?.state,
        'stopped',
      );
      assert.equal(count(store, 'writer_leases'), 0);
      assert.equal(count(store, 'reservations'), 0);
      assert(store.receipt(`native-unknown-settled:${intent.attempt_id}`));
      assert.equal(store.get<Task>('task', task.id)?.state, 'interrupted');
    };
    assert.equal(
      controller.snapshot().localSetup?.generation,
      row === 'intent-restart' ? 'active' : 'idle',
    );
    assert.equal(controller.snapshot().candidates.length, 0);
    if (unproven) settledAs(controller.store);
    if (row === 'configuration-unknown' || row === 'configuration-failed') {
      const failedTask = controller.snapshot().tasks.find((value) => value.id === task.id);
      assert.equal(failedTask?.state, row === 'configuration-unknown' ? 'interrupted' : 'stopped');
      assert.equal(
        failedTask?.next,
        row === 'configuration-unknown'
          ? 'Local settings could not be verified. Every recorded process group exited. The turn outcome stays unknown, retained work is unverified and nothing was captured. Create a new task to continue.'
          : 'Local settings could not be verified. No replacement was applied.',
      );
      assert(!failedTask?.next?.includes(context.secret));
    }
    assert.equal(
      context.submissions(),
      row === 'admission-stop' || row === 'intent-restart' ? 0 : 1,
    );
    // The next three rows rebuild a crash before the settlement above ran, with the retained
    // proof damaged. Recovery then has to decide from the process groups alone.
    const phase = controller.store.nativeProcesses(intent.attempt_id).at(0);
    const phaseGroup = (store: Controller['store'], pid: number | null, group: number | null) =>
      store.db
        .prepare(
          'UPDATE native_processes SET pid=?,process_group=? WHERE attempt_id=? AND sequence=0',
        )
        .run(pid, group, intent.attempt_id);
    let holder: ReturnType<typeof spawnProcess> | undefined;
    let quiescentAt: string | null | undefined;
    if (row === 'missing-preparation' || row === 'missing-terminal' || row === 'corrupt-terminal') {
      quiescentAt = phase?.quiescent_at;
      assert(quiescentAt);
      if (row === 'missing-preparation')
        controller.store.transaction(() =>
          controller.store.db
            .prepare('DELETE FROM receipts WHERE command_key=?')
            .run(`local-prepared:${run.id}`),
        );
      if (row === 'missing-terminal')
        controller.store.transaction(() =>
          controller.store.db
            .prepare('DELETE FROM receipts WHERE command_key=?')
            .run(`local-terminal:${intent.attempt_id}`),
        );
      if (row === 'corrupt-terminal') {
        const artifact = ArtifactSchema.parse(
          controller.store.receipt(`local-terminal:${intent.attempt_id}`)?.result.entity,
        );
        writeFileSync(join(controller.home, 'artifacts', artifact.hash), '{}');
      }
      crashBeforeSettlement(controller, intent.attempt_id);
      if (row === 'missing-terminal')
        // No recorded closure, so recovery charges through the limit and the cleanup reserve.
        controller.store.db
          .prepare(
            "UPDATE native_processes SET state='owned',quiescent_at=NULL WHERE attempt_id=? AND sequence=0",
          )
          .run(intent.attempt_id);
      if (row === 'corrupt-terminal') {
        holder = spawnProcess(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
          detached: true,
          stdio: 'ignore',
        });
        t.after(() => holder?.kill('SIGKILL'));
        phaseGroup(controller.store, holder.pid as number, holder.pid as number);
      }
      context.clock.advance(3600000);
    }
    const before = context.submissions();
    const reopened = await context.reopen();
    assert.equal(reopened.snapshot().localSetup?.secretConfigured, false);
    const holding = row === 'intent-restart' || row === 'corrupt-terminal';
    assert.equal(reopened.snapshot().localSetup?.generation, holding ? 'unknown' : 'idle');
    assert.equal(count(reopened.store, 'reservations'), holding ? 1 : 0);
    assert.equal(count(reopened.store, 'writer_leases'), holding ? 1 : 0);
    if (unproven && !holding) settledAs(reopened.store);
    const finishedAt = () =>
      reopened.store.intents().find((value) => value.attempt_id === intent.attempt_id)?.finished_at;
    if (row === 'missing-preparation') assert.equal(finishedAt(), quiescentAt);
    if (row === 'missing-terminal')
      assert.equal(
        finishedAt(),
        new Date(
          Date.parse(
            reopened.store.intents().find((value) => value.attempt_id === intent.attempt_id)
              ?.admitted_at as string,
          ) +
            300000 +
            60000,
        ).toISOString(),
      );
    if (holding) {
      const setup = reopened.snapshot().localSetup;
      assert.equal(
        (
          await reopened.execute(
            command('BeginLocalConnectionInput', { consent: 'explicit' }, setup?.revision),
            'local-owner',
          )
        ).reason,
        'generation-unknown',
      );
      const stop = () =>
        reopened.execute(
          command(
            'StopRun',
            { taskId: task.id, runId: run.id },
            reopened.store.get<{ revision: number }>('task', task.id)?.revision,
          ),
          'local-owner',
        );
      await stop();
      assert.equal(reopened.snapshot().localSetup?.generation, 'unknown');
      assert.equal(count(reopened.store, 'reservations'), 1);
      assert.equal(reopened.store.get<Attempt>('attempt', intent.attempt_id)?.state, 'unknown');
      if (holder) {
        // Once the group is gone and the recorded closure is back, an explicit Stop settles
        // the turn at that closure and not at the later Stop.
        const exited = once(holder, 'exit');
        holder.kill('SIGKILL');
        await exited;
        phaseGroup(reopened.store, phase?.pid ?? null, phase?.process_group ?? null);
        assert.equal((await stop()).outcome, 'applied');
        settledAs(reopened.store);
        assert.notEqual(context.clock.now(), quiescentAt);
        assert.equal(finishedAt(), quiescentAt);
      }
    }
    assert.equal(context.submissions(), before);
  }

  for (const scenario of ['auth-api', 'overage', 'quota', 'stop-auth', 'stop-task'] as const) {
    const context = await nativeSetup(
      t,
      scenario === 'stop-task' ? 'anthropic-hold' : `anthropic-${scenario}`,
    );
    let controller = context.controller;
    const { command, task, appointment } = context;
    const attestation = {
      source: 'user-attested',
      subscriptionLoginConfirmed: true,
      paidExtraUsageDisabled: true,
    };
    const payload = {
      taskId: task.id,
      profileId: context.fixtureProfile.facts.id,
      targetPath: 'net.mjs',
      policy: appointment.policy,
      consent: 'explicit',
      billingAttestation: attestation,
    };
    const before = controller.snapshot();
    for (const change of [
      { billingAttestation: undefined },
      { creditPolicy: 'existing-credits' },
      { consent: 'saved' },
    ]) {
      const changed = { ...payload, ...change };
      if (changed.billingAttestation === undefined) delete changed.billingAttestation;
      const refused = await controller.execute(
        command('PrepareNativeRun', changed, task.revision),
        'local-owner',
      );
      assert.equal(refused.outcome, 'blocked');
      assert.deepEqual(controller.snapshot(), before);
    }
    const prepared = await controller.execute(
      command('PrepareNativeRun', payload, task.revision),
      'local-owner',
    );
    assert.equal(prepared.outcome, 'applied');
    const run = RunSchema.parse(prepared.entity);
    assert.deepEqual(controller.snapshot().nativeRuns[0].billingAttestation, attestation);
    assert.equal(
      run.roles[0].routeId,
      controller.snapshot().routes.find((route) => route.family === 'anthropic' && !route.fake)?.id,
    );
    assert.equal(
      controller.snapshot().routes.find((route) => route.id === run.roles[0].routeId)?.effort
        .effective,
      'unknown',
    );
    controller = await context.restart();
    let stopping: Promise<unknown> | undefined;
    const stop = () => {
      stopping = controller.execute(
        command('StopRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
        'local-owner',
      );
    };
    if (scenario === 'stop-auth')
      context.onSpawn((phase) => {
        if (phase === 'auth') queueMicrotask(stop);
      });
    if (scenario === 'stop-task')
      context.onWritten((message) => {
        if (message.method === 'prompt') queueMicrotask(stop);
      });
    const retained = nativeCandidate(controller);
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
      'applied',
    );
    await context.wait(`${scenario} retained`, retained);
    if (stopping) await context.wait(`${scenario} Stop`, stopping);
    assert.equal(
      context.submissions(),
      scenario === 'overage' || scenario === 'quota' || scenario === 'stop-task' ? 1 : 0,
    );
    const attempt = controller.snapshot().attempts[0];
    const phases = controller.store.nativeProcesses(attempt.id);
    assert.deepEqual(
      phases.map((phase) => phase.phase),
      scenario === 'auth-api' || scenario === 'stop-auth'
        ? ['auth-status']
        : ['auth-status', 'native-task'],
    );
    assert(
      phases.every((phase) => phase.state === 'quiescent' && groupAbsent(phase.process_group)),
    );
    assert.equal(controller.store.receipt(`native-application:${attempt.id}`), undefined);
    assert.equal(controller.snapshot().tasks[0].state, 'interrupted');
    if (scenario === 'overage')
      assert.equal(
        controller.snapshot().tasks[0].next,
        'Native output was refused by protocol checks at rate-limit.isUsingOverage (unsupported). Inspect retained ownership and artifacts.',
      );
    if (scenario === 'quota')
      assert.equal(
        controller.snapshot().tasks[0].next,
        'Provider usage limit reached. The provider reports that it resets at 2026-10-14T17:46:40.000Z. Retry after the reset or choose another available provider.',
      );
    assert.deepEqual(inspectSource(task.projectId, context.source.directory), run.source);
    controller = await context.restart();
    assert.equal(controller.snapshot().attempts.length, 1);
    assert.equal(
      context.submissions(),
      scenario === 'overage' || scenario === 'quota' || scenario === 'stop-task' ? 1 : 0,
    );
  }
  for (const scenario of [
    'config-error',
    'credits',
    'mode-mismatch',
    'stop-config',
    'stop-task',
  ] as const) {
    const context = await nativeSetup(
      t,
      scenario === 'stop-task' ? 'google-hold' : `google-${scenario}`,
    );
    let controller = context.controller;
    const { command, task, appointment } = context;
    const payload = {
      taskId: task.id,
      profileId: context.fixtureProfile.facts.id,
      targetPath: 'net.mjs',
      policy: appointment.policy,
      consent: 'explicit',
      permissionMode: 'request-review',
      billingAttestation: {
        source: 'user-attested',
        subscriptionLoginConfirmed: true,
        paidExtraUsageDisabled: true,
      },
    };
    const before = controller.snapshot();
    for (const change of [
      { permissionMode: undefined },
      { billingAttestation: undefined },
      { creditPolicy: 'existing-credits' },
      { consent: 'saved' },
    ]) {
      const changed: Record<string, unknown> = { ...payload, ...change };
      for (const key of Object.keys(changed)) if (changed[key] === undefined) delete changed[key];
      const refused = await controller.execute(
        command('PrepareNativeRun', changed, task.revision),
        'local-owner',
      );
      assert.equal(refused.outcome, 'blocked');
      assert.deepEqual(controller.snapshot(), before);
    }
    const prepared = await controller.execute(
      command('PrepareNativeRun', payload, task.revision),
      'local-owner',
    );
    assert.equal(prepared.outcome, 'applied');
    const run = RunSchema.parse(prepared.entity);
    assert.equal(controller.snapshot().nativeRuns[0].permissionMode, 'request-review');
    assert.deepEqual(
      controller.snapshot().nativeRuns[0].billingAttestation,
      payload.billingAttestation,
    );
    controller = await context.restart();
    let stopping: Promise<unknown> | undefined;
    context.onSpawn((phase) => {
      if (
        (scenario === 'stop-config' && phase === 'config') ||
        (scenario === 'stop-task' && phase === 'task')
      )
        queueMicrotask(() => {
          stopping = controller.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: run.id },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          );
        });
    });
    const retained = nativeCandidate(controller);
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
      'applied',
    );
    await context.wait(`Google ${scenario} retention`, retained);
    if (stopping) await context.wait(`Google ${scenario} Stop`, stopping);
    assert.equal(context.submissions(), scenario === 'stop-task' ? 1 : 0);
    const attempt = controller.snapshot().attempts[0];
    const phases = controller.store.nativeProcesses(attempt.id);
    assert.deepEqual(
      phases.map((row) => row.phase),
      scenario === 'stop-task' ? ['google-config', 'native-task'] : ['google-config'],
    );
    assert(phases.every((row) => row.state === 'quiescent' && groupAbsent(row.process_group)));
    assert.equal(controller.store.receipt(`native-application:${attempt.id}`), undefined);
    assert.equal(controller.snapshot().tasks[0].state, 'interrupted');
    assert.deepEqual(inspectSource(task.projectId, context.source.directory), run.source);
    controller = await context.restart();
    assert.equal(controller.snapshot().attempts.length, 1);
    assert.equal(context.submissions(), scenario === 'stop-task' ? 1 : 0);
  }
  for (const scenario of [
    'before-submit',
    'restart-intent',
    'close-at-admission',
    'owned-features',
    'owned-prepare',
    'owned-task',
    'close-before-handle',
    'deadline',
    'manifest',
    'after-submit',
    'close',
    'changed-source',
    'application-intent',
    'journal-read',
    'public-before-submit',
    'public-after-submit',
    'public-repository-after-submit',
    'public-repository-capture-failure',
    'public-close-at-admission',
    'public-restart-intent',
  ] as const) {
    const publicRun = scenario.startsWith('public-');
    const repository = scenario.startsWith('public-repository-');
    const boundary = scenario.replace(/^public-/, '').replace(/^repository-/, '');
    console.error(`Native fixture row: stop/${scenario}`);
    const context = await nativeSetup(
      t,
      repository
        ? boundary === 'capture-failure'
          ? 'repository-success'
          : 'repository-hold'
        : boundary === 'after-submit' || boundary === 'close'
          ? 'hold'
          : 'success',
      boundary === 'restart-intent'
        ? {
            afterIntent: () => {
              throw new Error('synthetic crash before the first phase');
            },
          }
        : {},
    );
    const { controller, task, appointment, command, clock, id } = context;
    let action: Promise<unknown> | undefined;
    const unknown = Promise.withResolvers<void>();
    const sealed =
      boundary === 'journal-read' || boundary === 'capture-failure'
        ? unknown.promise
        : boundary === 'restart-intent' || boundary === 'close-at-admission'
          ? Promise.resolve()
          : nativeCandidate(controller);
    if (boundary === 'capture-failure') {
      context.observe(controller, (event) => {
        if (event.type === 'task.updated' && event.payload.state === 'interrupted')
          unknown.resolve();
      });
      context.onWritten((message) => {
        if (message.method === 'turn/start')
          mkdirSync(
            join(
              controller.home,
              'scratch',
              controller.snapshot().tasks[0].runId as string,
              '.git',
            ),
          );
      });
    }
    if (boundary === 'journal-read') {
      context.observe(controller, (event) => {
        if (event.type === 'task.updated' && event.payload.state === 'unknown') unknown.resolve();
      });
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
    }
    if (boundary === 'close-at-admission')
      context.observe(controller, (event) => {
        if (event.type === 'run.admitted') action = Promise.resolve(controller.close());
      });
    if (boundary.startsWith('owned-') || boundary === 'close-before-handle')
      context.onSpawn((phase) => {
        if (boundary === `owned-${phase}` || boundary === 'close-before-handle') {
          if (boundary === 'close-before-handle') action = Promise.resolve(controller.close());
          else
            action = controller.execute(
              command(
                'StopRun',
                { taskId: task.id, runId: controller.snapshot().tasks[0].runId },
                taskRevision(controller, task.id),
              ),
              'local-owner',
            );
        }
      });
    if (boundary === 'deadline' || boundary === 'manifest')
      context.onInput((message) => {
        if (message.method === 'turn/start') {
          if (boundary === 'deadline') clock.advance(300_001);
          else
            writeFileSync(
              join(
                controller.home,
                'scratch',
                controller.snapshot().tasks[0].runId as string,
                'sibling.txt',
              ),
              'changed sibling\n',
            );
        }
      });
    if (boundary === 'before-submit')
      context.onInput((message, phase) => {
        if (phase === 'prepare' && message.method === 'initialize')
          action = controller.execute(
            command(
              'StopRun',
              { taskId: task.id, runId: controller.snapshot().tasks[0].runId },
              taskRevision(controller, task.id),
            ),
            'local-owner',
          );
      });
    if (boundary === 'changed-source')
      context.onInput((message) => {
        if (message.method === 'turn/start')
          writeFileSync(join(context.source.directory, 'README.md'), 'source changed\n');
      });
    if (boundary === 'application-intent') {
      const statement = controller.store.db.prepare.bind(controller.store.db);
      controller.store.db.prepare = ((sql: string) => {
        if (sql === 'UPDATE receipts SET result=? WHERE command_key=?')
          throw new Error('synthetic application receipt failure');
        return statement(sql);
      }) as typeof controller.store.db.prepare;
    }
    let startCommand: ReturnType<typeof command> | undefined;
    if (publicRun) {
      // Twenty-one run minutes keep eleven for evaluation and give a repository writer ten.
      const policy = repository
        ? {
            ...appointment.policy,
            limits: { ...appointment.policy.limits, minutes: 21 },
            unknownUsage: {
              rule: 'fixed-allowance' as const,
              allowance: { launches: 1, minutes: 21 },
            },
          }
        : appointment.policy;
      const prepared = await controller.execute(
        command(
          'PrepareNativeRun',
          {
            taskId: task.id,
            profileId: context.fixtureProfile.facts.id,
            ...(repository ? {} : { targetPath: appointment.target.path }),
            policy,
            consent: 'explicit',
          },
          task.revision,
        ),
        'local-owner',
      );
      assert.equal(prepared.outcome, 'applied');
      assert.equal(
        controller
          .snapshot()
          .nativeRuns.find((value) => value.runId === RunSchema.parse(prepared.entity).id)
          ?.maximumTaskMs,
        repository ? 600000 : 300000,
      );
      startCommand = command(
        'StartRun',
        { taskId: task.id, runId: RunSchema.parse(prepared.entity).id },
        taskRevision(controller, task.id),
      );
    }
    const started = startCommand
      ? await controller.execute(startCommand, 'local-owner')
      : controller.startNativePilot(appointment);
    assert.equal(started.outcome, 'applied');
    const runId = TaskSchema.parse(started.entity).runId;
    assert(runId);
    const original = git(context.source.directory, [
      'show',
      `${appointment.consent.sourceBase}:net.mjs`,
    ]).toString();
    if (boundary === 'after-submit' || boundary === 'close') {
      await context.wait('submission ready', context.ready);
      if (boundary === 'close') {
        const first = controller.close();
        assert.equal(controller.close(), first);
        await context.wait(`${scenario} close`, Promise.resolve(first));
      } else {
        await controller.execute(
          command('StopRun', { taskId: task.id, runId }, taskRevision(controller, task.id)),
          'local-owner',
        );
        await context.wait('candidate', sealed);
      }
    } else {
      await context.wait('candidate', sealed);
      if (action) await context.wait(`${scenario} action`, action);
    }
    if (
      boundary !== 'application-intent' &&
      boundary !== 'capture-failure' &&
      boundary !== 'restart-intent' &&
      boundary !== 'close-at-admission'
    )
      assert.equal(
        readFileSync(join(controller.home, 'scratch', runId, 'net.mjs'), 'utf8'),
        original,
      );
    if (boundary === 'journal-read') {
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
        controller.store.receipt(`native-application:${controller.store.intents()[0].attempt_id}`),
        undefined,
      );
    }
    if (boundary === 'capture-failure') {
      const snapshot = controller.snapshot();
      assert.equal(snapshot.tasks[0].state, 'interrupted');
      assert.equal(typeof snapshot.tasks[0].next, 'string');
      assert.match(snapshot.tasks[0].next as string, /capture failed/);
      assert.equal(snapshot.candidates.length, 0);
      assert.equal(
        controller.store.receipt(`native-capture:${snapshot.attempts[0].id}`),
        undefined,
      );
      const failure = ArtifactSchema.parse(
        controller.store.receipt(`native-capture-failure:${snapshot.attempts[0].id}`)?.result
          .entity,
      );
      assert.deepEqual(
        JSON.parse(
          new ArtifactFiles(join(controller.home, 'artifacts')).read(failure.hash).toString('utf8'),
        ),
        { attemptId: snapshot.attempts[0].id, reason: 'capture-unavailable' },
      );
      assert(existsSync(join(controller.home, 'scratch', runId, '.git')));
      assert.deepEqual(
        inspectSource(task.projectId, context.source.directory),
        snapshot.runs[0].source,
      );
    }
    await nativeWait(
      'controller close',
      Promise.resolve().then(() => controller.close()),
      10_000,
    );
    if (boundary === 'journal-read') {
      const journal = new DatabaseSync(join(controller.home, 'state.sqlite'));
      try {
        journal.exec('ALTER TABLE native_processes_unreadable RENAME TO native_processes');
      } finally {
        journal.close();
      }
    }
    const reopened = new Controller({ home: controller.home, now: clock.now, id });
    try {
      assert.equal(reopened.store.intents().length, 1);
      assert.equal(
        startCommand
          ? (await reopened.execute(startCommand, 'local-owner')).outcome
          : reopened.startNativePilot(appointment).outcome,
        'already-applied',
      );
      assert.equal(
        reopened.snapshot().nativeRuns.find((value) => value.runId === runId)?.stage,
        'retain-only',
      );
      assert.equal(
        (
          await reopened.execute(
            command('StartRun', { taskId: task.id, runId }, taskRevision(reopened, task.id)),
            'local-owner',
          )
        ).outcome,
        'blocked',
      );
      assert.equal(
        (
          await reopened.execute(
            command('ResumeRun', { taskId: task.id, runId }, taskRevision(reopened, task.id)),
            'local-owner',
          )
        ).reason,
        'native-pilot-retain-only',
      );
      assert.equal(
        context.submissions(),
        boundary === 'before-submit' ||
          boundary === 'restart-intent' ||
          boundary === 'close-at-admission' ||
          boundary.startsWith('owned-') ||
          boundary === 'close-before-handle'
          ? 0
          : 1,
      );
      if (boundary === 'journal-read')
        assert(reopened.store.eventsAfter('0').some((event) => event.type === 'ownership.unknown'));
      if (boundary === 'restart-intent' || boundary === 'close-at-admission') {
        assert.equal(reopened.snapshot().tasks[0].state, 'unknown');
        assert.equal(
          reopened.store.db.prepare('SELECT COUNT(*) AS count FROM writer_leases').get()?.count,
          1,
        );
        assert.equal(context.children.length, 0);
      }
      const application = reopened.store.receipt(
        `native-application:${reopened.store.intents()[0].attempt_id}`,
      );
      if (repository)
        assert.equal(
          reopened.store.receipt(`native-capture:${reopened.store.intents()[0].attempt_id}`),
          undefined,
        );
      assert.equal(
        application?.result.outcome,
        boundary === 'application-intent' || boundary === 'manifest'
          ? 'outcome-unknown'
          : undefined,
      );
      assert(
        reopened.store
          .nativeProcesses(reopened.store.intents()[0].attempt_id)
          .every((phase) => groupAbsent(phase.process_group)),
      );
    } finally {
      await nativeWait(
        'reopened close',
        Promise.resolve().then(() => reopened.close()),
        10_000,
      );
    }
  }
});

test('confirmed provider resets resume under the saved authority mode', async (t) => {
  for (const authority of ['guided', 'balanced', 'autopilot'] as const) {
    const context = await nativeSetup(t, 'anthropic-quota');
    let controller = context.controller;
    const { command, task, appointment } = context;
    const prepared = await controller.execute(
      command(
        'PrepareNativeRun',
        {
          taskId: task.id,
          profileId: context.fixtureProfile.facts.id,
          targetPath: 'net.mjs',
          policy: { ...appointment.policy, authority },
          consent: 'explicit',
          billingAttestation: {
            source: 'user-attested',
            subscriptionLoginConfirmed: true,
            paidExtraUsageDisabled: true,
          },
        },
        task.revision,
      ),
      'local-owner',
    );
    assert.equal(prepared.outcome, 'applied');
    const run = RunSchema.parse(prepared.entity);
    const interrupted = (attempts: number) =>
      new Promise<void>((resolve) => {
        const off = controller.subscribe((event) => {
          if (
            event.type === 'task.updated' &&
            event.taskId === task.id &&
            event.payload.state === 'interrupted' &&
            controller.snapshot().attempts.length === attempts
          ) {
            off();
            resolve();
          }
        });
        t.after(off);
      });
    const first = interrupted(1);
    const automatic = authority === 'guided' ? undefined : interrupted(2);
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
      'applied',
    );
    await context.wait(`${authority} quota denial retained`, first);
    const retry = controller
      .snapshot()
      .nativeRuns.find((value) => value.runId === run.id)?.quotaRetry;
    assert.equal(retry?.available, true);
    assert.equal(retry?.mode, authority === 'guided' ? 'manual' : 'automatic');
    assert.equal(new Date(retry?.resetsAt as string).toISOString(), retry?.resetsAt);
    assert(Date.parse(retry?.resetsAt as string) <= Date.parse(context.clock.now()));
    if (automatic) await context.wait('automatic quota retry retained', automatic);
    assert.equal(context.submissions(), authority === 'guided' ? 1 : 2);
    controller = await context.restart();
    assert.equal(controller.snapshot().attempts.length, authority === 'guided' ? 1 : 2);
    if (authority === 'guided') {
      const manual = interrupted(2);
      const resume = command(
        'ResumeRun',
        { taskId: task.id, runId: run.id },
        taskRevision(controller, task.id),
      );
      const resumed = await controller.execute(resume, 'local-owner');
      assert.equal(resumed.outcome, 'applied', JSON.stringify(resumed));
      await context.wait('manual quota retry retained', manual);
      assert.equal((await controller.execute(resume, 'local-owner')).outcome, 'already-applied');
      assert.equal(context.submissions(), 2);
    }
    controller = await context.restart();
    assert.equal(context.submissions(), 2);
    assert.equal(controller.snapshot().attempts.length, 2);
  }
});

test('future provider resets rearm after restart and obey Stop', async (t) => {
  const scheduled: { work: () => void; milliseconds: number; cancelled: boolean }[] = [];
  const schedule: NonNullable<ControllerOptions['schedule']> = (work, milliseconds) => {
    if (milliseconds === 10_800_000 || milliseconds === 3_600_000) {
      const entry = { work, milliseconds, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    }
    const timer = setTimeout(work, milliseconds);
    return () => clearTimeout(timer);
  };
  const context = await nativeSetup(t, 'anthropic-quota-future', { schedule });
  let controller = context.controller;
  const { command, task, appointment } = context;
  const prepared = await controller.execute(
    command(
      'PrepareNativeRun',
      {
        taskId: task.id,
        profileId: context.fixtureProfile.facts.id,
        targetPath: 'net.mjs',
        policy: { ...appointment.policy, authority: 'balanced' },
        consent: 'explicit',
        billingAttestation: {
          source: 'user-attested',
          subscriptionLoginConfirmed: true,
          paidExtraUsageDisabled: true,
        },
      },
      task.revision,
    ),
    'local-owner',
  );
  const run = RunSchema.parse(prepared.entity);
  const denied = Promise.withResolvers<void>();
  context.observe(controller, (event) => {
    if (event.type === 'task.updated' && event.payload.state === 'interrupted') denied.resolve();
  });
  assert.equal(
    (
      await controller.execute(
        command('StartRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
  await context.wait('future quota denial', denied.promise);
  assert.deepEqual(
    controller.snapshot().nativeRuns.find((value) => value.runId === run.id)?.quotaRetry,
    {
      available: false,
      mode: 'automatic',
      resetsAt: new Date(Date.parse(context.clock.now()) + 10_800_000).toISOString(),
    },
  );
  assert.equal(context.submissions(), 1);
  assert.equal(scheduled.at(-1)?.milliseconds, 10_800_000);
  context.clock.advance(7_200_000);
  controller = await context.restart();
  assert.equal(scheduled.at(-2)?.cancelled, true);
  assert.equal(scheduled.at(-1)?.milliseconds, 3_600_000);
  assert.equal(
    (
      await controller.execute(
        command('StopRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
  context.clock.advance(3_600_000);
  scheduled.at(-1)?.work();
  assert.equal(context.submissions(), 1);
  assert.equal(controller.snapshot().attempts.length, 1);
});

test('an elapsed provider reset resumes through normal admission', async (t) => {
  let retry: (() => void) | undefined;
  const schedule: NonNullable<ControllerOptions['schedule']> = (work, milliseconds) => {
    if (milliseconds === 10_800_000 || milliseconds === 0) {
      retry = work;
      return () => {
        retry = undefined;
      };
    }
    const timer = setTimeout(work, milliseconds);
    return () => clearTimeout(timer);
  };
  const context = await nativeSetup(t, 'anthropic-quota-future', { schedule });
  const { controller, command, task, appointment } = context;
  const prepared = await controller.execute(
    command(
      'PrepareNativeRun',
      {
        taskId: task.id,
        profileId: context.fixtureProfile.facts.id,
        targetPath: 'net.mjs',
        policy: { ...appointment.policy, authority: 'autopilot' },
        consent: 'explicit',
        billingAttestation: {
          source: 'user-attested',
          subscriptionLoginConfirmed: true,
          paidExtraUsageDisabled: true,
        },
      },
      task.revision,
    ),
    'local-owner',
  );
  const run = RunSchema.parse(prepared.entity);
  const interrupted = (attempts: number) =>
    new Promise<void>((resolve) => {
      context.observe(controller, (event) => {
        if (
          event.type === 'task.updated' &&
          event.payload.state === 'interrupted' &&
          controller.snapshot().attempts.length === attempts
        )
          resolve();
      });
    });
  const first = interrupted(1);
  assert.equal(
    (
      await controller.execute(
        command('StartRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
  await context.wait('future quota denial before elapsed retry', first);
  assert(retry);
  context.clock.advance(10_800_000);
  const second = interrupted(2);
  retry();
  await context.wait('elapsed quota retry retained', second);
  assert.equal(context.submissions(), 2);
  assert.equal(controller.snapshot().attempts.at(-1)?.generation, 1);
});

test('generic provider failures cannot enter quota recovery', async (t) => {
  const context = await nativeSetup(t, 'anthropic-overage');
  const { controller, command, task, appointment } = context;
  const prepared = await controller.execute(
    command(
      'PrepareNativeRun',
      {
        taskId: task.id,
        profileId: context.fixtureProfile.facts.id,
        targetPath: 'net.mjs',
        policy: { ...appointment.policy, authority: 'balanced' },
        consent: 'explicit',
        billingAttestation: {
          source: 'user-attested',
          subscriptionLoginConfirmed: true,
          paidExtraUsageDisabled: true,
        },
      },
      task.revision,
    ),
    'local-owner',
  );
  const run = RunSchema.parse(prepared.entity);
  const interrupted = Promise.withResolvers<void>();
  context.observe(controller, (event) => {
    if (event.type === 'task.updated' && event.payload.state === 'interrupted')
      interrupted.resolve();
  });
  assert.equal(
    (
      await controller.execute(
        command('StartRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
  await context.wait('generic provider failure', interrupted.promise);
  assert.equal(
    (
      await controller.execute(
        command('ResumeRun', { taskId: task.id, runId: run.id }, taskRevision(controller, task.id)),
        'local-owner',
      )
    ).reason,
    'native-pilot-retain-only',
  );
  assert.equal(context.submissions(), 1);
});

test('google quota authority survives retries and restart while sharing one operation gate', async (t) => {
  let controller: Controller;
  let mode: 'success' | 'invalid' | 'incomplete' | 'empty' = 'success';
  let available = true;
  let launches = 0;
  const report = {
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            buckets: [
              { id: 'gemini-weekly', remaining_fraction: 0.8, reset_time: '2026-10-23T14:13:03Z' },
              { id: 'gemini-5h', remaining_fraction: 0.3, reset_time: '2026-10-16T19:13:03Z' },
              {
                id: 'gemini-argon-wtu-weekly',
                remaining_fraction: 1,
                reset_time: '2026-10-23T14:13:03Z',
              },
            ],
          },
        ],
      },
    },
  };
  const socketRoot = mkdtempSync(
    join(realpathSync(checkOwner()?.stateRoot ?? tmpdir()), 'ck-quota-'),
  );
  const options: Partial<ControllerOptions> = {
    home: join(socketRoot, 'home'),
    googleUsageClient: () =>
      available
        ? {
            available: true,
            reason: 'available',
            client: { executable: process.execPath, version: '1.4.0', sha256: fixtureClientHash },
            environment: { HOME: userInfo().homedir },
          }
        : { available: false, reason: 'client-unavailable' },
    googleUsageSpawn: (_, args, spawnOptions) => {
      launches++;
      assert.equal(args[1], '/usage');
      assert.deepEqual(Object.keys(spawnOptions.env).sort(), [
        'AGY_CLI_DISABLE_AUTO_UPDATE',
        'HOME',
        'LANG',
        'LOGNAME',
        'NO_COLOR',
        'PATH',
        'TERM',
        'TMPDIR',
        'USER',
      ]);
      assert.equal(spawnOptions.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      const operation = controller.store.googleMetadataOperations().at(-1);
      assert.equal(operation?.state, 'intent', 'metadata ownership commits before spawn');
      controller.store.transaction(() => {
        assert.equal(controller.store.googleOperationBlocker(), 'google-operation-active');
        assert.throws(
          () =>
            controller.store.beginGoogleMetadata(
              context.id('cmd'),
              'acp-initialize',
              0,
              context.clock.now(),
            ),
          /google-operation-active/,
        );
      });
      const output =
        mode === 'invalid'
          ? {}
          : mode === 'success'
            ? report
            : {
                ...report,
                command: {
                  ...report.command,
                  data: { groups: [{ buckets: mode === 'empty' ? [] : [{ id: 'incomplete' }] }] },
                },
              };
      const child = spawn(
        process.execPath,
        ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(output))})`],
        spawnOptions,
      );
      return child;
    },
  };
  const context = await setup(t, options, () => controller.close());
  controller = context.controller;
  t.after(() => rmSync(socketRoot, { recursive: true, force: true }));
  // These rows protect quota authority. The gates have their own claims in google-terms.test.ts
  // and google-quota-gate.test.ts: the person acknowledged the terms and Google is connected.
  const connectGoogle = (target: Controller) => {
    const acknowledged = target.store.googleAcpSetup();
    // The person connected Google on this device, so the timed reads run on their own.
    target.store.transaction(() => target.store.markConnectedOnce('google'));
    target.store.transaction(() =>
      target.store.putGoogleAcpSetup(
        GoogleAcpSetupSchema.parse({
          ...acknowledged,
          revision: acknowledged.revision + 1,
          state: 'ready',
          proofId: 'art_01K7M1N2P3Q4R5S6T7V8W9X0YZ',
          client: { version: '1.4.0', sha256: fixtureClientHash, signerTeamId: 'EQHXZ8M8AV' },
          auth: { method: 'oauth-personal', status: 'authenticated' },
        }),
      ),
    );
  };
  await acknowledgeGoogleTerms(context);
  connectGoogle(controller);
  const refresh = () => context.command('ObserveUsage', { family: 'google' }, 0);
  assert.equal(controller.snapshot().usageReaders[0]?.available, true);
  assert.equal('enabled' in controller.snapshot().usageReaders[0], false);
  assert.equal(launches, 0);
  const first = refresh();
  const pending = controller.execute(first, 'local-owner');
  const retry = controller.execute(first, 'local-owner');
  assert.equal(
    (
      await controller.execute(
        { ...first, actor: { id: 'changed-client', kind: 'cli' } },
        'local-owner',
      )
    ).reason,
    'idempotency-key-reused',
  );
  assert.equal((await pending).outcome, 'applied', canonicalJson(await pending));
  assert.equal((await retry).outcome, 'applied');
  assert.equal((await controller.execute(first, 'local-owner')).outcome, 'already-applied');
  assert.equal(launches, 1);
  const displayRoute = controller
    .snapshot()
    .routes.find((route) => route.family === 'google' && !route.fake);
  assert(displayRoute);
  assert.equal(displayRoute.model, 'unknown');
  assert.deepEqual(displayRoute.effort, {
    requested: 'unknown',
    effective: 'unknown',
    supported: [],
  });
  assert.equal(displayRoute.qualified, false);
  assert.equal(
    controller.snapshot().usage.filter(({ observation }) => observation.routeId === displayRoute.id)
      .length,
    3,
  );
  assert.equal(controller.snapshot().usageReaders[0]?.lastObservedAt, context.clock.now());
  const quotaApi = controller as unknown as {
    acpQuotaState: (
      routeId: string,
      modelId: string,
      run: { policy: { policy: { reserves: Run['policy']['policy']['reserves'] } } },
    ) => { windows: Observation[]; needsRefresh: boolean; reserveReason?: string };
  };
  const accountWindows = controller.store
    .list<Observation>('window')
    .filter((window) => window.routeId === displayRoute.id);
  const setWindows = (windows: Observation[]) =>
    controller.store.transaction(() => {
      for (const window of controller.store
        .list<Observation>('window')
        .filter((value) => value.routeId === displayRoute.id))
        controller.store.db
          .prepare("DELETE FROM entities WHERE kind='window' AND id=?")
          .run(`${window.routeId}/${window.windowId}`);
      for (const window of windows)
        controller.store.put('window', `${window.routeId}/${window.windowId}`, 0, window);
    });
  for (const scenario of [
    'argon-zero',
    'relevant-zero',
    'unknown-zero',
    'third-party-zero',
    'stale',
    'null',
    'missing',
    'reserve',
  ]) {
    let windows = accountWindows.map((window) => ({
      ...window,
      remaining: { unit: 'percent' as const, value: window.windowId.includes('argon') ? 0 : 96 },
    }));
    if (scenario === 'missing')
      windows = windows.filter((window) => window.windowId !== 'gemini-5h');
    if (scenario === 'unknown-zero' || scenario === 'third-party-zero')
      windows.push({
        ...windows[0],
        windowId: scenario === 'unknown-zero' ? 'future-weekly' : '3p-weekly',
        remaining: { unit: 'percent', value: 0 },
      });
    const observations: Observation[] = windows.map((window) =>
      window.windowId !== 'gemini-weekly'
        ? window
        : {
            ...window,
            remaining:
              scenario === 'null'
                ? null
                : { unit: 'percent', value: scenario === 'relevant-zero' ? 0 : 96 },
            observedAt:
              scenario === 'stale'
                ? new Date(Date.parse(context.clock.now()) - 300001).toISOString()
                : window.observedAt,
          },
    );
    setWindows(observations);
    const state = quotaApi.acpQuotaState(displayRoute.id, GoogleFlashQuotaModelId, {
      policy: {
        policy: {
          reserves:
            scenario === 'reserve'
              ? [
                  {
                    routeId: displayRoute.id,
                    windowId: 'gemini-weekly',
                    unit: 'percent',
                    value: 96,
                  },
                ]
              : [],
        },
      },
    });
    assert.equal(state.needsRefresh, ['stale', 'null', 'missing'].includes(scenario), scenario);
    assert.equal(
      !!state.reserveReason,
      ['relevant-zero', 'unknown-zero', 'third-party-zero', 'reserve'].includes(scenario),
      scenario,
    );
    assert(!state.windows.some((window) => window.windowId.includes('argon')), scenario);
    assert.equal(
      controller.store
        .list<Observation>('window')
        .filter((window) => window.routeId === displayRoute.id).length,
      observations.length,
      'admission preserves the complete account display',
    );
  }
  setWindows(accountWindows);

  assert(
    controller.store
      .eventsAfter('0')
      .filter((event) => event.type === 'usage.observed')
      .every((event) => event.taskId === null),
  );
  assert.equal(
    (await controller.execute(refresh(), 'local-owner')).reason,
    'usage-reader-cooldown',
  );
  const second = { ...displayRoute, id: context.id('rte') };
  controller.store.transaction(() => controller.store.put('route', second.id, 0, second));
  context.clock.advance(60000);
  assert.equal((await controller.execute(refresh(), 'local-owner')).outcome, 'applied');
  const liveRoutes = controller
    .snapshot()
    .routes.filter((route) => route.family === 'google' && !route.fake);
  for (const route of liveRoutes)
    assert.equal(
      controller.snapshot().usage.filter(({ observation }) => observation.routeId === route.id)
        .length,
      3,
    );
  const removed = report.command.data.groups[0].buckets.pop();
  assert(removed);
  const originalWindow = controller.store.get<Observation>(
    'window',
    `${displayRoute.id}/${removed.id}`,
  );
  assert(originalWindow);
  const fixtureRoute = { ...displayRoute, id: context.id('rte'), fake: true };
  const foreignRoute = { ...displayRoute, id: context.id('rte'), family: 'anthropic' as const };
  const preserved = [
    { ...originalWindow, routeId: fixtureRoute.id },
    { ...originalWindow, routeId: foreignRoute.id },
    { ...originalWindow, routeId: second.id, windowId: 'manual-only', source: 'manual' as const },
  ];
  controller.store.transaction(() => {
    controller.store.put('route', fixtureRoute.id, 0, fixtureRoute);
    controller.store.put('route', foreignRoute.id, 0, foreignRoute);
    for (const observation of preserved)
      controller.store.put(
        'window',
        `${observation.routeId}/${observation.windowId}`,
        0,
        observation,
      );
  });
  context.clock.advance(300001);
  assert.equal((await controller.execute(refresh(), 'local-owner')).outcome, 'applied');
  for (const route of liveRoutes) {
    const windows = controller
      .snapshot()
      .usage.filter(
        ({ observation }) => observation.routeId === route.id && observation.source === 'client',
      );
    assert.equal(windows.length, 2);
    assert(windows.every(({ state }) => state === 'fresh'));
    assert(windows.every(({ observation }) => observation.windowId !== removed.id));
  }
  for (const observation of preserved)
    assert.deepEqual(
      controller.store.get<Observation>('window', `${observation.routeId}/${observation.windowId}`),
      observation,
    );
  controller.store.transaction(() =>
    controller.store.db
      .prepare("DELETE FROM entities WHERE kind='window' AND id=?")
      .run(`${second.id}/manual-only`),
  );
  report.command.data.groups[0].buckets.push(removed);
  context.clock.advance(60000);
  const beforeAutomatic = launches;
  const server = await serveController(controller);
  try {
    const startup = controller.refreshGoogleUsage('start');
    assert(startup);
    assert.equal((await startup).outcome, 'applied');
    assert.equal(launches, beforeAutomatic + 1);
    const connect = () =>
      connectController({
        ...readControllerEndpoint(controller.home),
        actor: { id: 'quota-fixture', kind: 'cli' },
        reconnectDelaysMs: [],
      });
    context.clock.advance(60000);
    const fresh = await connect();
    fresh.close();
    assert.equal(launches, beforeAutomatic + 1, 'fresh connection does not read again');
    context.clock.advance(300001);
    const clients = await Promise.all([connect(), connect()]);
    try {
      const connected = controller.refreshGoogleUsage('connect');
      assert(connected);
      assert.equal((await connected).outcome, 'applied');
      assert.equal(launches, beforeAutomatic + 2, 'stale connections share one read');
    } finally {
      for (const client of clients) client.close();
    }
    context.clock.advance(60000);
    await controller.refreshUsage('interval');
    assert.equal(launches, beforeAutomatic + 2, 'a timed read waits its interval');
    context.clock.advance(30000);
    await controller.refreshUsage('interval');
    assert.equal(launches, beforeAutomatic + 3, 'one shared timed path refreshes Google');
  } finally {
    await server.close();
  }
  const retained = controller.snapshot().usage;
  for (const failure of ['invalid', 'incomplete', 'empty'] as const) {
    mode = failure;
    context.clock.advance(60000);
    assert.equal((await controller.execute(refresh(), 'local-owner')).reason, 'usage-read-failed');
    assert.deepEqual(controller.snapshot().usage, retained);
  }
  const attemptedAt = controller.snapshot().usageReaders[0]?.lastAttemptAt;
  await controller.close();
  controller = new Controller({
    ...options,
    home: options.home as string,
    now: context.clock.now,
    id: context.id,
  });
  assert.equal(controller.snapshot().usageReaders[0]?.available, true);
  assert.equal(controller.snapshot().usageReaders[0]?.lastAttemptAt, attemptedAt);
  assert.equal(
    (await controller.execute(refresh(), 'local-owner')).reason,
    'usage-reader-cooldown',
  );
  context.clock.advance(60000);
  available = false;
  assert.equal((await controller.execute(refresh(), 'local-owner')).reason, 'client-unavailable');
  assert.equal(
    (await controller.execute(refresh(), 'local-owner')).reason,
    'usage-reader-cooldown',
  );
  available = true;
  mode = 'success';
  context.clock.advance(60000);
  const googleRoute = context.fixtures.snapshot.routes.find((route) => route.family === 'google');
  assert(googleRoute);
  controller.store.transaction(() => {
    controller.store.db
      .prepare("DELETE FROM entities WHERE kind='window' AND id=?")
      .run(`${googleRoute.id}/weekly`);
    for (const { observation } of controller
      .snapshot()
      .usage.filter(({ observation }) => observation.routeId === displayRoute.id)) {
      const mapped = { ...observation, routeId: googleRoute.id };
      controller.store.put('window', `${googleRoute.id}/${mapped.windowId}`, 0, mapped);
    }
  });
  const task = TaskSchema.parse((await controller.execute(context.draft, 'local-owner')).entity);
  const prepared = await controller.execute(
    context.command(
      'PrepareRun',
      {
        taskId: task.id,
        policy: {
          ...context.fixtures.policy,
          quality: 'quick',
          methods: [],
          effects: context.fixtures.policy.effects.map((grant) => ({ ...grant, taskId: task.id })),
        },
        roles: [
          { role: 'coder', routeId: googleRoute.id, pinned: false, approvedFallbacks: [] },
          {
            role: 'advisor',
            routeId: context.fixtures.snapshot.routes[0].id,
            pinned: false,
            approvedFallbacks: [],
          },
        ],
      },
      task.revision,
    ),
    'local-owner',
  );
  assert.equal(prepared.outcome, 'applied', canonicalJson(prepared));
  const run = RunSchema.parse(prepared.entity);
  controller.store.transaction(() =>
    controller.store.put('route', googleRoute.id, 0, { ...googleRoute, fake: false }),
  );
  const setupId = context.id('cmd');
  controller.store.transaction(() =>
    controller.store.beginGoogleMetadata(setupId, 'acp-discover', 7, context.clock.now()),
  );
  assert.equal(controller.refreshGoogleUsage('start'), undefined);
  assert.equal(
    (await controller.execute(refresh(), 'local-owner')).reason,
    'google-operation-active',
  );
  controller.store.transaction(() => {
    assert.equal(controller.store.googleStartBlocker(googleRoute.id), 'google-operation-active');
  });
  const startCommand = context.command(
    'StartRun',
    { taskId: task.id, runId: run.id },
    prepared.revision,
  );
  assert.equal(
    (await controller.execute(startCommand, 'local-owner')).reason,
    'google-operation-active',
  );
  assert.equal(controller.store.intents().length, 0);
  controller.store.transaction(() =>
    controller.store.finishGoogleMetadata(setupId, null, context.clock.now(), 'closed'),
  );
  const writer = {
    id: context.id('att'),
    runId: run.id,
    routeId: googleRoute.id,
    generation: 0,
    state: 'intent' as const,
    revision: 0,
  };
  controller.store.transaction(() => {
    controller.store.put('attempt', writer.id, 0, writer);
    controller.store.db
      .prepare(
        "INSERT INTO launch_intents(attempt_id,task_id,run_id,route_id,generation,scratch_path,state,admitted_at) VALUES (?,?,?,?,0,?,'intent',?)",
      )
      .run(writer.id, task.id, run.id, displayRoute.id, context.directory, context.clock.now());
    assert.throws(
      () =>
        controller.store.beginGoogleMetadata(
          context.id('cmd'),
          'acp-initialize',
          0,
          context.clock.now(),
        ),
      /google-operation-active/,
    );
  });
  assert.equal(controller.refreshGoogleUsage('start'), undefined);
  assert.equal(
    (await controller.execute(refresh(), 'local-owner')).reason,
    'google-operation-active',
  );
  controller.store.transaction(() =>
    controller.store.db
      .prepare("UPDATE launch_intents SET state='outcome-unknown' WHERE attempt_id=?")
      .run(writer.id),
  );
  assert.equal(
    (await controller.execute(refresh(), 'local-owner')).reason,
    'google-ownership-unknown',
  );
  controller.store.transaction(() =>
    controller.store.db.prepare('DELETE FROM launch_intents WHERE attempt_id=?').run(writer.id),
  );
  assert.equal((await controller.execute(refresh(), 'local-owner')).outcome, 'applied');
  context.clock.advance(60000);
  const priorObservations = controller.snapshot().usage;
  const closingRead = controller.execute(refresh(), 'local-owner');
  const closing = controller.close();
  assert.equal((await closingRead).reason, 'usage-read-revoked');
  await closing;
  controller = new Controller({
    ...options,
    home: options.home as string,
    now: context.clock.now,
    id: context.id,
  });
  assert.deepEqual(controller.snapshot().usage, priorObservations);
  assert.equal(controller.store.googleMetadataOperations().at(-1)?.state, 'quiescent');
  context.clock.advance(60000);
  const absentGroup = controller.store
    .googleMetadataOperations()
    .find((row) => row.process_group)?.process_group;
  assert(absentGroup && groupAbsent(absentGroup));
  const closedCommand = refresh();
  controller.store.transaction(() => {
    controller.store.beginGoogleMetadata(
      closedCommand.key as string,
      'usage',
      controller.store.googleUsageReader().authority_revision,
      context.clock.now(),
    );
    controller.store.ownGoogleMetadata(closedCommand.key as string, absentGroup);
    controller.store.saveReceipt(
      closedCommand.key as string,
      hashCanonical(closedCommand),
      'local-owner',
      { outcome: 'outcome-unknown', reason: 'usage-read-pending' },
    );
  });
  const observedAt = controller.store.googleUsageReader().last_observed_at;
  await controller.close();
  const recoveryLaunches = launches;
  // Startup probes the recorded group once with signal 0 and sends nothing else. ESRCH settles the
  // read. Its result stays unknown and the earlier observations stay.
  const originalKill = process.kill;
  const historicalProbes: Parameters<typeof process.kill>[] = [];
  process.kill = ((...args: Parameters<typeof process.kill>) => {
    if (args[0] === -absentGroup) historicalProbes.push(args);
    return originalKill(...args);
  }) as typeof process.kill;
  try {
    controller = new Controller({
      ...options,
      home: options.home as string,
      now: context.clock.now,
      id: context.id,
    });
  } finally {
    process.kill = originalKill;
  }
  assert.deepEqual(historicalProbes, [[-absentGroup, 0]]);
  assert.equal(
    controller.store.googleMetadataOperations().find((row) => row.command_id === closedCommand.key)
      ?.settlement,
    'owner-absent',
  );
  assert.equal(controller.store.googleUsageReader().last_observed_at, observedAt);
  // A retry of the settled command answers from its receipt and starts nothing.
  assert.equal(
    (await controller.execute(closedCommand, 'local-owner')).reason,
    'google-ownership-unknown',
  );
  assert.equal(launches, recoveryLaunches);
  // The gate is free again, so a new read runs.
  assert.equal((await controller.execute(refresh(), 'local-owner')).outcome, 'applied');
  assert.equal(launches, recoveryLaunches + 1);
  await controller.close();
  const unknownHome = join(context.directory, 'unknown-home');
  controller = new Controller({
    ...options,
    home: unknownHome,
    now: context.clock.now,
    id: context.id,
  });
  await acknowledgeGoogleTerms({ controller, command: context.command });
  connectGoogle(controller);
  const interrupted = refresh();
  controller.store.transaction(() => {
    controller.store.beginGoogleMetadata(
      interrupted.key as string,
      'usage',
      controller.store.googleUsageReader().authority_revision,
      context.clock.now(),
    );
    controller.store.saveReceipt(
      interrupted.key as string,
      hashCanonical(interrupted),
      'local-owner',
      { outcome: 'outcome-unknown', reason: 'usage-read-pending' },
    );
  });
  assert.equal(
    (await controller.execute(interrupted, 'local-owner')).reason,
    'google-ownership-unknown',
  );
  assert.equal(
    controller.store.receipt(interrupted.key as string)?.result.reason,
    'google-ownership-unknown',
  );
  await controller.close();
  const beforeRecovery = launches;
  controller = new Controller({
    ...options,
    home: unknownHome,
    now: context.clock.now,
    id: context.id,
  });
  assert.equal(
    controller.store.googleMetadataOperations().find((row) => row.command_id === interrupted.key)
      ?.state,
    'unknown',
  );
  assert.equal(
    (await controller.execute(refresh(), 'local-owner')).reason,
    'google-ownership-unknown',
  );
  assert.equal(launches, beforeRecovery);
  const nativeProfile = {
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
  let openController: Controller;
  let metadataLaunches = 0;
  let metadataMode:
    | 'success'
    | 'invalid'
    | 'late-protocol'
    | 'late-publication'
    | 'over-limit'
    | 'api-key'
    | 'hold' = 'success';
  let latePublication = false;
  let readStarted = Promise.withResolvers<void>();
  const metadataOptions: Partial<ControllerOptions> = {
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    openAiUsageClient: () => {
      if (metadataMode === 'late-publication' && latePublication) {
        latePublication = false;
        metadata.clock.advance(40000);
      }
      return nativeProfile;
    },
    openAiUsageSpawn: (executable, args, spawnOptions) => {
      const phase = args.at(-1) === 'list' ? 'features' : 'prepare';
      if (phase === 'prepare') metadataLaunches++;
      const value =
        metadataMode === 'invalid'
          ? { rateLimits: { primary: { usedPercent: -1 } } }
          : {
              rateLimits: {},
              rateLimitsByLimitId: {
                ordinary: {
                  primary: {
                    usedPercent: ['late-protocol', 'late-publication', 'over-limit'].includes(
                      metadataMode,
                    )
                      ? 101
                      : 25,
                    windowDurationMins: 300,
                    resetsAt: 1792231983,
                  },
                },
              },
            };
      const script = fixture.replace(
        '  let result = replies[message.method];',
        `
        if (message.method === 'thread/start' || message.method === 'turn/start')
          throw Error('Metadata refresh cannot submit a model turn.');
        if (message.method === 'account/rateLimits/read' && ${JSON.stringify(metadataMode)} === 'hold') {
          process.stderr.write('held'); return;
        }
        let result = message.method === 'account/rateLimits/read' ? ${JSON.stringify(value)} : replies[message.method];
        if (message.method === 'account/read' && ${JSON.stringify(metadataMode)} === 'api-key')
          result = {account:{type:'apiKey'},requiresOpenaiAuth:false};`,
      );
      const child = spawn(executable, ['-e', script, 'success', phase], spawnOptions);
      child.stderr.once('data', () => readStarted.resolve());
      if (phase === 'prepare' && metadataMode === 'late-protocol')
        child.once('close', () => metadata.clock.advance(40000));
      if (phase === 'prepare' && metadataMode === 'late-publication')
        child.once('close', () => {
          latePublication = true;
        });
      return child;
    },
  };
  const metadata = await setup(t, metadataOptions, () => openController.close());
  openController = metadata.controller;
  const state = () => {
    const artifact = ArtifactSchema.parse(
      openController.store.receipt('usage-reader:openai')?.result.entity,
    );
    return JSON.parse(
      new ArtifactFiles(join(metadata.directory, 'home', 'artifacts'))
        .read(artifact.hash)
        .toString('utf8'),
    ) as {
      id: string;
      state: string;
      attemptedAt: string;
      profileHash: string;
      groups: number[];
    };
  };
  // The OpenAI card's sign-in connects the device. Quota reads run only after it.
  openController.store.transaction(() => openController.store.markConnectedOnce('openai'));
  const manualRead = metadata.command('ObserveUsage', { family: 'openai' }, 0);
  const firstRead = await openController.execute(manualRead, 'local-owner');
  assert.equal(firstRead.outcome, 'applied');
  assert.deepEqual(await openController.execute(manualRead, 'local-owner'), {
    ...firstRead,
    outcome: 'already-applied',
  });
  const exposedReader = () =>
    openController.snapshot().usageReaders.find((reader) => reader.family === 'openai');
  assert.equal(exposedReader()?.readReason, 'observed');
  assert.equal(exposedReader()?.lastObservedAt, metadata.clock.now());
  assert.equal(
    (
      await openController.execute(
        metadata.command('ObserveUsage', { family: 'openai' }, 0),
        'local-owner',
      )
    ).reason,
    'usage-reader-cooldown',
  );
  assert.equal(metadataLaunches, 1);
  const reader = openController
    .snapshot()
    .routes.find((route) => route.displayName === 'OpenAI usage reader');
  assert.ok(reader);
  const readerId = reader.id;
  const windows = () =>
    openController.store.list<Observation>('window').filter((value) => value.routeId === readerId);
  assert.equal(reader.qualified, false);
  assert.equal(reader.model, 'unknown');
  assert.equal(state().state, 'quiescent');
  assert.equal(state().groups.length, 2);
  assert.equal(windows().length, 1);
  assert.equal(windows()[0].remaining?.value, 75);
  const firstObservedAt = windows()[0].observedAt;
  const historical = { ...windows()[0], routeId: metadata.fixtures.snapshot.routes[0].id };
  openController.store.transaction(() =>
    openController.store.put(
      'window',
      `${historical.routeId}/${historical.windowId}`,
      0,
      historical,
    ),
  );
  metadata.clock.advance(60000);
  await openController.refreshUsage('connect');
  assert.equal(metadataLaunches, 1, 'fresh connect does not repeat the metadata read');
  metadata.clock.advance(29999);
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 1);
  metadata.clock.advance(1);
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 2);
  assert.notEqual(
    windows()[0].observedAt,
    firstObservedAt,
    'a completed account read revalidates an unchanged reading',
  );
  assert.deepEqual(
    openController.store.get('window', `${historical.routeId}/${historical.windowId}`),
    historical,
    'the current account read cannot refresh an old task route',
  );
  let valid = windows();
  metadata.clock.advance(90000);
  metadataMode = 'invalid';
  await openController.refreshUsage('interval');
  assert.notEqual(exposedReader()?.readReason, 'observed');
  assert.equal(exposedReader()?.lastObservedAt, valid[0].observedAt);
  assert.equal(metadataLaunches, 3);
  assert.equal(state().state, 'quiescent');
  assert.deepEqual(windows(), valid);
  metadata.clock.advance(60000);
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 3, 'failed reads retain the timed cooldown');
  metadata.clock.advance(30000);
  metadataMode = 'late-protocol';
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 4);
  assert.equal(state().state, 'quiescent');
  assert.deepEqual(
    windows(),
    valid,
    'protocol refusal cannot hide an expired publication deadline',
  );
  metadata.clock.advance(90000);
  metadataMode = 'late-publication';
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 5);
  assert.equal(state().state, 'quiescent');
  assert.deepEqual(
    windows(),
    valid,
    'the publication deadline is checked after current-profile validation',
  );
  metadata.clock.advance(90000);
  metadataMode = 'over-limit';
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 6);
  assert.equal(state().state, 'quiescent');
  assert.equal(
    windows()[0].remaining?.value,
    0,
    'a validated exhausted window survives a later strict admission refusal',
  );
  valid = windows();
  metadata.clock.advance(90000);
  metadataMode = 'api-key';
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 7);
  assert.equal(state().state, 'quiescent');
  assert.deepEqual(
    windows(),
    valid,
    'a different billing path cannot publish included account readings',
  );
  const metadataTask = TaskSchema.parse(
    (await openController.execute(metadata.draft, 'local-owner')).entity,
  );
  const taskRoute = metadata.fixtures.snapshot.routes.find((route) => route.family === 'openai');
  assert.ok(taskRoute);
  openController.store.transaction(() => {
    for (const observation of openController.store
      .list<Observation>('window')
      .filter((value) => value.routeId === taskRoute.id))
      openController.store.put('window', `${taskRoute.id}/${observation.windowId}`, 0, {
        ...observation,
        observedAt: metadata.clock.now(),
        source: 'manual',
      });
  });
  const preparedMetadataRun = await openController.execute(
    metadata.command(
      'PrepareRun',
      {
        taskId: metadataTask.id,
        policy: {
          ...metadata.fixtures.policy,
          quality: 'quick',
          methods: [],
          effects: metadata.fixtures.policy.effects.map((grant) => ({
            ...grant,
            taskId: metadataTask.id,
          })),
        },
        roles: [
          { role: 'coder', routeId: taskRoute.id, pinned: true, approvedFallbacks: [] },
          {
            role: 'advisor',
            routeId: metadata.fixtures.snapshot.routes[1].id,
            pinned: false,
            approvedFallbacks: [],
          },
        ],
      },
      metadataTask.revision,
    ),
    'local-owner',
  );
  assert.equal(preparedMetadataRun.outcome, 'applied', canonicalJson(preparedMetadataRun));
  const metadataRun = RunSchema.parse(preparedMetadataRun.entity);
  assert.equal(metadataRun.decision.chosen, taskRoute.id);
  openController.store.transaction(() =>
    openController.store.put('route', taskRoute.id, 0, { ...taskRoute, fake: false }),
  );
  const unresolved = {
    id: metadata.id('att'),
    runId: metadataRun.id,
    routeId: taskRoute.id,
    generation: 0,
    state: 'unknown' as const,
    revision: 0,
  };
  openController.store.transaction(() => {
    openController.store.put('attempt', unresolved.id, 0, unresolved);
    openController.store.db
      .prepare(
        "INSERT INTO launch_intents(attempt_id,task_id,run_id,route_id,generation,scratch_path,state,admitted_at) VALUES (?,?,?,?,0,?,'outcome-unknown',?)",
      )
      .run(
        unresolved.id,
        metadataTask.id,
        metadataRun.id,
        taskRoute.id,
        metadata.directory,
        metadata.clock.now(),
      );
  });
  metadata.clock.advance(90000);
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, 7, 'unknown native ownership blocks metadata reads');
  openController.store.transaction(() => {
    openController.store.db
      .prepare('DELETE FROM launch_intents WHERE attempt_id=?')
      .run(unresolved.id);
    openController.store.db
      .prepare("DELETE FROM entities WHERE kind='attempt' AND id=?")
      .run(unresolved.id);
  });
  metadataMode = 'hold';
  readStarted = Promise.withResolvers<void>();
  const holding = openController.refreshUsage('interval');
  await readStarted.promise;
  assert.equal(state().state, 'owned');
  const currentLaunches = metadataLaunches;
  const joining = openController.refreshUsage('connect');
  assert.equal(metadataLaunches, currentLaunches);
  const privateApi = openController as unknown as {
    openAiUsageBlocker: (id: string) => string | undefined;
  };
  assert.equal(privateApi.openAiUsageBlocker(reader.id), 'openai-metadata-ownership-pending');
  for (const route of metadata.fixtures.snapshot.routes.filter(
    (value) => value.family !== 'openai',
  ))
    assert.equal(
      privateApi.openAiUsageBlocker(route.id),
      undefined,
      'other providers stay independent',
    );
  const jobApi = openController as unknown as {
    admitJob: (run: typeof metadataRun, attempt: Attempt, directory: string) => unknown;
  };
  assert.throws(
    () =>
      openController.store.transaction(() =>
        jobApi.admitJob(
          metadataRun,
          { ...unresolved, id: metadata.id('att'), state: 'intent' },
          metadata.directory,
        ),
      ),
    /openai-metadata-ownership-pending/,
  );

  const startDuringRead = await openController.execute(
    metadata.command(
      'StartRun',
      {
        taskId: metadataTask.id,
        runId: metadataRun.id,
      },
      preparedMetadataRun.revision,
    ),
    'local-owner',
  );
  assert.equal(startDuringRead.reason, 'openai-metadata-ownership-pending');
  assert.equal(openController.store.intents().length, 0);
  const stoppedRead = await openController.execute(
    metadata.command(
      'StopRun',
      {
        taskId: metadataTask.id,
        runId: metadataRun.id,
      },
      preparedMetadataRun.revision,
    ),
    'local-owner',
  );
  assert.equal(stoppedRead.outcome, 'applied');
  await Promise.all([holding, joining]);
  assert.equal(state().state, 'quiescent');
  assert.deepEqual(windows(), valid, 'Stop cancels only the current metadata owner');
  metadata.clock.advance(90000);
  readStarted = Promise.withResolvers<void>();
  const closingReadAgain = openController.refreshUsage('interval');
  await readStarted.promise;
  const finalLaunches = metadataLaunches;
  const closingMetadata = openController.close();
  await Promise.all([closingReadAgain, closingMetadata]);
  openController = new Controller({
    ...metadataOptions,
    home: join(metadata.directory, 'home'),
    now: metadata.clock.now,
    id: metadata.id,
  });
  assert.equal(state().state, 'quiescent', 'close joins physical cleanup before closing the store');
  assert.deepEqual(windows(), valid, 'a cancelled read cannot advance observed time');
  const savedState = state();
  let saved = openController as unknown as { saveOpenAiUsage: (value: unknown) => void };
  const interruptedRead = metadata.command('ObserveUsage', { family: 'openai' }, 0);
  openController.store.transaction(() => {
    saved.saveOpenAiUsage({ ...savedState, commandId: interruptedRead.key, state: 'quiescent' });
    openController.store.saveReceipt(
      interruptedRead.key,
      hashCanonical(interruptedRead),
      'local-owner',
      {
        outcome: 'outcome-unknown',
        reason: 'openai-usage-read-pending',
      },
    );
  });
  await openController.close();
  openController = new Controller({
    ...metadataOptions,
    home: join(metadata.directory, 'home'),
    now: metadata.clock.now,
    id: metadata.id,
  });
  saved = openController as unknown as { saveOpenAiUsage: (value: unknown) => void };
  const recoveredRead = await openController.execute(interruptedRead, 'local-owner');
  assert.equal(recoveredRead.outcome, 'blocked');
  assert.equal(recoveredRead.reason, 'usage-read-interrupted');
  assert.deepEqual(windows(), valid);
  assert.equal(metadataLaunches, finalLaunches, 'closed manual metadata recovery never replays');

  const holder = spawnProcess(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const holderExit = once(holder, 'exit');
  t.after(() => holder.kill('SIGKILL'));
  const group = holder.pid as number;
  openController.store.transaction(() =>
    saved.saveOpenAiUsage({ ...savedState, state: 'owned', groups: [group] }),
  );
  await openController.close();
  const reopenReader = () =>
    new Controller({
      ...metadataOptions,
      home: join(metadata.directory, 'home'),
      now: metadata.clock.now,
      id: metadata.id,
    });
  const readerBlocker = () =>
    (
      openController as unknown as { openAiUsageBlocker: (id: string) => string | undefined }
    ).openAiUsageBlocker(reader.id);
  openController = reopenReader();
  assert.equal(state().state, 'unknown', 'a group that still exists keeps the read unknown');
  assert.equal(readerBlocker(), 'openai-metadata-ownership-unknown');
  metadata.clock.advance(300000);
  await openController.refreshUsage('interval');
  assert.equal(metadataLaunches, finalLaunches, 'unfinished recovery never replays a reader');
  await openController.close();
  holder.kill('SIGKILL');
  await holderExit;
  // Only ESRCH on every recorded group releases the read. The probe sends no signal.
  const metadataKill = process.kill;
  const probes: Parameters<typeof process.kill>[] = [];
  process.kill = ((...args: Parameters<typeof process.kill>) => {
    probes.push(args);
    return metadataKill(...args);
  }) as typeof process.kill;
  try {
    openController = reopenReader();
  } finally {
    process.kill = metadataKill;
  }
  assert.deepEqual(probes, [[-group, 0]]);
  assert.equal(state().state, 'quiescent', 'an absent group releases the read');
  assert.equal(state().id, savedState.id, 'the released read keeps its identity');
  assert.deepEqual(state().groups, [group]);
  assert.equal(readerBlocker(), undefined);
  assert.equal(metadataLaunches, finalLaunches, 'releasing a read never replays it');
});
