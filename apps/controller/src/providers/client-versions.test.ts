import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { test } from 'node:test';
import { programName, setMode, writeProgram } from '@crewkite/testkit/program';
import { anthropicClientResolution, anthropicWriterProfile } from './anthropic/profile.ts';
import {
  CLIENT_VERSIONS,
  type ClientReads,
  clientCopies,
  clientFileTrust,
  clientVersionState,
  clientVersionStatus,
  type FoundClient,
  findClient,
  forgetClientReads,
  foundLocationTrust,
  inspectClients,
  parseClientVersion,
  unreadableRetryMs,
} from './client-versions.ts';
import { openAiClientResolution, openAiWriterProfile } from './openai/profile.ts';

const windows = process.platform === 'win32';
const row = { tested: '0.163.0', minimum: '0.150.0' };
const mac = { platform: 'darwin', arch: 'arm64' };

/** The single-file writer profile for a found client, as each family's resolver builds it. */
function writerFor(
  family: 'openai' | 'anthropic',
  found: FoundClient,
  environment: NodeJS.ProcessEnv,
) {
  return family === 'openai'
    ? openAiWriterProfile(
        openAiClientResolution(found, environment, 'openai-file-v1'),
        'openai-file-v1',
        mac,
      )
    : anthropicWriterProfile(anthropicClientResolution(found, environment), undefined, mac);
}

test('the chat path accepts a client at or above the minimum, a new major build included, and refuses an older one', () => {
  for (const [output, state] of [
    ['codex-cli 0.163.0', 'tested'],
    ['codex-cli 0.170.2', 'newer'],
    ['0.163.1', 'newer'],
    ['codex-cli 0.155.4', 'supported'],
    ['0.150.0', 'supported'],
    ['codex-cli 0.149.9', 'older'],
    ['0.9.0', 'older'],
    // A later major release runs too. The connect-time reads decide what it may do.
    ['1.0.0', 'newer'],
    ['codex-cli 2.3.1', 'newer'],
    // A prerelease ranks below its own release.
    ['0.163.0-alpha.2', 'supported'],
    ['0.164.0-beta.1', 'newer'],
    ['0.150.0-rc.1', 'older'],
    // A leading v and build metadata change nothing.
    ['v0.163.0', 'tested'],
    ['v0.171.0+build.7', 'newer'],
    ['agy v0.149.0', 'older'],
    // No version in the output is unreadable.
    ['', 'unreadable'],
    ['codex-cli unknown', 'unreadable'],
    ['0.163', 'unreadable'],
    ['00.163.0', 'unreadable'],
    // Under major 0 a newer minor is accepted as newer: one client ships a new 0.minor weekly.
    ['0.200.0', 'newer'],
    // A line announcing an update names another version and is skipped.
    ['Update available: 0.180.0 -> run npm install\ncodex-cli 0.163.0', 'tested'],
    ['codex-cli 0.164.0\nThe latest version is 1.0.0', 'newer'],
    // When every line is a notice, the first version on the first line is the client's own.
    ['0.163.0 (x) update available 0.170.0', 'tested'],
    ['codex-cli 0.164.0, latest is 0.171.0\nRun the update to get it', 'newer'],
    ['An update is available', 'unreadable'],
  ] as const)
    assert.equal(clientVersionState(output, row), state, output);
  assert.equal(clientVersionState(null, row), 'unreadable');
});

test('prerelease builds order by semantic versioning, numbers by value', () => {
  const rows = [
    ['0.164.0-alpha', '0.164.0-alpha.1'],
    ['0.164.0-alpha.1', '0.164.0-alpha.beta'],
    ['0.164.0-alpha.2', '0.164.0-alpha.10'],
    ['0.164.0-beta.2', '0.164.0-beta.11'],
    ['0.164.0-rc.1', '0.164.0'],
    ['0.164.0-9', '0.164.0-10'],
    ['0.164.0-10', '0.164.0-alpha'],
  ] as const;
  for (const [lower, higher] of rows) {
    // With the lower build as the tested one the higher reads as newer, and never the reverse.
    assert.equal(
      clientVersionState(higher, { tested: lower, minimum: '0.1.0' }),
      'newer',
      `${higher} > ${lower}`,
    );
    assert.equal(
      clientVersionState(lower, { tested: higher, minimum: '0.1.0' }),
      'supported',
      `${lower} < ${higher}`,
    );
  }
});

