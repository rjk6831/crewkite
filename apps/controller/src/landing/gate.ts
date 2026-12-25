import { basename, posix } from 'node:path';
import {
  type LandingFinding,
  type LandingPolicy,
  type LandingRule,
  MAX_LANDING_FINDINGS,
} from '@crewkite/contracts';
import { withoutHiddenCharacters } from '../chat/redact.ts';
import type { ChangedFile, LandingChange } from './change.ts';

// The rules that keep a change for the person. They read paths, modes and added lines, never what
// a model said about them, and they run again on every new commit. Most have no switch: a change
// to the automation, to what the checks run or to a deploy setting always waits, because it could
// loosen the next landing or run outside this computer. A rule that is unsure holds. They catch
// known shapes. A change that is wrong in plain code is the checks' and the review's to find.

const seg = (names: string) => new RegExp(`(?:^|/)(?:${names})(?:/|$)`, 'i');
const file = (names: string) => new RegExp(`(?:^|/)(?:${names})$`, 'i');

// A file or folder whose name starts with a dot configures Git, CI, an editor or an agent.
const DOTTED = /(?:^|\/)\.[^/]/;
const AUTOMATION = [
  file(
    'codeowners|jenkinsfile|bitbucket-pipelines\\.ya?ml|azure-pipelines[^/]*\\.ya?ml|appveyor\\.ya?ml',
  ),
  file(
    'lefthook[^/]*\\.(?:ya?ml|json|toml)|lint-staged\\.config\\.[a-z]+|commitlint\\.config\\.[a-z]+',
  ),
  // Instructions a coding agent reads by itself on the next turn.
  file(
    'agents(?:\\.override)?\\.md|claude(?:\\.local)?\\.md|gemini\\.md|skill\\.md|copilot-instructions\\.md',
  ),
  file('mcp\\.json|renovate\\.json5?'),
];
const CHECKS = [
  file(
    '(?:jest|vitest|vite|playwright|karma|cypress|ava|mocha|wdio|eslint|prettier|babel|webpack|rollup|rolldown|esbuild|tsup|stylelint|knip)\\.(?:config|conf|workspace|setup)(?:\\.[a-z0-9-]+)*\\.[a-z0-9]+',
  ),
  file(
    'biome\\.jsonc?|tsconfig[^/]*\\.json|jsconfig\\.json|turbo\\.jsonc?|nx\\.json|lerna\\.json|deno\\.jsonc?',
  ),
  file(
    'conftest\\.py|pytest\\.ini|tox\\.ini|setup\\.(?:cfg|py)|noxfile\\.py|pyproject\\.toml|ruff\\.toml|mypy\\.ini|pyrightconfig\\.json',
  ),
  file(
    '(?:gnu)?makefile|[^/]+\\.mk|cmakelists\\.txt|justfile|taskfile\\.ya?ml|rakefile|gulpfile\\.[a-z]+|gruntfile\\.[a-z]+',
  ),
  file('build\\.rs|clippy\\.toml|rustfmt\\.toml|rust-toolchain(?:\\.toml)?|deny\\.toml'),
  file(
    'build\\.gradle(?:\\.kts)?|settings\\.gradle(?:\\.kts)?|gradle\\.properties|gradlew(?:\\.bat)?|mvnw(?:\\.cmd)?|pom\\.xml',
  ),
  file(
    '[^/]+\\.(?:csproj|fsproj|vbproj|sln|props|targets|gemspec)|composer\\.json|mix\\.exs|package\\.swift|global\\.json',
  ),
];
const DEPLOY = [
  file(
    'dockerfile[^/]*|[^/]+\\.dockerfile|containerfile|(?:docker-)?compose[^/]*\\.ya?ml|procfile',
  ),
  file(
    '[^/]+\\.(?:tf|tfvars|hcl|bicep)|chart\\.ya?ml|kustomization\\.ya?ml|skaffold\\.ya?ml|cloudbuild\\.ya?ml',
  ),
  file(
    'wrangler\\.(?:toml|jsonc?)|vercel\\.json|netlify\\.toml|fly\\.toml|render\\.ya?ml|app\\.ya?ml|firebase\\.json|amplify\\.ya?ml|serverless\\.[a-z]+|nginx\\.conf',
  ),
  seg('deploy|deployment|deployments|infra|terraform|ansible|k8s|kubernetes|helm'),
];
const MIGRATION = seg('migrations?|alembic|flyway|liquibase');
const DEPENDENCIES = [
  file(
    'package-lock\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|pnpm-workspace\\.yaml|yarn\\.lock|bun\\.lockb?|deno\\.lock',
  ),
  file(
    'cargo\\.(?:toml|lock)|go\\.(?:mod|sum|work|work\\.sum)|gemfile(?:\\.lock)?|composer\\.lock|mix\\.lock',
  ),
  file(
    '(?:requirements|constraints)[^/]*\\.(?:txt|in)|pipfile(?:\\.lock)?|poetry\\.lock|uv\\.lock|pdm\\.lock',
  ),
  file(
    'gradle\\.lockfile|libs\\.versions\\.toml|packages\\.(?:config|lock\\.json)|pubspec\\.(?:yaml|lock)|podfile(?:\\.lock)?|package\\.resolved|flake\\.(?:nix|lock)',
  ),
  seg('vendor|third_party|node_modules|patches'),
];
const TESTS = [
  seg('tests?|__tests__|specs?|e2e|testdata|fixtures|__snapshots__|snapshots|__fixtures__'),
  file(
    '[^/]+[._-](?:test|tests|spec|e2e|cy)\\.[a-z0-9]+|test_[^/]+\\.py|[^/]+(?:Test|Tests|IT|Spec)\\.(?:java|kt|cs|scala|swift)|[^/]+\\.snap',
  ),
];
const SECRET_FILES = [
  file(
    '[^/]+\\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|mobileprovision)|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*',
  ),
  file(
    '(?:[^/]*[._-])?(?:credentials?|secrets?|service[-_]?account[^/]*)\\.(?:json|ya?ml|toml|ini|txt)',
  ),
];

