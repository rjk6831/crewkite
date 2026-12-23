import { execFile } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { moveOver } from '@crewkite/client/private-path';
import { systemPath } from '@crewkite/client/windows-host';
import type { ClientVersionStatus } from '@crewkite/contracts';
import {
  CLIENT_VERSIONS,
  fetchesClients,
  forgetRunRefusals,
  MANAGED_REFUSED_LIMIT,
  type ManagedRecord,
  managedRecordFile,
  managedVersionOf,
  managedVersions,
  newerClientVersion,
  parseClientVersion,
  readManagedRecord,
  refuseForRun,
} from './client-versions.ts';
import { ACP_SIGNATURE_MS, signaturePhase } from './google/acp/import.ts';
import { ACP_AGENT_ARGS, googleAcpDeveloperIdRequirement } from './google/acp/profile.ts';

// CrewKite's own copy of a provider client. When the vendor has published a build newer than
// every copy on the device, CrewKite fetches it into clients/<family>/<version> under its state
// root. Nothing here writes anywhere else, so a client the person installed stays as it is. A
// download is kept only when its macOS signature names the vendor's Developer ID team and, where
// the vendor publishes a checksum for that build, its bytes match it. No digest of one build lives
// here.
//
// Google publishes no checksum and no list of its builds I can read. The agent protocol's public
// registry lists Google's chat agent, but Google does not host it. So the registry only says which
// build is newest and what to start. The archive must come from Google's own download host, under
// the path the reviewed 1.4.0 archive uses, and every program in it must carry Google's signature.
// A wrong registry can at worst name another file Google signed. The entry's launch line is kept
// beside the copy in agent.json, and only with arguments I have read the meaning of.

export type ManagedFamily = 'openai' | 'anthropic' | 'google';

// file: the download is the client. npm: a package tarball with the native build inside.
// archive: a zip or gzip tar with the client and its helpers, started as cmd with args.
type Checksum = { algorithm: 'sha256' | 'sha512'; encoding: 'hex' | 'base64'; value: string };
type Published = { url: string } & (
  | { form: 'file' | 'npm'; hash: Checksum }
  // Google publishes no checksum for its archive. The signature is the trust rule there.
  | { form: 'archive'; hash?: undefined; cmd: string; args: readonly string[] }
);
type Read = (url: string) => Promise<Buffer>;
type Source = {
  vendor: string;
  /** The Developer ID team that signs the vendor's macOS builds. */
  team: string;
  /** The one host a fetch for this family may read metadata from. */
  host: string;
  /** The one host the build itself may come from, when it differs from the metadata host. */
  downloadHost?: string;
  latest: (read: Read) => Promise<string>;
  published: (read: Read, version: string) => Promise<Published>;
};

// A reply that is not JSON is a listing CrewKite cannot read, the same as one missing a field.
const json = (bytes: Buffer) => {
  try {
    return JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new Error('registry');
  }
};
const NPM = 'https://registry.npmjs.org/@openai%2fcodex';
const RELEASES = 'https://downloads.claude.ai/claude-code-releases';
// The native build inside the OpenAI platform package, the same path openAiNativeSibling reads.
const NPM_BUILD = 'package/vendor/aarch64-apple-darwin';
const REGISTRY = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
// The launch lines whose meaning I have read, the same list the launch checks. Any other argument
// could change what the agent may do, so an entry that names one is not fetched.
const GOOGLE_ARGS = ACP_AGENT_ARGS.map((args) => JSON.stringify(args));

const object = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * Google's entry in the agent registry, strict on every field CrewKite uses and blind to the
 * rest. The entry is the one whose macOS arm64 archive sits on Google's download host. An ID or a
 * name in a registry Google does not host proves nothing. The entry's environment is never read,
 * and package manager entries are ignored: CrewKite runs no package manager for this.
 */
