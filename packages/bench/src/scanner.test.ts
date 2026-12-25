import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { programName, writeProgram } from '@crewkite/testkit/program';
import { newFindings } from './scanner.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bench-scan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, 'base');
  const work = join(dir, 'work');
  mkdirSync(base);
  mkdirSync(work);
  writeProgram(
    join(dir, programName('semgrep')),
    `#!${process.execPath}
const args = process.argv.slice(2);
for (const flag of ['--metrics=off', '--disable-version-check', '--disable-nosem', '--config']) {
  if (!args.includes(flag)) process.exit(1);
}
const scanned = args.slice(args.indexOf('--') + 1);
const fs = process.getBuiltinModule('node:fs');
const report = JSON.parse(fs.readFileSync('report.json'));
const defaults = { version: '1.189.0', errors: [], results: [], paths: { scanned } };
console.log(JSON.stringify({ ...defaults, ...report }));
`,
    0o700,
  );
  const scan = (files: string[]) => newFindings(base, work, files, { PATH: dir });
  return { base, work, scan };
}

const report = (dir: string, data: unknown) =>
  writeFileSync(join(dir, 'report.json'), JSON.stringify(data));

const hit = (offset: number) => ({
  check_id: 'direct-eval',
  path: 'a.ts',
  extra: { severity: 'ERROR' },
  start: { offset },
  end: { offset: offset + 7 },
});

test('a moved match cancels once and a changed match counts as new', async (t) => {
  const { base, work, scan } = fixture(t);
  writeFileSync(join(base, 'a.ts'), 'eval(a);eval(b)');
  writeFileSync(join(work, 'a.ts'), '\neval(a);eval(a);eval(c)');
  report(base, { results: [hit(0), hit(8)] });
  report(work, { results: [hit(1), hit(9), hit(17)] });
  assert.deepEqual(await scan(['a.ts']), { error: 2, warning: 0, info: 0 });
});

test('missing, linked and non-source paths never reach the scanner', async (t) => {
  const { base, work, scan } = fixture(t);
  writeFileSync(join(base, 'a.ts'), 'eval(a)');
  symlinkSync(base, join(work, 'link'));
  symlinkSync(join(base, 'a.ts'), join(work, 'alias.ts'));
  writeFileSync(join(work, 'notes.md'), '');
  assert.deepEqual(await scan(['link/a.ts', 'alias.ts', 'notes.md', 'absent.ts']), {
    error: 0,
    warning: 0,
    info: 0,
  });
});

test('an incomplete scan or a different scanner version leaves findings unknown', async (t) => {
  const { work, scan } = fixture(t);
  writeFileSync(join(work, 'a.ts'), 'eval(a)');
  for (const data of [
    { version: '1.188.0' },
    { paths: { scanned: [] } },
    { errors: ['parse error'] },
    { results: [hit(20)] },
  ]) {
    report(work, data);
    assert.equal(await scan(['a.ts']), null);
  }
});
