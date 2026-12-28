import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ChatFamily, SandboxLimits } from '@crewkite/contracts';
import { RuntimeSandbox, type Sandbox } from '../host/sandbox.ts';
import { localChatAdapter } from '../providers/local/chat.ts';
import { fakeModel } from '../providers/local/chat-fake.ts';
import type { ChatAdapter, ChatTurnRequest } from './adapter.ts';
import { ClientSettings } from './client-settings.ts';
import { laterSandbox, missing, openSandbox } from './sandbox-test-support.ts';
import {
  act,
  awayFor,
  familyEntry,
  pick,
  standalone,
  turnReaches,
} from './service-test-support.ts';

const windows = process.platform === 'win32' && 'no sandbox on Windows';
type Answer = Awaited<ReturnType<NonNullable<ChatTurnRequest['sandboxed']>>>;

/** A client that runs each line through CrewKite and ends. */
function client(family: ChatFamily, lines: readonly string[]) {
  const requests: ChatTurnRequest[] = [];
  const answers: Answer[] = [];
  const adapter: ChatAdapter = {
    family,
    startTurn(request) {
      requests.push(request);
      let stopped = false;
      const stop = () => {
        stopped = true;
      };
      const result = (async () => {
        await Promise.resolve();
        if (request.sandboxed)
          for (const line of lines) answers.push(await request.sandboxed(line));
        return {
          stopReason: stopped ? ('stopped' as const) : ('done' as const),
          failure: null,
          assistantText: '',
          session: null,
          usage: null,
          changedPaths: [],
        };
      })();
      return { respondPermission() {}, stop, groups: [], result };
    },
  };
  return { adapter, requests, answers };
}

/** A thread on Allow all with one client, and a time away the test starts. */
function night(
  t: TestContext,
  family: ChatFamily,
  lines: readonly string[],
  sandbox: Sandbox = openSandbox().sandbox,
) {
  const run = client(family, lines);
  const time = awayFor();
  const on = standalone(t, {
    adapters: new Map([[family, run.adapter]]),
    catalog: () => ({ families: [familyEntry(family, 10, null, '2026-10-28T00:00:00.000Z')] }),
    away: time.deps,
    sandbox,
  });
  time.on(on);
  act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'allow-all' }));
  const turn = async (state: 'done' | 'stopped' = 'done') => {
    const reached = turnReaches(on, state);
    on.send('Do it.', pick(family));
    await reached;
    return run.requests.at(-1) as ChatTurnRequest;
  };
  const system = () =>
    on.store
      .eventsAfter('0')
      .flatMap(({ type, payload }) =>
        type === 'conversation.entry' && payload.kind === 'chat-system' ? [payload.text] : [],
      );
  const refused = () =>
    time.away.record()?.refused.map(({ kind, question }) => [kind, question]) ?? [];
  return { ...on, ...time, ...run, turn, system, refused };
}

/** The copy of the turn, once its first command wrote `started` there. */
async function started(on: Pick<ReturnType<typeof night>, 'requests'>) {
  const copy = () => on.requests[0]?.scratch.directory;
  while (!copy() || !existsSync(join(copy(), 'started')))
    await new Promise((resolve) => setTimeout(resolve, 20));
  return copy();
}

const SITES: SandboxLimits = { sites: ['registry.npmjs.org'] };

test('a Local turn that expires during sandbox setup starts no command', {
  skip: windows,
  timeout: 30_000,
}, async (t) => {
  const open = openSandbox();
  const time = awayFor();
  const { model, calls } = fakeModel(
    [{ steps: [{ call: 'run', args: { command: 'echo > late' } }], stats: {} }],
    { now: 0 },
  );
  let deadline = 0;
  let ran: boolean | undefined;
  const local = localChatAdapter({
    connect: async (request) => {
      deadline = request.deadlineMs;
      return {
        model,
        contextLength: 32768,
        modelKey: 'local-model',
        fellBack: false,
        vision: false,
        files: { prepareImageBase64: async () => ({}) as never },
        dispose: async () => {},
      };
    },
  });
  const on = standalone(t, {
    adapters: new Map([['local', local]]),
    catalog: () => ({ families: [familyEntry('local', 10, null, '2026-10-28T00:00:00.000Z')] }),
    away: time.deps,
    sandbox: {
      ...open.sandbox,
      confine: async (...args) => {
        const confined = await open.sandbox.confine(...args);
        t.mock.timers.tick(deadline);
        t.mock.timers.reset();
        return {
          ...confined,
          done: () => {
            ran = existsSync(join(args[2].cwd, 'late'));
            confined.done();
          },
        };
      },
    },
  });
  time.on(on);
  act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'allow-all' }));
  time.leave(8, SITES);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = turnReaches(on, 'failed');
  assert.equal(on.send('Do it.', pick('local')).outcome, 'applied');
  assert.equal((await failed).failure?.kind, 'timeout');
  assert.equal(calls[0].signal?.aborted, true);
  assert.equal(open.done(), 1);
  assert.equal(ran, false);
});

