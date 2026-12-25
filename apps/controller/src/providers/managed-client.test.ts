import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { assertMode } from '@crewkite/client/path-mode';
import { CommandSchema } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { createTestClock, createTestIds } from '../../../../packages/testkit/src/fixtures.ts';
import { Controller } from '../commands/controller.ts';
import { nativeSetup, setup as storeSetup } from '../store/controller-fixture.ts';
import { forgetProbes, probeClient } from './anthropic/client-probe.ts';
import { anthropicClientResolution, anthropicWriterProfile } from './anthropic/profile.ts';
import { PASSED_FLAGS } from './anthropic/protocol.ts';
import { forgetClientRecord } from './client-record.ts';
import {
  clientCopies,
  clientFetchBase,
  clientVersionStatus,
  findClient,
  managedClientRoot,
  managedRecordFile,
  offerClientFetch,
  readManagedRecord,
} from './client-versions.ts';
import {
  afterFetch,
  clearDeviceRefusals,
  connectReadEnded,
  type FetchOutcome,
  fetchNewerClient,
  refuseDeviceCopy,
  refuseManagedClient,
} from './managed-client.ts';
import { openAiClientResolution, openAiWriterProfile } from './openai/profile.ts';
import { fixture } from './openai/replacement-fixture.ts';

const mac = { platform: 'darwin', arch: 'arm64' };
// CrewKite fetches Mac builds only, and their file names have no `.exe`. The refusal to fetch on
// another computer has its own test, which runs everywhere.
const macBuilds = { skip: process.platform === 'win32' && 'Windows cannot start a Mac build.' };
const script = (line: string) => `#!/bin/sh\necho "${line}"\n`;
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function setup(t: { after(work: () => void): void }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-managed-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  // Run refusals last as long as the process, and copies with the same text share a hash.
  t.after(() => {
    clearDeviceRefusals(null, 'openai');
    clearDeviceRefusals(null, 'anthropic');
  });
  const bin = join(base, 'bin');
  const home = join(base, 'home');
  mkdirSync(bin, { mode: 0o755 });
  mkdirSync(home, { mode: 0o700 });
  const environment = { HOME: base, CREWKITE_HOME: home };
  const root = managedClientRoot(environment) as string;
  return { base, bin, home, environment, root };
}

/** A client file as an installer leaves it. */
function client(folder: string, name: string, line: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeProgram(join(folder, programName(name)), script(line));
  return join(folder, programName(name));
}

/**
 * Answers the vendor's published files from memory and lists every URL asked for. A moved URL
 * answers with a redirect, which fails as fetch fails when the caller refuses redirects.
 */
function vendor(files: Record<string, Buffer | string>, moved: Record<string, string> = {}) {
  const asked: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    let url = String(input);
    asked.push(url);
    if (moved[url]) {
      if (init?.redirect === 'error') throw new TypeError('fetch failed');
      url = moved[url];
      asked.push(url);
    }
    const body = files[url];
    return body === undefined
      ? new Response('not found', { status: 404 })
      : new Response(new Uint8Array(Buffer.from(body)), { status: 200 });
  }) as typeof fetch;
  return { asked, fetcher };
}

const releases = 'https://downloads.claude.ai/claude-code-releases';
function anthropicRelease(version: string, binary: string, checksum = sha256(binary)) {
  return {
    [`${releases}/latest`]: `${version}\n`,
    [`${releases}/${version}/manifest.json`]: JSON.stringify({
      version,
      platforms: { 'darwin-arm64': { checksum, size: Buffer.byteLength(binary) } },
    }),
    [`${releases}/${version}/darwin-arm64/claude`]: binary,
  };
}

