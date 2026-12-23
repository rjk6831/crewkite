import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { forgetClientRecord } from '../client-record.ts';
import { controllerClientRoot, findClient, readManagedRecord } from '../client-versions.ts';
import { clearDeviceRefusals } from '../managed-client.ts';
import {
  openAiWriterProfile,
  resolveNativeProfile,
  resolveOpenAiChatClient,
  resolveRepositoryProfile,
} from '../openai/profile.ts';
import { platformGate } from '../platform.ts';
import { forgetProbes, probeClient } from './client-probe.ts';
import {
  anthropicClientResolution,
  resolveAnthropicChatClient,
  resolveAnthropicCompactNativeProfile,
  resolveAnthropicNativeProfile,
} from './profile.ts';
import { PASSED_FLAGS } from './protocol.ts';

// The gate still refuses Windows. The search and the checks behind it are the claim here.
const mac = { platform: 'darwin', arch: 'arm64' };

test('Anthropic profiles keep the existing default and expose the compact model separately', () => {
  const environment = {};
  const standard = resolveAnthropicNativeProfile(environment);
  const compact = resolveAnthropicCompactNativeProfile(environment);

  assert.equal(standard.facts.id, 'anthropic-file-v1');
  assert.equal(standard.facts.model, 'claude-sonnet-5-5');
  assert.equal(compact.facts.id, 'anthropic-file-compact-v1');
  assert.equal(compact.facts.model, 'claude-haiku-5-5');
  assert.equal(standard.facts.maximumTaskMs, 300000);
  assert.equal(compact.facts.maximumTaskMs, 300000);
});

test('the writer profiles refuse for the reason chat refuses when chat cannot search', () => {
  // With no HOME, the chat path refuses before it searches and says why in words. A computer
  // the preview does not run on gets the platform line; the others get the home line.
  const allowed = platformGate('openai').allowed;
  const reason = allowed ? 'native-home-unavailable' : 'unsupported-platform';
  for (const chat of [resolveAnthropicChatClient({}), resolveOpenAiChatClient({})]) {
    assert.equal(chat.profile, undefined);
    assert.equal(chat.reason, reason);
    assert.equal(chat.status.state, 'unavailable');
    assert.match(
      chat.status.message,
      allowed ? /needs HOME/ : /does not run on Windows|Apple silicon/,
    );
  }
  // The writers stay on macOS on Apple silicon, so another computer reads the platform there.
  const onMac = process.platform === 'darwin' && process.arch === 'arm64';
  for (const writer of [
    resolveNativeProfile({}),
    resolveRepositoryProfile({}),
    resolveAnthropicNativeProfile({}),
  ]) {
    assert.equal(writer.facts.available, false);
    assert.equal(writer.facts.reason, onMac ? reason : 'unsupported-platform');
    assert.equal(writer.client, undefined);
  }
});

test('each writer profile runs the copy its chat search finds, on macOS on Apple silicon only', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-writer-profile-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name: string, line: string) =>
    writeProgram(join(root, programName(name)), `#!/bin/sh\necho '${line}'\n`);
  put('codex', 'codex-cli 0.170.0');
  put('claude', '2.1.330 (Claude Code)');
  // The temporary folder stands in for the account's home, so nothing reads the real one.
  const environment = { HOME: root, CREWKITE_HOME: join(root, '.crewkite'), PATH: root };
  const writers = (host: { platform: string; arch: string }) => [
    resolveNativeProfile(environment, {
      directories: [root],
      host,
      accountHome: root,
      gateHost: mac,
    }),
    resolveAnthropicNativeProfile(environment, {
      directories: [root],
      host,
      accountHome: root,
      gateHost: mac,
    }),
  ];
  const ran = writers({ platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(
    ran.map((writer) => [writer.facts.id, writer.facts.available, writer.client?.executable]),
    [
      ['openai-file-v1', true, join(root, programName('codex'))],
      ['anthropic-file-v1', true, join(root, programName('claude'))],
    ],
  );
  for (const writer of writers({ platform: 'darwin', arch: 'x64' })) {
    assert.equal(writer.facts.reason, 'unsupported-platform');
    assert.equal(writer.client, undefined);
  }
});

test('the OpenAI writer names a qualification only for the tested build and waits below the minimum', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-writer-build-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const environment = { HOME: root, CREWKITE_HOME: join(root, '.crewkite'), PATH: root };
  const rows: [string, boolean, string | null, string | null][] = [
    ['0.163.0', true, '2026-10-16', null],
    ['0.170.0', true, null, null],
    [
      '0.120.0',
      false,
      null,
      'Codex 0.120.0 is older than 0.133.0, the oldest build the writers run.',
    ],
  ];
  for (const [version, available, qualifiedAt, summary] of rows) {
    // Each build gets its own folder, so the version read cached for one file never answers
    // for another.
    const folder = join(root, version);
    mkdirSync(folder, { mode: 0o700 });
    writeProgram(join(folder, programName('codex')), `#!/bin/sh\necho 'codex-cli ${version}'\n`);
    const chat = resolveOpenAiChatClient(environment, {
      id: 'openai-file-v1',
      directories: [folder],
      accountHome: root,
      gateHost: mac,
    });
    // Chat runs each of them. Below the minimum it asks before each command.
    assert.equal(chat.profile?.client?.version, version);
    assert.equal(chat.status.summary ?? null, summary, version);
    const writer = openAiWriterProfile(chat, 'openai-file-v1', mac);
    assert.equal(writer.facts.available, available, version);
    assert.equal(writer.facts.reason, available ? 'available' : 'client-build-mismatch', version);
    if (available)
      assert.equal('qualifiedAt' in writer.facts && writer.facts.qualifiedAt, qualifiedAt, version);
  }
});

