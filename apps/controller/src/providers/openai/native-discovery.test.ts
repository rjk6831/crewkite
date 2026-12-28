import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { assertMode } from '@crewkite/client/path-mode';
import { setMode } from '@crewkite/testkit/program';
import { spawnCheckChild as spawn } from '../../host/check-ownership.ts';
import { CLOSE_GRACE_MS, signalGroup } from '../../host/process-group.ts';
import { groupAbsent } from '../../host/worker.ts';
import { OpenAiDiscovery } from './discovery.ts';
import {
  type NativePhase,
  nativeDiscoveryArguments,
  nativeDiscoveryEnvironment,
  prepareCodexHome,
  startNativeDiscovery,
  startNativeTask,
} from './native-discovery.ts';

test('the owned client home follows installed state and refuses unsafe paths before creating provider data', (t) => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-provider-home-')));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  for (const kind of [
    'installed',
    'source',
    'default',
    'shared root',
    'shared providers',
    'shared client',
    'linked providers',
    'linked parent',
    'mismatched root',
    'newer schema',
  ]) {
    const person = join(temporary, kind);
    mkdirSync(person, { mode: 0o700 });
    const root = join(person, 'state with spaces');
    const installed = kind !== 'source' && kind !== 'default';
    const source: NodeJS.ProcessEnv = {
      HOME: person,
      CODEX_HOME: join(person, 'personal-client'),
      ...(kind === 'default' ? {} : { CREWKITE_HOME: join(root, 'home') }),
      ...(installed
        ? {
            CREWKITE_PROFILE: join(root, 'profile'),
            CREWKITE_INSTALLED_STATE_ROOT:
              kind === 'mismatched root' ? join(person, 'other') : root,
          }
        : {}),
    };
    const stateRoot = installed
      ? root
      : kind === 'source'
        ? join(root, 'home')
        : join(person, '.crewkite');
    const expected = join(stateRoot, 'providers/openai/codex-home');
    if (kind.startsWith('shared')) {
      const shared =
        kind === 'shared root'
          ? root
          : kind === 'shared providers'
            ? join(root, 'providers')
            : expected;
      mkdirSync(shared, { recursive: true, mode: 0o700 });
      setMode(shared, 0o755);
    }
    if (kind === 'linked providers') {
      mkdirSync(root, { mode: 0o700 });
      symlinkSync(person, join(root, 'providers'));
    }
    if (kind === 'linked parent') symlinkSync(person, root);
    if (kind === 'newer schema') {
      mkdirSync(join(root, 'home'), { recursive: true, mode: 0o700 });
      const database = new DatabaseSync(join(root, 'home/state.sqlite'));
      database.exec('PRAGMA user_version=999');
      database.close();
    }
    const valid = ['installed', 'source', 'default'].includes(kind);
    const run = () => {
      const environment = nativeDiscoveryEnvironment(source);
      assert.equal(environment.CODEX_HOME, expected);
      assert.equal(environment.CREWKITE_INSTALLED_STATE_ROOT, source.CREWKITE_INSTALLED_STATE_ROOT);
      return prepareCodexHome(environment);
    };
    if (valid) {
      assert.equal(run(), expected);
      for (const part of ['providers', 'providers/openai', 'providers/openai/codex-home'])
        assertMode(join(stateRoot, part), 0o700);
    } else {
      assert.throws(
        run,
        kind === 'newer schema' ? /newer controller/ : /private|links|does not match/,
      );
      if (kind !== 'shared client') assert.equal(existsSync(expected), false, kind);
    }
    assert.equal(existsSync(join(person, 'personal-client')), false);
  }
});

