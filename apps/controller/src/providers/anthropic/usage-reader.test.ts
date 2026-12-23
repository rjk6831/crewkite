import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AnthropicNativeProfileSchema } from '@crewkite/contracts';
import { createTestClock, createTestIds } from '@crewkite/testkit';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { ArtifactFiles } from '../../artifacts/index.ts';
import { Controller } from '../../commands/controller.ts';
import { OwnedCommand, type StreamingCommandOptions } from '../../host/worker.ts';
import { clientVersionStatus, findClient } from '../client-versions.ts';
import type { ChatClientResolution, NativeProfileResolution } from '../openai/profile.ts';
import {
  type AnthropicUsageReaderTrust,
  anthropicUsageReaderScope,
  startAnthropicUsageReader,
} from './native-usage-reader.ts';
import {
  AnthropicUsageReader,
  anthropicUsageReaderPlan,
  UsageReaderError,
} from './usage-reader.ts';

const sessionId = '46eb17cd-01e8-480d-99f4-a741f189715d';
const uuid = '46eb17cd-01e8-480d-99f4-a741f189715f';
const sha256 = '5262ce9de86243fed0d21edc39b271555d56780d0112e2b194439fe1c6662d37';
const clientVersion = '2.1.302';
const at = '2026-10-21T01:00:00.000Z';
// Client 2.1.302 output for the exact plan, with display text, paths and long lists replaced.
const [init, assistant, terminal] = readFileSync(
  new URL('./usage-fixture.jsonl', import.meta.url),
  'utf8',
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
const limits = assistant.usage_report.rate_limits.limits;
const withLimits = (value: unknown) => ({
  ...assistant,
  usage_report: {
    ...assistant.usage_report,
    rate_limits: { ...assistant.usage_report.rate_limits, limits: value },
  },
});
const usageWindow = (windowId: string, value: number, resetsAt: string | null) => ({
  windowId,
  remaining: { value, unit: 'percent' as const },
  resetsAt,
});
const reported = [
  usageWindow('five-hour', 50, '2026-10-23T18:20:00.448Z'),
  usageWindow('weekly', 83, '2026-10-30T07:00:00.448Z'),
  usageWindow('weekly-fable', 81, '2026-10-30T07:00:00.449Z'),
];
const bytes = (frames: unknown[]) =>
  Buffer.from(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`);

test('a usage read maps each reported limit and ignores what it does not show', () => {
  const later = { later_field: { nested: [1] } };
  const rows: {
    name: string;
    input: Buffer;
    bytewise?: boolean;
    status?: string;
    windows?: unknown[];
    model?: string | null;
    error?: UsageReaderError['reason'];
    reply?: string;
  }[] = [
    { name: 'full report', input: bytes([init, assistant, terminal]), windows: reported },
    {
      name: 'full report one byte at a time',
      input: bytes([init, assistant, terminal]),
      bytewise: true,
      windows: reported,
    },
    {
      name: 'unknown limit kind past its cap',
      input: bytes([
        init,
        withLimits([
          ...limits,
          { ...limits[0], kind: 'monthly_pool', percent: 110, resets_at: null },
        ]),
        terminal,
      ]),
      windows: [...reported, usageWindow('monthly_pool', 0, null)],
    },
    {
      name: 'a limit it cannot read is dropped and the others stay',
      input: bytes([
        init,
        withLimits([
          ...limits,
          { ...limits[0], kind: 'monthly_pool', percent: null },
          { ...limits[1], kind: 'daily_pool', resets_at: '2026-10-30T07:00:00' },
        ]),
        terminal,
      ]),
      windows: reported,
    },
    {
      name: 'a scoped model name with a dot and a space takes the model ID form',
      input: bytes([
        init,
        withLimits([
          ...limits.slice(0, 2),
          { ...limits[2], scope: { model: { display_name: 'Opus 4.1' } } },
        ]),
        terminal,
      ]),
      windows: [
        ...reported.slice(0, 2),
        usageWindow('weekly-opus-4-1', 81, '2026-10-30T07:00:00.449Z'),
      ],
    },
    {
      name: 'unknown fields and frames',
      input: bytes([
        { ...init, ...later },
        { type: 'rate_limit_event', ...later },
        { type: 'system', subtype: 'status', ...later },
        {
          ...withLimits(
            limits.map((row: { scope: object | null }) => ({
              ...row,
              ...later,
              scope: row.scope && { ...row.scope, ...later },
            })),
          ),
          ...later,
        },
        { ...terminal, ...later },
      ]),
      windows: reported,
    },
    {
      name: 'init with a model it cannot read',
      input: bytes([{ ...init, model: 7 }, assistant, terminal]),
      windows: reported,
      model: null,
    },
    {
      name: 'no rate limits',
      input: bytes([init, withLimits(null), terminal]),
      status: 'unavailable',
      windows: [],
    },
    { name: 'no report', input: bytes([init, terminal]), error: 'no-usage-report' },
    {
      name: 'a reply with no report keeps its text',
      input: bytes([init, { ...assistant, usage_report: undefined }, terminal]),
      error: 'no-usage-report',
      reply: 'Usage summary placeholder.',
    },
    { name: 'no result', input: bytes([init, assistant]), error: 'no-result' },
    {
      name: 'error result',
      input: bytes([init, assistant, { ...terminal, is_error: true }]),
      error: 'client-error',
    },
    {
      name: 'unreadable limit list',
      input: bytes([init, withLimits({ session: 50 }), terminal]),
      error: 'unreadable-report',
    },
    { name: 'not JSON', input: Buffer.from('{\n'), error: 'not-json' },
    { name: 'not UTF-8', input: Buffer.from([0xff, 10]), error: 'not-json' },
    { name: 'over the output limit', input: Buffer.alloc(131073, 65), error: 'output-limit' },
  ];
  for (const row of rows) {
    const parser = new AnthropicUsageReader();
    const read = () => {
      if (row.bytewise) for (const byte of row.input) parser.feed(Uint8Array.of(byte));
      else parser.feed(row.input);
      return parser.finish(at);
    };
    if (row.error) {
      assert.throws(
        read,
        (error: unknown) => error instanceof UsageReaderError && error.reason === row.error,
        row.name,
      );
      if (row.reply !== undefined) assert.equal(parser.reply(), row.reply, row.name);
      continue;
    }
    const reading = read();
    assert.equal(reading.status, row.status ?? 'reported', row.name);
    assert.deepEqual(reading.windows, row.windows, row.name);
    assert.deepEqual(reading.extraUsage, { is_enabled: false }, row.name);
    assert.equal(reading.model, row.model === undefined ? 'claude-opus-5-5' : row.model, row.name);
    assert.equal(reading.observedAt, null, row.name);
    assert.equal(reading.freshness, 'unknown', row.name);
  }
  const plan = anthropicUsageReaderPlan({ clientSha256: sha256, clientVersion, sessionId });
  assert.equal(plan.argv.at(-1), '/usage');
  assert.equal(plan.argv.includes('--print'), true);
  assert.equal(plan.argv.includes('--disable-slash-commands'), false);
  assert.equal(plan.argv.includes('--bare'), false);
  assert.equal(plan.argv.includes('--model'), false);
  assert.equal(plan.argv.includes('--safe-mode'), true);
  assert.equal(plan.argv.includes('--restricted'), true);
  assert.equal(plan.argv[plan.argv.indexOf('--settings') + 1], '{"disableAllHooks":true}');
  assert.equal(plan.argv[plan.argv.indexOf('--setting-sources') + 1], '');
  // Any build from the minimum on reads, whatever its digest, a new major one included. A build
  // older than the minimum never does.
  for (const [version, accepted] of [
    ['2.1.302', true],
    ['2.1.340', true],
    // The first build with --permission-prompts and --restricted.
    ['2.1.259', true],
    ['2.1.258', false],
    ['2.0.99', false],
    ['3.0.0', true],
    ['unknown', false],
  ] as const) {
    const read = () =>
      anthropicUsageReaderPlan({ clientSha256: '0'.repeat(64), clientVersion: version, sessionId });
    if (accepted) assert.equal(read().clientVersion, version);
    else assert.throws(read, UsageReaderError, version);
  }
  assert.throws(
    () => anthropicUsageReaderPlan({ clientSha256: 'not-a-digest', clientVersion, sessionId }),
    UsageReaderError,
  );
});

test('the usage owner bounds output and refuses metadata before physical closure', async () => {
  const context = {
    operationId: 'usage_fixture',
    executable: resolve('/not-opened/native'),
    executableSha256: sha256,
    clientVersion,
    sessionId,
    directory: resolve('/not-opened'),
    home: resolve('/not-opened/home'),
    temporary: resolve('/not-opened/temporary'),
  };
  const scope = anthropicUsageReaderScope(context);
  const trust = { nativeTrust: 'accepted' as const, scopeHash: scope.scopeHash };
  assert.equal(scope.version, 1);
  assert.equal(scope.purpose, 'native-local-usage');
  assert.equal(scope.nativeTrust, 'required');
  assert.equal(scope.command, '/usage');
  assert.equal(scope.generationRequest, false);
  assert.equal(scope.policyHooks, 'covered-by-native-client-trust');
  const lifecycle = {
    intent() {
      assert.fail('no intent before explicit native-client trust');
    },
    owned() {},
    quiescent() {},
  };
  for (const invalid of [
    undefined,
    null,
    false,
    {},
    { ...trust, nativeTrust: 'required' },
    { ...trust, scopeHash: '0'.repeat(64) },
    { ...trust, private: 'unrecognized acceptance field' },
  ])
    for (const options of [
      {},
      {
        create() {
          assert.fail('no owner construction before explicit native-client trust');
        },
      },
    ])
      assert.throws(
        () =>
          startAnthropicUsageReader(
            { ...context, lifecycle, trust: invalid as AnthropicUsageReaderTrust },
            options,
          ),
        (error: unknown) =>
          error instanceof UsageReaderError && error.reason === 'native-trust-required',
      );
  for (const changed of [
    { operationId: 'another_operation' },
    { sessionId: uuid },
    { executable: resolve('/another/native') },
    { clientVersion: '2.1.340' },
    { directory: resolve('/another/directory') },
    { home: resolve('/another/home') },
    { temporary: resolve('/another/temporary') },
    { configDir: resolve('/another/profile') },
  ]) {
    assert.notEqual(
      anthropicUsageReaderScope({ ...context, ...changed }).scopeHash,
      trust.scopeHash,
    );
    assert.throws(
      () => startAnthropicUsageReader({ ...context, ...changed, lifecycle, trust }),
      (error: unknown) =>
        error instanceof UsageReaderError && error.reason === 'native-trust-required',
    );
  }
  for (const changed of [
    { executableSha256: 'not-a-digest' },
    { clientVersion: '1.9.0' },
    { sessionId: 'invalid' },
    { operationId: '' },
    { directory: 'relative' },
    { home: '/not-opened/../changed' },
    { temporary: '/not-opened/temporary\0' },
  ])
    assert.throws(
      () => startAnthropicUsageReader({ ...context, ...changed, lifecycle, trust }),
      (error: unknown) => error instanceof UsageReaderError && error.reason === 'client',
    );
  for (const mode of [
    'success',
    'caller-mutation',
    'stdout-limit',
    'stderr-limit',
    'group-present',
    'error-result',
    'deadline',
    'stopped',
    'unclosed',
  ] as const) {
    const stopped: boolean[] = [];
    const close = Promise.withResolvers<void>();
    const held = mode === 'deadline' || mode === 'stopped' || mode === 'unclosed';
    const scheduled: Array<{ work: () => void; milliseconds: number; cancelled: boolean }> = [];
    const schedule = (work: () => void, milliseconds: number) => {
      const item = { work, milliseconds, cancelled: false };
      scheduled.push(item);
      if (mode === 'group-present' && milliseconds === 25) queueMicrotask(work);
      if ((mode === 'group-present' || mode === 'unclosed') && milliseconds === 3000)
        queueMicrotask(work);
      if ((mode === 'deadline' || mode === 'unclosed') && milliseconds === 30000)
        queueMicrotask(work);
      return () => {
        item.cancelled = true;
      };
    };
    async function* output(stdout: boolean) {
      if (held) await close.promise;
      if ((mode === 'stdout-limit' && stdout) || (mode === 'stderr-limit' && !stdout))
        yield Buffer.alloc(131073);
      else if (stdout)
        yield bytes([
          init,
          assistant,
          mode === 'error-result' ? { ...terminal, is_error: true } : terminal,
        ]);
      else yield Buffer.from('Loaded no settings.\n');
    }
    const request = {
      ...context,
      trust,
      lifecycle: { intent() {}, owned() {}, quiescent() {} },
    };
    const handle = startAnthropicUsageReader(request, {
      schedule,
      now: () => {
        if (mode === 'caller-mutation') {
          request.home = resolve('/changed/home');
          request.executable = resolve('/changed/native');
          request.directory = resolve('/changed/directory');
        }
        return 0;
      },
      receivedAt: () => at,
      create(launch) {
        assert.deepEqual(
          launch.argv,
          anthropicUsageReaderPlan({ clientSha256: sha256, clientVersion, sessionId }).argv,
        );
        assert.equal(launch.environment.ANTHROPIC_API_KEY, undefined);
        assert.equal(launch.input, undefined);
        assert.equal(launch.executableSha256, context.executableSha256);
        assert.equal(launch.executable, context.executable);
        assert.equal(launch.environment.HOME, context.home);
        // The client finds its Keychain sign-in under this name.
        assert.equal(launch.environment.USER, userInfo().username);
        assert.equal(launch.directory, context.directory);
        return {
          stdoutStream: output(true),
          stderrStream: output(false),
          closed: held ? close.promise : Promise.resolve(),
          exited: Promise.resolve({ code: 0, signal: null, quiescent: mode !== 'group-present' }),
          inputCompleted: Promise.resolve({ bytes: 0 }),
          failed: false,
          ownershipUnknown: false,
          stop() {
            stopped.push(true);
            if (held && mode !== 'unclosed') close.resolve();
          },
          async quiescent() {
            return mode !== 'group-present';
          },
        };
      },
    });
    if (mode === 'stopped') handle.stop();
    const result = await handle.result;
    // What the client wrote stays with the result, its reply first, whether or not the read failed.
    if (mode === 'success' || mode === 'error-result')
      assert.equal(result.detail, 'Usage summary placeholder.\n\nLoaded no settings.');
    if (mode === 'success' || mode === 'caller-mutation') {
      assert(result.reading);
      assert.equal(result.reason, null);
      assert.equal(result.quiescent, true);
      assert.equal(stopped.length, 0);
    } else {
      assert.equal(result.reading, null);
      assert.equal(
        result.reason,
        mode.endsWith('limit')
          ? 'output-limit'
          : mode === 'group-present' || mode === 'unclosed'
            ? 'ownership'
            : mode === 'deadline' || mode === 'stopped'
              ? mode
              : 'client-error',
      );
      assert(stopped.length > 0);
    }
    assert(scheduled.some((item) => item.milliseconds === 30000 && item.cancelled));
  }
});

test('a usage script sees the selected account folder and needs the client PATH', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ck-usage-script-'));
  try {
    const directory = join(root, 'run');
    const home = join(root, 'home');
    mkdirSync(directory, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    // The npm global install and ~/.claude/local both start the client this way.
    const client = join(root, programName('cli.js'));
    writeProgram(
      client,
      `#!/usr/bin/env node
require('node:fs').writeFileSync('profile', process.env.CLAUDE_CONFIG_DIR ?? '');
process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(
        fileURLToPath(new URL('./usage-fixture.jsonl', import.meta.url)),
      )}));\n`,
    );
    const digest = createHash('sha256').update(readFileSync(client)).digest('hex');
    const read = async (path: string | undefined, configDir?: string) => {
      const context = {
        operationId: configDir ? 'account-usage-fixture-1' : 'usage_script',
        configDir,
        executable: client,
        executableSha256: digest,
        clientVersion,
        ...(path ? { path } : {}),
        sessionId,
        directory,
        home,
        temporary: directory,
      };
      const scope = anthropicUsageReaderScope(context);
      const handle = startAnthropicUsageReader({
        ...context,
        trust: { nativeTrust: 'accepted', scopeHash: scope.scopeHash },
        lifecycle: { intent() {}, owned() {}, quiescent() {} },
      });
      return handle.result;
    };
    const path = [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
    const profile = join(directory, 'profile');
    const withPath = await read(path);
    assert.equal(withPath.reason, null, withPath.detail ?? undefined);
    assert.equal(withPath.reading?.status, 'reported');
    assert.equal(readFileSync(profile, 'utf8'), '');
    const second = join(root, 'second');
    mkdirSync(second, { mode: 0o700 });
    const approved = { directory: second, clientVersion, sessionId };
    const { argv: planned } = anthropicUsageReaderPlan({
      clientSha256: digest,
      clientVersion,
      sessionId,
    });
    for (const [usageProfile, argv] of [
      [undefined, planned],
      [{ ...approved, directory: home }, planned],
      [approved, ['--version']],
      [approved, ['--print', 'other', '/usage']],
    ] as const)
      assert.throws(
        () =>
          new OwnedCommand({
            streaming: true,
            operationId: 'account-usage-fixture-1',
            usageProfile,
            executable: client,
            executableIdentity: 'verified-prelaunch-sha256',
            executableSha256: digest,
            argv,
            directory,
            environment: { CLAUDE_CONFIG_DIR: second },
            lifecycle: { intent() {}, owned() {}, quiescent() {} },
          }),
        /Command environment is invalid/,
      );
    const scoped = await read(path, second);
    assert.equal(scoped.reading?.status, 'reported');
    assert.equal(readFileSync(profile, 'utf8'), second);
    // The same client under the fixed system PATH cannot find node, which the old launch did.
    const without = await read(undefined);
    assert.equal(without.reading, null);
    assert.notEqual(without.reason, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function refreshFixture(
  t: TestContext,
  mode: 'success' | 'held' | 'unknown' | 'error' | 'large' | 'weekly-only' = 'success',
  /** The controller's chat client resolver. Without one the pinned profile stands in. */
  chat?: (profile: NativeProfileResolution) => ChatClientResolution,
) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ck-usage-'));
  const clock = createTestClock(at);
  const id = createTestIds(at);
  let calls = 0;
  const timers: { work: () => void; milliseconds: number }[] = [];
  const released = Promise.withResolvers<void>();
  const owned = Promise.withResolvers<void>();
  let profile: NativeProfileResolution = {
    facts: AnthropicNativeProfileSchema.parse({
      id: 'anthropic-file-v1',
      family: 'anthropic',
      displayName: 'Native fixture',
      clientVersion: '2.1.302',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      effectiveEffort: 'unknown',
      accountClass: 'unknown',
      serviceTier: 'unknown',
      billingBasis: 'requires-user-attestation',
      qualifiedAt: null,
      creditPolicies: ['ordinary'],
      maximumTaskMs: 300000,
      maximumFileBytes: 65536,
      maximumSubmissions: 1,
      available: true,
      reason: 'qualification-pending',
    }),
    client: { executable: resolve('/never-executed/native-fixture'), sha256, version: '2.1.302' },
    environment: { HOME: directory },
    locationHash: '1'.repeat(64),
  };
  const options = {
    home: join(directory, 'home'),
    now: clock.now,
    id,
    nativeProfiles: () => [profile],
    ...(chat ? { chatClients: { anthropic: () => chat(profile) } } : {}),
    googleUsageClient: () => ({ available: false as const, reason: 'client-unavailable' as const }),
    nativeSpawn() {
      assert.fail('No native auth or model process is allowed.');
    },
    schedule(work: () => void, milliseconds: number) {
      timers.push({ work, milliseconds });
      if (mode === 'unknown' && (milliseconds === 25 || milliseconds === 3000))
        queueMicrotask(work);
      return () => {};
    },
    anthropicUsageReader: {
      now: () => 0,
      create(launch: StreamingCommandOptions) {
        calls++;
        assert.equal(launch.input, undefined);
        assert.equal(launch.argv.at(-1), '/usage');
        assert.deepEqual(Object.keys(launch.environment).sort(), [
          'HOME',
          'LANG',
          'LOGNAME',
          'NO_COLOR',
          'PATH',
          'TMPDIR',
          'USER',
        ]);
        launch.lifecycle.intent({
          operationId: launch.operationId,
          executable: launch.executable,
          executableIdentity: launch.executableIdentity,
          executableSha256: launch.executableSha256,
          argv: launch.argv,
          cwd: launch.directory,
          environment: launch.environment,
          shell: false,
        });
        launch.lifecycle.owned(1_999_999_999);
        owned.resolve();
        const selectedSession = launch.argv[launch.argv.indexOf('--session-id') + 1];
        async function* output(stdout: boolean) {
          if (mode === 'held') await released.promise;
          if (stdout)
            yield bytes(
              [
                init,
                mode === 'large'
                  ? withLimits(
                      Array.from({ length: 64 }, () => ({
                        ...limits[2],
                        scope: { model: { display_name: '漢'.repeat(128) }, surface: null },
                      })),
                    )
                  : mode === 'weekly-only'
                    ? withLimits(
                        limits.filter((limit: { kind: string }) => limit.kind !== 'session'),
                      )
                    : assistant,
                mode === 'error' ? { ...terminal, is_error: true } : terminal,
              ].map((frame) => ({ ...frame, session_id: selectedSession })),
            );
        }
        return {
          stdoutStream: output(true),
          stderrStream: output(false),
          closed: mode === 'held' ? released.promise : Promise.resolve(),
          exited: Promise.resolve({ code: 0, signal: null, quiescent: mode !== 'unknown' }),
          inputCompleted: Promise.resolve({ bytes: 0 }),
          failed: false,
          ownershipUnknown: false,
          stop() {
            released.resolve();
          },
          async quiescent() {
            return mode !== 'unknown';
          },
        };
      },
    },
  };
  let controller = new Controller(options);
  t.after(async () => {
    await controller.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const command = (name = 'RefreshAnthropicUsage', payload: unknown = {}) => ({
    protocol: 1,
    key: id('cmd'),
    actor: { id: 'usage-fixture', kind: 'cli' },
    command: name,
    payload,
    expectedRevision: 0,
  });
  const status = () =>
    controller.workspaceState().usageReaders.find((reader) => reader.family === 'anthropic');
  return {
    get controller() {
      return controller;
    },
    command,
    status,
    clock,
    id,
    timers,
    owned: owned.promise,
    calls: () => calls,
    changeScope() {
      profile = { ...profile, locationHash: '2'.repeat(64) };
    },
    async reopen() {
      await controller.close();
      controller = new Controller(options);
    },
  };
}

test('a usage read needs no consent and survives retries and reopen, and a turn replaces only its windows', async (t) => {
  const f = refreshFixture(t);
  f.controller.store.transaction(() => f.controller.store.markConnectedOnce('anthropic'));
  const whenDue = () => f.controller.anthropicUsage().refreshWhenDue(f.command().key);
  const turn = (windows: ReturnType<typeof usageWindow>[]) =>
    f.controller.anthropicUsage().recordTurnReading({
      source: 'turn-rate-limit',
      status: 'reported',
      receivedAt: f.clock.now(),
      observedAt: null,
      freshness: 'unknown',
      windows,
      extraUsage: null,
      model: null,
      modelTurns: 0,
      qualified: false,
    });
  const initial = f.status();
  assert(initial?.available && initial.trust?.accepted);
  const untouched = f.controller
    .workspaceState()
    .usageReaders.filter((reader) => reader.family !== 'anthropic');
  const request = f.command();
  assert.equal((await f.controller.execute(request, 'local-owner')).outcome, 'applied');
  assert.equal(f.calls(), 1);
  const retained = f.status();
  assert.equal(retained?.lastObservedAt, null);
  assert.equal(retained?.reading?.observedAt, null);
  assert.equal(retained?.reading?.freshness, 'unknown');
  assert.equal(retained?.reading?.receivedAt, at);
  assert.deepEqual(retained?.reading?.windows, reported);
  assert.equal(f.controller.anthropicUsage().clientModel(), 'claude-opus-5-5');
  assert.equal(retained?.readingScopeHash, retained?.trust?.scopeHash);
  assert.equal((await f.controller.execute(request, 'local-owner')).outcome, 'already-applied');
  const trust = { nativeTrust: 'accepted', scopeHash: initial.trust.scopeHash };
  assert.equal(
    (await f.controller.execute({ ...request, payload: { trust } }, 'local-owner')).reason,
    'idempotency-key-reused',
  );
  assert.equal(
    (await f.controller.execute(f.command(), 'local-owner')).reason,
    'usage-reader-cooldown',
  );
  assert.deepEqual(
    f.controller.workspaceState().usageReaders.filter((reader) => reader.family !== 'anthropic'),
    untouched,
  );
  await f.reopen();
  assert.deepEqual(f.status()?.reading, retained?.reading);
  assert.equal(f.calls(), 1);
  // A settled turn reads again only once the last read is more than a minute old.
  f.clock.advance(60000);
  assert.equal(whenDue(), undefined);
  f.clock.advance(1);
  await whenDue();
  assert.equal(f.calls(), 2);
  // The turn frame reports the five-hour window. The weekly and per-model windows stay.
  f.clock.advance(1);
  const turnAt = f.clock.now();
  turn([usageWindow('five-hour', 71, '2026-10-23T18:20:00.000Z')]);
  assert.deepEqual(f.status()?.reading?.windows, [
    usageWindow('five-hour', 71, '2026-10-23T18:20:00.000Z'),
    ...reported.slice(1),
  ]);
  assert.equal(f.controller.anthropicUsage().clientModel(), 'claude-opus-5-5');
  // The catalog dates each window by the read that produced it, and a repeated frame inside a
  // minute writes no second artifact.
  const artifacts = () => f.controller.store.list('artifact').length;
  const published = artifacts();
  turn([usageWindow('five-hour', 71, '2026-10-23T18:20:00.000Z')]);
  assert.equal(artifacts(), published);
  const dated = Object.fromEntries(
    f.controller
      .anthropicUsage()
      .catalogWindows()
      .map(({ observation }) => [observation.windowId, observation.observedAt]),
  );
  assert.equal(dated['five-hour'], turnAt);
  assert.equal(dated.weekly, f.status()?.lastAttemptAt ?? null);
  f.clock.advance(60000);
  assert.equal((await f.controller.execute(f.command(), 'local-owner')).outcome, 'applied');
  assert.equal(f.calls(), 3);
  assert.deepEqual(f.status()?.reading?.windows, reported);
  const previousReport = f.status()?.reading;
  f.clock.advance(60000);
  f.changeScope();
  assert.deepEqual(f.status()?.reading, previousReport);
  assert.notEqual(f.status()?.readingScopeHash, f.status()?.trust?.scopeHash);
  // A trust payload an earlier desktop sends still reads, under the new scope too.
  assert.equal(
    (await f.controller.execute(f.command('RefreshAnthropicUsage', { trust }), 'local-owner'))
      .outcome,
    'applied',
  );
  assert.equal(f.calls(), 4);
});

// Claim (Part 14, U23): a plan that reports no five-hour limit shows no five-hour gauge from an
// older turn frame, on the rail and the card, before and after the same home reopens. A newer
// frame that names five-hour, from an account that still has one, shows it again.
test('a weekly-only usage read retires an older five-hour window and the reopen keeps it gone', async (t) => {
  const f = refreshFixture(t, 'weekly-only');
  const turn = (windows: ReturnType<typeof usageWindow>[]) =>
    f.controller.anthropicUsage().recordTurnReading({
      source: 'turn-rate-limit',
      status: 'reported',
      receivedAt: f.clock.now(),
      observedAt: null,
      freshness: 'unknown',
      windows,
      extraUsage: null,
      model: null,
      modelTurns: 0,
      qualified: false,
    });
  // What the rail reads (the catalog) and what the card reads (the reader's reading).
  const rail = async () => {
    const { expectedRevision: _, ...read } = f.command('ReadChatCatalog');
    const { data } = await f.controller.execute(read, 'local-owner');
    assert(data?.kind === 'chat-catalog');
    return data.families
      .find((entry) => entry.family === 'anthropic')
      ?.remaining.map(({ windowId, percent }) => [windowId, percent]);
  };
  const card = () =>
    f.status()?.reading?.windows.map(({ windowId, remaining }) => [windowId, remaining.value]);
  const weekly = [
    ['weekly', 83],
    ['weekly-fable', 81],
  ];
  // 01:00, the turn frame of the repro: five-hour 37%, resetting at 01:05.
  turn([usageWindow('five-hour', 37, '2026-10-21T01:05:00.000Z')]);
  assert.deepEqual(await rail(), [['five-hour', 37]]);
  // 01:02, a full /usage read with no session window.
  f.clock.advance(120000);
  assert.equal((await f.controller.execute(f.command(), 'local-owner')).outcome, 'applied');
  assert.deepEqual(await rail(), weekly);
  assert.deepEqual(card(), weekly);
  // 01:07, after the old five-hour reset, and again after the same home reopens.
  f.clock.advance(300000);
  assert.deepEqual(await rail(), weekly);
  assert.deepEqual(card(), weekly);
  await f.reopen();
  assert.deepEqual(await rail(), weekly);
  assert.deepEqual(card(), weekly);
  // A newer frame that names five-hour shows it beside the weekly windows it did not name.
  f.clock.advance(60000);
  turn([usageWindow('five-hour', 64, '2026-10-21T06:00:00.000Z')]);
  assert.deepEqual(await rail(), [['five-hour', 64], ...weekly]);
  assert.deepEqual(card(), [...weekly, ['five-hour', 64]]);
});

test('an Anthropic quota read runs on any build in range and refuses one outside it with the card line', async (t) => {
  const found = (version: string) =>
    clientVersionStatus('anthropic', { state: 'version', path: '/usr/local/bin/claude', version });
  // A build other than the pinned one, with a digest the writer profile would never match.
  const newer = refreshFixture(t, 'success', (profile) => ({
    status: found('2.1.340'),
    profile: {
      ...profile,
      facts: { ...profile.facts, clientVersion: '2.1.340' },
      client: {
        executable: resolve('/never-executed/newer'),
        sha256: 'e'.repeat(64),
        version: '2.1.340',
      },
    },
  }));
  const ready = newer.status();
  assert.equal(ready?.available, true);
  assert.equal(ready?.reason, 'available');
  assert.equal(ready?.clientVersion, '2.1.340');
  assert.equal(
    ready?.client?.message,
    'Claude Code 2.1.340 found. Checked with 2.1.316 on 3 Nov 2026; a newer build runs while its flags and replies match what CrewKite sends.',
  );
  assert.equal((await newer.controller.execute(newer.command(), 'local-owner')).outcome, 'applied');
  assert.equal(newer.calls(), 1);
  assert.deepEqual(newer.status()?.reading?.windows, reported);

  const line =
    'Claude Code 1.9.0 at /usr/local/bin/claude failed the version check: it is older than the minimum 2.1.259. Update it with claude update, then press Check again.';
  const older = refreshFixture(t, 'success', () => ({ status: found('1.9.0') }));
  const refused = older.status();
  assert.equal(refused?.available, false);
  assert.equal(refused?.reason, 'client-version-unsupported');
  assert.equal(refused?.client?.message, line);
  const result = await older.controller.execute(older.command(), 'local-owner');
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'client-version-unsupported');
  assert.equal(result.next, line);
  assert.equal(older.calls(), 0);
  // Check again on the card goes through the controller and answers with the same line.
  const checked = await older.controller.execute(
    {
      protocol: 1,
      key: older.id('cmd'),
      actor: { id: 'usage-fixture', kind: 'cli' },
      command: 'CheckProviderClient',
      payload: { family: 'anthropic' },
    },
    'local-owner',
  );
  assert.deepEqual(checked, { outcome: 'applied', next: line });
});

test('manual usage Stop, failed cooldown and uncertain ownership never replay a native read', async (t) => {
  const large = refreshFixture(t, 'large');
  const largeTrust = large.status()?.trust;
  assert(largeTrust);
  assert.equal(
    (
      await large.controller.execute(
        large.command('RefreshAnthropicUsage', {
          trust: { nativeTrust: 'accepted', scopeHash: largeTrust.scopeHash },
        }),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
  const largeReading = large.status()?.reading;
  assert.equal(largeReading?.windows.length, 64);
  await large.reopen();
  assert.deepEqual(large.status()?.reading, largeReading);
  const publicationFailure = refreshFixture(t);
  const originalAppend = publicationFailure.controller.store.append.bind(
    publicationFailure.controller.store,
  );
  publicationFailure.controller.store.append = () => {
    publicationFailure.controller.store.append = originalAppend;
    throw Error('Synthetic initial reader event storage failure.');
  };
  const failedTrust = publicationFailure.status()?.trust;
  assert(failedTrust);
  const failedResult = await publicationFailure.controller.execute(
    publicationFailure.command('RefreshAnthropicUsage', {
      trust: { nativeTrust: 'accepted', scopeHash: failedTrust.scopeHash },
    }),
    'local-owner',
  );
  assert.equal(failedResult.reason, 'usage-read-failed');
  assert.equal(publicationFailure.calls(), 0);
  assert.equal(publicationFailure.status()?.readState, 'quiescent');
  for (const mode of ['held', 'unknown', 'error'] as const) {
    const f = refreshFixture(t, mode);
    const trust = f.status()?.trust;
    assert(trust);
    const request = f.command('RefreshAnthropicUsage', {
      trust: { nativeTrust: 'accepted', scopeHash: trust.scopeHash },
    });
    const running = f.controller.execute(request, 'local-owner');
    await f.owned;
    assert.equal(f.status()?.readState, 'owned');
    const blocker = (
      f.controller as unknown as { openAiUsageBlocker(route: unknown): string | undefined }
    ).openAiUsageBlocker({ family: 'anthropic', fake: false });
    assert.equal(blocker, 'anthropic-metadata-ownership-pending');
    assert.equal(
      (
        await f.controller.execute(
          f.command('CheckNativeConnection', { family: 'anthropic', consent: 'explicit' }),
          'local-owner',
        )
      ).reason,
      'anthropic-metadata-ownership-pending',
    );
    if (mode === 'held') {
      // A due read while this one runs waits for it and starts no second process.
      const joined = f.controller.anthropicUsage().refreshWhenDue(f.command().key);
      assert(joined instanceof Promise);
      let ended = false;
      void joined.then(() => {
        ended = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(ended, false);
      assert.equal(
        (await f.controller.execute(f.command(), 'local-owner')).reason,
        'anthropic-metadata-ownership-pending',
      );
      const stopped = await f.controller.execute(
        f.command('StopAnthropicUsage', { operationId: request.key }),
        'local-owner',
      );
      assert.equal(stopped.outcome, 'applied');
      await joined;
      assert.deepEqual([ended, f.calls()], [true, 1]);
    }
    const result = await running;
    assert.equal(result.outcome, mode === 'unknown' ? 'outcome-unknown' : 'blocked');
    assert.equal(f.status()?.reading, null);
    assert.equal(f.status()?.readState, mode === 'unknown' ? 'unknown' : 'quiescent');
    if (mode === 'unknown') {
      assert.equal(
        (await f.controller.execute(f.command(), 'local-owner')).reason,
        'anthropic-metadata-ownership-unknown',
      );
      // A retained intent with no recorded group cannot become known on reopen.
      const receipt = f.controller.store.receipt('usage-reader:anthropic');
      assert(receipt?.result.entity && 'hash' in receipt.result.entity);
      const artifact = receipt.result.entity;
      const artifacts = (f.controller as unknown as { artifacts: ArtifactFiles }).artifacts;
      const value = JSON.parse(artifacts.read(artifact.hash).toString('utf8'));
      value.groups = [];
      const saved = artifacts.publish(Buffer.from(JSON.stringify(value)));
      f.controller.store.db
        .prepare('UPDATE receipts SET request_hash=?,result=? WHERE command_key=?')
        .run(
          saved.hash,
          JSON.stringify({ outcome: 'applied', entity: { ...artifact, ...saved } }),
          'usage-reader:anthropic',
        );
      await f.reopen();
      assert.equal(f.status()?.readState, 'unknown');
      assert.equal(
        (await f.controller.execute(f.command(), 'local-owner')).reason,
        'anthropic-metadata-ownership-unknown',
      );
      // A read an earlier controller left unknown with no saved intent never started a process,
      // as when a client update made its launch throw, so it settles on reopen.
      f.controller.store.db
        .prepare("DELETE FROM receipts WHERE command_key LIKE 'anthropic-usage:%:intent-%'")
        .run();
      await f.reopen();
      assert.equal(f.status()?.readState, 'quiescent');
      assert.equal(f.status()?.readReason, 'usage-read-interrupted');
      assert.equal(f.controller.anthropicUsage().blocker(), undefined);
    } else
      assert.equal(
        (await f.controller.execute(f.command(), 'local-owner')).reason,
        'usage-reader-cooldown',
      );
    assert.equal(f.calls(), 1);
  }
});

/**
 * A real client file on disk, found by version range as the chat path finds it, and the real owned
 * launch. `replaceOnLaunch` swaps the file for another build in range as the next read starts,
 * which is where a client update lands between the read's resolution and its launch.
 */
function updateFixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ck-usage-update-'));
  const bin = join(root, 'bin');
  mkdirSync(bin, { mode: 0o700 });
  const executable = join(bin, programName('claude'));
  const path = [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
  const fixture = fileURLToPath(new URL('./usage-fixture.jsonl', import.meta.url));
  // The build prints its version for --version and otherwise the fixture, under the session the
  // launch selected.
  const install = (version: string) => {
    writeProgram(
      executable,
      `#!/usr/bin/env node\n// build ${version}\nconst argv = process.argv;\nif (argv.includes('--version')) { process.stdout.write('${version} (Claude Code)\\n'); process.exit(0); }\nconst session = argv[argv.indexOf('--session-id') + 1];\nconst lines = require('node:fs').readFileSync(${JSON.stringify(fixture)}, 'utf8').trim().split('\\n');\nprocess.stdout.write(lines.map((line) => JSON.stringify({ ...JSON.parse(line), session_id: session })).join('\\n') + '\\n');\n`,
    );
  };
  install('2.1.302');
  const cache = new Map();
  const clock = createTestClock(at);
  const id = createTestIds(at);
  const periodic: (() => void)[] = [];
  let launches = 0;
  let replaceOnLaunch: (() => void) | null = null;
  const pinned: NativeProfileResolution = {
    facts: AnthropicNativeProfileSchema.parse({
      id: 'anthropic-file-v1',
      family: 'anthropic',
      displayName: 'Native fixture',
      clientVersion: '2.1.302',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      effectiveEffort: 'unknown',
      accountClass: 'unknown',
      serviceTier: 'unknown',
      billingBasis: 'requires-user-attestation',
      qualifiedAt: null,
      creditPolicies: ['ordinary'],
      maximumTaskMs: 300000,
      maximumFileBytes: 65536,
      maximumSubmissions: 1,
      available: true,
      reason: 'qualification-pending',
    }),
    client: { executable, sha256, version: '2.1.302' },
    environment: { HOME: root, PATH: path },
    locationHash: '1'.repeat(64),
  };
  // The chat resolver: the trust, version range and digest checks of findClient on every call.
  const chat = (): ChatClientResolution => {
    const found = findClient('anthropic', { directories: [bin], home: root, path, cache });
    if (!found.client) return { status: found.status };
    return {
      status: found.status,
      profile: {
        ...pinned,
        facts: AnthropicNativeProfileSchema.parse({
          ...pinned.facts,
          clientVersion: found.client.version,
        }),
        client: found.client,
      },
    };
  };
  const options = {
    home: join(root, 'home'),
    now: clock.now,
    id,
    nativeProfiles: () => [pinned],
    chatClients: { anthropic: chat },
    googleUsageClient: () => ({ available: false as const, reason: 'client-unavailable' as const }),
    nativeSpawn() {
      assert.fail('No native auth or model process is allowed.');
    },
    schedule(work: () => void, milliseconds: number) {
      if (milliseconds >= 60_000) {
        periodic.push(work);
        return () => {};
      }
      const timer = setTimeout(work, milliseconds);
      return () => clearTimeout(timer);
    },
    anthropicUsageReader: {
      create(launch: StreamingCommandOptions) {
        launches++;
        const replace = replaceOnLaunch;
        replaceOnLaunch = null;
        replace?.();
        return new OwnedCommand(launch);
      },
    },
  };
  const controller = new Controller(options);
  controller.store.transaction(() => controller.store.markConnectedOnce('anthropic'));
  t.after(async () => {
    await controller.close();
    rmSync(root, { recursive: true, force: true });
  });
  const status = () =>
    controller.workspaceState().usageReaders.find((reader) => reader.family === 'anthropic');
  const settled = async () => {
    while (status()?.readState === 'intent' || status()?.readState === 'owned')
      await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return {
    controller,
    clock,
    status,
    install,
    launches: () => launches,
    replaceOnLaunch(replace: () => void) {
      replaceOnLaunch = replace;
    },
    refresh: () =>
      controller.execute(
        {
          protocol: 1,
          key: id('cmd'),
          actor: { id: 'usage-fixture', kind: 'cli' },
          command: 'RefreshAnthropicUsage',
          payload: {},
          expectedRevision: 0,
        },
        'local-owner',
      ),
    async periodicRead() {
      periodic.at(-1)?.();
      await new Promise(setImmediate);
      await settled();
    },
    remove: () => rmSync(executable),
  };
}

