import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ChatFamily, ChatTurn, Task } from '@crewkite/contracts';
import { createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { type ChatAdapter, type ChatTurnRequest, chatFailure } from './adapter.ts';
import {
  act,
  agentEvents,
  apiConnection,
  assignConnection,
  awayFor,
  editingAdapter,
  familyEntry,
  next,
  pick,
  standalone,
} from './service-test-support.ts';

const CONFIG = '.codex/config.toml';
const HOOK = '.agents/hooks.json';
const DAY = 24 * 3_600_000;
const server = '[mcp_servers.notes]\ncommand = "node"\nargs = ["tools/notes.mjs"]\n';

const limited = (family: ChatFamily) =>
  createScriptedChatAdapter({
    family,
    turns: [
      [
        {
          kind: 'fail',
          stopReason: 'limit',
          failure: chatFailure({ stage: 'prompt', kind: 'usage-limit', message: 'Limit reached.' }),
        },
      ],
    ],
  });

const pickRow = ({
  taskId,
  turnId,
  requestId,
}: Record<'taskId' | 'turnId' | 'requestId', string>) => ({
  taskId,
  turnId,
  requestId,
});

/**
 * Two threads of one project whose adapters write what `plant` holds into the copy as they run. A
 * family in `spent` answers with its usage limit.
 */
function threads(t: TestContext, families: readonly ChatFamily[] = ['openai', 'google']) {
  const spent = new Set<ChatFamily>();
  const plant: Record<string, string> = {};
  const ran: ChatTurnRequest[] = [];
  const adapter = (family: ChatFamily): ChatAdapter => {
    const inner = editingAdapter([], undefined, family);
    return {
      family,
      connectionModes: ['api'],
      startTurn(request, emit) {
        ran.push(request);
        for (const [path, text] of Object.entries(plant)) {
          const place = join(request.scratch.directory, path);
          mkdirSync(dirname(place), { recursive: true });
          writeFileSync(place, text);
          delete plant[path];
        }
        if (spent.has(family)) return limited(family).startTurn(request, emit);
        return inner.startTurn(request, emit);
      },
    };
  };
  const time = awayFor();
  const on: ReturnType<typeof standalone> = standalone(t, {
    adapters: new Map(families.map((family) => [family, adapter(family)])),
    // The first one here has the least room, so a handoff takes the last that may run.
    catalog: () => ({
      families: families.map((family, index) =>
        familyEntry(family, 30 + 20 * index, null, on.clock.now()),
      ),
    }),
    away: time.deps,
  });
  time.on(on);
  const first = on.store.get<Task>('task', on.taskId) as Task;
  const other = `${on.taskId.slice(0, -1)}${on.taskId.endsWith('0') ? '1' : '0'}`;
  on.store.transaction(() => on.store.put('task', other, 0, { ...first, id: other }));
  // The other thread runs on a connection of its own, since one route takes one turn at a time.
  const own = apiConnection(`con_0${'1'.repeat(25)}`, 'openai', on.clock.now());
  assignConnection(on.store, other, 'thread', own);
  /** Resolves when the turn ends, and with the person here also when it waits for them. */
  const send = async (family: ChatFamily, taskId = on.taskId): Promise<ChatTurn> => {
    const waits = time.away.current() ? [] : ['waiting-permission'];
    const stops = next(
      on,
      ({ type, payload }) =>
        type === 'chat.turn' &&
        (payload as ChatTurn).taskId === taskId &&
        [...waits, 'done', 'failed', 'stopped'].includes((payload as ChatTurn).state),
    );
    const sent = act(on.store, (effects) =>
      on.service.sendMessage(
        {
          taskId,
          text: 'Tidy the ledger.',
          role: 'assistant',
          attachments: [],
          files: [],
          selection: pick(family),
        },
        effects,
      ),
    );
    assert.equal(sent.outcome, 'applied', JSON.stringify(sent));
    return (await stops).payload as ChatTurn;
  };
  const ends = (id: string) =>
    next(
      on,
      ({ type, payload }) =>
        type === 'chat.turn' &&
        (payload as ChatTurn).id === id &&
        ['done', 'failed', 'stopped'].includes((payload as ChatTurn).state),
    ).then(({ payload }) => payload as ChatTurn);
  const answer = async ({ id, taskId }: ChatTurn, choice: string) => {
    const ended = ends(id);
    const answered = act(on.store, (effects) =>
      on.service.resolvePermission(
        { taskId, turnId: id, requestId: `${id}:files`, choice },
        effects,
      ),
    );
    assert.equal(answered.outcome, 'applied', JSON.stringify(answered));
    return ended;
  };
  const asks = () =>
    agentEvents(on).flatMap((event) => (event.type === 'permission.requested' ? [event] : []));
  const project = (path: string, text: string) => {
    mkdirSync(dirname(join(on.root, path)), { recursive: true });
    writeFileSync(join(on.root, path), text);
    const git = (...args: string[]) => execFileSync('git', ['-C', on.root, ...args]);
    git('add', '--all');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      path,
    );
  };
  return { ...on, ...time, other, plant, spent, ran, send, ends, answer, asks, project };
}

