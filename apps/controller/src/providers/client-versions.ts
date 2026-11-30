import {
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
  spawnSync,
} from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { ClientVersionState, ClientVersionStatus } from '@crewkite/contracts';
import { timed } from '../diagnostics/timing.ts';
import { clientRecord } from './client-record.ts';
import { fileDigestSync } from './file-digest.ts';
import { platformGate } from './platform.ts';

// The chat path and the Google quota reader accept a range of client builds (ADR 0009, amendment
// of 2026-10-31). The writer profiles keep their exact digest pins. Each row names the build I
// tested, the oldest build CrewKite accepts and the command that updates the client.
export const CLIENT_VERSIONS = {
  openai: {
    name: 'Codex',
    command: 'codex',
    tested: '0.163.0',
    // For this client the version is information (ADR 0048). Every build runs; the replies and the
    // connect-time probe decide what a turn may use. checkedOn is the day the protocol check last
    // passed against the tested build. 0.133.0 is the oldest build whose read-only turns read
    // through a permission profile; older ones ask before each command.
    checkedOn: '2 Nov 2026',
    information: true,
    minimum: '0.133.0',
    update: 'npm install -g @openai/codex@latest',
    // The client inside the desktop app is 299 MB in 0.169.0-alpha.11.1, and the npm build of
    // 0.163.0 is 250 MB. A file over the bound is skipped without a word, and the card then names
    // an older copy. host/worker.ts refuses a command executable over 512 MiB, so a higher bound
    // here would find a client that cannot run.
    maximumBytes: 512 * 1024 * 1024,
    environment: {},
    // Codex finds its home from CODEX_HOME, else ~/.codex, and may create or touch it on any run.
    // The version read gets an empty private folder of its own, so it never reaches the person's
    // ~/.codex. CrewKite's own Codex home may not exist yet when the client is first found.
    privateHome: 'CODEX_HOME',
  },
  anthropic: {
    name: 'Claude Code',
    command: 'claude',
    tested: '2.1.316',
    // checkedOn is the day the protocol check last passed against the tested build.
    checkedOn: '3 Nov 2026',
    // 2.1.259 is the first build with --permission-prompts, which the usage read and the writer
    // pass. An older build answers the flag with an unknown option error. Optional flags are
    // probed per build, so a later build that drops one still runs.
    minimum: '2.1.259',
    update: 'claude update',
    maximumBytes: 512 * 1024 * 1024,
    environment: { DISABLE_UPDATES: '1', DISABLE_AUTOUPDATER: '1' },
  },
  google: {
    name: 'Antigravity CLI',
    command: 'agy',
    tested: '1.4.2',
    // 1.4.0 is the oldest build on record that ran a zero-turn -p metadata command with JSON
    // output. The chat agent reads its own row below and is trusted by its signer and its
    // connect-time replies. The 1.4.0 bundle a home holds keeps its exact digests.
    minimum: '1.4.0',
    update: 'agy update',
    maximumBytes: 256 * 1024 * 1024,
    environment: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  },
} as const;
export type ClientFamily = keyof typeof CLIENT_VERSIONS;
type Row = (typeof CLIENT_VERSIONS)[ClientFamily];

type Version = { core: [number, number, number]; prerelease: string | null; text: string };

// A client can print a notice about a newer release next to its own version. Those lines name
// someone else's version, so they never count.
const NOTICE = /update|available|latest/i;

/**
 * The first version in a client's own version output: `codex-cli 0.170.2`, `2.1.302 (Claude
 * Code)`, `v1.4.2`. Lines that announce an update are skipped, unless every line does; then the
 * first version on the first line counts. A prerelease suffix stays with the version; build
 * metadata is dropped.
 */
export function parseClientVersion(output: string): Version | null {
  const lines = output.split(/\r?\n/).filter((line) => line.trim());
  const kept = lines.filter((line) => !NOTICE.test(line));
  // A client that prints its version and the notice on one line leaves only notices. Its own
  // version then comes first on the first line.
  const own = (kept.length ? kept : lines.slice(0, 1)).join('\n');
  const match =
    /(?:^|[\s(@/])v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?(?=$|[\s),;])/m.exec(
      own,
    );
  if (!match) return null;
  const core = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  const prerelease = match[4]?.slice(1) ?? null;
  return { core, prerelease, text: `${core.join('.')}${prerelease ? `-${prerelease}` : ''}` };
}

