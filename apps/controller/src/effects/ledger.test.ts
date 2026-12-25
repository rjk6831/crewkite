import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type ChatFamily,
  type ChatModelSelection,
  type ChatThread,
  ChatThreadSchema,
  type ChatTurn,
  type CommandResult,
  type RemoteEffect,
} from '@crewkite/contracts';
import { createDemoFixtures, createTestClock, createTestIds } from '@crewkite/testkit';
import { createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { createSyntheticRepository } from '@crewkite/testkit/repository';
import { ArtifactFiles } from '../artifacts/index.ts';
import type { ChatAdapter } from '../chat/adapter.ts';
import {
  type ChatGitHost,
  pushChatBranch,
  pushGone,
  reconcilePush,
  type ToolRun,
  type ToolRunner,
  toolRunner,
} from '../chat/git.ts';
import { chatScratchDirectory } from '../chat/scratch-folder.ts';
import { ChatService } from '../chat/service.ts';
import { RemoteEffects } from '../github/effects.ts';
import { WebhookNotifier } from '../notices/webhook.ts';
import { type FakeGhAnswer, fakeGh, installedTools } from '../store/controller-fixture.ts';
import { Store } from '../store/index.ts';

const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
// The fake gh answers with the recorded GitHub responses.
const recorded = JSON.parse(
  readFileSync(new URL('../github/fixtures/remote-writes.json', import.meta.url), 'utf8'),
);
const environment = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: environment, encoding: 'utf8' }).trim();
const branch = 'feat/ledger';
const ref = `refs/heads/${branch}`;
const identity = { name: 'Fixture owner', email: 'owner@example.invalid' };
const selection = { family: 'openai', model: 'fixture-model', effort: 'default' } as const;
const stopped = () => Error('The controller stopped.');
type Crash = 'before' | 'after' | 'journal' | 'running';

// A project whose origin names a GitHub repository and pushes to a local bare one, a second remote
// that is plain git, and the write journal with its ledger on a real store. Nothing reaches the
// network: gh is the fake one, and git reads only the temporary folder. `chat` leaves the thread
// to a real thread service, whose one turn writes a file.
function world(t: TestContext, chat = false) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ck-ledger-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = createSyntheticRepository(join(directory, 'project'));
  const root = project.directory;
  const commit = project.base;
  const github = join(directory, 'github.git');
  const plain = join(directory, 'plain.git');
  git(directory, 'init', '--quiet', '--bare', github);
  git(directory, 'init', '--quiet', '--bare', plain);
  git(root, 'remote', 'add', 'origin', 'https://github.com/crew-kite/demo-shop.git');
  git(root, 'remote', 'set-url', '--push', 'origin', github);
  git(root, 'remote', 'add', 'plain', plain);

  const clock = createTestClock();
  const ids = createTestIds(clock.now());
  const { task } = createDemoFixtures(clock.now());
  const taskId = task.id;
  const projectId = task.projectId;
  const database = join(directory, 'state.sqlite');
  let store = new Store(database);
  store.applyMigrations(migrations);
  t.after(() => store.close());
  let thread: ChatThread = ChatThreadSchema.parse({
    taskId,
    scratchReady: true,
    base: commit,
    selection: null,
    lastAcceptance: { branch, at: clock.now(), fileCount: 1, commit },
  });
  store.transaction(() => {
    store.put('project', projectId, 0, { id: projectId, name: 'demo-shop', revision: 0 });
    store.put('task', taskId, 0, task);
    if (!chat)
      store.db
        .prepare('INSERT INTO chat_threads(task_id,body) VALUES (?,?)')
        .run(taskId, JSON.stringify(thread));
  });
  const tools = installedTools(directory, 'git');
  const gh = fakeGh(directory);
  // A git whose push dies by SIGKILL before it sends anything, or right after the real push
  // landed, the way a crash leaves a write the journal recorded as sent.
  const dying = (crash: 'before' | 'after') => {
    const folder = join(directory, `git-${crash}`);
    mkdirSync(folder, { recursive: true });
    writeProgram(
      join(folder, programName('git')),
      `#!/bin/sh\nif [ "$1" = push ]; then\n  ${crash === 'after' ? `"${join(tools, programName('git'))}" "$@"` : ':'}\n  kill -9 $$\nfi\nexec "${join(tools, programName('git'))}" "$@"\n`,
      0o700,
    );
    return folder;
  };
  // A restart is a new journal over the same store, with nothing of the old one running.
  const journal = (crash?: 'before' | 'after') => {
    const effects = new RemoteEffects({
      store,
      home: join(directory, 'home'),
      now: clock.now,
      id: () => ids('rfx'),
      projectPath: () => root,
      environment: {
        HOME: directory,
        PATH: [...(crash ? [dying(crash)] : []), gh.bin, tools].join(delimiter),
      },
    });
    t.after(() => effects.close());
    return effects;
  };
  const restart = () => {
    const effects = journal();
    effects.recover();
    store.transaction(() => effects.ledger.recover(() => root));
    return effects;
  };
  const real = toolRunner(environment);
  const pushes: string[] = [];
  /** Each ls-remote of a branch the thread's git steps ran, by URL. */
  const reads: string[] = [];
  /** The thread's git steps over `effects`, with real git unless `run` stands in. */
  const host = (effects: RemoteEffects, run: ToolRunner = real, journaled = true): ChatGitHost => ({
    effects,
    thread: () => thread,
    journal: (_taskId, update) => {
      if (!journaled) {
        journaled = true;
        throw stopped();
      }
      thread = ChatThreadSchema.parse(update(thread));
    },
    projectRoot: () => root,
    now: clock.now,
    run,
    title: (id) => (id === taskId ? undefined : 'Older work'),
  });
  /**
   * Push through the thread's own path. `crash` stands for the controller dying around git push,
   * between the ledger's committed and the thread's journal, or while git still runs. `answer`
   * stands in for any git call it answers.
   */
  const push = (
    effects: RemoteEffects,
    remote: string,
    {
      crash,
      live,
      to = branch,
      sending = commit,
      answer,
      language,
    }: {
      crash?: Crash;
      live?: number;
      to?: string;
      sending?: string;
      answer?: (args: string[]) => ToolRun | null | undefined;
      /** The person's LANG, which git would answer in. */
      language?: string;
    } = {},
  ) => {
    const run: ToolRunner = async (tool, args, cwd, started) => {
      if (args[0] === 'ls-remote' && args[1] !== '--get-url') reads.push(String(args[1]));
      const answered = answer?.(args);
      if (answered !== undefined) return answered;
      if (args[0] !== 'push') return real(tool, args, cwd, started);
      if (crash === 'before') throw stopped();
      if (crash === 'running' && live) {
        started?.(live);
        throw stopped();
      }
      pushes.push(remote);
      const ran = await (language ? toolRunner({ ...environment, LANG: language }) : real)(
        tool,
        args,
        cwd,
        started,
      );
      if (crash === 'after') throw stopped();
      return ran;
    };
    return pushChatBranch(host(effects, run, crash !== 'journal'), {
      taskId,
      branch: to,
      commit: sending,
      remote,
      confirmed: true,
    });
  };
  /** The thread accepts `accepted` to another branch. */
  const acceptTo = (name: string, accepted = commit) => {
    thread = ChatThreadSchema.parse({
      ...thread,
      lastAcceptance: { branch: name, at: clock.now(), fileCount: 1, commit: accepted },
    });
  };
  /** Sets what the thread last pushed to the plain remote's branch, which the next push leases on. */
  const lease = (pushed: string) => {
    thread = ChatThreadSchema.parse({
      ...thread,
      pushes: [{ branch, remote: 'plain', commit: pushed }],
    });
  };
  /** A commit made here and never pushed: on top of `parent`, or with no parent at all. */
  const made = (message: string, parent?: string) =>
    git(
      root,
      '-c',
      'user.name=Teammate',
      '-c',
      'user.email=teammate@example.invalid',
      'commit-tree',
      `${commit}^{tree}`,
      ...(parent ? ['-p', parent] : []),
      '-m',
      message,
    );
  /** A push row of this thread to `urls` that ended with no result, git gone. */
  const openPush = (effects: RemoteEffects, sent: string, urls = [plain]) => {
    const id = effects.ledger.id();
    effects.ledger.record({
      id,
      kind: 'push',
      taskId,
      subject: `plain ${ref}`,
      authority: { read: 'remote-ref', remote: 'plain', ref, commit: sent, urls },
      state: 'unresolved',
    });
    return id;
  };
  /** The thread's ledger rows as `kind state`, in the order they were written. */
  const states = () =>
    store.db
      .prepare('SELECT kind,state FROM effect_ledger WHERE task_id=? ORDER BY rowid')
      .all(taskId)
      .map((row) => `${row.kind} ${row.state}`);
  /** A thread service on this store. A restart is a new one with the old one closed. */
  const service = (adapters?: Map<ChatFamily, ChatAdapter>) => {
    const chatService = new ChatService({
      store,
      artifacts: new ArtifactFiles(join(directory, 'artifacts')),
      remoteEffects: journal(),
      home: directory,
      now: clock.now,
      id: (prefix) => (prefix === 'trn' ? `trn_${ids('msg').slice(4)}` : ids(prefix)),
      emit: (type, task, revision, payload) =>
        store.append({
          protocol: 1,
          id: ids('evt'),
          at: clock.now(),
          taskId: task,
          revision,
          type,
          payload,
        }),
      adapters:
        adapters ??
        new Map([
          [
            'openai',
            createScriptedChatAdapter({
              family: 'openai',
              turns: [
                [
                  {
                    kind: 'tool',
                    callId: 'edit-1',
                    toolKind: 'edit',
                    title: 'ledger.txt',
                    write: { path: 'ledger.txt', content: 'one row a write\n' },
                  },
                  { kind: 'text', itemId: 'reply', chunks: ['Done.'] },
                ],
              ],
            }),
          ],
        ]),
      resolveEnvironment: () => ({}),
      projectPath: () => root,
      resolveSelection: (_taskId, value) => value ?? null,
      catalog: () => ({ families: [] }),
    });
    t.after(() => chatService.close());
    return chatService;
  };
  /** One turn that writes a file, so the thread has a change to accept. */
  const change = async (on: ChatService) => {
    const done = new Promise<void>((resolve) => {
      const stop = store.subscribe((event) => {
        const turn = event.payload as ChatTurn;
        if (event.type !== 'chat.turn' || turn.state !== 'done') return;
        stop();
        resolve();
      });
    });
    const effects: (() => void)[] = [];
    const sent = store.transaction(() =>
      on.sendMessage(
        { taskId, text: 'Write it.', selection, role: 'assistant', attachments: [], files: [] },
        effects,
      ),
    );
    assert.equal(sent.outcome, 'applied', JSON.stringify(sent));
    for (const effect of effects) effect();
    await done;
  };
  /** Accept with no checks. `crash` stops the controller after the command commits. */
  const accept = (on: ChatService, crash?: 'before' | 'after') => {
    const effects: (() => void)[] = [];
    let settled: CommandResult | undefined;
    const first = store.transaction(() =>
      on.accept({ taskId, branch }, identity, effects, (result) => {
        if (crash === 'after') throw stopped();
        settled = result;
      }),
    );
    if (crash !== 'before') for (const effect of effects) effect();
    return settled ?? first;
  };
  const tip = (repository: string) =>
    git(repository, 'for-each-ref', '--format=%(objectname)', ref) || null;
  return {
    ...gh,
    ids,
    task,
    root,
    commit,
    github,
    plain,
    taskId,
    clock,
    get store() {
      return store;
    },
    reopenStore: () => {
      store.close();
      store = new Store(database);
    },
    get scratch() {
      return chatScratchDirectory(directory, taskId);
    },
    journal,
    restart,
    push,
    pushes,
    reads,
    host,
    acceptTo,
    lease,
    made,
    openPush,
    states,
    service,
    change,
    accept,
    tip,
    thread: () => thread,
  };
}

