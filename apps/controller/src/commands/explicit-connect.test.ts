import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { startTimingLog } from '../diagnostics/timing.ts';
import {
  type NativeProfileResolution,
  unavailableNativeProfile,
} from '../providers/openai/profile.ts';
import { fixture, fixtureModel } from '../providers/openai/replacement-fixture.ts';
import { fixtureClientHash, setup } from '../store/controller-fixture.ts';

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
  environment: {},
  locationHash: '1'.repeat(64),
} satisfies NativeProfileResolution;

// A client that answers the quota read, so the read lands and no retry waits.
const answering = fixture.replace(
  '  let result = replies[message.method];',
  `  let result = message.method === 'account/rateLimits/read'
    ? { rateLimits: {}, rateLimitsByLimitId: { ordinary: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1792231983 }, credits: { hasCredits: true, unlimited: false, balance: '3' } } } }
    : replies[message.method];`,
);

// The model read's client, by how it answers its account read. The rule under test: only an
// answer with no account where the client needs an OpenAI sign-in ends the connection.
const accountRead = (answer: string) =>
  fixture.replace(
    '  let result = replies[message.method];',
    `  if (message.method === 'account/read') { ${answer} }
  let result = replies[message.method];`,
  );
const reply = (result: string) =>
  accountRead(
    `process.stdout.write(JSON.stringify({id:message.id,result:${result}})+'\\n'); return;`,
  );
const answers = {
  noAccount: reply('{account:null,requiresOpenaiAuth:true}'),
  noAccountNoAuth: reply('{account:null,requiresOpenaiAuth:false}'),
  apiKey: reply("{account:{type:'apiKey'},requiresOpenaiAuth:false}"),
  apiKeyWithAuth: reply("{account:{type:'apiKey'},requiresOpenaiAuth:true}"),
  crash: accountRead('process.exit(1);'),
  error: accountRead(
    "process.stdout.write(JSON.stringify({id:message.id,error:{code:-32603,message:'refresh failed'}})+'\\n'); return;",
  ),
  unreadable: accountRead("process.stdout.write('not json\\n'); return;"),
};
type Models = { script: string; started?: () => void };

// Every client start the controller makes on its own, counted by the reader that made it.
async function launchFixture(t: Parameters<typeof setup>[0], models: Models = { script: fixture }) {
  mkdirSync(resolve('internal'), { recursive: true });
  const person = mkdtempSync(join(resolve('internal'), 'connect-account-'));
  const home = join(person, 'home');
  const ownProfile = { ...profile, environment: { HOME: person, CREWKITE_HOME: home } };
  const started: string[] = [];
  const context = await setup(t, {
    home,
    // The chat path's profile, so a catalog read would start a model read.
    nativeProfiles: () => [ownProfile],
    nativeSpawn: (executable, args, options) => {
      const phase = args.at(-1) === 'list' ? 'features' : 'app-server';
      started.push(`models ${phase}`);
      const child = spawn(executable, ['-e', models.script, 'success', phase], options);
      if (phase === 'app-server' && models.started) {
        const during = models.started;
        models.started = undefined;
        during();
      }
      return child;
    },
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    openAiUsageClient: () => ownProfile,
    registerGoogleAcp: true,
    schedule: () => () => {},
    openAiUsageSpawn: (executable, args, options) => {
      started.push(`usage ${args.at(-1) === 'list' ? 'features' : 'app-server'}`);
      return spawn(
        executable,
        ['-e', answering, 'success', args.at(-1) === 'list' ? 'features' : 'prepare'],
        options,
      );
    },
  });
  t.after(() => rmSync(person, { recursive: true, force: true }));
  const launch = async () => {
    await context.controller.refreshUsage('start');
    await context.controller.refreshUsage('connect');
    await context.controller.refreshUsage('interval');
    await context.controller.execute(
      context.command('ReadChatCatalog', {}) as never,
      'local-owner',
    );
    await context.controller.prepareGoogleAcp();
    await context.controller.openAiUsageRead?.done;
    // The model read waits for the quota read, then starts on its own.
    await new Promise((resolve) => setImmediate(resolve));
    await context.controller.openAiModelReadSettled();
  };
  return { ...context, started, launch };
}