/** The platform package as npm publishes it: the native build under package/vendor. */
function openAiRelease(base: string, version: string, host = 'registry.npmjs.org') {
  const build = join(base, 'pack/package/vendor/aarch64-apple-darwin');
  client(join(build, 'bin'), 'codex', `codex-cli ${version}`);
  // A helper program beside the client, as the package brings its search tool. Mach-O by its
  // first four bytes.
  mkdirSync(join(build, 'codex-path'));
  writeFileSync(join(build, 'codex-path/rg'), Buffer.from('cffaedfe0c000001', 'hex'));
  const made = spawnSync('/usr/bin/tar', [
    '-czf',
    join(base, 'codex.tgz'),
    '-C',
    join(base, 'pack'),
    'package',
  ]);
  assert.equal(made.status, 0);
  const tarball = readFileSync(join(base, 'codex.tgz'));
  const registry = 'https://registry.npmjs.org/@openai%2fcodex';
  const url = `https://${host}/@openai/codex/-/codex-${version}-darwin-arm64.tgz`;
  return {
    [`${registry}/latest`]: JSON.stringify({ version }),
    [`${registry}/${version}-darwin-arm64`]: JSON.stringify({
      dist: {
        tarball: url,
        integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}`,
      },
    }),
    [url]: tarball,
  };
}

const registry = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const googleReleases = 'https://dl.google.com/agy-extensions/releases/macos';

/**
 * The agent as Google's archive holds it: the server and a helper program beside it, both Mach-O
 * by their first four bytes, and a note that is not a program.
 */
function googleArchive(base: string, kind: 'zip' | 'tgz') {
  const pack = join(base, `pack-${kind}`);
  mkdirSync(join(pack, 'lib'), { recursive: true });
  writeFileSync(join(pack, 'agy_acp_server.par'), Buffer.from('cffaedfe0c000001', 'hex'), {
    mode: 0o755,
  });
  writeFileSync(join(pack, 'lib/localharness_external'), Buffer.from('cffaedfe0c000002', 'hex'));
  writeFileSync(join(pack, 'NOTICE'), 'notice\n');
  const file = join(base, `agent.${kind}`);
  const made = spawnSync('/usr/bin/tar', [
    ...(kind === 'zip' ? ['--format=zip', '-cf'] : ['-czf']),
    file,
    '-C',
    pack,
    '.',
  ]);
  assert.equal(made.status, 0);
  return readFileSync(file);
}

/** One registry agent offering a macOS arm64 archive, with the extra fields the registry carries. */
const listed = (version: string, binary: Record<string, unknown>) => ({
  id: `agent-${version}`,
  name: 'Agent',
  version,
  distribution: {
    binary: { 'darwin-aarch64': { cmd: './agy_acp_server.par', ...binary } },
    npx: { package: '@example/agent', args: ['--acp'] },
  },
  extra: { kept: false },
});

const find = (
  family: 'openai' | 'anthropic',
  at: ReturnType<typeof setup>,
  directories: string[] = [at.bin],
) =>
  findClient(family, {
    directories,
    // The provider apps on this computer are left out. Only CrewKite's own folder is listed.
    copies: clientCopies(family, at.environment, { platform: 'linux' }),
    managed: at.root,
    home: at.environment.HOME,
    cache: new Map(),
  } as Parameters<typeof findClient>[1]);

test(
  'a fetched client is kept and run only when its bytes match the published checksum and its signature names the vendor',
  macBuilds,
  async (t) => {
    const now = () => '2026-11-21T00:00:00.000Z';
    const binary = script('2.1.400 (Claude Code)');

    // The manifest names another checksum, so the download is dropped before any signature check.
    const tampered = setup(t);
    let verified = 0;
    const wrong = await fetchNewerClient('anthropic', {
      root: tampered.root,
      installed: '2.1.300',
      fetch: vendor(anthropicRelease('2.1.400', binary, sha256('another build'))).fetcher,
      verify: async () => void verified++,
      host: mac,
      now,
    });
    assert.equal(wrong.outcome, 'refused');
    assert.equal(verified, 0);
    assert.deepEqual(clientCopies('anthropic', tampered.environment, { platform: 'linux' }), []);

    // The checksum matches and the file carries no signature. The default check refuses it: on
    // macOS codesign does, and where there is no codesign nothing passes.
    const unsigned = setup(t);
    const refused = await fetchNewerClient('anthropic', {
      root: unsigned.root,
      installed: '2.1.300',
      fetch: vendor(anthropicRelease('2.1.400', binary)).fetcher,
      host: mac,
      now,
    });
    assert.equal(refused.outcome, 'refused');
    assert.match(refused.outcome === 'refused' ? refused.reason : '', /signature/);
    assert.deepEqual(clientCopies('anthropic', unsigned.environment, { platform: 'linux' }), []);
    assert.equal(find('anthropic', unsigned, []).client, undefined);
    // The same build would fail the same way, so the next look does not download it again.
    const again = vendor(anthropicRelease('2.1.400', binary));
    const second = await fetchNewerClient('anthropic', {
      root: unsigned.root,
      installed: '2.1.300',
      fetch: again.fetcher,
      verify: async () => {},
      host: mac,
      now,
    });
    assert.deepEqual(second, {
      outcome: 'current',
      version: '2.1.400',
      code: 'refused-before',
      hosts: ['downloads.claude.ai'],
    });
    assert.deepEqual(again.asked, [`${releases}/latest`]);

    // The registry names a tarball on another host. It is never asked and nothing is kept.
    const elsewhere = setup(t);
    const moved = vendor(openAiRelease(elsewhere.base, '0.200.0', 'downloads.example'));
    const stray = await fetchNewerClient('openai', {
      root: elsewhere.root,
      installed: '0.163.0',
      fetch: moved.fetcher,
      verify: async () => {},
      host: mac,
      now,
    });
    assert.deepEqual(stray, {
      outcome: 'unavailable',
      code: 'host',
      hosts: ['registry.npmjs.org'],
    });
    assert.equal(
      moved.asked.some((url) => url.includes('downloads.example')),
      false,
    );
    assert.deepEqual(clientCopies('openai', elsewhere.environment, { platform: 'linux' }), []);

    // The registry's integrity hash matches and the signature check names the vendor's team.
    const signed = setup(t);
    const checked: string[] = [];
    const published = vendor(openAiRelease(signed.base, '0.200.0'));
    const kept = await fetchNewerClient('openai', {
      root: signed.root,
      installed: '0.163.0',
      fetch: published.fetcher,
      verify: async (program, team) => void checked.push(`${basename(program)} ${team}`),
      host: mac,
      now,
    });
    assert.deepEqual(kept, {
      outcome: 'fetched',
      version: '0.200.0',
      hosts: ['registry.npmjs.org'],
    });
    // The client and the helper beside it are each checked against the vendor's team.
    assert.deepEqual(checked.sort(), ['codex 2DC432GLL2', 'rg 2DC432GLL2']);
    // Only the npm registry was asked.
    assert.deepEqual(
      [...new Set(published.asked.map((url) => new URL(url).host))],
      ['registry.npmjs.org'],
    );
    const found = find('openai', signed, []);
    assert.equal(found.client?.version, '0.200.0');
    assert.equal(found.client?.executable.startsWith(`${signed.root}/openai/0.200.0/`), true);
    assert.deepEqual(found.status.copy?.fetched, { version: '0.200.0', at: now() });
    assert.equal(found.status.copy?.place, 'crewkite');
  },
);

test('a client fetch that gets nothing says why in a code', async (t) => {
  const rows: {
    name: string;
    family: 'anthropic' | 'google';
    files: Record<string, string>;
    signal?: AbortSignal;
    /** A file where the family's clients folder goes, so the first local write fails. */
    blocked?: boolean;
    expect: FetchOutcome;
  }[] = [
    {
      name: 'a 404 for the latest pointer',
      family: 'anthropic',
      files: {},
      expect: { outcome: 'unavailable', code: 'http', hosts: ['downloads.claude.ai'] },
    },
    {
      name: 'a registry body that is not JSON',
      family: 'google',
      files: { [registry]: '<html>Service Unavailable</html>' },
      expect: { outcome: 'unavailable', code: 'registry', hosts: ['cdn.agentclientprotocol.com'] },
    },
    // A controller close aborts the fetch. The reply arrives and its body is never read.
    {
      name: 'a fetch the controller aborted',
      family: 'anthropic',
      files: anthropicRelease('2.1.400', script('2.1.400 (Claude Code)')),
      signal: AbortSignal.abort(),
      expect: { outcome: 'unavailable', code: 'stalled', hosts: ['downloads.claude.ai'] },
    },
    {
      name: 'a clients folder that is a file',
      family: 'anthropic',
      files: anthropicRelease('2.1.400', script('2.1.400 (Claude Code)')),
      blocked: true,
      expect: { outcome: 'unavailable', code: 'local', hosts: ['downloads.claude.ai'] },
    },
  ];
  for (const row of rows) {
    const at = setup(t);
    if (row.blocked) {
      mkdirSync(at.root, { recursive: true });
      writeFileSync(join(at.root, row.family), '');
    }
    const outcome = await fetchNewerClient(row.family, {
      root: at.root,
      installed: '1.0.0',
      fetch: vendor(row.files).fetcher,
      ...(row.signal ? { signal: row.signal } : {}),
      host: mac,
      now: () => '2026-11-24T00:00:00.000Z',
    });
    assert.deepEqual(outcome, row.expect, row.name);
  }
});

test("the Google agent is fetched only from the registry's one entry on Google's download host, with one registry read, and kept only when every program in it is signed by Google", {
  skip: process.platform !== 'darwin' && 'the archive is unpacked with the macOS bsdtar',
}, async (t) => {
  const now = () => '2026-11-23T00:00:00.000Z';
  const { base } = setup(t);
  const zip = `${googleReleases}/agy-acp-server-1.6.0-darwin-arm64.zip`;
  const tgz = `${googleReleases}/agy-acp-server-1.6.0-darwin-arm64.tar.gz`;
  const elsewhere = 'https://downloads.example/agy-extensions/releases/macos/agent-1.6.0.zip';
  const files = {
    [zip]: googleArchive(base, 'zip'),
    [tgz]: googleArchive(base, 'tgz'),
    [elsewhere]: googleArchive(base, 'zip'),
  };
  // The registry lists other agents beside Google's: one with an archive on its own host, one
  // through a package manager.
  const others = [
    {
      id: 'other',
      version: '9.0.0',
      distribution: {
        binary: {
          'darwin-aarch64': { archive: 'https://github.com/example/a.tar.gz', cmd: './a' },
        },
      },
    },
    { id: 'npm-only', version: '9.0.0', distribution: { npx: { package: '@example/other' } } },
  ];
  const google = (binary: Record<string, unknown> = {}) =>
    listed('1.6.0', { archive: zip, args: ['acp'], env: { AGENT_FLAG: '1' }, ...binary });
  const cdn = ['cdn.agentclientprotocol.com'];
  const both = [...cdn, 'dl.google.com'];
  const server = 'agy_acp_server.par EQHXZ8M8AV';
  const helper = 'localharness_external EQHXZ8M8AV';
  const rows: {
    name: string;
    agents: unknown[];
    moved?: Record<string, string>;
    refused?: string;
    unsigned?: string;
    /** Copies CrewKite holds before the fetch, and the version of the one in use. */
    held?: string[];
    inUse?: string;
    /** The route writes the record while the archive downloads. */
    routeNote?: boolean;
    expect: FetchOutcome;
    kept?: { cmd: string; args: string[] };
    folders?: string[];
    downloaded: string[];
    checked: string[];
  }[] = [
    {
      name: 'a zip archive',
      agents: [...others, google()],
      expect: { outcome: 'fetched', version: '1.6.0', hosts: both },
      kept: { cmd: './agy_acp_server.par', args: ['acp'] },
      downloaded: [zip],
      checked: [server, helper],
    },
    {
      name: 'a gzip tar archive with no arguments',
      agents: [google({ archive: tgz, args: undefined }), ...others],
      expect: { outcome: 'fetched', version: '1.6.0', hosts: both },
      kept: { cmd: './agy_acp_server.par', args: [] },
      downloaded: [tgz],
      checked: [server, helper],
    },
    {
      name: 'a second entry on the same host',
      agents: [google(), { ...google({ archive: tgz }), id: 'copy' }],
      expect: { outcome: 'unavailable', code: 'registry', hosts: cdn },
      downloaded: [],
      checked: [],
    },
    {
      name: 'an archive on another host',
      agents: [others[1], google({ archive: elsewhere })],
      expect: { outcome: 'unavailable', code: 'registry', hosts: cdn },
      downloaded: [],
      checked: [],
    },
    {
      name: 'a download that redirects',
      agents: [google()],
      moved: { [zip]: elsewhere },
      expect: { outcome: 'unavailable', code: 'network', hosts: both },
      downloaded: [zip],
      checked: [],
    },
    {
      name: 'arguments outside the list',
      agents: [google({ args: ['acp', '--yolo'] })],
      expect: { outcome: 'unavailable', code: 'registry', hosts: cdn },
      downloaded: [],
      checked: [],
    },
    {
      name: 'a launch file outside the folder',
      agents: [google({ cmd: '../agy_acp_server.par' })],
      expect: { outcome: 'unavailable', code: 'registry', hosts: cdn },
      downloaded: [],
      checked: [],
    },
    {
      name: 'a package manager entry only',
      agents: [
        {
          ...google(),
          distribution: {
            npx: { package: '@example/agent', args: ['acp'] },
            uvx: { package: 'example-agent', args: ['acp'] },
          },
        },
      ],
      expect: { outcome: 'unavailable', code: 'registry', hosts: cdn },
      downloaded: [],
      checked: [],
    },
    {
      name: 'a version the route already refused',
      agents: [google()],
      refused: '1.6.0',
      expect: { outcome: 'current', version: '1.6.0', code: 'refused-before', hosts: cdn },
      downloaded: [],
      checked: [],
    },
    {
      // The fetch prunes old copies but never the one in use, and a note the route wrote during
      // the download stays.
      name: 'the copy in use and a route note during the download',
      agents: [google()],
      held: ['1.4.5', '1.5.0'],
      inUse: '1.4.5',
      routeNote: true,
      expect: { outcome: 'fetched', version: '1.6.0', hosts: both },
      kept: { cmd: './agy_acp_server.par', args: ['acp'] },
      folders: ['1.4.5', '1.5.0', '1.6.0'],
      downloaded: [zip],
      checked: [server, helper],
    },
    {
      name: 'an unsigned helper',
      agents: [google()],
      unsigned: 'localharness_external',
      expect: {
        outcome: 'refused',
        version: '1.6.0',
        reason: 'Its signature does not name the Google Developer ID team EQHXZ8M8AV.',
        code: 'signature',
        hosts: both,
      },
      downloaded: [zip],
      checked: [server, helper],
    },
  ];
  for (const row of rows) {
    const at = setup(t);
    if (row.refused) {
      mkdirSync(at.root, { recursive: true });
      const refused = [{ sha256: 'a'.repeat(64), version: row.refused }];
      writeFileSync(
        managedRecordFile(at.root, 'google'),
        JSON.stringify({ fetched: null, notUsed: null, refused }),
      );
    }
    for (const version of row.held ?? []) {
      mkdirSync(join(at.root, 'google', version), { recursive: true });
      writeFileSync(join(at.root, 'google', version, 'agy'), 'held');
    }
    const published = vendor(
      { ...files, [registry]: JSON.stringify({ version: '1.0.0', agents: row.agents }) },
      row.moved,
    );
    const note = {
      version: '1.5.5',
      at: now(),
      reason: 'The copy in Example.app needs its own Google sign-in.',
      sticky: false,
      signIn: true,
      sha256: 'b'.repeat(64),
    };
    const routeRefused = [{ sha256: 'c'.repeat(64), version: '1.5.4' }];
    const checked: string[] = [];
    const outcome = await fetchNewerClient('google', {
      root: at.root,
      installed: '1.5.5',
      ...(row.inUse ? { inUse: row.inUse } : {}),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (row.routeNote && String(input) === zip)
          writeFileSync(
            managedRecordFile(at.root, 'google'),
            JSON.stringify({ fetched: null, notUsed: note, refused: routeRefused }),
          );
        return published.fetcher(input, init);
      }) as typeof fetch,
      verify: async (program, team) => {
        checked.push(`${basename(program)} ${team}`);
        if (basename(program) === row.unsigned) throw new Error('signature-refused');
      },
      host: mac,
      now,
    });
    assert.deepEqual(outcome, row.expect, row.name);
    // One read of the registry per fetch, and a download only from the entry it names.
    assert.deepEqual(
      published.asked.filter((url) => url === registry),
      [registry],
      row.name,
    );
    assert.deepEqual(
      published.asked.filter((url) => url !== registry),
      row.downloaded,
      row.name,
    );
    assert.deepEqual(checked.sort(), row.checked, row.name);
    if (row.unsigned) {
      const next = vendor({ [registry]: JSON.stringify({ version: '1.0.0', agents: row.agents }) });
      assert.deepEqual(
        await fetchNewerClient('google', {
          root: at.root,
          installed: '1.5.5',
          fetch: next.fetcher,
          host: mac,
          now,
        }),
        { outcome: 'current', version: '1.6.0', code: 'refused-before', hosts: cdn },
        row.name,
      );
      assert.deepEqual(next.asked, [registry], row.name);
    }
    const folder = join(at.root, 'google');
    if (!row.kept) {
      assert.equal(existsSync(join(folder, '1.6.0')), false, row.name);
      continue;
    }
    // The archive and the staging folder are gone. The launch line holds the entry's file and
    // arguments and nothing else, so the entry's environment is never applied.
    assert.deepEqual(readdirSync(folder).sort(), row.folders ?? ['1.6.0'], row.name);
    if (row.routeNote)
      assert.deepEqual(
        JSON.parse(readFileSync(managedRecordFile(at.root, 'google'), 'utf8')),
        { fetched: { version: '1.6.0', at: now() }, notUsed: note, refused: routeRefused },
        row.name,
      );
    assert.deepEqual(
      readdirSync(join(folder, '1.6.0')).sort(),
      ['NOTICE', 'agent.json', 'agy_acp_server.par', 'lib'],
      row.name,
    );
    const launch = join(folder, '1.6.0/agent.json');
    assert.deepEqual(JSON.parse(readFileSync(launch, 'utf8')), row.kept, row.name);
    assertMode(launch, 0o600, row.name);
  }
});

test(
  "a device whose only copy fails its checks offers to fetch CrewKite's own copy, and chat and the writer then run the fetched copy",
  macBuilds,
  async (t) => {
    const now = () => '2026-12-05T00:00:00.000Z';
    for (const [family, inside, release, label] of [
      [
        'openai',
        'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        (base: string) => openAiRelease(base, '0.200.0'),
        "Fetch CrewKite's own Codex",
      ],
      [
        'anthropic',
        'Claude.app/Contents/MacOS/claude',
        () => anthropicRelease('2.1.400', script('2.1.400 (Claude Code)')),
        "Fetch CrewKite's own Claude Code",
      ],
    ] as const) {
      const at = setup(t);
      const app = join(at.base, 'Applications', inside);
      const look = () =>
        findClient(family, {
          directories: [],
          copies: [app, ...clientCopies(family, at.environment, { platform: 'linux' })],
          managed: at.root,
          home: at.home,
          cache: new Map(),
        });

      // The only copy is one other users can change. It never runs, and the card offers the fetch.
      mkdirSync(join(app, '..'), { recursive: true, mode: 0o755 });
      writeFileSync(app, script('9.9.9'));
      chmodSync(app, 0o775);
      const refused = offerClientFetch(family, look().status, mac);
      assert.equal(refused.accepted, false, family);
      assert.equal(refused.fetchAction, label);
      assert.match(refused.message, /failed the file check/);
      assert(
        refused.message.endsWith(
          `Or press ${label}: it keeps a separate copy in CrewKite's folder and leaves this one alone.`,
        ),
        refused.message,
      );

      // The action and Check again both fetch from this base, here through the injected fetcher.
      const installed = clientFetchBase(family, refused);
      assert(installed, family);
      const fetched = await fetchNewerClient(family, {
        root: at.root,
        installed,
        fetch: vendor(release(at.base)).fetcher,
        verify: async () => {},
        host: mac,
        now,
      });
      assert.equal(fetched.outcome, 'fetched', family);

      // The card now names the fetched copy, the writer runs it, and the person's copy is as it was.
      const runs = look();
      assert.equal(runs.status.accepted, true, family);
      assert.equal(offerClientFetch(family, runs.status, mac).fetchAction, undefined, family);
      assert.equal(runs.status.copy?.place, 'crewkite', family);
      assert.match(runs.status.message, / found in CrewKite's own folder\. /);
      const writer =
        family === 'openai'
          ? openAiWriterProfile(
              openAiClientResolution(runs, at.environment, 'openai-file-v1'),
              'openai-file-v1',
              mac,
            )
          : anthropicWriterProfile(anthropicClientResolution(runs, at.environment), undefined, mac);
      assert.equal(writer.facts.available, true, family);
      assert.equal(writer.client?.executable, runs.client?.executable, family);
      assert(writer.client?.executable.startsWith(`${at.root}/`), family);
      assert.equal(readFileSync(app, 'utf8'), script('9.9.9'));
    }
  },
);

