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
 * resumed: session/load opens the saved session.
 * lost-limit: session/load fails, session/new works and session/prompt hits a rate limit.
 * no-models: initialize and session/new list no models.
 * billing-silent: `_x.ai/billing` gets no reply and the pipe stays open.
 * billing-silent-late: the same, then a reply 1.5 s later.
 * billing-nocost: the prompt result reports its tokens and `costUsdTicks: null`.
 * billing-unmetered: the prompt result reports no `_meta.usage`, with no turn cost and no context.
 * billing-future-start, billing-late-start, billing-monthly: billing replies whose period is not
 * the weekly one in force.
 * ask-*: permission asks. After the dash: the kind on the ask (`none` leaves it out), then
 * `after-edit` when the ask leaves the kind out after an edit tool_call with the same id, then
 * `always-only` when the client offers allow_always and reject_once with no allow_once, then
 * `outside` when a move names a second path outside the session folder, or `spaced` when an edit
 * names one behind a space, as the client passes on what the model wrote. The peer only reports
 * the answer. It never edits, deletes or moves a file.
 * unreadable-ask: a permission ask with no choices.
 * tool-steps: a command whose title is longer than a title may be, which starts and ends, then a
 * new file reported before its call ends, then a command that never ends.
 * long-reply: a reply longer than one text event holds.
 */
export const grok106Cases = [
  'turn',
  'signed-out',
  'limit',
  'billing',
  'billing-changed',
  'ask-edit',
  'ask-command',
  'resumed',
  'lost-limit',
  'no-models',
  'billing-silent',
  'billing-silent-late',
  'billing-nocost',
  'billing-unmetered',
  'billing-future-start',
  'billing-late-start',
  'billing-monthly',
  'ask-read-after-edit',
  'ask-delete',
  'ask-move',
  'ask-other',
  'ask-none',
  'ask-none-after-edit',
  'ask-edit-always-only',
  'ask-edit-spaced',
  'ask-move-outside',
  'ask-move-incomplete',
  'ask-read',
  'unreadable-ask',
  'tool-steps',
  'long-reply',
] as const;
const askCases = grok106Cases.filter((each) => each.startsWith('ask-'));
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
            costUsdTicks: scenario === 'billing-nocost' ? null : 384240000,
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
      } else if (message.method === '_x.ai/billing' && scenario.startsWith('billing-silent')) {
        if (scenario === 'billing-silent-late') {
          const id = message.id;
          setTimeout(
            () =>
              out({
                jsonrpc: '2.0',
                id,
                result: {
                  config: {
                    creditUsagePercent: 27,
                    currentPeriod: {
                      type: 'USAGE_PERIOD_TYPE_WEEKLY',
                      start: '2026-12-11T19:09:29.816+00:00',
                      end: '2026-12-18T19:09:29.816+00:00',
                    },
                  },
                },
              }),
            1500,
          );
        }
      } else if (message.method === '_x.ai/billing' && scenario.startsWith('billing')) {
        const odd: Record<string, { type: string; start: string }> = {
          'billing-future-start': {
            type: 'USAGE_PERIOD_TYPE_WEEKLY',
            start: '2026-12-15T00:00:00.000+00:00',
          },
          'billing-late-start': {
            type: 'USAGE_PERIOD_TYPE_WEEKLY',
            start: '2026-12-22T00:00:00.000+00:00',
          },
          'billing-monthly': {
            type: 'USAGE_PERIOD_TYPE_MONTHLY',
            start: '2026-12-13T00:00:00.000+00:00',
          },
        };
        const period = odd[scenario];
        if (period) {
          result({
            config: {
              creditUsagePercent: 27,
              currentPeriod: { ...period, end: '2026-12-20T00:00:00.000+00:00' },
            },
          });
          return;
        }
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
        if (scenario === 'resumed') result({ models });
        else if (scenario === 'lost-limit') error(-32602, 'Session not found');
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
        if ((askCases as readonly string[]).includes(scenario) || scenario === 'ask-command') {
          const [, named = 'edit', ...flags] = scenario.split('-');
          const edit = scenario !== 'ask-command';
          const callKind =
            scenario === 'ask-read-after-edit'
              ? 'edit'
              : scenario === 'ask-command'
                ? 'execute'
                : named === 'none'
                  ? flags.includes('after')
                    ? 'edit'
                    : undefined
                  : named;
          const askKind =
            scenario === 'ask-command' ? 'execute' : named === 'none' ? undefined : named;
          const alwaysOnly = flags.includes('always');
          const outside = flags.includes('outside');
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: edit ? 'search_replace' : 'run_terminal_command',
            ...(callKind ? { kind: callKind } : {}),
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
                ...(askKind ? { kind: askKind } : {}),
                ...(flags.includes('spaced')
                  ? { rawInput: { variant: 'Write', file_path: ' /elsewhere.mjs', content: 'x' } }
                  : edit
                    ? {
                        locations: [
                          { path: `${cwd}/net.mjs` },
                          ...(scenario === 'ask-move' ? [{ path: `${cwd}/renamed.mjs` }] : []),
                          ...(outside ? [{ path: `${cwd}/../elsewhere.mjs` }] : []),
                        ],
                      }
                    : { rawInput: { command: 'node --test' } }),
              },
              options: [
                ...(alwaysOnly
                  ? []
                  : [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }]),
                { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
                { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
              ],
            },
          });
          continue;
        }
        if (scenario === 'unreadable-ask') {
          out({
            jsonrpc: '2.0',
            id: 'ask-1',
            method: 'session/request_permission',
            params: { sessionId, toolCall: { toolCallId: 'tool-1' }, options: [] },
          });
          continue;
        }
        if (scenario === 'tool-steps') {
          const call = (toolCallId: string, kind: string, title: string) =>
            update({ sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'pending' });
          const step = (toolCallId: string, status: string, content?: unknown[]) =>
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status,
              ...(content ? { content } : {}),
            });
          call('tool-1', 'execute', `node -e '${'x'.repeat(2000)}'`);
          step('tool-1', 'in_progress');
          step('tool-1', 'completed');
          call('tool-2', 'edit', 'write');
          step('tool-2', 'in_progress', [
            { type: 'diff', path: 'new.mjs', oldText: null, newText: 'one\ntwo' },
          ]);
          step('tool-2', 'completed');
          call('tool-3', 'execute', 'sleep 60');
          step('tool-3', 'in_progress');
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-3', title: 'Waiting' });
        }
        if (scenario === 'long-reply')
          for (let part = 0; part < 9; part++)
            update({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'x'.repeat(10_000) },
            });
        if (scenario === 'billing-unmetered')
          out({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
        else finish('Done.');
      } else error(-32601, 'Method not found');
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
