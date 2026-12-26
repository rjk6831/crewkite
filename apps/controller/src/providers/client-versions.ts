import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, posix, sep, win32 } from 'node:path';
import { pathAccess } from '@crewkite/client/private-path';
import { neutralFolder, programFile, systemPath } from '@crewkite/client/windows-host';
import {
  type ClientVersionState,
  type ClientVersionStatus,
  terminalQuote,
} from '@crewkite/contracts';
import { timed } from '../diagnostics/timing.ts';
import { spawnGroupSync } from '../host/process-group.ts';
import { clientRecord } from './client-record.ts';
import { fileDigestSync } from './file-digest.ts';
import { platformGate } from './platform.ts';

// Chat, the writers and the Google quota reader accept a range of client builds (ADR 0009,
// amendment of 2026-10-31, and ADR 0072). Each row names the build I tested, the oldest build
// CrewKite accepts and the command that updates the client.
export const CLIENT_VERSIONS = {
  openai: {
    name: 'Codex',
    command: 'codex',
    tested: '0.163.0',
    // For this client the version is information (ADR 0048). Chat runs every build; the replies
    // and the connect-time probe decide what a turn may use. The writers need the minimum.
    // checkedOn is the day the protocol check last passed against the tested build. 0.133.0 is
    // the oldest build whose read-only turns read through a permission profile; older ones ask
    // before each command, which a writer has no one to answer.
    checkedOn: '2 Nov 2026',
    information: true,
    minimum: '0.133.0',
    update: 'npm install -g @openai/codex@latest',
    // The desktop app carries its own copy, which CrewKite finds and runs.
    install: 'Install it with npm install -g @openai/codex@latest, or install the ChatGPT app',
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
    // The macOS build of 1.6.4 is 315 MB. Over the bound the finder skips a client without a word.
    maximumBytes: 512 * 1024 * 1024,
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
    | {
        state: 'untrusted';
        path: string;
        why: 'shared-write' | 'shared-folder' | 'foreign-owner';
        /** The owner of the file or folder, so a fix for one root owns names sudo. */
        owner?: number;
        managed?: string | null;
      }
    | { state: 'version'; path: string; version: string | null; managed?: string | null }
    | {
        /** A copy whose file and version pass and whose flags or replies did not. */
        state: 'refused';
        path: string;
        version: string;
        check: string;
        reason: string;
        managed?: string | null;
      },
  override?: ClientRowOverride,
): ClientVersionStatus {
  const row = { ...CLIENT_VERSIONS[family], ...override };
  const parsed =
    found.state === 'version' || found.state === 'refused'
      ? parseClientVersion(found.version ?? '')
      : null;
  const state: ClientVersionState =
    found.state === 'version'
      ? clientVersionState(found.version, row)
      : found.state === 'refused'
        ? 'untrusted'
        : found.state;
  const version = parsed?.text ?? null;
  const checked = 'checkedOn' in row ? `Checked with ${row.tested} on ${row.checkedOn}` : null;
  // A row marked as information accepts every build and says what the probe decides. Other rows
  // refuse a build below the minimum.
  const information = 'information' in row;
  const informed = information && (state === 'older' || state === 'newer');
  const where =
    found.state === 'version' || found.state === 'refused'
      ? (override?.where ?? place(family, found.path, found.managed))
      : '';
  const named = `${row.name} ${version} found${where}`;
  // A refused copy outside the search path is named by where it sits, any other by its path.
  const path = 'path' in found ? found.path : null;
  const copy =
    path === null
      ? ''
      : found.state === 'untrusted'
        ? place(family, path, found.managed) || ` at ${path}`
        : where || ` at ${path}`;
  // The shell reads a path in single quotes as it is, apart from a single quote itself.
  const windows = process.platform === 'win32';
  const quoted = (value: string) => terminalQuote(value, windows);
  // A file root owns needs root to change, so the fix names sudo.
  const sudo = found.state === 'untrusted' && found.owner === 0 ? 'sudo ' : '';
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
      // Each refusal names the copy, the check it failed and the step that fixes it.
      case 'older':
        return `${row.name} ${version}${copy} failed the version check: it is older than the minimum ${row.minimum}. Update it with ${row.update}, then press Check again.`;
      case 'unreadable':
        return `${row.name}${copy} failed the version check: it gave no version CrewKite could read. Run ${windows ? '& ' : ''}${quoted(found.state === 'version' ? found.path : row.command)} --version in a terminal to see why, then press Check again.`;
      case 'untrusted': {
        if (found.state === 'refused')
          return `${row.name} ${version}${copy} failed the ${found.check}. ${found.reason} CrewKite will not run it. Update it, then press Check again.`;
        const path = found.state === 'untrusted' ? found.path : row.command;
        const why = found.state === 'untrusted' ? found.why : 'shared-write';
        if (process.platform === 'win32' && why !== 'foreign-owner')
          return `${row.name}${copy} failed the ${why === 'shared-folder' ? 'folder' : 'file'} check: other users can change ${why === 'shared-folder' ? 'its folder' : 'it'}, so CrewKite will not run it. Open Properties, then Security, on ${why === 'shared-folder' ? dirname(path) : path}, remove their write access, then press Check again.`;
        return why === 'foreign-owner'
          ? `${row.name}${copy} failed the owner check: it belongs to another account, so CrewKite will not run it. Install a copy of your own, then press Check again.`
          : why === 'shared-folder'
            ? `${row.name}${copy} failed the folder check: other users can change its folder, so CrewKite will not run it. Remove their write access with ${sudo}chmod o-w ${quoted(dirname(path))}, then press Check again.`
            : `${row.name}${copy} failed the file check: other users can change it, so CrewKite will not run it. Remove their write access with ${sudo}chmod go-w ${quoted(path)}, then press Check again.`;
      }
      // The fix is to install a copy. A controller that may fetch also offers its own (ADR 0072).
      case 'missing':
        return 'install' in row
          ? `${row.name} was not found on this computer. ${row.install}, then press Check again.`
          : `${row.name} was not found on this computer. Install it and sign in, then press Check again.`;
      default:
        return found.state === 'unavailable' && found.detail
          ? found.detail
          : `${row.name} cannot run on this computer.`;
    }
  })();
  // The copy and the check in one short sentence, for the coding line. The card keeps the full
  // line with the fix.
  const check =
    found.state === 'refused'
      ? found.check
      : found.state === 'untrusted'
        ? {
            'foreign-owner': 'owner check',
            'shared-folder': 'folder check',
            'shared-write': 'file check',
          }[found.why]
        : 'version check';
  const summary =
    state === 'missing'
      ? `${row.name} was not found on this computer.`
      : state === 'older' && informed
        ? `${row.name} ${version} is older than ${row.minimum}, the oldest build the writers run.`
        : state === 'older' || state === 'unreadable' || state === 'untrusted'
          ? `${row.name}${version ? ` ${version}` : ''}${copy} failed the ${check}.`
          : null;
  return {
    state,
    accepted: informed || ACCEPTED.has(state),
    version,
    tested: row.tested,
    minimum: row.minimum,
    message: message.slice(0, 1024),
    ...(summary ? { summary: summary.slice(0, 300) } : {}),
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
 * `clientFileTrust` for a real path and the folder it sits in. Windows reports no owner and no
 * mode, so there the access lists answer the same questions, and a list nobody can read refuses.
 */
export function clientPathTrust(
  path: string,
  maximumBytes: number,
): ReturnType<typeof clientFileTrust> {
  const stat = lstatSync(path);
  if (process.platform !== 'win32')
    return clientFileTrust(stat, maximumBytes, process.getuid?.(), lstatSync(dirname(path)));
  if (!stat.isFile() || stat.size > maximumBytes) return 'not-a-client';
  const file = pathAccess(path);
  const folder = pathAccess(dirname(path));
  if (!file || file.owner === 'other') return 'foreign-owner';
  if (file.sharedWrite) return 'shared-write';
  return !folder || folder.sharedWrite ? 'shared-folder' : 'trusted';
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

/** `foundLocationTrust` for real paths, from the access lists on Windows. */
function foundPathTrust(path: string): ReturnType<typeof foundLocationTrust> {
  const folder = lstatSync(dirname(path));
  const entry = lstatSync(path);
  if (process.platform !== 'win32') return foundLocationTrust(folder, entry, process.getuid?.());
  const access = pathAccess(dirname(path));
  return access && !access.sharedWrite && access.owner !== 'other' ? 'trusted' : 'shared-folder';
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
  /** Copies refused by digest. findClient reads them from CrewKite's folder when none are given. */
  refused?: ManagedRecord['refused'];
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
  let found: FoundClient = best ??
    first ?? { status: clientVersionStatus(family, { state: 'missing' }) };
  // A copy that failed a file or version check could be the newer one, so the card names it and
  // its fix beside the copy that runs. A copy below the minimum is older than any that runs. A
  // cached-only read reports a file it has not read yet as unreadable, which says nothing.
  const failed =
    first?.status.state === 'untrusted' ||
    (first?.status.state === 'unreadable' && !options.cachedOnly);
  if (best && first && failed)
    found = {
      ...best,
      status: {
        ...best.status,
        message: `${best.status.message} ${first.status.message}`.slice(0, 1024),
      },
    };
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

const fetchLabel = (family: ClientFamily) => `Fetch CrewKite's own ${CLIENT_VERSIONS[family].name}`;

/**
 * The card's fetch action, for a status where no copy passes. OpenAI and Anthropic fetch into
 * CrewKite's own folder on macOS on Apple silicon (ADR 0061, ADR 0072). Only a controller that may
 * fetch calls this, so a bench that cannot fetch shows the fix alone. A copy that failed its file,
 * owner or version check stays as it is. With no copy on the device the fetch waits for the
 * person's press, and the install step stays beside it.
 */
export function offerClientFetch(
  family: ClientFamily,
  status: ClientVersionStatus,
  host: { platform: string; arch: string } = process,
): ClientVersionStatus {
  if (
    family === 'google' ||
    status.accepted ||
    !fetchesClients(host) ||
    !['untrusted', 'older', 'unreadable', 'missing'].includes(status.state)
  )
    return status;
  const label = fetchLabel(family);
  // The status names a copy in CrewKite's own folder by these words. That copy is not left alone:
  // a fetched build that fails goes.
  const own = status.message.includes(" in CrewKite's own folder failed the ");
  const offer =
    status.state === 'missing'
      ? `Or press ${label} to fetch the newest published build into CrewKite's own folder.`
      : own
        ? `Or press ${label} to fetch a newer build into CrewKite's own folder.`
        : `Or press ${label}: it keeps a separate copy in CrewKite's folder and leaves this one alone.`;
  return { ...status, message: `${status.message} ${offer}`.slice(0, 1024), fetchAction: label };
}

/**
 * The version a fetch has to beat, or null when nothing is fetched. A copy whose version could
 * not be read counts as the minimum, since a fetched build below it would not run either. With no
 * copy on the device only the person's press fetches, and any published build is newer.
 */
export function clientFetchBase(
  family: ClientFamily,
  status: ClientVersionStatus,
  pressed = false,
) {
  if (status.version) return status.version;
  if (!status.fetchAction) return null;
  if (status.state === 'missing') return pressed ? '0.0.0' : null;
  return CLIENT_VERSIONS[family].minimum;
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
  given: FindOptions,
): { accepted: Required<FoundClient>[]; first: FoundClient | null } {
  // The Google route keeps its own refused agents. The quota client is not one of them.
  const options =
    given.refused || family === 'google'
      ? given
      : {
          ...given,
          refused: [
            ...refusedThisRun[family].values(),
            ...((given.managed && readManagedRecord(given.managed, family).refused) || []),
          ],
        };
  const _row = CLIENT_VERSIONS[family];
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
    const location = searchEntry(family, directory);
    let entry: string;
    try {
      // Where the client was found counts too: anyone who can write that folder can place a link
      // there to any trusted binary, and CrewKite would then run it.
      if (foundPathTrust(location) !== 'trusted') {
        first ??= {
          status: clientVersionStatus(family, {
            state: 'untrusted',
            path: location,
            why: 'shared-folder',
            owner: lstatSync(dirname(location)).uid,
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
      if (foundPathTrust(copy) !== 'trusted') {
        first ??= {
          status: clientVersionStatus(family, {
            state: 'untrusted',
            path: copy,
            why: 'shared-folder',
            owner: lstatSync(dirname(copy)).uid,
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

/**
 * CrewKite's client folder for a controller on `home`. A controller on another home than the
 * environment names, as the bench is, gets null: it fetches nothing and writes no refusal into
 * the person's real state folder, where its own Check again could not clear it.
 */
export function controllerClientRoot(
  home: string,
  environment: NodeJS.ProcessEnv,
  account = userInfo().homedir,
): string | null {
  return home === (environment.CREWKITE_HOME ?? join(account, '.crewkite'))
    ? managedClientRoot(environment)
    : null;
}

/** CrewKite fetches clients only for macOS on Apple silicon, the one build each vendor signs. */
export const fetchesClients = (host: { platform: string; arch: string }) =>
  host.platform === 'darwin' && host.arch === 'arm64';

type Refusal = { sha256: string; version: string; check: string; reason: string };
// Copies refused while CrewKite runs, by family. Discovery skips them even when the record could
// not be written, so a copy that failed a check never runs on a folder CrewKite cannot write.
const refusedThisRun = {
  openai: new Map<string, Refusal>(),
  anthropic: new Map<string, Refusal>(),
};

/** Skips a copy for the rest of the run, whatever happens to the record. */
export function refuseForRun(family: 'openai' | 'anthropic', refusal: Refusal) {
  refusedThisRun[family].set(refusal.sha256, refusal);
}

/** Check again: every copy refused this run is checked afresh. */
export function forgetRunRefusals(family: 'openai' | 'anthropic') {
  refusedThisRun[family].clear();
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
 * each and runs the newest it accepts. Nothing here runs or changes a client. `own` is CrewKite's
 * folder, null for a controller that has none, such as the bench.
 */
export function clientCopies(
  family: ClientFamily,
  environment: NodeJS.ProcessEnv,
  host: { platform: string } = process,
  own: string | null = managedClientRoot(environment),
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
  // CrewKite's Google folder holds the chat agent from the agent registry, which the chat route
  // starts with its own launch line. The quota client never runs it.
  if (own && family !== 'google')
    for (const version of entries(join(own, family)))
      copies.push(join(own, family, version, programFile(CLIENT_VERSIONS[family].command)));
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
  /**
   * Builds refused by digest. For Google these are agent builds. For OpenAI and Anthropic they are
   * copies on the device that failed the compatibility check: `check` names it and `reason` says
   * what the build answered. The file itself is never touched, and a changed file is new.
   */
  refused?: readonly { sha256: string; version: string; check?: string; reason?: string }[];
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
      .flatMap(
        (
          entry: { sha256?: unknown; version?: unknown; check?: unknown; reason?: unknown } | null,
        ) => {
          const sha256 = typeof entry?.sha256 === 'string' ? entry.sha256 : '';
          const version = text(entry?.version, 200);
          const check = text(entry?.check, 40);
          const reason = text(entry?.reason, 300);
          return /^[a-f0-9]{64}$/.test(sha256) && version
            ? [{ sha256, version, ...(check && reason ? { check, reason } : {}) }]
            : [];
        },
      );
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
  if (!executable.startsWith(`${folder}${sep}`)) return null;
  const version = executable.slice(folder.length + 1).split(sep)[0];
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
  let trust: ReturnType<typeof clientFileTrust>;
  try {
    executable = realpathSync(candidate);
    stat = lstatSync(executable);
    trust = clientPathTrust(executable, row.maximumBytes);
  } catch {
    return null;
  }
  if (seen.has(executable)) return null;
  seen.add(executable);
  if (trust === 'not-a-client') return null;
  if (trust !== 'trusted')
    return {
      status: clientVersionStatus(family, {
        state: 'untrusted',
        path: executable,
        why: trust,
        owner: trust === 'shared-folder' ? lstatSync(dirname(executable)).uid : stat.uid,
        managed: options.managed,
      }),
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
  // A copy that failed the compatibility check is named and skipped, so the next copy runs.
  const refused = status.accepted
    ? options.refused?.find((entry) => entry.sha256 === read.sha256 && entry.check)
    : undefined;
  if (refused?.check && refused.reason && status.version)
    return {
      status: clientVersionStatus(family, {
        state: 'refused',
        path: executable,
        version: status.version,
        check: refused.check,
        reason: refused.reason,
        managed: options.managed,
      }),
    };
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
  const spawnOptions: SpawnSyncOptionsWithStringEncoding = {
    cwd: neutralFolder(),
    env: {
      HOME: options.home,
      // A client installed as a script finds its interpreter on the person's PATH.
      PATH: options.path || systemPath(),
      LANG: 'C',
      NO_COLOR: '1',
      ...row.environment,
      ...('privateHome' in row && home ? { [row.privateHome]: home } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: options.timeoutMs ?? 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 4096,
    encoding: 'utf8',
  };
  let result: SpawnSyncReturns<string>;
  try {
    result = timed(`spawnSync ${row.command} --version`, () =>
      spawnGroupSync(executable, ['--version'], spawnOptions),
    );
  } catch {
    return null;
  }
  if (result.error || result.status !== 0) return null;
  return parseClientVersion(result.stdout)?.text ?? null;
}

/**
 * The directories the profiles search for a family, in their order: the person's PATH, then fixed
 * install locations. macOS keeps Homebrew and /usr/local. Linux adds ~/.local/bin for the native
 * installers and a user-prefix npm install, /usr/local/bin for a global npm install and /usr/bin
 * for a distribution package. Windows adds ~/.local/bin and the npm folder. No other directory is
 * searched.
 */
export function clientDirectories(
  family: ClientFamily,
  environment: NodeJS.ProcessEnv,
  host: { platform: string } = process,
): string[] {
  const paths = host.platform === 'win32' ? win32 : posix;
  const path = (environment.PATH ?? '').split(paths.delimiter).filter(paths.isAbsolute);
  const local = environment.HOME ? [paths.join(environment.HOME, '.local/bin')] : [];
  // npm puts its global commands in the roaming profile on Windows.
  if (host.platform === 'win32')
    return [
      ...path,
      ...local,
      ...(environment.APPDATA ? [win32.join(environment.APPDATA, 'npm')] : []),
    ];
  if (host.platform === 'linux') return [...path, ...local, '/usr/local/bin', '/usr/bin'];
  return family === 'openai'
    ? [...path, '/opt/homebrew/bin', '/usr/local/bin']
    : [...path, ...local, '/opt/homebrew/bin', '/usr/local/bin'];
}

/**
 * The name to look for in a search directory. On Windows npm leaves a `.cmd` wrapper there, which
 * CrewKite never runs, and keeps the package in node_modules beside it. The entry is then the
 * package's own script or program, as the link npm makes elsewhere resolves to.
 */
function searchEntry(family: ClientFamily, directory: string): string {
  const { command } = CLIENT_VERSIONS[family];
  const direct = join(directory, programFile(command));
  const inside = NPM_ENTRIES[family];
  if (process.platform !== 'win32' || !inside || existsSync(direct)) return direct;
  const packaged = join(directory, 'node_modules', inside);
  return existsSync(join(directory, `${command}.cmd`)) && existsSync(packaged) ? packaged : direct;
}
const NPM_ENTRIES: Partial<Record<ClientFamily, string>> = {
  openai: '@openai/codex/bin/codex.js',
  anthropic: '@anthropic-ai/claude-code/bin/claude.exe',
};

/** The npm package keeps the native binary beside its script entry. */
export function openAiNativeSibling(
  entry: string,
  host: { platform: string; arch: string } = process,
): string[] {
  const windows = { x64: 'x86_64', arm64: 'aarch64' }[host.arch];
  const native =
    host.platform === 'win32'
      ? windows
        ? `@openai/codex-win32-${host.arch}/vendor/${windows}-pc-windows-msvc/bin/codex.exe`
        : null
      : host.platform !== 'linux'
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
  /** The account's own home. Tests name a temporary one. */
  accountHome = userInfo().homedir,
): { reason: 'unsupported-platform' | 'native-home-unavailable'; detail: string } | null {
  const name = CLIENT_VERSIONS[family].name;
  const platform = platformGate(family, host);
  if (!platform.allowed) return { reason: 'unsupported-platform', detail: platform.line };
  if (!environment.HOME || environment.HOME !== accountHome)
    return {
      reason: 'native-home-unavailable',
      detail: `${name} needs HOME set to your own home folder.`,
    };
  return null;
}