test(
  'a newer device copy that fails the compatibility check is named and skipped, the fetch is offered, and the fetched copy runs chat and the writer',
  macBuilds,
  async (t) => {
    const now = () => '2026-12-05T00:00:00.000Z';
    t.after(() => {
      forgetProbes();
      forgetClientRecord('anthropic');
    });
    // The help text a build prints, listing every flag CrewKite passes but the ones left out.
    const help = (left: string[]) => () =>
      PASSED_FLAGS.filter((flag) => !left.includes(flag))
        .map((flag) => `  ${flag}  described`)
        .join('\n');
    const rows = [
      {
        family: 'openai',
        inside:
          'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        line: 'codex-cli 0.173.0-alpha.4.1',
        release: (base: string) => openAiRelease(base, '0.200.0'),
        named: 'Codex 0.173.0-alpha.4.1 in ChatGPT.app failed the connect-time check.',
      },
      {
        family: 'anthropic',
        inside:
          'home/Library/Application Support/Claude/claude-code/2.1.400/b1/claude.app/Contents/MacOS/claude',
        line: '2.1.400 (Claude Code)',
        release: () => anthropicRelease('2.1.500', script('2.1.500 (Claude Code)')),
        named: "Claude Code 2.1.400 in Claude.app's own folder failed the flag check.",
      },
    ] as const;
    for (const row of rows) {
      const { family } = row;
      forgetProbes();
      const at = setup(t);
      const app = client(dirname(join(at.base, row.inside)), basename(row.inside), row.line);
      const look = () =>
        findClient(family, {
          directories: [],
          copies: [app, ...clientCopies(family, at.environment, { platform: 'linux' })],
          managed: at.root,
          home: at.home,
          cache: new Map(),
        });
      const first = look();
      assert.equal(first.client?.executable, app, family);
      const copy = first.client as NonNullable<typeof first.client>;

      // The newer copy fails a check its version cannot show: two failed connect-time reads in a
      // row, or a help text without a flag that limits the client.
      if (family === 'openai') {
        const failure = 'It answered thread/start with another sandbox.';
        assert.equal(connectReadEnded(at.root, family, app, failure, now, copy), false);
        assert.equal(connectReadEnded(at.root, family, app, failure, now, copy), true);
      } else
        assert.equal(
          probeClient({
            ...copy,
            environment: at.environment,
            managed: at.root,
            help: help(['--permission-prompts']),
          }),
          false,
        );

      // The card names the copy and the check, offers the fetch, and the file stays as it was.
      const refused = offerClientFetch(family, look().status, mac);
      assert.equal(refused.accepted, false, family);
      assert.equal(refused.summary, row.named);
      assert(refused.message.startsWith(row.named), refused.message);
      assert.equal(
        refused.fetchAction,
        `Fetch CrewKite's own ${family === 'openai' ? 'Codex' : 'Claude Code'}`,
      );
      assert.equal(readFileSync(app, 'utf8'), script(row.line));

      const fetched = await fetchNewerClient(family, {
        root: at.root,
        installed: clientFetchBase(family, refused) as string,
        fetch: vendor(row.release(at.base)).fetcher,
        verify: async () => {},
        host: mac,
        now,
      });
      assert.equal(fetched.outcome, 'fetched', family);

      // The fetched copy passes the same check, and chat and the writer run it.
      const runs = look();
      const ran = runs.client as NonNullable<typeof runs.client>;
      assert(ran.executable.startsWith(`${at.root}/`), family);
      if (family === 'anthropic')
        assert.equal(
          probeClient({ ...ran, environment: at.environment, managed: at.root, help: help([]) }),
          true,
        );
      const writer =
        family === 'openai'
          ? openAiWriterProfile(
              openAiClientResolution(runs, at.environment, 'openai-file-v1'),
              'openai-file-v1',
              mac,
            )
          : anthropicWriterProfile(anthropicClientResolution(runs, at.environment), undefined, mac);
      assert.equal(writer.facts.available, true, family);
      assert.equal(writer.client?.executable, ran.executable, family);
    }
  },
);