const fixture = `
const { createInterface } = require('node:readline');
const { spawn } = require('node:child_process');
const mode = process.argv[1];
if (process.argv[2] === 'features') {
  const keys = ['plugins', 'remote_plugin', 'apps', 'hooks', 'multi_agent'];
  process.stdout.write('guardianv2.thread_context  stable  true\\n' + keys.filter(key => mode !== 'feature-missing' || key !== 'hooks')
    .map(key => key + '  stable  ' + (mode === 'feature-enabled' && key === 'plugins' ? 'true' : 'false')).join('\\n') + '\\n');
  process.exit(0);
}
if (mode === 'stubborn') process.on('SIGTERM', () => {});
const config = {
  model_provider: 'openai', service_tier: 'default', approval_policy: 'on-request',
  openai_base_url: '', chatgpt_base_url: 'https://chatgpt.com/backend-api/',
  features: { plugins: false, remote_plugin: false, apps: false, hooks: false, multi_agent: false },
  approvals_reviewer: 'user', sandbox_mode: 'read-only', web_search: 'disabled',
  private: 'private-native-diagnostic', mcp_servers: {},
};
const replies = {
  initialize: { userAgent: 'private-native-diagnostic', platformFamily: 'unix', platformOs: 'fixture' },
  'account/read': { account: { type: 'chatgpt', planType: 'pro' }, requiresOpenaiAuth: true },
  'config/read': { config, origins: { private: 'private-native-diagnostic' } },
  'configRequirements/read': { requirements: mode === 'policy-change' ? { featureRequirements: { plugins: true } } : null },
  'account/rateLimits/read': { ordinaryUsageAllowed: true, rateLimits: {} },
  'model/list': {
    data: mode === 'empty-catalog' ? [] : [{
      id: 'native-model', model: 'native-model',
      supportedReasoningEfforts: [{ reasoningEffort: 'native-effort' }],
      defaultReasoningEffort: 'native-effort',
    }],
    nextCursor: null,
  },
};
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (!message.id) return;
  if (message.method === 'initialize' && (message.params.capabilities.explicitGatewayOauth !== true || message.params.capabilities.experimentalApi !== false)) process.exit(3);
  if (mode === 'invalid' || mode === 'stubborn') {
    if (mode === 'stubborn') spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'inherit' });
    process.stdout.write(JSON.stringify({ id: 99, method: 'auth/request', secret: 'private-native-diagnostic' }) + '\\n');
    return;
  }
  if (mode === 'oversized') return process.stderr.write(Buffer.alloc(1048577));
  if (mode.startsWith('flood:')) {
    const [stdout, stderr] = mode.split(':').slice(1).map(Number);
    return process.stderr.write(Buffer.alloc(stderr, 32), () =>
      process.stdout.write(Buffer.alloc(stdout, 32), () => process.exit(0)));
  }
  if (mode === 'truncated') return process.stdout.write('{"id":1');
  if (message.method === 'model/list' && mode === 'descendant')
    spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' });
  const notices = mode === 'notifications' && message.method === 'initialize' ?
    JSON.stringify({ method: 'configWarning', emittedAtMs: 1234, params: { summary: 'private-native-diagnostic', details: null } }) + '\\n' +
    JSON.stringify({ method: 'account/updated', emittedAtMs: 1234, params: { authMode: null, planType: null } }) + '\\n' +
    JSON.stringify({ method: 'remoteControl/status/changed', emittedAtMs: 1234, params: { status: 'disabled', serverName: 'private-native-diagnostic', installationId: 'private-native-diagnostic', environmentId: null } }) + '\\n' : '';
  process.stdout.write(JSON.stringify({ id: message.id, result: replies[message.method] }) + '\\n' + notices);
});
input.on('close', () => { if (mode !== 'stubborn' && mode !== 'trailing-partial') process.exit(mode === 'bad-exit' ? 1 : 0); });
if (mode === 'trailing-partial') process.stdin.on('end', () => { process.stdout.write('{', () => process.exit(0)); });
`;

// One stdout write of the requested size, ending in a newline, then wait for input to close.
const writer = `
process.stdout.write('x'.repeat(Number(process.argv[1]) - 1) + '\\n');
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
`;