test('no provider starts at launch before the person connected it on this device', async (t) => {
  const context = await launchFixture(t);
  const { controller } = context;
  await context.launch();
  assert.deepEqual(context.started, []);
  assert.equal(controller.openAiUsageState(), null, 'no quota read was even recorded');
  assert.equal(controller.googleAcpPreparationStep(), null);
  const connections = controller.workspaceState().providerConnections;
  assert.deepEqual(connections?.connectedOnce, []);
  assert.equal(connections?.openAiSignIn.state, 'idle');
});

test('a provider connected once reconnects at every later launch with no command', async (t) => {
  const context = await launchFixture(t);
  const { controller } = context;
  controller.store.transaction(() => controller.store.markConnectedOnce('openai'));
  await context.launch();
  assert.ok(context.started.includes('usage app-server'), 'the quota read ran at launch');
  assert.ok(context.started.includes('models app-server'), 'the model read ran at launch');
  assert.equal(controller.openAiUsageState()?.state, 'quiescent');
  // The credit state the read reported is kept with it, for the rail and the credit gate.
  assert.deepEqual(
    [
      controller.openAiUsageState()?.credits?.state,
      controller.openAiUsageState()?.credits?.balance,
    ],
    ['available', '3'],
  );
  assert.deepEqual(controller.workspaceState().providerConnections?.connectedOnce, ['openai']);
  // Sign-out ends it, so the launch after it asks again.
  const signedOut = await controller.execute(
    context.command('SignOutOpenAi', {}, 0) as never,
    'local-owner',
  );
  assert.equal(signedOut.outcome, 'applied');
  assert.equal(controller.store.hasConnectedOnce('openai'), false);
  // The next sign-in may be another account, so the usage account moves on (ADR 0069).
  assert.equal(controller.store.usageEpoch('openai'), 1);
});

test('a launch reconnect writes one connect line with its time, for the provider connected once only', async (t) => {
  const context = await launchFixture(t);
  const { controller } = context;
  const stop = startTimingLog(controller.home);
  t.after(stop);
  const lines = () =>
    readFileSync(join(controller.home, 'controller.log'), 'utf8')
      .split('\n')
      .flatMap((line) => (/ connect /.test(line) ? [line.slice(line.indexOf(' ') + 1)] : []));
  controller.store.transaction(() => controller.store.markConnectedOnce('openai'));
  await context.launch();
  assert.deepEqual(
    lines().map((line) => line.replace(/ms=\d+$/, 'ms=n')),
    ['connect openai auto ok ms=n'],
  );
});

test('sign out of Anthropic or Google ends only the connection, so Connect is needed again', async (t) => {
  const { controller, command } = await launchFixture(t);
  for (const family of ['anthropic', 'google'] as const) {
    controller.store.transaction(() => controller.store.markConnectedOnce(family));
    const result = await controller.execute(
      command('SignOutProvider', { family }, 0) as never,
      'local-owner',
    );
    assert.equal(result.outcome, 'applied', family);
    assert.equal(controller.store.hasConnectedOnce(family), false, family);
    assert.equal(controller.store.signedOut(family), true, family);
  }
  // A Google step in flight holds the setup, so Sign out waits and the connection stays.
  controller.store.transaction(() => {
    controller.store.markConnectedOnce('google');
    controller.store.putGoogleAcpSetup({
      ...controller.store.googleAcpSetup(),
      operationId: 'cmd_00000000000000000000000001',
    });
  });
  const held = await controller.execute(
    command('SignOutProvider', { family: 'google' }, 0) as never,
    'local-owner',
  );
  assert.deepEqual([held.outcome, held.reason], ['blocked', 'google-step-running']);
  assert.equal(controller.store.hasConnectedOnce('google'), true);
  // Connecting again clears the signed-out mark, so sends and reads resume.
  assert.equal(controller.store.signedOut('google'), false);
});

test('Refresh models on the Anthropic card waits for Connect', async (t) => {
  const { controller, command } = await launchFixture(t);
  const result = await controller.execute(
    command('RefreshChatModels', { family: 'anthropic' }, 0) as never,
    'local-owner',
  );
  assert.deepEqual([result.outcome, result.reason], ['blocked', 'not-connected']);
});

