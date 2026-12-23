import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AddConnectionPayloadSchema, type Task } from '@crewkite/contracts';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import { agentEvents, apiConnection, turnReaches } from '../../chat/service-test-support.ts';
import { setup } from '../../store/controller-fixture.ts';
import { GoogleApi } from './api.ts';

function fixtureKeys() {
  const items = new Map<string, string>();
  return {
    available: () => true,
    save(id: string, value: string) {
      items.set(id, value);
    },
    read(id: string) {
      const value = items.get(id);
      assert(value);
      return value;
    },
    forget(id: string) {
      items.delete(id);
    },
  };
}

const model = 'gemini-3.5-flash-lite';
const selection = { family: 'google', model, effort: 'default' };
const key = 'fixture-only-google-credential';
const metadata = () =>
  Response.json({ name: `models/${model}`, supportedGenerationMethods: ['generateContent'] });

test('only an explicitly assigned Google API turn spends on its own connection', async (t) => {
  const calls: string[] = [];
  let body = '';
  const vault = fixtureKeys();
  const { controller, command, draft, directory } = await setup(t, {
    googleProjectKeys: vault,
    googleApiFetch: async (url, init) => {
      assert.equal(new Headers(init.headers).get('x-goog-api-key'), key);
      assert.equal(init.redirect, 'error');
      assert.equal(String(init.body).includes(key), false);
      calls.push(String(url));
      if (init.method === 'GET') return metadata();
      body = String(init.body);
      return Response.json({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [{ text: 'hidden', thought: true }, { text: 'Sales minus refunds.' }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 12,
          thoughtsTokenCount: 4,
          totalTokenCount: 116,
        },
      });
    },
  });
  const task = (await controller.execute(draft, 'local-owner')).entity as Task;
  const run = (name: string, payload: object, revision: number | undefined = 0) =>
    controller.execute(command(name, payload, revision), 'local-owner');
  assert.equal(
    AddConnectionPayloadSchema.safeParse({ family: 'google', billingMode: 'subscription' }).success,
    false,
  );
  const add = await run('AddConnection', { family: 'google' });
  assert.equal(add.outcome, 'applied');
  assert(add.data?.kind === 'connection-added');
  const { connectionId } = add.data.connection;
  assert.equal(add.data.connection.backend, 'google-api');
  assert.equal(
    (await run('SetKeepConnected', { connectionId, keepConnected: true })).outcome,
    'applied',
  );
  const supply = command('SupplyGoogleApiKey', {
    connectionId,
    apiKey: key,
    consent: 'project-terms',
  });
  assert.equal(
    (
      await controller.execute(
        { ...supply, actor: { kind: 'desktop', id: 'window' } },
        'local-owner',
      )
    ).outcome,
    'denied',
  );
  assert.equal(calls.length, 0);
  assert.equal((await controller.execute(supply, 'local-owner')).outcome, 'applied');
  assert.equal(controller.store.receipt(supply.key), undefined);
  assert.equal(controller.connections().route(task.id, 'assistant', 'google'), null);
  assert.equal(calls.length, 1);
  assert.equal(
    (
      await run('AssignConnection', {
        taskId: task.id,
        role: 'thread',
        connectionId,
        consent: 'explicit',
      })
    ).outcome,
    'applied',
  );
  const ended = turnReaches(controller, 'done');
  const send = () =>
    run(
      'SendChatMessage',
      { taskId: task.id, text: 'Explain the total', selection },
      task.revision,
    );
  assert.equal((await send()).outcome, 'applied');
  const turn = await ended;
  assert.equal(turn.connectionId, connectionId);
  assert.match(body, /Explain the total/);
  assert.equal(body.includes(directory), false, 'the text API has no use for the controller path');
  const events = JSON.stringify(controller.store.eventsAfter('0'));
  assert.deepEqual(
    agentEvents(controller).flatMap((e) =>
      e.type === 'text.delta' || e.type === 'text.completed' ? [[e.type, e.itemId, e.text]] : [],
    ),
    [
      ['text.delta', 'reply', 'Sales minus refunds.'],
      ['text.completed', 'reply', 'Sales minus refunds.'],
    ],
  );
  assert.doesNotMatch(events, /fixture-only-google-credential|hidden|no socket open/);
  assert.equal(turn.spend?.estimated?.amountMicros, 70);
  assert.deepEqual(turn.tokens, { input: 100, output: 16, cacheRead: null, cacheWrite: null });
  assert.deepEqual(calls, [
    `https://generativelanguage.googleapis.com/v1beta/models/${model}`,
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
  ]);
  assert.equal((await run('SetApiBudget', { connectionId, usdMicros: 70 })).outcome, 'applied');
  assert.equal((await send()).reason, 'budget-reached');
  assert.equal((await run('DisconnectConnection', { connectionId })).outcome, 'applied');
  assert.equal(vault.read(connectionId), key);
  assert.equal(controller.store.connection(connectionId)?.readiness, 'disconnected');
  assert.equal(calls.length, 2);
  assert(!JSON.stringify(controller.connections().read()).includes(key));
  assert.equal((await run('ProveConnection', { connectionId })).outcome, 'applied');
  assert.equal(calls.length, 3);
  assert.equal((await run('ForgetConnection', { connectionId })).outcome, 'applied');
  assert.equal(controller.store.connection(connectionId), undefined);
  assert.throws(() => vault.read(connectionId));
  assert.equal(controller.connections().route(task.id, 'assistant', 'google'), null);
});