test('native discovery returns metadata only after its owned process and descendants stop', async () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const root = mkdtempSync(resolve('internal/native-discovery-'));
  const sha256 = createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
  const owned: Array<{ child: ChildProcessWithoutNullStreams; closed: Promise<void> }> = [];
  const sourceEnvironment = {
    HOME: root,
    CODEX_HOME: resolve(root, 'native-auth'),
    PATH: process.env.PATH,
    OPENAI_API_KEY: 'private-native-diagnostic',
    OPENAI_BASE_URL: 'https://example.invalid',
    CODEX_REMOTE: 'https://example.invalid',
  };
  try {
    for (const mode of [
      'success',
      'notifications',
      'trailing-partial',
      'maximum-bound',
      'descendant',
      'empty-catalog',
      'invalid',
      'oversized',
      'stopped',
      'stubborn',
      'bad-exit',
      'launch',
      'truncated',
      'feature-enabled',
      'feature-missing',
      'policy-change',
    ]) {
      const directory = resolve(root, mode);
      mkdirSync(directory, { mode: 0o700 });
      let spawned = 0;
      const schedules: Array<() => void> = [];
      const handle = startNativeDiscovery(
        {
          executable: process.execPath,
          sha256,
          directory,
          repositoryRoot: root,
          environment: sourceEnvironment,
        },
        {
          timeoutMs: mode === 'maximum-bound' ? 60_000 : 5000,
          ...(mode === 'truncated'
            ? {
                schedule: (work: () => void, _milliseconds: number) => {
                  schedules.push(work);
                  return () => {};
                },
              }
            : {}),
          spawn: (executable, args, options) => {
            spawned++;
            assert.equal(executable, process.execPath);
            const phase = args.at(-1) === 'list' ? 'features' : 'discovery';
            assert.deepEqual(
              args,
              phase === 'features'
                ? [...nativeDiscoveryArguments(directory).slice(0, -3), 'features', 'list']
                : nativeDiscoveryArguments(directory),
            );
            // A fresh native database blocks initialization on saved-history backfill.
            // Keep the client's normal cache while retaining private logs and policy.
            assert.equal(
              args.some((argument) => argument.startsWith('sqlite_home=')),
              false,
            );
            for (const setting of [
              `log_dir=${JSON.stringify(resolve(directory, 'logs'))}`,
              'approval_policy="on-request"',
              'approvals_reviewer="user"',
              'sandbox_mode="read-only"',
              'web_search="disabled"',
              'features.plugins=false',
              'features.remote_plugin=false',
              'features.apps=false',
              'features.hooks=false',
              'features.multi_agent=false',
            ]) {
              assert.ok(args.includes(setting), `Missing native policy setting: ${setting}`);
            }
            assert.equal(options.detached, true);
            assert.equal(options.env.HOME, root);
            // The person's CODEX_HOME never reaches the client. CrewKite's own home does.
            assert.equal(
              options.env.CODEX_HOME,
              resolve(root, '.crewkite/providers/openai/codex-home'),
            );
            assert.equal(options.env.OPENAI_API_KEY, undefined);
            assert.equal(options.env.OPENAI_BASE_URL, undefined);
            assert.equal(options.env.CODEX_REMOTE, undefined);
            assert.equal(options.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED, '1');
            const child = spawn(
              mode === 'launch' ? resolve(directory, 'absent') : process.execPath,
              ['-e', fixture, mode, phase],
              options,
            );
            owned.push({
              child,
              closed: new Promise((resolve) => child.once('close', () => resolve())),
            });
            return child;
          },
        },
      );
      if (mode === 'stopped') handle.stop();
      if (mode === 'truncated') {
        // The deadline callback is injected; no wall-clock delay is needed to request stop.
        schedules[0]();
      }
      const result = await handle.result;
      assert.equal(
        spawned,
        ['stopped', 'launch', 'truncated', 'feature-enabled', 'feature-missing'].includes(mode)
          ? 1
          : 2,
        mode,
      );
      assert.equal(result.quiescent, true, mode);
      assert(Number.isSafeInteger(result.stdoutBytes) && result.stdoutBytes >= 0, mode);
      assert(Number.isSafeInteger(result.stderrBytes) && result.stderrBytes >= 0, mode);
      if (mode === 'feature-enabled' || mode === 'feature-missing')
        assert.equal(result.lastRequest, 'features-list', mode);
      if (mode === 'invalid' || mode === 'stubborn') {
        assert.equal(result.lastRequest, 'initialize', mode);
        assert.equal(result.refusedEnvelope?.kind, 'other-notification', mode);
        assert.equal(result.refusedEnvelope?.extraEnvelopeFields, true, mode);
        assert(!JSON.stringify(result.refusedEnvelope).includes('auth/request'), mode);
      }
      if (mode === 'policy-change')
        assert.equal(result.lastRequest, 'configRequirements/read', mode);
      if (mode === 'empty-catalog') {
        assert.equal(result.lastRequest, 'model/list', mode);
        assert.equal(result.reason, 'protocol', mode);
      }
      for (const group of handle.groups) if (group > 0) assert(groupAbsent(group), mode);
      assert(!JSON.stringify(result).includes('private-native-diagnostic'), mode);
      if (
        mode === 'success' ||
        mode === 'notifications' ||
        mode === 'maximum-bound' ||
        mode === 'descendant'
      ) {
        assert.equal(result.reason, null, mode);
        assert.equal(result.notifications, mode === 'notifications' ? 3 : 0);
        assert.equal(result.lastEnvelope, 'response');
        assert.equal(result.refusedEnvelope, null);
        assert.equal(result.metadata?.configuration?.model_provider, 'openai', mode);
      } else {
        assert.equal(result.metadata, null, mode);
        assert(result.reason, mode);
      }
      // A reader that names no bound keeps the one MiB default.
      if (mode === 'oversized') assert.equal(result.reason, 'output-limit', mode);
    }
    for (const mode of [
      'callback-stop',
      'callback-cutoff',
      'callback-deadline',
      'callback-async',
      'late-close',
      'before-marker',
    ]) {
      const directory = resolve(root, mode);
      mkdirSync(directory, { mode: 0o700 });
      const schedules: { milliseconds: number; work: () => void }[] = [];
      let clock = 0;
      let submissions = 0;
      let writes = 0;
      let ready!: () => void;
      const submitted = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let phase = 0;
      let sent = false;
      const handle = startNativeTask(
        {
          executable: process.execPath,
          sha256,
          directory,
          repositoryRoot: root,
          environment: sourceEnvironment,
        },
        {
          timeoutMs: 300_000,
          now: () => clock,
          schedule: (work, milliseconds) => {
            schedules.push({ work, milliseconds });
            return () => {};
          },
          onSubmitted: () => {
            submissions++;
            ready();
            if (mode === 'callback-stop') handle.stop();
            if (mode === 'callback-cutoff') clock = 298_000;
            if (mode === 'callback-deadline') clock = 300_000;
            if (mode === 'callback-async') return Promise.resolve();
          },
          spawn: (executable, args, options) => {
            const task = args.at(-1) !== 'list';
            const child = spawn(
              executable,
              ['-e', fixture, 'success', task ? 'task' : 'features'],
              options,
            );
            const write = child.stdin.write.bind(child.stdin);
            child.stdin.write = ((data: string | Uint8Array) => {
              for (const line of Buffer.from(data).toString().trim().split('\n'))
                if (JSON.parse(line).method === 'turn/start') writes++;
              return write(data);
            }) as typeof child.stdin.write;
            if (task && mode === 'late-close')
              child.once('close', () => {
                clock = 300_000;
              });
            owned.push({
              child,
              closed: new Promise((resolve) => child.once('close', () => resolve())),
            });
            return child;
          },
        },
        () => ({
          next: () => {
            if (sent || phase === 2) return null;
            sent = true;
            if (phase === 0)
              return Buffer.from(
                `${JSON.stringify({ id: 1, method: 'initialize', params: { capabilities: { explicitGatewayOauth: true, experimentalApi: false } } })}\n`,
              );
            if (mode === 'before-marker') {
              clock = 298_000;
              ready();
            }
            return Buffer.from(`${JSON.stringify({ id: 2, method: 'turn/start', params: {} })}\n`);
          },
          push: () => {
            phase++;
            sent = false;
          },
          finish: () => ({ completed: true }),
          get submitted() {
            return phase === 1 && sent;
          },
          get complete() {
            return phase === 2;
          },
          pendingRequest: 'turn/start',
          lastEnvelope: null,
          refusedEnvelope: null,
          notifications: 0,
        }),
      );
      await submitted;
      if (mode !== 'late-close')
        schedules
          .find((call) => call.milliseconds === (mode === 'callback-deadline' ? 0 : 250))
          ?.work();
      const result = await handle.result;
      assert.equal(submissions, mode === 'before-marker' ? 0 : 1, mode);
      assert.equal(writes, mode === 'late-close' ? 1 : 0, mode);
      assert.equal(
        result.reason,
        mode === 'callback-stop' ? 'stopped' : mode === 'callback-async' ? 'protocol' : 'deadline',
        mode,
      );
      assert.equal(result.metadata, null, mode);
      assert.equal(result.quiescent, true, mode);
      assert(handle.groups.every(groupAbsent), mode);
    }
    for (const mode of [
      'queued-close',
      'unobserved-close',
      'live-at-cutoff',
      'late-kill',
      'late-kill-reversed',
      'late-kill-near-deadline',
    ]) {
      const directory = resolve(root, mode);
      mkdirSync(directory, { mode: 0o700 });
      const schedules: Array<{ milliseconds: number; work: () => void; live: boolean }> = [];
      let capture = true;
      const ready = Promise.withResolvers<void>();
      let clock = 0;
      let phase = 0;
      let sent = false;
      let task: ChildProcessWithoutNullStreams | undefined;
      let closed: Promise<void> | undefined;
      let closeSeen = false;
      let callbackError: unknown;
      let onExit: (() => void) | undefined;
      const fire = (milliseconds: number) => {
        const row = schedules.find((row) => row.live && row.milliseconds === milliseconds);
        assert(row, `${mode}: pending ${milliseconds}ms callback`);
        row.live = false;
        row.work();
      };
      const handle = startNativeTask(
        {
          executable: process.execPath,
          sha256,
          directory,
          repositoryRoot: root,
          environment: sourceEnvironment,
        },
        {
          timeoutMs: 300_000,
          now: () => clock,
          schedule: (work, milliseconds) => {
            const row = { work, milliseconds, live: true };
            schedules.push(row);
            let timer: ReturnType<typeof setTimeout> | undefined;
            if (!capture) {
              const at = clock + milliseconds;
              timer = setTimeout(() => {
                row.live = false;
                clock = Math.max(clock, at);
                work();
              }, milliseconds);
            }
            return () => {
              row.live = false;
              clearTimeout(timer);
            };
          },
          onSubmitted: () => ready.resolve(),
          spawn: (executable, args, options) => {
            const isTask = args.at(-1) !== 'list';
            const child = spawn(
              executable,
              ['-e', fixture, 'success', isTask ? 'task' : 'features'],
              options,
            );
            const completed = new Promise<void>((resolve) =>
              child.once('close', () => {
                if (isTask) closeSeen = true;
                resolve();
              }),
            );
            owned.push({ child, closed: completed });
            if (isTask) {
              task = child;
              closed = completed;
              child.once('exit', () => onExit?.());
            }
            return child;
          },
        },
        () => ({
          next: () => {
            if (sent || phase >= 2) return null;
            sent = true;
            return Buffer.from(
              `${JSON.stringify(
                phase === 0
                  ? {
                      id: 1,
                      method: 'initialize',
                      params: {
                        capabilities: { explicitGatewayOauth: true, experimentalApi: false },
                      },
                    }
                  : { id: 2, method: 'turn/start', params: {} },
              )}\n`,
            );
          },
          push: () => {
            phase++;
            sent = false;
          },
          finish: () => ({ completed: true }),
          get submitted() {
            return phase === 1 && sent;
          },
          complete: false,
          pendingRequest: 'turn/start',
          lastEnvelope: null,
          refusedEnvelope: null,
          notifications: 0,
        }),
      );
      await ready.promise;
      assert(task);
      assert(closed);
      const child = task;
      handle.stop();
      if (mode === 'live-at-cutoff') {
        clock = 2000;
        assert.equal(groupAbsent(child.pid as number), false);
        fire(2000);
        assert.equal(
          schedules.some((row) => row.live && row.milliseconds === CLOSE_GRACE_MS),
          false,
        );
      } else if (mode.startsWith('late-kill')) {
        // A blocked loop runs an owned task's stop timers in one pass. Node runs one duration
        // list at a time, so an older 2000 ms list can reach the cutoff before the kill.
        clock = mode === 'late-kill-near-deadline' ? 299_500 : 2000;
        capture = false;
        for (const milliseconds of mode === 'late-kill-reversed'
          ? [250, 2000, 1000]
          : [250, 1000, 2000])
          fire(milliseconds);
      } else {
        onExit = () => {
          try {
            clock = 2000;
            assert.equal(closeSeen, false);
            assert(groupAbsent(child.pid as number));
            if (mode === 'queued-close') capture = false;
            fire(1000);
            fire(2000);
            if (mode === 'unobserved-close') {
              assert.equal(
                schedules.filter((row) => row.live && row.milliseconds === CLOSE_GRACE_MS).length,
                1,
              );
              fire(CLOSE_GRACE_MS);
            }
          } catch (error) {
            callbackError = error;
          }
        };
        fire(250);
      }
      const result = await handle.result;
      assert.ifError(callbackError);
      assert.equal(result.metadata, null, mode);
      const quiet = mode === 'queued-close' || mode.startsWith('late-kill');
      assert.equal(result.quiescent, quiet, mode);
      assert.equal(result.reason, quiet ? 'stopped' : 'ownership', mode);
      // Windows ends the group before this check looks, so nothing is left to wait for.
      if (mode === 'late-kill-near-deadline' && process.platform !== 'win32')
        assert(
          schedules.some((row) => row.milliseconds === 500),
          `${mode}: the late kill waits only until the deadline`,
        );
      if (mode === 'live-at-cutoff') child.stdin.end();
      await closed;
      assert(groupAbsent(child.pid as number));
      assert.deepEqual(await handle.result, result, `${mode}: late closure cannot heal a result`);
      assert.equal(
        schedules.some((row) => row.live),
        false,
        `${mode}: settlement cancels every timer`,
      );
    }
    // A task reader names its own bound, here above the one MiB default. The process may write
    // exactly that many bytes and is stopped by the next one.
    const bound = 1_572_864;
    for (const [mode, written, reason] of [
      ['output-at-bound', bound, null],
      ['output-past-bound', bound + 1, 'output-limit'],
    ] as const) {
      const directory = resolve(root, mode);
      mkdirSync(directory, { mode: 0o700 });
      let complete = false;
      const handle = startNativeTask(
        {
          executable: process.execPath,
          sha256,
          directory,
          repositoryRoot: root,
          environment: sourceEnvironment,
        },
        {
          timeoutMs: 300_000,
          // A stop gives the native interrupt 250 ms before it ends input. Run that step at once.
          // After a complete response the same delay only confirms the stop, so it stays pending.
          schedule: (work, milliseconds) => {
            if (milliseconds === 250 && !complete) queueMicrotask(work);
            return () => {};
          },
          onSubmitted: () => assert.fail('Output rows submit no native turn.'),
          spawn: (executable, args, options) => {
            const child = spawn(
              executable,
              args.at(-1) === 'list'
                ? ['-e', fixture, 'success', 'features']
                : ['-e', writer, String(written)],
              options,
            );
            owned.push({
              child,
              closed: new Promise((resolve) => child.once('close', () => resolve())),
            });
            return child;
          },
        },
        () => ({
          next: () => null,
          push: (bytes) => {
            complete = bytes.at(-1) === 10;
          },
          finish: () => ({ completed: true }),
          get complete() {
            return complete;
          },
          pendingRequest: 'turn/start',
          lastEnvelope: null,
          refusedEnvelope: null,
          notifications: 0,
          outputLimit: bound,
        }),
      );
      const result = await handle.result;
      assert.equal(result.reason, reason, mode);
      assert.equal(result.stdoutBytes, written, mode);
      assert.deepEqual(result.metadata, reason ? null : { completed: true }, mode);
      assert.equal(result.quiescent, true, mode);
      assert(handle.groups.every(groupAbsent), mode);
    }
    // A task transcript sets the byte bound for stdout and stderr together.
    const limit = 4096;
    for (const row of [
      { name: 'stdout over', stdout: limit + 1, stderr: 0, reason: 'output-limit' },
      { name: 'stderr over', stdout: 0, stderr: limit + 1, reason: 'output-limit' },
      { name: 'split over', stdout: limit / 2 + 1, stderr: limit / 2, reason: 'output-limit' },
      { name: 'split at limit', stdout: limit / 2, stderr: limit / 2, reason: null },
    ]) {
      const directory = resolve(root, `flood-${row.name.replace(' ', '-')}`);
      mkdirSync(directory, { mode: 0o700 });
      let sent = false;
      let pushed = false;
      const handle = startNativeTask(
        {
          executable: process.execPath,
          sha256,
          directory,
          repositoryRoot: root,
          environment: sourceEnvironment,
        },
        {
          timeoutMs: 10_000,
          onSubmitted: () => {},
          spawn: (executable, args, options) => {
            const child = spawn(
              executable,
              [
                '-e',
                fixture,
                `flood:${row.stdout}:${row.stderr}`,
                args.at(-1) === 'list' ? 'features' : 'task',
              ],
              options,
            );
            owned.push({
              child,
              closed: new Promise((resolve) => child.once('close', () => resolve())),
            });
            return child;
          },
        },
        () => ({
          outputLimit: limit,
          next: () => {
            if (sent) return null;
            sent = true;
            return Buffer.from(
              `${JSON.stringify({ id: 1, method: 'initialize', params: { capabilities: { explicitGatewayOauth: true, experimentalApi: false } } })}\n`,
            );
          },
          push: () => {
            pushed = true;
          },
          finish: () => ({ completed: true }),
          get complete() {
            return pushed;
          },
          pendingRequest: 'turn/start',
          lastEnvelope: null,
          refusedEnvelope: null,
          notifications: 0,
        }),
      );
      const result = await handle.result;
      assert.equal(result.reason, row.reason, row.name);
      assert.equal(result.quiescent, true, row.name);
      assert.deepEqual(result.metadata, row.reason ? null : { completed: true }, row.name);
      assert(handle.groups.every(groupAbsent), row.name);
    }
    const lifecycleCases = [
      { name: 'three phases', failure: '', sequence: -1 },
      ...['intent', 'owned', 'quiescent'].flatMap((failure) =>
        [0, 1, 2].map((sequence) => ({ name: `${failure}-${sequence}`, failure, sequence })),
      ),
      { name: 'stop during preparation ownership', failure: 'owned-stop', sequence: 1 },
      { name: 'stop during task ownership', failure: 'owned-stop', sequence: 2 },
      { name: 'async intent', failure: 'intent-async', sequence: 0 },
      { name: 'async ownership', failure: 'owned-async', sequence: 1 },
      { name: 'async closure', failure: 'quiescent-async', sequence: 1 },
      { name: 'cancel after features', failure: 'stop', sequence: 0 },
      { name: 'cancel after preparation', failure: 'stop', sequence: 1 },
    ];
    for (const entry of lifecycleCases) {
      const directory = resolve(root, entry.name);
      mkdirSync(directory, { mode: 0o700 });
      const trace: string[] = [];
      const groups: number[] = [];
      const ownedGroups = new Set<number>();
      const closedGroups = new Set<number>();
      let writesWithoutOwnership = 0;
      let stop: (() => void) | undefined;
      const checkpoint = (point: string, phase: NativePhase) => {
        trace.push(`${point}:${phase.sequence}`);
        if (entry.failure === point && entry.sequence === phase.sequence)
          throw new Error('Fixture persistence failure.');
        if (entry.failure === `${point}-async` && entry.sequence === phase.sequence)
          return Promise.resolve();
      };
      const start = () =>
        startNativeTask(
          {
            executable: process.execPath,
            sha256,
            directory,
            repositoryRoot: root,
            environment: sourceEnvironment,
          },
          {
            timeoutMs: 300_000,
            disableMcpServers: true,
            onSubmitted: () => assert.fail('Metadata fixtures submit no native turn.'),
            lifecycle: {
              beforePhase: (phase) => {
                assert.deepEqual(
                  phase.kind,
                  ['effective-features', 'metadata-preparation', 'app-server-task'][phase.sequence],
                );
                if (phase.sequence > 0)
                  assert.equal(trace.at(-1), `quiescent:${phase.sequence - 1}`);
                return checkpoint('intent', phase);
              },
              owned: (phase, group) => {
                assert.equal(trace.at(-1), `spawn:${phase.sequence}`);
                const pending = checkpoint('owned', phase);
                if (pending) return pending;
                ownedGroups.add(group);
                if (entry.failure === 'owned-stop' && entry.sequence === phase.sequence) stop?.();
              },
              quiescent: (phase, group) => {
                assert(closedGroups.has(group), 'closure follows closed process streams');
                assert(groupAbsent(group), 'closure follows process-group absence');
                const pending = checkpoint('quiescent', phase);
                if (pending) return pending;
                if (entry.failure === 'stop' && entry.sequence === phase.sequence) stop?.();
              },
            },
            spawn: (executable, args, options) => {
              const sequence = groups.length;
              assert.equal(trace.at(-1), `intent:${sequence}`);
              trace.push(`spawn:${sequence}`);
              assert(groups.every(groupAbsent), 'preceding phase has stopped before spawn');
              const child = spawn(
                executable,
                ['-e', fixture, 'success', args.at(-1) === 'list' ? 'features' : 'discovery'],
                options,
              );
              const group = child.pid as number;
              groups.push(group);
              const write = child.stdin.write.bind(child.stdin);
              child.stdin.write = ((data: string | Uint8Array) => {
                if (!ownedGroups.has(group)) writesWithoutOwnership++;
                assert(ownedGroups.has(group), 'ownership persists before protocol input');
                trace.push(`input:${sequence}`);
                return write(data);
              }) as typeof child.stdin.write;
              owned.push({
                child,
                closed: new Promise((resolve) =>
                  child.once('close', () => {
                    closedGroups.add(group);
                    resolve();
                  }),
                ),
              });
              return child;
            },
          },
          (remaining) =>
            new OpenAiDiscovery({
              now: () => 1,
              timeoutMs: Math.min(60_000, remaining),
              readConfiguration: true,
              configurationDirectory: directory,
            }),
        );
      if (entry.failure.startsWith('intent') && entry.sequence === 0) {
        assert.throws(start, /persistence failure|synchronously/, entry.name);
        assert.equal(groups.length, 0, entry.name);
        continue;
      }
      const handle = start();
      stop = handle.stop;
      const result = await handle.result;
      assert.equal(writesWithoutOwnership, 0, entry.name);
      if (entry.failure === 'owned-stop')
        assert.equal(trace.includes(`input:${entry.sequence}`), false, entry.name);
      assert(groups.every(groupAbsent), entry.name);
      assert.equal(result.quiescent, true, entry.name);
      assert.equal(
        groups.length,
        entry.failure === '' ? 3 : entry.sequence + (entry.failure.startsWith('intent') ? 0 : 1),
        entry.name,
      );
      if (entry.failure === '') {
        assert.equal(result.reason, null, entry.name);
        assert(result.metadata, entry.name);
        assert.equal(trace.at(-1), 'quiescent:2');
      } else {
        assert(result.reason, entry.name);
        assert.equal(result.metadata, null, entry.name);
      }
    }
    let spawned = false;
    assert.throws(
      () =>
        startNativeDiscovery(
          {
            executable: process.execPath,
            sha256: '0'.repeat(64),
            directory: root,
            repositoryRoot: resolve('internal'),
            environment: sourceEnvironment,
          },
          {
            timeoutMs: 1,
            spawn: () => {
              spawned = true;
              throw new Error('unexpected');
            },
          },
        ),
      /identity changed/,
    );
    assert.equal(spawned, false);
    assert.throws(
      () =>
        startNativeDiscovery(
          {
            executable: process.execPath,
            sha256,
            directory: root,
            repositoryRoot: resolve('internal'),
            environment: sourceEnvironment,
          },
          {
            timeoutMs: 60_001,
            spawn: () => {
              spawned = true;
              throw new Error('unexpected');
            },
          },
        ),
      /deadline is invalid/,
    );
    assert.equal(spawned, false);
    const publicDirectory = resolve(root, 'public');
    mkdirSync(publicDirectory, { mode: 0o755 });
    setMode(publicDirectory, 0o755);
    const linked = resolve(root, 'linked');
    symlinkSync(resolve(root, 'success'), linked, 'dir');
    for (const directory of [publicDirectory, linked]) {
      assert.throws(
        () =>
          startNativeDiscovery(
            {
              executable: process.execPath,
              sha256,
              directory,
              repositoryRoot: root,
              environment: sourceEnvironment,
            },
            {
              timeoutMs: 1,
              spawn: () => {
                spawned = true;
                throw new Error('unexpected');
              },
            },
          ),
        /private storage/,
      );
    }
    assert.equal(spawned, false);
  } finally {
    for (const { child } of owned) {
      const group = child.pid;
      if (group && Number.isSafeInteger(group) && !groupAbsent(group)) {
        try {
          signalGroup(group, 'SIGKILL');
        } catch {}
      }
    }
    let cancel!: ReturnType<typeof setTimeout>;
    const closed = await Promise.race([
      Promise.all(owned.map(({ closed }) => closed)).then(() => true),
      new Promise<false>((resolve) => {
        cancel = setTimeout(() => resolve(false), 2000);
      }),
    ]);
    clearTimeout(cancel);
    const absent = owned.every(({ child }) => !child.pid || groupAbsent(child.pid));
    if (closed && absent) rmSync(root, { recursive: true, force: true });
    assert(closed && absent, 'fixture cleanup must prove owned streams and groups absent');
  }
});