test('each family names its own tested build, minimum and update command, with the minimum in the tested major', () => {
  for (const [family, value] of Object.entries(CLIENT_VERSIONS)) {
    const tested = parseClientVersion(value.tested);
    const minimum = parseClientVersion(value.minimum);
    assert(tested && minimum, family);
    assert.equal(tested.core[0], minimum.core[0], family);
    assert.equal(clientVersionState(value.tested, value), 'tested', family);
    assert.equal(
      clientVersionState(value.minimum, value),
      (value.minimum as string) === value.tested ? 'tested' : 'supported',
      family,
    );
    assert(value.update.length > 0, family);
  }
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(CLIENT_VERSIONS).map(([family, value]) => [
        family,
        [value.tested, value.minimum],
      ]),
    ),
    {
      openai: ['0.163.0', '0.133.0'],
      anthropic: ['2.1.316', '2.1.259'],
      google: ['1.4.2', '1.4.0'],
    },
  );
});

test('the client matrix in docs/providers.md states the tested and minimum builds of every family', () => {
  const labels: Record<keyof typeof CLIENT_VERSIONS, string> = {
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    google: 'Google quota reader',
  };
  const lines = readFileSync(
    new URL('../../../../docs/providers.md', import.meta.url),
    'utf8',
  ).split('\n');
  const header = lines.findIndex((line) => line.startsWith('| Family | Client | Tested build'));
  assert.notEqual(header, -1, 'the client matrix header');
  const cellsOf = (line: string) =>
    line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
  const columns = cellsOf(lines[header] ?? '');
  const rows = new Map<string, string[]>();
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const cells = cellsOf(line);
    rows.set(cells[0] ?? '', cells);
  }
  for (const [family, label] of Object.entries(labels)) {
    const cells = rows.get(label);
    assert(cells, `${family} row`);
    const value = CLIENT_VERSIONS[family as keyof typeof CLIENT_VERSIONS];
    assert.equal(cells[columns.indexOf('Tested build')], value.tested, family);
    assert.equal(cells[columns.indexOf('Minimum')], value.minimum, family);
  }
});

