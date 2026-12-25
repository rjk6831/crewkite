import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CallTrail, readsDependencies } from './dependency-read.ts';

type Frame = Parameters<CallTrail['note']>[0];

function project() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-dependency-read-')));
  const root = join(home, 'demo');
  const scratch = join(home, 'scratch');
  const modules = join(root, 'node_modules');
  mkdirSync(join(modules, '.pnpm/left@1.0.0/node_modules/left'), { recursive: true });
  mkdirSync(join(root, 'packages/core'), { recursive: true });
  mkdirSync(join(root, 'node_modules_old'));
  mkdirSync(scratch);
  writeFileSync(join(modules, '.pnpm/left@1.0.0/node_modules/left/index.js'), '');
  writeFileSync(join(root, 'packages/core/index.js'), '');
  writeFileSync(join(root, 'node_modules_old/index.js'), '');
  writeFileSync(join(root, '.env'), '');
  writeFileSync(join(scratch, 'net.mjs'), '');
  // A package manager's own link stays inside. A workspace link and a link to a secret leave.
  symlinkSync('.pnpm/left@1.0.0/node_modules/left', join(modules, 'left'));
  symlinkSync('../packages/core', join(modules, 'core'));
  symlinkSync('../.env', join(modules, 'settings'));
  return { home, root, scratch, modules };
}

const judge = (root: string, scratch: string, frames: readonly Frame[]) => {
  const call = new CallTrail();
  for (const frame of frames) call.note(frame);
  return readsDependencies(root, scratch, call);
};

test('only a plain read or search whose every path resolves inside node_modules is a dependency read', () => {
  const { home, root, scratch, modules } = project();
  const left = join(modules, 'left/index.js');
  const at = (path: string) => [{ path }];
  const read = (...paths: string[]): Frame[] => [
    { kind: 'read', locations: paths.map((path) => ({ path })) },
  ];
  const search = (rawInput: unknown): Frame[] => [{ kind: 'search', rawInput }];
  const rows: [string, Frame[], boolean][] = [
    ['a file through a package manager link', read(left), true],
    ['the folder itself', read(modules), true],
    ['a path relative to the scratch copy', read('../demo/node_modules/left/index.js'), false],
    ['a path in the input alone', [{ kind: 'read', rawInput: { AbsolutePath: left } }], true],
    ['line numbers beside it', [{ kind: 'read', rawInput: { path: left, StartLine: 3 } }], true],
    ['a workspace link', read(join(modules, 'core/index.js')), false],
    ['a link to a secret', read(join(modules, 'settings')), false],
    ['a climb out', read(`${modules}/../.env`), false],
    ['a climb that comes back', read(`${modules}/../node_modules/left/index.js`), false],
    ['a folder with a similar name', read(join(root, 'node_modules_old/index.js')), false],
    ['a project file', read(join(root, '.env')), false],
    ['one path in and one out', read(left, join(root, '.env')), false],
    ['a scratch file beside it', read(left, join(scratch, 'net.mjs')), false],
    ['a file that does not exist', read(join(modules, 'left/none.js')), false],
    ['a home path', read('~/node_modules/left/index.js'), false],
    ['an address', read('file:///demo/node_modules/left/index.js'), false],
    ['no path', [{ kind: 'read' }], false],
    ['a location nobody can read', [{ kind: 'read', locations: [{ path: left }, {}] }], false],
    [
      'an input that disagrees with the location',
      [{ kind: 'read', locations: at(left), rawInput: { path: join(root, '.env') } }],
      false,
    ],
    [
      'a second path deep in the input',
      [{ kind: 'read', locations: at(left), rawInput: { files: [{ name: join(root, '.env') }] } }],
      false,
    ],
    [
      'an earlier frame that named another path',
      [{ kind: 'read', locations: at(join(root, '.env')) }, ...read(left)],
      false,
    ],
    [
      'an earlier input that named another path',
      [{ kind: 'read', rawInput: { path: join(root, '.env') } }, ...read(left)],
      false,
    ],
    ['a call first named an edit', [{ kind: 'edit' }, ...read(left)], false],
    ['a call with no kind', [{ locations: at(left) }], false],
    ['an edit', [{ kind: 'edit', locations: at(left) }], false],
    ['a command', [{ kind: 'execute', locations: at(left) }], false],
    ['a fetch', [{ kind: 'fetch', locations: at(left) }], false],
    ['a search in a package', search({ SearchPath: modules, Query: 'total' }), true],
    ['a search with a plain glob', search({ path: modules, glob: '**/*.d.ts' }), true],
    ['a search that names its cwd', search({ cwd: scratch, path: modules, query: 'x' }), true],
    ['a search from another folder', search({ cwd: root, path: modules, query: 'x' }), false],
    ['a glob that names a folder', search({ path: modules, glob: 'core/**' }), false],
    ['a glob that climbs', search({ path: modules, glob: '../.env' }), false],
    ['a search told to follow links', search({ path: modules, followSymlinks: true }), false],
    ['a search with no folder', search({ query: 'total' }), false],
    ['a search with no input', [{ kind: 'search', locations: at(modules) }], false],
    ['prose with a slash', search({ path: modules, description: 'Find and/or read' }), true],
    [
      'more paths than the rule keeps',
      read(...Array.from({ length: 300 }, (_, i) => `${i}`), left),
      false,
    ],
  ];
  try {
    for (const [name, frames, allowed] of rows)
      assert.equal(judge(root, scratch, frames), allowed, name);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a node_modules that is a link, or is missing, is never read without asking', () => {
  const { home, root, scratch, modules } = project();
  const other = join(home, 'other');
  try {
    mkdirSync(other);
    symlinkSync(modules, join(other, 'node_modules'));
    const frames: Frame[] = [
      { kind: 'read', locations: [{ path: join(other, 'node_modules/left/index.js') }] },
    ];
    assert.equal(judge(other, scratch, frames), false);
    // Another project's packages are not this project's.
    assert.equal(
      judge(other, scratch, [{ kind: 'read', locations: [{ path: join(modules, 'left') }] }]),
      false,
    );
    assert.equal(judge(scratch, scratch, frames), false);
    // The project folder may itself be reached through a link.
    symlinkSync(root, join(home, 'alias'));
    assert.equal(
      judge(join(home, 'alias'), scratch, [
        { kind: 'read', locations: [{ path: join(home, 'alias/node_modules/left/index.js') }] },
      ]),
      true,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
