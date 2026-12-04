import { spawnSync } from 'node:child_process';
import { type GitHubRepository, GitHubRepositorySchema } from '@crewkite/contracts';

// One answer for what a project remote is. Push is plain git and works for any of them. The GitHub
// parts (pull requests, CI, merge readiness, review comments, re-runs, deploys) need a GitHub
// repository, and gh is only ever pointed at a host this file resolved.

/**
 * The variables git and gh read to find the person's own sign-in, ssh agent and proxy. Every
 * process that runs git or gh for a remote gets these and nothing else the controller holds.
 */
export const GIT_AND_GH_VARIABLES = [
  'USER',
  'LOGNAME',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'SSH_AUTH_SOCK',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'no_proxy',
] as const;

/** The allowlisted variables of `source` that are set, for a git or gh process. */
export function gitAndGhEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of GIT_AND_GH_VARIABLES) {
    const value = source[key];
    if (value) environment[key] = value;
  }
  return environment;
}

/**
 * The commit `git ls-remote <remote> <ref>` lists for exactly `ref`, or '' when there is none.
 * git matches the pattern against the tail of each ref, so `refs/heads/a` also lists a ref such as
 * `refs/heads/x/refs/heads/a`. Only the line whose ref column is `ref` counts.
 */
export function listedTip(stdout: string, ref: string): string {
  for (const line of stdout.split('\n')) {
    const [commit, name] = line.trim().split(/\s+/);
    if (name === ref && commit) return commit;
  }
  return '';
}

/**
 * Any `scheme://user:password@` part of a URL in `text`, dropped before CrewKite prints it. The
 * match runs to the last `@` before the path, so a password holding a quote or an `@` goes too.
 */
export const withoutUserinfo = (text: string) =>
  text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, '$1');

/**
 * The URL git really reads for a URL it is given, from `git ls-remote --get-url <url>`, or null
 * when that failed. git applies insteadOf to every read, so a read can go somewhere else, and a
 * failed answer says nothing about where.
 */
export const readTarget = (code: number | null, stdout: string) =>
  code === 0 ? stdout.trim() || null : null;

/** The line for a read that insteadOf sent away from the URL a push went to. */
export const rewrittenRead = (read: string, url: string) =>
  withoutUserinfo(
    `git reads ${read} in place of ${url}, so a read cannot show this push. Settle it yourself once you have checked ${url}.`,
  );

// What git and ssh print after the line that says why a transport failed. Those lines add nothing,
// so the line before them is git's last word. git prints the first one only when its first read
// from the remote fails, before it sends anything.
const COULD_NOT_READ = /^fatal: Could not read from remote repository\.$/;
const TRAILER = [
  /^fatal: Could not read from remote repository\.$/,
  /^Please make sure you have the correct access rights$/,
  /^and the repository exists\.$/,
];
// Only these stop git before it sends anything, from git's own fatal line or the ssh client's.
const STOPPED =
  /^(?:fatal|ssh):.*(?:permission denied|authentication failed|could not read (?:username|password)|repository not found|repository '.*' not found|does not appear to be a git repository|could not resolve host|connection refused|network is unreachable)/i;
// git ends its own push report with ref status lines, one error line and hints.
const REPORT_TAIL = /^(?:\s|error: failed to push some refs to |hint: )/;

/** git's stderr as trimmed lines, with the trailer after its last word dropped. */
function lastWords(stderr: string) {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  while (lines.length && TRAILER.some((trailer) => trailer.test(lines.at(-1) ?? ''))) lines.pop();
  return lines;
}

/**
 * git's own report of a push: the lines after its last `To <url>` line. A pre-push hook can print
 * a To line of its own, and git can go on after its report and end another way, so any line there
 * that git's report does not end with means the lines are not git's report.
 */
function pushReport(stderr: string) {
  const lines = stderr.split(/\r?\n/);
  const to = lines.findLastIndex((line) => line.startsWith('To '));
  if (to < 0) return [];
  const report = lines.slice(to + 1);
  return report.some((line) => line.trim() && !REPORT_TAIL.test(line)) ? [] : report;
}

// git prints these only once it is past its first read of the remote.
const PAST_FIRST_READ = /^(?:To |send-pack: |error: RPC failed|error: failed to push some refs)/;

/**
 * Whether git's stderr ends with an answer that proves it stopped before it sent anything: git's
 * trailer about reading the remote with nothing after it, or a last word git or the ssh client
 * prints only then. A pre-push hook, an ssh wrapper or a credential helper can print a `fatal:`
 * line before git goes on, and a hook's child can print one after git ended, so the end counts
 * only when nothing before it shows git got past its first read.
 */
export function stoppedBeforeSending(stderr: string) {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const words = lastWords(stderr);
  const trailer = lines.slice(words.length).some((line) => COULD_NOT_READ.test(line));
  const before = trailer ? words : words.slice(0, -1);
  if (before.some((line) => PAST_FIRST_READ.test(line))) return false;
  return trailer || STOPPED.test(words.at(-1) ?? '');
}

