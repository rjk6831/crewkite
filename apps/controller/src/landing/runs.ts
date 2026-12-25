import { posix } from 'node:path';
import { extension, isDocument, isPlainWork, isSource } from './kinds.ts';

// What the checks run. A workflow, a hook, a build file or a command names programs of the project,
// and those name others. A change to one of them could decide its own check, so a landing holds it.
// The names are followed as the base has them, where no part of the change can redirect them. A
// name that a script puts together while it runs cannot be read here. The rule for unknown kinds of
// files and for a project's own script folders (kinds.ts) holds most of what this misses.

export type ProjectFiles = {
  /** Every path on the base. */
  paths: readonly string[];
  /** The text of several files. One that is not text, or is too large to follow, is left out. */
  read: (paths: readonly string[]) => ReadonlyMap<string, string>;
};
export type CheckFiles = {
  files: ReadonlySet<string>;
  /** False when the checks run more than one landing follows, so the set is not the whole of it. */
  whole: boolean;
};

const MOST_FILES = 400;
const BATCH = 100;

/** Where GitHub and other services read what a push runs, a project's own action, and its hooks. */
const AUTOMATION =
  /^(?:\.github\/(?:workflows|actions)\/.+|action\.ya?ml|\.circleci\/.+|\.buildkite\/.+|\.gitlab-ci\.ya?ml|\.travis\.ya?ml|\.drone\.ya?ml|\.cirrus\.ya?ml|\.husky\/[^/]+|azure-pipelines[^/]*\.ya?ml|bitbucket-pipelines\.ya?ml|appveyor\.ya?ml|jenkinsfile|lefthook[^/]*\.ya?ml)$/i;
/** Build files that a check calls by a target and not by their name. */
const TARGETS =
  /^(?:(?:gnu)?makefile|justfile|taskfile\.ya?ml|rakefile|gulpfile\.[a-z]+|gruntfile\.[a-z]+|tox\.ini|noxfile\.py|composer\.json|turbo\.jsonc?)$/i;
/** Kinds whose names are commands. A tsconfig names files too, and runs none of them. */
const FOLLOWED =
  /(?:^|\/)[^/.]+$|(?:^|\/)dockerfile[^/]*$|\.(?:ya?ml|sh|bash|zsh|fish|ksh|ps1|psm1|bat|cmd|mk|dockerfile|py|[cm]?[jt]s|rb|pl|php|lua)$/i;
const INSTALLED = /(?:^|\/)(?:node_modules|vendor|third_party)\//;

