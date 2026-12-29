// A throwaway project, a bare repository in GitHub's place and a gh that answers from it. Nothing
// here reaches a network: git fetches and pushes a folder, and gh is a script that reads it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type ChatCatalogRead,
  type ChatCrew,
  type ChatFamily,
  type ChatThread,
  type Command,
  type CommandResult,
  DEFAULT_LANDING_POLICY,
  type Landing,
  type LandingPolicy,
  type OrganizationRead,
  type Project,
  type Task,
} from '@crewkite/contracts';
import { createDemoFixtures, createTestIds, DEMO_TIME } from '@crewkite/testkit';
import { type ChatScriptStep, createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { ArtifactFiles } from '../artifacts/index.ts';
import type { ChatAdapter } from '../chat/adapter.ts';
import { toolRunner } from '../chat/git.ts';
import { openSandbox } from '../chat/sandbox-test-support.ts';
import { ChatService } from '../chat/service.ts';
import { type awayFor, familyEntry } from '../chat/service-test-support.ts';
import { RemoteEffects } from '../github/effects.ts';
import type { Sandbox } from '../host/sandbox.ts';
import { installedTools } from '../store/controller-fixture.ts';
import { Store } from '../store/index.ts';
import { type LandingCommand, LandingService } from './service.ts';

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: 'Fixture owner',
      GIT_AUTHOR_EMAIL: 'owner@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture owner',
      GIT_COMMITTER_EMAIL: 'owner@example.invalid',
      GIT_AUTHOR_DATE: '2026-09-22T14:00:00Z',
      GIT_COMMITTER_DATE: '2026-09-22T14:00:00Z',
    },
  }).trim();

/** What the pretend GitHub holds besides the branches of the bare repository. */
export type Hub = {
  /** The checks the base requires. */
  required: string[];
  /** Check runs by commit, by `main` for the tip of the base, or by `*` for any other commit. */
  checks: Record<
    string,
    { name: string; status?: string; conclusion?: string | null; app?: string }[]
  >;
  reviews: { user: { login: string }; state: string }[];
  mergeable: string;
  pulls: {
    number: number;
    branch: string;
    base: string;
    title: string;
    body: string;
    state: string;
  }[];
  run: { status: string; conclusion: string | null };
  log: string;
  /** A commit that reaches the base right before the next merge. */
  race?: string;
  /** Paths gh fails on, as `METHOD path-part`. */
  down: string[];
  /** The commit's workflow has jobs it has not listed yet. */
  queued?: boolean;
  /** What the dependency review says between any two commits. */
  packages?: object[];
  /** A merge GitHub makes and never answers. */
  silent?: boolean;
};

