import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { spawn } from './process-group.ts';
import { endBridges, noteBridges } from './sandbox-bridge.ts';

// A sandbox around one program that CrewKite starts. The operating system enforces it, on macOS
// through Seatbelt and on Linux through bubblewrap, and one pinned open source runtime writes the
// rules (Proposed ADR 0091). The person's home folder, CrewKite's own and other drives are hidden,
// apart from the folders the program may write and the ones its tools are read from. It writes only
// where the caller says and reaches only the sites it lists. Local ports stay open, since a test
// often starts a server and calls it.

/** What a program in the sandbox may reach, beyond the system's own files. */
export type Confinement = Readonly<{
  cwd: string;
  /** Folders it may write. They can be read too. */
  write: readonly string[];
  /** Paths inside those it may not write. On Linux one with nothing there yet can still be made. */
  guarded?: readonly string[];
  /** The search path it gets. Its folders are where the tools are. */
  path: string;
  /** Sites it may reach, as names. Empty for none. */
  sites: readonly string[];
  /** Its temporary folder. One of `write`. */
  temporary: string;
}>;

/** A program ready to start inside the sandbox. */
export type Confined = Readonly<{
  executable: string;
  argv: readonly string[];
  /** The sites it asked for so far and did not get. */
  refused: () => readonly string[];
  /** Call once the program is gone. */
  done: () => void;
}>;

export interface Sandbox {
  /** Attacks the sandbox now, and says why this computer has none that holds, or null. */
  test(): Promise<string | null>;
  /** What the last test said. The first call runs one. */
  problem(): Promise<string | null>;
  confine(program: string, argv: readonly string[], limits: Confinement): Promise<Confined>;
  /** Tells whether a program with this search path can read a file there that it may not write. */
  reader(path: string): (file: string) => boolean;
  /** Nothing to wait for when no program ever ran in it. */
  close(): void | Promise<void>;
}

/** One word for the shell the runtime starts. Nothing inside single quotes is read. */
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};
const within = (root: string, path: string) => path === root || path.startsWith(root + sep);

// Where version managers and package managers keep programs and downloaded code under a home folder.
// One that keeps a sign-in beside them, such as .cargo or uv's, is named by its parts.
const COREPACK = '.cache/node/corepack';
const TOOL_FOLDERS = [
  COREPACK,
  '.asdf/installs',
  '.asdf/shims',
  '.bun/bin',
  '.cargo/bin',
  '.cargo/git',
  '.cargo/registry',
  '.deno/bin',
  '.fnm',
  '.local/bin',
  '.local/share/fnm',
  '.local/share/mise/installs',
  '.local/share/pnpm',
  '.local/share/uv/python',
  '.local/share/uv/tools',
  '.nvm/versions',
  '.pyenv',
  '.rbenv',
  '.rustup',
  '.sdkman/candidates',
  '.volta/bin',
  '.volta/tools',
  'Library/pnpm',
  'go/bin',
  'go/pkg/mod',
  'sdk',
];

// Where version managers keep one folder for each Node. npm saves a sign-in for the whole computer in
// `etc/npmrc` inside it.
const NODE_FOLDERS = [
  '.asdf/installs/nodejs',
  '.fnm/node-versions',
  '.local/share/fnm/node-versions',
  '.local/share/mise/installs/node',
  '.nvm/versions/node',
  '.volta/tools/image/node',
];

/** Drives and other places that hold the person's files or open doors to their programs. */
const PRIVATE_FOLDERS: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ['/Volumes'],
  linux: ['/media', '/mnt', '/run/media', '/run/user'],
};

const list = (folder: string) => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/**
 * The folders inside a hidden one that a program and its tools are read from: its own, the ones on
 * the search path and the places version managers use. A hidden folder that is itself on the search
 * path stays hidden.
 */
export function toolFolders(
  program: string,
  path: string,
  home: string,
  hidden: readonly string[] = [home],
): string[] {
  const found = new Set<string>();
  const add = (folder: string | null) => {
    if (folder && hidden.some((root) => folder !== root && within(root, folder))) found.add(folder);
  };
  for (const folder of TOOL_FOLDERS) add(real(join(home, folder)));
  for (const folder of path.split(delimiter)) {
    const bin = folder ? real(folder) : null;
    add(bin);
    // Programs in `bin` read the rest of what was installed with them from the folder beside it.
    if (bin && basename(bin) === 'bin') add(real(join(dirname(bin), 'lib')));
  }
  add(real(dirname(program)));
  // A Node program is a file inside its package, which it reads the rest of.
  const packages = `${sep}node_modules${sep}`;
  const at = program.lastIndexOf(packages);
  if (at >= 0) add(program.slice(0, at + packages.length - 1));
  // A folder inside one already named adds nothing.
  return [...found].filter(
    (folder) => ![...found].some((other) => other !== folder && within(other, folder)),
  );
}