// How the last look after a stop reads a loop that other work held. `held` says where it was held:
// over the second a late kill gets, or before the check that would give it that second.
const lastLooks = [
  { name: 'a program that ended while the loop was held reads as stopped' },
  {
    name: 'a program that ended while the loop was held before the check reads as stopped',
    held: 'check',
  },
  { name: 'an answer written after the stop is not read as a result', last: 'answer' },
  {
    name: 'a finished answer whose program ends too late is no result',
    finished: true,
    reason: 'deadline',
  },
  {
    name: 'an end that cannot be recorded gives no result',
    finished: true,
    record: 'fails',
    reason: 'deadline',
  },
  {
    name: 'a program that is still there after the last look stays unknown',
    ends: false,
    reason: 'ownership',
  },
  {
    name: 'a program that is still there after a held check stays unknown',
    held: 'check',
    ends: false,
    reason: 'ownership',
  },
  {
    name: 'a stream that is still open after the last look stays unknown',
    leaves: true,
    atExit: 'answer',
    reason: 'ownership',
  },
  {
    name: 'a stream that is still open after a held check stays unknown',
    held: 'check',
    leaves: true,
    reason: 'ownership',
  },
] as Array<{
  name: string;
  held?: 'check';
  last?: string;
  atExit?: string;
  finished?: true;
  record?: 'fails';
  ends?: false;
  leaves?: true;
  reason?: 'deadline' | 'ownership';
}>;