const id = 'con_01KA0000000000000000000002';
const record = apiConnection(id, 'google', '2026-12-12T00:00:00.000Z', { backend: 'google-api' });
const request: ChatTurnRequest = {
  selection: { family: 'google', model, effort: 'default' },
  role: 'assistant',
  turnId: 'turn',
  taskId: 'task',
  prompt: 'Total?',
  history: [],
  systemContext: 'Use plain text.',
  session: null,
  permissionPolicy: 'ask',
  deadlineMs: 60000,
  environment: {},
  scratch: { directory: '', base: '', projectName: 'demo' },
  work: { directory: '', home: '' },
  connection: record,
};

test('a missing packaged helper leaves no Google connection to clean up', async (t) => {
  const { controller, command } = await setup(t, {
    googleProjectKeys: { ...fixtureKeys(), available: () => false },
  });
  const result = await controller.execute(
    command('AddConnection', { family: 'google' }, 0),
    'local-owner',
  );
  assert.equal(result.reason, 'profile-unavailable');
  assert.equal(
    controller.store.connections().some((item) => item.backend === 'google-api'),
    false,
  );
});

test('restart proves the saved key again and a missing helper stops setup before a request', async () => {
  const vault = fixtureKeys();
  const initial = new GoogleApi(async () => metadata(), vault);
  assert.equal((await initial.authorize(id, key, () => true)).outcome, 'applied');
  initial.close();
  let checks = 0;
  const next = new GoogleApi(async (_, init) => {
    checks++;
    assert.equal(init.method, 'GET');
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), key);
    return metadata();
  }, vault);
  assert.equal(await next.restore(id), 'api');
  assert.equal(checks, 1);
  const unavailable = new GoogleApi(async () => {
    checks++;
    return metadata();
  });
  assert.equal((await unavailable.authorize(id, key, () => true)).reason, 'profile-unavailable');
  assert.equal(checks, 1);
});

test('a rejected or cancelled model check grants no access', async () => {
  const pending = Promise.withResolvers<Response>();
  const api = new GoogleApi(async () => pending.promise, fixtureKeys());
  let proofs = 0;
  const recordProof = () => {
    proofs++;
    return true;
  };
  const check = api.authorize(id, key, recordProof);
  api.clear(id);
  pending.resolve(metadata());
  assert.equal((await check).outcome, 'blocked');
  const denied = new GoogleApi(
    async () =>
      Response.json({ name: 'models/other', supportedGenerationMethods: ['generateContent'] }),
    fixtureKeys(),
  );
  assert.equal((await denied.authorize(id, key, recordProof)).outcome, 'blocked');
  assert.equal(proofs, 0);
});

test('API turns keep the subscription separate and count only the usage Google reports', async () => {
  const answer = (text: string, finishReason = 'STOP') => ({
    candidates: [{ finishReason, content: { parts: [{ text }] } }],
  });
  const cases = [
    { reply: Response.json(answer('Done')), stop: 'done', text: 'Done' },
    { reply: Response.json(answer(key)), stop: 'error' },
    {
      reply: Response.json({
        ...answer('partial', 'MAX_TOKENS'),
        usageMetadata: {
          promptTokenCount: 100,
          cachedContentTokenCount: 50,
          candidatesTokenCount: 20,
          totalTokenCount: 120,
        },
      }),
      stop: 'error',
      cost: 67,
    },
    { reply: new Response(key, { status: 429 }), stop: 'limit' },
    { reply: new Response(key, { status: 403 }), stop: 'error' },
  ];
  let calls = 0;
  let revoked = 0;
  const api = new GoogleApi(
    async (_, init) =>
      init.method === 'GET' ? metadata() : (cases[calls++]?.reply ?? assert.fail()),
    fixtureKeys(),
  );
  const adapter = api.adapter(
    { family: 'google', startTurn: () => assert.fail('unexpected subscription') },
    () => record,
    () => revoked++,
  );
  assert.equal((await api.authorize(id, key, () => true)).outcome, 'applied');
  const send = (patch: Partial<ChatTurnRequest> = {}) =>
    adapter.startTurn({ ...request, ...patch }, (event) =>
      assert(!JSON.stringify(event).includes(key)),
    ).result;
  for (const patch of [
    { connection: { ...record, proofGeneration: 0 } },
    { selection: { ...request.selection, model: 'other' } },
  ])
    assert.equal((await send(patch)).stopReason, 'error');
  assert.equal(calls, 0);
  for (const row of cases) {
    const result = await send();
    assert.equal(result.stopReason, row.stop);
    assert.equal(result.assistantText, row.text ?? '');
    assert.equal(result.spend?.estimated?.amountMicros, row.cost);
    assert(!JSON.stringify(result).includes(key));
  }
  assert.equal(revoked, 1);
  assert.equal((await send()).failure?.kind, 'signed-out');
  assert.equal(calls, cases.length);
});

test('Stop aborts the one request and an unassigned turn still goes to ACP', async () => {
  const pending = Promise.withResolvers<Response>();
  let stopped = false;
  const api = new GoogleApi(async (_, init) => {
    if (init.method === 'GET') return metadata();
    init.signal?.addEventListener('abort', () => {
      stopped = true;
      pending.reject(init.signal?.reason);
    });
    return pending.promise;
  }, fixtureKeys());
  const acp = {
    family: 'google' as const,
    startTurn: () => {
      throw Error('ACP selected');
    },
  };
  const adapter = api.adapter(
    acp,
    () => record,
    () => assert.fail(),
  );
  assert.throws(
    () => adapter.startTurn({ ...request, connection: undefined }, () => {}),
    /ACP selected/,
  );
  await api.authorize(id, key, () => true);
  const turn = adapter.startTurn(request, () => assert.fail('unexpected output'));
  turn.stop();
  assert.equal((await turn.result).stopReason, 'stopped');
  assert.equal(stopped, true);
});