/**
 * Negative when left is older, by semantic versioning: a prerelease ranks below its own release,
 * and prerelease identifiers compare one by one, numbers by value and below any word, words in
 * ASCII order, a shorter list first when the rest are equal.
 */
function compare(left: Version, right: Version): number {
  for (let index = 0; index < 3; index++)
    if (left.core[index] !== right.core[index]) return left.core[index] - right.core[index];
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  const a = left.prerelease.split('.');
  const b = right.prerelease.split('.');
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const x = /^\d+$/.test(a[index]) ? Number(a[index]) : null;
    const y = /^\d+$/.test(b[index]) ? Number(b[index]) : null;
    if (x !== null && y !== null) {
      if (x !== y) return x - y;
    } else if (x !== null) return -1;
    else if (y !== null) return 1;
    else if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return a.length - b.length;
}

/**
 * Where a reported version stands against the family's tested build and minimum. Only the minimum
 * refuses, because an older build cannot do the work. A later build, a new major one included,
 * runs, and the connect-time reads decide what it may do: a version number cannot say whether a
 * build still speaks the frames the adapters parse, and a refusal kept people on old models.
 */
export function clientVersionState(
  reported: string | null,
  row: { tested: string; minimum: string },
): Extract<ClientVersionState, 'tested' | 'newer' | 'supported' | 'older' | 'unreadable'> {
  const version = reported === null ? null : parseClientVersion(reported);
  const tested = parseClientVersion(row.tested);
  const minimum = parseClientVersion(row.minimum);
  if (!tested || !minimum) throw new Error('The client version table is invalid.');
  if (!version) return 'unreadable';
  if (compare(version, minimum) < 0) return 'older';
  const order = compare(version, tested);
  return order === 0 ? 'tested' : order > 0 ? 'newer' : 'supported';
}

const ACCEPTED = new Set<ClientVersionState>(['tested', 'newer', 'supported']);

/** The reader reason code for a client CrewKite does not run. */
export function clientStatusReason(
  status: ClientVersionStatus,
):
  | 'client-unavailable'
  | 'client-untrusted'
  | 'client-version-unreadable'
  | 'client-version-unsupported' {
  switch (status.state) {
    case 'untrusted':
      return 'client-untrusted';
    case 'unreadable':
      return 'client-version-unreadable';
    case 'older':
    case 'new-major':
      return 'client-version-unsupported';
    default:
      return 'client-unavailable';
  }
}

/**
 * Where a copy outside the search path sits, for the status line: the provider's app or CrewKite's
 * own folder. A copy on the search path needs no words; it is the one a terminal runs.
 */
function place(family: ClientFamily, path: string, managed?: string | null) {
  if (path.includes('/Library/Application Support/Claude/')) return " in Claude.app's own folder";
  // A fetched build can sit a level down, as the OpenAI package keeps its binary under bin.
  if (managed && managedVersionOf(managed, family, path)) return " in CrewKite's own folder";
  const app = /\/([^/]+\.app)\/Contents\//.exec(path);
  return app ? ` in ${app[1]}` : '';
}