test('a fetch that got no copy says why on the card and holds the offer back when the same press would get the same answer', (t) => {
  const at = setup(t);
  mkdirSync(at.root, { recursive: true });
  writeFileSync(
    managedRecordFile(at.root, 'openai'),
    JSON.stringify({
      fetched: null,
      notUsed: {
        version: '0.200.0',
        at: '2026-12-05',
        reason: 'Its signature did not match.',
        sticky: true,
      },
    }),
  );
  const missing = clientVersionStatus('openai', { state: 'missing' });
  const rows: [string, Parameters<typeof afterFetch>[2], string | null, boolean][] = [
    ['no fetch yet', undefined, null, false],
    [
      'a download that failed its checksum, which may pass the next time',
      {
        outcome: 'refused',
        version: '0.200.0',
        reason: 'The checksum did not match.',
        code: 'checksum',
      },
      'CrewKite fetched Codex 0.200.0 and did not keep it. The checksum did not match.',
      false,
    ],
    [
      'a build whose signature failed',
      {
        outcome: 'refused',
        version: '0.200.0',
        reason: 'Its signature did not match.',
        code: 'signature',
      },
      'CrewKite fetched Codex 0.200.0 and did not keep it. Its signature did not match.',
      true,
    ],
    [
      'the newest build failed before',
      { outcome: 'current', version: '0.200.0', code: 'refused-before' },
      'The newest published Codex, 0.200.0, failed a check before, so CrewKite did not fetch it again. Its signature did not match.',
      true,
    ],
    [
      'a download that stalled',
      { outcome: 'unavailable', code: 'stalled' },
      'The last fetch got nothing: the download stalled or ran out of time.',
      false,
    ],
  ];
  for (const [name, ended, line, hold] of rows) {
    const after = afterFetch('openai', missing, ended, at.root);
    assert.equal(after.status.message, line ? `${missing.message} ${line}` : missing.message, name);
    assert.equal(after.hold, hold, name);
  }
});