const INTERPRETER =
  /(?:^|[\s;&|(`"'/])(?:node(?:js)?|tsx|ts-node|bun|deno|python[\d.]*|pypy[\d.]*|ruby|perl|php|lua|sh|bash|zsh|dash|ksh|fish|pwsh|powershell|source|\.|go run|uses:|main:|pre:|post:|entrypoint:)(?:\.exe)?(?=[ \t"',[(]+([^\n;&|]{0,500}))/gm;
/** A path at the start of a command, which runs that file. */
const COMMAND =
  /(?:^|[\n;&|(`]|\brun:\s*[|>]?-?)\s*(?:(?:sudo|time|env|exec|nohup|command|[A-Za-z_]\w*=\S*)\s+)*["']?((?:[\w.@*-]*\/)+[\w.@*-]+)/g;
const MODULE = /(?:^|\s)-m\s+([\w.]+)/g;
const FOLDER =
  /(?:working-directory:|(?:^|[\s;&|(])(?:cd|pushd|-C)|--(?:prefix|cwd|dir|directory|chdir))[\s=]+["']?([^\s"';&|)]+)/gm;
const RUNNER =
  /(?:^|[\s;&|("'`])(?:npm|npx|pnpm|yarn|bun|turbo|nx|lerna|rush|moon|npm-run-all2?|run-[sp]|node\s+--run)\b([^\n;&|)]*)/gm;
/** Scripts a package manager runs by itself around an install. */
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepublish', 'prepare', 'prepack'];
/** A value put in while the check runs. In front of a path it is the project's folder. */
const VALUE = /\$\{\{[^}]*\}\}|\$\{[^}]*\}|\$\([^()]*\)|\$\w+|%\w+%/g;

const words = (pattern: RegExp, text: string) =>
  [...text.matchAll(pattern)].map(([, word]) => word);
const folderOf = (path: string) => {
  const folder = posix.dirname(path);
  return folder === '.' ? '' : folder;
};
const stem = (path: string) => path.replace(/\.[^./]+$/, '');

/** What an interpreter runs: its first plain word, and what comes right after an option. */
function programs(rest: string): string[] {
  const found: string[] = [];
  let option = false;
  for (const word of rest.split(/[\s"'`,[\]()]+/).filter(Boolean)) {
    if (word.startsWith('-')) {
      option = !word.includes('=');
      found.push(...word.split('=').slice(1));
      continue;
    }
    found.push(word);
    if (!option) break;
    option = false;
  }
  return found;
}

/** A word as a path inside the project, or null when it cannot be one. `*` stays as a part left open. */
function asPath(word: string): string | null {
  const plain = word
    .replaceAll('\\', '/')
    .replace(/^\*?\/+/, '')
    .replace(/[:.,]+$/, '');
  if (!/\w/.test(plain) || plain.length > 300 || /[?[\]{}]/.test(plain)) return null;
  return posix.normalize(plain).replace(/\/$/, '');
}
/** Names with a part left open, such as `scripts/*.sh`, or null when nothing is. */
const open = (name: string) =>
  name.includes('*')
    ? new RegExp(
        `^${name
          .split(/\*+/)
          .map((part) => part.replace(/[^\w/]/g, '\\$&'))
          .join('.*')}$`,
      )
    : null;

/** The project's paths by name, to find what a word in a command stands for. */
class Names {
  private readonly paths: ReadonlySet<string>;
  private readonly named = new Map<string, string[]>();
  constructor(paths: Iterable<string>) {
    this.paths = new Set(paths);
    for (const path of this.paths) {
      const name = posix.basename(path);
      for (const key of new Set([name, stem(name)])) {
        const known = this.named.get(key);
        if (known) known.push(path);
        else this.named.set(key, [path]);
      }
    }
  }

  under(folder: string): string[] {
    return [...this.paths].filter((path) => path.startsWith(`${folder}/`));
  }

  private withoutEnding(path: string): string[] {
    return (this.named.get(posix.basename(path)) ?? []).filter((entry) => stem(entry) === path);
  }

  /** The file, or for a program the file with any ending, or the file a folder starts with. */
  private at(path: string, program: boolean): string[] {
    if (this.paths.has(path)) return [path];
    if (!program) return [];
    const found = this.withoutEnding(path);
    return found.length
      ? found
      : ['index', '__main__', 'main', '__init__'].flatMap((name) =>
          this.withoutEnding(`${path}/${name}`),
        );
  }

  /** The files a program's name with an open part may stand for. */
  matching(word: string, folders: readonly string[]): string[] {
    const path = asPath(word);
    if (!path?.includes('*')) return [];
    const patterns = folders.map((folder) => open(posix.join(folder, path)) as RegExp);
    return [...this.paths].filter((entry) => patterns.some((pattern) => pattern.test(entry)));
  }

  /** Tried from each folder first. A path found in none of them may start from one not named here. */
  find(word: string, folders: readonly string[], program: boolean): string[] {
    const path = asPath(word);
    if (!path || path.includes('*')) return [];
    const near = folders.flatMap((folder) => this.at(posix.join(folder, path), program));
    const name = path.replace(/^(?:\.\.\/)+/, '');
    if (near.length || (!name.includes('/') && !extension(name))) return near;
    return (this.named.get(posix.basename(name)) ?? []).filter((entry) =>
      (extension(name) ? entry : stem(entry)).endsWith(`/${name}`),
    );
  }
}

type Text = { text: string; folder: string; source: boolean };

/** The scripts of every package.json, by name. */
function packageScripts(manifests: ReadonlyMap<string, string>): Map<string, Text[]> {
  const scripts = new Map<string, Text[]>();
  for (const [path, body] of manifests) {
    let listed: unknown;
    try {
      listed = JSON.parse(body)?.scripts;
    } catch {
      continue;
    }
    for (const [name, text] of Object.entries(listed && typeof listed === 'object' ? listed : {}))
      if (typeof text === 'string')
        scripts.set(name, [
          ...(scripts.get(name) ?? []),
          { text, folder: folderOf(path), source: false },
        ]);
  }
  return scripts;
}

/**
 * Every file of the project that the checks run, or that a program of theirs names. `changed` adds
 * the paths the change writes, since a new file can stand where a name is looked up first.
 */
export function checkFiles(
  project: ProjectFiles,
  commands: readonly string[],
  changed: Iterable<string>,
): CheckFiles {
  const files = new Set<string>();
  const manifests = project.paths.filter(
    (path) => posix.basename(path) === 'package.json' && !INSTALLED.test(path),
  );
  if (manifests.length > MOST_FILES) return { files, whole: false };
  const scripts = packageScripts(project.read(manifests));
  const names = new Names([...project.paths, ...changed]);
  const base = new Set(project.paths);
  const targets = Map.groupBy(
    project.paths.filter((path) => TARGETS.test(posix.basename(path))),
    folderOf,
  );
  const seen = new Set<string>();
  let followed = 0;
  const queue: string[] = [];
  const texts: Text[] = commands.map((text) => ({ text, folder: '', source: false }));

  const follow = (path: string) => {
    if (seen.has(path) || !base.has(path) || isDocument(path)) return;
    seen.add(path);
    if (!FOLLOWED.test(path) && !TARGETS.test(posix.basename(path))) return;
    followed++;
    queue.push(path);
  };
  const take = (paths: readonly string[]) => {
    for (const path of paths) {
      files.add(path);
      follow(path);
    }
  };
  const read = ({ text, folder, source }: Text) => {
    const plain = text.replace(VALUE, '*');
    const named = words(FOLDER, plain).flatMap((word) => asPath(word) ?? []);
    const folders = [
      ...new Set([folder, '', ...named, ...named.map((path) => posix.join(folder, path))]),
    ];
    for (const place of folders) for (const path of targets.get(place) ?? []) follow(path);
    const run = [
      ...words(INTERPRETER, plain).flatMap(programs),
      ...words(MODULE, plain).map((name) => name.replaceAll('.', '/')),
    ];
    // Source holds prose and names of its own, so a bare word there is no program.
    for (const word of new Set(source ? run.filter((word) => /[/.]/.test(word)) : run))
      take([...names.find(word, folders, true), ...names.matching(word, folders)]);
    if (!source)
      for (const word of new Set(words(COMMAND, plain)))
        take([...names.find(word, folders, false), ...names.matching(word, folders)]);
    // An action in the project is its whole folder.
    for (const word of words(/\buses:\s*["']?(\.\/[^\s"'@]+)/g, plain))
      take(names.under(asPath(word) ?? 'none'));
    // Any other name counts unless it is plain work, which the checks are there to judge.
    for (const word of new Set(plain.split(/[\s;&|()"'`=,<>:#]+/)))
      take(names.find(word, folders, word.includes('/')).filter((path) => !isPlainWork(path)));
    const called = words(RUNNER, plain).flatMap((rest) => rest.split(/[\s"',]+/).filter(Boolean));
    if (!called.length) return;
    if (called.includes('t')) called.push('test');
    const asked = called.flatMap((word) => {
      const pattern = open(word);
      return pattern ? [...scripts.keys()].filter((name) => pattern.test(name)) : word;
    });
    for (const name of asked
      .flatMap((word) => [`pre${word}`, word, `post${word}`])
      .concat(LIFECYCLE)) {
      texts.push(...(scripts.get(name) ?? []));
      scripts.delete(name);
    }
  };

  for (const path of project.paths) if (AUTOMATION.test(path)) follow(path);
  for (const path of targets.get('') ?? []) follow(path);
  for (;;) {
    for (let next = texts.pop(); next; next = texts.pop()) read(next);
    const batch = queue.splice(0, BATCH);
    if (!batch.length) return { files, whole: true };
    if (followed > MOST_FILES) return { files, whole: false };
    for (const [path, text] of project.read(batch))
      texts.push({ text, folder: folderOf(path), source: isSource(path) });
  }
}
