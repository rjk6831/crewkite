import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { withGitCeiling } from '../host/git-ceiling.ts';
import type { Sandbox } from '../host/sandbox.ts';
import { readableOutput } from './redact.ts';
import { runShell, type ShellCommand } from './shell-command.ts';

// While the person is away, CrewKite can run commands for Local, Claude and Gemini in its
// sandbox. A command sees the copy, two folders of its own and the tools. The client keeps its
// sign-in outside (Proposed ADR 0091).

type Answer = Readonly<{ ok: boolean; text: string }>;
/** Runs one command and says what the model reads. `keep` is for a model with less room. */
export type SandboxedCommand = (
  command: string,
  keep?: ShellCommand['keep'],
  signal?: AbortSignal,
) => Promise<Answer>;

export const SANDBOX_COMMAND_SECONDS = 9 * 60;
const KEEP = { characters: 24 * 1024, lines: 400 };

/** The home and the temporary folder a turn's commands get, in the folder of that turn. */
export const ownFolders = (folder: string) =>
  [join(folder, 'home'), join(folder, 'temporary')] as const;

export const TURN_OVER: Answer = { ok: false, text: 'This turn is over, so nothing ran.' };

export async function runSandboxed(
  command: string,
  options: Readonly<{
    sandbox: Sandbox;
    sites: readonly string[];
    copy: string;
    /** Paths in the copy the command may not write. */
    guarded: readonly string[];
    /** A folder of the turn's own. Its home and temporary folders last from one command to the next. */
    folder: string;
    signal: AbortSignal;
    onGroup: (group: number) => void;
    /** The sites the command asked for and did not get. */
    onRefused: (sites: readonly string[]) => void;
    keep?: ShellCommand['keep'];
  }>,
): Promise<Answer> {
  const { sandbox, sites } = options;
  // A test that failed on a busy computer gets one more try.
  const problem = (await sandbox.problem()) && (await sandbox.test());
  if (problem)
    return {
      ok: false,
      text: `The command did not run. The sandbox does not hold here. ${problem}`,
    };
  const [home, temporary] = ownFolders(options.folder);
  for (const folder of [home, temporary]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const cwd = realpathSync(options.copy);
  const path = process.env.PATH ?? '';
  const confined = await sandbox.confine('/bin/bash', ['-c', command], {
    cwd,
    write: [cwd, home, temporary],
    guarded: options.guarded,
    path,
    sites,
    temporary: realpathSync(temporary),
  });
  try {
    if (options.signal.aborted) return TURN_OVER;
    const { ok, ended, tail } = await runShell({
      executable: confined.executable,
      argv: confined.argv,
      cwd,
      environment: withGitCeiling(
        {
          CI: '1',
          LANG: 'C',
          NO_COLOR: '1',
          HOME: realpathSync(home),
          TMPDIR: realpathSync(temporary),
          PATH: path,
        },
        cwd,
      ),
      seconds: SANDBOX_COMMAND_SECONDS,
      keep: options.keep ?? KEEP,
      signal: options.signal,
      onGroup: options.onGroup,
    });
    const refused = confined.refused();
    if (refused.length) options.onRefused(refused);
    const lines = [
      ended,
      readableOutput(tail),
      refused.length ? `The sandbox kept it from ${refused.join(', ')}.` : '',
    ];
    return { ok, text: lines.filter(Boolean).join('\n') };
  } finally {
    confined.done();
  }
}
