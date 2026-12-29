import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import type { LandingGate, LandingHook } from '@crewkite/contracts';
import { redact } from '../chat/redact.ts';
import { copyScratch } from '../chat/scratch-copy.ts';
import { createOwnedProjectCommandRunner } from '../commands/owned-runner.ts';
import type { OwnedProjectCommandExecution } from '../commands/project-command.ts';
import { executablePin } from '../commands/task-operations.ts';
import { collectBounded } from '../github/read.ts';
import { blobToFile, type PlannedFile, readPlannedBlobs, scratchPlan } from '../host/source.ts';
import { clean } from './gate.ts';

// The person's own programs at a landing's gates (Proposed ADR 0097). A hook can stop a push, a
// merge or a deploy. Its yes adds nothing to what the rules already let through, so a hook that is
// missing, slow or changed stops the landing as well. The project's scanner runs the same way and
// also gets the files of the change (Proposed ADR 0108).

/** How long a hook has to answer. */
const HOOK_MS = 2 * 60_000;
/** How long the scanner has. It reads every file of the project. */
const SCAN_MS = 10 * 60_000;
const OUTPUT_BYTES = 64 * 1024;
/** What a hook gets of the controller's environment. No token of CrewKite or GitHub is in it. */
const NAMES = ['HOME', 'LANG', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR', 'TZ', 'USER'];
/** A packaged app starts with a short PATH, so the Homebrew folders are searched as well. */
const searchPath = () =>
  [
    ...new Set([
      ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ]),
  ].join(delimiter);

const inside = (folder: string, path: string) => {
  const from = relative(folder, path);
  return from === '' || (!from.startsWith('..') && !isAbsolute(from));
};

/**
 * The program a rule names, bound to the bytes it has now. A model can write in the project, its
 * copies and CrewKite's folder, so a hook lies outside of them all.
 */
export function pinHook(
  path: string,
  folders: readonly string[],
): { hook: LandingHook } | { problem: string } {
  let pin: ReturnType<typeof executablePin>;
  try {
    pin = executablePin(path);
  } catch {
    return { problem: 'This is no program CrewKite can start. Give its full path.' };
  }
  const real = (folder: string) => {
    try {
      return realpathSync(folder);
    } catch {
      return folder;
    }
  };
  if (folders.some((folder) => inside(real(folder), pin.path)))
    return {
      problem:
        'It lies in a project or in a folder of CrewKite, where a model can change it. Move it somewhere else.',
    };
  if (statSync(pin.path).mode & 0o022)
    return {
      problem: 'Other accounts on this computer can change it. Take that right away first.',
    };
  return { hook: { path: pin.path, sha256: pin.sha256 } };
}

/** What a program came to. `answered` is false when it said neither yes nor no. */
type Said = { stop: string | null; answered: boolean };

/** The name of a program in a sentence, and the end of the one about a file that changed. */
type Words = { its: string; changed: string };

/** Runs the hooks of one controller. */
export class LandingHooks {
  private readonly folder: string;
  private readonly running = new Set<OwnedProjectCommandExecution>();
  private closed = false;

  constructor(home: string) {
    this.folder = join(home, 'landing-hooks');
    // What a controller that was killed left behind.
    rmSync(this.folder, { recursive: true, force: true });
  }

  close() {
    this.closed = true;
    for (const execution of this.running) execution.stop();
  }

  /**
   * Null when the hook lets it go on, or why it does not. `its` names the hook, `changed` ends the
   * sentence about a file that is another one now, and `question` is what the hook can read.
   */
  async ask(
    gate: LandingGate,
    hook: LandingHook,
    words: Words,
    question: object,
  ): Promise<string | null> {
    const { stop } = await this.run(hook, words, { gate, ...question }, HOOK_MS);
    return stop;
  }

  /**
   * Asks the scanner about one commit. It gets a folder of its own with the files as Git holds
   * them, with no filter of Git in between. A project whose files cannot all be written there is
   * not scanned at all, since a yes about some of them would read as a yes about the change.
   */
  async scan(scanner: LandingHook, root: string, commit: string, question: object): Promise<Said> {
    const folder = join(this.folder, `scan-${randomUUID()}`);
    try {
      const { files, links, skipped, kept } = scratchPlan(root, commit);
      if (links.length || skipped.length || kept.length)
        return {
          stop: 'The scanner did not run. The project holds links, submodules or names that cannot be copied exactly.',
          answered: false,
        };
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      copyScratch(folder, files, [], {
        read: (chunk) => readPlannedBlobs(root, chunk as PlannedFile[]),
        stream: (file, target) => blobToFile(root, (file as PlannedFile).oid, target),
        name: 'the change',
      });
      const words = {
        its: 'The scanner',
        changed: `is not the file you saved these rules with. Look at ${scanner.path}, then save the rules again.`,
      };
      return await this.run(scanner, words, { gate: 'scan', folder, ...question }, SCAN_MS);
    } catch {
      return {
        stop: 'The scanner did not run. The files of the change could not be written for it.',
        answered: false,
      };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  private async run(
    hook: LandingHook,
    { its, changed }: Words,
    question: object,
    ms: number,
  ): Promise<Said> {
    // What a scanner prints can hold the very key it found, so none of it is kept.
    const scans = ms === SCAN_MS;
    const none = (stop: string): Said => ({ stop, answered: false });
    if (this.closed) return none('CrewKite is closing.');
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const file = join(this.folder, `${randomUUID()}.json`);
    writeFileSync(file, `${JSON.stringify({ version: 1, ...question }, null, 2)}\n`, {
      mode: 0o600,
    });
    let execution: OwnedProjectCommandExecution | undefined;
    try {
      let now: ReturnType<typeof executablePin> | null = null;
      try {
        now = executablePin(hook.path);
      } catch {
        // It is gone, or it runs no more.
      }
      if (!now || now.path !== hook.path || now.sha256 !== hook.sha256)
        return none(`${its} ${changed}`);
      const environment = Object.fromEntries(
        NAMES.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
      );
      execution = createOwnedProjectCommandRunner({ deadlineMs: ms }).launch(
        {
          operationId: `hook-${randomUUID()}`,
          executable: now.path,
          executableIdentity: 'verified-prelaunch-sha256',
          executableSha256: now.sha256,
          argv: [file],
          cwd: dirname(now.path),
          environment: { HOME: homedir(), ...environment, PATH: searchPath(), NO_COLOR: '1' },
          shell: false,
        },
        { intent: () => {}, owned: () => {}, quiescent: () => {} },
      );
      this.running.add(execution);
      const [stdout, stderr, terminal] = await Promise.allSettled([
        collectBounded(execution.stdout, OUTPUT_BYTES),
        collectBounded(execution.stderr, OUTPUT_BYTES),
        execution.terminal,
      ]);
      if (terminal.status === 'rejected') return none(`${its} did not end as it should.`);
      const { reason, code } = terminal.value;
      if (reason === 'deadline') return none(`${its} gave no answer in ${ms / 60_000} minutes.`);
      if (reason !== 'exit' || code === null) return none(`${its} did not end as it should.`);
      if (code === 0) return { stop: null, answered: true };
      const said = [stderr, stdout].flatMap((read) =>
        read.status === 'fulfilled' ? lastLine(read.value.bytes.toString('utf8')) : [],
      );
      return {
        stop: scans
          ? `The scanner did not pass this change. Its exit status was ${code}. Run ${hook.path} yourself to see what it found.`
          : `${its} stopped it${said.length ? `: ${said[0]}` : ` with the exit status ${code}.`}`,
        answered: true,
      };
    } catch {
      return none(`${its} could not start. Look at ${hook.path}.`);
    } finally {
      if (execution) this.running.delete(execution);
      rmSync(file, { force: true });
    }
  }
}

const lastLine = (text: string): string[] =>
  redact(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-1)
    .map((line) => clean(line, 160));