/** The line Settings and the CLI show for a found client, in plain words. */
export function clientVersionStatus(
  family: ClientFamily,
  found:
    | { state: 'missing' | 'unavailable'; detail?: string }
    | { state: 'untrusted'; path: string; why: 'shared-write' | 'shared-folder' | 'foreign-owner' }
    | { state: 'version'; path: string; version: string | null; managed?: string | null }
    | { state: 'pinned'; version: string },
  override?: ClientRowOverride,
): ClientVersionStatus {
  const row = { ...CLIENT_VERSIONS[family], ...override };
  const parsed =
    found.state === 'version' || found.state === 'pinned'
      ? parseClientVersion(found.version ?? '')
      : null;
  // A pinned writer profile matched the tested build by its digest, so it is the tested build.
  const state: ClientVersionState =
    found.state === 'pinned'
      ? 'tested'
      : found.state === 'version'
        ? clientVersionState(found.version, row)
        : found.state;
  const version = parsed?.text ?? (found.state === 'pinned' ? found.version : null);
  const checked = 'checkedOn' in row ? `Checked with ${row.tested} on ${row.checkedOn}` : null;
  // A row marked as information accepts every build and says what the probe decides. Other rows
  // refuse a build below the minimum.
  const information = 'information' in row;
  const informed = information && (state === 'older' || state === 'newer');
  const named = `${row.name} ${version} found${found.state === 'version' ? (override?.where ?? place(family, found.path, found.managed)) : ''}`;
  const message = (() => {
    if (information && checked !== null)
      switch (state) {
        // The found build is the checked build, so the line names it once.
        case 'tested':
          return `${named}, checked on ${'checkedOn' in row ? row.checkedOn : ''}.`;
        case 'supported':
          return `${named}. ${checked}; builds from ${row.minimum} on are supported.`;
        case 'newer':
          return `${named}. ${checked}; this build is newer than the last checked build.`;
        case 'older':
          return `${named}. ${checked}; this build is older than ${row.minimum}, so read-only turns ask before each command.`;
      }
    switch (state) {
      case 'tested':
        return 'checkedOn' in row
          ? `${named}, checked on ${row.checkedOn}.`
          : `${named}, the tested build.`;
      case 'newer':
        return `${named}. ${checked ?? `Tested with ${row.tested}`}; a newer build runs while its flags and replies match what CrewKite sends.`;
      case 'supported':
        return `${named}. ${checked ?? `Tested with ${row.tested}`}; builds from ${row.minimum} on are supported.`;
      case 'older':
        return `${row.name} ${version} is older than the minimum ${row.minimum}. Update it with ${row.update}, then press Check again.`;
      case 'unreadable':
        return `CrewKite could not read the version of ${row.name} at ${found.state === 'version' ? found.path : row.command}. Run ${row.command} --version in a terminal to see why, then check again.`;
      case 'untrusted': {
        const path = found.state === 'untrusted' ? found.path : row.command;
        const why = found.state === 'untrusted' ? found.why : 'shared-write';
        return why === 'foreign-owner'
          ? `${row.name} at ${path} belongs to another account, so CrewKite will not run it.`
          : why === 'shared-folder'
            ? `${row.name} at ${path} is in a folder other users can change, so CrewKite will not run it.`
            : `${row.name} at ${path} can be changed by other users, so CrewKite will not run it.`;
      }
      case 'missing':
        return `${row.name} was not found. Install it and sign in, then check again.`;
      default:
        return found.state === 'unavailable' && found.detail
          ? found.detail
          : `${row.name} cannot run on this computer.`;
    }
  })();
  return {
    state,
    accepted: informed || ACCEPTED.has(state),
    version,
    tested: row.tested,
    minimum: row.minimum,
    message: message.slice(0, 1024),
    ...('checkedOn' in row ? { checkedOn: row.checkedOn } : {}),
    ...recordFields(family, version),
  };
}

/**
 * Another program in a family's place, such as the Google chat agent beside the quota client: its
 * own name, the build I tested and the oldest one accepted. `where` names a copy that `place`
 * cannot, such as the bundle in CrewKite's home.
 */
export type ClientRowOverride = {
  name: string;
  tested: string;
  minimum: string;
  where?: string;
};

/** What the client reported about itself, for the build found. */
function recordFields(family: ClientFamily, version: string | null) {
  const record = clientRecord(family, version);
  return {
    ...(record?.capabilities.length ? { capabilities: [...record.capabilities] } : {}),
    ...(record?.probe ? { probe: record.probe } : {}),
  };
}

/**
 * The file is a bounded regular file that the current user or the system owns, that neither its
 * group nor other users can write, in a folder other users cannot write. A link counts by the
 * file it resolves to.
 */
export function clientFileTrust(
  stat: Pick<Stats, 'isFile' | 'size' | 'uid' | 'mode'>,
  maximumBytes: number,
  uid = process.getuid?.(),
  folder?: Pick<Stats, 'mode'>,
): 'trusted' | 'not-a-client' | 'shared-write' | 'shared-folder' | 'foreign-owner' {
  if (!stat.isFile() || stat.size > maximumBytes) return 'not-a-client';
  if (stat.uid !== uid && stat.uid !== 0) return 'foreign-owner';
  if (stat.mode & 0o022) return 'shared-write';
  if (folder && folder.mode & 0o002) return 'shared-folder';
  return 'trusted';
}