const script = `#!${realpathSync(process.execPath)}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const argv = process.argv.slice(2);
const body = argv.indexOf('--input');
const input = body < 0 ? null : JSON.parse(readFileSync(argv[body + 1], 'utf8'));
const method = argv[argv.indexOf('--method') + 1];
const path = argv.at(-1).replace(/\\?.*$/, '');
const file = join(__dirname, 'hub.json');
const hub = JSON.parse(readFileSync(file, 'utf8'));
const log = join(__dirname, 'calls.jsonl');
appendFileSync(log, JSON.stringify({ method, path, input }) + '\\n');
// The call a test asked to act on: it stops here until the test lets it go on.
const at = existsSync(join(__dirname, 'stop.json')) ? JSON.parse(readFileSync(join(__dirname, 'stop.json'), 'utf8')) : null;
const met = at && path.includes(at.part) &&
  readFileSync(log, 'utf8').split('\\n').slice(at.from).filter((line) => line && JSON.parse(line).path.includes(at.part)).length === at.nth;
const stop = () => {
  writeFileSync(join(__dirname, 'here'), '');
  while (!existsSync(join(__dirname, 'go'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  Object.assign(hub, JSON.parse(readFileSync(file, 'utf8')));
};
if (met && method === 'GET') stop();
const git = (...args) => execFileSync('git', ['--git-dir', hub.bare, ...args], { encoding: 'utf8', env: {
  PATH: process.env.PATH, GIT_AUTHOR_NAME: 'Hub', GIT_AUTHOR_EMAIL: 'hub@example.invalid',
  GIT_COMMITTER_NAME: 'Hub', GIT_COMMITTER_EMAIL: 'hub@example.invalid' } }).trim();
const say = (value) => { process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value)); process.exit(0); };
const fail = (status, message) => {
  process.stdout.write(JSON.stringify({ message, status: String(status) }));
  process.stderr.write('gh: ' + message + ' (HTTP ' + status + ')\\n');
  process.exit(1);
};
if (hub.down.some((entry) => { const [verb, part] = entry.split(' '); return verb === method && path.includes(part); }))
  fail(502, 'Server Error');
const repo = '/repos/crew-kite/demo-shop';
const rest = path.slice(repo.length + 1).split('/').map(decodeURIComponent);
const tip = (branch) => git('rev-parse', 'refs/heads/' + branch);
const save = () => writeFileSync(file, JSON.stringify(hub));
const show = (pull) => ({
  number: pull.number, state: pull.state, merged: pull.merged === true, merge_commit_sha: pull.merge_commit_sha ?? null, title: pull.title, body: pull.body, draft: false,
  mergeable_state: hub.mergeable, head: { ref: pull.branch, sha: tip(pull.branch) }, base: { ref: pull.base },
  html_url: 'https://github.com/crew-kite/demo-shop/pull/' + pull.number,
});
const runs = (sha) => (hub.checks[sha] ?? (sha === tip('main') ? hub.checks.main : null) ?? hub.checks['*'] ?? []).map((run, index) => ({
  id: 100 + index, name: run.name, head_sha: sha, status: run.status ?? 'completed',
  conclusion: run.conclusion === undefined ? 'success' : run.conclusion, app: { id: 15368, slug: run.app ?? 'github-actions' },
}));
if (method === 'POST' && rest[0] === 'pulls') {
  const pull = { number: 7 + hub.pulls.length, branch: input.head, base: input.base, title: input.title, body: input.body, state: 'open' };
  hub.pulls.push(pull); save(); say(show(pull));
}
if (rest[0] === 'pulls' && rest.length === 1) say(hub.pulls.map(show));
if (rest[0] === 'pulls') {
  const pull = hub.pulls.find((entry) => entry.number === Number(rest[1]));
  if (!pull) fail(404, 'Not Found');
  if (rest[2] === 'reviews') say(hub.reviews);
  if (rest[2] === 'merge') {
    if (input.sha !== tip(pull.branch)) fail(409, 'Head branch was modified. Review and try the merge again.');
    if (hub.race) git('update-ref', 'refs/heads/' + pull.base, hub.race);
    const before = tip(pull.base);
    const tree = git('merge-tree', '--write-tree', before, input.sha).split('\\n')[0];
    const sha = git('commit-tree', tree, '-p', before, '-m', pull.title);
    git('update-ref', 'refs/heads/' + pull.base, sha, before);
    pull.state = 'closed'; pull.merged = true; pull.merge_commit_sha = sha; save();
    if (met) stop();
    if (hub.silent) fail(502, 'Server Error');
    say({ sha, merged: true, message: 'Pull Request successfully merged' });
  }
  say(show(pull));
}
if (rest[0] === 'branches') say({
  name: rest[1], commit: { sha: tip(rest[1]) }, protected: true,
  protection: { enabled: true, required_status_checks: { enforcement_level: 'everyone', contexts: hub.required, checks: [] } },
});
if (rest[0] === 'rules') say([]);
if (rest[0] === 'commits' && rest[2] === 'check-runs') { const list = runs(rest[1]); say({ total_count: list.length, check_runs: list }); }
if (rest[0] === 'commits' && rest[2] === 'check-suites') {
  const list = runs(rest[1]);
  const open = hub.queued || list.some((run) => run.status !== 'completed');
  say({ total_count: 1, check_suites: [{ id: 1, status: open ? 'in_progress' : 'completed', latest_check_runs_count: list.length }] });
}
if (rest[0] === 'commits' && rest[2] === 'status') say({ sha: rest[1], state: 'pending', statuses: [] });
if (rest[0] === 'dependency-graph') say(hub.packages ?? []);
if (rest[0] === 'actions' && rest[1] === 'jobs') say(hub.log);
if (rest[0] === 'actions' && rest[3] === 'dispatches') say({ workflow_run_id: 9001, run_url: 'https://api.github.com/x', html_url: 'https://github.com/x' });
if (rest[0] === 'actions' && rest[1] === 'runs') say({ id: Number(rest[2]), ...hub.run });
fail(404, 'No answer for ' + method + ' ' + path);
`;

