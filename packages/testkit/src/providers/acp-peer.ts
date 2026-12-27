import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const acpPeerCases = [
  'complete',
  'fresh-no-mcp',
  'session-update',
  'late-config',
  'no-sign-in',
  'sign-in-cancelled',
  'permission',
  'hunk',
  'hunk-sequential',
  'hunk-control',
  'hunk-drift',
  'hunk-after-mismatch',
  'permanent',
  'ambiguous',
  'changed-action',
  'bad-action',
  'large-action',
  'cancel',
  'cancel-permission',
  'cancel-late',
  'eof-cancel',
  'bad-ack',
  'model-ack-drift',
  'mode-ack-drift',
  'lost-mode-ack',
  'corrected-model-ack',
  'corrected-mode-ack',
  'missing-mode',
  'missing-thought',
  'drift',
  'bad-version',
  'bad-frame',
  'duplicate',
  'descendant',
  'no-close',
  'usage-refusal',
  'activity-locations',
  'after-terminal',
  'late-permission',
  'open-tools',
  'pending-end',
  'late-message',
  'open-edits',
  'hunk-open',
  'outside-edit',
  'outside-completed',
  'outside-kind-flip',
  'outside-reverse-flip',
  'outside-open-flip',
  'permission-outside-completed',
  'outside-permission-completed',
  'outside-no-reject',
  'outside-two-rejects',
  'outside-execute',
  'hunk-brain-write',
  // A newer agent build. It names its own version and offers one `mode` option with `default`,
  // the shape a build earns its review mode from. Each variant breaks one of the route's reads.
  'earned',
  'earned-models-changed',
  'earned-protocol-2',
  'earned-version-mismatch',
  // A build new enough to take rules of CrewKite's.
  'earned-1.6.4',
  'earned-no-default',
  'earned-two-modes',
  'earned-mode-ack',
  'earned-no-models',
  'earned-session-error',
  'earned-sign-in',
  'earned-sign-in-cancelled',
] as const;
export type AcpPeerCase = (typeof acpPeerCases)[number];