/**
 * The folder a client was found in, before any link is followed. Other users must not be able to
 * write it, unless it has the sticky bit and the entry belongs to the person or the system, as in
 * a shared temporary folder where nobody can replace another user's file.
 */
export function foundLocationTrust(
  folder: Pick<Stats, 'mode'>,
  entry: Pick<Stats, 'uid'>,
  uid = process.getuid?.(),
): 'trusted' | 'shared-folder' {
  if (!(folder.mode & 0o002)) return 'trusted';
  if (folder.mode & 0o1000 && (entry.uid === uid || entry.uid === 0)) return 'trusted';
  return 'shared-folder';
}

type Read = {
  key: string;
  version: string | null;
  sha256: string;
  at: number;
  /** Unreadable reads in a row of this same file. */
  failures: number;
};
export type ClientReads = Map<string, Read>;
const identity = (stat: Stats) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const reads: ClientReads = new Map();
// An unreadable version is read again after a minute, then after twice as long each time up to
// fifteen minutes, so a client that hangs on --version costs its timeout rarely. A changed file
// or Check again reads at once.
const UNREADABLE_RETRY_MS = 60_000;
const UNREADABLE_RETRY_MAX_MS = 15 * 60_000;
export function unreadableRetryMs(failures: number) {
  return Math.min(UNREADABLE_RETRY_MAX_MS, UNREADABLE_RETRY_MS * 2 ** Math.max(0, failures - 1));
}

/** Check again: the next resolution of this family reads every file afresh. */
export function forgetClientReads(family: ClientFamily, cache: ClientReads = reads) {
  for (const key of [...cache.keys()]) if (key.startsWith(`${family}\0`)) cache.delete(key);
}

export type FoundClient = {
  status: ClientVersionStatus;
  client?: { executable: string; sha256: string; version: string };
};

export type FindOptions = {
  /** Directories in search order. Tests pass their own. */
  directories: readonly string[];
  home: string;
  path?: string;
  /** Extra candidates beside a found entry, as the OpenAI package keeps its native binary. */
  siblings?: (entry: string) => string[];
  /** Copies outside the search path, from `clientCopies`. Each gets the same checks. */
  copies?: readonly string[];
  /** CrewKite's own client folder, from `managedClientRoot`. The status then names the copy. */
  managed?: string | null;
  cache?: ClientReads;
  now?: () => number;
  timeoutMs?: number;
  /** Reads the file for its digest. Tests pass one that fails. */
  hash?: (path: string) => string;
  /**
   * Use only versions already read. A file that needs a fresh read counts as unreadable and is
   * not run, for callers inside a database transaction.
   */
  cachedOnly?: boolean;
};

/**
 * The newest trusted client CrewKite accepts, from the search directories and the copies outside
 * them. A person can have one build on the search path and a newer one inside a provider's desktop
 * app, and the newer one serves the newer models. The real path, owner and mode checks run before
 * the client does. The version comes from the client's own --version flag in its own process
 * group, with no input, a minimal environment and a time bound. Equal versions keep the first one
 * found, the search path first. When no build is accepted, the first one found explains why.
 */
export function findClient(family: ClientFamily, options: FindOptions): FoundClient {
  const { accepted, first } = survey(family, options);
  let best: FoundClient | null = null;
  for (const found of accepted)
    if (!best?.client || newerClientVersion(found.client.version, best.client.version))
      best = found;
  const found: FoundClient = best ??
    first ?? { status: clientVersionStatus(family, { state: 'missing' }) };
  return found.client && options.managed !== undefined
    ? {
        ...found,
        status: {
          ...found.status,
          copy: clientCopy(family, found.client.executable, options.managed),
        },
      }
    : found;
}

/**
 * Every copy findClient accepts, in the order found, with the same real path, owner, mode and
 * version checks. The Google chat agent runs further checks on each before it may run.
 */
export function inspectClients(
  family: ClientFamily,
  options: FindOptions,
): Required<FoundClient>['client'][] {
  return survey(family, options).accepted.map((found) => found.client);
}