// Comments and calls that tell a check to look away.
const SILENCED =
  /eslint-disable|biome-ignore|tslint:disable|@ts-(?:nocheck|ignore|expect-error)|(?:istanbul|c8|v8) ignore|\bnolint\b|#\s*noqa\b|#\s*type:\s*ignore|pylint:\s*disable|pragma:\s*no\s*cover|#!?\[(?:allow|cfg_attr)\(|@SuppressWarnings|rubocop:disable|\bnosec\b|\bNOSONAR\b|\bnosemgrep\b|codeql\[/i;
const SKIPPED =
  /\b(?:describe|context|suite|it|test|bench)(?:\.[a-z]+)*\.(?:skip|only|todo|failing|fails|fixme|skipIf|runIf)\b|\b(?:x(?:it|describe|test|context|specify)|f(?:it|describe))\s*\(|@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.(?:skip|expectedFailure)|Disabled\b|Ignore\b)|\bpytest\.(?:skip|xfail|importorskip)\b|\b[tb]\.Skip(?:f|Now)?\(|#\[ignore\b|\b(?:skip|todo|only)\s*:\s*(?:true|['"`])|\b(?:t|self|this|ctx)\.skip(?:Test)?\(/;

// Key shapes a service issues, then a literal given to a name that says secret.
const SECRETS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY/, 'a private key'],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`<>{}$]+:[^\s/@"'`<>{}$]{4,}@/i, 'a password in an address'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, 'a signed token'],
  [
    /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,})/,
    'a Git host token',
  ],
  [/\b(?:sk|rk|pk)[-_](?:live|proj|ant|or|test|svcacct)?[-_]?[A-Za-z0-9_-]{20,}/, 'an API key'],
  [
    /\b(?:xox[abposr]|xapp)-[A-Za-z0-9-]{10,}|hooks\.slack\.com\/services\/T[A-Z0-9]+/,
    'a Slack token',
  ],
  [/\b(?:AIza[A-Za-z0-9_-]{30,}|ya29\.[A-Za-z0-9_-]{16,})/, 'a Google key'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, 'an AWS key'],
  [
    /\b(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|xai-[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.|dop_v1_[a-f0-9]{32,}|shp(?:at|ss)_[a-f0-9]{24,}|whsec_[A-Za-z0-9+/=]{24,}|pypi-[A-Za-z0-9_-]{32,})/,
    'a service token',
  ],
];
const ASSIGNED =
  /(?:token|secret|password|passwd|pwd|api_?key|private_?key|access_?key|credential|auth)s?["']?\]?\s*(?::[^=\n]{1,40})?(?:=>|[:=])\s*["'`]([^"'`\s]{16,})["'`]/gi;
