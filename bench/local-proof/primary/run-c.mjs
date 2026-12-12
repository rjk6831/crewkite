import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [candidateArg, trialArg, mode] = process.argv.slice(2);
if (!candidateArg || !trialArg || (mode !== undefined && mode !== '--preflight')) {
  console.error(
    'Usage: node run-c.mjs /path/to/1.0-candidate /path/to/prepared/trial [--preflight]',
  );
  process.exit(2);
}
const candidate = resolve(candidateArg);
const trial = resolve(trialArg);
const checkout = join(trial, 'checkout');
const home = join(trial, 'home');
const packageJson = JSON.parse(
  readFileSync(join(candidate, 'apps/controller/package.json'), 'utf8'),
);
const commit = process.env.LOCAL_PROOF_CANDIDATE_COMMIT;
if (!commit || !/^[a-f0-9]{40}$/.test(commit)) {
  throw new Error('Start this runner with launch-c.mjs so it pins the candidate before isolation.');
}
if (packageJson.version !== '1.0.0') throw new Error('Use a versioned 1.0.0 candidate.');

const from = (path) => import(pathToFileURL(join(candidate, path)).href);
const { startController, chatScratchDirectory } = await from('apps/controller/src/main.ts');
const { connectController, createCommandKey, readControllerEndpoint } = await from(
  'packages/client/src/node.ts',
);
const { ChatThreadReadSchema, CommandSchema } = await from('packages/contracts/src/index.ts');
const model = 'openai/gpt-oss-20b';
const selection = { family: 'local', model, effort: 'default' };
const endpoint = 'ws://127.0.0.1:1234';
const { models } = await (await fetch('http://127.0.0.1:1234/api/v1/models')).json();
const installed = models.find(({ key }) => key === model);
const loaded = installed?.loaded_instances.find(({ id }) => id === model);
const context = Number(process.env.LOCAL_PROOF_CONTEXT);
if (![8192, 16384].includes(context)) throw new Error('Choose 8192 or 16384 tokens.');
if (installed?.quantization.name !== 'MXFP4' || loaded?.config.context_length !== context) {
  throw new Error(`Load the recorded MXFP4 model at ${context} tokens before starting.`);
}

const owner = { id: 'terminal', kind: 'cli' };
const runtime = await startController({ home, nativeProfiles: () => [] });
const transport = await connectController({ ...readControllerEndpoint(home), actor: owner });
const ask = async (command, payload, expectedRevision = 0) => {
  const result = await transport.command(
    CommandSchema.parse({
      protocol: 1,
      key: createCommandKey(),
      actor: owner,
      command,
      payload,
      ...(!command.startsWith('Read') && { expectedRevision }),
    }),
  );
  if (result.outcome !== 'applied' && result.outcome !== 'already-applied') {
    throw new Error(`${command}: ${result.next ?? result.reason ?? result.outcome}`);
  }
  return result;
};
const until = async (probe, ready, milliseconds) => {
  const stopAt = Date.now() + milliseconds;
  let observation;
  while (Date.now() < stopAt) {
    observation = await probe();
    if (ready(observation)) return observation;
    await pause(200);
  }
  return observation;
};
const settledOrchestrator = ({ thread, turns }) => {
  if (thread.activeTurnId) return null;
  const latest = turns.findLast(({ role }) => role === 'orchestrator');
  return latest && ['done', 'failed', 'stopped'].includes(latest.state) ? latest : null;
};
const localRevision = async () => (await transport.snapshot()).localSetup?.revision ?? 0;
const taskText = readFileSync(new URL('./task.md', import.meta.url), 'utf8').trimEnd();
const smoke = readFileSync(new URL('./smoke-source.txt', import.meta.url), 'utf8');
let taskId;
let startedAt;
let compactOutcome;
let unassignedSliceIds;
let readThread;
const save = (name, content) =>
  writeFileSync(join(trial, name), `${JSON.stringify(content, null, 2)}\n`);