test('Settings and the CLI name the found version and the state in plain words', () => {
  const at = (family: keyof typeof CLIENT_VERSIONS, version: string | null) =>
    clientVersionStatus(family, { state: 'version', path: '/opt/homebrew/bin/client', version });
  for (const [status, accepted, message] of [
    // The Codex version is information: every build runs, and the card says what was checked.
    [
      at('openai', 'codex-cli 0.170.2'),
      true,
      'Codex 0.170.2 found. Checked with 0.163.0 on 2 Nov 2026; this build is newer than the last checked build.',
    ],
    [at('openai', '0.163.0'), true, 'Codex 0.163.0 found, checked on 2 Nov 2026.'],
    [
      at('openai', '1.0.0'),
      true,
      'Codex 1.0.0 found. Checked with 0.163.0 on 2 Nov 2026; this build is newer than the last checked build.',
    ],
    [
      at('openai', '0.125.0'),
      true,
      'Codex 0.125.0 found. Checked with 0.163.0 on 2 Nov 2026; this build is older than 0.133.0, so read-only turns ask before each command.',
    ],
    // The minimum is the first build with every flag the usage read and the writer pass.
    [
      at('anthropic', '2.1.258 (Claude Code)'),
      false,
      'Claude Code 2.1.258 at /opt/homebrew/bin/client failed the version check: it is older than the minimum 2.1.259. Update it with claude update, then press Check again.',
    ],
    [
      at('anthropic', '2.1.259 (Claude Code)'),
      true,
      'Claude Code 2.1.259 found. Checked with 2.1.316 on 3 Nov 2026; builds from 2.1.259 on are supported.',
    ],
    [
      at('anthropic', '2.1.316 (Claude Code)'),
      true,
      'Claude Code 2.1.316 found, checked on 3 Nov 2026.',
    ],
    [
      at('anthropic', '2.1.340 (Claude Code)'),
      true,
      'Claude Code 2.1.340 found. Checked with 2.1.316 on 3 Nov 2026; a newer build runs while its flags and replies match what CrewKite sends.',
    ],
    [
      at('google', '2.0.0'),
      true,
      'Antigravity CLI 2.0.0 found. Tested with 1.4.2; a newer build runs while its flags and replies match what CrewKite sends.',
    ],
    [
      at('google', null),
      false,
      "Antigravity CLI at /opt/homebrew/bin/client failed the version check: it gave no version CrewKite could read. Run '/opt/homebrew/bin/client' --version in a terminal to see why, then press Check again.".replace(
        'Run ',
        process.platform === 'win32' ? 'Run & ' : 'Run ',
      ),
    ],
    [
      clientVersionStatus('openai', { state: 'missing' }),
      false,
      'Codex was not found on this computer. Install it with npm install -g @openai/codex@latest, or install the ChatGPT app, then press Check again.',
    ],
    // A path is quoted for the shell, quote included, and a file root owns needs sudo.
    [
      clientVersionStatus('openai', {
        state: 'untrusted',
        path: "/opt/it's/codex",
        why: 'shared-write',
        owner: 0,
      }),
      false,
      process.platform === 'win32'
        ? "Codex at /opt/it's/codex failed the file check: other users can change it, so CrewKite will not run it. Open Properties, then Security, on /opt/it's/codex, remove their write access, then press Check again."
        : "Codex at /opt/it's/codex failed the file check: other users can change it, so CrewKite will not run it. Remove their write access with sudo chmod go-w '/opt/it'\\''s/codex', then press Check again.",
    ],
    // A copy that passed its file and version checks and failed a flag or reply check.
    [
      clientVersionStatus('anthropic', {
        state: 'refused',
        path: '/opt/homebrew/bin/claude',
        version: '2.1.400',
        check: 'flag check',
        reason: 'It does not list --permission-prompts, which CrewKite passes to limit the client.',
      }),
      false,
      'Claude Code 2.1.400 at /opt/homebrew/bin/claude failed the flag check. It does not list --permission-prompts, which CrewKite passes to limit the client. CrewKite will not run it. Update it, then press Check again.',
    ],
  ] as const) {
    assert.equal(status.accepted, accepted, message);
    assert.equal(status.message, message);
    assert(!/[\u2013\u2014]/.test(status.message), 'no en or em dash in UI copy');
  }
});

test('the chat path still refuses a client file its group or other users can write, in a shared folder or owned by another account, and passes an OpenAI client the size of the desktop app build', () => {
  const uid = process.getuid?.() ?? 0;
  const other = uid + 1;
  const file = (mode: number, owner = uid, size = 10, regular = true) => ({
    isFile: () => regular,
    size,
    uid: owner,
    mode: 0o100000 | mode,
  });
  const folder = (mode: number) => ({ mode: 0o040000 | mode });
  for (const [stat, parent, verdict, maximum = 1024] of [
    [file(0o755), folder(0o755), 'trusted'],
    [file(0o700), folder(0o700), 'trusted'],
    [file(0o555), folder(0o775), 'trusted'],
    [file(0o755, 0), folder(0o755), 'trusted'],
    [file(0o775), folder(0o755), 'shared-write'],
    [file(0o757), folder(0o755), 'shared-write'],
    [file(0o777), folder(0o755), 'shared-write'],
    [file(0o755), folder(0o757), 'shared-folder'],
    [file(0o755), folder(0o1777), 'shared-folder'],
    [file(0o755, other), folder(0o755), 'foreign-owner'],
    [file(0o777, other), folder(0o777), 'foreign-owner'],
    [file(0o755, uid, 2048), folder(0o755), 'not-a-client'],
    [file(0o755, uid, 10, false), folder(0o755), 'not-a-client'],
    // The OpenAI client inside the desktop app is a 298,723,264 byte build of 0.169.0-alpha.11.1.
    [file(0o755, uid, 298_723_264), folder(0o755), 'trusted', CLIENT_VERSIONS.openai.maximumBytes],
    // Google's client for macOS is a 315,470,000 byte build in 1.6.4.
    [file(0o755, uid, 315_470_000), folder(0o755), 'trusted', CLIENT_VERSIONS.google.maximumBytes],
  ] as const)
    assert.equal(
      clientFileTrust(stat, maximum, uid, parent),
      verdict,
      `${stat.mode.toString(8)} in ${parent.mode.toString(8)}, ${stat.size} bytes`,
    );
});

