import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { type TestContext, test } from 'node:test';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { newDiagnostics } from './diagnostics.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bench-diagnostics-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, 'base');
  const work = join(root, 'work');
  const bin = join(base, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(work);
  const env = { PATH: dirname(process.execPath), SECRET: 'hidden' };
  const manifest = (cwd: string, scripts: Record<string, string>) =>
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts }));
  for (const tool of ['biome', 'tsc']) {
    writeProgram(
      join(bin, programName(tool)),
      `#!/usr/bin/env node
if (process.env.SECRET) process.exit(3);
const { args, code, output } = JSON.parse(require('node:fs').readFileSync('${tool}', 'utf8'));
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(args)) process.exit(3);
console.log(output);
process.exitCode = code;
`,
      0o755,
    );
  }
  return { base, work, manifest, check: () => newDiagnostics(base, work, env) };
}

test('line shifts preserve existing errors and each duplicate consumes one match', async (t) => {
  const { base, work, manifest, check } = fixture(t);
  for (const cwd of [base, work]) {
    manifest(cwd, { lint: 'biome check .', types: 'tsc --noEmit' });
    const diagnostics = (cwd === base ? [1] : [4, 5]).map((line) => ({
      severity: 'error',
      category: 'lint/style/example',
      message: 'Unexpected value',
      location: { path: `${cwd}${sep}a.ts`, start: { line } },
    }));
    const all =
      cwd === base
        ? diagnostics
        : [
            ...diagnostics,
            { severity: 'error', category: 'lint/style/example', message: 'Project issue' },
          ];
    writeFileSync(
      join(cwd, 'biome'),
      JSON.stringify({
        args: ['check', '.', '--reporter=json', '--max-diagnostics=none'],
        code: 1,
        output: JSON.stringify({
          summary: { errors: all.length, diagnosticsNotPrinted: 0 },
          diagnostics: all,
        }),
      }),
    );
    writeFileSync(
      join(cwd, 'tsc'),
      JSON.stringify({
        args: ['--noEmit', '--pretty', 'false'],
        code: 2,
        output:
          cwd === base
            ? 'a.ts(1,1): error TS123: old\nb.ts(2,1): error TS456: removed'
            : 'a.ts(9,3): error TS123: old\nb.ts(2,1): error TS456: new\nerror TS18003: No inputs were found.',
      }),
    );
  }
  assert.deepEqual(await check(), { lint: 2, types: 2 });
});

test('a missing, changed or unreadable check cannot count as a clean run', async (t) => {
  const { base, work, manifest, check } = fixture(t);
  assert.deepEqual(await check(), { lint: null, types: null });
  for (const cwd of [base, work]) {
    manifest(cwd, { typecheck: 'tsc --noEmit', lint: cwd === base ? 'biome check .' : 'true' });
    writeFileSync(
      join(cwd, 'tsc'),
      JSON.stringify({ args: ['--noEmit', '--pretty', 'false'], code: 0, output: '' }),
    );
  }
  assert.deepEqual(await check(), { lint: null, types: 0 });
  writeFileSync(
    join(work, 'tsc'),
    JSON.stringify({ args: ['--noEmit', '--pretty', 'false'], code: 1, output: 'bad config' }),
  );
  assert.deepEqual(await check(), { lint: null, types: null });
});