function survey(
  family: ClientFamily,
  options: FindOptions,
): { accepted: Required<FoundClient>[]; first: FoundClient | null } {
  const row = CLIENT_VERSIONS[family];
  const cache = options.cache ?? reads;
  const now = options.now ?? Date.now;
  let first: FoundClient | null = null;
  const accepted: Required<FoundClient>[] = [];
  const seen = new Set<string>();
  const consider = (candidate: string) => {
    let found: FoundClient | null;
    try {
      found = inspect(family, candidate, seen, options, cache, now);
    } catch {
      // Nothing about one candidate may stop the search or the caller.
      found = null;
    }
    if (!found) return;
    if (!found.client) first ??= found;
    else accepted.push({ status: found.status, client: found.client });
  };
  for (const directory of new Set(options.directories.filter(isAbsolute))) {
    const location = join(directory, row.command);
    let entry: string;
    try {
      // Where the client was found counts too: anyone who can write that folder can place a link
      // there to any trusted binary, and CrewKite would then run it.
      if (
        foundLocationTrust(lstatSync(directory), lstatSync(location), process.getuid?.()) !==
        'trusted'
      ) {
        first ??= {
          status: clientVersionStatus(family, {
            state: 'untrusted',
            path: location,
            why: 'shared-folder',
          }),
        };
        continue;
      }
      entry = realpathSync(location);
    } catch {
      continue;
    }
    for (const candidate of [...(options.siblings?.(entry) ?? []), entry]) consider(candidate);
  }
  for (const copy of options.copies ?? []) {
    if (!isAbsolute(copy)) continue;
    // The same rule as a search-path entry: a link placed in a folder other users can change
    // could point anywhere, so the entry itself is checked before the link is followed.
    try {
      if (
        foundLocationTrust(lstatSync(dirname(copy)), lstatSync(copy), process.getuid?.()) !==
        'trusted'
      ) {
        first ??= {
          status: clientVersionStatus(family, {
            state: 'untrusted',
            path: copy,
            why: 'shared-folder',
          }),
        };
        continue;
      }
    } catch {
      continue;
    }
    consider(copy);
  }
  return { accepted, first };
}

/** True when the left version is the later one. A version that cannot be read is never later. */
export const newerClientVersion = (left: string, right: string) => {
  const a = parseClientVersion(left);
  const b = parseClientVersion(right);
  return !!a && (!b || compare(a, b) > 0);
};

/** Newest first, for a sort. A version that cannot be read sorts last; equal ones keep order. */
export function compareClientVersions(left: string, right: string): number {
  const a = parseClientVersion(left);
  const b = parseClientVersion(right);
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  return -compare(a, b);
}

/** The item with the newest version. On a tie the first one wins. */
export function newestByVersion<T>(items: readonly T[], version: (item: T) => string) {
  let newest: T | undefined;
  for (const item of items)
    if (newest === undefined || newerClientVersion(version(item), version(newest))) newest = item;
  return newest;
}

// Where each provider's desktop app keeps its own copy of the client, inside the app bundle. The
// OpenAI app's bin/codex is a shell wrapper; the binary it runs is named here so the digest covers
// what runs. The Anthropic app downloads its copy into its own support folder, read below.
const APP_COPIES: Record<ClientFamily, readonly string[]> = {
  openai: [
    'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    'Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  ],
  anthropic: [],
  google: ['Gemini.app/Contents/Helpers/agy'],
};

/** The folder CrewKite keeps its own client copies in, one folder per family and version. */
export function managedClientRoot(environment: NodeJS.ProcessEnv): string | null {
  // The controller's own default home when nothing names one (apps/controller/src/main.ts).
  const root =
    environment.CREWKITE_INSTALLED_STATE_ROOT ??
    environment.CREWKITE_HOME ??
    (environment.HOME ? join(environment.HOME, '.crewkite') : undefined);
  return root && isAbsolute(root) ? join(root, 'clients') : null;
}

// A folder listing, newest version names first, bounded so a crowded folder costs little: each
// copy is hashed and run once per build. Missing folders list nothing.
const entries = (folder: string, limit = 4) => {
  try {
    return readdirSync(folder)
      .filter((name) => !name.startsWith('.'))
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
      .slice(0, limit);
  } catch {
    return [];
  }
};

/**
 * Every copy of a client outside the search path: the one a provider's desktop app carries and
 * the ones CrewKite keeps in its own folder. Paths only. findClient applies the same checks to
 * each and runs the newest it accepts. Nothing here runs or changes a client.
 */
