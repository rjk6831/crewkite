import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(process.argv[2] ?? '');
if (process.argv.length !== 3 || existsSync(workspace)) {
  console.error('Usage: node prepare.mjs /path/to/new/trial-directory');
  process.exit(2);
}

function files(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? files(path) : [path];
    });
}

const checkout = join(workspace, 'checkout');
const original = join(source, 'fixture');
mkdirSync(checkout, { recursive: true });
const contents = files(original).map((path) => {
  const name = relative(original, path);
  const data = readFileSync(path, 'utf8');
  const target = join(checkout, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data, { flag: 'wx' });
  return `File: ${name}\n${data}`;
});
const git = (...args) => execFileSync('git', args, { cwd: checkout });
git('init', '-q');
git('add', '.');
git(
  'commit',
  '-q',
  '-s',
  '-m',
  'test(fixture): establish checkout baseline',
  '-m',
  'Start each trial with the same tracked source before applying any model output.',
);
writeFileSync(join(workspace, 'fixture-context.txt'), contents.join('\n'), { flag: 'wx' });