test('the Anthropic status keeps the newer copy that failed a check beside the copy that runs', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-anthropic-named-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (folder: string, line: string, mode: number) => {
    mkdirSync(folder, { recursive: true, mode: 0o755 });
    writeProgram(join(folder, programName('claude')), `#!/bin/sh\necho '${line}'\n`, mode);
    return join(folder, programName('claude'));
  };
  put(join(root, 'bin'), '2.1.316 (Claude Code)', 0o755);
  const newer = put(
    join(
      root,
      'Library/Application Support/Claude/claude-code/2.1.400/b1/claude.app/Contents/MacOS',
    ),
    '2.1.400 (Claude Code)',
    0o775,
  );
  const managed = join(root, '.crewkite/clients');
  const found = findClient('anthropic', {
    directories: [join(root, 'bin')],
    copies: [newer],
    managed,
    home: root,
    cache: new Map(),
  });
  const chat = anthropicClientResolution(found, { HOME: root }, managed);
  assert.equal(chat.profile?.client?.version, '2.1.316');
  // The app folder is named by its macOS layout. Elsewhere the line gives the path.
  assert.match(
    chat.status.message,
    process.platform === 'win32'
      ? /Claude Code at .+ failed the file check/
      : /Claude Code in Claude\.app's own folder failed the file check/,
  );
});

/**
 * Two copies on the search path: a newer one whose help leaves out a flag that limits the client,
 * and an older one that lists every flag. Each answers --version and --help as the client does.
 */
function flagCopies(t: { after(work: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-flag-check-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    forgetProbes();
    forgetClientRecord('anthropic');
    clearDeviceRefusals(null, 'anthropic');
  });
  const copy = (folder: string, version: string, left: string[]) => {
    const help = PASSED_FLAGS.filter((flag) => !left.includes(flag))
      .map((flag) => `  ${flag}  described`)
      .join('\n');
    mkdirSync(join(root, folder), { mode: 0o755 });
    writeProgram(
      join(root, folder, programName('claude')),
      `#!/bin/sh\nif [ "$1" = "--help" ]; then\ncat <<'HELP'\n${help}\nHELP\nelse\necho '${version} (Claude Code)'\nfi\n`,
    );
    return join(root, folder);
  };
  const newer = copy('newer', '2.1.500', ['--permission-prompts']);
  const older = copy('older', '2.1.400', []);
  // The help read runs with this PATH, and the copies use cat.
  const environment = { HOME: root, CREWKITE_HOME: join(root, 'state'), PATH: '/usr/bin:/bin' };
  const resolve = (managed: string | null) =>
    resolveAnthropicChatClient(environment, {
      directories: [newer, older],
      accountHome: root,
      gateHost: mac,
      managed,
    });
  return { root, newer, older, environment, resolve };
}

test('the chat search runs the next copy when the newest fails the flag check, and records the refusal', (t) => {
  const at = flagCopies(t);
  const managed = join(at.root, 'state', 'clients');
  const chat = at.resolve(managed);
  assert.equal(chat.profile?.client?.executable, join(at.older, programName('claude')));
  const refused = readManagedRecord(managed, 'anthropic').refused ?? [];
  assert.deepEqual(
    refused.map((entry) => [entry.version, entry.check]),
    [['2.1.500', 'flag check']],
  );
});

test('a copy that fails the flag check never runs, even when its refusal cannot be written', (t) => {
  const at = flagCopies(t);
  // A file where the folder should be, so the record cannot be written.
  const blocked = join(at.root, 'blocked');
  writeFileSync(blocked, 'not a folder\n');
  const first = findClient('anthropic', {
    directories: [at.newer],
    managed: blocked,
    home: at.root,
    cache: new Map(),
  });
  const client = first.client as NonNullable<typeof first.client>;
  assert.equal(probeClient({ ...client, environment: at.environment, managed: blocked }), false);
  // The help is read once a run, so a second ask must still say no.
  assert.equal(probeClient({ ...client, environment: at.environment, managed: blocked }), false);
  assert.equal(
    at.resolve(blocked).profile?.client?.executable,
    join(at.older, programName('claude')),
  );
});

test('a controller on another home than the environment names records no refusal in its state folder', (t) => {
  const at = flagCopies(t);
  const state = at.environment.CREWKITE_HOME;
  assert.equal(controllerClientRoot(state, at.environment, at.root), join(state, 'clients'));
  const bench = controllerClientRoot(join(at.root, 'bench'), at.environment, at.root);
  assert.equal(bench, null);
  assert.equal(
    at.resolve(bench).profile?.client?.executable,
    join(at.older, programName('claude')),
  );
  assert.equal(existsSync(state), false);
});