export function clientCopies(
  family: ClientFamily,
  environment: NodeJS.ProcessEnv,
  host: { platform: string } = process,
): string[] {
  const copies: string[] = [];
  const home = environment.HOME && isAbsolute(environment.HOME) ? environment.HOME : null;
  if (host.platform === 'darwin') {
    for (const applications of ['/Applications', ...(home ? [join(home, 'Applications')] : [])])
      for (const inside of APP_COPIES[family]) copies.push(join(applications, inside));
    if (family === 'anthropic' && home) {
      const support = join(home, 'Library/Application Support/Claude/claude-code');
      for (const version of entries(support))
        for (const build of entries(join(support, version)))
          copies.push(join(support, version, build, 'claude.app/Contents/MacOS/claude'));
    }
  }
  const own = managedClientRoot(environment);
  // CrewKite's Google folder holds the chat agent from the agent registry, which the chat route
  // starts with its own launch line. The quota client never runs it.
  if (own && family !== 'google')
    for (const version of entries(join(own, family)))
      copies.push(join(own, family, version, CLIENT_VERSIONS[family].command));
  return copies;
}

/** The versions CrewKite holds of a family's client, by folder name. */
export function managedVersions(root: string, family: ClientFamily): string[] {
  return entries(join(root, family)).filter((name) => parseClientVersion(name)?.text === name);
}

/**
 * What CrewKite keeps about its own copies of one family, in `clients/<family>.json` beside the
 * family's folder: the newest build it fetched and the last fetched build it does not use. A
 * sticky entry is one the same download would fail again, so that version is not fetched twice.
 * For the Google chat agent the entry can name a copy on the device too, and `signIn` marks one
 * that waits for the person's sign-in. `refused` lists Google agent builds by digest that failed
 * a connect-time or turn-time check. None of them is tried again, and a changed file is new.
 */
export type ManagedRecord = {
  fetched: { version: string; at: string } | null;
  notUsed: {
    version: string;
    at: string;
    reason: string;
    sticky: boolean;
    signIn?: true;
    /** The Google copy the note is about, by digest. */
    sha256?: string;
  } | null;
  refused?: readonly { sha256: string; version: string }[];
};

/** The most refused builds a record keeps, newest first. */
export const MANAGED_REFUSED_LIMIT = 16;

export const managedRecordFile = (root: string, family: ClientFamily) =>
  join(root, `${family}.json`);

/** A missing or damaged record reads as empty. It is a note for the card and decides no trust. */
export function readManagedRecord(root: string, family: ClientFamily): ManagedRecord {
  const text = (value: unknown, limit: number) =>
    typeof value === 'string' && value.length > 0 && value.length <= limit ? value : null;
  try {
    const raw = JSON.parse(readFileSync(managedRecordFile(root, family), 'utf8')) as {
      fetched?: Record<string, unknown> | null;
      notUsed?: Record<string, unknown> | null;
      refused?: unknown;
    };
    // A record written before the list existed has none. A damaged entry is left out.
    const refused = (Array.isArray(raw.refused) ? raw.refused : [])
      .slice(0, MANAGED_REFUSED_LIMIT)
      .flatMap((entry: { sha256?: unknown; version?: unknown } | null) => {
        const sha256 = typeof entry?.sha256 === 'string' ? entry.sha256 : '';
        const version = text(entry?.version, 200);
        return /^[a-f0-9]{64}$/.test(sha256) && version ? [{ sha256, version }] : [];
      });
    const fetched = { version: text(raw.fetched?.version, 200), at: text(raw.fetched?.at, 40) };
    const notUsed = {
      version: text(raw.notUsed?.version, 200),
      at: text(raw.notUsed?.at, 40),
      reason: text(raw.notUsed?.reason, 300),
    };
    return {
      fetched: fetched.version && fetched.at ? { version: fetched.version, at: fetched.at } : null,
      notUsed:
        notUsed.version && notUsed.at && notUsed.reason
          ? {
              version: notUsed.version,
              at: notUsed.at,
              reason: notUsed.reason,
              sticky: raw.notUsed?.sticky === true,
              ...(raw.notUsed?.signIn === true ? { signIn: true as const } : {}),
              ...(typeof raw.notUsed?.sha256 === 'string' &&
              /^[a-f0-9]{64}$/.test(raw.notUsed.sha256)
                ? { sha256: raw.notUsed.sha256 }
                : {}),
            }
          : null,
      ...(refused.length ? { refused } : {}),
    };
  } catch {
    return { fetched: null, notUsed: null };
  }
}