function googleEntry(bytes: Buffer) {
  const agents = object(json(bytes))?.agents;
  if (!Array.isArray(agents) || agents.length > 512 || !agents.every(object))
    throw new Error('registry');
  const found = agents.flatMap((agent: Record<string, unknown>) => {
    const binary = object(object(object(agent.distribution)?.binary)?.['darwin-aarch64']);
    let archive: URL;
    try {
      archive = new URL(String(binary?.archive));
    } catch {
      return [];
    }
    const google =
      typeof binary?.archive === 'string' &&
      archive.protocol === 'https:' &&
      archive.host === 'dl.google.com' &&
      !archive.username &&
      !archive.password &&
      archive.pathname.startsWith('/agy-extensions/releases/');
    return binary && google ? [{ agent, binary, archive }] : [];
  });
  if (found.length !== 1) throw new Error('registry');
  const [{ agent, binary, archive }] = found;
  const version = typeof agent.version === 'string' ? parseClientVersion(agent.version) : null;
  const { cmd, args = [] } = binary;
  const segments = typeof cmd === 'string' ? cmd.replace(/^\.\//, '').split('/') : [];
  if (
    !version ||
    version.text !== agent.version ||
    version.prerelease ||
    !/\.(zip|tar\.gz|tgz)$/.test(archive.pathname) ||
    typeof cmd !== 'string' ||
    cmd.length > 200 ||
    segments.some((segment) => !segment || segment === '..' || /[\\\0]/.test(segment)) ||
    !GOOGLE_ARGS.includes(JSON.stringify(args))
  )
    throw new Error('registry');
  return { version: version.text, archive: archive.href, cmd, args: args as string[] };
}

const SOURCES: Record<ManagedFamily, Source> = {
  // npm publishes the macOS arm64 build as its own version of the package, with a sha512
  // integrity hash per tarball. The binary inside carries OpenAI's Developer ID signature.
  openai: {
    vendor: 'OpenAI',
    team: '2DC432GLL2',
    host: 'registry.npmjs.org',
    latest: async (read) => String(json(await read(`${NPM}/latest`)).version),
    published: async (read, version) => {
      const dist = json(await read(`${NPM}/${version}-darwin-arm64`)).dist as
        | { tarball?: unknown; integrity?: unknown }
        | undefined;
      const integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(String(dist?.integrity));
      if (!integrity || typeof dist?.tarball !== 'string') throw new Error('unpublished');
      return {
        url: dist.tarball,
        hash: { algorithm: 'sha512', encoding: 'base64', value: integrity[1] },
        form: 'npm',
      };
    },
  },
  // The release folder the client's own updater reads: a latest pointer, and per version a
  // manifest with a sha256 checksum for each platform's binary. The binary carries Anthropic's
  // Developer ID signature.
  anthropic: {
    vendor: 'Anthropic',
    team: 'Q6L2SF6YDW',
    host: 'downloads.claude.ai',
    latest: async (read) => (await read(`${RELEASES}/latest`)).toString('utf8').trim(),
    published: async (read, version) => {
      const platforms = json(await read(`${RELEASES}/${version}/manifest.json`)).platforms as
        | Record<string, { checksum?: unknown } | undefined>
        | undefined;
      const checksum = platforms?.['darwin-arm64']?.checksum;
      if (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum))
        throw new Error('unpublished');
      return {
        url: `${RELEASES}/${version}/darwin-arm64/claude`,
        hash: { algorithm: 'sha256', encoding: 'hex', value: checksum },
        form: 'file',
      };
    },
  },
  // The agent registry's one Google entry names the version, the archive and the launch line. Both
  // reads below are the same GET, because a fetch reads each URL once.
  google: {
    vendor: 'Google',
    team: 'EQHXZ8M8AV',
    host: 'cdn.agentclientprotocol.com',
    downloadHost: 'dl.google.com',
    latest: async (read) => googleEntry(await read(REGISTRY)).version,
    published: async (read, version) => {
      const entry = googleEntry(await read(REGISTRY));
      if (entry.version !== version) throw new Error('unpublished');
      return { url: entry.archive, form: 'archive', cmd: entry.cmd, args: entry.args };
    },
  },
};

/** Why a build was dropped, as one code for the controller log. */
type RefusedCode = 'checksum' | 'layout' | 'link' | 'signature' | 'held-unrunnable';
/**
 * Why a fetch got no build this time, as one code for the controller log. registry: the vendor's
 * listing did not read as a build CrewKite may fetch. unpublished: it names no macOS arm64 build
 * with the checksum CrewKite needs. host: a URL that does not parse or names another host. http: a
 * reply other than 200. network: the request or its reply failed on the way. stalled: a stall,
 * the 30 minute bound or a controller close. signature-unchecked: the signature check ended with
 * no verdict. local: a step on this computer failed, such as a folder, a file write or the unpack.
 */