function scratch() {
  // The real path, because the finder reports resolved paths and macOS links /var to /private/var.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-client-versions-')));
  const bin = join(root, 'bin');
  const store = join(root, 'store');
  mkdirSync(bin);
  mkdirSync(store);
  setMode(store, 0o755);
  const log = join(root, 'runs.log');
  // A script stands in for the client. It records each run, then runs the body it is given.
  const client = (name: string, body: string, mode = 0o755) => {
    const path = join(store, programName(name));
    writeProgram(path, `#!/bin/sh\necho "$0 $1" >> '${log}'\n${body}\n`, mode);
    return path;
  };
  const runs = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0);
  const link = (path: string) => {
    rmSync(join(bin, programName('codex')), { force: true });
    symlinkSync(path, join(bin, programName('codex')));
  };
  return { root, bin, store, client, runs, link };
}

/** The step the refusal names for closing a path to other users. */
const closeAccess = (path: string, change: string) =>
  process.platform === 'win32'
    ? `Open Properties, then Security, on ${path}, remove their write access`
    : `Remove their write access with chmod ${change} '${path}'`;

test('a client found through a folder other users can write is refused unless the folder is sticky and the entry is mine', () => {
  const uid = process.getuid?.() ?? 0;
  const other = uid + 1;
  const folder = (mode: number) => ({ mode: 0o040000 | mode });
  for (const [parent, owner, verdict] of [
    [folder(0o755), uid, 'trusted'],
    [folder(0o775), other, 'trusted'],
    [folder(0o777), uid, 'shared-folder'],
    [folder(0o757), 0, 'shared-folder'],
    [folder(0o1777), uid, 'trusted'],
    [folder(0o1777), 0, 'trusted'],
    [folder(0o1777), other, 'shared-folder'],
  ] as const)
    assert.equal(
      foundLocationTrust(parent, { uid: owner }, uid),
      verdict,
      `${parent.mode.toString(8)} owner ${owner === uid ? 'me' : owner}`,
    );

  // A world-writable folder on PATH holds a link to a trusted client. The client never runs.
  const { root, bin, client, runs, link } = scratch();
  try {
    link(client('codex', "echo '0.170.2'"));
    const find = () => findClient('openai', { directories: [bin], home: root, cache: new Map() });
    setMode(bin, 0o777);
    const refused = find();
    assert.equal(refused.status.state, 'untrusted');
    assert.equal(
      refused.status.message,
      `Codex at ${join(bin, programName('codex'))} failed the folder check: other users can change its folder, so CrewKite will not run it. ${closeAccess(bin, 'o-w')}, then press Check again.`,
    );
    assert.equal(runs(), 0);
    // The same folder with the sticky bit and a link I own is safe to search. Windows has no such
    // bit, so there the folder is closed again.
    setMode(bin, process.platform === 'win32' ? 0o755 : 0o1777);
    assert.equal(find().status.state, 'newer');
    assert.equal(runs(), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finding a client runs its version flag once per build and refuses an unsafe file before it runs', () => {
  const { root, bin, store, client, runs, link } = scratch();
  try {
    const cache: ClientReads = new Map();
    const find = () =>
      findClient('openai', { directories: [bin], home: root, cache, now: () => 0 });

    assert.equal(find().status.state, 'missing');

    const newer = client('codex-newer', "echo 'codex-cli 0.170.2'");
    link(newer);
    const found = find();
    assert.equal(found.status.state, 'newer');
    assert.equal(found.status.version, '0.170.2');
    assert.equal(found.client?.executable, newer);
    assert.match(found.client?.sha256 ?? '', /^[a-f0-9]{64}$/);
    assert.equal(runs(), 1);
    find();
    assert.equal(runs(), 1, 'an unchanged build is not run again');

    for (const [mode, folder, message] of [
      [0o757, 0o755, 'failed the file check: other users can change it'],
      [0o775, 0o755, 'failed the file check: other users can change it'],
      [0o755, 0o757, 'failed the folder check: other users can change its folder'],
    ] as const) {
      setMode(newer, mode);
      setMode(store, folder);
      const refused = find();
      assert.equal(refused.status.state, 'untrusted', mode.toString(8));
      assert.match(refused.status.message, new RegExp(message));
      assert.equal(refused.client, undefined);
      assert.equal(runs(), 1, 'an unsafe client never runs');
    }
    setMode(store, 0o755);

    link(client('codex-old', "echo '0.120.0'"));
    const old = find();
    assert.equal(old.status.state, 'older');
    // An old Codex still runs. Its version only decides what its turns may use.
    assert.equal(old.client?.version, '0.120.0');

    link(client('codex-silent', "echo 'no version here'"));
    assert.equal(find().status.state, 'unreadable');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the newest trusted copy runs wherever it sits, and an unsafe newer one never runs', () => {
  const { root, bin, store, client, runs, link } = scratch();
  try {
    const cache: ClientReads = new Map();
    // The search path holds an old build. A provider's desktop app and CrewKite's own folder hold
    // newer ones, and a newer file other users can change sits beside them.
    link(client('codex-path', "echo 'codex-cli 0.163.0'"));
    const bundle = join(store, 'ChatGPT.app/Contents/MacOS');
    mkdirSync(bundle, { recursive: true, mode: 0o755 });
    const app = join(bundle, programName('codex'));
    writeProgram(app, "#!/bin/sh\necho 'codex-cli 0.169.0-alpha.11.1'\n");
    const own = client('codex-own', "echo 'codex-cli 0.165.0'");
    const unsafe = client('codex-unsafe', "echo 'codex-cli 0.180.0'", 0o775);
    const find = () =>
      findClient('openai', {
        directories: [bin],
        copies: [own, unsafe, app],
        home: root,
        cache,
        now: () => 0,
      });
    const found = find();
    assert.equal(found.client?.executable, app);
    assert.equal(found.client?.version, '0.169.0-alpha.11.1');
    // A copy inside a macOS app is named, so the card says which one runs.
    if (!windows)
      assert.match(found.status.message, /^Codex 0\.169\.0-alpha\.11\.1 found in ChatGPT\.app\. /);
    assert.equal(runs(), 2, 'the unsafe copy never ran');
    // Every accepted copy, in the order found, for a caller that checks each one further.
    assert.deepEqual(
      inspectClients('openai', {
        directories: [bin],
        copies: [own, unsafe, app],
        home: root,
        cache,
        now: () => 0,
      }).map((found) => [found.executable, found.version]),
      [
        [realpathSync(join(bin, programName('codex'))), '0.163.0'],
        [own, '0.165.0'],
        [app, '0.169.0-alpha.11.1'],
      ],
    );
    // A newer build on the search path wins in turn.
    link(client('codex-update', "echo 'codex-cli 0.170.0'"));
    assert.equal(find().client?.version, '0.170.0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the copies outside the search path are the desktop apps and CrewKite's own folder", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-client-copies-')));
  try {
    const support = join(root, 'Library/Application Support/Claude/claude-code');
    for (const version of ['2.1.9', '2.1.10'])
      mkdirSync(join(support, version, 'b1'), { recursive: true });
    mkdirSync(join(root, 'state/clients/anthropic/2.1.11'), { recursive: true });
    const environment = { HOME: root, CREWKITE_HOME: join(root, 'state') };
    const own = join(root, 'state/clients/anthropic/2.1.11', programName('claude'));
    for (const [family, platform, copies] of [
      [
        'openai',
        'darwin',
        [
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          join(
            root,
            'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          ),
          join(
            root,
            'Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          ),
        ],
      ],
      [
        'google',
        'darwin',
        [
          '/Applications/Gemini.app/Contents/Helpers/agy',
          join(root, 'Applications/Gemini.app/Contents/Helpers/agy'),
        ],
      ],
      [
        'anthropic',
        'darwin',
        [
          // The newest version folder first, by number.
          join(support, '2.1.10/b1/claude.app/Contents/MacOS/claude'),
          join(support, '2.1.9/b1/claude.app/Contents/MacOS/claude'),
          own,
        ],
      ],
      // Linux has no desktop app copies here; CrewKite's own folder still counts.
      ['anthropic', 'linux', [own]],
    ] as const)
      assert.deepEqual(
        clientCopies(family, environment, { platform }),
        copies.map((path) => normalize(path)),
        `${family} ${platform}`,
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh home whose only client is a newer desktop app copy runs that copy for chat and the writer, or names the check it failed and the fix', {
  skip: windows && 'the layouts are those of the macOS apps',
}, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-first-run-')));
  try {
    // The layouts and version replies are those of the desktop apps on 4 Dec 2026: the OpenAI app
    // carries 0.173.0-alpha.4.1 and the Google app 1.5.5. The Anthropic app keeps its copy in its
    // support folder. CrewKite's own folder is empty and nothing is on the search path.
    const environment = { HOME: root, CREWKITE_HOME: join(root, '.crewkite') };
    const support = 'Library/Application Support/Claude/claude-code/2.1.340/b1';
    const cases = [
      [
        'openai',
        'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        'codex-cli 0.173.0-alpha.4.1',
        'Codex 0.173.0-alpha.4.1 found in ChatGPT.app.',
        'Codex in ChatGPT.app failed the file check',
      ],
      [
        'anthropic',
        `${support}/claude.app/Contents/MacOS/claude`,
        '2.1.340 (Claude Code)',
        "Claude Code 2.1.340 found in Claude.app's own folder.",
        "Claude Code in Claude.app's own folder failed the file check",
      ],
      [
        'google',
        'Applications/Gemini.app/Contents/Helpers/agy',
        '1.5.5',
        'Antigravity CLI 1.5.5 found in Gemini.app.',
        'Antigravity CLI in Gemini.app failed the file check',
      ],
    ] as const;
    for (const [family, inside, reply, runs, refused] of cases) {
      const path = join(root, inside);
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o755 });
      writeProgram(path, `#!/bin/sh\necho '${reply}'\n`);
      const find = () =>
        findClient(family, {
          directories: [],
          // The real /Applications stays out of the test.
          copies: clientCopies(family, environment, { platform: 'darwin' }).filter((copy) =>
            copy.startsWith(root),
          ),
          managed: join(root, '.crewkite/clients'),
          home: root,
          cache: new Map(),
        });
      const found = find();
      assert.equal(found.client?.executable, path, family);
      assert.equal(found.status.accepted, true, family);
      assert(found.status.message.startsWith(runs), found.status.message);
      assert.equal(found.status.copy?.place, 'provider-app', family);
      // The writer runs the copy chat runs, newer than any build CrewKite was tested with.
      if (family !== 'google') {
        const writer = writerFor(family, found, environment);
        assert.equal(writer.facts.available, true, family);
        assert.equal(writer.client?.executable, path, family);
        assert.equal(writer.client?.version, found.client?.version, family);
      }
      // The same copy, writable by its group, never runs. The card says which check and the fix.
      setMode(path, 0o775);
      const status = find().status;
      assert.equal(status.accepted, false, family);
      assert.equal(
        status.message,
        `${refused}: other users can change it, so CrewKite will not run it. ${closeAccess(path, 'go-w')}, then press Check again.`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a copy that fails a check is named beside the copy that runs', () => {
  const { root, bin, store, client, link } = scratch();
  try {
    link(client('codex', "echo 'codex-cli 0.163.0'"));
    const app = join(store, 'ChatGPT.app/Contents/MacOS', programName('codex'));
    mkdirSync(join(app, '..'), { recursive: true, mode: 0o755 });
    writeProgram(app, "#!/bin/sh\necho 'codex-cli 0.173.0-alpha.4.1'\n", 0o775);
    const found = findClient('openai', {
      directories: [bin],
      copies: [app],
      home: root,
      cache: new Map(),
    });
    assert.equal(found.client?.version, '0.163.0');
    assert.equal(
      found.status.message,
      `Codex 0.163.0 found, checked on 2 Nov 2026. Codex ${windows ? `at ${app}` : 'in ChatGPT.app'} failed the file check: other users can change it, so CrewKite will not run it. ${closeAccess(app, 'go-w')}, then press Check again.`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a client file CrewKite cannot read is unreadable and never stops the search or its caller', () => {
  const { root, bin, client, runs, link } = scratch();
  try {
    link(client('codex', "echo '0.170.2'"));
    for (const code of ['EACCES', 'ENOENT']) {
      const found = findClient('openai', {
        directories: [bin],
        home: root,
        cache: new Map(),
        hash: () => {
          throw Object.assign(new Error(code), { code });
        },
      });
      assert.equal(found.status.state, 'unreadable', code);
      assert.equal(found.client, undefined, code);
      assert.equal(runs(), 0, `${code}: a file that cannot be hashed is not run`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unreadable version is read again after a backoff, at once when the file changes or on Check again, and never inside a transaction', () => {
  const { root, bin, client, runs, link } = scratch();
  try {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6].map(unreadableRetryMs),
      [60_000, 120_000, 240_000, 480_000, 900_000, 900_000],
    );
    const silent = client('codex', "echo 'no version'");
    link(silent);
    const cache: ClientReads = new Map();
    let now = 0;
    const find = (cachedOnly = false) =>
      findClient('openai', {
        directories: [bin],
        home: root,
        cache,
        now: () => now,
        cachedOnly,
      }).status.state;

    assert.equal(find(true), 'unreadable');
    assert.equal(runs(), 0, 'a cached-only resolution runs nothing');
    // An accepted build that changes reads as unreadable to a cached-only caller, without a run.
    const good = client('codex-good', "echo '0.170.2'");
    link(good);
    assert.equal(find(), 'newer');
    appendFileSync(good, '\n# changed\n');
    assert.equal(find(true), 'unreadable');
    assert.equal(runs(), 1);
    link(silent);
    rmSync(join(root, 'runs.log'));
    assert.equal(find(), 'unreadable');
    assert.equal(runs(), 1);
    for (const [at, expected] of [
      [59_999, 1],
      [60_000, 2],
      [179_999, 2],
      [180_000, 3],
    ] as const) {
      now = at;
      find();
      assert.equal(runs(), expected, `at ${at}`);
    }
    forgetClientReads('openai', cache);
    find();
    assert.equal(runs(), 4, 'Check again reads at once');
    forgetClientReads('anthropic', cache);
    find();
    assert.equal(runs(), 4, 'another family keeps its reads');
    appendFileSync(silent, '\n# changed\n');
    find();
    assert.equal(runs(), 5, 'a changed file reads at once');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the version read is bounded, kills its whole process group and passes a minimal environment with a private Codex home', () => {
  const { root, bin, store, client, link } = scratch();
  try {
    const pids = join(root, 'pids');
    const hanging = client(
      'codex',
      `[ "$1" = warm ] && exit 0\nsleep 30 &\necho $! > '${pids}'\nsleep 30`,
    );
    // The first run of a new executable can take longer than the 300 ms bound while macOS
    // checks it. One run that exits at once pays that cost, so the bound below starts counting
    // against a script that is already known to start quickly.
    spawnSync(hanging, ['warm']);
    link(hanging);
    const started = Date.now();
    const hung = findClient('openai', {
      directories: [bin],
      home: root,
      cache: new Map(),
      timeoutMs: 300,
    });
    assert.equal(hung.status.state, 'unreadable');
    assert(Date.now() - started < 5000, 'the read stops at its bound');
    const left = Number(readFileSync(pids, 'utf8').trim());
    assert(left > 0);
    assert(gone(left), 'a process the client left in its group is killed');

    // A client that reports its own environment. Nothing of the controller's reaches it.
    const seen = join(root, 'env.json');
    const script = join(store, programName('codex-env'));
    writeProgram(
      script,
      `#!${process.execPath}\nconst fs = require('node:fs');\nconst home = process.env.CODEX_HOME;\nfs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ names: Object.keys(process.env).sort(), home, mode: fs.statSync(home).mode & 0o777, entries: fs.readdirSync(home) }));\nconsole.log('0.170.2');\n`,
    );
    link(script);
    process.env.CREWKITE_FIXTURE_SECRET = 'canary';
    try {
      const found = findClient('openai', {
        directories: [bin],
        home: root,
        path: '/usr/bin:/bin',
        cache: new Map(),
      });
      assert.equal(found.status.state, 'newer');
    } finally {
      delete process.env.CREWKITE_FIXTURE_SECRET;
    }
    const report = JSON.parse(readFileSync(seen, 'utf8')) as {
      names: string[];
      home: string;
      mode: number;
      entries: string[];
    };
    // macOS adds __CF_USER_TEXT_ENCODING to every process it starts; CrewKite does not pass it.
    const passed = report.names.filter((name) => !name.startsWith('__CF_'));
    const asked = ['CODEX_HOME', 'HOME', 'LANG', 'NO_COLOR', 'PATH'];
    // Windows programs need names the system fills in. They hold the scratch home and no secret.
    if (process.platform === 'win32') {
      for (const name of asked) assert(passed.includes(name), name);
      assert.equal(passed.includes('CREWKITE_FIXTURE_SECRET'), false);
    } else assert.deepEqual(passed, asked);
    // The person's ~/.codex is never the client's home: the read gets an empty private folder
    // outside the home folder, gone once the read ends.
    const personal = join(root, '.codex');
    assert.ok(
      report.home !== personal && !report.home.startsWith(`${personal}${sep}`),
      report.home,
    );
    if (process.platform !== 'win32') assert.equal(report.mode, 0o700);
    assert.deepEqual(report.entries, []);
    assert.equal(existsSync(report.home), false, 'the private folder is removed after the read');

    // A file that changes while its version runs keeps no version. Windows locks a running program.
    if (windows) return;
    link(client('codex-changing', `echo '# touched' >> "$0"\necho '0.170.2'`));
    const swapped = findClient('openai', {
      directories: [bin],
      home: root,
      cache: new Map(),
    });
    assert.equal(swapped.status.state, 'unreadable');
    assert.equal(swapped.client, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** The process is gone or only waits to be reaped. Checked a bounded number of times, no sleep. */
function gone(pid: number) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    // Windows leaves no process waiting to be reaped, so there this only gives it time to end.
    if (process.platform === 'win32') {
      spawnSync(process.execPath, ['-e', '0']);
      continue;
    }
    const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    const stat = state.stdout.trim();
    if (!stat || stat.startsWith('Z')) return true;
  }
  return false;
}
