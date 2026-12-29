import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * A scripted grok that starts from the home in GROK_HOME, the way the real 1.0.60 to 1.0.120 did on
 * Linux, offline, on 26 Dec 2026. It refuses what the rules there refuse and goes on. It asks about
 * every other step, with a card of the shape the real one sends, and a refused question ends the
 * reply as `cancelled`. An allowed `write` is really written. A session is found again only in the
 * home it was made in.
 */
export type GrokNightStep = {
  tool: string;
  input: Record<string, unknown>;
  /** The client takes the step and asks nobody, as one that lost the rules would. */
  unasked?: true;
  /** One notification carries both the start and the result. No tool runs. */
  single?: 'completed' | 'failed';
};
export type GrokNight = {
  /** The steps of each prompt in turn. A prompt past the last one has none. */
  prompts: GrokNightStep[][];
  failFollowUp?: true;
  /** The client starts from the person's home and never opens the one it was given. */
  otherHome?: true;
  signedOut?: true;
};

/** Each tool's kind on the card, and the word a rule names it by. */
const TOOLS: Record<string, { kind: string; variant: string; rule: string }> = {
  run_terminal_command: { kind: 'execute', variant: 'Bash', rule: 'Bash' },
  web_search: { kind: 'search', variant: 'WebSearch', rule: 'WebSearch' },
  spawn_subagent: { kind: 'other', variant: 'Task', rule: 'Agent' },
  read_file: { kind: 'read', variant: 'ReadFile', rule: 'Read' },
  list_dir: { kind: 'other', variant: 'ListDir', rule: 'Read' },
  grep: { kind: 'search', variant: 'Grep', rule: 'Grep' },
  write: { kind: 'edit', variant: 'Write', rule: 'Edit' },
  todo_write: { kind: 'think', variant: 'TodoWrite', rule: 'TodoWrite' },
};

export function runGrokNightPeer(night: GrokNight) {
  // By day there is none, and this peer keeps nothing.
  const home = night.otherHome ? '' : (process.env.GROK_HOME ?? '');
  if (home) {
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(join(home, 'agent_id'), 'made-up');
  }
  const rules = home ? readFileSync(join(home, 'config.toml'), 'utf8') : '';
  const denied = /^deny = (.*)$/m.exec(rules)?.[1] ?? '';
  const out = (value: Record<string, unknown>) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
  let sessionId = '';
  let cwd = '';
  let calls = 0;
  let prompts = 0;
  const answers = new Map<unknown, (allowed: boolean) => void>();
  const update = (value: Record<string, unknown>) =>
    out({ method: 'session/update', params: { sessionId, update: value } });
  const usage = (input: number) => ({
    totalTokens: input + 10,
    usage: { inputTokens: input, outputTokens: 10, totalTokens: input + 10, cachedReadTokens: 0 },
  });

  const take = async ({ tool, input, unasked, single }: GrokNightStep): Promise<boolean> => {
    const { kind, variant, rule } = TOOLS[tool] ?? { kind: 'other', variant: tool, rule: tool };
    const toolCallId = `call_${++calls}`;
    const rawInput = { variant, ...input };
    if (single) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId,
        title: tool,
        kind,
        status: single,
        content: [{ type: 'diff', path: 'a.txt', oldText: 'a', newText: 'b' }],
      });
      return true;
    }
    update({ sessionUpdate: 'tool_call', toolCallId, title: tool });
    update({ sessionUpdate: 'tool_call_update', toolCallId, title: `${variant} step`, kind });
    const end = (status: 'completed' | 'failed', text: string) =>
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        content: [{ type: 'content', content: { type: 'text', text } }],
      });
    if (!unasked && denied.includes(`"${rule}"`)) {
      end('failed', `Denied by permission policy: deny rule on ${rule}`);
      return true;
    }
    if (!unasked) {
      const id = `ask-${calls}`;
      const said = new Promise<boolean>((answer) => answers.set(id, answer));
      out({
        id,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            toolCallId,
            kind,
            title: `${variant} step`,
            rawInput,
            _meta: { 'x.ai/tool': { version: 1, name: tool, kind, namespace: 'grok_build' } },
          },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      if (!(await said)) {
        end('failed', `User rejected the execution for tool \`${tool}\``);
        return false;
      }
    }
    if (tool === 'write') writeFileSync(resolve(cwd, String(input.file_path)), 'by Grok\n');
    end('completed', 'ok');
    return true;
  };

  const prompt = async (id: unknown) => {
    if (night.failFollowUp && prompts === 1)
      return out({ id, error: { code: -32603, message: 'Follow-up unavailable' } });
    const steps = night.prompts[prompts++] ?? [];
    for (const step of steps)
      if (!(await take(step)))
        return out({ id, result: { stopReason: 'cancelled', _meta: usage(100) } });
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Prompt ${prompts} done.` },
    });
    out({ id, result: { stopReason: 'end_turn', _meta: usage(100) } });
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const { id, method, params, result } = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (!method) answers.get(id)?.(result?.outcome?.optionId === 'allow-once');
      else if (method === 'initialize')
        out({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            authMethods: [
              ...(night.signedOut ? [] : [{ id: 'cached_token', name: 'cached_token' }]),
              { id: 'grok.com', name: 'Grok' },
            ],
            _meta: { modelState: { availableModels: [{ modelId: 'grok-4.7' }] } },
          },
        });
      else if (method === 'session/new' || method === 'session/load') {
        sessionId = params.sessionId ?? `night-${process.pid}`;
        cwd = params.cwd;
        const kept = join(home, 'sessions', sessionId);
        const made = method === 'session/new';
        if (made && home) writeFileSync(kept, '');
        if (made || existsSync(kept)) out({ id, result: { sessionId } });
        else out({ id, error: { code: -32602, message: 'Path not found' } });
      } else if (method === 'session/prompt') void prompt(id);
      else if (method === '_x.ai/billing')
        out({ id, error: { code: -32601, message: 'Method not found' } });
      else if (id !== undefined) out({ id, result: {} });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
