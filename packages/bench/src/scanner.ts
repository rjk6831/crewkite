import { execFile } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const config = join(import.meta.dirname, '../semgrep.yml');
const rules = new Map([
  ['direct-eval', 'error'],
  ['html-assignment', 'warning'],
  ['debugger-statement', 'info'],
] as const);
type Severity = 'error' | 'warning' | 'info';

function regular(root: string, file: string) {
  const parts = file.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Invalid scan path.');
  }
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (index === parts.length - 1) return stat.isFile();
    if (!stat.isDirectory()) return false;
  }
  return false;
}

export async function newFindings(
  base: string,
  work: string,
  files: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<Record<Severity, number> | null> {
  const counts = { error: 0, warning: 0, info: 0 };
  const prior = new Map<string, number>();
  const sources = [...new Set(files)].filter((file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file));
  try {
    const pin = readFileSync(join(import.meta.dirname, '../requirements.txt'), 'utf8').trim();
    const options = { env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 };
    for (const root of [base, work]) {
      const targets = sources.filter((file) => regular(root, file));
      if (!targets.length) continue;
      const result = await run(
        'semgrep',
        [
          'scan',
          '--metrics=off',
          '--disable-version-check',
          '--oss-only',
          '--config',
          config,
          '--no-rewrite-rule-ids',
          '--no-git-ignore',
          '--disable-nosem',
          '--strict',
          '--json',
          '--',
          ...targets,
        ],
        { ...options, cwd: root },
      );
      const report = JSON.parse(result.stdout);
      if (
        typeof report.version !== 'string' ||
        `semgrep==${report.version}` !== pin ||
        !Array.isArray(report.errors) ||
        report.errors.length ||
        !Array.isArray(report.results) ||
        !Array.isArray(report.paths.scanned)
      )
        return null;
      const scanned = new Set(report.paths.scanned);
      if (scanned.size !== targets.length || targets.some((file) => !scanned.has(file)))
        return null;
      const contents = new Map<string, Buffer>();
      for (const hit of report.results) {
        const severity = rules.get(hit.check_id);
        if (!severity || severity.toUpperCase() !== hit.extra.severity || !scanned.has(hit.path)) {
          return null;
        }
        // Semgrep can redact matched text. Byte offsets let the same match survive a line shift.
        const source = contents.get(hit.path) ?? readFileSync(join(root, hit.path));
        contents.set(hit.path, source);
        const start = hit.start.offset;
        const end = hit.end.offset;
        if (
          !Number.isInteger(start) ||
          !Number.isInteger(end) ||
          start < 0 ||
          end <= start ||
          end > source.length
        )
          return null;
        const key = JSON.stringify([hit.path, hit.check_id, source.toString('base64', start, end)]);
        const remaining = prior.get(key) ?? 0;
        if (root === base) prior.set(key, remaining + 1);
        else if (remaining) prior.set(key, remaining - 1);
        else counts[severity]++;
      }
    }
    return counts;
  } catch {
    return null;
  }
}