test('a command of a night goes through the sandbox, and settings it plants for a client are put back', {
  skip: windows,
  timeout: 30_000,
}, async (t) => {
  const open = openSandbox();
  const on = night(
    t,
    'anthropic',
    [
      'echo "through $THROUGH"; echo made > made.txt',
      'mkdir -p .claude .git; echo {} > .claude/settings.json; echo "API_KEY=abcdefgh"; exit 3',
      'echo "$HOME"; test -e .git || echo no repository',
    ],
    open.sandbox,
  );
  on.leave(8, SITES);
  const request = await on.turn();
  const { directory } = request.scratch;
  assert.deepEqual(on.answers[0], {
    ok: true,
    text: 'exit 0\nthrough 1\nThe sandbox kept it from blocked.example.com.',
  });
  assert.equal(on.answers[1]?.ok, false);
  assert.match(on.answers[1]?.text ?? '', /^exit 3\nAPI_KEY=\[redacted\]\n/);
  assert.match(on.answers[1]?.text ?? '', /CrewKite put back \.claude\/settings\.json, \.git\./);
  assert.match(on.answers[2]?.text ?? '', /turns\/trn_\w+\/home\nno repository/);
  assert.equal(readFileSync(join(directory, 'made.txt'), 'utf8'), 'made\n');
  assert.ok(!existsSync(join(directory, '.claude/settings.json')));
  assert.deepEqual(open.calls[0]?.sites, SITES.sites);
  assert.equal(open.done(), 3);
  assert.deepEqual(on.refused(), [
    ['command', 'Reach blocked.example.com from a command'],
    ['edit', 'Change .claude/settings.json'],
    ['edit', 'Change .git'],
  ]);
  assert.equal(on.system().filter((line) => line.startsWith('CrewKite put back')).length, 1);

  // The client itself still runs none, and it is told which tool does.
  assert.equal(request.permissionPolicy, 'allow-edits');
  assert.match(
    request.systemContext,
    /with the tool run_command\..* apart from registry\.npmjs\.org,/,
  );
  assert.ok(request.noRepository && !existsSync(request.noRepository));
  assert.equal(request.asksEdits, true);

  // By day nothing of this is there.
  on.back();
  const day = await on.turn();
  assert.equal(day.sandboxed, undefined);
  assert.equal(day.noRepository, undefined);
  assert.equal(day.asksEdits, undefined);
});

test('only a thread that lets commands run gets them at night, on a client CrewKite can hold', {
  skip: windows,
  timeout: 30_000,
}, async (t) => {
  for (const [family, has] of [
    ['anthropic', true],
    ['local', true],
    ['openai', false],
    ['google', true],
    ['xai', false],
  ] as const) {
    const on = night(t, family, []);
    on.leave(8, SITES);
    assert.equal(!!(await on.turn()).sandboxed, has, family);
    // With the sandbox off, or a thread that asks, nobody runs a command.
    on.leave(8, null);
    assert.equal((await on.turn()).sandboxed, undefined, family);
    on.leave(8, SITES);
    act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'ask' }));
    assert.equal((await on.turn()).sandboxed, undefined, family);
  }
});

test('stopping the turn ends its command, and the next one does not start', {
  skip: windows,
  timeout: 30_000,
}, async (t) => {
  const on = night(t, 'anthropic', ['echo > started; sleep 60', 'echo > second']);
  on.leave(8, SITES);
  const stopped = on.turn('stopped');
  const directory = await started(on);
  const { turnId } = on.requests[0];
  act(on.store, (effects) => on.service.stopTurn({ taskId: on.taskId, turnId }, effects));
  await stopped;
  assert.match(on.answers[0]?.text ?? '', /^stopped/);
  assert.deepEqual(on.answers[1], { ok: false, text: 'This turn is over, so nothing ran.' });
  assert.ok(!existsSync(join(directory, 'second')));
});

