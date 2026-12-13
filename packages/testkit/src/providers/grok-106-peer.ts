import assert from 'node:assert/strict';

/**
 * A scripted grok 1.0.106 behind `grok agent stdio`. It keeps the frame order a signed-in Mac
 * sent on 12 Dec 2026: `_x.ai/*` notifications before and after each reply, and a large
 * session/update in the same write as the session/new reply. The limit and sign-in wording is
 * this peer's own, since no live limit or failed sign-in has been recorded yet.
 */
export const grok106Cases = ['turn', 'signed-out', 'limit'] as const;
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
  const models = { availableModels: [{ modelId: 'grok-4.7' }, { modelId: 'grok-4.6' }] };
  const sessionId = '01a25738-56fc-75d1-ac88-6fbbb30571f2';
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      buffer = buffer.slice(end + 1);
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
      } else if (message.method === 'session/new') {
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
        if (scenario === 'limit') {
          error(-32603, 'rate limit exceeded');
          continue;
        }
        out(
          note('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Done.' },
            },
          }),
        );
        result({
          stopReason: 'end_turn',
          _meta: { usage: { inputTokens: 812, outputTokens: 45 } },
        });
      } else error(-32601, 'Method not found');
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