/** Each transition follows a received message, except the late-config update; no network. */
export function runAcpPeer(scenario: AcpPeerCase, fresh = false) {
  assert(acpPeerCases.includes(scenario));
  let cwd = '',
    promptId: string | number | undefined,
    submitted = false,
    suppliedSnapshot = false,
    hunkStep = 0;
  const earned = scenario.startsWith('earned');
  const earnedConfig = [
    ...(scenario === 'earned-no-models'
      ? []
      : [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: scenario === 'earned-models-changed' ? 'm-three' : 'm-one',
            options:
              scenario === 'earned-models-changed'
                ? [{ value: 'm-three', name: 'Three' }]
                : [
                    { value: 'm-one', name: 'One' },
                    { value: 'm-two', name: 'Two' },
                  ],
          },
        ]),
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'accept_edits',
      options: [
        ...(scenario === 'earned-no-default' ? [] : [{ value: 'default', name: 'Ask' }]),
        { value: 'accept_edits', name: 'Accept edits' },
      ],
    },
    ...(scenario === 'earned-two-modes'
      ? [
          {
            id: 'second-mode',
            name: 'Second mode',
            category: 'mode',
            type: 'select',
            currentValue: 'default',
            options: [{ value: 'default', name: 'Ask' }],
          },
        ]
      : []),
  ];
  const config = earned
    ? earnedConfig
    : [
        {
          id: 'model-slot',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'fixture-model',
          options: [
            { value: 'fixture-model', name: 'Model' },
            { value: 'fixture-other', name: 'Other' },
          ],
        },
        ...(scenario === 'missing-thought'
          ? []
          : [
              {
                id: 'thought-slot',
                name: 'Thought',
                category: 'thought_level',
                type: 'select',
                currentValue: 'fixture-low',
                options: [{ value: 'fixture-low', name: 'Low' }],
              },
            ]),
        ...(scenario === 'missing-mode'
          ? []
          : [
              {
                id: 'mode-slot',
                name: 'Mode',
                category: 'mode',
                type: 'select',
                currentValue: 'fixture-open',
                options: [
                  { value: 'fixture-review', name: 'Review' },
                  { value: 'fixture-open', name: 'Open' },
                ],
              },
            ]),
      ];
  function emit(value: object) {
    const line = `${JSON.stringify(value)}\n`;
    process.stdout.write(line.slice(0, 11));
    process.stdout.write(line.slice(11));
  }
  const result = (id: string | number, value: object) =>
    emit({ jsonrpc: '2.0', id, result: value });
  const update = (value: object) =>
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'fixture-session', update: value },
    });
  function terminal(stopReason: string) {
    assert(promptId !== undefined);
    result(promptId, { stopReason });
  }
  function requestHunk() {
    hunkStep++;
    const path = join(cwd, 'net.mjs');
    const oldText = String(hunkStep - 1),
      newText = String(hunkStep);
    const tool = {
      toolCallId: `fixture-hunk-${hunkStep}`,
      title: 'Run replace_file_content?',
      kind: 'edit',
      status: 'pending',
      rawInput: {
        TargetFile: path,
        TargetContent: oldText,
        ReplacementContent: newText,
        ...(scenario === 'hunk-control' ? { AllowMultiple: true } : {}),
      },
      content: [{ type: 'diff', path, oldText, newText, _meta: { kind: 'modify' } }],
      locations: [{ path }],
    };
    update({ sessionUpdate: 'tool_call', ...tool });
    emit({
      jsonrpc: '2.0',
      id: `permission-${hunkStep}`,
      method: 'session/request_permission',
      params: {
        sessionId: 'fixture-session',
        toolCall: tool,
        options: [
          { optionId: 'once', name: 'Once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  }
  // The server announces a note write into its own data directory, then asks permission.
  // The variants change what the request offers or which tool asks.
  function requestBrainWrite() {
    const path = join(cwd, '..', 'brain', 'conversation', 'task.md');
    const tool = {
      toolCallId: 'fixture-brain-write',
      ...(scenario === 'outside-execute'
        ? { name: 'private prose', _meta: { mcp: { tool: 'catalog_tool' } } }
        : {}),
      title: scenario === 'outside-execute' ? 'private prose' : 'Run write_to_file?',
      kind: scenario === 'outside-execute' ? 'execute' : 'edit',
      status: scenario === 'outside-permission-completed' ? 'completed' : 'pending',
      rawInput:
        scenario === 'outside-execute'
          ? { arguments: JSON.stringify({ task_status: 'done' }) }
          : { TargetFile: path, CodeContent: '# Tasks\n' },
      locations: [{ path }],
    };
    // Here the path first appears in the permission request.
    update({
      sessionUpdate: 'tool_call',
      ...tool,
      ...(scenario === 'outside-permission-completed' ? { locations: undefined } : {}),
    });
    const allow = { optionId: 'once', name: 'Once', kind: 'allow_once' };
    const deny = { optionId: 'deny', name: 'Deny', kind: 'reject_once' };
    emit({
      jsonrpc: '2.0',
      id: 'permission-brain',
      method: 'session/request_permission',
      params: {
        sessionId: 'fixture-session',
        toolCall: tool,
        options:
          scenario === 'outside-no-reject'
            ? [allow]
            : scenario === 'outside-two-rejects'
              ? [allow, deny, { optionId: 'deny-too', name: 'Deny too', kind: 'reject_once' }]
              : [allow, deny],
      },
    });
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        assert.deepEqual(message.params.clientCapabilities, {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        });
        if (scenario === 'bad-frame') {
          process.stdout.write(Buffer.from([255, 10]));
          return;
        }
        result(message.id, {
          protocolVersion: scenario === 'bad-version' || scenario === 'earned-protocol-2' ? 2 : 1,
          agentInfo: {
            name: 'fixture',
            version: !earned
              ? '1.4.0'
              : scenario === 'earned-version-mismatch'
                ? '1.5.4'
                : scenario === 'earned-1.6.4'
                  ? '1.6.4'
                  : '1.5.5',
          },
          agentCapabilities: { sessionCapabilities: scenario === 'no-close' ? {} : { close: {} } },
          authMethods:
            scenario === 'no-sign-in' ? [] : [{ id: 'oauth-personal', name: 'Personal' }],
        });
      } else if (message.method === 'authenticate') {
        assert.equal(message.params.methodId, 'oauth-personal');
        // The person closed the browser sign-in.
        if (scenario === 'sign-in-cancelled' || scenario === 'earned-sign-in-cancelled')
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Sign-in cancelled' } })}\n`,
          );
        else result(message.id, {});
      } else if (message.method === 'session/new') {
        cwd = message.params.cwd;
        assert(Array.isArray(message.params.mcpServers));
        // Task sessions switch off broad file tools. Fresh tasks do not need an MCP server.
        if (message.params._meta)
          assert.equal(
            message.params.mcpServers.length,
            fresh || scenario === 'fresh-no-mcp' ? 0 : 1,
          );
        suppliedSnapshot =
          message.params._meta?.antigravity?.disabledTools?.includes('view_file') === true;
        if (message.params._meta)
          assert.deepEqual(message.params._meta, {
            antigravity: {
              ...(suppliedSnapshot ? { enabledTools: ['edit_file', 'finish'] } : {}),
              disabledTools: [
                'create_file',
                'invoke_subagent',
                'task_context',
                ...(suppliedSnapshot
                  ? [
                      'view_file',
                      'list_directory',
                      'search_directory',
                      'find_file',
                      'run_command',
                      'search_web',
                    ]
                  : []),
              ],
            },
          });
        else assert.equal(message.params.mcpServers.length, 0);
        for (const server of message.params.mcpServers) {
          assert.deepEqual(server.env, []);
          assert(!Object.hasOwn(server, 'cwd'));
        }
        if (scenario === 'earned-sign-in')
          emit({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Sign in' } });
        else if (scenario === 'earned-session-error')
          emit({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Offline' } });
        else if (scenario === 'session-update') {
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fixture-session', configOptions: config } })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } })}\n`,
          );
        } else if (scenario === 'late-config') {
          // The reply carries no options. They follow in an update a moment later, the one place
          // the peer waits on a clock.
          result(message.id, { sessionId: 'fixture-session', configOptions: [] });
          setTimeout(
            () =>
              process.stdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'config_option_update', configOptions: config } } })}\n`,
              ),
            300,
          );
        } else result(message.id, { sessionId: 'fixture-session', configOptions: config });
      } else if (message.method === 'session/set_config_option') {
        const option = config.find((v) => v.id === message.params.configId);
        assert(option);
        assert(option.options.some((v) => v.value === message.params.value));
        option.currentValue =
          scenario === 'bad-ack' && option.id === 'model-slot'
            ? 'fixture-other'
            : scenario === 'earned-mode-ack' && option.id === 'mode'
              ? 'accept_edits'
              : message.params.value;
        if (
          (scenario === 'corrected-model-ack' && option.id === 'model-slot') ||
          (scenario === 'corrected-mode-ack' && option.id === 'mode-slot')
        ) {
          const bad = structuredClone(config);
          const changed = bad.find((v) => v.id === option.id);
          assert(changed);
          changed.currentValue = option.id === 'model-slot' ? 'fixture-other' : 'fixture-open';
          const ack = { jsonrpc: '2.0', id: message.id, result: { configOptions: bad } };
          const corrected = {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'fixture-session',
              update: { sessionUpdate: 'config_option_update', configOptions: config },
            },
          };
          process.stdout.write(`${JSON.stringify(ack)}\n${JSON.stringify(corrected)}\n`);
        } else if (
          (scenario === 'model-ack-drift' && option.id === 'model-slot') ||
          (scenario === 'mode-ack-drift' && option.id === 'mode-slot')
        ) {
          const ack = {
            jsonrpc: '2.0',
            id: message.id,
            result: { configOptions: structuredClone(config) },
          };
          config[0].currentValue = 'fixture-other';
          const drift = {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'fixture-session',
              update: { sessionUpdate: 'config_option_update', configOptions: config },
            },
          };
          process.stdout.write(`${JSON.stringify(ack)}\n${JSON.stringify(drift)}\n`);
        } else
          result(message.id, {
            configOptions:
              scenario === 'lost-mode-ack' && option.id === 'model-slot'
                ? config.filter((v) => v.id !== 'mode-slot')
                : config,
          });
      } else if (message.method === 'session/prompt') {
        assert(!submitted);
        const prompt = message.params.prompt[0].text;
        assert(Buffer.byteLength(prompt, 'utf8') <= 65536);
        if (scenario.startsWith('hunk')) assert(suppliedSnapshot);
        if (suppliedSnapshot)
          assert(prompt.endsWith(JSON.stringify(readFileSync(join(cwd, 'net.mjs'), 'utf8'))));
        submitted = true;
        promptId = message.id;
        assert.equal(config.find((v) => v.id === 'mode-slot')?.currentValue, 'fixture-review');
        update({
          sessionUpdate: 'usage_update',
          used: 12,
          size: 1024,
          cost: { amount: 1, currency: 'USD' },
        });
        update({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'private thought fixture' },
        });
        if (
          [
            'hunk-brain-write',
            'outside-permission-completed',
            'outside-no-reject',
            'outside-two-rejects',
            'outside-execute',
          ].includes(scenario)
        ) {
          requestBrainWrite();
        } else if (scenario.startsWith('hunk')) {
          requestHunk();
        } else if (scenario === 'drift') {
          config[0].currentValue = 'fixture-other';
          update({ sessionUpdate: 'config_option_update', configOptions: config });
        } else if (
          [
            'permission',
            'permanent',
            'ambiguous',
            'changed-action',
            'bad-action',
            'large-action',
            'permission-outside-completed',
            'cancel-permission',
            'pending-end',
          ].includes(scenario)
        ) {
          const rawInput = {
            path: join(cwd, 'net.mjs'),
            oldText: 'export const total = 0;\n',
            newText: scenario === 'large-action' ? 'x'.repeat(4096) : 'export const total = 1;\n',
            ...(scenario === 'bad-action' ? { command: 'hidden effect' } : {}),
          };
          const toolCall = {
            toolCallId: 'fixture-tool',
            name: 'fixture-replace',
            kind: 'edit',
            status: 'pending',
            rawInput,
          };
          if (scenario !== 'permission-outside-completed')
            update({ sessionUpdate: 'tool_call', ...toolCall });
          emit({
            jsonrpc: '2.0',
            id: 'permission-1',
            method: 'session/request_permission',
            params: {
              sessionId: 'fixture-session',
              toolCall:
                scenario === 'permission-outside-completed'
                  ? toolCall
                  : { toolCallId: 'fixture-tool' },
              options: [
                {
                  optionId: 'once',
                  name: 'Once',
                  kind: scenario === 'permanent' ? 'allow_always' : 'allow_once',
                },
                ...(scenario === 'ambiguous'
                  ? [{ optionId: 'other', name: 'Other', kind: 'allow_once' }]
                  : []),
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
              ],
            },
          });
          if (scenario === 'changed-action')
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'fixture-tool',
              rawInput: { ...rawInput, newText: 'changed' },
            });
          if (scenario === 'pending-end') terminal('end_turn');
        } else if (['cancel', 'cancel-late', 'eof-cancel'].includes(scenario)) {
          update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'fixture-ready-to-cancel' },
          });
        } else if (scenario === 'usage-refusal') terminal('refusal');
        else if (scenario === 'activity-locations') {
          // Read-only tools report the scratch root and paths outside it.
          for (const [toolCallId, kind, path] of [
            ['fixture-search', 'search', cwd],
            ['fixture-read', 'read', join(cwd, '..', 'outside.md')],
          ]) {
            update({
              sessionUpdate: 'tool_call',
              toolCallId,
              title: kind,
              kind,
              status: 'in_progress',
              locations: [{ path }],
            });
            update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
          }
          terminal('end_turn');
        } else if (scenario === 'outside-edit') {
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 'fixture-outside-delete',
            title: 'delete',
            kind: 'delete',
            status: 'completed',
            locations: [{ path: join(cwd, '..', 'outside.md') }],
          });
          terminal('end_turn');
        } else if (
          [
            'outside-completed',
            'outside-kind-flip',
            'outside-reverse-flip',
            'outside-open-flip',
          ].includes(scenario)
        ) {
          // The edit is never offered for permission and its next update does not name the
          // path again. The variants change the kind between the two updates, in either
          // direction. The reverse case reports completion before the edit kind, then
          // changes the status. One other case leaves the tool open at the end of the turn.
          const kindChanges: Record<
            | 'outside-completed'
            | 'outside-kind-flip'
            | 'outside-reverse-flip'
            | 'outside-open-flip',
            readonly [string, string | undefined]
          > = {
            'outside-completed': ['edit', undefined],
            'outside-kind-flip': ['edit', 'other'],
            'outside-reverse-flip': ['other', 'edit'],
            'outside-open-flip': ['edit', 'other'],
          };
          const [announced, reported] = kindChanges[scenario as keyof typeof kindChanges];
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 'fixture-outside-edit',
            title: 'edit',
            kind: announced,
            status: scenario === 'outside-reverse-flip' ? 'completed' : 'in_progress',
            locations: [{ path: join(cwd, '..', 'outside.md') }],
          });
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'fixture-outside-edit',
            ...(scenario === 'outside-open-flip'
              ? {}
              : { status: scenario === 'outside-reverse-flip' ? 'failed' : 'completed' }),
            ...(reported ? { kind: reported } : {}),
          });
          terminal('end_turn');
        } else if (scenario === 'open-tools' || scenario === 'open-edits') {
          // Tools that stay open across the turn end.
          for (const kind of scenario === 'open-tools'
            ? ['read', 'search', 'execute']
            : ['edit', 'delete', 'move'])
            update({
              sessionUpdate: 'tool_call',
              toolCallId: `fixture-open-${kind}`,
              title: kind,
              kind,
              status: 'in_progress',
            });
          terminal('end_turn');
        } else {
          writeFileSync(join(cwd, 'net.mjs'), 'export const total = 1;\n');
          if (scenario === 'descendant') {
            // Keep the parent alive to reap its owned child before the group disappears.
            const child = spawn(
              process.execPath,
              [
                '-e',
                'const {MessageChannel}=require("node:worker_threads");const p=new MessageChannel();p.port1.on("message",()=>{});process.on("SIGTERM",()=>{});process.send("ready");',
              ],
              { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] },
            );
            process.on('SIGTERM', () => {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            });
            child.once('close', () => {
              input.close();
              process.stdin.destroy();
            });
            child.once('message', (message) => {
              assert.equal(message, 'ready');
              terminal('end_turn');
            });
          } else {
            terminal('end_turn');
            if (scenario === 'duplicate') terminal('end_turn');
          }
        }
      } else if (message.method === 'session/cancel') {
        if (scenario === 'eof-cancel') {
          process.stdin.destroy();
          input.close();
          return;
        }
        if (scenario === 'cancel-late')
          update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'late inert output' },
          });
        terminal('cancelled');
      } else if (message.method === 'session/close') {
        // Close follows the terminal response, so these messages trail the finished turn.
        if (scenario === 'after-terminal') {
          update({ sessionUpdate: 'usage_update', used: 24, size: 1024 });
          emit({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: 'private-close-failure' },
          });
          return;
        }
        if (scenario === 'late-message')
          update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'private-late-text' },
          });
        if (scenario === 'late-permission')
          emit({
            jsonrpc: '2.0',
            id: 'permission-late',
            method: 'session/request_permission',
            params: {
              sessionId: 'fixture-session',
              toolCall: { toolCallId: 'fixture-late' },
              options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
            },
          });
        result(message.id, {});
      } else if (message.id === 'permission-late')
        assert.equal(message.result?.outcome?.outcome, 'cancelled');
      else if (message.id === 'permission-brain') {
        if (['outside-no-reject', 'outside-two-rejects', 'outside-execute'].includes(scenario))
          // Without exactly one reject option, or from a tool that is no edit, the turn cancels.
          assert.equal(message.result?.outcome?.outcome, 'cancelled');
        else {
          // The reply must pick the reject option.
          assert.deepEqual(message.result, { outcome: { outcome: 'selected', optionId: 'deny' } });
          if (scenario === 'outside-permission-completed') {
            // The completed request remains decisive after a later failed update under
            // another kind.
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'fixture-brain-write',
              status: 'failed',
              kind: 'other',
            });
            terminal('end_turn');
          } else {
            // The tool fails and the turn goes on.
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'fixture-brain-write',
              status: 'failed',
              rawOutput: 'Rejected by user',
            });
            requestHunk();
          }
        }
      } else if (message.id === 'permission-1' || message.id === 'permission-2') {
        if (message.result?.outcome?.outcome === 'selected') {
          assert.equal(message.result.outcome.optionId, 'once');
          writeFileSync(
            join(cwd, 'net.mjs'),
            `export const total = ${scenario === 'hunk-after-mismatch' ? 2 : hunkStep || 1};\n`,
          );
          // The approved edit can stay open and report a different kind.
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: hunkStep ? `fixture-hunk-${hunkStep}` : 'fixture-tool',
            ...(scenario === 'permission-outside-completed'
              ? {
                  status: 'completed',
                  kind: 'other',
                  locations: [{ path: join(cwd, '..', 'outside.md') }],
                }
              : scenario === 'hunk-open'
                ? { status: 'in_progress', kind: 'other' }
                : { status: 'completed' }),
          });
          if (hunkStep === 1 && ['hunk-sequential', 'hunk-drift'].includes(scenario)) {
            if (scenario === 'hunk-drift')
              writeFileSync(join(cwd, 'net.mjs'), 'private change 1\n');
            requestHunk();
          } else terminal('end_turn');
        } else assert.equal(message.result?.outcome?.outcome, 'cancelled');
      } else throw Error('Unsupported fixture request.');
    } catch {
      process.exitCode = 2;
      process.stdin.destroy();
      input.close();
    }
  });
  input.once('close', () => process.stdin.destroy());
}

export const acpChatPeerCases = [
  'chat-stream',
  'chat-lost',
  'chat-permission',
  'chat-permission-execute',
  'chat-permission-outside',
  // The calls in FIXTURE_CALLS, one after the other, in the shapes a live client sent. It asks before
  // each and ends its reply at a no. The next prompt goes on with the next one.
  'chat-tool-ask',
  // The build of `earned-1.6.4` above takes a turn and answers at once. It opens no rules.
  'chat-earned',
  'chat-cancel',
  'chat-quota',
  'chat-error',
  'chat-refusal',
  'chat-model-missing',
  'chat-max-tokens',
  'chat-unknown',
  'chat-attach',
  // Turns an agent that earned its review mode must not get away with.
  'chat-gate-mode',
  'chat-gate-drift',
  'chat-gate-fs',
  'chat-gate-terminal',
  'chat-gate-subagent',
  'chat-gate-denied',
  'chat-gate-always-only',
  'xai-turn',
  'xai-api-only',
  'xai-permission',
  'xai-fs',
  'xai-cancel',
  'xai-auth',
  'xai-quota',
  'xai-rate',
] as const;
export type AcpChatPeerCase = (typeof acpChatPeerCases)[number];

/**
 * A scripted agent for the chat adapter. It advertises session loading, keeps one session id
 * and plays one script per prompt. Each transition follows a received message, and the peer
 * uses no clock or network. The writer peer above is untouched.
 */
export function runAcpChatPeer(scenario: AcpChatPeerCase) {
  assert(acpChatPeerCases.includes(scenario));
  const xai = scenario.startsWith('xai-');
  if (scenario === 'xai-auth') process.stderr.write('authentication failed\n');
  if (scenario === 'xai-quota') process.stderr.write('quota exceeded\n');
  if (scenario === 'xai-rate') process.stderr.write('rate limit exceeded\n');
  const session = 'chat-session-1';
  let cwd = '',
    promptId: string | number | undefined,
    answered = false;
  const emit = (value: object) => {
    const line = `${JSON.stringify(value)}\n`;
    process.stdout.write(line.slice(0, 11));
    process.stdout.write(line.slice(11));
  };
  const result = (id: string | number, value: unknown) =>
    emit({ jsonrpc: '2.0', id, result: value });
  const update = (value: object) =>
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: session, update: value },
    });
  const chunk = (kind: string, text: string) =>
    update({ sessionUpdate: kind, content: { type: 'text', text } });
  const terminal = (stopReason: string) => {
    assert(promptId !== undefined);
    answered = true;
    result(promptId, { stopReason });
  };
  const earned = scenario === 'chat-earned';
  const config = [
    {
      id: earned ? 'model' : 'model-slot',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'fixture-model',
      options: [
        { value: 'fixture-model', name: 'Model' },
        { value: 'fixture-other', name: 'Other' },
        ...(earned ? [{ value: 'm-one', name: 'One' }] : []),
      ],
    },
    {
      id: earned ? 'mode' : 'mode-slot',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'fixture-open',
      options: [
        { value: 'fixture-review', name: 'Review' },
        { value: 'fixture-open', name: 'Open' },
        ...(earned ? [{ value: 'default', name: 'Ask' }] : []),
      ],
    },
  ];
  const calls: { unasked?: true; [field: string]: unknown }[] = JSON.parse(
    process.env.FIXTURE_CALLS ?? '[]',
  );
  let called = 0;
  function nextCall() {
    const next = calls[called++];
    if (!next) {
      chunk('agent_message_chunk', 'Done.');
      return terminal('end_turn');
    }
    const { unasked, ...fields } = next;
    const call = { toolCallId: `tool-${called}`, title: `Run ${fields.name}`, ...fields };
    update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
    if (unasked) {
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: call.toolCallId,
        status: 'completed',
      });
      return nextCall();
    }
    emit({
      jsonrpc: '2.0',
      id: `perm-${called}`,
      method: 'session/request_permission',
      params: {
        sessionId: session,
        toolCall: { sessionUpdate: 'tool_call', ...call, status: 'pending' },
        options: [
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  }
  function script() {
    const file = join(cwd, 'net.mjs');
    if (earned) terminal('end_turn');
    else if (scenario === 'chat-stream') {
      update({ sessionUpdate: 'usage_update', used: 12, size: 1024 });
      chunk('agent_thought_chunk', 'Looking at ');
      chunk('agent_thought_chunk', 'the files.');
      chunk('agent_message_chunk', 'I will read ');
      chunk('agent_message_chunk', 'the file first.');
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'read-1',
        title: 'Read net.mjs',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'net.mjs' },
        locations: [{ path: file }],
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'export const total = 0;' } }],
      });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'edit-1',
        title: 'Edit net.mjs',
        kind: 'edit',
        status: 'pending',
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'edit-1',
        status: 'completed',
        locations: [{ path: file }],
        content: [
          {
            type: 'diff',
            path: file,
            oldText: 'export const total = 0;\n',
            newText: 'export const total = 1;\nexport const label = "a";\n',
          },
        ],
      });
      chunk('agent_message_chunk', 'Changed it.');
      terminal('end_turn');
    } else if (
      scenario.startsWith('chat-permission') ||
      scenario === 'chat-gate-denied' ||
      scenario === 'chat-gate-always-only'
    ) {
      const execute = scenario === 'chat-permission-execute';
      chunk('agent_message_chunk', 'Asking first.');
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: execute ? 'Run ls?' : 'Run replace_file_content?',
        kind: execute ? 'execute' : 'edit',
        status: 'pending',
        rawInput: execute ? { command: 'ls' } : { TargetFile: file },
        // The outside case is one edit that touches a file in the scratch copy and one beside it.
        locations:
          scenario === 'chat-permission-outside'
            ? [{ path: file }, { path: join(cwd, '..', 'outside.md') }]
            : [{ path: file }],
      });
      emit({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: session,
          toolCall: { toolCallId: 'tool-1' },
          // The always-only case offers no allow-once, so a policy answer can only pick always.
          options: [
            ...(scenario === 'chat-gate-always-only'
              ? []
              : [{ optionId: 'once', name: 'Once', kind: 'allow_once' }]),
            { optionId: 'always', name: 'Always', kind: 'allow_always' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    } else if (scenario === 'chat-tool-ask') nextCall();
    else if (scenario === 'chat-gate-drift') {
      const mode = config.find((v) => v.id === 'mode-slot');
      assert(mode);
      mode.currentValue = 'fixture-open';
      update({ sessionUpdate: 'config_option_update', configOptions: config });
      chunk('agent_message_chunk', 'Mode changed.');
      terminal('end_turn');
    } else if (scenario === 'chat-gate-fs' || scenario === 'chat-gate-terminal')
      emit({
        jsonrpc: '2.0',
        id: 'service-1',
        method: scenario === 'chat-gate-fs' ? 'fs/read_text_file' : 'terminal/create',
        params:
          scenario === 'chat-gate-fs'
            ? { sessionId: session, path: file }
            : { sessionId: session, command: 'ls' },
      });
    else if (scenario === 'chat-gate-subagent') {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-1',
        title: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
      });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', status: 'completed' });
      terminal('end_turn');
    } else if (scenario === 'chat-cancel') chunk('agent_message_chunk', 'working');
    else if (scenario === 'chat-quota')
      emit({
        jsonrpc: '2.0',
        id: promptId,
        error: {
          code: -32603,
          message:
            "Quota exceeded for quota metric 'requests'. Your quota will reset after 2h30m0s.",
        },
      });
    else if (scenario === 'chat-error')
      emit({
        jsonrpc: '2.0',
        id: promptId,
        error: { code: -32603, message: 'Internal error: boom' },
      });
    else if (scenario === 'chat-model-missing')
      emit({ jsonrpc: '2.0', id: promptId, error: { code: -32603, message: 'Model not found' } });
    else if (scenario === 'chat-refusal') terminal('refusal');
    else if (scenario === 'chat-max-tokens') {
      chunk('agent_message_chunk', 'cut off');
      terminal('max_tokens');
    } else if (scenario === 'xai-turn') {
      chunk('agent_thought_chunk', 'Looking.');
      chunk('agent_message_chunk', 'Done.');
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'edit-1',
        title: 'Edit net.mjs',
        kind: 'edit',
        status: 'pending',
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'edit-1',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: join(cwd, 'net.mjs'),
            oldText: 'a\n',
            newText: 'b\n',
          },
        ],
      });
      terminal('end_turn');
    } else if (scenario === 'xai-permission') {
      emit({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: session,
          toolCall: { toolCallId: 'tool-1', title: 'Edit net.mjs', kind: 'edit' },
          options: [
            { optionId: 'once', name: 'Once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    } else if (scenario === 'xai-cancel') chunk('agent_message_chunk', 'working');
    else if (scenario === 'xai-quota' || scenario === 'xai-rate')
      emit({
        jsonrpc: '2.0',
        id: promptId,
        error: {
          code: -32603,
          message: scenario === 'xai-quota' ? 'quota exceeded' : 'rate limit exceeded',
        },
      });
    else if (scenario === 'chat-unknown') {
      update({ sessionUpdate: 'fancy_new_update', detail: 1 });
      emit({ jsonrpc: '2.0', method: '$/progress', params: { value: 1 } });
      update({ sessionUpdate: 'fancy_new_update', detail: 2 });
      chunk('agent_message_chunk', 'still here');
      terminal('end_turn');
    } else terminal('end_turn');
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        assert.deepEqual(message.params.clientCapabilities, {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        });
        result(message.id, {
          protocolVersion: 1,
          agentInfo: { name: 'fixture', version: '1.4.0' },
          agentCapabilities: {
            loadSession: true,
            // The attach case takes every block the protocol defines. The others declare none.
            ...(scenario === 'chat-attach'
              ? { promptCapabilities: { image: true, audio: true, embeddedContext: true } }
              : {}),
          },
          authMethods: xai
            ? scenario === 'xai-api-only'
              ? [{ id: 'xai.api_key', name: 'API key' }]
              : [
                  { id: 'cached_token', name: 'Cached token' },
                  { id: 'xai.api_key', name: 'API key' },
                ]
            : [{ id: 'oauth-personal', name: 'Personal' }],
        });
      } else if (xai && message.method === 'authenticate') {
        assert.equal(message.params.methodId, 'cached_token');
        if (scenario === 'xai-auth')
          emit({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'authentication failed' },
          });
        else result(message.id, {});
      } else if (message.method === 'session/new') {
        cwd = message.params.cwd;
        if (xai || earned || scenario === 'chat-tool-ask')
          assert(Array.isArray(message.params.mcpServers));
        else assert.deepEqual(message.params.mcpServers, []);
        // The new-session reply and a trailing update share one write, as the writer peer does.
        const xaiResult = {
          sessionId: session,
          modes: { availableModes: [], currentModeId: '' },
          models: { availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7' }] },
        };
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: xai ? xaiResult : { sessionId: session, configOptions: config } })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session, update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } })}\n`,
        );
        if (scenario === 'xai-fs')
          emit({
            jsonrpc: '2.0',
            id: 'service-1',
            method: 'fs/read_text_file',
            params: { sessionId: session, path: join(cwd, 'net.mjs') },
          });
      } else if (xai && message.method === 'session/set_model') {
        result(message.id, {});
      } else if (message.method === 'session/load') {
        cwd = message.params.cwd;
        if (scenario === 'chat-lost' || message.params.sessionId !== session)
          emit({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32602, message: 'Session not found' },
          });
        else {
          // The old conversation comes back as updates before the reply.
          chunk('user_message_chunk', 'old question');
          chunk('agent_message_chunk', 'old answer');
          result(message.id, null);
        }
      } else if (message.method === 'session/set_config_option') {
        const option = config.find((v) => v.id === message.params.configId);
        assert(option);
        // This case plays a client that rejects an ID outside its list.
        if (
          scenario === 'chat-model-missing' &&
          !option.options.some((v) => v.value === message.params.value)
        )
          emit({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32602, message: 'Invalid params' },
          });
        else {
          assert(option.options.some((v) => v.value === message.params.value));
          option.currentValue = message.params.value;
          // This case acknowledges the mode with a list that leaves the mode out.
          result(message.id, {
            configOptions:
              scenario === 'chat-gate-mode' && option.id === 'mode-slot'
                ? config.filter((v) => v.id !== 'mode-slot')
                : config,
          });
        }
      } else if (message.method === 'session/prompt') {
        assert.equal(message.params.sessionId, session);
        promptId = message.id;
        script();
      } else if (message.method === 'session/cancel') {
        // A cancel can trail a prompt that a declined permission already ended.
        if (!answered) terminal('cancelled');
      } else if (message.id === 'service-1') {
        if (!answered) terminal('end_turn');
      } else if (scenario === 'chat-tool-ask' && message.id === `perm-${called}`) {
        const yes = message.result?.outcome?.optionId === 'allow';
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: `tool-${called}`,
          status: yes ? 'completed' : 'failed',
        });
        if (yes) nextCall();
        else terminal('end_turn');
      } else if (message.id === 'perm-1') {
        const outcome = message.result?.outcome;
        chunk('agent_message_chunk', ` outcome=${JSON.stringify(outcome)}`);
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-1',
          status:
            outcome?.outcome === 'selected' && outcome.optionId !== 'deny' ? 'completed' : 'failed',
        });
        // After the first answer, these cases make a second edit without asking.
        if (scenario === 'chat-gate-denied' || scenario === 'chat-gate-always-only')
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 'edit-2',
            title: 'Edit net.mjs',
            kind: 'edit',
            status: 'completed',
            locations: [{ path: join(cwd, 'net.mjs') }],
          });
        terminal(outcome?.outcome === 'cancelled' ? 'cancelled' : 'end_turn');
      } else throw Error('Unsupported fixture request.');
    } catch {
      process.exitCode = 2;
      process.stdin.destroy();
      input.close();
    }
  });
  input.once('close', () => process.stdin.destroy());
}