test('only a client that answers with no account signs OpenAI out on Refresh models, and Connect reads again', async (t) => {
  const rows = [
    { answer: 'noAccount', signsOut: true, line: /Connect/, recorded: 'no-account' },
    {
      answer: 'noAccountNoAuth',
      signsOut: false,
      line: /without an account CrewKite can use/,
      recorded: 'other-account',
    },
    {
      answer: 'apiKey',
      signsOut: false,
      line: /without an account CrewKite can use/,
      recorded: 'other-account',
    },
    {
      answer: 'apiKeyWithAuth',
      signsOut: false,
      line: /without an account CrewKite can use/,
      recorded: 'other-account',
    },
    { answer: 'crash', signsOut: false, line: /Refresh models/, recorded: 'exit' },
    { answer: 'error', signsOut: false, line: /Refresh models/, recorded: 'error-reply' },
    { answer: 'unreadable', signsOut: false, line: /Refresh models/, recorded: 'unreadable' },
    // Connect lands while the read is in flight. Its answer is older than the Connect, so the
    // connection stays and one more read follows.
    { answer: 'noAccount', signsOut: false, line: /Connect/, recorded: null, race: true },
  ] as const;
  for (const row of rows) {
    const name = `${row.answer}${'race' in row ? ' during Connect' : ''}`;
    const models: Models = { script: fixture };
    const { controller, command, started } = await launchFixture(t, models);
    const reads = () => started.filter((start) => start === 'models app-server').length;
    const refresh = () =>
      controller.execute(
        command('RefreshChatModels', { family: 'openai' }, 0) as never,
        'local-owner',
      );
    const settled = async () => {
      await controller.openAiUsageRead?.done;
      await new Promise((resolve) => setImmediate(resolve));
      await controller.openAiModelReadSettled();
    };
    const lastRead = () =>
      (
        controller as unknown as {
          chatModelReadRecord(): { reason: string | null; accountAnswer?: string } | null;
        }
      ).chatModelReadRecord();
    controller.store.transaction(() => controller.store.markConnectedOnce('openai'));
    // A list read a moment ago, so a later read is never due on its age.
    assert.equal((await refresh()).outcome, 'applied', name);
    const before = reads();
    models.script = answers[row.answer];
    if ('race' in row)
      models.started = () =>
        setImmediate(() => {
          models.script = fixture;
          controller.connectedNow('openai');
        });
    const result = await refresh();
    assert.deepEqual([result.outcome, result.reason], ['blocked', 'model-read-failed'], name);
    assert.match(result.next ?? '', row.line, name);
    if (row.recorded) assert.equal(lastRead()?.accountAnswer, row.recorded, name);
    // Sign out leaves the same state: the card and the rail offer Connect again. The next sign-in
    // may be another account, so the usage epoch moves on as well (ADR 0069).
    assert.equal(controller.store.hasConnectedOnce('openai'), !row.signsOut, name);
    assert.equal(controller.store.usageEpoch('openai'), row.signsOut ? 1 : 0, name);
    if ('race' in row) {
      // The read that spanned the Connect, then the one that follows it. A catalog read would start
      // one of its own, so the count comes first.
      await settled();
      assert.equal(reads() - before, 2, name);
    }
    const catalog = await controller.execute(
      command('ReadChatCatalog', {}) as never,
      'local-owner',
    );
    const openai = (
      catalog.data as { families: { family: string; connected: boolean; needsConnect: boolean }[] }
    ).families.find((entry) => entry.family === 'openai');
    assert.deepEqual(
      [openai?.connected, openai?.needsConnect],
      [!row.signsOut, row.signsOut],
      name,
    );
    if (row.signsOut) {
      // Connect reads the models again at once, so the card drops the line about the sign-in.
      models.script = fixture;
      controller.connectedNow('openai');
      assert.equal(lastRead()?.reason, null, `${name}: the line to press Connect goes on Connect`);
    }
    await settled();
    if (row.signsOut || 'race' in row) assert.equal(lastRead()?.reason, null, name);
  }
});