test('a client update inside the range re-binds the quota reader and reads go on', async (t) => {
  const f = updateFixture(t);
  assert.equal(f.status()?.clientVersion, '2.1.302');
  const first = f.status()?.trust?.scopeHash;
  assert(first);
  // The update lands as the read starts: the reader resolved 2.1.302 and launches 2.1.316.
  f.replaceOnLaunch(() => f.install('2.1.316'));
  const result = await f.refresh();
  assert.equal(result.outcome, 'applied', JSON.stringify(result));
  assert.equal(f.status()?.readState, 'quiescent');
  assert.equal(f.status()?.clientVersion, '2.1.316');
  assert.deepEqual(f.status()?.reading?.windows, reported);
  const second = f.status()?.trust?.scopeHash;
  assert.notEqual(second, first);
  assert.equal(f.status()?.readingScopeHash, second);
  // The five-minute read runs on the new build.
  const launches = f.launches();
  f.clock.advance(300_000);
  await f.periodicRead();
  assert.equal(f.launches(), launches + 1);
  assert.equal(f.status()?.readState, 'quiescent');
  assert.equal(f.status()?.readReason, 'reported');
});

test('a quota read that started no process ends quiescent and the next read runs', async (t) => {
  const f = updateFixture(t);
  // The update removes the build the read resolved, and no build is left to bind to.
  f.replaceOnLaunch(() => f.remove());
  const failed = await f.refresh();
  assert.equal(failed.outcome, 'blocked');
  assert.equal(failed.reason, 'usage-read-failed');
  assert.equal(f.status()?.readState, 'quiescent');
  assert.equal(f.status()?.operationId, null);
  assert.equal(f.controller.anthropicUsage().blocker(), undefined);
  // The next build arrives, and the five-minute read binds to it.
  f.install('2.1.316');
  f.clock.advance(300_000);
  await f.periodicRead();
  assert.equal(f.status()?.readState, 'quiescent');
  assert.equal(f.status()?.readReason, 'reported');
  assert.equal(f.status()?.clientVersion, '2.1.316');
  // Refresh is open again after its cooldown.
  f.clock.advance(60_001);
  assert.equal((await f.refresh()).outcome, 'applied');
});