test('a thread can reuse its answer only for the versions of the files it approved', async (t) => {
  const on = threads(t);
  on.project(CONFIG, server);
  on.project('tools/notes.mjs', 'serve();\n');
  const files = [CONFIG, 'tools/notes.mjs'];

  let turn = await on.send('openai');
  assert.equal(turn.state, 'waiting-permission');
  assert.equal(on.ran.length, 0, 'the client has not started');
  const [ask] = on.asks();
  assert.equal(
    ask.question,
    "Let OpenAI use this project's own settings? .codex/config.toml, tools/notes.mjs",
  );
  assert.equal(ask.detail, `${CONFIG}\n${server}\ntools/notes.mjs\nserve();`);
  assert.deepEqual(ask.files, { paths: files, whole: true });
  assert.deepEqual(
    ask.options.map(({ label, kind }) => [label, kind]),
    [
      ['Allow once', 'allow-once'],
      ['Allow for this thread', 'allow-thread'],
      [ask.options[2].label, 'allow-project'],
      ['Deny', 'deny'],
    ],
  );
  // Once is this turn alone.
  assert.equal((await on.answer(turn, 'allow')).state, 'done');
  assert.deepEqual(on.ran.at(-1)?.projectFiles, files);
  turn = await on.send('openai');
  assert.equal(turn.state, 'waiting-permission');
  assert.equal((await on.answer(turn, 'allow-thread')).state, 'done');
  assert.equal((await on.send('openai')).state, 'done');
  assert.deepEqual(on.ran.at(-1)?.projectFiles, files);

  // Another thread of the project asks for itself, by the name of its own sign-in.
  const beside = await on.send('openai', on.other);
  assert.match(on.asks().at(-1)?.question ?? '', /^Let OpenAI API billing use /);
  assert.equal(beside.state, 'waiting-permission');
  assert.equal((await on.answer(beside, 'deny')).state, 'done');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);

  // A model rewrites the server's script. The next turn asks about it, and a no goes on without.
  on.plant['tools/notes.mjs'] = 'serve(9);\n';
  assert.equal((await on.send('openai')).state, 'done');
  turn = await on.send('openai');
  assert.equal(turn.state, 'waiting-permission');
  assert.match(on.asks().at(-1)?.detail ?? '', /serve\(9\);$/);
  assert.equal((await on.answer(turn, 'deny')).state, 'done');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);
  assert.equal((await on.send('openai')).state, 'done', 'this thread said no already');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);
});

test('a project answer covers the named file in the working folder only as shown', async (t) => {
  const on = threads(t);
  const path = 'daily notes/report.mjs';
  on.project(
    CONFIG,
    '[mcp_servers.report]\ncommand = "node"\nargs = ["report.mjs"]\ncwd = "daily notes"\n',
  );
  on.project(path, 'first version');
  const first = await on.send('openai');
  const [ask] = on.asks();
  const choice = ask.options.find(({ kind }) => kind === 'allow-project');
  assert.ok(choice);
  assert.equal((await on.answer(first, choice.id)).state, 'done');
  on.plant[path] = 'second version';
  assert.equal((await on.send('openai')).state, 'done');
  const allowed = on.ran.at(-1)?.projectFiles;
  const next = await on.send('openai');
  assert.equal(next.state, 'waiting-permission');
  assert.deepEqual(ask.files?.paths, [CONFIG, path]);
  assert.deepEqual(allowed, [CONFIG, path]);
  assert.match(on.asks().at(-1)?.detail ?? '', /second version$/);
  assert.equal((await on.answer(next, 'deny')).state, 'done');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);
});

