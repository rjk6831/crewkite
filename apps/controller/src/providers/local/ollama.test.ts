import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalJson } from '@crewkite/contracts';
import { estimateTokens } from './ollama.ts';
import { connectOpenAiModel, readOpenAiObservation } from './openai-compat.ts';

const endpoint = 'http://127.0.0.1:11434';
const entry = { name: 'reader', digest: 'abc', size: 200 };
function runtime(chat: (body: unknown) => void = () => {}): typeof fetch {
  return async (url, init) => {
    assert.equal(init?.redirect, 'error');
    switch (new URL(String(url)).pathname) {
      case '/api/version':
        return Response.json({ version: '0.15.0' });
      case '/api/tags':
        return Response.json({
          models: [
            ...Array.from({ length: 9 }, (_, i) => ({ ...entry, name: `idle${i}` })),
            entry,
            { ...entry, name: 'foreign:cloud' },
          ],
        });
      case '/api/ps':
        return Response.json({ models: [{ ...entry, context_length: 16384 }] });
      case '/api/show':
        return Response.json({
          capabilities: ['completion', 'vision', 'tools', 'thinking'],
          details: { format: 'gguf', quantization_level: 'Q4_K_M' },
          model_info: { 'general.architecture': 'test', 'test.context_length': 8192 },
        });
      case '/api/chat':
        chat(JSON.parse(String(init?.body)));
        return new Response(
          '{"message":{"content":"ok"}}\n{"done":true,"prompt_eval_count":14,"eval_count":4,"eval_duration":500000000}\n',
        );
      default:
        throw Error('Unexpected endpoint');
    }
  };
}
test('only resident local models qualify even when listed after eight cold models', async () => {
  const observed = await readOpenAiObservation(endpoint, runtime());
  assert.doesNotThrow(() => canonicalJson(observed));
  assert.equal(observed.residentLlms, 1);
  assert.deepEqual(
    observed.models
      .filter((m) => m.state === 'loaded-eligible')
      .map((m) => [
        m.identity.modelKey,
        m.contextLength,
        m.identity.quantization?.bits,
        m.vision,
        m.trainedForToolUse,
      ]),
    [['reader', 8192, 4, true, true]],
  );
  assert.equal(observed.models.length, 10);
});
test('the native turn caps the window and reports generation time separately from prompt time', async () => {
  const bodies: unknown[] = [];
  const connection = await connectOpenAiModel({
    endpoint,
    model: 'reader',
    fetch: runtime((b) => bodies.push(b)),
    contextWindow: 32768,
  });
  let speed: number | undefined;
  await connection.model.act([{ role: 'user', content: 'hello' }], [], {
    maxTokens: 50,
    onPredictionCompleted: (value) => {
      speed = value.stats.tokensPerSecond;
    },
  });
  assert.equal(speed, 8);
  assert.deepEqual(bodies, [
    {
      model: 'reader',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
      keep_alive: '30m',
      think: false,
      options: { num_ctx: 8192, num_predict: 50 },
    },
  ]);
});
test('a later cheap prompt cannot undo a higher count observed within a turn', () => {
  const estimate = estimateTokens();
  assert.equal(estimate.count('abcdef'), 2);
  estimate.observe(6, 4);
  estimate.observe(6, 1);
  assert.equal(estimate.count('abcdef'), 4);
  assert.equal(estimateTokens().count('abcdef'), 2);
});
test('a failed native inventory never switches to an unverified model list', async () => {
  await assert.rejects(
    readOpenAiObservation(endpoint, async (url) =>
      String(url).endsWith('version')
        ? Response.json({ version: '1.0.0' })
        : new Response(null, { status: 503 }),
    ),
    /could not read/,
  );
});

test('a native turn refuses a downgrade and ignores calls after a tool refusal', async () => {
  await assert.rejects(
    connectOpenAiModel({
      endpoint,
      model: 'reader',
      requireNative: true,
      fetch: async () => new Response(null, { status: 404 }),
    }),
    /runtime changed/,
  );
  let requests = 0;
  const connection = await connectOpenAiModel({
    endpoint,
    model: 'reader',
    fetch: async (url, init) => {
      if (!String(url).endsWith('/chat')) return runtime()(url, init);
      if (++requests === 1) return new Response('tools unsupported', { status: 400 });
      return Response.json({
        done: true,
        message: { tool_calls: [{ function: { name: 'read', arguments: {} } }] },
      });
    },
  });
  const tool = {
    type: 'rawFunction',
    name: 'read',
    implementation: () => assert.fail('No tools offered.'),
  } as unknown as import('@lmstudio/sdk').Tool;
  await assert.rejects(
    connection.model.act([{ role: 'user', content: 'read' }], [tool], { maxPredictionRounds: 3 }),
    /unsolicited/,
  );
  assert.equal(requests, 2);
});

test('a required native retry requests only a search and respects a refusal', async () => {
  const bodies: Record<string, unknown>[] = [];
  const connection = await connectOpenAiModel({
    endpoint,
    model: 'reader',
    fetch: async (url, init) => {
      if (!String(url).endsWith('/chat')) return runtime()(url, init);
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        done: true,
        message: { content: bodies.length === 1 ? '{"pattern":"ready"}' : 'done' },
      });
    },
  });
  const tool = {
    type: 'rawFunction',
    name: 'search',
    implementation: () => assert.fail('Search denied.'),
  } as unknown as import('@lmstudio/sdk').Tool;
  let guarded = false;
  await connection.model.act([{ role: 'user', content: 'plan' }], [tool], {
    maxPredictionRounds: 2,
    toolChoice: { type: 'generic', mode: 'required' },
    guardToolCall: async (_round, _id, guard) => {
      assert.equal(guard.toolCallRequest.name, 'search');
      assert.deepEqual(guard.toolCallRequest.arguments, { pattern: 'ready' });
      guarded = true;
      guard.deny('declined');
    },
  });
  assert.ok(guarded);
  assert.equal(bodies.length, 2);
  assert.partialDeepStrictEqual(bodies[0], { format: { required: ['pattern'] } });
  assert.ok(bodies.every((body) => !body.tools));
  assert.equal(bodies[1].format, undefined);
});