/** The version folder a file sits in when it is one of CrewKite's own copies, else null. */
export function managedVersionOf(
  root: string,
  family: ClientFamily,
  executable: string,
): string | null {
  let folder: string;
  try {
    folder = realpathSync(join(root, family));
  } catch {
    return null;
  }
  if (!executable.startsWith(`${folder}/`)) return null;
  const version = executable.slice(folder.length + 1).split('/')[0];
  return parseClientVersion(version)?.text === version ? version : null;
}

/** Which copy runs and what CrewKite fetched, in the shape the card reads. */
export function clientCopy(
  family: ClientFamily,
  executable: string,
  root: string | null,
): NonNullable<ClientVersionStatus['copy']> {
  const record = root ? readManagedRecord(root, family) : { fetched: null, notUsed: null };
  const held = root ? managedVersions(root, family) : [];
  return {
    place:
      root && managedVersionOf(root, family, executable)
        ? 'crewkite'
        : place(family, executable)
          ? 'provider-app'
          : 'search-path',
    path: executable.slice(0, 4096),
    // A fetched build that was removed since is no longer a copy CrewKite holds.
    fetched: record.fetched && held.includes(record.fetched.version) ? record.fetched : null,
    notUsed: record.notUsed
      ? {
          version: record.notUsed.version,
          reason: record.notUsed.reason,
          ...(record.notUsed.signIn ? { signIn: true as const } : {}),
        }
      : null,
  };
}

/** One candidate: null to skip it, a status that refuses it, or an accepted client. */
function inspect(
  family: ClientFamily,
  candidate: string,
  seen: Set<string>,
  options: FindOptions,
  cache: ClientReads,
  now: () => number,
): FoundClient | null {
  const row = CLIENT_VERSIONS[family];
  let executable: string;
  let stat: Stats;
  let folder: Stats;
  try {
    executable = realpathSync(candidate);
    stat = lstatSync(executable);
    folder = lstatSync(dirname(executable));
  } catch {
    return null;
  }
  if (seen.has(executable)) return null;
  seen.add(executable);
  const trust = clientFileTrust(stat, row.maximumBytes, process.getuid?.(), folder);
  if (trust === 'not-a-client') return null;
  if (trust !== 'trusted')
    return {
      status: clientVersionStatus(family, { state: 'untrusted', path: executable, why: trust }),
    };
  const key = identity(stat);
  const slot = `${family}\0${executable}`;
  let read = cache.get(slot);
  if (
    !read ||
    read.key !== key ||
    (read.version === null && now() - read.at >= unreadableRetryMs(read.failures))
  ) {
    if (options.cachedOnly)
      return {
        status: clientVersionStatus(family, {
          state: 'version',
          path: executable,
          version: null,
          managed: options.managed,
        }),
      };
    const failures = read?.key === key ? read.failures : 0;
    // The digest is taken before the client runs. A file CrewKite cannot read, such as one that
    // is execute-only or that an update removed a moment ago, has no version.
    let sha256: string | null = null;
    try {
      sha256 = (options.hash ?? digest)(executable);
    } catch {}
    let version = sha256 === null ? null : readVersion(executable, row, options);
    // A file that changed while it ran keeps no version, so the version and the digest describe
    // the same bytes. A swap that lands after this check is caught when the launch hashes again.
    try {
      if (identity(lstatSync(executable)) !== key) version = null;
    } catch {
      version = null;
    }
    read = {
      key,
      version,
      sha256: sha256 ?? '',
      at: now(),
      failures: version === null ? failures + 1 : 0,
    };
    cache.set(slot, read);
  }
  const status = clientVersionStatus(family, {
    state: 'version',
    path: executable,
    version: read.version,
    managed: options.managed,
  });
  return status.accepted && read.sha256
    ? {
        status,
        client: { executable, sha256: read.sha256, version: status.version ?? row.tested },
      }
    : { status };
}

