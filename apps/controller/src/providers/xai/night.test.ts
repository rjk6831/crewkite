import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type AgentEvent, AgentEventSchema } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type {
  GrokNight,
  GrokNightStep,
} from '../../../../../packages/testkit/src/providers/grok-night-peer.ts';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import { GO_ON } from '../../chat/away.ts';
import { spawnCheckChild } from '../../host/check-ownership.ts';
import { groupAbsent } from '../../host/worker.ts';
import type { AcpSpawn } from '../google/acp/client.ts';
import type { XaiMeteredTurn } from './billing.ts';
import { xaiChatAdapter } from './chat.ts';
import { heldGrok, nightHome, nightStep } from './night-rules.ts';

// Grok while the person is away: the home its client starts from, what gets a yes, and what ends
// the turn.

type Frame = { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown };
type Launch = { args: readonly string[]; env: NodeJS.ProcessEnv; rules: string };

const HOME = userInfo().homedir;
const read = (path: string): GrokNightStep => ({ tool: 'read_file', input: { target_file: path } });
const write = (path: string): GrokNightStep => ({ tool: 'write', input: { file_path: path } });
const command: GrokNightStep = { tool: 'run_terminal_command', input: { command: 'node --test' } };

function rig() {
  mkdirSync(resolve('internal'), { recursive: true });
  const home = realpathSync(mkdtempSync(resolve('internal/xai-night-')));
  const scratch = join(home, 'chat', 'tsk_1', 'demo');
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  writeFileSync(join(scratch, 'a.txt'), 'a');
  const kept = join(home, 'chat', 'tsk_1', 'grok_night');
  return { home, scratch, kept, dispose: () => rmSync(home, { recursive: true, force: true }) };
}
type Rig = ReturnType<typeof rig>;

let turns = 0;
async function turn(
  { home, scratch }: Rig,
  night: GrokNight,
  patch: Partial<ChatTurnRequest> = {},
  version = '1.0.60',
) {
  const executable = join(home, programName('grok'));
  const script = fileURLToPath(
    new URL('../../../../../packages/testkit/src/providers/grok-night-peer.ts', import.meta.url),
  );
  writeProgram(
    executable,
    `#!${process.execPath}\nimport {runGrokNightPeer} from ${JSON.stringify(pathToFileURL(script).href)};runGrokNightPeer(${JSON.stringify(night)});\n`,
  );
  const work = join(home, 'chat', 'tsk_1', 'turns', `trn_${++turns}`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const frames: Frame[] = [];
  const events: AgentEvent[] = [];
  const metered: XaiMeteredTurn[] = [];
  let launch: Launch | null = null;
  let broke = 0;
  const spawn: AcpSpawn = (program, args, options) => {
    const env = options.env ?? {};
    const rules = env.GROK_HOME && readFileSync(join(env.GROK_HOME, 'config.toml'), 'utf8');
    launch = { args, env, rules: rules || '' };
    const child = spawnCheckChild(program, args, options);
    const send = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) frames.push(JSON.parse(line));
      return Reflect.apply(send, child.stdin, [chunk, ...rest]);
    }) as typeof child.stdin.write;
    return child;
  };
  const handle = xaiChatAdapter({
    resolve: () => ({
      executable,
      version,
      sha256: createHash('sha256').update(readFileSync(executable)).digest('hex'),
    }),
    spawn,
    models: () => ['grok-4.7'],
    onBroke: () => broke++,
    usage: { signInEpoch: () => 0, planWriter: () => null, metered: (one) => metered.push(one) },
  }).startTurn(
    {
      turnId: `trn_01ARZ3NDEKTSV4RRFFQ69G5${String(turns).padStart(3, '0')}`,
      taskId: 'tsk_1',
      role: 'assistant',
      selection: { family: 'xai', model: 'grok-4.7', effort: 'default' },
      prompt: 'Add a total.',
      systemContext: 'Scratch copy.',
      history: [],
      session: null,
      scratch: { directory: scratch, base: 'a'.repeat(40), projectName: 'demo' },
      work: { directory: work, home },
      permissionPolicy: 'allow-edits',
      nightRules: true,
      deadlineMs: 60_000,
      environment: { HOME, PATH: process.env.PATH },
      ...patch,
    },
    (event) => {
      const parsed = AgentEventSchema.parse(event);
      events.push(parsed);
      // The service answers what reaches it with a no, because nobody is here.
      if (parsed.type === 'permission.requested')
        setImmediate(() => handle.respondPermission(parsed.requestId, 'reject-once'));
    },
  );
  const result = await handle.result;
  assert(handle.groups.every(groupAbsent));
  const said = (id: string) =>
    (frames.find((frame) => frame.id === id)?.result as { outcome?: { optionId?: string } })
      ?.outcome?.optionId;
  return {
    result,
    launch: launch as Launch | null,
    broke,
    metered,
    events,
    work,
    said,
    asked: events.flatMap((event) => (event.type === 'permission.requested' ? [event] : [])),
    sent: (method: string) => frames.filter((frame) => frame.method === method),
    prompts: frames.flatMap(({ method, params }) =>
      method === 'session/prompt' && params ? (params.prompt as { text: string }[])[0].text : [],
    ),
  };
}

