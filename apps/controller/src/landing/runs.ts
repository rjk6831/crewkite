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

const MOST_FILES = 1000;
const BATCH = 100;

/** Where GitHub and other services read what a push runs, a project's own action, and its hooks. */
const AUTOMATION =
  /^(?:\.github\/(?:workflows|actions)\/.+|action\.ya?ml|\.circleci\/.+|\.buildkite\/.+|\.gitlab-ci\.ya?ml|\.travis\.ya?ml|\.drone\.ya?ml|\.cirrus\.ya?ml|\.husky\/[^/]+|azure-pipelines[^/]*\.ya?ml|bitbucket-pipelines\.ya?ml|appveyor\.ya?ml|jenkinsfile|lefthook[^/]*\.ya?ml)$/i;
/** Build files that a check calls by a target and not by their name. */
const TARGETS =
  /^(?:(?:gnu)?makefile|justfile|taskfile\.ya?ml|rakefile|gulpfile\.[a-z]+|gruntfile\.[a-z]+|tox\.ini|noxfile\.py|composer\.json|turbo\.jsonc?)$/i;
/** Settings that a test, lint or build tool loads by itself, wherever they are. */
const SETTINGS =
  /(?:^|\/)(?:[^/]+\.(?:config|conf|workspace|setup|preset)\.(?:[cm]?[jt]s|jsonc?)|\.(?:eslint|mocha|babel|nyc|stylelint|swc|jest|prettier)rc[^/]*|(?:pytest|tox)\.ini|setup\.cfg|pyproject\.toml|conftest\.py)$/i;
/** Fields of package.json that hold such settings. */
const SETTING_FIELDS = [
  'jest',
  'mocha',
  'ava',
  'nyc',
  'eslintConfig',
  'babel',
  'stylelint',
  'prettier',
];
/** Kinds whose names are commands. A tsconfig names files too, and runs none of them. */
const FOLLOWED =
  /(?:^|\/)[^/.]+$|(?:^|\/)dockerfile[^/]*$|\.(?:ya?ml|sh|bash|zsh|fish|ksh|ps1|psm1|bat|cmd|mk|dockerfile|py|[cm]?[jt]s|rb|pl|php|lua)$/i;
const INSTALLED = /(?:^|\/)(?:node_modules|vendor|third_party)\//;