const PLACEHOLDER =
  /example|sample|dummy|placeholder|change-?me|your[-_ ]|redacted|x{6,}|\*{4,}|\.\.\.|\$\{|<[a-z]/i;

/** Bits per character, which tells a random literal from a word. */
function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values())
    bits -= (count / value.length) * Math.log2(count / value.length);
  return bits;
}

/** What kind of secret a line seems to hold, or null. The value itself is never returned. */
export function secretIn(line: string): string | null {
  const plain = withoutHiddenCharacters(line);
  for (const [pattern, what] of SECRETS) if (pattern.test(plain)) return what;
  for (const [, value] of plain.matchAll(ASSIGNED))
    if (
      /\d/.test(value) &&
      /[A-Za-z]/.test(value) &&
      !PLACEHOLDER.test(value) &&
      entropy(value) >= 3.3
    )
      return 'a secret given as text';
  return null;
}

/** Longer than any line a person reads across. */
const LONG_LINE = 2000;
const code = (value: string) =>
  `U+${(value.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}`;
// Bidirectional controls, zero width and filler characters, tag characters, variation selectors
// past the emoji ones, and control characters other than tab and carriage return.
const HIDDEN =
  /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\u00ad\u115f\u1160\u17b4\u17b5\u180e\u3164\uffa0]|\u034f|[\u180b-\u180d]|[\u{e0000}-\u{e0fff}]|(?![\t\r])\p{Cc}/u;
// A joiner is part of an emoji or of a script that needs it. Next to ASCII it only hides.
const JOINER = /[\x21-\x7e][\u200c\u200d]|[\u200c\u200d][\x21-\x7e]/;
// A Cyrillic letter inside a Latin word reads as the Latin one.
const MIXED = /[A-Za-z][\u0400-\u04ff]|[\u0400-\u04ff][A-Za-z]/;

function hiddenIn(line: string, first: boolean): string | null {
  // A byte order mark may start a file.
  const text = first && line.startsWith('\ufeff') ? line.slice(1) : line;
  const found = HIDDEN.exec(text);
  if (found) return `holds the hidden character ${code(found[0])}`;
  if (JOINER.test(text)) return 'holds a hidden joiner';
  if (MIXED.test(text)) return 'mixes Cyrillic and Latin letters in one word';
  if (text.length > LONG_LINE) return `is ${text.length} characters long`;
  return null;
}

/** Fields of package.json that change nothing a check or an install runs. */
const PLAIN_FIELDS = new Set(
  'name version description keywords homepage bugs license author contributors funding files main module browser types typings exports bin man directories repository private publishConfig sideEffects type engines os cpu'.split(
    ' ',
  ),
);
const DEPENDENCY_FIELDS = new Set(
  'dependencies devDependencies peerDependencies peerDependenciesMeta optionalDependencies bundleDependencies bundledDependencies overrides resolutions workspaces packageManager devEngines catalog catalogs'.split(
    ' ',
  ),
);