const night = async (work: (rig: Rig) => Promise<void>) => {
  const made = rig();
  try {
    await work(made);
  } finally {
    made.dispose();
  }
};

test('at night Grok starts from a home of CrewKite with its rules and the sign-in of the person', () =>
  night(async (made) => {
    const mcp = {
      servers: [
        { name: 'notes', command: 'notes', args: [], env: {}, policy: 'ask', readTools: [] },
      ],
      notes: [],
      secrets: [],
    } as unknown as ChatTurnRequest['mcp'];
    const run = await turn(made, { prompts: [] }, { mcp });
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert(run.launch);
    assert.equal(run.launch.env.GROK_HOME, made.kept);
    assert.equal(run.launch.env.GROK_AUTH_PATH, join(HOME, '.grok', 'auth.json'));
    assert.equal(run.launch.env.HOME, HOME);
    assert.equal(run.launch.env.GROK_FOLDER_TRUST, '1');
    assert.deepEqual(run.launch.args.slice(0, 4), [
      '--permission-mode',
      'default',
      'agent',
      '--no-leader',
    ]);
    for (const rule of [
      'deny = ["Bash", "WebFetch", "WebSearch", "Agent", "MCPTool"]',
      'ask = ["*"]',
      'backend_tools = false',
      'imported = true',
      'hooks = false',
    ])
      assert(run.launch.rules.includes(rule), rule);
    // No server of the person's starts, and a sign-in that opens the browser is never picked.
    assert.deepEqual(run.sent('session/new')[0]?.params?.mcpServers, []);
    assert.equal(run.sent('authenticate')[0]?.params?.methodId, 'cached_token');
  }));

test('at night a read in the copy needs nobody, and an allowed edit is made', () =>
  night(async (made) => {
    const run = await turn(made, {
      prompts: [
        [
          read('a.txt'),
          { tool: 'grep', input: { pattern: 'x', path: null } },
          { tool: 'list_dir', input: { target_directory: '.' } },
          { tool: 'todo_write', input: { todos: [] } },
          write('new.txt'),
        ],
      ],
    });
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert.equal(readFileSync(join(made.scratch, 'new.txt'), 'utf8'), 'by Grok\n');
    // Only the edit is a question of the thread, and its policy answered.
    assert.deepEqual(
      run.asked.map((ask) => ask.kind),
      ['edit'],
    );
    assert.equal(run.broke, 0);
    assert.equal(run.prompts.length, 1);
  }));