// A recipe in a Makefile may put `@` in front of its command.
const INTERPRETER =
  /(?:^|[\s;&|(`"'/@])(?:node(?:js)?|tsx|ts-node|bun|deno|python[\d.]*|pypy[\d.]*|ruby|perl|php|lua|sh|bash|zsh|dash|ksh|fish|pwsh|powershell|source|\.|go run|uses:|main:|pre:|post:|entrypoint:)(?:\.exe)?(?=[ \t"',[(]+([^\n;&|]{0,500}))/gm;
/** A path at the start of a command, which runs that file. */
const COMMAND =
  /(?:^|[\n;&|(`]|\brun:\s*[|>]?-?)\s*@?(?:(?:sudo|time|env|exec|nohup|command|[A-Za-z_]\w*=\S*)\s+)*["']?((?:[\w.@*-]*\/)+[\w.@*-]+)/g;
const MODULE = /(?:^|\s)-m\s+([\w.]+)|\bpytest\b[^\n;&|]{0,500}?\s-p[\s=]*([\w.]+)/g;
/** What settings load: an import, and the value of a field or an option that names programs. */
const IMPORTED = /\b(?:from|import|require(?:\.resolve)?)\s*\(?\s*["'`]([^"'`\n]+)["'`]/g;
const LOADED =
  /(?<![\w.])["']?(?:setup\w*|global(?:Setup|Teardown)|(?:test)?[rR]unner|(?:testE|e)nvironment|reporters?|transform|presets?|\w*[pP]lugins?|parser|processor|resolver|snapshotSerializers|provider|extends|require|loader|addopts)["']?\s*[:=]\s*(?=\S)|\.(?:extends|plugins)(?=\()/g;
/** Settings that are one name, as `.prettierrc` may be. */
const WHOLE = /^\s*["']?([^\s"'{}[\]:]+)["']?\s*$/g;
const OPTION =
  /[\s"'`]--(?:require|import|loader|config|setup[\w-]*|global-?setup|reporter|environment|plugin|preset|resolver|runner)["'`,\s=]+([^\s"'`;&|]+)/g;
const RULES = /\s--rulesdir[\s=]+["']?([^\s"';&|]+)/g;
/** A loop that runs each file it goes through. */
const LOOP = /\bfor\s+(\w+)\s+in\s+([^;\n]+)[;\n]([\s\S]{0,1000}?)\bdone\b/g;
const FOLDER =
  /(?:working-directory:|(?:^|[\s;&|(])(?:cd|pushd|-C)|--(?:prefix|cwd|dir|directory|chdir))[\s=]+["']?([^\s"';&|)]+)/gm;
/**
 * The packages a runner goes through, which are where it works and not what it runs. `-w` names one
 * for npm, and for pnpm it is a switch with no name after it.
 */
const FILTERS =
  /(?:^|\s)(?:--(?:filter|workspace|scope|project)|-F|-w(?<=\bnp[mx]\b[^\n;&|]{0,200}\s-w))(?:=|\s+)["']?[^\s"']+/g;
/** A folder of the project that a package runner is given in place of a name. */
const LINKED = /\b(?:npx|pnpx|bunx|dlx)(?:\s+-\S+)*\s+["']?(\.[^\s"';&|]*)/g;
/** What may open text in quotes, and the rest of it up to the mark that closes it, if one does. */
const OPENS = /"""|'''|%x[([{]|["'`]/g;
const CLOSES: Record<string, RegExp> = {
  '"""': /([\s\S]*?)("""|$)/y,
  "'''": /([\s\S]*?)('''|$)/y,
  '"': /((?:\\.|[^"\\\n])*)("?)/y,
  "'": /((?:\\.|[^'\\\n])*)('?)/y,
  '`': /((?:\\.|[^`\\])*)(`?)/y,
  '%': /([^)\]}]*)([)\]}]?)/y,
};
const RUNNER =
  /(?:^|[\s;&|("'`@])(?:npm|npx|pnpm|yarn|bun|turbo|nx|lerna|rush|moon|npm-run-all2?|run-[sp]|node\s+--run)\b([^\n;&|)]*)/gm;
/** Scripts a package manager runs by itself around an install. */
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepublish', 'prepare', 'prepack'];
/** A value put in while the check runs. In front of a path it is the project's folder. */
const VALUE =
  /<rootDir>|\$\{\{[^}]{0,1000}\}\}|\$\{[^}]{0,1000}\}|\$\([^()]{0,1000}\)|\$\w+|%\w+%/g;

const words = (pattern: RegExp, text: string) =>
  [...text.matchAll(pattern)].map(([, ...found]) => found.find((word) => word !== undefined) ?? '');
const folderOf = (path: string) => {
  const folder = posix.dirname(path);
  return folder === '.' ? '' : folder;
};
const stem = (path: string) => path.replace(/\.[^./]+$/, '');

/** Text inside quotes. In a program, that is where a command for a child process stands. */
function quotes(text: string): string[] {
  const found: string[] = [];
  // How far each kind was looked through with nothing to close it. No later one before that can.
  const open: Record<string, number> = {};
  const starts = new RegExp(OPENS);
  for (let start = starts.exec(text); start; start = starts.exec(text)) {
    const [mark] = start;
    // Three marks that nothing closes are read as single ones.
    for (const kind of new Set([mark[0] === '%' ? '%' : mark, mark[0]])) {
      const from = start.index + (kind === '%' ? mark.length : kind.length);
      starts.lastIndex = from;
      if (from <= (open[kind] ?? 0)) continue;
      const rest = CLOSES[kind];
      rest.lastIndex = from;
      const [, body, closed] = rest.exec(text) ?? [];
      if (closed) {
        found.push(body);
        starts.lastIndex = rest.lastIndex;
        break;
      }
      open[kind] = rest.lastIndex;
    }
  }
  return found;
}

/** The names in what settings load: a list or a group to the bracket that closes it, or one line. */
function loaded(text: string): string[] {
  const found: string[] = [];
  let read = 0;
  for (const { 0: key, index } of text.matchAll(LOADED)) {
    // A key inside a group stands among the names of that group already.
    if (index < read) continue;
    const start = index + key.length;
    const rest = text.slice(start, start + 2000);
    let depth = 0;
    let end = 0;
    if (/^[[{(]/.test(rest)) {
      do {
        if (/[[{(]/.test(rest[end])) depth++;
        else if (/[\]})]/.test(rest[end])) depth--;
        end++;
      } while (depth && end < rest.length);
      read = start + end;
    }
    // A list in YAML has one name on each line.
    else end = /^(?:-\s[^\n]*(?:\n\s*|$))+|^[^\n,]{0,300}/.exec(rest)?.[0].length ?? 0;
    found.push(...rest.slice(0, end).split(/[\s"'`,[\]{}()=]+/));
  }
  return found.filter(Boolean);
}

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

  exact(path: string): string[] {
    return this.at(path, true);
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

type Fields = Record<string, unknown>;
const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : value && typeof value === 'object'
      ? Object.values(value).flatMap(strings)
      : [];
/** Folders a build writes to. What stands there comes from a file of the same name in the source. */
const BUILT = /^(?:(?:dist|build|lib|out|output|esm|cjs)\/)+/;
/** The part of a name that says which tool it is for: `eslint-plugin-acme` is `acme` to eslint. */
const ROLE =
  /(^|\/)[a-z]+-(?:plugin|config|preset|environment|runner|reporter|resolver|formatter|parser|transform(?:er)?)(?:-|$)/;

/**
 * The project's own packages by the names a check calls them. An install links each under its name,
 * so `acme-check` in a script or `@acme/lint` in a setting is a file of the project.
 */
class Packages {
  private readonly names: Names;
  private readonly programs = new Map<string, string[]>();
  private readonly modules = new Map<string, { folder: string; entries: string[] }[]>();
  /** What a package's folder starts, for a command that is given the folder. */
  private readonly folders = new Map<string, string[]>();
  /** The short names a package has for its own files, such as `#lint` or `#rules/*`. */
  private readonly own: { name: RegExp; folder: string; files: string[] }[] = [];
  constructor(names: Names, manifests: ReadonlyMap<string, Fields>) {
    this.names = names;
    for (const [path, fields] of manifests) {
      const folder = folderOf(path);
      const name = typeof fields.name === 'string' ? fields.name : null;
      const bins: [string, string][] =
        typeof fields.bin === 'string'
          ? [[name ? posix.basename(name) : '', fields.bin]]
          : Object.entries(fields.bin ?? {}).filter(([, file]) => typeof file === 'string');
      const [kept] = strings((fields.directories as Fields | undefined)?.bin);
      const folderOfBins = kept && names.under(posix.join(folder, kept));
      for (const file of folderOfBins || []) this.add(posix.basename(file), [file]);
      const started: string[] = [];
      for (const [command, file] of bins) {
        const files = this.files(folder, file);
        started.push(...files);
        this.add(command, files);
        if (name) this.add(name, files);
      }
      const written = [fields.main, fields.module, fields.exports].flatMap(strings);
      const entries = [...(written.length ? written : ['index']), 'jest-preset'].flatMap((file) =>
        this.files(folder, file),
      );
      this.folders.set(folder || '.', [...started, ...entries]);
      for (const [alias, target] of Object.entries(fields.imports ?? {})) {
        const pattern = alias.split('*').map((part) => part.replace(/[^\w/]/g, '\\$&'));
        this.own.push({
          name: new RegExp(`^${pattern.join('(.+)')}$`),
          folder,
          files: strings(target),
        });
      }
      if (!name) continue;
      for (const known of new Set([name, name.replace(ROLE, '$1').replace(/\/$/, '')]))
        this.modules.set(known, [...(this.modules.get(known) ?? []), { folder, entries }]);
    }
  }

  private add(name: string, files: readonly string[]) {
    if (!name) return;
    this.programs.set(name, [...(this.programs.get(name) ?? []), ...files]);
  }

  /** The file a manifest names, or the source it is built from. */
  private files(folder: string, file: string): string[] {
    if (file.includes('*')) return this.names.matching(file, [folder]);
    const at = this.names.exact(posix.join(folder, file));
    if (at.length) return at;
    const built = stem(posix.normalize(file).replace(BUILT, '')).replace(/\.d$/, '');
    return ['src', 'source', '.'].flatMap((place) =>
      this.names.exact(posix.join(folder, place, built)),
    );
  }

  /** The files behind a command, or behind a package that a runner such as npx is given. */
  program(word: string): readonly string[] {
    const name = installed(word);
    return this.programs.get(name) ?? this.programs.get(name.replace(/^-?@-?/, '')) ?? [];
  }

  /** What a command starts when it is given the folder of a package. */
  folder(word: string, folders: readonly string[]): string[] {
    const path = asPath(word) ?? word;
    if (!path) return [];
    return folders.flatMap(
      (folder) => this.folders.get(posix.join(folder, path).replace(/(?<=.)\/$/, '')) ?? [],
    );
  }

  /** What an import of one of these packages reads, by its name or by a path inside it. */
  module(word: string): string[] {
    if (word.startsWith('#'))
      return this.own.flatMap(({ name, folder, files }) => {
        const found = name.exec(word);
        return found
          ? files.flatMap((file) =>
              file.startsWith('.')
                ? this.files(folder, file.replaceAll('*', found[1] ?? ''))
                : file.startsWith('#')
                  ? []
                  : this.module(file),
            )
          : [];
      });
    const name = installed(word).replace(/^plugin:/, '');
    for (let end = name.length; end > 0; end = name.lastIndexOf('/', end - 1)) {
      const found = this.modules.get(name.slice(0, end));
      if (!found) continue;
      const inside =
        end < name.length
          ? found.flatMap(({ folder }) => this.names.exact(posix.join(folder, name.slice(end + 1))))
          : [];
      return inside.length ? inside : found.flatMap(({ entries }) => entries);
    }
    return [];
  }
}
/**
 * The name in a path into node_modules, in one that starts where a value is put in, such as
 * `$(npm bin)/acme-check`, or in a word with a version such as `acme-check@2`.
 */
const installed = (word: string) =>
  word
    .replace(/^(?:.*\bnode_modules\/(?:\.bin\/)?|.*\/\.bin\/|\*\/)/, '')
    .replace(/(?<=[^/])@[^@/]*$/, '')
    .replace(/\.cmd$/, '');

type Text = {
  text: string;
  folder: string;
  kind: 'commands' | 'source' | 'settings';
  /** Written in a language where a command stands in quotes, as settings may be too. */
  quoted?: boolean;
};

/** The scripts of every package.json by name, and the settings of tools that it holds. */
function packagePrograms(manifests: ReadonlyMap<string, Fields>) {
  const scripts = new Map<string, Text[]>();
  const settings: Text[] = [];
  for (const [path, fields] of manifests) {
    const folder = folderOf(path);
    const listed = fields.scripts;
    for (const [name, text] of Object.entries(listed && typeof listed === 'object' ? listed : {}))
      if (typeof text === 'string')
        scripts.set(name, [...(scripts.get(name) ?? []), { text, folder, kind: 'commands' }]);
    for (const name of SETTING_FIELDS)
      if (fields[name])
        settings.push({ text: JSON.stringify(fields[name]), folder, kind: 'settings' });
  }
  return { scripts, settings };
}

/** The files a loop goes through and runs, such as `for f in checks/*.mjs; do node "$f"; done`. */
const looped = (text: string): string[] =>
  [...text.matchAll(LOOP)].flatMap(([, name, list, body]) =>
    new RegExp(
      `(?:^|[;\\n]|\\bdo\\b|\\b(?:node|tsx|bun|deno|python[\\d.]*|ruby|perl|php|sh|bash|zsh|source))(?:\\s+-\\S+)*\\s*["']?(?:\\./)?\\$\\{?${name}\\b`,
    ).test(body)
      ? list.split(/[\s"']+/).filter(Boolean)
      : [],
  );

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
  const fields = new Map(
    [...project.read(manifests)].flatMap(([path, body]): [string, Fields][] => {
      try {
        return [[path, JSON.parse(body) ?? {}]];
      } catch {
        return [];
      }
    }),
  );
  const { scripts, settings } = packagePrograms(fields);
  const names = new Names([...project.paths, ...changed]);
  const packages = new Packages(names, fields);
  const base = new Set(project.paths);
  const targets = Map.groupBy(
    project.paths.filter((path) => TARGETS.test(posix.basename(path))),
    folderOf,
  );
  const seen = new Set<string>();
  let followed = 0;
  const queue: string[] = [];
  const texts: Text[] = [
    ...settings,
    ...commands.map((text): Text => ({ text, folder: '', kind: 'commands' })),
  ];

  const follow = (path: string) => {
    if (seen.has(path) || !base.has(path) || isDocument(path)) return;
    seen.add(path);
    if (
      ![FOLLOWED, SETTINGS].some((kind) => kind.test(path)) &&
      !TARGETS.test(posix.basename(path))
    )
      return;
    followed++;
    queue.push(path);
  };
  const take = (paths: readonly string[]) => {
    for (const path of paths) {
      files.add(path);
      follow(path);
    }
  };
  const read = ({ text, folder, kind, quoted }: Text) => {
    const source = kind === 'source';
    const plain = text.replace(VALUE, '*');
    const named = words(FOLDER, plain).flatMap((word) => asPath(word) ?? []);
    const folders = [
      ...new Set([folder, '', ...named, ...named.map((path) => posix.join(folder, path))]),
    ];
    for (const place of folders) for (const path of targets.get(place) ?? []) follow(path);
    const run = [
      ...words(INTERPRETER, plain).flatMap(programs),
      ...words(MODULE, plain).map((name) => name.replaceAll('.', '/')),
      ...words(LINKED, plain),
      // Source holds prose and names of its own, so a bare word there is no program.
    ].filter((word) => !source || /[/.]/.test(word));
    // A command of a package of the project. What a program imports stands in quotes and is none.
    const withoutImports = plain.replace(IMPORTED, ' ');
    const called = quoted
      ? [
          ...quotes(withoutImports),
          ...words(/["'`]([\w@][\w@./-]*)/g, withoutImports),
          ...(plain.match(RUNNER) ?? []),
        ]
      : [plain];
    for (const word of new Set(
      called.flatMap((part) => part.replace(FILTERS, ' ').split(/[\s;&|()"'`=,<>[\]{}\\]+/)),
    ))
      take(packages.program(word));
    for (const word of new Set([...run, ...words(OPTION, plain)]))
      take([
        ...names.find(word, folders, true),
        ...names.matching(word, folders),
        ...packages.module(word),
        ...packages.folder(word, folders),
      ]);
    if (!source)
      for (const word of new Set(words(COMMAND, plain)))
        take([...names.find(word, folders, false), ...names.matching(word, folders)]);
    if (kind === 'settings')
      for (const word of new Set([
        ...words(IMPORTED, plain),
        ...words(WHOLE, plain),
        ...loaded(plain),
      ])) {
        take([
          ...names.find(word, [folder], true),
          ...packages.module(word),
          ...packages.folder(word, [folder]),
        ]);
        if (/^\w+(?:\.\w+)+$/.test(word))
          take(names.find(word.replaceAll('.', '/'), [folder], true));
      }
    if (!source) {
      for (const word of words(RULES, plain)) take(names.under(asPath(word) ?? 'none'));
      for (const word of looped(text))
        take([...names.find(word, folders, false), ...names.matching(word, folders)]);
    }
    if (/\bcargo\s+xtask\b/.test(plain)) take(names.under('xtask'));
    // An action in the project is its whole folder.
    for (const word of words(/\buses:\s*["']?(\.\/[^\s"'@]+)/g, plain))
      take(names.under(asPath(word) ?? 'none'));
    // Any other name counts unless it is plain work, which the checks are there to judge.
    for (const word of new Set(plain.split(/[\s;&|()"'`=,<>:#]+/)))
      take(names.find(word, folders, word.includes('/')).filter((path) => !isPlainWork(path)));
    const given = words(RUNNER, plain).flatMap((rest) => rest.split(/[\s"',]+/).filter(Boolean));
    if (!given.length) return;
    if (given.includes('t')) given.push('test');
    const asked = given.flatMap((word) => {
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

  for (const path of project.paths)
    if (AUTOMATION.test(path) || (SETTINGS.test(path) && !INSTALLED.test(path))) follow(path);
  for (const path of targets.get('') ?? []) follow(path);
  for (;;) {
    for (let next = texts.pop(); next; next = texts.pop()) read(next);
    const batch = queue.splice(0, BATCH);
    if (!batch.length) return { files, whole: true };
    if (followed > MOST_FILES) return { files, whole: false };
    for (const [path, text] of project.read(batch))
      texts.push({
        text,
        folder: folderOf(path),
        kind: SETTINGS.test(path) ? 'settings' : isSource(path) ? 'source' : 'commands',
        quoted: isSource(path),
      });
  }
}