/** Which rules a change to a package.json meets, by the fields that differ. */
export function packageRules(before: string | null, after: string | null): LandingRule[] {
  const parse = (text: string | null) => {
    if (text === null) return {};
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not fields.');
    return value as Record<string, unknown>;
  };
  let old: Record<string, unknown>;
  let next: Record<string, unknown>;
  try {
    old = parse(before);
    next = parse(after);
  } catch {
    return ['checks'];
  }
  const rules = new Set<LandingRule>();
  for (const field of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (JSON.stringify(old[field]) === JSON.stringify(next[field])) continue;
    if (PLAIN_FIELDS.has(field)) continue;
    rules.add(DEPENDENCY_FIELDS.has(field) ? 'dependencies' : 'checks');
  }
  return [...rules];
}

const matches = (rules: readonly RegExp[], path: string) => rules.some((rule) => rule.test(path));
export const isTest = (path: string) => matches(TESTS, path);

/** Whether a pattern from the policy names the path. A pattern with no slash names any file so called. */
export function pathMatches(pattern: string, path: string): boolean {
  if (posix.matchesGlob(path, pattern)) return true;
  // `src/api` and `src/api/` name everything under the folder.
  if (!/[*?[{]/.test(pattern) && path.startsWith(`${pattern.replace(/\/+$/, '')}/`)) return true;
  return !pattern.includes('/') && posix.matchesGlob(basename(path), pattern);
}

const CHECK_TEXT = 'changes what the checks run';

export type GateInput = {
  change: LandingChange;
  policy: Pick<LandingPolicy, 'allow' | 'hold' | 'tests' | 'dependencies' | 'limits'>;
  /** Files of the project the landing's checks name in a command or a script. */
  checkFiles: ReadonlySet<string>;
  /** Both sides of a package.json, by its object names. */
  side: (oid: string) => string | null;
};

/**
 * Everything in the change that waits for the person. None means the change may go on to its
 * checks. The list is cut to what a record holds, and `more` counts the rest.
 */
export function judgeChange(input: GateInput): { findings: LandingFinding[]; more: number } {
  const { change, policy } = input;
  const found: LandingFinding[] = [];
  const seen = new Set<string>();
  const hold = (rule: LandingRule, path: string | null, detail: string) => {
    const key = `${rule}\0${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ rule, path: path && clean(path, 1024), detail: clean(detail, 300) });
  };
  if (change.files.length > policy.limits.files)
    hold(
      'size',
      null,
      `Changes ${change.files.length} files. The limit is ${policy.limits.files}.`,
    );
  if (change.lines > policy.limits.lines)
    hold('size', null, `Changes ${change.lines} lines. The limit is ${policy.limits.lines}.`);
  for (const entry of change.files) {
    const { path } = entry;
    holdPath(entry, input, hold);
    for (const { number, text } of entry.added) {
      const secret = secretIn(text);
      if (secret) hold('secret', path, `Line ${number} looks like ${secret}.`);
      const hidden = hiddenIn(text, number === 1);
      if (hidden) hold('hidden-text', path, `Line ${number} ${hidden}.`);
      if (SILENCED.test(text)) hold('checks', path, `Line ${number} tells a check to look away.`);
      if (isTest(path) && SKIPPED.test(text))
        hold('tests', path, `Line ${number} skips a test or runs only some.`);
    }
  }
  return {
    findings: found.slice(0, MAX_LANDING_FINDINGS),
    more: Math.max(0, found.length - MAX_LANDING_FINDINGS),
  };
}

function holdPath(
  entry: ChangedFile,
  { policy, checkFiles, side }: GateInput,
  hold: (rule: LandingRule, path: string, detail: string) => void,
) {
  const { path } = entry;
  if (HIDDEN.test(path) || MIXED.test(path) || JOINER.test(path))
    hold('hidden-text', path, 'The file name holds hidden or mixed characters.');
  if (policy.allow.length && !policy.allow.some((pattern) => pathMatches(pattern, path)))
    hold('path', path, 'This path is outside the ones the project lets land.');
  // Upper and lower case name the same file on a Mac, so a held path is held either way.
  const lower = path.toLowerCase();
  if (policy.hold.some((pattern) => pathMatches(pattern.toLowerCase(), lower)))
    hold('path', path, 'The project holds this path for you.');

  const plain = (mode: string) => mode === '100644' || mode === '100755' || mode === '000000';
  if (!plain(entry.oldMode) || !plain(entry.newMode))
    hold('file-kind', path, 'A link or submodule changed.');
  else if (entry.newMode === '100755' && entry.oldMode !== '100755')
    hold('file-kind', path, 'The file became a program that can run.');
  else if (entry.binary) hold('file-kind', path, 'The file is not text.');

  if (matches(SECRET_FILES, path)) hold('secret', path, 'The name is one keys are kept under.');
  if (DOTTED.test(path) || matches(AUTOMATION, path))
    hold('automation', path, 'This file configures Git, CI, a tool or an agent.');
  if (matches(CHECKS, path) || checkFiles.has(path))
    hold('checks', path, `This file ${CHECK_TEXT}.`);
  if (matches(DEPLOY, path)) hold('deploy', path, 'This file decides how the project deploys.');
  if (MIGRATION.test(path))
    hold('deploy', path, 'A database migration cannot be taken back with Undo.');
  if (matches(DEPENDENCIES, path) && policy.dependencies === 'hold')
    hold('dependencies', path, 'The change adds, removes or moves a dependency.');
  if (basename(lower) === 'package.json') {
    for (const rule of packageRules(side(entry.oldOid), side(entry.newOid)))
      if (rule === 'checks') hold('checks', path, `A script or setting here ${CHECK_TEXT}.`);
      else if (policy.dependencies === 'hold')
        hold('dependencies', path, 'The change adds, removes or moves a dependency.');
  }
  if (isTest(path)) {
    if (entry.status === 'D') hold('tests', path, 'A test file was removed.');
    else if (entry.status !== 'A' && entry.removed.length && policy.tests === 'hold')
      hold(
        'tests',
        path,
        `${entry.removed.length} ${entry.removed.length === 1 ? 'line' : 'lines'} of an existing test changed.`,
      );
  }
}

/** Text for a record or a pull request: one line, no hidden characters, cut whole. */
export function clean(value: string, max: number): string {
  const flat =
    withoutHiddenCharacters(value)
      .replace(/\p{Cc}+/gu, ' ')
      .trim() || 'unnamed';
  const characters = [...flat];
  let text = characters.slice(0, max).join('');
  while (Buffer.byteLength(text) > max) text = [...text].slice(0, -1).join('');
  return text;
}

/** The held change in one line for the thread and the notice. */
export function heldLine(findings: readonly LandingFinding[], more: number): string {
  const [first] = findings;
  const rest = findings.length + more - 1;
  const where = first.path ? `${first.path}: ` : '';
  return clean(
    `${where}${first.detail}${rest ? ` ${rest} more ${rest === 1 ? 'reason' : 'reasons'}.` : ''}`,
    300,
  );
}

/**
 * The project files a check's command or script names, such as scripts/test.mjs in
 * `node scripts/test.mjs`. `resolved` is the text a check shows, with the scripts behind it.
 */
export function namedFiles(texts: readonly string[], paths: Iterable<string>): Set<string> {
  const words = new Set(
    texts.flatMap((text) =>
      text
        .split(/[\s;&|()"'`=,]+/)
        .map((word) => posix.normalize(word).replace(/^\.\//, ''))
        .filter(Boolean),
    ),
  );
  return new Set([...paths].filter((path) => words.has(path)));
}