test('at night a refused question does not end the work', () =>
  night(async (made) => {
    const outside = join(made.home, 'other.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(made.home, join(made.scratch, 'up'));
    mkdirSync(join(made.scratch, '.claude'));
    symlinkSync('.claude', join(made.scratch, 'notes'));
    const steps = [
      [command, read(outside), write('late.txt')],
      [read('up/other.txt')],
      [read(' a.txt')],
      [write('.claude/settings.json')],
      [write('notes/settings.json')],
    ];
    const run = await turn(made, { prompts: steps }, { permissionGrants: ['read', 'command'] });
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert.equal(run.result.assistantText, 'Prompt 6 done.');
    // The client refused the command itself, so it never became a question.
    assert.deepEqual(
      run.asked.map((ask) => ask.kind),
      ['read', 'read', 'read', 'edit', 'edit'],
    );
    assert.equal(run.said('ask-2'), 'reject-once');
    assert.deepEqual(run.prompts.slice(1), Array(5).fill(GO_ON));
    for (const path of ['late.txt', '.claude/settings.json'])
      assert.equal(existsSync(join(made.scratch, path)), false, path);
    // Each prompt counts toward the turn, which is metered once.
    assert.equal(run.metered.length, 1);
    assert.equal(run.metered[0].tokens, 660);
    assert.deepEqual(run.result.tokens, { input: 600, output: 60, cacheRead: 0, cacheWrite: null });
    assert.equal(run.result.usage?.usedTokens, 110);
  }));

test('at night a reply that keeps asking ends after five more prompts, and stays a finished one', () =>
  night(async (made) => {
    const run = await turn(made, { prompts: Array(9).fill([read('/etc/hosts')]) });
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert.equal(run.prompts.length, 6);
  }));

test('at night a reviewer reads the copy and gets no edit', () =>
  night(async (made) => {
    const run = await turn(
      made,
      { prompts: [[read('a.txt'), write('a.txt')], [read('a.txt')]] },
      { role: 'reviewer', readOnly: true, resumable: false, permissionPolicy: 'allow-all' },
    );
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert.equal(run.said('ask-2'), 'reject-once');
    assert.equal(readFileSync(join(made.scratch, 'a.txt'), 'utf8'), 'a');
    assert.equal(run.prompts.length, 2);
    // Its home was its own, and nothing of it stays.
    assert.equal(run.launch?.env.GROK_HOME, join(run.work, 'grok_night'));
    assert.deepEqual(readdirSync(run.work).includes('grok_night'), false);
    assert.equal(existsSync(made.kept), false);
  }));

test('by day a review goes on after a command CrewKite refused, in the home of the person', () =>
  night(async (made) => {
    const run = await turn(
      made,
      { prompts: [[command, read('a.txt')]] },
      { nightRules: undefined, role: 'reviewer', readOnly: true, resumable: false },
    );
    assert.equal(run.result.stopReason, 'done', run.result.failure?.message);
    assert.equal(run.said('ask-1'), 'reject-once');
    assert.deepEqual(run.prompts.slice(1), [GO_ON]);
    assert.equal(run.launch?.env.GROK_HOME, undefined);
    assert.equal(run.sent('authenticate')[0]?.params?.methodId, 'grok.com');
  }));

test('a failed follow-up counts the replies already received exactly once', () =>
  night(async (made) => {
    for (const nightRules of [true, undefined] as const) {
      const run = await turn(
        made,
        { prompts: [[write('a.txt')]], failFollowUp: true },
        {
          nightRules,
          role: 'reviewer',
          readOnly: true,
          resumable: false,
        },
      );
      assert.equal(run.result.stopReason, 'error');
      assert.deepEqual(run.prompts.slice(1), [GO_ON]);
      assert.deepEqual(run.result.tokens, {
        input: 100,
        output: 10,
        cacheRead: 0,
        cacheWrite: null,
      });
      assert.deepEqual(
        run.metered.map((one) => one.tokens),
        [110],
      );
    }
  }));

test('a step can start and finish in one notice', () =>
  night(async (made) => {
    for (const single of ['completed', 'failed'] as const) {
      const run = await turn(made, { prompts: [[{ ...write('a.txt'), single }]] });
      const done = single === 'completed';
      assert.equal(run.result.stopReason, done ? 'error' : 'done');
      assert.equal(run.broke, done ? 1 : 0);
      assert.deepEqual(run.result.changedPaths, done ? ['a.txt'] : []);
      const tools = run.events.filter(
        (event) => event.type === 'tool.started' || event.type === 'tool.completed',
      );
      assert.deepEqual(
        tools.map((event) => event.type),
        ['tool.started', 'tool.completed'],
      );
      const last = tools[1];
      assert.ok(last.type === 'tool.completed');
      assert.equal(last.status, done ? 'ok' : 'error');
      assert.equal(last.diff?.path, done ? 'a.txt' : undefined);
    }
  }));

test('a step without a question ends the turn, and Grok gets no more of them', () =>
  night(async (made) => {
    const unasked: GrokNightStep[] = [
      { ...command, unasked: true },
      { ...read('a.txt'), unasked: true },
      { tool: 'x_search', input: { query: 'x' }, unasked: true },
    ];
    for (const step of unasked) {
      const run = await turn(made, { prompts: [[step, write('late.txt')]] });
      assert.equal(run.result.stopReason, 'error', step.tool);
      assert.match(run.result.failure?.message ?? '', /without the question/);
      assert.equal(run.broke, 1);
      assert.equal(existsSync(join(made.scratch, 'late.txt')), false);
    }
  }));

test('a client that starts from another home gets no message', () =>
  night(async (made) => {
    const run = await turn(made, { prompts: [], otherHome: true });
    // Nothing was sent, so the next provider can take the work.
    assert.equal(run.result.stopReason, 'held');
    assert.equal(run.result.failure?.kind, 'held');
    assert.equal(run.broke, 1);
    assert.deepEqual(run.prompts, []);
  }));

test('at night Grok without a saved sign-in is signed out, and no browser opens', () =>
  night(async (made) => {
    const run = await turn(made, { prompts: [], signedOut: true });
    assert.equal(run.result.failure?.kind, 'signed-out');
    assert.deepEqual(run.sent('authenticate'), []);
    assert.equal(run.broke, 0);
  }));

test('a build older than the oldest one tried is not started at night', () =>
  night(async (made) => {
    const run = await turn(made, { prompts: [] }, {}, '1.0.59');
    assert.equal(run.result.stopReason, 'held');
    assert.match(run.result.failure?.message ?? '', /from version 1\.0\.60 on/);
    assert.equal(run.launch, null);
  }));

test('the next turn of a night goes on in the same session, under rules written anew', () =>
  night(async (made) => {
    const first = await turn(made, { prompts: [] });
    assert(first.result.session);
    assert.deepEqual(readdirSync(made.kept), ['sessions']);
    writeFileSync(join(made.kept, 'config.toml'), 'planted');
    mkdirSync(join(made.kept, 'hooks'));
    const next = await turn(made, { prompts: [] }, { session: first.result.session });
    assert.equal(next.sent('session/load').length, 1);
    assert.equal(next.sent('session/new').length, 0);
    assert.equal(next.result.session?.sessionId, first.result.session.sessionId);
    assert.equal(next.launch?.rules, first.launch?.rules);
    assert.deepEqual(readdirSync(made.kept), ['sessions']);
    assert.deepEqual(next.prompts, ['Add a total.']);
  }));

test('what the person refuses in the settings of Grok keeps it out of the night', () => {
  const made = rig();
  try {
    assert.equal(heldGrok('1.0.60', made.home), null);
    assert.equal(heldGrok('1.1.0', made.home), null);
    for (const version of ['1.0.9', 'unknown']) assert(heldGrok(version, made.home), version);
    const own = join(made.home, '.grok');
    mkdirSync(own);
    const config = (text: string) => {
      writeFileSync(join(own, 'config.toml'), text);
      return heldGrok('1.0.120', made.home)?.message ?? null;
    };
    for (const text of [
      '[permission]\ndeny = ["Edit(*.lock)"]\n',
      '[permission]\nallow = ["Bash(echo #)"] \n  deny=[\n"Edit"]\n',
      '[[permission.rules]]\naction = "deny"\ntool = "edit"\n',
      'permission = { allow = ["Bash(#)"], deny = ["Edit"] }\n',
    ])
      assert.match(config(text) ?? '', /config\.toml refuses some steps/, text);
    for (const text of [
      '',
      '[ui]\npermission_mode = "always-approve"\n[permission]\nallow = ["*"]\n',
      '# deny = ["Bash"]\n[ui]\ntheme = "denya"\n',
    ])
      assert.equal(config(text), null, text);
    for (const name of ['requirements.toml', 'managed_config.toml']) {
      writeFileSync(join(own, name), '');
      assert.match(heldGrok('1.0.120', made.home)?.message ?? '', new RegExp(name));
      rmSync(join(own, name));
    }
  } finally {
    made.dispose();
  }
});

test('only a read of the client itself, in the copy or of an attached file, needs nobody', () => {
  const made = rig();
  try {
    const request = {
      scratch: { directory: made.scratch },
      files: [{ path: '/files/screen.png' }],
    } as unknown as ChatTurnRequest;
    const step = (name: string, rawInput: unknown, namespace = 'grok_build') =>
      nightStep({ rawInput, _meta: { 'x.ai/tool': { name, namespace } } }, request);
    assert(step('read_file', { target_file: 'a.txt' }));
    assert(step('read_file', { target_file: '/files/screen.png' }));
    assert(step('read_file', { target_file: join(made.scratch, 'a.txt') }));
    assert(step('grep', { pattern: 'x' }));
    for (const [name, input] of [
      ['read_file', { target_file: '~/.ssh/id_ed25519' }],
      ['read_file', { target_file: '../demo2/a.txt' }],
      ['read_file', { target_file: '.git/config' }],
      ['read_file', { target_file: ['a.txt'] }],
      ['read_file', {}],
      ['read_file', undefined],
      ['list_dir', {}],
      ['grep', { pattern: 'x', path: '/etc' }],
      ['web_search', { path: 'a.txt' }],
      ['constructor', { target_file: 'a.txt' }],
    ] as const)
      assert.equal(step(name, input), false, `${name} ${JSON.stringify(input)}`);
    assert.equal(step('read_file', { target_file: 'a.txt' }, 'server'), false);
    assert.equal(nightStep({ kind: 'read', rawInput: { target_file: 'a.txt' } }, request), false);
  } finally {
    made.dispose();
  }
});

test('the home of a night holds nothing but the rules when a turn starts', () => {
  const made = rig();
  try {
    const work = { directory: join(made.home, 'work'), home: made.home };
    const home = nightHome({ taskId: 'tsk_1', work } as unknown as ChatTurnRequest, '/home/x');
    assert.equal(home.taken(), false);
    assert.deepEqual(readdirSync(made.kept), ['config.toml']);
  } finally {
    made.dispose();
  }
});