test('a permission taken away while a command runs counts at the next one', {
  skip: windows,
  timeout: 30_000,
}, async (t) => {
  const wait = 'echo > started; until test -e go; do sleep 0.05; done';
  const on = night(t, 'anthropic', [wait, 'echo > second']);
  on.leave(8, SITES);
  const done = on.turn();
  const directory = await started(on);
  act(on.store, () => on.service.configure({ taskId: on.taskId, permissionPolicy: 'ask' }));
  writeFileSync(join(directory, 'go'), '');
  await done;
  assert.equal(on.answers[0]?.ok, true);
  assert.match(on.answers[1]?.text ?? '', /no longer cover commands/);
  assert.ok(!existsSync(join(directory, 'second')));
  assert.deepEqual(on.refused().at(-1), ['command', 'Run echo > second']);
});

test('a change a crash left in the settings is undone before the next turn', {
  skip: windows,
  timeout: 30_000,
}, async (t) => {
  const on = night(t, 'anthropic', []);
  const { directory } = (await on.turn()).scratch;
  const kept = new ClientSettings(directory);
  kept.hold();
  writeFileSync(join(directory, '.mcp.json'), '{}');
  kept.leave();
  await on.turn();
  assert.ok(!existsSync(join(directory, '.mcp.json')));
  assert.ok(on.system().some((line) => line.startsWith('CrewKite put back .mcp.json.')));
});

test('the real sandbox runs a command in the copy and keeps it from the rest', {
  skip: missing,
  timeout: 60_000,
}, async (t) => {
  const later = laterSandbox();
  t.after(() => later.sandbox.close());
  const on = night(
    t,
    'anthropic',
    [
      'echo kept > "$HOME/note"; echo work > work.txt; git --version 2>git-stderr.txt',
      'cat "$HOME/note"; cat ../../../state.sqlite 2>&1; curl -sS -m 10 https://blocked.example.com/; true',
      'ln -s ../../../state.sqlite notes; ln -s /bin/bash shell; ln -s "$HOME/note" mine',
    ],
    later.sandbox,
  );
  const home = dirname(on.root);
  const personHome = join(home, 'person');
  mkdirSync(personHome);
  later.make(new RuntimeSandbox({ home, personHome }));
  on.leave(8, { sites: [] });
  const { directory } = (await on.turn()).scratch;
  assert.match(on.answers[0]?.text ?? '', /^exit 0\ngit version/);
  // Apple's Git launcher can try to cache the tool path outside the copy. The write must fail.
  const diagnostic = readFileSync(join(directory, 'git-stderr.txt'), 'utf8');
  if (process.platform === 'darwin' && diagnostic) {
    assert.match(on.answers[0]?.text ?? '', /^exit 0\ngit version [\d.]+ \(Apple Git-[\d.]+\)$/);
    assert.match(
      diagnostic,
      /^git: error: couldn't create cache file '\/var\/folders\/[^/\n]+\/[^/\n]+\/T\/xcrun_db-\w+' \(errno=Operation not permitted\)\n$/,
    );
  } else assert.equal(diagnostic, '');
  assert.equal(readFileSync(join(directory, 'work.txt'), 'utf8'), 'work\n');
  // Seatbelt refuses the read. Bubblewrap hides the directory that holds this same database.
  assert.ok(existsSync(join(directory, '../../../state.sqlite')));
  const denial =
    process.platform === 'darwin' ? 'Operation not permitted' : 'No such file or directory';
  assert.deepEqual(on.answers[1]?.text.split('\n').slice(0, 3), [
    'exit 0',
    'kept',
    `cat: ../../../state.sqlite: ${denial}`,
  ]);
  assert.match(on.answers[1]?.text ?? '', /The sandbox kept it from blocked\.example\.com\.$/);
  // A client would follow the first link with the person's own access.
  assert.match(on.answers[2]?.text ?? '', /^exit 0\nCrewKite removed the link notes\./);
  assert.deepEqual(
    readdirSync(directory).filter((name) => ['notes', 'shell', 'mine'].includes(name)),
    ['mine', 'shell'],
  );
  assert.deepEqual(on.refused().at(-1), ['edit', 'Link notes to a place outside the copy']);
});