/** A process group that runs until the test ends it, standing for a git push still running. */
function liveGroup(t: TestContext) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const end = () => {
    child.kill('SIGKILL');
    return exited;
  };
  t.after(end);
  return { group: child.pid as number, end };
}

const repo = { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' };
const pull = '/repos/crew-kite/demo-shop/pulls/42';
const head: string = recorded['pull-request-open'].head.sha;
/** What GitHub answers around a merge of #42 at `head`. */
const mergeReads = (pullRequest: unknown, merging: FakeGhAnswer): Record<string, FakeGhAnswer> => ({
  [`GET ${pull}`]: { json: pullRequest },
  'GET /repos/crew-kite/demo-shop/branches/main': { json: recorded['branch-main-protected'] },
  'GET /repos/crew-kite/demo-shop/rules/branches/main?per_page=100': {
    json: recorded['rules-main'],
  },
  [`GET /repos/crew-kite/demo-shop/commits/${head}/check-runs?per_page=100`]: {
    json: recorded['check-runs-green'],
  },
  [`GET /repos/crew-kite/demo-shop/commits/${head}/status?per_page=100`]: {
    json: recorded['commit-status-empty'],
  },
  [`PUT ${pull}/merge`]: merging,
});

type World = ReturnType<typeof world>;
type Seen = { ledger: string[]; sent: number };
type Row = {
  name: string;
  chat?: true;
  /** A hook ends the receive-pack above it, which Git's own shell on Windows cannot name. */
  endsReceiver?: true;
  run: (w: World) => Promise<Seen>;
  expect: Seen;
};

/** Each row runs in a world of its own and ends with the thread's rows and what was sent. */
async function runRows(t: TestContext, rows: Row[]) {
  for (const row of rows) {
    if (row.endsReceiver && process.platform === 'win32') continue;
    const w = world(t, row.chat);
    assert.deepEqual(await row.run(w), row.expect, row.name);
  }
}

/**
 * Tags the commit with the branch's own name, has push send it along, and has the remote's update
 * hook decline tags. git prints the tag as `feat/ledger -> feat/ledger`.
 */
const followTag = (w: World, remote: string) => {
  git(
    w.root,
    '-c',
    `user.name=${identity.name}`,
    '-c',
    `user.email=${identity.email}`,
    'tag',
    '-a',
    branch,
    '-m',
    'release',
    w.commit,
  );
  git(w.root, 'config', 'push.followTags', 'true');
  hookScript(
    join(remote, 'hooks', 'update'),
    'case "$1" in refs/tags/*) echo "tags are protected" >&2; exit 1;; esac; exit 0',
  );
};

/**
 * A pre-push hook body that exits at once and leaves a child to print `text` once git has ended.
 * The child holds git's stderr open, so its line is the last one CrewKite reads.
 */
const lateLine = (text: string) => `(/bin/sleep 0.4; printf "${text}\\n" >&2) &\nexit 0`;

/** Writes a git hook that runs `body`. */
const hookScript = (path: string, body: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  // Git for Windows starts a hook by its first line too.
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

/** The ID of the first ledger row, the only one in most rows. */
/** The text itself, for a pattern. A Windows path is full of `\`. */
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const onlyRow = (w: World) =>
  String(w.store.db.prepare('SELECT id FROM effect_ledger ORDER BY rowid').get()?.id);

test('after a lost push result, a provider switch keeps copy evidence and a check reads the ref', {
  timeout: 30_000,
}, async (t) => {
  for (const crash of ['before', 'after'] as const) {
    const w = world(t, true);
    const { taskId } = w;
    git(w.root, 'config', 'protocol.allow', 'never');
    git(w.root, 'config', 'protocol.file.allow', 'always');
    const act = (run: (effects: (() => void)[]) => CommandResult) => {
      const effects: (() => void)[] = [];
      const result = w.store.transaction(() => run(effects));
      for (const effect of effects) effect();
      return result;
    };
    const turnAt = (state: ChatTurn['state']) =>
      new Promise<ChatTurn>((resolve) => {
        const stop = w.store.subscribe((event) => {
          if (event.type !== 'chat.turn') return;
          const turn = event.payload as ChatTurn;
          if (turn.taskId !== taskId || turn.state !== state) return;
          stop();
          resolve(turn);
        });
      });
    const send = (chat: ChatService, text: string, pick?: ChatModelSelection) =>
      act((effects) =>
        chat.sendMessage(
          {
            taskId,
            text,
            role: 'assistant',
            attachments: [],
            files: [],
            ...(pick && { selection: pick }),
          },
          effects,
        ),
      );
    const edit = (family: 'openai' | 'anthropic') => {
      const scripted = createScriptedChatAdapter({
        family,
        turns: [
          [
            { kind: 'permission', requestId: 'write', question: 'Write the draft?' },
            {
              kind: 'tool',
              callId: 'edit',
              toolKind: 'edit',
              title: 'Write draft.txt',
              write: { path: 'draft.txt', content: family },
            },
            { kind: 'text', itemId: 'reply', chunks: ['I reviewed the draft.'] },
          ],
        ],
      });
      const startTurn: ChatAdapter['startTurn'] = (request, emit) =>
        scripted.startTurn(request, (event) => {
          if (event.type === 'permission.requested')
            emit({
              ...event,
              options: [
                ...event.options,
                { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
              ],
            });
          else emit(event);
        });
      return { ...scripted, startTurn };
    };
    const answer = (chat: ChatService, turnId: string, choice: 'allow-thread' | 'deny') =>
      act((effects) =>
        chat.resolvePermission({ taskId, turnId, requestId: 'write', choice }, effects),
      );
    const read = (chat: ChatService) => chat.readThread({ taskId, limit: 20 });

    const initial = w.service();
    await w.change(initial);
    assert.equal(w.accept(initial).outcome, 'applied');
    const accepted = w.tip(w.root);
    assert.ok(accepted);
    await initial.close();

    const source = w.service(new Map([['openai', edit('openai')]]));
    const grant = turnAt('waiting-permission');
    assert.equal(send(source, 'Draft the next change.', selection).outcome, 'applied');
    const written = turnAt('done');
    assert.equal(answer(source, (await grant).id, 'allow-thread').outcome, 'applied');
    const { id: replyId } = await written;
    assert.equal(read(source).turns.find((turn) => turn.id === replyId)?.copy?.base, accepted);
    const review = source.readChanges({ taskId, limit: 20 });
    assert.ok('listing' in review && review.listing);
    const { listing } = review;

    w.acceptTo(branch, accepted);
    git(w.plain, 'config', 'core.logAllRefUpdates', 'true');
    await assert.rejects(w.push(w.journal(), 'plain', { crash, sending: accepted }), stopped());
    await source.close();
    w.reopenStore();
    const journal = w.restart();
    const push = journal.ledger.openOf('push', taskId)[0];
    assert.equal(push?.state, 'unresolved');

    const incoming = edit('anthropic');
    const current = w.service(new Map([['anthropic', incoming]]));
    current.recover();
    current.showOpenPushes();
    assert.equal(read(current).thread.openPushes?.[0]?.id, push.id);
    assert.deepEqual(read(current).thread.grants, [{ kind: 'edit', route: 'openai' }]);
    if (crash === 'before') writeFileSync(join(w.scratch, 'draft.txt'), 'edited after review');
    assert.equal(
      act((effects) =>
        current.handoff(
          {
            taskId,
            selection: { ...selection, family: 'anthropic' },
            reason: 'manual',
          },
          effects,
        ),
      ).outcome,
      'applied',
    );
    const asksAgain = turnAt('waiting-permission');
    assert.equal(send(current, 'Continue with the draft.').outcome, 'applied');
    const permission = await asksAgain;
    const request = incoming.requests[0];
    assert.equal(request?.session, null);
    assert.deepEqual(request?.permissionGrants, []);
    const copy =
      crash === 'before' ? 'the copy changed after this reply' : 'the copy is unchanged since';
    assert.ok(request?.prompt.includes(`turn ${replyId} [conclusion; ${copy}]:`));
    const finished = turnAt('done');
    assert.equal(answer(current, permission.id, 'deny').outcome, 'applied');
    await finished;
    assert.equal(
      readFileSync(join(w.scratch, 'draft.txt'), 'utf8'),
      crash === 'before' ? 'edited after review' : 'openai',
    );

    if (crash === 'before') {
      const stale = act((effects) =>
        current.accept({ taskId, branch: 'feat/stale', listing }, identity, effects),
      );
      assert.equal(stale.reason, 'listing-changed');
      assert.equal(git(w.root, 'for-each-ref', '--format=%(refname)', 'refs/heads/feat/stale'), '');
    }
    const checked = await current.reconcilePush({ effectId: push.id });
    assert.equal(checked.outcome, crash === 'before' ? 'blocked' : 'applied');
    assert.equal(
      journal.ledger.get(push.id)?.state,
      crash === 'before' ? 'unresolved' : 'verified',
    );
    assert.equal(read(current).thread.openPushes?.length, crash === 'before' ? 1 : 0);
    assert.equal(w.tip(w.plain), crash === 'before' ? null : accepted);
    if (crash === 'after')
      assert.equal(git(w.plain, 'reflog', 'show', '--format=%H', ref), accepted);
    assert.equal(
      w.store.db.prepare("SELECT count(*) AS n FROM effect_ledger WHERE kind = 'push'").get()?.n,
      1,
    );
  }
});

// Claim: when the controller dies just before or just after an effect lands, the next start and
// the next try read the authority first. An effect the authority shows is never sent a second
// time and reads verified, one it does not show is never called done, and a push whose git still
// runs is not sent again. This holds for Accept writing a branch, a push to a remote that is not
// GitHub, and a push and a merge through the GitHub write journal. A row never moves back from
// verified, a row that does not parse holds nothing, and an open push shows on its thread and is
// named in the thread's delete refusal.
test('a crash leaves each row where its authority puts it, and nothing is sent twice', {
  timeout: 180_000,
}, async (t) => {
  const rows: Row[] = [];
  for (const point of ['before', 'after'] as const) {
    rows.push({
      name: `accept, crash ${point} the branch is written`,
      chat: true,
      run: async (w) => {
        const first = w.service();
        await w.change(first);
        assert.equal(w.accept(first, point).reason, 'acceptance-publishing');
        await first.close();
        const restarted = w.service();
        restarted.recover();
        const effects = w.restart();
        const row = effects.ledger.get(onlyRow(w));
        assert(row);
        if (point === 'before') {
          assert.equal(w.tip(w.root), null);
          assert.match(
            JSON.stringify(restarted.readThread({ taskId: w.taskId, limit: 10 })),
            /Accept to feat\/ledger did not publish\. CrewKite stopped before it wrote the branch\. Accept again\./,
          );
          assert.equal(w.accept(restarted).outcome, 'applied');
        } else {
          // Nothing moves a verified row back.
          effects.ledger.advance(row.id, 'unresolved', 'A late answer.');
          effects.ledger.record({ ...row, authority: { read: 'receipt' }, state: 'requested' });
        }
        const accepted = restarted.readThread({ taskId: w.taskId, limit: 10 });
        assert.equal(accepted.thread.lastAcceptance?.commit, w.tip(w.root));
        return { ledger: w.states(), sent: w.tip(w.root) ? 1 : 0 };
      },
      expect:
        point === 'after'
          ? { ledger: ['accept verified'], sent: 1 }
          : { ledger: ['accept refused', 'accept committed'], sent: 1 },
    });
    rows.push({
      name: `push to a remote that is not GitHub, crash ${point} git push`,
      run: async (w) => {
        await assert.rejects(w.push(w.journal(), 'plain', { crash: point }));
        const restarted = w.restart();
        assert.deepEqual(w.states(), ['push unresolved']);
        w.reads.length = 0;
        const again = await w.push(restarted, 'plain');
        assert.equal(again.outcome, point === 'after' ? 'already-applied' : 'applied');
        assert.equal(w.tip(w.plain), w.commit);
        // Both reads of the push share one read of the push URL.
        assert.deepEqual(w.reads, [w.plain]);
        return { ledger: w.states(), sent: w.pushes.length };
      },
      // Before: the read finds nothing and leaves the row open, and the push that lands holds it.
      expect:
        point === 'after'
          ? { ledger: ['push verified'], sent: 1 }
          : { ledger: ['push verified', 'push committed'], sent: 1 },
    });
    rows.push({
      name: `push through the GitHub write journal, git push killed by SIGKILL ${point} it sends`,
      run: async (w) => {
        const lost = await w.push(w.journal(point), 'origin');
        assert.equal(lost.reason, 'remote-result-unknown', JSON.stringify(lost));
        const restarted = w.restart();
        assert.deepEqual(w.states(), ['push unresolved']);
        let again = await w.push(restarted, 'origin');
        if (point === 'before') {
          // A read never refuses a push, so the person settles one the remote does not show.
          assert.equal(again.reason, 'remote-write-in-flight', JSON.stringify(again));
          const id = restarted.list(w.taskId)[0]?.id ?? '';
          const settled = w.store.transaction(() =>
            restarted.settle({
              effectId: id,
              outcome: 'not-applied',
              confirm: 'explicit',
              note: 'Not on GitHub.',
            }),
          );
          assert.equal(settled.outcome, 'applied', JSON.stringify(settled));
          again = await w.push(restarted, 'origin');
        }
        assert.equal(again.outcome, 'applied', JSON.stringify(again));
        assert.equal(w.tip(w.github), w.commit);
        const writes = restarted.list(w.taskId).map((effect: RemoteEffect) => effect.state);
        return { ledger: w.states(), sent: writes.length };
      },
      // After: the read finds the commit, and no second write is proposed. Before: the read finds
      // nothing, the person settles the first write and one new write goes out.
      expect:
        point === 'after'
          ? { ledger: ['push verified'], sent: 1 }
          : { ledger: ['push settled', 'push committed'], sent: 2 },
    });
    rows.push({
      name: `merge through the GitHub write journal, gh killed by SIGKILL ${point === 'before' ? 'with nothing merged' : 'after GitHub merged'}`,
      run: async (w) => {
        const open = recorded['pull-request-open'];
        const merge = {
          taskId: w.taskId,
          target: { repo, branch: null, pr: 42, headSha: head, baseRef: 'main' },
          request: { kind: 'merge' as const, method: 'squash' as const, expectedHead: head },
        };
        // gh dies after it sent the merge. Before: GitHub never merged it. After: it did.
        w.answer(mergeReads(open, { die: true }));
        const lost = await w.journal().submit(merge);
        assert.equal(lost.reason, 'remote-result-unknown', JSON.stringify(lost));
        const restarted = w.restart();
        assert.deepEqual(w.states(), ['merge unresolved']);
        const merged = {
          ...open,
          state: 'closed',
          merged: true,
          merge_commit_sha: recorded['merge-applied'].sha,
        };
        w.answer(
          mergeReads(point === 'after' ? merged : open, { json: recorded['merge-applied'] }),
        );
        const again = await restarted.submit(merge);
        assert.equal(again.outcome, point === 'after' ? 'already-applied' : 'applied');
        const sent = w.calls().filter((call) => call.argv.at(-1) === `${pull}/merge`);
        return { ledger: w.states(), sent: sent.length };
      },
      expect:
        point === 'after'
          ? { ledger: ['merge verified'], sent: 1 }
          : { ledger: ['merge refused', 'merge committed'], sent: 2 },
    });
  }
  rows.push({
    name: 'a GitHub push that landed below a later commit stays open and is never refused',
    run: async (w) => {
      await w.push(w.journal('after'), 'origin');
      git(w.root, 'push', '--quiet', w.github, `${w.made('On top.', w.commit)}:${ref}`);
      const restarted = w.restart();
      const again = await w.push(restarted, 'origin');
      assert.equal(again.reason, 'remote-write-in-flight', JSON.stringify(again));
      const writes = restarted.list(w.taskId).map((effect: RemoteEffect) => effect.state);
      assert.deepEqual(writes, ['unknown']);
      return { ledger: w.states(), sent: writes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  // A local pre-push hook prints before git's answer. The remote takes the push, and then its
  // receive-pack dies, so git exits 1 with only its own report after the hook's lines.
  for (const [hook, body] of [
    ['prints Permission denied', 'echo "sh: /var/log/push-hook.log: Permission denied" >&2'],
    [
      'prints its own To and rejection lines',
      'printf "To backup.example.invalid:shop.git\\n ! [rejected]        feat/ledger -> feat/ledger (fetch first)\\n" >&2',
    ],
  ])
    rows.push({
      name: `a GitHub push that landed while a pre-push hook ${hook} stays unknown`,
      endsReceiver: true,
      run: async (w) => {
        hookScript(join(w.github, 'hooks', 'post-receive'), 'kill -9 $PPID');
        hookScript(join(w.root, '.git', 'hooks', 'pre-push'), `${body}\nexit 0`);
        const effects = w.journal();
        assert.equal((await w.push(effects, 'origin')).reason, 'remote-result-unknown');
        assert.equal(w.tip(w.github), w.commit);
        const writes = effects.list(w.taskId).map((effect: RemoteEffect) => effect.state);
        assert.deepEqual(writes, ['unknown']);
        return { ledger: w.states(), sent: writes.length };
      },
      expect: { ledger: ['push unresolved'], sent: 1 },
    });
  rows.push({
    name: 'a GitHub push with two push URLs, rejected at the second after the first took it, stays unknown',
    run: async (w) => {
      const second = `${w.github}-second`;
      git(w.root, 'init', '--quiet', '--bare', second);
      git(w.root, 'push', '--quiet', second, `${w.made('Already there.')}:${ref}`);
      git(w.root, 'remote', 'set-url', '--add', '--push', 'origin', second);
      const effects = w.journal();
      assert.equal((await w.push(effects, 'origin')).reason, 'remote-result-unknown');
      assert.equal(w.tip(w.github), w.commit);
      const writes = effects.list(w.taskId).map((effect: RemoteEffect) => effect.state);
      assert.deepEqual(writes, ['unknown']);
      return { ledger: w.states(), sent: writes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: 'a GitHub push that lands beside a tag named like the branch, which GitHub declines, stays unknown',
    run: async (w) => {
      followTag(w, w.github);
      const effects = w.journal();
      assert.equal((await w.push(effects, 'origin')).reason, 'remote-result-unknown');
      assert.equal(w.tip(w.github), w.commit);
      const writes = effects.list(w.taskId).map((effect: RemoteEffect) => effect.state);
      return { ledger: w.states(), sent: writes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: "a GitHub push that lands while a hook's child prints a fatal line after git ended stays unknown",
    endsReceiver: true,
    run: async (w) => {
      hookScript(join(w.github, 'hooks', 'post-receive'), 'kill -9 $PPID');
      hookScript(
        join(w.root, '.git', 'hooks', 'pre-push'),
        lateLine("fatal: Authentication failed for 'https://backup.example.invalid/shop.git/'"),
      );
      const effects = w.journal();
      assert.equal((await w.push(effects, 'origin')).reason, 'remote-result-unknown');
      assert.equal(w.tip(w.github), w.commit);
      const writes = effects.list(w.taskId).map((effect: RemoteEffect) => effect.state);
      assert.deepEqual(writes, ['unknown']);
      return { ledger: w.states(), sent: writes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: "a GitHub push whose stderr passed its bound is never refused or quoted from a hook's lines",
    endsReceiver: true,
    run: async (w) => {
      hookScript(join(w.github, 'hooks', 'post-receive'), 'kill -9 $PPID');
      hookScript(
        join(w.root, '.git', 'hooks', 'pre-push'),
        `n=0; while [ $n -lt 200 ]; do n=$((n+1)); echo "fatal: Authentication failed for 'https://git.backup.example.invalid/mirror-$n.git/'" >&2; done; exit 0`,
      );
      const effects = w.journal();
      assert.equal((await w.push(effects, 'origin')).reason, 'remote-result-unknown');
      assert.equal(w.tip(w.github), w.commit);
      const [write] = effects.list(w.taskId);
      assert.equal(write?.reason, 'git ended without a result CrewKite can trust.');
      return { ledger: w.states(), sent: 1 };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: "a GitHub push whose ssh could not connect is refused with ssh's line",
    run: async (w) => {
      const ssh = join(w.root, '..', 'ssh.sh');
      hookScript(
        ssh,
        "echo 'ssh: connect to host fakehost port 22: Connection refused' >&2; exit 255",
      );
      git(w.root, 'config', 'core.sshCommand', ssh.replaceAll('\\', '/'));
      git(
        w.root,
        'remote',
        'set-url',
        '--push',
        'origin',
        `ssh://fakehost${w.github.replace(/^(?=[A-Z]:)/, '/').replaceAll('\\', '/')}`,
      );
      const effects = w.journal();
      await w.push(effects, 'origin');
      const [write] = effects.list(w.taskId);
      assert.deepEqual(
        [write?.state, write?.reason],
        ['refused', 'ssh: connect to host fakehost port 22: Connection refused'],
      );
      return { ledger: w.states(), sent: 1 };
    },
    expect: { ledger: ['push refused'], sent: 1 },
  });
  rows.push({
    name: "a GitHub push under an insteadOf in the person's global config is read where it went",
    endsReceiver: true,
    run: async (w) => {
      const alias = 'https://alias.example.invalid/crew-kite/demo-shop.git';
      git(w.root, 'remote', 'set-url', '--push', 'origin', alias);
      writeFileSync(
        join(w.github, '..', '.gitconfig'),
        `[url "${w.github}"]\n\tinsteadOf = ${alias}\n`,
      );
      hookScript(join(w.github, 'hooks', 'post-receive'), 'kill -9 $PPID');
      const effects = w.journal();
      assert.equal((await w.push(effects, 'origin')).reason, 'remote-result-unknown');
      const id = String(effects.list(w.taskId)[0]?.id);
      assert.equal((await effects.reconcile({ effectId: id })).outcome, 'applied');
      return { ledger: w.states(), sent: 1 };
    },
    expect: { ledger: ['push verified'], sent: 1 },
  });
  rows.push({
    name: 'a GitHub push whose git still runs says so on Check, and stays open once it ends',
    run: async (w) => {
      const live = liveGroup(t);
      await w.push(w.journal('before'), 'origin');
      const restarted = w.restart();
      const id = String(restarted.list(w.taskId)[0]?.id);
      w.store.transaction(() => w.store.setRemoteEffectProcess(id, live.group));
      assert.equal((await restarted.reconcile({ effectId: id })).reason, 'remote-write-may-land');
      await live.end();
      assert.equal((await restarted.reconcile({ effectId: id })).reason, 'remote-write-unproven');
      const writes = restarted.list(w.taskId).map((effect: RemoteEffect) => effect.state);
      return { ledger: w.states(), sent: writes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: 'a GitHub push read that insteadOf sends to a mirror holding the commit stays unknown',
    run: async (w) => {
      const mirror = `${w.github}-mirror`;
      git(w.root, 'init', '--quiet', '--bare', mirror);
      git(w.root, 'config', '--unset', 'remote.origin.pushurl');
      git(
        w.root,
        'config',
        `url.${w.github}.pushInsteadOf`,
        'https://github.com/crew-kite/demo-shop.git',
      );
      git(w.root, 'config', `url.${mirror}.insteadOf`, w.github);
      await w.push(w.journal('before'), 'origin');
      git(mirror, 'fetch', '--quiet', w.root, `${w.commit}:${ref}`);
      const restarted = w.restart();
      const id = String(restarted.list(w.taskId)[0]?.id);
      const read = await restarted.reconcile({ effectId: id });
      assert.equal(read.reason, 'remote-unreadable');
      assert.match(
        read.next ?? '',
        new RegExp(`git reads ${literal(mirror)} in place of ${literal(w.github)}`),
      );
      const writes = restarted.list(w.taskId).map((effect: RemoteEffect) => effect.state);
      assert.deepEqual(writes, ['unknown']);
      return { ledger: w.states(), sent: writes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: 'push to a remote that is not GitHub, crash before the thread journals it',
    run: async (w) => {
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'journal' }));
      const restarted = w.restart();
      const again = await w.push(restarted, 'plain');
      assert.equal(again.outcome, 'already-applied');
      // The landed push is the thread's lease now.
      assert.deepEqual(w.thread().pushes, [{ branch, remote: 'plain', commit: w.commit }]);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push committed'], sent: 1 },
  });
  rows.push({
    name: 'push to a remote that is not GitHub, crash while git still runs',
    run: async (w) => {
      const live = liveGroup(t);
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'running', live: live.group }));
      const restarted = w.restart();
      const held = await w.push(restarted, 'plain');
      assert.equal(held.reason, 'push-running');
      assert.match(
        String(restarted.ledger.get(onlyRow(w))?.lastError),
        /Its git may still be running\./,
      );
      await live.end();
      // A Check that sees the group gone clears it.
      await reconcilePush(w.host(restarted), onlyRow(w));
      assert.equal(restarted.ledger.get(onlyRow(w))?.processGroup, null);
      assert.equal((await w.push(restarted, 'plain')).outcome, 'applied');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push verified', 'push committed'], sent: 1 },
  });
  for (const starts of [1, 2])
    rows.push({
      name: `a start that finds a push's git gone clears its group, ${starts === 1 ? 'as the row turns unresolved' : 'on a row already unresolved'}`,
      run: async (w) => {
        const live = liveGroup(t);
        await assert.rejects(w.push(w.journal(), 'plain', { crash: 'running', live: live.group }));
        // The first start finds git still running, so the row keeps its group.
        if (starts === 2)
          assert.equal(w.restart().ledger.get(onlyRow(w))?.processGroup, live.group);
        await live.end();
        assert.equal(w.restart().ledger.get(onlyRow(w))?.processGroup, null);
        return { ledger: w.states(), sent: w.pushes.length };
      },
      expect: { ledger: ['push unresolved'], sent: 0 },
    });
  rows.push({
    name: 'a push row that does not parse, or a group of another user, holds nothing',
    run: async (w) => {
      w.store.db
        .prepare(
          `INSERT INTO effect_ledger(id,kind,task_id,subject,authority,state,created_at,updated_at)
          VALUES ('rfx_01J0000000000000000000000Z','push',?,'plain ${ref}','{"read":"remote-ref"}','unresolved',?,?)`,
        )
        .run(w.taskId, w.clock.now(), w.clock.now());
      assert.equal(w.store.workInFlight(w.taskId), false);
      const answering = (code?: string) => () => {
        if (code) throw Object.assign(Error(code), { code });
      };
      // git runs as this user, so a group another user owns is not the push's git.
      assert.deepEqual(
        [
          pushGone(4242, answering('EPERM')),
          pushGone(4242, answering('ESRCH')),
          pushGone(4242, answering()),
        ],
        [true, true, false],
      );
      return { ledger: w.states(), sent: 0 };
    },
    expect: { ledger: ['push unresolved'], sent: 0 },
  });
  rows.push({
    name: 'an open push shows on the thread and its delete refusal names it',
    chat: true,
    run: async (w) => {
      const effects = w.journal();
      const id = w.openPush(effects, w.commit);
      const chat = w.service();
      chat.showOpenPushes();
      const shown = chat.readThread({ taskId: w.taskId, limit: 10 }).thread.openPushes;
      assert.deepEqual(
        shown?.map((push) => [push.id, push.branch, push.remote, push.ended]),
        [[id, branch, 'plain', true]],
      );
      const refused = w.store.transaction(() => chat.deleteThread({ taskId: w.taskId }, []));
      assert.deepEqual(
        [refused.reason, refused.next],
        [
          'work-in-flight',
          `The push of ${branch} to plain has no settled result. Choose Check on it under Writes with no result in Changes, or settle it yourself if Check cannot. Then delete the thread. ID ${id}.`,
        ],
      );
      return { ledger: w.states(), sent: 0 };
    },
    expect: { ledger: ['push unresolved'], sent: 0 },
  });
  await runRows(t, rows);
});

// Claim: a read of the remote, by Check, by a push or after a restart, only verifies a plain push
// or leaves it open with a line that says what it showed. It reads the push URLs the push went to,
// names a URL git rewrote, and verifies only when every one holds the commit. Only git's own
// answer to a push it ran refuses one: a rejection of this branch, or a fatal error that stops git
// before it sends, with one push URL. A push that lands verifies the earlier open pushes it holds.
test('a read only verifies a plain push or leaves it open, and only git refuses one', {
  timeout: 180_000,
}, async (t) => {
  const rows: Row[] = [];
  rows.push({
    name: 'a push left open on an earlier branch is read before a push of the next one',
    run: async (w) => {
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'before' }));
      const restarted = w.restart();
      w.acceptTo(`${branch}-2`);
      const next = await w.push(restarted, 'plain', { to: `${branch}-2` });
      assert.equal(next.outcome, 'applied', JSON.stringify(next));
      assert.match(
        String(restarted.ledger.get(onlyRow(w))?.lastError),
        /^feat\/ledger is not on plain now\. Choose Check/,
      );
      assert.equal(w.store.workInFlight(w.taskId), true, 'The open push keeps the thread.');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push unresolved', 'push committed'], sent: 1 },
  });
  rows.push({
    name: 'a push whose branch was rewritten past it stays open until the person settles it',
    chat: true,
    run: async (w) => {
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'after' }));
      git(w.root, 'push', '--quiet', '--force', w.plain, `${w.made('A rewrite.')}:${ref}`);
      // ls-remote lists this ref first, and only the exact ref is the branch.
      git(w.plain, 'update-ref', `refs/heads/a/${ref}`, w.commit);
      w.restart();
      const id = onlyRow(w);
      const chat = w.service();
      const settle = () =>
        w.store.transaction(() =>
          chat.settlePush({
            effectId: id,
            outcome: 'applied',
            confirm: 'explicit',
            note: 'Seen on the remote.',
          }),
        );
      assert.equal(settle().reason, 'remote-write-not-checked', 'Settle waits for a read.');
      // One Check of a row runs at a time.
      const [read, second] = await Promise.all([
        chat.reconcilePush({ effectId: id }),
        chat.reconcilePush({ effectId: id }),
      ]);
      assert.equal(second.reason, 'push-checking');
      assert.equal(read.reason, 'push-unresolved', JSON.stringify(read));
      assert.match(read.next ?? '', /A later push may have moved it/);
      const again = await chat.reconcilePush({ effectId: id });
      assert.deepEqual(
        [again.reason, again.next],
        ['push-unchanged', 'CrewKite checked plain again. Nothing changed.'],
      );
      assert.equal(w.store.workInFlight(w.taskId), true);
      assert.equal(settle().outcome, 'applied');
      assert.equal(settle().reason, 'remote-write-not-unknown', 'A push settles once.');
      assert.equal(w.store.workInFlight(w.taskId), false);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push settled'], sent: 1 },
  });
  for (const acceptedSince of [false, true])
    rows.push({
      name: `a push the branch still holds below later commits is verified${acceptedSince ? ', with a later commit accepted since' : ''}`,
      run: async (w) => {
        await assert.rejects(w.push(w.journal(), 'plain', { crash: 'after' }));
        const later = w.made('A later push.', w.commit);
        git(w.root, 'push', '--quiet', w.plain, `${later}:${ref}`);
        if (acceptedSince) w.acceptTo(branch, later);
        const restarted = w.restart();
        const read = await reconcilePush(w.host(restarted), onlyRow(w));
        assert.equal(read.result.next, `plain shows the push of ${branch}.`);
        assert.deepEqual(w.thread().pushes, [{ branch, remote: 'plain', commit: w.commit }]);
        // The accepted commit is on the remote now, so Changes stops offering Push for it. A later
        // accepted commit still needs its own push.
        assert.equal(w.thread().lastPush?.commit, acceptedSince ? undefined : w.commit);
        return { ledger: w.states(), sent: w.pushes.length };
      },
      expect: { ledger: ['push verified'], sent: 1 },
    });
  rows.push({
    name: 'a push whose branch is still where the thread last pushed it stays open',
    run: async (w) => {
      const effects = w.journal();
      assert.equal((await w.push(effects, 'plain')).outcome, 'applied');
      const id = w.openPush(effects, w.made('Never landed.'));
      await reconcilePush(w.host(effects), id);
      assert.match(
        String(effects.ledger.get(id)?.lastError),
        /^feat\/ledger on plain does not hold [0-9a-f]{12} now\. It is at [0-9a-f]{12}, where this thread last pushed it\./,
      );
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push committed', 'push unresolved'], sent: 1 },
  });
  rows.push({
    name: 'a push is read where it went: the push URL, apart from the fetch URL',
    run: async (w) => {
      const pushed = `${w.plain}-push`;
      git(w.root, 'init', '--quiet', '--bare', pushed);
      git(w.root, 'remote', 'set-url', '--push', 'plain', pushed);
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'after' }));
      const restarted = w.restart();
      assert.equal((await reconcilePush(w.host(restarted), onlyRow(w))).result.outcome, 'applied');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push verified'], sent: 1 },
  });
  for (const after of ['checked', 'pushed', 'gone', 'removed'] as const)
    rows.push({
      name: `a push is read at the URL it went to after the remote ${after === 'removed' ? 'is removed' : `moves, then is ${after}`}`,
      run: async (w) => {
        await assert.rejects(w.push(w.journal(), 'plain', { crash: 'after' }));
        const moved = `${w.plain}-moved`;
        git(w.root, 'init', '--quiet', '--bare', moved);
        if (after === 'removed') git(w.root, 'remote', 'remove', 'plain');
        else git(w.root, 'remote', 'set-url', 'plain', moved);
        if (after === 'gone' || after === 'removed')
          rmSync(w.plain, { recursive: true, force: true });
        const restarted = w.restart();
        if (after === 'pushed') {
          // The landed push went to the old URL, so it is not the lease for the new one.
          assert.equal((await w.push(restarted, 'plain')).outcome, 'applied');
          assert.equal(w.tip(moved), w.commit);
          return { ledger: w.states(), sent: w.pushes.length };
        }
        const read = await reconcilePush(w.host(restarted), onlyRow(w));
        if (after === 'checked') assert.equal(w.thread().pushes, undefined);
        else
          assert.match(
            read.result.next ?? '',
            after === 'gone'
              ? /^The push URLs of plain changed since this push, so CrewKite read the ones it pushed to\. CrewKite could not read plain\./
              : /^CrewKite could not read plain\. Choose Check/,
          );
        return { ledger: w.states(), sent: w.pushes.length };
      },
      expect:
        after === 'checked'
          ? { ledger: ['push verified'], sent: 1 }
          : after === 'pushed'
            ? { ledger: ['push verified', 'push committed'], sent: 2 }
            : { ledger: ['push unresolved'], sent: 1 },
    });
  rows.push({
    name: 'a read that git sends to another URL proves nothing, so the push goes out again',
    run: async (w) => {
      const mirror = `${w.plain}-mirror`;
      git(w.root, 'init', '--quiet', '--bare', mirror);
      // The mirror holds the commit too, and still a read of it proves nothing about the push URL.
      git(w.root, 'push', '--quiet', mirror, `${w.commit}:${ref}`);
      git(w.root, 'config', 'remote.plain.url', 'ck-alias');
      git(w.root, 'config', `url.${w.plain}.pushInsteadOf`, 'ck-alias');
      git(w.root, 'config', `url.${mirror}.insteadOf`, w.plain);
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'after' }));
      assert.equal(w.tip(w.plain), w.commit);
      const restarted = w.restart();
      const read = await reconcilePush(w.host(restarted), onlyRow(w));
      assert.match(
        read.result.next ?? '',
        new RegExp(
          `git reads ${literal(mirror)} in place of ${literal(w.plain)}, so a read cannot show this push\\. Settle it yourself once you have checked ${literal(w.plain)}\\.`,
        ),
      );
      // So a push goes out, and git finds the commit there.
      assert.equal((await w.push(restarted, 'plain')).outcome, 'applied');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push verified', 'push committed'], sent: 2 },
  });
  for (const password of ['s3cr3t-t0ken', "it's-s3cr3t", 's3cr3t@home'])
    rows.push({
      name: `a push URL with the password ${password} is printed without it`,
      run: async (w) => {
        const secret = `https://probe:${password}@git.example.invalid/shop.git`;
        git(w.root, 'config', `url.${w.plain}.insteadOf`, secret);
        const effects = w.journal();
        const id = w.openPush(effects, w.commit, [secret]);
        await reconcilePush(w.host(effects), id);
        const line = String(effects.ledger.get(id)?.lastError);
        assert.match(line, /in place of https:\/\/git\.example\.invalid\/shop\.git,/);
        assert.doesNotMatch(line, /s3cr3t|probe/);
        return { ledger: w.states(), sent: w.pushes.length };
      },
      expect: { ledger: ['push unresolved'], sent: 0 },
    });
  rows.push({
    name: 'with two push URLs a read that finds the push on one leaves it open',
    run: async (w) => {
      const mirror = `${w.plain}-mirror`;
      git(w.root, 'init', '--quiet', '--bare', mirror);
      for (const url of [w.plain, mirror])
        git(w.root, 'remote', 'set-url', '--add', '--push', 'plain', url);
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'after' }));
      git(mirror, 'update-ref', '-d', ref);
      const restarted = w.restart();
      const read = await reconcilePush(w.host(restarted), onlyRow(w));
      assert.match(read.result.next ?? '', /plain has 2 push URLs/);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: 'a tip the project does not have leaves the push open and says to fetch it',
    run: async (w) => {
      await assert.rejects(w.push(w.journal(), 'plain', { crash: 'after' }));
      const tree = execFileSync('git', ['mktree'], {
        cwd: w.plain,
        env: environment,
        encoding: 'utf8',
        input: '',
      }).trim();
      const foreign = git(
        w.plain,
        '-c',
        'user.name=Teammate',
        '-c',
        'user.email=teammate@example.invalid',
        'commit-tree',
        tree,
        '-m',
        'Pushed from another clone.',
      );
      git(w.plain, 'update-ref', ref, foreign);
      const restarted = w.restart();
      const read = await reconcilePush(w.host(restarted), onlyRow(w));
      assert.match(read.result.next ?? '', /which this project does not have\. Fetch it/);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: 'a Check that finds no project reads nothing and arms no settle',
    run: async (w) => {
      const effects = w.journal();
      const id = w.openPush(effects, w.commit);
      const read = await reconcilePush({ ...w.host(effects), projectRoot: () => undefined }, id);
      assert.deepEqual([read.result.reason, read.open], ['project-not-found', false]);
      return { ledger: w.states(), sent: 0 };
    },
    expect: { ledger: ['push unresolved'], sent: 0 },
  });
  rows.push({
    name: 'a push already on the remote records a verified row and sends nothing',
    run: async (w) => {
      const effects = w.journal();
      w.openPush(effects, w.made('Pushed from elsewhere.'));
      git(w.root, 'push', '--quiet', w.plain, `${w.commit}:${ref}`);
      assert.equal((await w.push(effects, 'plain')).outcome, 'already-applied');
      // Without the row, the next push would lease on nothing the thread recorded.
      assert.deepEqual(w.thread().pushes, [{ branch, remote: 'plain', commit: w.commit }]);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push unresolved', 'push verified'], sent: 0 },
  });
  rows.push({
    name: 'a push that lands verifies an earlier open push it builds on, sent to the same URLs',
    run: async (w) => {
      const effects = w.journal();
      w.openPush(effects, w.commit);
      // A push that went to another URL is not shown by this one.
      const elsewhere = `${w.plain}-elsewhere`;
      git(w.root, 'init', '--quiet', '--bare', elsewhere);
      w.openPush(effects, w.commit, [elsewhere]);
      const older = w.made('Pushed by the thread before.');
      git(w.root, 'push', '--quiet', w.plain, `${older}:${ref}`);
      w.lease(older);
      // The branch moved between the read and the push, so the read leaves the row open.
      const between = w.made('Seen only by the read.');
      const next = w.made('The next accept.', w.commit);
      w.acceptTo(branch, next);
      const pushed = await w.push(effects, 'plain', {
        sending: next,
        answer: (args) =>
          args[0] === 'ls-remote' && args[1] !== '--get-url'
            ? { code: 0, stdout: `${between}\t${ref}\n`, stderr: '' }
            : undefined,
      });
      assert.equal(pushed.outcome, 'applied', JSON.stringify(pushed));
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push verified', 'push unresolved', 'push committed'], sent: 1 },
  });
  rows.push({
    name: "git's own rejection of the branch refuses the push",
    run: async (w) => {
      // The thread leases on a commit the remote never had, so git turns the push away.
      w.lease(w.made('Never on the remote.'));
      const effects = w.journal();
      assert.equal((await w.push(effects, 'plain')).outcome, 'blocked');
      assert.match(
        String(effects.ledger.get(onlyRow(w))?.lastError),
        /^! \[rejected\] +[0-9a-f]{40} -> feat\/ledger \(stale info\)$/,
      );
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push refused'], sent: 1 },
  });
  const unreachable =
    "fatal: unable to access 'https://git.example.invalid/shop.git/': Could not resolve host: git.example.invalid";
  const to = 'To /srv/git/shop.git';
  const failed = "error: failed to push some refs to '/srv/git/shop.git'";
  // Two answers real git gave for a push that landed: the remote's receive-pack died after it took
  // the push, once alone and once after a pre-push hook printed a fatal line of its own.
  const died = [
    'send-pack: unexpected disconnect while reading sideband packet',
    'error: error in sideband demultiplexer',
    "error: git-receive-pack '/srv/git/shop.git' died of signal 9",
    to,
    `   260d299..0218236  0218236e775f6a0c1698e00a447a1804dfbeaed2 -> ${branch}`,
    failed,
  ];
  const sshRefused = [
    'git@git.example.invalid: Permission denied (publickey).',
    'fatal: Could not read from remote repository.',
    '',
    'Please make sure you have the correct access rights',
    'and the repository exists.',
  ];
  // A hook's To and rejection lines with git's own answer lost after them, as real git printed it
  // over http and to a file remote whose receive-pack died once the ref was committed. This hook
  // pushes the same commit to a mirror by its hash, so its rejection names that commit too.
  // CrewKite pushes `<commit>:<ref>`, so git's report names the whole commit. Each row's world puts
  // its own commit in place of this word.
  const pushed = 'PUSHED';
  const hookReport = [
    'To backup.example.invalid:shop.git',
    ` ! [rejected]        ${pushed} -> ${branch} (fetch first)`,
    'error: failed to push some refs to backup',
  ];
  for (const [name, stderr, code, urls, state] of [
    ['one push URL that git could not reach', unreachable, 128, 1, 'refused'],
    ['two push URLs, the second unreachable', unreachable, 128, 2, 'unresolved'],
    ['one push URL, with git killed by CrewKite', unreachable, null, 1, 'unresolved'],
    [
      'one push URL that hung up',
      'fatal: the remote end hung up unexpectedly',
      128,
      1,
      'unresolved',
    ],
    [
      'one push URL whose receive-pack died after it took the push',
      died.join('\n'),
      1,
      1,
      'unresolved',
    ],
    [
      'one push URL after a pre-push hook printed a fatal line',
      [
        "fatal: unable to access 'https://upstream.example.invalid/shop.git/': Could not resolve host: upstream.example.invalid",
        ...died,
      ].join('\n'),
      1,
      1,
      'unresolved',
    ],
    ['one push URL whose ssh key was refused', sshRefused.join('\n'), 128, 1, 'refused'],
    // git prints its trailer only when its first read from the remote fails.
    ...[
      'ERROR: Repository not found.',
      'ERROR: Permission to crew-kite/demo-shop.git denied to probe.',
      'ssh: connect to host git.example.invalid port 22: Operation timed out',
      'kex_exchange_identification: read: Connection reset by peer',
    ].map(
      (line) =>
        [
          `one push URL whose remote said ${line}`,
          [line, ...sshRefused.slice(1)].join('\n'),
          128,
          1,
          'refused',
        ] as const,
    ),
    [
      'one push URL that landed after an ssh refusal and its trailer',
      [...sshRefused, to, ` * [new branch]      ${pushed} -> ${branch}`, failed].join('\n'),
      1,
      1,
      'unresolved',
    ],
    [
      'one push URL whose git hung up after a hook printed an ssh refusal and its trailer',
      [
        'ssh: connect to host vault.example.invalid port 22: Connection refused',
        ...sshRefused.slice(1),
        'fatal: the remote end hung up unexpectedly',
      ].join('\n'),
      128,
      1,
      'unresolved',
    ],
    [
      "one push URL whose git rejected the branch after a hook's own report",
      [...hookReport, to, ` ! [rejected]        ${pushed} -> ${branch} (stale info)`, failed].join(
        '\n',
      ),
      1,
      1,
      'refused',
    ],
    [
      'one push URL whose remote turned away a tag named like the branch',
      [
        'remote: error: hook declined to update refs/tags/feat/ledger',
        to,
        ` * [new branch]      ${pushed} -> ${branch}`,
        ` ! [remote rejected] ${branch} -> ${branch} (hook declined)`,
        failed,
      ].join('\n'),
      1,
      1,
      'unresolved',
    ],
    [
      'one push URL whose host key was refused',
      ['Host key verification failed.', ...sshRefused.slice(1)].join('\n'),
      128,
      1,
      'refused',
    ],
    [
      'one http push URL after a hook printed To and a rejection',
      [
        "fatal: Authentication failed for 'https://vault.example.invalid/'",
        "fatal: unable to access 'https://vault.example.invalid/': Could not resolve host: vault.example.invalid",
        ...hookReport,
        'error: RPC failed; curl 52 Empty reply from server',
        'send-pack: unexpected disconnect while reading sideband packet',
        'fatal: the remote end hung up unexpectedly',
        'Everything up-to-date',
      ].join('\n'),
      1,
      1,
      'unresolved',
    ],
    [
      'one file push URL whose receive-pack died after a hook printed To and a rejection',
      [
        ...hookReport,
        'send-pack: unexpected disconnect while reading sideband packet',
        'fatal: the remote end hung up unexpectedly',
      ].join('\n'),
      128,
      1,
      'unresolved',
    ],
    [
      'one push URL whose pre-receive hook declined it',
      [to, ` ! [remote rejected] ${pushed} -> ${branch} (pre-receive hook declined)`, failed].join(
        '\n',
      ),
      1,
      1,
      'refused',
    ],
    [
      'two push URLs, one rejecting the branch',
      [to, ` ! [rejected]        ${pushed} -> ${branch} (stale info)`, failed].join('\n'),
      1,
      2,
      'unresolved',
    ],
    [
      'a rejection of another branch',
      [to, ` ! [rejected]        ${pushed} -> feat/other (stale info)`, failed].join('\n'),
      1,
      1,
      'unresolved',
    ],
    [
      "a pre-push hook's own To and rejection lines before git's",
      [
        'To /srv/git/hook-mirror.git',
        ` ! [rejected]        ${pushed} -> ${branch} (stale info)`,
        to,
        failed,
      ].join('\n'),
      1,
      1,
      'unresolved',
    ],
    [
      "a pre-push hook that failed with a line like git's rejection, and no To line",
      [` ! [rejected]        ${pushed} -> ${branch} (stale info)`, failed].join('\n'),
      1,
      1,
      'unresolved',
    ],
    [
      "lines from a hook or a helper that read like git's",
      [
        to,
        'remote: fatal: could not resolve host cache.example.invalid',
        `remote:  ! [rejected] 0123abc -> ${branch} (hook)`,
        'warning: credential helper: Permission denied',
        failed,
      ].join('\n'),
      128,
      1,
      'unresolved',
    ],
  ] as const)
    rows.push({
      name: `a failed push to ${name} ends ${state}`,
      run: async (w) => {
        if (urls === 2)
          for (const url of [w.plain, `${w.plain}-mirror`])
            git(w.root, 'remote', 'set-url', '--add', '--push', 'plain', url);
        const answer = await w.push(w.journal(), 'plain', {
          answer: (args) =>
            args[0] === 'push'
              ? { code, stdout: '', stderr: stderr.replaceAll(pushed, w.commit) }
              : undefined,
        });
        assert.equal(answer.outcome, 'blocked');
        if (name.includes('declined'))
          assert.equal(answer.reason, `plain declined the push of ${branch}.`);
        return { ledger: w.states(), sent: w.pushes.length };
      },
      expect: { ledger: [`push ${state}`], sent: 0 },
    });
  rows.push({
    name: 'the remote is read once more only where it shows the commit at every push URL',
    run: async (w) => {
      const mirror = `${w.plain}-mirror`;
      git(w.root, 'init', '--quiet', '--bare', mirror);
      for (const url of [w.plain, mirror])
        git(w.root, 'remote', 'set-url', '--add', '--push', 'plain', url);
      const effects = w.journal();
      w.openPush(effects, w.commit, [w.plain, mirror]);
      git(w.root, 'push', '--quiet', w.plain, `${w.commit}:${ref}`);
      // One URL shows the commit and the other does not, so the push goes out.
      assert.equal((await w.push(effects, 'plain')).outcome, 'applied');
      assert.equal(w.tip(mirror), w.commit);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push verified', 'push committed'], sent: 1 },
  });
  rows.push({
    name: "a failed push's line is git's own, past the trailer, and never a hook's",
    run: async (w) => {
      for (const stderr of [
        ['Host key verification failed.', ...sshRefused.slice(1)],
        [
          'ssh: connect to host git.example.invalid port 22: Connection refused',
          ...sshRefused.slice(1),
        ],
        sshRefused.slice(1),
        [
          "fatal: unable to access 'https://vault.example.invalid/': Could not resolve host: vault.example.invalid",
          'ERROR: Repository not found.',
          ...sshRefused.slice(1),
        ],
        // Last, since a later push reads an open row again and changes its line.
        ['sh: /var/log/push-hook.log: Permission denied', 'Everything up-to-date'],
      ])
        await w.push(w.journal(), 'plain', {
          answer: (args) =>
            args[0] === 'push' ? { code: 1, stdout: '', stderr: stderr.join('\n') } : undefined,
        });
      assert.deepEqual(
        w.store.db
          .prepare('SELECT last_error AS line FROM effect_ledger ORDER BY rowid')
          .all()
          .map((row) => row.line),
        [
          'Host key verification failed.',
          'ssh: connect to host git.example.invalid port 22: Connection refused',
          'fatal: Could not read from remote repository.',
          'ERROR: Repository not found.',
          'git push ended without a result.',
        ],
      );
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: {
      ledger: ['push refused', 'push refused', 'push refused', 'push refused', 'push unresolved'],
      sent: 0,
    },
  });
  rows.push({
    name: 'a read whose URL git cannot name proves nothing, so a push to that URL waits',
    run: async (w) => {
      const effects = w.journal();
      w.openPush(effects, w.commit);
      const answer = await w.push(effects, 'plain', {
        answer: (args) =>
          args[1] === '--get-url'
            ? { code: 128, stdout: '', stderr: 'fatal: bad config' }
            : undefined,
      });
      assert.equal(answer.reason, 'remote-unreadable');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 0 },
  });
  rows.push({
    name: 'a push git rejects in German is refused, since git answers CrewKite in English',
    run: async (w) => {
      git(w.root, 'push', '--quiet', w.plain, `${w.made('Someone else.')}:${ref}`);
      const answer = await w.push(w.journal(), 'plain', { language: 'de_DE.UTF-8' });
      assert.equal(answer.reason, `${branch} changed on plain since you last saw it.`);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push refused'], sent: 1 },
  });
  rows.push({
    name: 'a push that lands beside a tag named like the branch, which the remote declines, stays open',
    run: async (w) => {
      followTag(w, w.plain);
      assert.equal((await w.push(w.journal(), 'plain')).outcome, 'blocked');
      assert.equal(w.tip(w.plain), w.commit);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: "a push that lands while a hook's child prints an ssh refusal after git ended stays open",
    endsReceiver: true,
    run: async (w) => {
      hookScript(join(w.plain, 'hooks', 'post-receive'), 'kill -9 $PPID');
      hookScript(join(w.root, '.git', 'hooks', 'pre-push'), lateLine(sshRefused.join('\\n')));
      assert.equal((await w.push(w.journal(), 'plain')).outcome, 'blocked');
      assert.equal(w.tip(w.plain), w.commit);
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push unresolved'], sent: 1 },
  });
  rows.push({
    name: 'a git that cannot start refuses the push, since nothing was sent',
    run: async (w) => {
      const answer = await w.push(w.journal(), 'plain', {
        answer: (args) => (args[0] === 'push' ? null : undefined),
      });
      assert.equal(answer.reason, 'git-missing');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: ['push refused'], sent: 0 },
  });
  rows.push({
    name: 'a remote with more than 16 push URLs is not pushed',
    run: async (w) => {
      for (let n = 0; n < 17; n++)
        git(w.root, 'remote', 'set-url', '--add', '--push', 'plain', `${w.plain}-${n}`);
      assert.equal((await w.push(w.journal(), 'plain')).reason, 'remote-too-many-urls');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: [], sent: 0 },
  });
  rows.push({
    name: 'a settle while git still runs says so and keeps the whole note',
    chat: true,
    run: async (w) => {
      const live = liveGroup(t);
      const effects = w.journal();
      const id = w.openPush(effects, w.made('Still sending.'));
      effects.ledger.setProcess(id, live.group);
      const chat = w.service();
      assert.equal((await chat.reconcilePush({ effectId: id })).reason, 'push-running');
      const note = 'plain shows feat/ledger at an older commit from the teammate. '
        .repeat(4)
        .trim();
      const settled = w.store.transaction(() =>
        chat.settlePush({ effectId: id, outcome: 'not-applied', confirm: 'explicit', note }),
      );
      assert.equal(settled.outcome, 'applied');
      assert.equal(
        effects.ledger.get(id)?.lastError,
        `You checked the remote and marked this push as not sent. Its git was still running and may land it. ${note}`,
      );
      return { ledger: w.states(), sent: 0 };
    },
    expect: { ledger: ['push settled'], sent: 0 },
  });
  for (const shared of [true, false])
    rows.push({
      name: `a push ${shared ? 'waits' : 'goes out'} when an open push of its branch with a URL it ${shared ? 'shares' : 'does not share'} cannot be read`,
      run: async (w) => {
        const gone = join(w.root, '..', 'gone.git');
        const effects = w.journal();
        if (shared) {
          // The open push is another thread's, so the line names that thread.
          const other = w.ids('tsk');
          w.store.transaction(() => w.store.put('task', other, 0, { ...w.task, id: other }));
          effects.ledger.record({
            id: effects.ledger.id(),
            kind: 'push',
            taskId: other,
            subject: `plain ${ref}`,
            authority: {
              read: 'remote-ref',
              remote: 'plain',
              ref,
              commit: w.commit,
              urls: [w.plain, gone],
            },
            state: 'unresolved',
          });
        } else w.openPush(effects, w.commit, [gone]);
        const answer = await w.push(effects, 'plain');
        if (shared)
          assert.deepEqual(
            [answer.reason, answer.next],
            [
              'remote-unreadable',
              `A push of ${branch} from the thread Older work has no result, and plain could not be read to settle it. Choose Check on it or settle it under Writes with no result in Changes, then push again.`,
            ],
          );
        else assert.equal(answer.outcome, 'applied');
        return { ledger: w.states(), sent: w.pushes.length };
      },
      expect: shared
        ? { ledger: [], sent: 0 }
        : { ledger: ['push unresolved', 'push committed'], sent: 1 },
    });
  rows.push({
    name: "a push waits while another thread's push of its branch still runs",
    run: async (w) => {
      const live = liveGroup(t);
      const other = w.ids('tsk');
      w.store.transaction(() => w.store.put('task', other, 0, { ...w.task, id: other }));
      const { ledger } = w.journal();
      const id = ledger.id();
      ledger.record({
        id,
        kind: 'push',
        taskId: other,
        subject: `plain ${ref}`,
        authority: { read: 'remote-ref', remote: 'plain', ref, commit: w.commit, urls: [w.plain] },
        state: 'unresolved',
      });
      ledger.setProcess(id, live.group);
      assert.equal((await w.push(w.journal(), 'plain')).reason, 'push-running');
      return { ledger: w.states(), sent: w.pushes.length };
    },
    expect: { ledger: [], sent: 0 },
  });
  rows.push({
    name: "a cut in git's output drops the line it lands in",
    run: async (w) => {
      const folder = join(w.root, '..', 'loud');
      mkdirSync(folder);
      // 70 000 bytes on one line, then git's own last line.
      writeProgram(
        join(folder, programName('git')),
        `#!/bin/sh\n/usr/bin/head -c 70000 /dev/zero | /usr/bin/tr '\\0' x >&2\necho >&2\necho 'fatal: the last line' >&2\nexit 128\n`,
        0o700,
      );
      const ran = await toolRunner({ PATH: folder })('git', [], w.root);
      assert.equal(ran?.stderr, 'fatal: the last line\n');
      return { ledger: w.states(), sent: 0 };
    },
    expect: { ledger: [], sent: 0 },
  });
  await runRows(t, rows);
});

// Claim: a webhook row follows the receiver's answer and carries its ID on every try. A post the
// controller stopped during is never called done and never posted again, and start prunes webhook
// rows that have not changed for 30 days.
test('a webhook row follows the receiver, carries its ID on every try, and is pruned when old', {
  timeout: 180_000,
}, async (t) => {
  const rows: Row[] = [];
  for (const point of ['before', 'after'] as const)
    rows.push({
      name: `webhook, crash ${point} the post goes out`,
      run: async (w) => {
        let hits = 0;
        const { ledger } = w.journal();
        // Before: the row commits and the controller stops before fetch. After: the post went out
        // and the controller stops before the receiver answers.
        const notifier = new WebhookNotifier({
          address: () => 'https://hooks.example.invalid/crew',
          fetch: () => {
            hits += 1;
            return new Promise(() => {});
          },
          now: () => new Date(w.clock.now()),
          log: () => {},
          ledger: {
            id: () => ledger.id(),
            advance: (...args) => ledger.advance(...args),
            record: (entry) => {
              ledger.record(entry);
              if (point === 'before') throw stopped();
            },
          },
        });
        notifier.notify({ kind: 'finished', taskId: w.taskId, line: 'Ledger: reply finished' });
        w.restart();
        return { ledger: w.states(), sent: hits };
      },
      expect: { ledger: ['webhook unresolved'], sent: point === 'after' ? 1 : 0 },
    });
  for (const status of [200, 404, 408, 429, 503])
    rows.push({
      name: `a webhook post the receiver answers ${status}`,
      run: async (w) => {
        const keys: string[] = [];
        const notifier = new WebhookNotifier({
          address: () => 'https://hooks.example.invalid/crew',
          fetch: async (_url, init) => {
            keys.push(new Headers(init?.headers).get('idempotency-key') ?? '');
            return new Response('', { status });
          },
          now: () => new Date(w.clock.now()),
          log: () => {},
          ledger: w.journal().ledger,
        });
        notifier.notify({ kind: 'finished', taskId: w.taskId, line: 'Ledger: reply finished' });
        for (let n = 0; n < 100 && w.states()[0] === 'webhook dispatched'; n++)
          await new Promise((resolve) => setImmediate(resolve));
        // Every try carries the row's ID.
        assert.deepEqual([...new Set(keys)], [onlyRow(w)]);
        return { ledger: w.states(), sent: keys.length };
      },
      expect:
        status === 200
          ? { ledger: ['webhook acknowledged'], sent: 1 }
          : status === 404
            ? { ledger: ['webhook refused'], sent: 1 }
            : { ledger: ['webhook unresolved'], sent: 2 },
    });
  rows.push({
    name: 'a webhook post for a thread that is gone names no thread',
    run: async (w) => {
      let hits = 0;
      const notifier = new WebhookNotifier({
        address: () => 'https://hooks.example.invalid/crew',
        fetch: async () => {
          hits += 1;
          return new Response('', { status: 200 });
        },
        now: () => new Date(w.clock.now()),
        log: () => {},
        ledger: w.journal().ledger,
      });
      notifier.notify({ kind: 'finished', taskId: w.ids('tsk'), line: 'Ledger: reply finished' });
      const posted = () => w.store.db.prepare('SELECT kind,state,task_id FROM effect_ledger').all();
      for (let n = 0; n < 100 && posted()[0]?.state !== 'acknowledged'; n++)
        await new Promise((resolve) => setImmediate(resolve));
      return {
        ledger: posted().map((row) => `${row.kind} ${row.state} ${row.task_id}`),
        sent: hits,
      };
    },
    expect: { ledger: ['webhook acknowledged null'], sent: 1 },
  });
  rows.push({
    name: 'start prunes webhook rows that have not changed for 30 days',
    run: async (w) => {
      const { ledger } = w.journal();
      const post = (state: 'acknowledged' | 'unresolved' | 'dispatched' | 'refused') =>
        ledger.record({
          id: ledger.id(),
          kind: 'webhook',
          taskId: w.taskId,
          subject: 'event finished',
          authority: { read: 'receipt' },
          state,
        });
      post('acknowledged');
      post('unresolved');
      post('dispatched');
      w.clock.advance(31 * 86_400_000);
      post('refused');
      w.restart();
      return { ledger: w.states(), sent: 0 };
    },
    // A post still dispatched is never pruned. Start makes it unresolved.
    expect: { ledger: ['webhook unresolved', 'webhook refused'], sent: 0 },
  });
  await runRows(t, rows);
});