type UnavailableCode =
  | 'platform'
  | 'prerelease'
  | 'registry'
  | 'unpublished'
  | 'host'
  | 'http'
  | 'too-large'
  | 'network'
  | 'stalled'
  | 'signature-unchecked'
  | 'local';
// The errors this file throws on purpose. Anything else came from a step on this computer.
const THROWN = new Set<string>(['registry', 'unpublished', 'host', 'http', 'too-large', 'network']);

type Ended =
  | { outcome: 'fetched'; version: string }
  /** Nothing newer is published. */
  | { outcome: 'current' }
  /** The newer build already failed a check that would fail again, so it is not fetched. */
  | { outcome: 'current'; version: string; code: 'refused-before' }
  /** The download was dropped. The reason is one sentence for the card. */
  | { outcome: 'refused'; version: string; reason: string; code: RefusedCode }
  /** No answer this time: another platform, the network, a stalled download. Nothing is recorded. */
  | { outcome: 'unavailable'; code: UnavailableCode };
/** `hosts` names each host a request went to, from the family's fixed list and never a reply. */
export type FetchOutcome = Ended & { hosts: string[] };

export type FetchOptions = {
  /** CrewKite's own client folder, from `managedClientRoot`. */
  root: string;
  /** The newest version among the copies on the device. Only a later build is fetched. */
  installed: string;
  /** The version of the copy in use. A held copy of it is never pruned. */
  inUse?: string;
  /** The only network access. The controller passes the real one; every test passes its own. */
  fetch: typeof fetch;
  /** The time a record carries, as the controller's clock gives it. */
  now: () => string;
  /** Resolves when the file's signature names the team. Defaults to macOS codesign. */
  verify?: (executable: string, team: string) => Promise<void>;
  host?: { platform: string; arch: string };
  signal?: AbortSignal;
  /** How long the download may go without a byte before it stops. */
  stallMs?: number;
  /** How long the whole fetch may take, checks included. */
  totalMs?: number;
};

const METADATA_BYTES = 1024 * 1024;
const PACKAGE_BYTES = 512 * 1024 * 1024;
// The OpenAI package unpacks to about 325 MB. A tarball that claims more than this is refused
// before tar writes a byte of it.
const UNPACKED_BYTES = 1024 * 1024 * 1024;
const STALL_MS = 90_000;
const TOTAL_MS = 30 * 60_000;
const MACH_O = new Set([
  'feedface',
  'feedfacf',
  'cefaedfe',
  'cffaedfe',
  'cafebabe',
  'cafebabf',
  'bebafeca',
]);

/**
 * Every Mach-O file under a folder. The package brings helper programs and libraries beside the
 * client, and each of them runs too. A link that leaves the folder throws.
 */
export function machOFiles(folder: string, root = realpathSync(folder)): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) {
      if (!realpathSync(path).startsWith(`${root}${sep}`)) throw new Error('link');
    } else if (entry.isDirectory()) found.push(...machOFiles(path, root));
    else if (entry.isFile()) {
      const magic = Buffer.alloc(4);
      const descriptor = openSync(path, 'r');
      try {
        readSync(descriptor, magic, 0, 4, 0);
      } finally {
        closeSync(descriptor);
      }
      if (MACH_O.has(magic.toString('hex'))) found.push(path);
    }
  }
  return found;
}

const execute = promisify(execFile);
const TOOL = { env: { PATH: systemPath(), LANG: 'C' }, timeout: 120_000 };

/** Throws once a gzip file inflates past the bound, before tar writes a byte of it. */
async function gunzipWithin(file: string, signal: AbortSignal) {
  let unpacked = 0;
  await pipeline(
    createReadStream(file),
    createGunzip(),
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        unpacked += chunk.length;
        done(unpacked > UNPACKED_BYTES ? new Error('too-large') : null);
      },
    }),
    { signal },
  );
}

/** The bytes of every file under a folder. Links are counted as links and never followed. */
function folderBytes(folder: string): number {
  let total = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    total += entry.isDirectory() ? folderBytes(path) : lstatSync(path).size;
  }
  return total;
}

/** The same Developer ID requirement the Google bundle is checked against, for another team. */
export async function verifyDeveloperId(executable: string, team: string) {
  if (process.platform !== 'darwin') throw new Error('signature-refused');
  await signaturePhase(
    executable,
    [
      '--verify',
      '--strict',
      '--all-architectures',
      '-R',
      `=${googleAcpDeveloperIdRequirement(team)}`,
      executable,
    ],
    performance.now() + ACP_SIGNATURE_MS,
    {},
  );
}

