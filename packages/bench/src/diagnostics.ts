import { spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

function scripts(root: string): Record<string, unknown> {
  const path = join(root, 'package.json');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024 * 1024) return {};
  const { scripts } = JSON.parse(readFileSync(path, 'utf8'));
  return scripts ?? {};
}

// Use the base executable in both copies. A package script can contain arbitrary shell code.
function run(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; output: string } | null>((resolve) => {
    const { PATH, HOME, TMPDIR, GIT_CEILING_DIRECTORIES } = env;
    const child = spawn(bin, args, {
      cwd,
      env: { PATH, HOME, TMPDIR, GIT_CEILING_DIRECTORIES, LANG: 'C' },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = () => {
      clearTimeout(timer);
      resolve(null);
      if (child.pid) {
        try {
          if (process.platform === 'win32') child.kill('SIGKILL');
          else process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The process group may already have exited.
        }
      }
    };
    const timer = setTimeout(stop, 60_000);
    const chunks: Buffer[] = [];
    let remaining = 4 * 1024 * 1024;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk: Buffer) => {
        remaining -= chunk.length;
        if (remaining < 0) stop();
        // Biome writes a notice about its JSON reporter on stderr.
        else if (stream === child.stdout || !args.includes('--reporter=json')) chunks.push(chunk);
      });
    }
    child.once('error', stop);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === null ? null : { code, output: Buffer.concat(chunks).toString() });
    });
  });
}

function lintErrors(output: string) {
  const { summary, diagnostics } = JSON.parse(output);
  if (summary.diagnosticsNotPrinted !== 0 || !Array.isArray(diagnostics)) return null;
  const errors: string[] = [];
  for (const { severity, category, message, location } of diagnostics) {
    if (severity === 'warning' || severity === 'info' || severity === 'hint') continue;
    if (
      severity !== 'error' ||
      typeof category !== 'string' ||
      typeof message !== 'string' ||
      (location?.path != null && typeof location.path !== 'string')
    )
      return null;
    errors.push(JSON.stringify([location?.path ?? null, category, message]));
  }
  return errors.length === summary.errors ? errors : null;
}

function typeErrors(output: string) {
  const errors: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    if (/^\s/.test(line) && errors.length) {
      errors[errors.length - 1] += `\n${line}`;
      continue;
    }
    const match = /^(?:(.+)\(\d+,\d+\): )?(error TS\d+: .+)$/.exec(line);
    if (!match) return null;
    errors.push(JSON.stringify([match[1] ?? null, match[2]]));
  }
  return errors;
}

export async function newDiagnostics(base: string, work: string, env: NodeJS.ProcessEnv) {
  async function count(kind: 'lint' | 'typecheck') {
    try {
      const before = scripts(base);
      const after = scripts(work);
      const key = kind === 'typecheck' && before.typecheck === undefined ? 'types' : kind;
      if (key === 'types' && after.typecheck !== undefined) return null;
      const script = before[key];
      if (typeof script !== 'string' || script !== after[key]) return null;
      const lint = kind === 'lint';
      const supported = lint
        ? /^biome (check|lint)( [\w.][\w./-]*)*$/
        : /^tsc --noEmit( (-p|--project) [\w.][\w./-]*)?$/;
      if (!supported.test(script) || script.includes('..')) return null;
      const [tool, ...args] = script.split(' ');
      args.push(...(lint ? ['--reporter=json', '--max-diagnostics=none'] : ['--pretty', 'false']));
      const bin = join(base, 'node_modules', '.bin', tool);
      // Equal errors can occur more than once. Consume one base occurrence per match.
      const remaining = new Map<string, number>();
      let added = 0;
      for (const [cwd, baseline] of [
        [base, true],
        [work, false],
      ] as const) {
        const result = await run(bin, args, cwd, env);
        if (!result || result.code > (lint ? 1 : 2)) return null;
        // The JSON report escapes the separator of a Windows path.
        const inside = lint ? JSON.stringify(`${cwd}${sep}`).slice(1, -1) : `${cwd}${sep}`;
        const output = result.output.replaceAll(inside, '');
        const errors = lint ? lintErrors(output) : typeErrors(output);
        if (!errors || (result.code === 0) !== (errors.length === 0)) return null;
        for (const error of errors) {
          const count = remaining.get(error) ?? 0;
          if (baseline) remaining.set(error, count + 1);
          else if (count) remaining.set(error, count - 1);
          else added++;
        }
      }
      return added;
    } catch {
      return null;
    }
  }

  return { lint: await count('lint'), types: await count('typecheck') };
}