type Script = readonly (readonly ChatScriptStep[])[];
/** One turn that writes files and ends with a line. */
export const writes = (files: Record<string, string>, text = 'Done.'): ChatScriptStep[] => [
  ...Object.entries(files).map(([path, content], index) => ({
    kind: 'tool' as const,
    callId: `write-${index}`,
    toolKind: 'edit' as const,
    title: `Edit ${path}`,
    write: { path, content },
  })),
  { kind: 'text', itemId: 'reply', chunks: [text] },
];
export const says = (text: string): ChatScriptStep[] => [
  { kind: 'text', itemId: 'reply', chunks: [text] },
];
export const CLEAN = says('I read every change.\n\nFindings: 0');

export const SUM = 'export const total = (items) => items.reduce((sum, item) => sum + item, 0);\n';
export const pick = (family: ChatFamily) =>
  ({ family, model: `${family}-model`, effort: 'default' }) as const;
const CREW: ChatCrew = {
  name: 'Landing crew',
  members: [
    { role: 'builder', selection: pick('openai') },
    { role: 'reviewer', selection: pick('anthropic') },
  ],
};
/** How long a landing waits on its thread. The endings it hears come first, so no test runs it. */
const THREAD_POLL = 15_000;
/** How long a landing waits on another one's files. The end of that one comes first as well. */
const FILES_POLL = 5 * 60_000;