export function writeRecord(root: string, family: ManagedFamily, record: ManagedRecord) {
  const file = managedRecordFile(root, family);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.next`, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  moveOver(`${file}.next`, file);
}

/**
 * Fetches the vendor's newest published build when it is later than every copy on the device,
 * checks it and places it beside the copy fetched before it. One earlier copy stays as the
 * fallback and older ones go. A build that fails a check is dropped and the record says why.
 */
export async function fetchNewerClient(
  family: ManagedFamily,
  options: FetchOptions,
): Promise<FetchOutcome> {
  const asked = new Set<string>();
  const ended = await fetchFrom(family, options, asked);
  return { ...ended, hosts: [...asked] };
}

async function fetchFrom(
  family: ManagedFamily,
  options: FetchOptions,
  asked: Set<string>,
): Promise<Ended> {
  const source = SOURCES[family];
  const command = CLIENT_VERSIONS[family].command;
  const host = options.host ?? process;
  // A Developer ID signature exists only on macOS, and arm64 is the build CrewKite runs there.
  if (!fetchesClients(host)) return { outcome: 'unavailable', code: 'platform' };
  const stall = new AbortController();
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => stall.abort(), options.stallMs ?? STALL_MS);
  };
  const signal = AbortSignal.any([
    stall.signal,
    AbortSignal.timeout(options.totalMs ?? TOTAL_MS),
    ...(options.signal ? [options.signal] : []),
  ]);
  const receive = async (
    url: string,
    host: string,
    maximum: number,
    hash?: Hash,
    path?: string,
  ) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || target.host !== host) throw new Error('host');
    asked.add(host);
    watch();
    // The reply failing, before or during its body, is the network. A local file write carries
    // its syscall and stays a local failure, and an abort stays an abort.
    const network = (error: unknown): never => {
      if (signal.aborted || !(error instanceof Error) || THROWN.has(error.message)) throw error;
      if ('syscall' in error) throw error;
      throw new Error('network');
    };
    const response = await options
      .fetch(url, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' })
      .catch(network);
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error('http');
    }
    const kept: Buffer[] = [];
    let size = 0;
    await pipeline(
      response.body,
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > maximum) return done(new Error('too-large'));
          watch();
          hash?.update(chunk);
          if (!path) kept.push(chunk);
          done(null, chunk);
        },
      }),
      path
        ? createWriteStream(path, { flags: 'wx', mode: 0o600 })
        : new Writable({ write: (_chunk, _encoding, done) => done() }),
      { signal },
    ).catch(network);
    return Buffer.concat(kept);
  };
  // Each URL is read once per fetch. Google's version and its archive come from one registry GET.
  const reads = new Map<string, Promise<Buffer>>();
  const read: Read = (url) => {
    const reply = reads.get(url) ?? receive(url, source.host, METADATA_BYTES);
    reads.set(url, reply);
    return reply;
  };
  const folder = join(options.root, family);
  let staging: string | undefined;
  let archive: string | undefined;
  try {
    const latest = parseClientVersion(await source.latest(read));
    if (!latest) return { outcome: 'unavailable', code: 'registry' };
    // A prerelease is never what the vendor calls its latest build.
    if (latest.prerelease) return { outcome: 'unavailable', code: 'prerelease' };
    const version = latest.text;
    if (!newerClientVersion(version, options.installed)) return { outcome: 'current' };
    const before = readManagedRecord(options.root, family);
    if (
      (before.notUsed?.sticky && before.notUsed.version === version) ||
      // A build the Google route refused would fail the same checks again. Its download would
      // have a new digest, so the version decides here. A copy on the device refused by its
      // check is a different file: the vendor's build of the same version may pass.
      before.refused?.some((build) => build.version === version && !build.check)
    )
      return { outcome: 'current', version, code: 'refused-before' };
    // A download takes minutes. The route may record a refusal or a sign-in meanwhile, so each
    // write reads the record again and changes only what the fetch owns.
    const refuse = (code: RefusedCode, reason: string, sticky: boolean): Ended => {
      writeRecord(options.root, family, {
        ...readManagedRecord(options.root, family),
        notUsed: { version, at: options.now(), reason, sticky },
      });
      return { outcome: 'refused', version, reason, code };
    };
    if (managedVersions(options.root, family).includes(version)) {
      // CrewKite holds this build and discovery, which just ran, did not pick it: its version
      // could not be read or it sits below the minimum. It goes like any refused build, so it
      // does not stand in the way of the next one.
      const outcome = refuse(
        'held-unrunnable',
        'CrewKite holds this build and could not run it: its version could not be read or it is older than the minimum.',
        true,
      );
      rmSync(join(folder, version), { recursive: true, force: true });
      return outcome;
    }
    const published = await source.published(read, version);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // A fetch that a crash cut short left its folder behind. Only one fetch per family runs.
    for (const name of readdirSync(folder))
      if (name.startsWith('.fetch-')) rmSync(join(folder, name), { recursive: true, force: true });
    staging = mkdtempSync(join(folder, '.fetch-'));
    // An archive lands beside the staging folder, so no member it holds can write over it.
    const zip = published.form === 'archive' && new URL(published.url).pathname.endsWith('.zip');
    if (published.form === 'archive') archive = `${staging}${zip ? '.zip' : '.tgz'}`;
    const download = archive ?? join(staging, published.form === 'npm' ? '.package.tgz' : command);
    const hash = published.hash && createHash(published.hash.algorithm);
    await receive(
      published.url,
      source.downloadHost ?? source.host,
      published.form === 'file' ? CLIENT_VERSIONS[family].maximumBytes : PACKAGE_BYTES,
      hash,
      download,
    );
    // The stall bound is for the network. The unpack and each signature check have their own.
    clearTimeout(watchdog);
    if (published.hash && hash?.digest(published.hash.encoding) !== published.hash.value)
      // A cut download reads the same as a changed one, so the same version may be tried again.
      return refuse(
        'checksum',
        `The download did not match the checksum ${source.vendor} publishes for it.`,
        false,
      );
    if (published.form === 'npm') {
      await gunzipWithin(download, signal);
      // tar refuses a member that leaves the folder or passes through a link.
      await execute(
        '/usr/bin/tar',
        ['-xzf', download, '-C', staging, '--strip-components=3', NPM_BUILD],
        { ...TOOL, signal },
      );
      rmSync(download);
      // Discovery reads clients/<family>/<version>/<command>. The package keeps it under bin.
      symlinkSync(join('bin', command), join(staging, command));
    } else if (published.form === 'archive') {
      // A zip states its unpacked size up front. A gzip tar is counted as it inflates.
      if (zip) {
        const listing = await execute('/usr/bin/zipinfo', ['-t', download], { ...TOOL, signal });
        const declared = /(\d+) bytes uncompressed/.exec(listing.stdout);
        if (!declared || Number(declared[1]) > UNPACKED_BYTES) throw new Error('too-large');
      } else await gunzipWithin(download, signal);
      // bsdtar reads zip and gzip tar alike, and refuses a member that leaves the folder.
      await execute('/usr/bin/tar', ['-xf', download, '-C', staging], { ...TOOL, signal });
      // shortcut: a zip that lies about its sizes can fill the disk until the 120 s bound.
      // Upgrade: count bytes while inflating, as install.ts does for the fixed archive.
      if (folderBytes(staging) > UNPACKED_BYTES) throw new Error('too-large');
    } else chmodSync(download, 0o500);
    const executable = realpathSync(
      join(staging, published.form === 'archive' ? published.cmd : command),
    );
    if (!executable.startsWith(`${realpathSync(staging)}${sep}`) || !lstatSync(executable).isFile())
      return refuse('layout', 'The download holds no client where the package keeps it.', true);
    let programs: string[];
    try {
      programs = [...new Set([executable, ...machOFiles(staging)])];
    } catch {
      return refuse('link', 'The download holds a link that leaves its own folder.', true);
    }
    try {
      // The client and every helper program and library beside it must name the vendor.
      for (const program of programs) {
        signal.throwIfAborted();
        await (options.verify ?? verifyDeveloperId)(program, source.team);
      }
    } catch (error) {
      // A check that ran out of time proves nothing about the signature.
      if (signal.aborted) return { outcome: 'unavailable', code: 'stalled' };
      if (error instanceof Error && error.message !== 'signature-refused')
        return { outcome: 'unavailable', code: 'signature-unchecked' };
      return refuse(
        'signature',
        `Its signature does not name the ${source.vendor} Developer ID team ${source.team}.`,
        true,
      );
    }
    if (published.form === 'archive') {
      // Discovery starts the copy with the entry's launch line, which only this file carries. A
      // file of that name from the archive is CrewKite's to replace.
      const launch = join(staging, 'agent.json');
      rmSync(launch, { recursive: true, force: true });
      writeFileSync(launch, `${JSON.stringify({ cmd: published.cmd, args: published.args })}\n`, {
        mode: 0o600,
        flag: 'wx',
      });
    }
    rmSync(join(folder, version), { recursive: true, force: true });
    moveOver(staging, join(folder, version));
    const held = managedVersions(options.root, family).sort((left, right) =>
      newerClientVersion(left, right) ? -1 : 1,
    );
    for (const older of held.filter((name) => name !== version).slice(1))
      if (older !== options.inUse) rmSync(join(folder, older), { recursive: true, force: true });
    const current = readManagedRecord(options.root, family);
    writeRecord(options.root, family, {
      ...current,
      fetched: { version, at: options.now() },
      // A note the Google route wrote names its copy by digest and stays. Any other note was
      // about an earlier fetch.
      notUsed: current.notUsed?.sha256 ? current.notUsed : null,
    });
    return { outcome: 'fetched', version };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (THROWN.has(message)) return { outcome: 'unavailable', code: message as UnavailableCode };
    if (signal.aborted) return { outcome: 'unavailable', code: 'stalled' };
    return { outcome: 'unavailable', code: 'local' };
  } finally {
    clearTimeout(watchdog);
    if (staging) rmSync(staging, { recursive: true, force: true });
    if (archive) rmSync(archive, { force: true });
  }
}

/**
 * A fetched build failed its connect-time read. It is removed and the record keeps the reason, so
 * discovery runs the next newest copy and the same build is not fetched again. False, and nothing
 * touched, when the file is not one of CrewKite's own copies.
 */
export function refuseManagedClient(
  root: string | null,
  family: ManagedFamily,
  executable: string,
  reason: string,
  now: () => string,
): boolean {
  if (!root) return false;
  const version = managedVersionOf(root, family, executable);
  if (!version) return false;
  try {
    // The record comes first. A crash between the two leaves a noted build to remove, never a
    // removed build nothing explains.
    writeRecord(root, family, {
      ...readManagedRecord(root, family),
      notUsed: { version, at: now(), reason: reason.slice(0, 300), sticky: true },
    });
    rmSync(join(root, family, version), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// What a fetch that got nothing says on the card, by code. A throw has no code.
const NOTHING: Record<UnavailableCode | 'error', string> = {
  platform: 'CrewKite fetches clients on macOS on Apple silicon only',
  prerelease: 'the newest published build is a prerelease',
  registry: "the vendor's listing did not read as a build CrewKite can check",
  unpublished: "the vendor's listing names no build CrewKite can check",
  host: "the vendor's listing pointed at another host",
  http: "the vendor's server did not send the build",
  'too-large': 'the build is larger than CrewKite accepts',
  network: 'the download failed on the way',
  stalled: 'the download stalled or ran out of time',
  'signature-unchecked': 'the signature check did not finish',
  local: 'a step on this computer failed, such as writing the files',
  error: 'the fetch stopped with an error',
};

/**
 * What the last fetch this run left on the card, for a status where no copy runs. A fetch that
 * got a build changes the copy itself and adds nothing. `hold` keeps the fetch action off the
 * card when the same press would get the same answer: nothing newer published, or a build that
 * failed a check it would fail again. A checksum mismatch may be a cut download, so the offer
 * stays, as it does when nothing answered. Check again forgets the fetch end.
 */
export function afterFetch(
  family: 'openai' | 'anthropic',
  status: ClientVersionStatus,
  ended: FetchEnd | undefined,
  root: string | null,
): { status: ClientVersionStatus; hold: boolean } {
  if (status.accepted || !ended || ended.outcome === 'fetched') return { status, hold: false };
  const name = CLIENT_VERSIONS[family].name;
  const note = root ? readManagedRecord(root, family).notUsed : null;
  const line =
    ended.outcome === 'refused'
      ? `CrewKite fetched ${name} ${ended.version} and did not keep it. ${ended.reason}`
      : ended.outcome === 'current' && 'version' in ended
        ? `The newest published ${name}, ${ended.version}, failed a check before, so CrewKite did not fetch it again.${note?.version === ended.version ? ` ${note.reason}` : ''}`
        : ended.outcome === 'current'
          ? `No ${name} newer than ${status.version ?? 'this copy'} is published, so the fetch got nothing.`
          : `The last fetch got nothing: ${NOTHING[ended.code ?? 'error']}.`;
  return {
    status: { ...status, message: `${status.message} ${line}`.slice(0, 1024) },
    hold: ended.outcome === 'current' || (ended.outcome === 'refused' && ended.code !== 'checksum'),
  };
}

/** How a fetch ended, as the controller keeps it for the card. A throw has no code. */
export type FetchEnd = Ended | { outcome: 'unavailable'; code?: undefined };

/**
 * A copy on the device failed a check its version cannot show: a flag its help does not list or a
 * connect-time read. Discovery skips it for the rest of the run, and the record keeps its digest,
 * the check and the reason, so the next run skips it too. The file stays as it is, since CrewKite
 * does not own it, and a changed file is a new copy. True when the record was written. A null
 * root, or one that cannot be written, keeps the refusal for this run alone.
 */
export function refuseDeviceCopy(
  root: string | null,
  family: 'openai' | 'anthropic',
  copy: { sha256: string; version: string },
  check: string,
  reason: string,
): boolean {
  refuseForRun(family, {
    sha256: copy.sha256,
    version: copy.version,
    check,
    reason: reason.slice(0, 300),
  });
  if (!root) return false;
  try {
    const record = readManagedRecord(root, family);
    const others = (record.refused ?? []).filter((entry) => entry.sha256 !== copy.sha256);
    writeRecord(root, family, {
      ...record,
      refused: [
        { sha256: copy.sha256, version: copy.version, check, reason: reason.slice(0, 300) },
        ...others,
      ].slice(0, MANAGED_REFUSED_LIMIT),
    });
    return true;
  } catch {
    return false;
  }
}

/** Check again: every device copy is checked afresh. A refused fetched build stays refused. */
export function clearDeviceRefusals(root: string | null, family: 'openai' | 'anthropic') {
  forgetRunRefusals(family);
  if (!root) return;
  const record = readManagedRecord(root, family);
  const kept = (record.refused ?? []).filter((entry) => !entry.check);
  if (kept.length === (record.refused ?? []).length) return;
  const { refused: _refused, ...rest } = record;
  try {
    writeRecord(root, family, kept.length ? { ...rest, refused: kept } : rest);
  } catch {
    // A record that cannot be written keeps its refusals until the next press.
  }
}

const strikes = new Map<string, number>();

/**
 * One rule for how a client's start counts against the copy that ran, for the chat turn
 * and the model read alike. A reason means the client itself failed a connect-time read: it
 * closed or crashed before it answered, or answered with a refusal. Null means the reads passed.
 * Stop, a deadline and a launch that never started are not reported here at all.
 *
 * The copy goes on the second failure in a row. One failure can be a full disk or a home that
 * could not be written on that run, and a refusal holds until Check again. A fetched build is
 * removed. A copy on the device is refused by digest and left in place. A controller with no
 * folder of its own, such as the bench, still skips that copy for the run and writes nothing.
 * True when the copy is no longer used.
 */
export function connectReadEnded(
  root: string | null,
  family: ManagedFamily,
  executable: string,
  failure: string | null,
  now: () => string,
  /** The copy on the device that ran, by digest. A copy CrewKite holds needs none. */
  device?: { sha256: string; version: string },
): boolean {
  const version = root ? managedVersionOf(root, family, executable) : null;
  const copy = version === null && family !== 'google' ? device : undefined;
  if (!version && !copy) return false;
  const key = `${root ?? ''}\0${family}\0${version ?? copy?.sha256}`;
  if (failure === null || !strikes.has(key)) {
    if (failure === null) strikes.delete(key);
    else strikes.set(key, 1);
    return false;
  }
  strikes.delete(key);
  // A version means the copy sits in CrewKite's folder, so the root is set.
  if (!copy || family === 'google')
    return refuseManagedClient(root as string, family, executable, failure, now);
  // The copy is skipped for the run even when its record cannot be written.
  refuseDeviceCopy(root, family, copy, 'connect-time check', failure);
  return true;
}