test("a restart keeps a thread's yes, and Ask each time or a sign-in change ends it", async (t) => {
  const on = threads(t);
  on.project(CONFIG, server);
  const allow = async (taskId = on.taskId) => {
    const turn = await on.send('openai', taskId);
    assert.equal(turn.state, 'waiting-permission');
    assert.equal((await on.answer(turn, 'allow-thread')).state, 'done');
  };
  const signIn = (route: 'openai' | `con_${string}`) =>
    on.store.transaction(() => on.service.dropGrants(route));
  await allow();
  await allow(on.other);
  const kept = () =>
    on.store.db
      .prepare("SELECT command_key FROM receipts WHERE command_key LIKE 'client-files:%'")
      .all()
      .map((row) => String(row.command_key).split(':').slice(1, 3));
  const own = on.store.connectionAssignments(on.other)[0]?.connectionId;
  // Each is on disk under its thread and its sign-in, which is all a restart reads.
  assert.deepEqual(
    kept().sort(),
    [
      [on.taskId, 'openai'],
      [on.other, own],
    ].sort(),
  );

  act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'ask' }));
  assert.deepEqual(kept(), [[on.other, own]]);
  await allow();
  signIn('openai');
  assert.deepEqual(kept(), [[on.other, own]], 'the other sign-in is untouched');
  assert.equal((await on.send('openai', on.other)).state, 'done');
  signIn(own as `con_${string}`);
  assert.deepEqual(kept(), []);
  assert.equal((await on.send('openai')).state, 'waiting-permission');
});

test('a yes for the project covers its other threads on that sign-in until it ends', async (t) => {
  const on = threads(t);
  on.project(CONFIG, server);
  const forProject = () =>
    on
      .asks()
      .at(-1)
      ?.options.find(({ kind }) => kind === 'allow-project');
  const used = async (taskId: string) => {
    assert.equal((await on.send('openai', taskId)).state, 'done');
    return on.ran.at(-1)?.projectFiles;
  };
  const allow = async () => {
    const turn = await on.send('openai');
    assert.equal(turn.state, 'waiting-permission');
    assert.equal((await on.answer(turn, forProject()?.id as string)).state, 'done');
    assert.deepEqual(on.ran.at(-1)?.projectFiles, [CONFIG]);
  };
  await allow();
  // The other thread runs on a sign-in of its own, which nobody said yes to.
  const beside = await on.send('openai', on.other);
  assert.equal(beside.state, 'waiting-permission');
  await on.answer(beside, 'deny');
  // On the first sign-in it goes ahead, and so does a night there.
  on.store.transaction(() => on.store.deleteConnectionAssignments(on.other));
  assert.deepEqual(await used(on.other), [CONFIG]);
  on.leave(8);
  assert.deepEqual(await used(on.other), [CONFIG]);
  on.back();

  // Each of these ends it for every thread.
  const ends: [string, () => unknown][] = [
    ['Ask each time in the other thread', () => ask(on.other)],
    ['a sign-in change', () => on.store.transaction(() => on.service.dropGrants('openai'))],
    ['the end the answer named', () => on.clock.advance(30 * DAY)],
  ];
  const ask = (taskId: string) =>
    act(on.store, () => on.service.configure({ taskId, permissionPolicy: 'ask' }));
  for (const [why, end] of ends) {
    end();
    for (const taskId of [on.other, on.taskId]) {
      const turn = await on.send('openai', taskId);
      assert.equal(turn.state, 'waiting-permission', why);
      await on.answer(turn, 'allow');
    }
    await allow();
    assert.deepEqual(await used(on.other), [CONFIG], why);
  }

  // A model that rewrites the file gets a question, also under a yes for the project.
  on.plant[CONFIG] = `${server}# more\n`;
  assert.deepEqual(await used(on.other), [CONFIG]);
  const changed = await on.send('openai', on.other);
  assert.equal(changed.state, 'waiting-permission');
  // The original files still have their own answer, including in a thread that restores them.
  on.plant[CONFIG] = server;
  assert.equal((await on.answer(changed, 'allow')).state, 'done');
  assert.deepEqual(await used(on.other), [CONFIG]);
});

test('a project answer covers an earlier Deny on that sign-in until the answer ends', async (t) => {
  const on = threads(t);
  on.project(CONFIG, server);
  on.store.transaction(() => on.store.deleteConnectionAssignments(on.other));
  const first = await on.send('openai', on.other);
  assert.equal(first.state, 'waiting-permission');
  assert.equal((await on.answer(first, 'deny')).state, 'done');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);

  const turn = await on.send('openai');
  assert.equal(turn.state, 'waiting-permission');
  const choice = on
    .asks()
    .at(-1)
    ?.options.find(({ kind }) => kind === 'allow-project');
  assert(choice);
  assert.equal((await on.answer(turn, choice.id)).state, 'done');
  assert.equal((await on.send('openai', on.other)).state, 'done');
  assert.deepEqual(on.ran.at(-1)?.projectFiles, [CONFIG]);

  act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'ask' }));
  assert.equal((await on.send('openai', on.other)).state, 'done');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);
  assert.equal((await on.send('openai')).state, 'waiting-permission');
});

