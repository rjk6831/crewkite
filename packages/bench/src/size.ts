import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const locks = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];

export function dependencyInput(path: string) {
  const name = basename(path);
  return name === 'package.json' || name === 'pnpm-workspace.yaml' || locks.includes(name);
}

function npmNames(text: string) {
  try {
    const packages = JSON.parse(text)?.packages;
    if (!packages || typeof packages !== 'object' || Array.isArray(packages)) return null;
    const names = new Set<string>();
    for (const path of Object.keys(packages)) {
      const entry = packages[path];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const name = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(path)?.[1];
      if (name && !entry.link) names.add(typeof entry.name === 'string' ? entry.name : name);
    }
    return names;
  } catch {
    return null;
  }
}

// A pnpm lockfile can hold separate documents for the package manager and the project.
// Only package keys count. Snapshots repeat packages for different sets of peers.
function pnpmNames(text: string) {
  const names = new Set<string>();
  let found = false;
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (!line.startsWith(' ')) {
      inside = line === 'packages:';
      found ||= inside || line === 'packages: {}';
    } else if (inside && !line.startsWith('    ')) {
      const match = /^ {2}['"]?\/?((?:@[^/]+\/)?[^@/\s]+)@[^\s]+:(?:\s|$)/.exec(line);
      if (!match) return null;
      names.add(match[1]);
    }
  }
  return found ? names : null;
}

function dependenciesAdded(base: string, work: string) {
  const present = (root: string) =>
    locks.filter((name) => lstatSync(join(root, name), { throwIfNoEntry: false }));
  const before = present(base);
  const after = present(work);
  const name = after[0];
  if (after.length !== 1 || before.some((file) => file !== name)) return null;
  const parse = name === 'pnpm-lock.yaml' ? pnpmNames : name.endsWith('.json') ? npmNames : null;
  if (!parse) return null;
  const read = (root: string) => {
    const path = join(root, name);
    return lstatSync(path).isFile() ? parse(readFileSync(path, 'utf8')) : null;
  };
  const previous = before.length ? read(base) : new Set<string>();
  const current = read(work);
  if (!previous || !current) return null;
  for (const dependency of previous) current.delete(dependency);
  return current.size;
}

export function diffSize(base: string, work: string) {
  const cwd = dirname(resolve(base));
  if (
    cwd !== dirname(resolve(work)) ||
    !lstatSync(base).isDirectory() ||
    !lstatSync(work).isDirectory()
  )
    throw new Error('Expected two sibling snapshot directories.');
  const args = [
    'diff',
    '--no-index',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--numstat',
    '-z',
    '--',
    basename(base),
    basename(work),
  ];
  const result = spawnSync('git', args, {
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1)
    throw new Error(result.stderr || 'Git diff failed.');

  let added = 0;
  let removed = 0;
  const files = new Set<string>();
  const fields = result.stdout.split('\0');
  for (let i = 0; i < fields.length - 1; i++) {
    const record = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(fields[i]);
    if (!record) throw new Error('Invalid Git numstat record.');
    const [, plus, minus, single] = record;
    if (plus !== '-') added += Number(plus);
    if (minus !== '-') removed += Number(minus);
    // With different directory prefixes Git emits two paths. One can be /dev/null.
    const oldPath = single || fields[++i];
    const newPath = single || fields[++i];
    const path = oldPath === '/dev/null' ? newPath : oldPath;
    if (!path?.startsWith(`${basename(base)}/`) && !path?.startsWith(`${basename(work)}/`))
      throw new Error('Unexpected path in Git numstat.');
    files.add(path.slice(path.indexOf('/') + 1));
  }
  return {
    added,
    removed,
    files: [...files].sort(),
    dependenciesAdded: dependenciesAdded(base, work),
  };
}