test('automatic allowance reads start at Connect and end at Disconnect', async (t) => {
  const f = refreshFixture(t);
  const { store } = f.controller;
  for (const state of ['new', 'connected', 'disconnected']) {
    if (state === 'connected') store.transaction(() => store.markConnectedOnce('anthropic'));
    if (state === 'disconnected') store.transaction(() => store.forgetConnectedOnce('anthropic'));
    f.clock.advance(300_000);
    f.timers
      .filter((timer) => timer.milliseconds >= 60_000)
      .at(-1)
      ?.work();
    while (f.status()?.readState === 'intent' || f.status()?.readState === 'owned')
      await new Promise(setImmediate);
    assert.equal(f.calls(), state === 'new' ? 0 : 1, state);
  }
});

test('the gauge reads every five minutes while no Anthropic turn runs', async (t) => {
  const f = refreshFixture(t);
  f.controller.store.transaction(() => f.controller.store.markConnectedOnce('anthropic'));
  // The reader's own timers stay under a minute. The periodic read is the one at a minute or more.
  const periodic = () => f.timers.filter((timer) => timer.milliseconds >= 60_000);
  const read = async () => {
    periodic().at(-1)?.work();
    while (f.status()?.readState === 'intent' || f.status()?.readState === 'owned')
      await new Promise(setImmediate);
  };
  const taskId = f.id('tsk');
  const turn = (state: string) =>
    f.controller.store.db
      .prepare(
        'INSERT INTO chat_turns(id,task_id,sequence,body) VALUES (?,?,0,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
      )
      .run('trn_fixture', taskId, JSON.stringify({ selection: { family: 'anthropic' }, state }));
  f.controller.store.db
    .prepare("INSERT INTO entities(id,kind,revision,body) VALUES (?,'task',0,'{}')")
    .run(taskId);
  const rows: { claim: string; advance: number; turn: string | null; calls: number }[] = [
    { claim: 'the first timer reads when nothing was read yet', advance: 0, turn: null, calls: 1 },
    { claim: 'a timer before five minutes reads nothing', advance: 59_000, turn: null, calls: 1 },
    {
      claim: 'a running Anthropic turn holds the read',
      advance: 241_000,
      turn: 'running',
      calls: 1,
    },
    { claim: 'the read runs once the turn settles', advance: 60_000, turn: 'done', calls: 2 },
  ];
  for (const row of rows) {
    f.clock.advance(row.advance);
    if (row.turn) turn(row.turn);
    await read();
    assert.equal(f.calls(), row.calls, row.claim);
  }
  // Each timer lands five minutes after the last attempt, and a missed one checks again a minute on.
  assert.deepEqual(
    periodic().map((timer) => timer.milliseconds),
    [300_000, 300_000, 241_000, 60_000, 300_000],
  );
});