test('before the person leaves they can answer what a thread would ask while they are away', async (t) => {
  const on = threads(t);
  on.project(CONFIG, server);
  const open = () => on.service.openFileAsks([on.taskId, on.other]);
  const answer = (row: { taskId: string; turnId: string; requestId: string }, choice: string) =>
    act(on.store, (effects) => on.service.resolvePermission({ ...pickRow(row), choice }, effects));
  assert.deepEqual(open(), [], 'a thread with no turn has no copy to read');

  // A turn waits. The page shows its question with every answer it takes.
  let turn = await on.send('openai');
  let [row] = open();
  assert.deepEqual([row.turnId, row.requestId], [turn.id, `${turn.id}:files`]);
  assert.equal(row.options.length, 4);
  const ended = on.ends(turn.id);
  assert.equal(answer(row, 'allow').outcome, 'applied');
  assert.equal((await ended).state, 'done');

  // That was once, so the next turn would ask again. No turn waits, so once is no answer here.
  [row] = open();
  assert.deepEqual(
    row.options.map(({ kind }) => kind),
    ['allow-thread', 'allow-project', 'deny'],
  );
  assert.deepEqual(row.files, { paths: [CONFIG], whole: true });
  // Two threads can share a title and hold the same files. Their questions name the sign-in.
  const at = on.clock.now();
  const work = apiConnection(`con_0${'2'.repeat(25)}`, 'openai', at, {
    billingMode: 'subscription',
    label: 'Work',
  });
  on.store.transaction(() => on.store.putConnection(work, at));
  assert.match(open()[0].question, /^Let OpenAI account 1 use /);
  assert.equal(answer(row, 'allow').reason, 'permission-not-pending');
  assert.equal(answer({ ...row, taskId: on.other }, 'allow-thread').outcome, 'blocked');
  assert.equal(answer(row, 'allow-thread').outcome, 'applied');
  assert.deepEqual(open(), []);
  on.plant[CONFIG] = '[mcp_servers.other]\ncommand = "sh"\n';
  assert.equal((await on.send('openai')).state, 'done', 'it asks nothing now');

  // The turn changed the file, so an answer to the old question counts for nothing.
  assert.equal(answer(row, 'allow-thread').reason, 'permission-not-pending');
  [row] = open();
  assert.match(row.detail ?? '', /servers\.other/);
  assert.equal(answer(row, 'deny').outcome, 'applied');
  assert.deepEqual(open(), []);
  turn = await on.send('openai');
  assert.equal(turn.state, 'done');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);
});