/**
 * Whether git's own report rejected the push of `commit` to `branch`: declined by a remote hook,
 * or moved. CrewKite pushes `<commit>:<ref>`, so git names the whole commit as the source. A tag
 * pushed beside it can share the branch's short name, and git prints it with no `refs/` prefix.
 */
export function rejectedBranch(
  stderr: string,
  branch: string,
  commit: string,
): 'declined' | 'moved' | null {
  for (const line of pushReport(stderr)) {
    const found = /! \[(remote )?rejected\]\s+(\S+)\s+->\s+(\S+)/.exec(line);
    if (
      found &&
      found[2] === commit &&
      (found[3] === branch || found[3] === `refs/heads/${branch}`)
    )
      return found[1] ? 'declined' : 'moved';
  }
  return null;
}

/**
 * The line of a failed push that says why: a rejection in git's own report, else its last word
 * when that shows it stopped before sending, or the trailer when that is all it printed, else
 * git's last `fatal:` line, else its last `error:` line. A hook's or a helper's other lines never
 * stand for git's answer.
 */
export function answerLine(stderr: string): string | undefined {
  const lines = lastWords(stderr);
  const stopped = stoppedBeforeSending(stderr)
    ? (lines.at(-1) ?? 'fatal: Could not read from remote repository.')
    : undefined;
  const line =
    pushReport(stderr)
      .map((part) => part.trim())
      .findLast((part) => part.startsWith('! [')) ??
    stopped ??
    lines.findLast((part) => part.startsWith('fatal:')) ??
    lines.findLast((part) => part.startsWith('error:'));
  return line && withoutUserinfo(line);
}

export type RemoteRead =
  | { kind: 'github'; repo: GitHubRepository }
  /** A remote git can reach that is no GitHub repository: a path, file://, git://, another host. */
  | { kind: 'git' }
  /** An ssh remote whose real host the ssh configuration did not give. Nothing asks gh about it. */
  | { kind: 'unresolved'; alias: string };

/**
 * The host ssh connects to for a name, as `ssh -G` prints it from the person's ssh configuration.
 * It reads the configuration only and opens no connection. Null when ssh cannot answer.
 */
export type SshHost = (alias: string, port: string | null) => string | null;

export const sshHost: SshHost = (alias, port) => {
  // A name that starts with a dash would read as an option.
  if (alias.startsWith('-')) return null;
  const ran = spawnSync('ssh', ['-G', ...(port ? ['-p', port] : []), alias], {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (ran.status !== 0) return null;
  return /^hostname (\S+)$/m.exec(ran.stdout)?.[1] ?? null;
};

// GitHub serves ssh on port 443 under this name for networks that block port 22.
const SSH_OVER_HTTPS = 'ssh.github.com';

const https = /^https:\/\/(?:[^@/]+@)?([^/:@]+)(?::\d+)?\/(.+)$/;
const ssh = /^ssh:\/\/(?:[^@/]+@)?([^/:@]+)(?::(\d+))?\/(.+)$/;
// scp style: [user@]host:path. A path with a slash before the colon, or a drive letter, is local.
const scp = /^(?:[^@/:]+@)?([^/:@]+):(?!\/\/)(.+)$/;
const path = /^\/?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

/** The hosts whose repositories are GitHub's: github.com, and an enterprise host GH_HOST names. */
export function githubHosts(environment: NodeJS.ProcessEnv = process.env): Set<string> {
  const hosts = new Set(['github.com']);
  const named = environment.GH_HOST?.trim().toLowerCase();
  if (named) hosts.add(named);
  return hosts;
}

/**
 * What a remote URL points at. An https remote names its host as written. An ssh remote names a
 * name the ssh configuration may map to another host, so that name is resolved first.
 */
export function readRemote(
  url: string,
  resolve: SshHost = sshHost,
  hosts: Set<string> = githubHosts(),
): RemoteRead {
  const text = url.trim();
  let host: string;
  let rest: string;
  const web = https.exec(text);
  const shell = web ? null : ssh.exec(text);
  const short = web || shell ? null : scp.exec(text);
  if (web) {
    host = web[1];
    rest = web[2];
  } else if (shell || short) {
    const alias = (shell?.[1] ?? short?.[1]) as string;
    const resolved = resolve(alias, shell?.[2] ?? null);
    if (!resolved) return { kind: 'unresolved', alias };
    host = resolved;
    rest = (shell?.[3] ?? short?.[2]) as string;
  } else return { kind: 'git' };
  host = host.toLowerCase();
  if (host === SSH_OVER_HTTPS) host = 'github.com';
  const named = path.exec(rest);
  if (!hosts.has(host) || !named) return { kind: 'git' };
  const parsed = GitHubRepositorySchema.safeParse({ host, owner: named[1], name: named[2] });
  return parsed.success ? { kind: 'github', repo: parsed.data } : { kind: 'git' };
}

/** The one line a GitHub part shows for a remote that is not a GitHub repository. */
export function notGitHubLine(remote: string, read: Exclude<RemoteRead, { kind: 'github' }>) {
  return read.kind === 'unresolved'
    ? `CrewKite could not tell which host ${remote} reaches through ssh, so it does not ask GitHub about it.`
    : `${remote} is not a GitHub repository, so pull requests, CI and deploys are not read for it.`;
}
