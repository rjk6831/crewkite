import assert from 'node:assert/strict';

/**
 * A scripted grok behind `grok agent stdio`. It keeps the frame order a signed-in Mac sent on
 * 12 Dec 2026 (1.0.106): `_x.ai/*` notifications before and after each reply, and a large
 * session/update in the same write as the session/new reply. The billing reply and the
 * session/prompt `_meta` copy the shapes 1.0.112 sent on 13 Dec 2026. The limit and sign-in
 * wording is this peer's own, since no live limit or failed sign-in has been recorded yet.
 *
 * turn: no `_x.ai/billing`, so the method answers -32601 as a build without it does.
 * billing: `_x.ai/billing` answers with the plan reading.
 * billing-changed: `_x.ai/billing` answers with a shape this app does not know.
 * ask-edit, ask-command: the prompt asks before an edit in the session folder, or a command, and
 * reports the answer in its reply.
 * lost-limit: session/load fails, session/new works and session/prompt hits a rate limit.
 * no-models: initialize and session/new list no models.
 */
export const grok106Cases = [
  'turn',
  'signed-out',
  'limit',
  'billing',
  'billing-changed',
  'ask-edit',
  'ask-command',
  'lost-limit',
  'no-models',
] as const;
export type Grok106Case = (typeof grok106Cases)[number];

export function runGrok106Peer(scenario: Grok106Case) {
  assert(grok106Cases.includes(scenario));
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  const out = (value: unknown) => process.stdout.write(line(value));
  const note = (method: string, params: Record<string, unknown> = {}) => ({
    jsonrpc: '2.0',
    method,
    params,
  });
  const models = {
    availableModels:
      scenario === 'no-models' ? [] : [{ modelId: 'grok-4.7' }, { modelId: 'grok-4.6' }],
  };
  const sessionId = '01a25738-56fc-75d1-ac88-6fbbb30571f2';
  let cwd = '';
  let promptId: number | string | undefined;
  let buffer = '';
  const update = (value: Record<string, unknown>) =>
    out(note('session/update', { sessionId, update: value }));
  const finish = (text: string) => {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    out({
      jsonrpc: '2.0',
      id: promptId,
      result: {
        stopReason: 'end_turn',
        _meta: {
          sessionId,
          totalTokens: 19973,
          modelId: 'grok-4.7',
          inputTokens: 19911,
          outputTokens: 55,
          cachedReadTokens: 1152,
          reasoningTokens: 47,
          usage: {
            inputTokens: 19911,
            outputTokens: 55,
            totalTokens: 19966,
            cachedReadTokens: 1152,
            cacheCreationTokens: 0,
            reasoningTokens: 47,
            modelCalls: 1,
            apiDurationMs: 2460,
            costUsdTicks: 384240000,
            numTurns: 1,
          },
        },
      },
    });
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end)) as {
        id?: number | string;
        method?: string;
        params?: Record<string, unknown>;
      };
      buffer = buffer.slice(end + 1);
      if (message.id === 'ask-1') {
        const outcome = (message as { result?: { outcome?: unknown } }).result?.outcome;
        finish(`outcome=${JSON.stringify(outcome)}`);
        continue;
      }
      if (message.id === undefined) continue;
      const result = (value: unknown) => out({ jsonrpc: '2.0', id: message.id, result: value });
      const error = (code: number, text: string) =>
        out({ jsonrpc: '2.0', id: message.id, error: { code, message: text } });
      if (message.method === 'initialize') {
        out(note('_x.ai/session/setup', { method: 'initialize', phase: 'start' }));
        out(note('_x.ai/mcp_initialized'));
        result({
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods:
            scenario === 'signed-out'
              ? [{ id: 'grok.com', name: 'Grok' }]
              : [
                  { id: 'cached_token', name: 'cached_token' },
                  { id: 'grok.com', name: 'Grok' },
                ],
          _meta: {
            agentVersion: '1.0.106',
            defaultAuthMethodId: scenario === 'signed-out' ? null : 'cached_token',
            modelState: { currentModelId: 'grok-4.7', ...models },
          },
        });
      } else if (message.method === 'authenticate') {
        out(note('_x.ai/settings/update', { gen: 1 }));
        if (scenario === 'signed-out') error(-32000, 'Authentication required');
        else result({});
      } else if (message.method === '_x.ai/billing' && scenario.startsWith('billing')) {
        result(
          scenario === 'billing'
            ? {
                config: {
                  creditUsagePercent: 27,
                  currentPeriod: {
                    type: 'USAGE_PERIOD_TYPE_WEEKLY',
                    start: '2026-12-11T19:09:29.816+00:00',
                    end: '2026-12-18T19:09:29.816+00:00',
                  },
                  prepaidBalance: { val: 0 },
                  isUnifiedBillingUser: true,
                  billingPeriodStart: '2026-12-11T19:09:29.816+00:00',
                  billingPeriodEnd: '2026-12-18T19:09:29.816+00:00',
                },
                subscription_tier: 'SuperGrok',
              }
            : { config: { creditsUsed: '27%' } },
        );
      } else if (message.method === 'session/load') {
        if (scenario === 'lost-limit') error(-32602, 'Session not found');
        else error(-32601, 'Method not found');
      } else if (message.method === 'session/new') {
        cwd = String(message.params?.cwd ?? '');
        const commands = Array.from({ length: 200 }, (_, index) => ({
          name: `command-${index}`,
          description: 'x'.repeat(100),
        }));
        process.stdout.write(
          [
            note('_x.ai/models/update', models),
            { jsonrpc: '2.0', id: message.id, result: { sessionId, models } },
            note('_x.ai/session/setup', {
              method: 'session/new',
              phase: 'response_ready',
              sessionId,
            }),
            note('_x.ai/announcements/update', { gen: 2, announcements: [] }),
            note('session/update', {
              sessionId,
              update: { sessionUpdate: 'available_commands_update', availableCommands: commands },
            }),
            note('_x.ai/session_notification', {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'not turn output' },
              },
            }),
          ]
            .map(line)
            .join(''),
        );
      } else if (message.method === 'session/set_model') {
        result({});
      } else if (message.method === 'session/prompt') {
        promptId = message.id;
        if (scenario === 'limit' || scenario === 'lost-limit') {
          error(-32603, 'rate limit exceeded');
          continue;
        }
        if (scenario === 'ask-edit' || scenario === 'ask-command') {
          const edit = scenario === 'ask-edit';
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: edit ? 'search_replace' : 'run_terminal_command',
            kind: edit ? 'edit' : 'execute',
            status: 'pending',
          });
          out({
            jsonrpc: '2.0',
            id: 'ask-1',
            method: 'session/request_permission',
            params: {
              sessionId,
              toolCall: {
                toolCallId: 'tool-1',
                title: edit ? 'search_replace' : 'run_terminal_command',
                kind: edit ? 'edit' : 'execute',
                ...(edit
                  ? { locations: [{ path: `${cwd}/net.mjs` }] }
                  : { rawInput: { command: 'node --test' } }),
              },
              options: [
                { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
                { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
                { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
              ],
            },
          });
          continue;
        }
        finish('Done.');
      } else error(-32601, 'Method not found');
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
