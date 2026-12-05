import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(process.argv[2] ?? '');
if (process.argv.length !== 3 || existsSync(workspace)) {
  console.error('Usage: node prepare.mjs /path/to/new/trial-directory');
  process.exit(2);
}
const read = (path) => readFileSync(join(source, path), 'utf8');
const [commit, ...paths] = read('source.txt').trim().split('\n');
const checkout = join(workspace, 'checkout');
mkdirSync(checkout, { recursive: true });
const files = paths.map((path) => [
  path,
  execFileSync('git', ['show', `${commit}:${path}`], { cwd: source, encoding: 'utf8' }),
]);
files.push(['local-proof-smoke.mjs', read('smoke-source.txt')]);
for (const [path, data] of files) {
  const target = join(checkout, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data, { flag: 'wx' });
}
const git = (...args) => execFileSync('git', args, { cwd: checkout });
git('init', '-q');
git('add', '.');
git(
  'commit',
  '-q',
  '-s',
  '-m',
  'test(fixture): establish the bench source snapshot',
  '-m',
  'Every arm starts with the same original files and a syntax check for incremental edits.',
);
const context = files.map(([path, data]) => `File: ${path}\n${data}`).join('\n');
writeFileSync(
  join(workspace, 'prompt.txt'),
  `${read('task.md')}\n${read('../chat-format.txt')}\n${context}`,
  { flag: 'wx' },
);