// The profiles and every launch read the same digest cache, so a build is hashed once per file
// identity whichever of them sees it first.
const digest = (path: string) => fileDigestSync(path);

// shortcut: the read is synchronous, so a client that ignores the bound blocks the controller for
// up to the timeout once per changed build. The result is cached by the file's identity. An
// asynchronous read with a pending state is the upgrade path if a client ever needs it.
function readVersion(executable: string, row: Row, options: FindOptions): string | null {
  let home: string | undefined;
  if ('privateHome' in row)
    try {
      // mkdtemp creates the folder with mode 0700.
      home = mkdtempSync(join(tmpdir(), 'crewkite-version-'));
    } catch {
      return null;
    }
  try {
    return runVersion(executable, row, options, home);
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
  }
}

function runVersion(
  executable: string,
  row: Row,
  options: FindOptions,
  home: string | undefined,
): string | null {
  // Node honors detached for spawnSync, which puts the client in its own group; the types omit it.
  const spawnOptions: SpawnSyncOptionsWithStringEncoding & { detached: true } = {
    cwd: '/',
    env: {
      HOME: options.home,
      // A client installed as a script finds its interpreter on the person's PATH.
      PATH: options.path || '/usr/bin:/bin',
      LANG: 'C',
      NO_COLOR: '1',
      ...row.environment,
      ...('privateHome' in row && home ? { [row.privateHome]: home } : {}),
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: options.timeoutMs ?? 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 4096,
    encoding: 'utf8',
  };
  let result: SpawnSyncReturns<string>;
  try {
    result = timed(`spawnSync ${row.command} --version`, () =>
      spawnSync(executable, ['--version'], spawnOptions),
    );
  } catch {
    return null;
  }
  // The client ran in its own group. Anything it left behind goes with it. A child that calls
  // setsid leaves the group and escapes this kill; --version has no reason to, and every later
  // launch of the client runs under the adapters' own ownership checks.
  if (result.pid > 0)
    try {
      process.kill(-result.pid, 'SIGKILL');
    } catch {}
  if (result.error || result.status !== 0) return null;
  return parseClientVersion(result.stdout)?.text ?? null;
}

/**
 * The directories the profiles search for a family, in their order: the person's PATH, then fixed
 * install locations. macOS keeps Homebrew and /usr/local. Linux adds ~/.local/bin for the native
 * installers and a user-prefix npm install, /usr/local/bin for a global npm install and /usr/bin
 * for a distribution package. No other directory is searched.
 */
export function clientDirectories(
  family: ClientFamily,
  environment: NodeJS.ProcessEnv,
  host: { platform: string } = process,
): string[] {
  const path = (environment.PATH ?? '').split(':').filter(isAbsolute);
  const local = environment.HOME ? [join(environment.HOME, '.local/bin')] : [];
  if (host.platform === 'linux') return [...path, ...local, '/usr/local/bin', '/usr/bin'];
  return family === 'openai'
    ? [...path, '/opt/homebrew/bin', '/usr/local/bin']
    : [...path, ...local, '/opt/homebrew/bin', '/usr/local/bin'];
}

/** The npm package keeps the native binary beside its script entry. */
export function openAiNativeSibling(
  entry: string,
  host: { platform: string; arch: string } = process,
): string[] {
  const native =
    host.platform !== 'linux'
      ? '@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'
      : host.arch === 'x64'
        ? '@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex'
        : host.arch === 'arm64'
          ? '@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex'
          : null;
  return native ? [join(dirname(dirname(entry)), 'node_modules', native)] : [];
}

/** The gates every resolution shares with the profiles: platform and the person's own home. */
export function clientHostGate(
  family: ClientFamily,
  environment: NodeJS.ProcessEnv,
  host: { platform: string; arch: string } = process,
): { reason: 'unsupported-platform' | 'native-home-unavailable'; detail: string } | null {
  const name = CLIENT_VERSIONS[family].name;
  const platform = platformGate(family, host);
  if (!platform.allowed) return { reason: 'unsupported-platform', detail: platform.line };
  if (!environment.HOME || environment.HOME !== userInfo().homedir)
    return {
      reason: 'native-home-unavailable',
      detail: `${name} needs HOME set to your own home folder.`,
    };
  return null;
}
