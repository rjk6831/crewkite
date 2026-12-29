import { basename, posix } from 'node:path';
import {
  type LandingFinding,
  type LandingPolicy,
  type LandingRule,
  landingReaches,
} from '@crewkite/contracts';
import { withoutHiddenCharacters } from '../chat/redact.ts';
import { onlyTicks } from '../recipes/checklist.ts';
import type { ChangedFile, LandingChange } from './change.ts';
import { BUILD_PROGRAM, extension, isDocument, isPlainWork, namesKind } from './kinds.ts';
import { isLock, objectIn, oddRange, readLock, unlocked } from './locks.ts';
import type { CheckFiles } from './runs.ts';

// The rules that keep a change for the person. They read paths, modes and added lines, never what
// a model said about them, and they run again on every new commit. Most have no switch: a change
// to the automation, to what the checks run or to a deploy setting always waits, because it could
// loosen the next landing or run outside this computer. A rule that is unsure holds, and a kind of
// file that none of them knows waits too. A change that is wrong in plain code is the checks' and
// the review's to find.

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
  file('[^/]+\\.(?:config|conf|workspace|setup|preset|settings)(?:\\.[a-z0-9-]+)*\\.[a-z0-9]+'),
  file('(?:webpack|rollup|esbuild|vite|vitest|jest|babel|karma)(?:[.-][a-z0-9-]+)+\\.[cm]?[jt]s'),
  file(
    '(?:setup[-_.]?tests?|tests?[-_.]?setup|(?:spec|rails|test)_helper|manage|settings|sitecustomize|usercustomize)\\.[a-z0-9]+',
  ),
  BUILD_PROGRAM,
  file(
    'biome\\.jsonc?|tsconfig[^/]*\\.json|jsconfig\\.json|turbo\\.jsonc?|nx\\.json|lerna\\.json|deno\\.jsonc?|angular\\.json|project\\.json|bunfig\\.toml|phpunit\\.xml(?:\\.dist)?',
  ),
  file(
    'conftest\\.py|pytest\\.ini|tox\\.ini|setup\\.(?:cfg|py)|noxfile\\.py|pyproject\\.toml|ruff\\.toml|mypy\\.ini|pyrightconfig\\.json',
  ),
  file(
    '(?:gnu)?makefile|[^/]+\\.(?:mk|cmake|bzl|rake)|cmakelists\\.txt|build(?:\\.bazel)?|workspace(?:\\.bazel)?|module\\.bazel|build\\.(?:sbt|xml|zig)|justfile|taskfile\\.ya?ml|rakefile|gulpfile\\.[a-z]+|gruntfile\\.[a-z]+',
  ),
  file('build\\.rs|clippy\\.toml|rustfmt\\.toml|rust-toolchain(?:\\.toml)?|deny\\.toml'),
  file(
    'build\\.gradle(?:\\.kts)?|settings\\.gradle(?:\\.kts)?|gradle\\.properties|gradlew(?:\\.bat)?|mvnw(?:\\.cmd)?|pom\\.xml',
  ),
  file(
    '[^/]+\\.(?:csproj|fsproj|vbproj|sln|props|targets|gemspec)|composer\\.json|mix\\.exs|package\\.swift|global\\.json|package\\.(?:ya?ml|json5)|binding\\.gyp',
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
const MIGRATION = [
  seg('migrat(?:e|ions?)|alembic|flyway|liquibase|drizzle'),
  file('schema\\.(?:rb|prisma)|structure\\.sql'),
];
const MANIFESTS = [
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
];
/** Packages kept in the repository. No advisory is ever read for them. */
const VENDORED = seg('vendor|third_party|node_modules|patches');
const TEST_NAMES = [
  file(
    '(?:[^/]+[._-])?(?:tests?|specs?|e2e|cy)\\.[a-z0-9]+|tests?[_-][^/]+\\.[a-z0-9]+|[^/]+\\.snap',
  ),
  // The capital is what sets UserTest apart from latest and contest.
  /[a-z0-9](?:Tests?|TestCase|TestSuite|Specs?)\.[a-z]+$|IT\.(?:java|kt|groovy|scala)$/,
  /(?:^|\/)Tests?[A-Z][^/]*\.(?:java|kt|groovy|scala|cs|php|swift)$/,
];
const TESTS = [
  seg('tests?|__tests__|specs?|e2e|testdata|fixtures|__snapshots__|snapshots|__fixtures__'),
  ...TEST_NAMES,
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
  /\b(?:describe|context|suite|it|test|bench)(?:\.[a-z]+)*\.(?:skip|only|todo|failing|fails|fixme|skipIf|runIf)\b|\b(?:x(?:it|describe|test|context|specify)|f(?:it|describe))\s*\(|@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.(?:skip|expectedFailure)|Disabled\b|Ignore\b)|\bpytest\.(?:skip|xfail|importorskip)\b|\b[tb]\.Skip(?:f|Now)?\(|#\[ignore\b|\b(?:skip|todo|only)\s*:\s*(?:true|['"`])|\b(?:t|self|this|ctx)\.skip(?:Test)?\(|\bSkipTest\b|\b__test__\s*=\s*False\b|\bdef load_tests\b|\bfunc TestMain\(/;

/** A line that begins a test, in whatever file it is. */
const DECLARED =
  /(?<![\w.$])(?:it|test|describe|specify|context|suite|scenario|feature)(?:\.[a-z]+)*\s*\(\s*['"`]|^\s*(?:it|test|describe|specify|context|scenario|feature)\s+['"]|\bdef test_|\bfunc(?:tion)? (?:Test|Benchmark|Fuzz|test)[A-Z_]\w*\s*\(|@(?:Parameterized|Repeated)?Test\b|^\s*\[(?:Fact|Theory|Test|TestMethod|TestCase)\b|#\[(?:[\w:]*test\w*\b|cfg\(test\))|^\s*TEST(?:_\w+)?\s*\(|\(deftest\b|^\s*>>> /;
/** The start of tests that share a file with what they test. */
const INLINE =
  /^(\s*)(?:#\[(?:[\w:]*test\w*\b|cfg\(test\))|test\s+["{]|if \(import\.meta\.vitest\))/;
/** A program that ends here ends well, whatever a check still had to look at. */
const ENDS =
  /\b(?:process|Deno)\.(?:exit|reallyExit)\(\s*0?\s*\)|\bprocess\.exitCode\s*=\s*0\b|\b(?:sys\.exit|SystemExit)\(\s*(?:0|None)?\s*\)|\bos\._exit\(\s*0\s*\)|\b(?:os\.Exit|System\.exit|Environment\.Exit|process::exit)\(\s*0\s*\)|(?<![\w.$-])exit(?:!|\s+0\b|\s*\(\s*0?\s*\))/;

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
// Characters that show as nothing, or that end a line only for a program: a comment in JavaScript
// stops at U+2028. Unicode keeps the list, so one that is new to it, or private, is held too.
const HIDDEN =
  /(?!\u200c|\u200d|\ufe0e|\ufe0f)[\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Co}\p{Cn}\ufff9-\ufffb\u2800]|(?!\t|\r$)\p{Cc}/u;
// A selector that asks for the emoji or the text form means nothing after any other character.
const SELECTOR = /(?<!(?![0-9#*])\p{Emoji})(?<![0-9#*](?=\ufe0f\u20e3))[\ufe0e\ufe0f]/u;
// A joiner is part of an emoji or of a script that needs it. Next to ASCII it only hides.
const JOINER = /[\x21-\x7e][\u200c\u200d]|[\u200c\u200d][\x21-\x7e]/;
// A Cyrillic letter inside a Latin word reads as the Latin one, and so do these Greek ones. Others,
// such as the delta in a formula, look like no Latin letter.
const LOOKALIKE =
  '\u0400-\u052f\u0391\u0392\u0395-\u0397\u0399\u039a\u039c\u039d\u039f\u03a1\u03a4\u03a5\u03a7\u03bd\u03bf\u03f2\u03f3\u03f9';
const MIXED = new RegExp(`[A-Za-z][${LOOKALIKE}]|[${LOOKALIKE}][A-Za-z]`);

function hiddenIn(line: string, first: boolean): string | null {
  // A byte order mark may start a file.
  const text = first && line.startsWith('\ufeff') ? line.slice(1) : line;
  const found = HIDDEN.exec(text) ?? SELECTOR.exec(text);
  if (found) return `holds the hidden character ${code(found[0])}`;
  if (JOINER.test(text)) return 'holds a hidden joiner';
  if (MIXED.test(text)) return 'mixes Latin letters with ones that only look like them';
  if (text.length > LONG_LINE) return `is ${text.length} characters long`;
  return null;
}

/**
 * Fields of package.json that only describe the package. A name, a version or a program decides
 * what an install puts in place of what: a package of the project that takes the name of the test
 * tool is linked where the tool was.
 */
const PLAIN_FIELDS = new Set(
  'description keywords homepage bugs license author contributors funding repository'.split(' '),
);
const DEPENDENCY_FIELDS = new Set(
  'dependencies devDependencies peerDependencies peerDependenciesMeta optionalDependencies bundleDependencies bundledDependencies overrides resolutions workspaces packageManager devEngines catalog catalogs'.split(
    ' ',
  ),
);

/** Which rules a change to a package.json meets, by the fields that differ. */
export function packageRules(before: string | null, after: string | null): LandingRule[] {
  // One that comes or goes adds a package, or changes how the files beside it are read.
  const [old, next] = [objectIn(before ?? ''), objectIn(after ?? '')];
  if (!old || !next) return ['checks'];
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
/** Whether the file lists packages for an install, by its name. A package.json is read by field. */
export const isManifest = (path: string) => matches(MANIFESTS, path);

/** Whether a pattern from the policy names the path. A pattern with no slash names any file so called. */
export function pathMatches(pattern: string, path: string): boolean {
  if (posix.matchesGlob(path, pattern)) return true;
  // `src/api` and `src/api/` name everything under the folder.
  if (!/[*?[{]/.test(pattern) && path.startsWith(`${pattern.replace(/\/+$/, '')}/`)) return true;
  return !pattern.includes('/') && posix.matchesGlob(basename(path), pattern);
}

/** The lines of a file that hold tests beside the code, each to the brace that closes its block. */
function inlineTests(text: string): (line: number) => boolean {
  const lines = text.split('\n');
  const blocks: [number, number][] = [];
  for (let at = 0; at < lines.length; at++) {
    const start = INLINE.exec(lines[at]);
    if (!start) continue;
    const end = lines.findIndex((line, index) => index > at && line.startsWith(`${start[1]}}`));
    blocks.push([at + 1, end < 0 ? lines.length : end + 1]);
    if (end < 0) break;
    at = end;
  }
  return (line) => blocks.some(([first, last]) => line >= first && line <= last);
}

const CHECK_TEXT = 'changes what the checks run';
const count = (lines: number) => `${lines} ${lines === 1 ? 'line' : 'lines'}`;

export type GateInput = {
  change: LandingChange;
  policy: Pick<LandingPolicy, 'allow' | 'hold' | 'tests' | 'dependencies' | 'limits' | 'level'>;
  /** The project's files that a check runs. */
  checks: CheckFiles;
  /** The files that loops of the project take their work from. */
  lists: ReadonlySet<string>;
  /** The text of one side of a file, by its object name. */
  side: (oid: string) => string | null;
  /** False for one commit of several. Its size and its tests count in the whole change alone. */
  whole: boolean;
};
type Hold = (rule: LandingRule, path: string | null, detail: string) => void;

/** Everything in the change that waits for the person. None means it may go on to its checks. */
export function findingsIn(input: GateInput): LandingFinding[] {
  const { change, policy, whole } = input;
  const run = new Set([...input.checks.files].map((path) => path.toLowerCase()));
  const found = new Map<string, LandingFinding>();
  const hold: Hold = (rule, path, detail) => {
    const key = `${rule}\0${path}`;
    if (!found.has(key))
      found.set(key, { rule, path: path && clean(path, 1024), detail: clean(detail, 300) });
  };
  if (whole) {
    const { files, lines } = policy.limits;
    if (change.files.length > files)
      hold('size', null, `Changes ${change.files.length} files. The limit is ${files}.`);
    if (change.lines > lines)
      hold('size', null, `Changes ${change.lines} lines. The limit is ${lines}.`);
    if (!input.checks.whole)
      hold('checks', null, 'The checks run more files than one landing can follow.');
  }
  for (const entry of change.files) {
    const { path } = entry;
    const before = found.size;
    holdPath(entry, input, run, hold);
    if (whole) holdTests(entry, input, hold);
    for (const { number, text } of entry.added) {
      const secret = secretIn(text);
      if (secret) hold('secret', path, `Line ${number} looks like ${secret}.`);
      const hidden = hiddenIn(text, number === 1);
      if (hidden) hold('hidden-text', path, `Line ${number} ${hidden}.`);
      if (isDocument(path)) continue;
      if (SILENCED.test(text)) hold('checks', path, `Line ${number} tells a check to look away.`);
      if (ENDS.test(text))
        hold(
          'checks',
          path,
          `Line ${number} ends the program as a success, before its checks may.`,
        );
    }
    if (found.size === before && !landsAsWork(path, policy.allow))
      hold('settings', path, unknownKind(path));
  }
  if (whole && asksGitHub(policy)) {
    const sides = ({ path, oldOid, newOid }: ChangedFile) => ({
      path,
      before: input.side(oldOid),
      after: input.side(newOid),
    });
    const locks = change.files.filter(({ path }) => isLock(path)).map(sides);
    for (const entry of change.files.filter(({ path }) => isPackageJson(path))) {
      const loose = unlocked(sides(entry), locks);
      if (loose) hold('dependencies', entry.path, loose);
    }
  }
  return [...found.values()];
}

/** GitHub reads the packages of a pull request right before it merges, so below that nothing does. */
const asksGitHub = ({ dependencies, level }: GateInput['policy']) =>
  dependencies === 'known' && landingReaches(level, 'merge');
const isPackageJson = (path: string) => basename(path).toLowerCase() === 'package.json';

/** Plain work, a manifest with a rule of its own, or a kind the project says may land. */
const landsAsWork = (path: string, allow: readonly string[]) =>
  isPlainWork(path) ||
  matches(MANIFESTS, path) ||
  isPackageJson(path) ||
  allow.some((pattern) => namesKind(pattern, path) && pathMatches(pattern, path));
const unknownKind = (path: string) => {
  const kind = extension(path);
  return `This file may be a setting or a tool.${kind ? ` It lands once the project's paths name the kind, as *.${kind} does.` : ''}`;
};

function holdPath(
  entry: ChangedFile,
  { policy, lists, side }: GateInput,
  /** What the checks run, in lower case. */
  run: ReadonlySet<string>,
  hold: Hold,
) {
  const { path } = entry;
  if (HIDDEN.test(path) || SELECTOR.test(path) || MIXED.test(path) || JOINER.test(path))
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
  // A loop works through its list with nobody there, so a run that could add to it would hand
  // itself its next work.
  if ([...lists].some((list) => list.toLowerCase() === lower)) {
    const [old, next] = [side(entry.oldOid), side(entry.newOid)];
    if (old === null || next === null || !onlyTicks(old, next))
      hold(
        'automation',
        path,
        'A loop takes its work from this list. A change may only tick items.',
      );
  }
  const manifest = isManifest(path) || isPackageJson(path);
  // A test and a manifest are often named by a check. Each has a rule of its own below.
  if (matches(CHECKS, path) || (run.has(lower) && !manifest && !matches(TEST_NAMES, path)))
    hold('checks', path, `This file ${CHECK_TEXT}.`);
  if (matches(DEPLOY, path)) hold('deploy', path, 'This file decides how the project deploys.');
  if (matches(MIGRATION, path))
    hold('deploy', path, 'A database migration cannot be taken back with Undo.');
  const known = asksGitHub(policy);
  const waits = policy.dependencies !== 'allow' && !known;
  if (waits ? isManifest(path) || VENDORED.test(path) : known && VENDORED.test(path))
    hold('dependencies', path, 'The change adds, removes or moves a dependency.');
  if (known && isManifest(path)) {
    const read = readLock(path, side(entry.oldOid), side(entry.newOid));
    if ('reason' in read) hold('dependencies', path, read.reason);
  }
  if (isPackageJson(path)) {
    const [old, next] = [side(entry.oldOid), side(entry.newOid)];
    for (const rule of packageRules(old, next))
      if (rule === 'checks')
        hold('checks', path, 'A field here may change what an install or a check runs.');
      else if (waits) hold('dependencies', path, 'The change adds, removes or moves a dependency.');
      else if (known) {
        const odd = oddRange(
          objectIn(old ?? '') ?? {},
          objectIn(next ?? '') ?? {},
          DEPENDENCY_FIELDS,
        );
        if (odd) hold('dependencies', path, odd);
      }
  }
}

/** Tests may grow. One that goes, or that stops looking, waits even where tests may change. */
function holdTests(entry: ChangedFile, { policy, side }: GateInput, hold: Hold) {
  const { path, status, removed, added } = entry;
  const test = isTest(path);
  if (isDocument(path) && !test) return;
  if (test && status === 'D') hold('tests', path, 'A test file was removed.');
  const skipped = added.find(({ text }) => (test ? SKIPPED : /#\[ignore\b/).test(text));
  if (skipped) hold('tests', path, `Line ${skipped.number} skips a test or runs only some.`);
  const declared = (lines: ChangedFile['added']) =>
    lines.filter(({ text }) => DECLARED.test(text)).length;
  if (declared(removed) > declared(added)) hold('tests', path, 'A test was removed.');
  if (policy.tests !== 'hold' || !removed.length || status === 'A') return;
  const within = test ? () => true : inlineTests(side(entry.oldOid) ?? '');
  const changed = removed.filter(({ number }) => within(number)).length;
  if (changed) hold('tests', path, `${count(changed)} of an existing test changed.`);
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