export async function landingWorld(
  t: TestContext,
  options: {
    policy?: Partial<LandingPolicy>;
    builder: Script;
    reviewer?: Script;
    crew?: ChatCrew;
    /** The reviewer's provider also takes an API connection. */
    api?: boolean;
    /** Percent left on the reviewer's provider. */
    reviewerLeft?: number | null;
    files?: Record<string, string>;
    flightMode?: 'manual' | 'balanced' | 'glide';
    title?: string;
    /** Holds the checks. Without one a sandbox that lets everything through stands in. */
    sandbox?: (directory: string) => Sandbox;
    /** The rules an organization signed for the computer. A test can change them on the way. */
    organization?: () => OrganizationRead | null;
    /** The log of that organization. A post that failed is tried again when the test says so. */
    log?: typeof fetch;
    /** What each draw for a spot check says, and no after that. Without these it is left to chance. */
    draws?: boolean[];
    /** A time away the test starts and ends. */
    away?: ReturnType<typeof awayFor>;
  },
) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ck-landing-')));
  // A service can still write as it closes. Release each resource in reverse order, even if setup fails.
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(directory, { recursive: true, force: true }));
  const sandbox = options.sandbox?.(directory) ?? openSandbox().sandbox;
  cleanup.defer(() => sandbox.close());
  const root = join(directory, 'demo-shop');
  const bare = join(directory, 'hub.git');
  git(directory, 'init', '--quiet', '--bare', '--initial-branch=main', bare);
  git(directory, 'init', '--quiet', '--initial-branch=main', root);
  // Git can repack in the background after the test has ended.
  for (const folder of [bare, root]) git(folder, 'config', 'maintenance.auto', 'false');
  const base: Record<string, string> = {
    'src/total.mjs': 'export const total = (items) => items.length;\n',
    'test/total.test.mjs': "import '../src/total.mjs';\n// An empty order costs nothing.\n",
    'verify.mjs': `import { total } from './src/total.mjs';\nif (total([1, 2]) !== 3) {\n  console.error('total([1, 2]) is ' + total([1, 2]));\n  process.exit(1);\n}\n`,
    ...options.files,
  };
  const put = (folder: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), content);
    }
  };
  put(root, base);
  git(root, 'config', 'user.name', 'Fixture owner');
  git(root, 'config', 'user.email', 'owner@example.invalid');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'feat: start');
  git(root, 'push', '--quiet', bare, 'main');
  git(root, 'remote', 'add', 'origin', 'https://github.com/crew-kite/demo-shop.git');
  git(root, 'remote', 'set-url', '--push', 'origin', bare);

  // Another person's work on the base, pushed from a clone of their own.
  const elsewhere = join(directory, 'elsewhere');
  const pushToMain = (files: Record<string, string>) => {
    if (!existsSync(elsewhere))
      git(directory, 'clone', '--quiet', '--config', 'maintenance.auto=false', bare, elsewhere);
    git(elsewhere, 'pull', '--quiet', '--ff-only', bare, 'main');
    put(elsewhere, files);
    git(elsewhere, 'add', '.');
    git(elsewhere, 'commit', '--quiet', '-m', 'feat: something else');
    git(elsewhere, 'push', '--quiet', bare, 'HEAD:main');
    return git(elsewhere, 'rev-parse', 'HEAD');
  };

  const bin = join(directory, 'gh-bin');
  mkdirSync(bin);
  writeProgram(join(bin, programName('gh')), script, 0o700);
  const hubFile = join(bin, 'hub.json');
  const hub = (patch: Partial<Hub> = {}): Hub => {
    const now = existsSync(hubFile) ? JSON.parse(readFileSync(hubFile, 'utf8')) : { bare };
    const next = { ...now, ...patch };
    writeFileSync(hubFile, JSON.stringify(next));
    return next;
  };
  hub({
    required: ['verify'],
    checks: { '*': [{ name: 'verify' }] },
    reviews: [],
    mergeable: 'clean',
    pulls: [],
    run: { status: 'completed', conclusion: 'success' },
    log: 'total([1, 2]) is 2\n',
    down: [],
  });
  const calls = (): { method: string; path: string; input: Record<string, unknown> | null }[] =>
    existsSync(join(bin, 'calls.jsonl'))
      ? readFileSync(join(bin, 'calls.jsonl'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];

  // Time moves a millisecond per reading and as far as each wait asks for.
  let time = Date.parse(DEMO_TIME);
  const now = () => new Date(++time).toISOString();
  const ids = createTestIds(DEMO_TIME);
  // The first thread comes from the fixtures, whose ids start from the same count.
  const otherIds = createTestIds(DEMO_TIME, 1n << 32n);
  const store = new Store(join(directory, 'state.sqlite'));
  cleanup.defer(() => store.close());
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  const fixtures = createDemoFixtures(DEMO_TIME);
  const project: Project = { id: fixtures.task.projectId, name: 'demo-shop', revision: 0 };
  const task: Task = { ...fixtures.task, title: options.title ?? 'Sum the order total' };
  store.transaction(() => {
    store.put('project', project.id, 0, project);
    store.put('task', task.id, 0, task);
  });
  const taskId = task.id;
  options.away?.on({ store, clock: { now } });
  mkdirSync(join(directory, 'user'));
  const effects = new RemoteEffects({
    store,
    home: directory,
    now,
    id: () => ids('rfx'),
    projectPath: () => root,
    environment: {
      HOME: join(directory, 'user'),
      PATH: `${bin}${delimiter}${installedTools(directory, 'git')}`,
    },
    changed: (_taskId, change) => {
      if (change.state === 'applied') landing.wrote(change.id);
    },
  });
  cleanup.defer(() => effects.close());
  const openai = createScriptedChatAdapter({ family: 'openai', turns: options.builder });
  const anthropic = createScriptedChatAdapter({
    family: 'anthropic',
    turns: options.reviewer ?? [CLEAN],
  });
  const families: ChatCatalogRead['families'] = [
    familyEntry('openai', 80, null, DEMO_TIME),
    familyEntry(
      'anthropic',
      options.reviewerLeft === undefined ? 80 : options.reviewerLeft,
      null,
      DEMO_TIME,
    ),
  ];
  const run = toolRunner();
  const notices: { kind: string; line: string }[] = [];
  // A landing parked before its next look at a step, so a test can act between two looks.
  let park: { step: Landing['step']; here: () => void } | null = null;
  let parked: (() => void) | null = null;
  let landing: LandingService;
  /** The next tries of the organization's log. */
  const retries: { work: () => void; milliseconds: number }[] = [];
  /** The shares that were asked for, one per draw. */
  const drawn: number[] = [];
  const startService = () =>
    new ChatService({
      store,
      artifacts: new ArtifactFiles(join(directory, 'artifacts')),
      home: directory,
      now,
      id: (prefix) => (prefix === 'trn' ? `trn_${ids('msg').slice(4)}` : ids(prefix)),
      emit: (type, id, revision, payload) =>
        store.append({
          protocol: 1,
          id: ids('evt'),
          at: now(),
          taskId: id,
          revision,
          type,
          payload,
        }),
      adapters: new Map<ChatFamily, ChatAdapter>([
        ['openai', openai],
        ['anthropic', options.api ? { ...anthropic, connectionModes: ['api'] } : anthropic],
      ]),
      resolveEnvironment: () => ({}),
      projectPath: () => root,
      resolveSelection: (_taskId, value) => value ?? null,
      catalog: () => ({ families }),
      remoteEffects: effects,
      // The project's origin is a github.com address. Its fetches read the folder instead.
      fetches: (tool, args, cwd, started) =>
        run(
          tool,
          args.map((arg) => (arg === 'origin' ? bare : arg)),
          cwd,
          started,
        ),
      notice: (event) => landing.heard(event),
      attemptEnded: (attempt) => landing.attemptEnded(attempt),
      sandbox,
      ...(options.away ? { away: options.away.deps } : {}),
      landingSites: (projectId) => landing.sites(projectId),
      budgetSpent: (event) => landing.budgetSpent(event),
      filesHeld: (id, files) => landing.filesHeld(id, files),
    });
  let service = startService();
  cleanup.defer(() => service.close());
  const startLanding = () =>
    new LandingService({
      store,
      home: join(directory, 'crewkite'),
      threads: () => service,
      effects: () => effects,
      identity: () => ({ name: 'Fixture owner', email: 'owner@example.invalid' }),
      projectPath: () => root,
      now,
      id: () => ids('msg').slice(4),
      workers: () => false,
      sandbox,
      organization: () => options.organization?.() ?? null,
      log: {
        fetch: options.log ?? (() => Promise.reject(new Error('No test posts by accident.'))),
        schedule: (work, milliseconds) => {
          retries.push({ work, milliseconds });
          return () => {};
        },
      },
      away: options.away?.away ?? { record: () => null, passOpened: () => {} },
      ...(options.draws && {
        draw: (oneIn: number) => {
          drawn.push(oneIn);
          return options.draws?.[drawn.length - 1] ?? false;
        },
      }),
      schedule: (work, milliseconds) => {
        if (milliseconds === THREAD_POLL) return () => {};
        if (milliseconds === FILES_POLL && landing.records.allRunning().some((one) => one.behind))
          return () => {};
        let live = true;
        const look = () => {
          if (!live) return;
          time += milliseconds;
          work();
        };
        const go = () => {
          if (!live) return;
          if (!park || landings().at(-1)?.step !== park.step) return look();
          parked = look;
          park.here();
          park = null;
        };
        const handle = setImmediate(go);
        return () => {
          live = false;
          clearImmediate(handle);
        };
      },
      notice: (event) => {
        options.away?.away.heard(event);
        notices.push({ kind: event.kind, line: event.line });
      },
    });
  landing = startLanding();
  cleanup.defer(() => landing.close());

  /** A command from the app's window, or with false from a terminal. */
  const command = (
    name: LandingCommand['command'],
    payload: object,
    fromWindow = true,
  ): CommandResult =>
    store.transaction(() =>
      landing.command({ command: name, payload } as LandingCommand, fromWindow),
    );
  const act = (work: (effects: (() => void)[]) => CommandResult) => {
    const after: (() => void)[] = [];
    const result = store.transaction(() => work(after));
    for (const effect of after) effect();
    return result;
  };
  // Where changes merge a scanner is needed. This one lets every change through.
  const scanner = join(directory, 'scanner', programName('scan'));
  mkdirSync(dirname(scanner));
  writeProgram(scanner, `#!${realpathSync(process.execPath)}\n`, 0o700);
  const policy: LandingPolicy = {
    ...DEFAULT_LANDING_POLICY,
    level: 'merge',
    checks: ['node verify.mjs'],
    scanner: { path: scanner, sha256: null },
    ...options.policy,
  };
  /** Saves as the card does: its question names the repository the remote names right then. */
  const save = (next: LandingPolicy = policy, fromWindow = true) => {
    const { data } = command('ReadLanding', { projectId: project.id, remote: next.remote });
    const repository = data?.kind === 'landing' ? data.repository : null;
    return command(
      'SetLandingPolicy',
      { projectId: project.id, policy: { ...next, repository }, confirm: 'explicit' },
      fromWindow,
    );
  };
  if (policy.level !== 'off') assert.equal(save().outcome, 'applied', JSON.stringify(save()));
  const configured = act(() =>
    service.configure({
      taskId,
      crew: options.crew ?? CREW,
      flightMode: options.flightMode ?? 'glide',
      permissionPolicy: 'allow-all',
    }),
  );
  assert.equal(configured.outcome, 'applied', configured.next);

  /** Resolves on the thread event `match` accepts. Subscribe before what causes it. */
  const thread = (match: (thread: ChatThread) => boolean) =>
    new Promise<ChatThread>((resolve) => {
      const stop = store.subscribe((event) => {
        if (event.type !== 'chat.thread' || !match(event.payload as ChatThread)) return;
        stop();
        resolve(event.payload as ChatThread);
      });
    });
  const ENDED = ['landed', 'held', 'stopped'];
  /** Resolves on the end of the next landing, or of the one that runs. */
  const ended = async (): Promise<Landing> => {
    const before = new Set(
      landings().flatMap(({ id, state }) => (ENDED.includes(state) ? [id] : [])),
    );
    await thread(
      ({ landing: shown }) => !!shown?.id && !before.has(shown.id) && ENDED.includes(shown.state),
    );
    return landings().at(-1) as Landing;
  };
  /** Resolves once `check` holds. For what no event tells, such as a place in line. */
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  /** Another thread of the project with the same crew. Its turns come from the same scripts. */
  const beside = (title: string, crew?: ChatCrew) => {
    const other: Task = { ...task, id: otherIds('tsk'), title };
    store.transaction(() => store.put('task', other.id, 0, other));
    const ready = act(() =>
      service.configure({
        taskId: other.id,
        crew: crew ?? options.crew ?? CREW,
        flightMode: options.flightMode ?? 'glide',
        permissionPolicy: 'allow-all',
      }),
    );
    assert.equal(ready.outcome, 'applied', ready.next);
    const last = () => landing.records.ofThread(other.id).at(-1);
    return {
      taskId: other.id,
      landing: last,
      shown: () => service.landingFacts(other.id)?.thread.landing,
      events: () => landing.records.events(last()?.id ?? '').map(({ text }) => text),
      send: (text: string) => assert.equal(send(text, other.id).outcome, 'applied'),
      ended: async (): Promise<Landing> => {
        await until(() => ENDED.includes(last()?.state ?? ''));
        return last() as Landing;
      },
    };
  };
  /** Resolves once the crew of a thread that lands nothing is done. */
  const finished = async () => {
    const before = service.landingFacts(taskId)?.thread.crewChain?.builderTurnId;
    await thread(
      ({ crewChain }) => crewChain?.step === 'finished' && crewChain.builderTurnId !== before,
    );
    await new Promise((resolve) => setImmediate(resolve));
  };
  const landings = () => landing.records.ofThread(taskId);
  const { selection } = (options.crew ?? CREW).members.find(({ role }) => role === 'builder') ?? {
    selection: pick('openai'),
  };
  const send = (text: string, to = taskId) =>
    act((after) =>
      service.sendMessage(
        {
          taskId: to,
          text,
          role: 'assistant',
          attachments: [],
          files: [],
          selection,
        },
        after,
      ),
    );
  const work = async (text = 'Sum the order.') => {
    const end = ended();
    assert.equal(send(text).outcome, 'applied');
    return end;
  };
  return {
    act,
    bare,
    beside,
    calls,
    command,
    directory,
    drawn,
    effects,
    ended,
    finished,
    events: (id: string) => landing.records.events(id).map(({ text }) => text),
    /** Lets time go by, then has the running landing look at itself. */
    pass: (minutes: number) => {
      time += minutes * 60_000;
      landing.heard({ kind: 'limit', taskId });
    },
    /** The computer sleeps through a wait, so its timer comes that much late. */
    sleep: (minutes: number) => {
      time += minutes * 60_000;
    },
    /** Resolves once the landing waits at `step`, and leaves it there until `release`. */
    parkAt: (step: Landing['step']) =>
      new Promise<void>((resolve) => {
        park = { step, here: resolve };
      }),
    hub,
    landing: () => landing,
    landings,
    main: () => git(bare, 'rev-parse', 'refs/heads/main'),
    notices,
    now,
    openai,
    anthropic,
    policy,
    project,
    pushToMain,
    retries,
    release: () => {
      const go = parked;
      parked = null;
      go?.();
    },
    /** Closes both services and starts new ones on the same store, as a restart does. */
    restart: async () => {
      landing.close();
      await service.close();
      service = startService();
      service.recover();
      landing = startLanding();
      landing.recover();
    },
    root,
    /**
     * Stops gh at the `nth` call from now to a path with `part`, a merge once it is made. Resolves
     * when it stands there, to what lets it go on.
     */
    stopAt: async (part: string, nth = 1): Promise<() => void> => {
      for (const name of ['here', 'go']) rmSync(join(bin, name), { force: true });
      writeFileSync(join(bin, 'stop.json'), JSON.stringify({ part, nth, from: calls().length }));
      while (!existsSync(join(bin, 'here'))) await new Promise((resolve) => setTimeout(resolve, 5));
      return () => {
        rmSync(join(bin, 'stop.json'));
        writeFileSync(join(bin, 'go'), '');
      };
    },
    save,
    send: (text: string) => send(text),
    service: () => service,
    store,
    taskId,
    thread,
    until,
    undo: (payload: Extract<Command, { command: 'UndoLanding' }>['payload']) =>
      landing.undo(payload),
    work,
    writes: () => calls().filter(({ method }) => method !== 'GET'),
  };
}
