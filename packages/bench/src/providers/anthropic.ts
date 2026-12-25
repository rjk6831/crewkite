import { type ChildProcessByStdio, spawn, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { type ChatModelSelection, ChatModelSelectionSchema } from '@crewkite/contracts';
import { z } from 'zod';

export const DIRECT_SUBSCRIPTION = 'claude.ai';
export const DIRECT_CONFIGURATION = 'claude-code' as const;
export const DirectSelectionSchema = ChatModelSelectionSchema.extend({
  family: z.literal('anthropic'),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,199}$/),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
});

const count = z.number().int().nonnegative();
const ResultSchema = z.object({
  type: z.literal('result'),
  subtype: z.string(),
  is_error: z.boolean(),
  duration_ms: count,
  usage: z.object({
    input_tokens: count,
    output_tokens: count,
    cache_read_input_tokens: count.nullish(),
    cache_creation_input_tokens: count.nullish(),
  }),
  api_error: z.string().nullish(),
  errors: z.array(z.unknown()).optional(),
});

type Outcome = {
  state: 'done' | 'failed' | 'timed-out';
  failure: { kind: string; message: string } | null;
  tokensIn: number | null;
  tokensOut: number | null;
  wallMs: number;
};

const MAX_BYTES = 16 * 1024 * 1024;

/** A single headless turn on the person's existing sign-in. No retries or fallback route. */
export async function runDirectClient(options: {
  directory: string;
  selection: ChatModelSelection;
  text: string;
  timeoutMs: number;
  ceiling: string;
  executable?: string;
  signal?: AbortSignal;
}): Promise<Outcome> {
  const started = performance.now();
  const fail = (kind: string, message: string): Outcome => ({
    state: kind === 'timeout' ? 'timed-out' : 'failed',
    failure: { kind, message },
    tokensIn: null,
    tokensOut: null,
    wallMs: Math.round(performance.now() - started),
  });
  const selection = DirectSelectionSchema.safeParse(options.selection);
  const { HOME, PATH } = process.env;
  if (!selection.success || !HOME || !isAbsolute(HOME))
    return fail(
      'configuration',
      'The client needs a home, an Anthropic model and an effort level.',
    );
  const stopped = () => fail('stopped', 'The turn was stopped.');
  if (options.signal?.aborted) return stopped();

  // A prompt beginning with a dash must never become a client option. Send it on stdin.
  const args = [
    '-p',
    '--model',
    selection.data.model,
    '--effort',
    selection.data.effort,
    '--output-format',
    'json',
    '--permission-mode',
    'acceptEdits',
    '--tools',
    'Read,Glob,Grep,Edit,Write',
    '--setting-sources',
    '',
    '--settings',
    '{"disableAllHooks":true}',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--strict-mcp-config',
    '--no-session-persistence',
  ];
  // A snapshot may carry only the shared instruction file. The client has its own file name.
  try {
    const root = realpathSync(options.directory);
    const path = realpathSync(join(root, 'AGENTS.md'));
    const stat = statSync(path);
    if (path.startsWith(root + sep) && stat.isFile()) {
      if (stat.size > 65536)
        return fail('configuration', 'The project instructions exceed 64 KiB.');
      const instructions = readFileSync(path, 'utf8').trimEnd();
      if (instructions)
        args.push(
          '--append-system-prompt',
          `Project instructions from AGENTS.md:\n\n${instructions}`,
        );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      return fail('configuration', 'The project instructions could not be read.');
  }
  const missing = () => fail('client-missing', 'The Anthropic client could not start.');
  const env = {
    HOME,
    PATH: PATH?.split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin',
    LANG: 'C',
    GIT_CEILING_DIRECTORIES: options.ceiling,
    DISABLE_UPDATES: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  };
  const client = options.executable ?? 'claude';
  // The installed client can resolve an API key even when the environment supplies none.
  const status = spawnSync(client, ['auth', 'status'], {
    cwd: options.directory,
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 65536,
  });
  if (status.error) return missing();
  const unsigned = () =>
    fail('subscription-required', 'The direct run needs a subscription sign-in.');
  try {
    const account = JSON.parse(status.stdout);
    if (
      status.status !== 0 ||
      account?.authMethod !== DIRECT_SUBSCRIPTION ||
      (account.loggedIn !== undefined && account.loggedIn !== true)
    )
      return unsigned();
  } catch {
    return unsigned();
  }
  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = spawn(client, args, {
      cwd: options.directory,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
      env,
    });
  } catch {
    return missing();
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Outcome | undefined;
    // The harness exits synchronously on Ctrl+C. Its detached process group would survive it.
    const kill = () => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group may have exited between the timeout and the signal.
      }
    };
    const stop = (reason: Outcome) => {
      failure ??= reason;
      kill();
      child.stdout.destroy();
    };
    const abort = () => stop(stopped());
    const timer = setTimeout(
      () => stop(fail('timeout', 'The turn ran past its time limit.')),
      options.timeoutMs,
    );
    process.once('exit', kill);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => stop(missing()));
    child.stdin.on('error', () => stop(fail('input', 'The client closed its input early.')));
    child.stdout.on('error', () => stop(fail('protocol', 'Could not read the client result.')));
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) return stop(fail('protocol', 'The client result exceeded 16 MiB.'));
      chunks.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      process.off('exit', kill);
      options.signal?.removeEventListener('abort', abort);
      kill();
      if (failure) return resolve(failure);
      try {
        const result = ResultSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        const ok =
          code === 0 &&
          result.subtype === 'success' &&
          !result.is_error &&
          !result.api_error &&
          !result.errors?.length;
        resolve({
          state: ok ? 'done' : 'failed',
          failure: ok
            ? null
            : { kind: 'client-exit', message: 'The client failed to finish the task.' },
          tokensIn:
            result.usage.input_tokens +
            (result.usage.cache_read_input_tokens ?? 0) +
            (result.usage.cache_creation_input_tokens ?? 0),
          tokensOut: result.usage.output_tokens,
          wallMs: result.duration_ms,
        });
      } catch {
        resolve(fail('protocol', 'The client returned an invalid result.'));
      }
    });
    child.stdin.end(options.text);
  });
}