test("the fetch offer promises to leave the failed copy alone only when it is not CrewKite's own", (t) => {
  const at = setup(t);
  const own = client(join(at.root, 'openai/0.200.0'), 'codex', 'codex-cli 0.200.0');
  const device = client(join(at.base, 'apps'), 'codex', 'codex-cli 0.200.0');
  const offer = (path: string) =>
    offerClientFetch(
      'openai',
      clientVersionStatus('openai', {
        state: 'untrusted',
        path,
        why: 'shared-write',
        managed: at.root,
      }),
      mac,
    ).message;
  assert.match(offer(device), /and leaves this one alone\.$/);
  assert.match(offer(own), /in CrewKite's own folder failed the file check/);
  assert.match(offer(own), /to fetch a newer build into CrewKite's own folder\.$/);
});

test('a refused device copy runs again once its file changes or Check again clears the refusal', (t) => {
  const at = setup(t);
  const app = client(join(at.base, 'apps'), 'codex', 'codex-cli 0.173.0');
  const look = () =>
    findClient('openai', {
      directories: [],
      copies: [app],
      managed: at.root,
      home: at.home,
      cache: new Map(),
    });
  const copy = look().client as NonNullable<ReturnType<typeof look>['client']>;
  const refuse = () =>
    refuseDeviceCopy(at.root, 'openai', copy, 'connect-time check', 'It closed.');
  assert.equal(refuse(), true);
  assert.equal(look().client, undefined);
  // A refused fetched build stays refused when Check again clears the device copies.
  const fetched = { sha256: 'f'.repeat(64), version: '0.180.0' };
  const record = readManagedRecord(at.root, 'openai');
  writeFileSync(
    managedRecordFile(at.root, 'openai'),
    JSON.stringify({ ...record, refused: [...(record.refused ?? []), fetched] }),
  );
  clearDeviceRefusals(at.root, 'openai');
  assert.equal(look().client?.executable, app);
  assert.deepEqual(readManagedRecord(at.root, 'openai').refused, [fetched]);
  assert.equal(refuse(), true);
  appendFileSync(app, '# updated\n');
  assert.equal(look().client?.executable, app);
});

const install = {
  openai:
    'Codex was not found on this computer. Install it with npm install -g @openai/codex@latest, or install the ChatGPT app, then press Check again.',
  anthropic:
    'Claude Code was not found on this computer. Install it and sign in, then press Check again.',
};
const fetchLabel = {
  openai: "Fetch CrewKite's own Codex",
  anthropic: "Fetch CrewKite's own Claude Code",
};
const fetchOffer = (family: 'openai' | 'anthropic') =>
  `Or press ${fetchLabel[family]} to fetch the newest published build into CrewKite's own folder.`;

/**
 * A controller on a device with no client copy, unless `status` names one. `fetcher` answers the
 * vendor's hosts, and a controller opened without `managed` may not fetch, as the bench may not.
 */
function noCopyController(
  t: { after(work: () => void): void },
  options: {
    managed?: boolean;
    host?: { platform: string; arch: string };
    fetcher?: typeof fetch;
    status?: (family: 'openai' | 'anthropic') => ReturnType<typeof clientVersionStatus>;
  } = {},
) {
  const at = setup(t);
  const asked: string[] = [];
  const ids = createTestIds('2026-12-05T00:00:00.000Z');
  const answer = options.fetcher ?? (async () => new Response('not found', { status: 404 }));
  const controller = new Controller({
    home: join(at.base, 'controller'),
    now: createTestClock('2026-12-05T00:00:00.000Z').now,
    id: ids,
    chatClients: {
      openai: () => ({
        status: options.status?.('openai') ?? clientVersionStatus('openai', { state: 'missing' }),
      }),
      anthropic: () => ({
        status:
          options.status?.('anthropic') ?? clientVersionStatus('anthropic', { state: 'missing' }),
      }),
    },
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    ...(options.managed === false
      ? {}
      : {
          managedClients: {
            root: at.root,
            fetch: (async (url: string | URL | Request, init?: RequestInit) => {
              asked.push(String(url));
              return answer(url, init);
            }) as typeof fetch,
            host: options.host ?? mac,
          },
        }),
  });
  t.after(() => controller.close());
  const check = (
    family: 'openai' | 'anthropic',
    fetch?: true,
    kind: 'desktop' | 'cli' = 'desktop',
  ) =>
    controller.execute(
      CommandSchema.parse({
        protocol: 1,
        key: ids('cmd'),
        actor: { id: 'card', kind },
        command: 'CheckProviderClient',
        payload: { family, ...(fetch ? { fetch } : {}) },
      }),
      'local-owner',
    );
  // The card reads again on this event when a fetch ends.
  const cardChanged = (family: 'openai' | 'anthropic') =>
    new Promise<unknown>((resolve) =>
      controller.subscribe((event) => {
        if (
          event.type === 'chat.catalog' &&
          (event.payload as { family?: string }).family === family
        )
          resolve(event.payload);
      }),
    );
  return { at, asked, controller, check, cardChanged };
}

test('with no copy on the device the fetch action shows beside the install step, and Check again alone fetches nothing', async (t) => {
  const { at, asked, controller, check } = noCopyController(t);
  for (const family of ['openai', 'anthropic'] as const) {
    const status = controller.chatClientFor(family).status;
    assert.equal(status.fetchAction, fetchLabel[family]);
    assert.equal(status.message, `${install[family]} ${fetchOffer(family)}`);
    // Check again answers with the same line and checks a refused copy on the device again.
    refuseDeviceCopy(
      at.root,
      family,
      { sha256: 'a'.repeat(64), version: '1.0.0' },
      'flag check',
      'It does not list a flag.',
    );
    assert.deepEqual(await check(family), { outcome: 'applied', next: status.message });
    assert.equal(readManagedRecord(at.root, family).refused, undefined, family);
  }
  assert.deepEqual(asked, []);
});

test('only a press on the desktop card fetches a client', async (t) => {
  const { asked, check } = noCopyController(t);
  for (const family of ['openai', 'anthropic'] as const)
    assert.deepEqual(await check(family, true, 'cli'), {
      outcome: 'denied',
      reason: 'desktop-actor-only',
    });
  assert.deepEqual(asked, []);
});

test('a fetch press asks the vendor once, and the card says what the fetch got when it ends', async (t) => {
  const { asked, controller, check, cardChanged } = noCopyController(t);
  for (const family of ['openai', 'anthropic'] as const) {
    const changed = cardChanged(family);
    assert.equal((await check(family, true)).reason, 'client-fetch-started');
    assert.equal(asked.length, 1, family);
    asked.length = 0;
    assert.deepEqual(await changed, { family, models: 0, reason: null });
    // A failed download can pass on the next press, so the offer stays.
    assert.equal(
      controller.chatClientFor(family).status.message,
      `${install[family]} The last fetch got nothing: the vendor's server did not send the build. ${fetchOffer(family)}`,
    );
  }
});

test('a download that fails its checksum keeps the fetch offer, and Check again clears the line about it', async (t) => {
  const release = anthropicRelease('2.1.500', script('2.1.500 (Claude Code)'), '0'.repeat(64));
  const { controller, check, cardChanged } = noCopyController(t, {
    fetcher: vendor(release).fetcher,
  });
  const changed = cardChanged('anthropic');
  assert.equal((await check('anthropic', true)).reason, 'client-fetch-started');
  await changed;
  const after = controller.chatClientFor('anthropic').status;
  assert.equal(after.fetchAction, fetchLabel.anthropic);
  assert.match(after.message, /did not keep it\. The download did not match the checksum/);
  assert.deepEqual(await check('anthropic'), {
    outcome: 'applied',
    next: `${install.anthropic} ${fetchOffer('anthropic')}`,
  });
});

test('a controller that may not fetch shows the install step alone, and its press fetches nothing', async (t) => {
  const { controller, check } = noCopyController(t, { managed: false });
  for (const family of ['openai', 'anthropic'] as const) {
    const alone = controller.chatClientFor(family).status;
    assert.equal(alone.fetchAction, undefined, family);
    assert.equal(alone.message, install[family]);
    assert.deepEqual(await check(family, true), { outcome: 'applied', next: install[family] });
  }
});

test('on a computer CrewKite fetches no builds for, Check again and the fetch press claim no fetch and ask no host', async (t) => {
  // A copy is on the device, so Check again would look for a newer build on a Mac.
  const { asked, controller, check } = noCopyController(t, {
    host: { platform: 'linux', arch: 'x64' },
    status: (family) =>
      clientVersionStatus(family, {
        state: 'version',
        path: '/opt/client',
        version: family === 'openai' ? '0.170.0' : '2.1.400',
      }),
  });
  for (const family of ['openai', 'anthropic'] as const) {
    assert.equal(controller.chatClientFor(family).status.fetchAction, undefined, family);
    assert.equal((await check(family)).reason, undefined, family);
    assert.equal((await check(family, true)).reason, undefined, family);
  }
  assert.deepEqual(asked, []);
});

test(
  "a copy on the device refused by its check does not stop CrewKite fetching the vendor's build of that version",
  macBuilds,
  async (t) => {
    const at = setup(t);
    refuseDeviceCopy(
      at.root,
      'anthropic',
      { sha256: 'b'.repeat(64), version: '2.1.500' },
      'flag check',
      'It does not list a flag.',
    );
    const fetched = await fetchNewerClient('anthropic', {
      root: at.root,
      installed: '2.1.400',
      fetch: vendor(anthropicRelease('2.1.500', script('2.1.500 (Claude Code)'))).fetcher,
      verify: async () => {},
      host: mac,
      now: () => '2026-12-05T00:00:00.000Z',
    });
    assert.equal(fetched.outcome, 'fetched');
  },
);

test('a device copy that fails two connect-time reads in a row is skipped by the next resolution', async (t) => {
  const at = setup(t);
  const app = client(join(at.base, 'apps'), 'codex', 'codex-cli 0.173.0');
  const ids = createTestIds('2026-12-05T00:00:00.000Z');
  // The model read starts the client through this spawn. It answers initialize with a line that
  // is not JSON, which is the client failing its connect-time read.
  const broken = fixture.replace(
    '  let result = replies[message.method];',
    `  if (message.method === 'initialize') { process.stdout.write('not json\\n'); return; }
  let result = replies[message.method];`,
  );
  const controller = new Controller({
    home: join(at.base, 'controller'),
    now: createTestClock('2026-12-05T00:00:00.000Z').now,
    id: ids,
    chatClients: {
      openai: () =>
        openAiClientResolution(
          findClient('openai', {
            directories: [],
            copies: [app],
            managed: at.root,
            home: at.base,
            cache: new Map(),
          }),
          at.environment,
        ),
    },
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    managedClients: { root: at.root, fetch: vendor({}).fetcher, host: mac },
    nativeSpawn: (_executable, args, options) =>
      spawn(
        process.execPath,
        ['-e', broken, 'success', args.at(-1) === 'list' ? 'features' : 'app-server'],
        options,
      ),
  });
  t.after(() => controller.close());
  const refresh = () =>
    controller.execute(
      CommandSchema.parse({
        protocol: 1,
        key: ids('cmd'),
        actor: { id: 'card', kind: 'desktop' },
        command: 'RefreshChatModels',
        expectedRevision: 0,
        payload: { family: 'openai' },
      }),
      'local-owner',
    );
  assert.equal(controller.chatClientFor('openai').profile?.client?.executable, app);
  await refresh();
  assert.equal(controller.chatClientFor('openai').profile?.client?.executable, app);
  const second = await refresh();
  assert.match(second.next ?? '', /failed two connect-time reads in a row/);
  const after = controller.chatClientFor('openai');
  assert.equal(after.profile, undefined);
  assert.match(after.status.summary ?? '', /failed the connect-time check/);
});

test('a device copy whose chat turns fail their connect-time read twice in a row is no longer run', async (t) => {
  const at = setup(t);
  const app = client(join(at.base, 'apps'), 'codex', 'codex-cli 0.175.0');
  // The client answers initialize with an error, which is a failed connect-time read.
  const refusing = fixture.replace(
    '  let result = replies[message.method];',
    `  if (message.method === 'initialize') { process.stdout.write(JSON.stringify({id:message.id,error:{code:-32600,message:'refused'}})+'\\n'); return; }
  let result = replies[message.method];`,
  );
  const context = await storeSetup(t, {
    chatClients: {
      openai: () =>
        openAiClientResolution(
          findClient('openai', {
            directories: [],
            copies: [app],
            managed: at.root,
            home: at.base,
            cache: new Map(),
          }),
          at.environment,
        ),
    },
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    managedClients: { root: at.root, fetch: vendor({}).fetcher, host: mac },
    nativeSpawn: (_executable, args, options) =>
      spawn(
        process.execPath,
        ['-e', refusing, 'success', args.at(-1) === 'list' ? 'features' : 'app-server'],
        options,
      ),
  });
  const { controller, command } = context;
  const task = (await controller.execute(CommandSchema.parse(context.draft), 'local-owner'))
    .entity as { id: string; revision: number };
  const turn = async (text: string) => {
    const ended = new Promise<void>((resolve) => {
      const stop = controller.store.subscribe((event) => {
        if (event.type !== 'chat.turn' || event.payload.state === 'running') return;
        stop();
        resolve();
      });
    });
    const revision = controller.store.get<{ revision: number }>('task', task.id)?.revision;
    const sent = await controller.execute(
      CommandSchema.parse(
        command(
          'SendChatMessage',
          {
            taskId: task.id,
            text,
            selection: { family: 'openai', model: 'gpt-6.1-sol', effort: 'default' },
          },
          revision,
        ),
      ),
      'local-owner',
    );
    assert.equal(sent.outcome, 'applied', JSON.stringify(sent));
    await ended;
  };
  await turn('First look.');
  assert.equal(controller.chatClientFor('openai').profile?.client?.executable, app);
  await turn('Second look.');
  const after = controller.chatClientFor('openai');
  assert.equal(after.profile, undefined);
  assert.match(after.status.summary ?? '', /failed the connect-time check/);
});

test('a copy whose thread settings a writer refused keeps chat, and its writers stay off with the reason until Check again', async (t) => {
  const at = setup(t);
  const app = client(join(at.base, 'apps'), 'codex', 'codex-cli 0.173.0');
  const ids = createTestIds('2026-12-05T00:00:00.000Z');
  const chat = () =>
    openAiClientResolution(
      findClient('openai', {
        directories: [],
        copies: [app],
        managed: at.root,
        home: at.base,
        cache: new Map(),
      }),
      at.environment,
      'openai-file-v1',
    );
  const controller = new Controller({
    home: join(at.base, 'controller'),
    now: createTestClock('2026-12-05T00:00:00.000Z').now,
    id: ids,
    chatClients: { openai: chat },
    nativeProfiles: () => [openAiWriterProfile(chat(), 'openai-file-v1', mac)],
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
  });
  t.after(() => controller.close());
  const writer = () =>
    controller.resolveProfiles().find((profile) => profile.facts.id === 'openai-file-v1');
  assert.equal(writer()?.facts.available, true);
  // What the launch records when the writer's thread/start reply named a permission profile.
  const sha256 = chat().profile?.client?.sha256 as string;
  const reason =
    'Codex 0.173.0 answered thread/start with activePermissionProfile set to something CrewKite did not ask for, so the writer stopped there.';
  controller.writerRefusals.set(sha256, reason);
  assert.equal(writer()?.facts.reason, 'client-build-mismatch');
  const card = controller.chatClientFor('openai');
  assert.equal(card.profile?.client?.executable, app);
  assert.equal(card.status.summary, reason);
  await controller.execute(
    CommandSchema.parse({
      protocol: 1,
      key: ids('cmd'),
      actor: { id: 'card', kind: 'desktop' },
      command: 'CheckProviderClient',
      payload: { family: 'openai' },
    }),
    'local-owner',
  );
  assert.equal(writer()?.facts.available, true);
  assert.equal(controller.chatClientFor('openai').status.summary, undefined);
});

test('a writer whose thread comes back under a permission profile stops naming the field and the build, and the writers leave that copy', async (t) => {
  const context = await nativeSetup(t, 'profile-drift');
  const { controller, appointment, task, command } = context;
  const prepared = await controller.execute(
    CommandSchema.parse(
      command(
        'PrepareNativeRun',
        {
          taskId: task.id,
          profileId: context.fixtureProfile.facts.id,
          targetPath: appointment.target.path,
          policy: appointment.policy,
          consent: 'explicit',
        },
        task.revision,
      ),
    ),
    'local-owner',
  );
  assert.equal(prepared.outcome, 'applied');
  const ended = Promise.withResolvers<void>();
  context.observe(controller, (event) => {
    if (event.type === 'task.updated' && event.payload.state !== 'running') ended.resolve();
  });
  const revision = controller.snapshot().tasks[0].revision;
  const runId = (prepared.entity as { id: string }).id;
  assert.equal(
    (
      await controller.execute(
        CommandSchema.parse(command('StartRun', { taskId: task.id, runId }, revision)),
        'local-owner',
      )
    ).outcome,
    'applied',
  );
  await context.wait('refused thread', ended.promise);
  assert.equal(
    controller.snapshot().tasks[0].next,
    `Codex ${process.version} answered thread/start with activePermissionProfile set to something CrewKite did not ask for, so the writer stopped there. The writers stay off this copy until Check again on the OpenAI card.`,
  );
  const writer = controller
    .resolveProfiles()
    .find((profile) => profile.facts.id === 'openai-file-v1');
  assert.deepEqual(
    [writer?.facts.available, writer?.facts.reason],
    [false, 'client-build-mismatch'],
  );
});

test(
  'a fetched client that fails its connect-time read is not used and the last good copy runs',
  macBuilds,
  (t) => {
    const at = setup(t);
    t.after(() => {
      forgetProbes();
      forgetClientRecord('anthropic');
    });
    forgetProbes();
    client(at.bin, 'claude', '2.1.300 (Claude Code)');
    client(join(at.root, 'anthropic/2.1.400'), 'claude', '2.1.400 (Claude Code)');
    const fetched = find('anthropic', at);
    assert.equal(fetched.client?.version, '2.1.400');

    // The fetched build's help does not list a flag that limits the client.
    const lists = PASSED_FLAGS.filter((flag) => flag !== '--permission-prompts');
    probeClient({
      executable: fetched.client?.executable as string,
      sha256: fetched.client?.sha256 as string,
      version: '2.1.400',
      environment: at.environment,
      help: () => lists.map((flag) => `  ${flag}  described`).join('\n'),
      now: () => '2026-11-21T00:00:00.000Z',
    } as Parameters<typeof probeClient>[0]);

    const after = find('anthropic', at);
    assert.equal(after.client?.version, '2.1.300');
    assert.equal(after.client?.executable, join(at.bin, 'claude'));
    assert.equal(existsSync(join(at.root, 'anthropic/2.1.400')), false);
    // The record says which fetched build is not used and why, for the card's one line.
    assert.equal(after.status.copy?.place, 'search-path');
    assert.equal(after.status.copy?.notUsed?.version, '2.1.400');
    assert.match(after.status.copy?.notUsed?.reason ?? '', /--permission-prompts/);
  },
);

test(
  'fetching touches only the folder CrewKite owns: a client the person installed is never changed and one earlier fetched copy stays',
  macBuilds,
  async (t) => {
    const at = setup(t);
    const mine = client(at.bin, 'claude', '2.1.300 (Claude Code)');
    const before = { bytes: readFileSync(mine, 'utf8'), stat: lstatSync(mine, { bigint: true }) };
    client(join(at.root, 'anthropic/2.1.350'), 'claude', '2.1.350 (Claude Code)');
    client(join(at.root, 'anthropic/2.1.360'), 'claude', '2.1.360 (Claude Code)');

    const result = await fetchNewerClient('anthropic', {
      root: at.root,
      installed: '2.1.360',
      fetch: vendor(anthropicRelease('2.1.400', script('2.1.400 (Claude Code)'))).fetcher,
      verify: async () => {},
      host: mac,
      now: () => '2026-11-21T00:00:00.000Z',
    });
    assert.deepEqual(result, {
      outcome: 'fetched',
      version: '2.1.400',
      hosts: ['downloads.claude.ai'],
    });
    // The new copy and the one before it stay. The older one goes.
    assert.deepEqual(
      readdirSync(join(at.root, 'anthropic'))
        .filter((name) => /^\d/.test(name))
        .sort(),
      ['2.1.360', '2.1.400'],
    );
    // A failed connect-time read of the person's own client removes nothing.
    assert.equal(
      refuseManagedClient(at.root, 'anthropic', mine, 'It did not answer.', () => 'now'),
      false,
    );
    const after = lstatSync(mine, { bigint: true });
    assert.equal(readFileSync(mine, 'utf8'), before.bytes);
    for (const field of ['ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'] as const)
      assert.equal(after[field], before.stat[field], field);
    assert.deepEqual(readdirSync(at.bin), ['claude']);
  },
);