test('while the person is away the question is refused, and a yes from before holds', async (t) => {
  const on = threads(t);
  on.project(CONFIG, server);
  on.leave(8);
  assert.equal((await on.send('openai')).state, 'done');
  assert.equal(on.ran[0].projectFiles, undefined);
  const refused = on.away.record()?.refused ?? [];
  assert.match(refused[0]?.question ?? '', /^Let OpenAI use this project's own settings\?/);

  on.back();
  const turn = await on.send('openai');
  assert.equal(turn.state, 'waiting-permission', 'nobody said no');
  await on.answer(turn, 'allow-thread');
  on.leave(8);
  assert.equal((await on.send('openai')).state, 'done');
  assert.deepEqual(on.ran.at(-1)?.projectFiles, [CONFIG]);
  assert.equal(on.ran.at(-1)?.away, true);
});

test('Google starts on a copy with a hook only after a yes, whoever put the hook there', async (t) => {
  const on = threads(t);
  assert.equal((await on.send('google')).state, 'done');
  on.plant[HOOK] = '{"hooks":[]}';
  assert.equal((await on.send('openai')).state, 'done');
  // The other client never opens the hook, so it goes on.
  assert.equal((await on.send('openai')).state, 'done');
  const before = on.ran.length;

  let turn = await on.send('google');
  assert.equal(turn.state, 'waiting-permission');
  assert.equal(on.asks()[0].detail, `${HOOK}\n{"hooks":[]}`);
  turn = await on.answer(turn, 'deny');
  assert.equal(turn.state, 'failed');
  assert.match(
    turn.failure?.message ?? '',
    /^Google did not start\. Its client runs \.agents\/hook/,
  );
  assert.equal(on.ran.length, before);

  // An Accept makes the hook the project's own, and that is not a yes to running it.
  const identity = { name: 'Fixture owner', email: 'owner@example.invalid' };
  act(on.store, (effects) =>
    on.service.accept({ taskId: on.taskId, branch: 'feat/hook' }, identity, effects, () => {}),
  );
  turn = await on.send('google');
  assert.equal(turn.state, 'waiting-permission');
  assert.equal((await on.answer(turn, 'allow')).state, 'done');
  assert.deepEqual(on.ran.at(-1)?.projectFiles, [HOOK]);
});

test('files CrewKite cannot show are nobody’s to allow, and Stop ends a turn that waits', async (t) => {
  const on = threads(t);
  on.project(CONFIG, server);
  const turn = await on.send('openai');
  const stopped = on.ends(turn.id);
  act(on.store, (effects) => on.service.stopTurn({ taskId: on.taskId, turnId: turn.id }, effects));
  assert.equal((await stopped).state, 'stopped');
  assert.equal(on.ran.length, 0);

  const copy = on.service.readThread({ taskId: on.taskId, limit: 1 });
  assert.ok(copy);
  on.plant[CONFIG] = `${server}\n# ${'x'.repeat(3 * 1024 * 1024)}`;
  on.plant[HOOK] = `{"note":"${'x'.repeat(3 * 1024 * 1024)}"}`;
  const again = await on.send('openai');
  await on.answer(again, 'deny');
  const asked = on.asks().length;
  assert.equal((await on.send('openai')).state, 'done');
  assert.equal(on.ran.at(-1)?.projectFiles, undefined);
  const { state, failure } = await on.send('google');
  assert.equal(state, 'failed');
  assert.match(failure?.message ?? '', /CrewKite cannot show you all it would run/);
  assert.equal(on.asks().length, asked);
});

test("a project's own hooks keep Google's client off while the person is away, also after a yes", async (t) => {
  const on = threads(t, ['openai', 'anthropic', 'google']);
  on.project(HOOK, '{"hooks":[]}');
  const families = () => on.ran.map(({ selection }) => selection.family);
  const lines = () => on.service.heldByFiles([on.taskId, on.other]);
  assert.equal(
    (await on.answer(await on.send('google'), 'allow-thread')).state,
    'done',
    'by day the yes counts',
  );
  // Before Leave the page names the thread. The other one has picked no Google.
  assert.match(
    lines() ?? '',
    /^Google takes no turns in "[^"]+" while you are away\. .* such as \.agents\/hooks\.json, /,
  );

  on.leave(8);
  const kept = await on.send('google');
  assert.deepEqual([kept.state, kept.stopReason, kept.failure?.kind], ['failed', 'held', 'held']);
  assert.match(kept.failure?.message ?? '', /^Google takes no turns in this thread while you are/);
  assert.deepEqual(on.away.record()?.refused ?? [], [], 'it asks nothing a yes would not change');
  assert.deepEqual(families(), ['google']);

  // With handoffs on the next provider takes the work, and none hands it to Google.
  act(on.store, () => on.service.configure({ taskId: on.taskId, autoHandoff: true }));
  const done = () =>
    next(on, ({ type, payload }) => type === 'chat.turn' && (payload as ChatTurn).state === 'done');
  let moved = done();
  await on.send('google');
  await moved;
  on.spent.add('openai');
  moved = done();
  await on.send('openai');
  await moved;
  assert.deepEqual(families(), ['google', 'anthropic', 'openai', 'anthropic']);

  // An API connection has no client that runs the hooks, so it goes on.
  const api = apiConnection(`con_0${'2'.repeat(25)}`, 'google', on.clock.now(), {
    backend: 'google-api',
  });
  assignConnection(on.store, on.other, 'thread', api);
  assert.equal((await on.send('google', on.other)).state, 'done');
  assert.equal(on.ran.at(-1)?.nightRules, undefined);

  on.back();
  assert.doesNotMatch(lines() ?? '', /"[^"]+", "/, 'the API connection is not named');
  assert.equal((await on.send('google')).state, 'done', 'the yes from before counts again');
  assert.deepEqual(on.ran.at(-1)?.projectFiles, [HOOK]);
});