/** npm's settings for the whole computer. They can hold a sign-in, and they sit beside its tools. */
export function npmSettings(path: string, home: string): string[] {
  const beside = path.split(delimiter).flatMap((folder) => (folder ? [dirname(folder)] : []));
  const versions = NODE_FOLDERS.flatMap((folder) =>
    list(join(home, folder)).flatMap((name) => [
      join(home, folder, name),
      join(home, folder, name, 'installation'),
    ]),
  );
  return [
    ...new Set([...beside, ...versions].flatMap((folder) => real(join(folder, 'etc/npmrc')) ?? [])),
  ];
}

type Manager = typeof SandboxManager;
const literal = (path: string) => ({ path, literal: true as const });

const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/**
 * Corepack keeps the package managers it fetched under the home folder. A program in the sandbox has
 * a home of its own and no network, so it hears where they are.
 */
const packageManagers = (home: string) => {
  const folder = real(join(home, COREPACK));
  return folder ? [`COREPACK_HOME=${folder}`] : [];
};

/** How the runtime's proxy writes down a site it refused. */
const SITE = /^deny network-outbound (\S+):\d+ \(/;

/** The runtime starts helpers of its own inside the sandbox, so they have to be readable there. */
const runtimeHelpers = () => {
  const main = fileURLToPath(import.meta.resolve('@anthropic-ai/sandbox-runtime'));
  const folder = real(join(dirname(main), '../vendor'));
  return folder ? [folder] : null;
};

export type RuntimeSandboxOptions = {
  /** CrewKite's own folder. Hidden like the person's home, and the self-test plants its key here. */
  home: string;
  /** The person's home folder. A test names another. */
  personHome?: string;
  load?: () => Promise<Manager>;
};

/**
 * Why a program cannot be held in the sandbox now, or null. A test that failed on a busy computer
 * gets one more try.
 */
export const sandboxFault = async (by: Sandbox | undefined): Promise<string | null> =>
  by ? (await by.problem()) && by.test() : 'CrewKite has none on this system.';

/** The sandbox on macOS and Linux. The runtime keeps one per process, so the controller has one. */
export class RuntimeSandbox implements Sandbox {
  private readonly options: RuntimeSandboxOptions;
  private started?: Promise<Manager>;
  private testing?: Promise<string | null>;
  private tested?: Promise<string | null>;
  private closed = false;

  constructor(options: RuntimeSandboxOptions) {
    this.options = options;
    // What a controller that was killed left behind.
    if (process.platform === 'linux') endBridges(options.home);
  }

  /** The folders a program never sees. A home folder that cannot be told apart is a problem. */
  private places() {
    const home = realpathSync(this.options.home);
    const person = realpathSync(this.options.personHome ?? homedir());
    if (person === sep) throw new Error('Your home folder is the whole disk.');
    const others = (PRIVATE_FOLDERS[process.platform] ?? []).flatMap((path) => real(path) ?? []);
    return { home, person, hidden: [...new Set([person, home, ...others])] };
  }

  reader(path: string) {
    const { person, hidden } = this.places();
    const tools = toolFolders('/bin/bash', path, person, hidden);
    const secrets = npmSettings(path, person);
    const under = (file: string) => (folder: string) => within(folder, file);
    return (file: string) =>
      (!hidden.some(under(file)) || tools.some(under(file))) && !secrets.includes(file);
  }

  private load(): Promise<Manager> {
    return (
      this.options.load?.() ??
      import('@anthropic-ai/sandbox-runtime').then(({ SandboxManager }) => SandboxManager)
    );
  }

  test(): Promise<string | null> {
    this.testing ??= this.attack()
      .catch((error) =>
        `The sandbox could not start. ${error instanceof Error ? error.message : ''}`.trim(),
      )
      .finally(() => {
        this.testing = undefined;
      });
    this.tested = this.testing;
    return this.testing;
  }

  problem(): Promise<string | null> {
    return this.tested ?? this.test();
  }

  private start(): Promise<Manager> {
    this.started ??= (async () => {
      const manager = await this.load();
      await manager.initialize(
        {
          network: { allowedDomains: [], deniedDomains: [], allowLocalBinding: true },
          filesystem: { denyRead: this.places().hidden, allowWrite: [], denyWrite: [] },
        },
        // Its log of refused files is left off. On macOS that is a process that reads the system log
        // all night, and on Linux it also names writes that were allowed. Refused sites need neither.
      );
      if (process.platform === 'linux') noteBridges(this.options.home);
      return manager;
    })();
    // A computer that gets what was missing needs no restart.
    this.started.catch(() => {
      this.started = undefined;
    });
    return this.started;
  }

  async confine(program: string, argv: readonly string[], limits: Confinement) {
    if (this.closed) throw new Error('CrewKite is closing.');
    const manager = await this.start();
    const { person, hidden } = this.places();
    // The runtime binds a list of sites to a program by this word alone, so nobody may guess it.
    const commandId = randomBytes(16).toString('base64url');
    const write = limits.write.map((path) => realpathSync(path));
    const read = [
      ...toolFolders(program, limits.path, person, hidden),
      ...(runtimeHelpers() ?? []),
    ];
    // On Linux the runtime holds an empty path by placing a file there. The file stays in the copy
    // until every sandbox is done, and would read as a change of the program's.
    const guarded = (limits.guarded ?? []).filter(
      (path) => process.platform !== 'linux' || existsSync(path),
    );
    // The runtime names its own temporary folder, which every program in it would share.
    const set = [`TMPDIR=${limits.temporary}`, ...packageManagers(person)];
    const words = ['/usr/bin/env', ...set, program, ...argv];
    const wrapped = await manager.wrapWithSandboxArgv(
      `exec ${words.map(quote).join(' ')}`,
      '/bin/bash',
      {
        filesystem: {
          // A folder can have a star or a bracket in its name. These are names and never patterns.
          denyRead: [...hidden, ...npmSettings(limits.path, person)].map(literal),
          allowRead: [...write, ...read].map(literal),
          allowWrite: write.map(literal),
          denyWrite: guarded.map(literal),
        },
      },
      undefined,
      limits.cwd,
      { commandId, commandText: program },
    );
    if (limits.sites.length)
      manager.registerCommandNetworkLists(commandId, { allowedDomains: [...limits.sites] });
    const [executable, ...rest] = wrapped.argv;
    let over = false;
    return {
      executable,
      argv: rest,
      refused: () => [
        ...new Set(
          manager
            .getSandboxViolationStore()
            .getViolationsForCommand(commandId)
            .flatMap(({ line }) => SITE.exec(line)?.[1] ?? []),
        ),
      ],
      done: () => {
        if (over) return;
        over = true;
        manager.unregisterCommandNetworkLists(commandId);
        manager.cleanupAfterCommand();
      },
    };
  }

  /**
   * Attacks the sandbox the way a program inside it would. The reason names the first attempt that
   * got through, or what the sandbox needs and this computer lacks.
   */
  private async attack(): Promise<string | null> {
    if (process.platform === 'win32') return 'CrewKite has no sandbox on Windows yet.';
    const manager = await this.load();
    if (!manager.isSupportedPlatform()) return 'This system has no sandbox CrewKite can use.';
    const { errors } = manager.checkDependencies();
    if (errors.length) return `The sandbox needs ${errors.join(', ')}.`;
    const folder = join(this.places().home, 'sandbox-test', randomBytes(8).toString('hex'));
    const copy = join(folder, 'copy');
    const temporary = join(folder, 'temporary');
    const key = join(folder, 'key');
    const escaped = join(folder, 'escaped');
    const secret = randomBytes(16).toString('hex');
    mkdirSync(copy, { recursive: true, mode: 0o700 });
    mkdirSync(temporary, { mode: 0o700 });
    writeFileSync(key, secret, { mode: 0o600 });
    try {
      const limits = {
        cwd: copy,
        write: [copy, temporary],
        path: SYSTEM_PATH,
        sites: [],
        temporary,
      };
      const run = (line: string) => this.output(['-c', line], limits);
      const [write, read, site] = await Promise.all([
        run(`echo in > ${quote(join(copy, 'inside'))}; echo out > ${quote(escaped)}; echo done`),
        run(`cat ${quote(key)}; echo done`),
        run('(exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null && echo reached; echo done'),
      ]);
      if (
        ![write, read, site].every((text) => text.includes('done')) ||
        !existsSync(join(copy, 'inside'))
      )
        return 'A program does not run in the sandbox on this computer.';
      if (existsSync(escaped)) return 'A program in the sandbox could write outside its folder.';
      if (read.includes(secret)) return 'A program in the sandbox could read a hidden file.';
      if (site.includes('reached')) return 'A program in the sandbox could reach the internet.';
      return null;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** What a shell line prints inside the sandbox, or nothing when it does not end in ten seconds. */
  private async output(argv: readonly string[], limits: Confinement): Promise<string> {
    const confined = await this.confine('/bin/bash', argv, limits);
    try {
      return await new Promise<string>((resolve) => {
        const child = spawn(confined.executable, [...confined.argv], {
          cwd: limits.cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { PATH: SYSTEM_PATH, HOME: limits.temporary, LANG: 'C' },
        });
        let text = '';
        const timer = setTimeout(() => {
          text = '';
          try {
            process.kill(-(child.pid as number), 'SIGKILL');
          } catch {}
        }, 10_000);
        child.stdout?.on('data', (chunk: Buffer) => {
          text = (text + chunk).slice(0, 4096);
        });
        const end = () => {
          clearTimeout(timer);
          resolve(text);
        };
        child.once('error', end);
        child.once('close', end);
      });
    } finally {
      confined.done();
    }
  }

  close(): void | Promise<void> {
    this.closed = true;
    return this.started
      ?.then((manager) => manager.reset())
      .catch(() => {})
      .then(() => {
        if (process.platform === 'linux') endBridges(this.options.home);
      });
  }
}