// Every wait in these cases ends here. Together they stay below the limit of the test, and the
// programs end by themselves after it, even when nothing is left to stop them.
const LAST_LOOK_MS = 10_000;
const CLEANUP_MS = 5000;
const PROGRAM_MS = 30_000;

for (const row of lastLooks)
  test(row.name, {
    // Windows reports the end of a program from its helper, and there is no ps.
    skip: process.platform === 'win32',
    timeout: 20_000,
  }, async (t) => {
    mkdirSync(resolve('internal'), { recursive: true });
    const root = mkdtempSync(resolve('internal/native-last-look-'));
    const features = ['plugins', 'remote_plugin', 'apps', 'hooks', 'multi_agent']
      .map((name) => `${name} stable false`)
      .join('\n');
    // Separate a confirmed stop from a write at exit with stdout still open at the last look.
    const reply = row.last
      ? `process.stdin.once('data',()=>process.stdout.write(${JSON.stringify(row.last)}));`
      : '';
    // A write at exit can leave just stdout open after the group is gone.
    const helperError = row.atExit ? 'ignore' : 'inherit';
    const program = `setTimeout(()=>process.exit(1),${PROGRAM_MS});process.on('SIGTERM',()=>{require('node:fs').writeSync(1,${JSON.stringify(row.atExit ?? '')});process.exit(0)});${reply}${
      row.leaves
        ? `const helper=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},${PROGRAM_MS})'],{detached:true,stdio:['ignore','inherit','${helperError}']});require('node:fs').writeFileSync('helper',String(helper.pid));`
        : ''
    }process.stdout.write('ready')`;
    const rows: Array<{ milliseconds: number; work: () => void; live: boolean }> = [];
    const ready = Promise.withResolvers<void>();
    // A step that runs from a timer cannot throw into the test, so its error ends the next wait.
    const broken = Promise.withResolvers<never>();
    broken.promise.catch(() => {});
    const programs: Array<{ child: ChildProcessWithoutNullStreams; closed: Promise<void> }> = [];
    const recorded: number[] = [];
    let clock = 0;
    let child: ChildProcessWithoutNullStreams | undefined;
    let helperEnded = false;
    let reads = 0;
    let holding = false;
    const kill = process.kill.bind(process);
    const group = () => child?.pid as number;
    const within = async <T>(what: string, work: Promise<T>, until: number): Promise<T> => {
      const limit = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => limit.reject(Error(`${what} took too long.`)),
        Math.max(1, until - performance.now()),
      );
      try {
        return await Promise.race([work, limit.promise]);
      } finally {
        clearTimeout(timer);
      }
    };
    const until = performance.now() + LAST_LOOK_MS;
    const waitFor = <T>(what: string, work: Promise<T>) =>
      within(what, Promise.race([work, broken.promise]), until);
    const send = (target: number) => {
      try {
        kill(target, 'SIGKILL');
      } catch {
        // A program that has just ended. The close of its streams tells.
      }
    };
    const endHelper = () => {
      const file = join(root, 'helper');
      if (helperEnded || !existsSync(file)) return;
      // Nothing else ends the helper this early, so the number is still its own.
      helperEnded = true;
      send(Number(readFileSync(file, 'utf8')));
    };
    // This also runs when the test fails or reaches its limit.
    t.after(async () => {
      holding = false;
      endHelper();
      // Once the exit has been read, the number of the group may belong to another program.
      for (const { child } of programs)
        if (child.pid && child.exitCode === null && child.signalCode === null) send(-child.pid);
      // The helper holds the streams of its program, so their close proves that both have ended.
      await within(
        'The cleanup',
        Promise.all(programs.map((value) => value.closed)),
        performance.now() + CLEANUP_MS,
      );
      rmSync(root, { recursive: true, force: true });
    });
    // The program gets its signals when the case says so, whatever the machine is doing.
    t.mock.method(process, 'kill', (pid: number, signal?: string | number) =>
      holding && pid === -group() && signal !== 0 ? true : kill(pid, signal),
    );
    const end = () => {
      if (row.ends === false) return;
      kill(-group(), 'SIGTERM');
      const state = () =>
        execFileSync('ps', ['-o', 'stat=', '-p', String(group())], { timeout: 2000 }).toString();
      // The loop stands still here, so nothing reads that the program has ended.
      // An `l` says that a thread of the program is still ending.
      while (!/^Z[^l]*$/.test(state().trim()))
        if (performance.now() >= until) throw Error('The program did not end while held.');
    };
    const attempt = (step: () => void) => {
      try {
        step();
      } catch (error) {
        broken.reject(error);
      }
    };
    const fire = (milliseconds: number) => {
      const timer = rows.find((value) => value.live && value.milliseconds === milliseconds);
      assert(timer, `pending ${milliseconds} ms callback`);
      timer.live = false;
      timer.work();
    };
    const handle = startNativeTask(
      {
        executable: process.execPath,
        sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'),
        directory: root,
        repositoryRoot: resolve(root, '..'),
        environment: { HOME: root, CODEX_HOME: resolve(root, 'client'), PATH: process.env.PATH },
      },
      {
        timeoutMs: 300_000,
        now: () => clock,
        schedule: (work, milliseconds) => {
          const timer = { work, milliseconds, live: true };
          rows.push(timer);
          if (milliseconds === CLOSE_GRACE_MS)
            setTimeout(() => {
              if (!timer.live) return;
              timer.live = false;
              work();
            }, milliseconds);
          // The second a late kill gets. The loop is held past it, so its timer runs first.
          else if (holding && clock === 2000)
            attempt(() => {
              end();
              clock += milliseconds;
              timer.live = false;
              work();
            });
          return () => {
            timer.live = false;
          };
        },
        onSubmitted: () => assert.fail('These cases submit no native turn.'),
        lifecycle: {
          beforePhase: () => {},
          owned: () => {},
          quiescent: (phase) => {
            recorded.push(phase.sequence);
            if (phase.sequence === 1 && row.record) throw Error('The record cannot be written.');
          },
        },
        spawn: (executable, args, options) => {
          const task = args.at(-1) !== 'list';
          const started = spawn(
            executable,
            ['-e', task ? program : `console.log(${JSON.stringify(features)})`],
            options,
          );
          if (task) child = started;
          programs.push({
            child: started,
            closed: new Promise((resolve) => started.once('close', () => resolve())),
          });
          return started;
        },
      },
      () => ({
        next: () => null,
        interrupt: () => (row.last ? Buffer.from('stop') : null),
        push: () => {
          reads++;
          ready.resolve();
        },
        finish: () => ({ completed: true }),
        get complete() {
          return row.finished === true && reads > 0;
        },
        pendingRequest: 'turn/start',
        lastEnvelope: null,
        refusedEnvelope: null,
        notifications: 0,
      }),
    );
    await waitFor('The start', ready.promise);
    await nextTurn();
    let output = '';
    if (row.atExit) {
      assert(child);
      child.stdout.on('data', (bytes: Buffer) => {
        output += bytes.toString();
      });
    }
    if (row.last) {
      assert(child);
      const answer = once(child.stdout, 'data');
      handle.stop();
      await waitFor('The late answer', answer);
    } else if (row.finished) fire(250);
    else handle.stop();
    holding = true;
    clock = 2000;
    if (row.held === 'check')
      setImmediate(() =>
        attempt(() => {
          end();
          clock = 3000;
        }),
      );
    const before = rows.length;
    for (const milliseconds of [250, 1000, 2000]) fire(milliseconds);
    const result = await waitFor('The result', handle.result);
    const reason = row.reason ?? 'stopped';
    if (row.held === 'check')
      assert.equal(rows.length, before, 'no time is left, so nothing waits after the look');
    assert.equal(result.reason, reason);
    assert.equal(result.quiescent, reason !== 'ownership');
    assert.equal(result.metadata, null);
    assert.equal(reads, 1);
    if (row.last) assert.equal(result.stdoutBytes, Buffer.byteLength(`ready${row.last}`));
    assert.deepEqual(recorded, reason === 'ownership' ? [0] : [0, 1]);
    assert.equal(
      rows.some((value) => value.live),
      false,
      'settlement cancels every timer',
    );
    if (row.leaves) {
      endHelper();
      await waitFor('The close', Promise.all(programs.map((value) => value.closed)));
      if (row.atExit) assert.equal(output, row.atExit);
      assert.equal(reads, 1);
      assert.deepEqual(await handle.result, result, 'a later close cannot heal a result');
    }
  });