try {
  await ask('ConfigureLocal', { endpoint, authMode: 'none' }, await localRevision());
  await ask('BeginLocalConnectionInput', { consent: 'explicit' }, await localRevision());
  await until(
    async () => (await transport.snapshot()).localSetup,
    (local) => local?.connected,
    10_000,
  );
  await ask('RefreshLocalModels', { consent: 'explicit' }, await localRevision());
  const setup = await until(
    async () => (await transport.snapshot()).localSetup,
    (local) =>
      local?.connected &&
      local.observation?.models.some(({ identity }) => identity.modelKey === model),
    10_000,
  );
  const observation = setup?.observation;
  const selected = observation?.models.find(({ identity }) => identity.modelKey === model);
  if (!selected) throw new Error('The Local connection did not expose the loaded model.');
  await ask(
    'SelectLocalModel',
    {
      selectionId: selected.selectionId,
      observationHash: observation.observationHash,
    },
    await localRevision(),
  );
  const { entity: project } = await ask('RegisterProject', { path: checkout });
  const { entity: task } = await ask('CreateTask', {
    projectId: project.id,
    title: 'Filter bench tasks by tag',
    outcome: taskText,
    criteria: ['The request in this thread is addressed.'],
  });
  taskId = task.id;
  const crew = {
    name: 'Tandem',
    members: ['orchestrator', 'builder', 'reviewer'].map((role) => ({ role, selection })),
  };
  await ask('ConfigureChatThread', {
    taskId,
    selection,
    crew,
    flightMode: 'balanced',
    permissionPolicy: 'allow-edits',
    autoHandoff: false,
    checks: { add: 'node local-proof-smoke.mjs' },
  });
  readThread = async () => {
    const {
      data: { kind, ...state },
    } = await ask('ReadChatThread', { taskId, limit: 200 });
    return ChatThreadReadSchema.parse(state);
  };
  const scratch = chatScratchDirectory(home, taskId);
  save('runtime.json', {
    commit,
    version: packageJson.version,
    graph: 'tandem',
    recipe: null,
    loaded,
    taskId,
    scratch,
    preflight: mode === '--preflight',
  });
  if (mode === '--preflight') {
    save('thread.json', await readThread());
  } else {
    startedAt = new Date().toISOString();
    await ask('SendChatMessage', {
      taskId,
      text: taskText,
      role: 'orchestrator',
      selection,
      files: [],
    });
    const planned = await until(
      readThread,
      (state) => settledOrchestrator(state) !== null,
      180_000,
    );
    save('plan.json', planned);
    const planner = planned && settledOrchestrator(planned);
    const plan = planned?.thread.plan;
    if (
      planner?.state !== 'done' ||
      plan?.phase !== 'proposed' ||
      plan.orchestratorTurnId !== planner.id
    ) {
      throw new Error('The Local orchestrator did not produce a runnable plan.');
    }
    const planId = plan.planId;
    const compact = await transport.command(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor: owner,
        command: 'CompactChatThread',
        payload: { taskId },
        expectedRevision: 0,
      }),
    );
    compactOutcome = { outcome: compact.outcome, reason: compact.reason };
    if (compact.outcome !== 'applied' && compact.reason !== 'nothing-to-compact') {
      throw new Error(`CompactChatThread: ${compact.next ?? compact.reason ?? compact.outcome}`);
    }
    await ask('SetChatPlanGraph', { taskId, planId, graphId: 'tandem' });
    const selected = await readThread();
    save('plan.json', selected);
    const assigned = selected.thread.plan;
    if (assigned?.planId !== planId || assigned.phase !== 'proposed') {
      throw new Error('The recorded Tandem plan changed before it could start.');
    }
    unassignedSliceIds = assigned.slices
      .filter(({ assignment }) => !assignment)
      .map(({ id }) => id);
    if (unassignedSliceIds.length) {
      throw new Error(`Blocked by unassigned slice IDs ${unassignedSliceIds.join(', ')}.`);
    }
    await ask('RunChatPlan', { taskId, planId, graphId: 'tandem' });
    const granted = new Set();
    const finished = await until(
      async () => {
        const state = await readThread();
        const check = state.thread.checks?.ask;
        const turnId = state.thread.activeTurnId ?? state.turns.at(-1)?.id;
        if (check && turnId && !granted.has(check.requestId)) {
          const copy = chatScratchDirectory(home, taskId);
          const activeSlices = (state.thread.plan?.slices ?? [])
            .filter(({ status }) => status === 'running')
            .map(({ id }) => join(dirname(copy), 'slices', String(id), 'copy'));
          const scripts = [copy, ...activeSlices]
            .map((folder) => join(folder, 'local-proof-smoke.mjs'))
            .filter(existsSync);
          if (
            check.changed.length ||
            check.commands.length !== 1 ||
            check.commands[0].resolved !== 'node local-proof-smoke.mjs' ||
            !scripts.length ||
            scripts.some((script) => readFileSync(script, 'utf8') !== smoke)
          ) {
            throw new Error('The requested check differs from the frozen syntax check.');
          }
          await ask('ResolveChatPermission', {
            taskId,
            turnId,
            requestId: check.requestId,
            choice: 'allow-thread',
          });
          granted.add(check.requestId);
        }
        return state;
      },
      ({ thread }) => ['finished', 'stopped'].includes(thread.plan?.phase),
      900_000,
    );
    save('thread.json', finished);
    if (finished?.thread.plan?.phase !== 'finished') {
      if (finished?.thread.plan?.phase === 'stopped') throw new Error('The plan stopped.');
      throw new Error('The plan did not finish before the deadline.');
    }
  }
} finally {
  if (readThread && startedAt) {
    try {
      save('thread.json', await readThread());
    } catch {
      console.error('The final controller thread could not be read.');
    }
  }
  save('runtime-exit.json', {
    startedAt,
    exitedAt: new Date().toISOString(),
    compactOutcome,
    unassignedSliceIds,
    taskId,
    scratch: taskId ? chatScratchDirectory(home, taskId) : undefined,
  });
  transport.close();
  await runtime.close();
}
