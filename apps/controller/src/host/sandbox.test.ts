import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import {
  type Confinement,
  npmSettings,
  RuntimeSandbox,
  type RuntimeSandboxOptions,
  toolFolders,
} from './sandbox.ts';
import { missing } from './sandbox-test-support.ts';

const { platform } = process;

function folder(t: TestContext) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-sandbox-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const file = (path: string, text = '') => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const made = (path: string) => {
  mkdirSync(path, { recursive: true });
  return path;
};

/** A person's home, CrewKite's own inside it, and a copy of a project inside that. */
function computer(t: TestContext, options: Partial<RuntimeSandboxOptions> = {}) {
  const person = folder(t);
  const home = made(join(person, '.crewkite'));
  const copy = made(join(home, 'copy [1] *'));
  const temporary = made(join(home, 'temporary'));
  const sandbox = new RuntimeSandbox({ home, personHome: person, ...options });
  t.after(() => sandbox.close());
  const run = async (line: string, limits: Partial<Confinement> = {}) => {
    const confined = await sandbox.confine('/bin/bash', ['-c', line], {
      cwd: copy,
      write: [copy, temporary],
      path: '/usr/bin:/bin',
      sites: [],
      temporary,
      ...limits,
    });
    try {
      const child = spawn(confined.executable, [...confined.argv], {
        cwd: copy,
        env: { PATH: '/usr/bin:/bin', HOME: temporary },
      });
      let output = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk: Buffer) => {
          output += chunk;
        });
      const [code] = await once(child, 'close');
      return { code, output, refused: confined.refused() };
    } finally {
      confined.done();
    }
  };
  return { person, home, copy, temporary, sandbox, run };
}

test('the tools under a home folder can be read, and nothing that holds a sign-in', (t) => {
  const home = folder(t);
  const elsewhere = folder(t);
  for (const path of [
    '.cargo/bin/cargo',
    '.cargo/credentials.toml',
    '.local/share/uv/python/bin/python',
    '.local/share/uv/credentials/token',
    '.nvm/versions/node/v24/bin/node',
    '.nvm/versions/node/v24/etc/npmrc',
    '.ssh/id_ed25519',
    'own/tool/bin/tool',
    'own/tool/lib/part',
    'own/tool/etc/secret',
    'work/node_modules/.bin/thing',
    'work/node_modules/thing/cli.js',
  ])
    file(join(home, path));
  const path = [home, join(home, 'own/tool/bin'), elsewhere, '', join(home, 'gone')].join(
    delimiter,
  );
  const program = join(home, 'work/node_modules/thing/cli.js');
  assert.deepEqual(
    toolFolders(program, path, home).sort(),
    [
      '.cargo/bin',
      '.local/share/uv/python',
      '.nvm/versions',
      'own/tool/bin',
      'own/tool/lib',
      'work/node_modules',
    ].map((name) => join(home, name)),
  );
  assert.deepEqual(npmSettings(path, home), [join(home, '.nvm/versions/node/v24/etc/npmrc')]);
  file(join(home, 'own/tool/etc/npmrc'));
  assert.equal(npmSettings(path, home).length, 2);
});

test('the reader knows which files a program in the sandbox can see', {
  skip: platform === 'win32' && 'no sandbox on Windows',
}, (t) => {
  const on = computer(t);
  const elsewhere = folder(t);
  const python = file(join(on.person, '.pyenv/versions/3.13/bin/python'));
  const sees = on.sandbox.reader('/usr/bin:/bin');
  for (const path of [python, '/bin/bash', join(elsewhere, 'file')]) assert.ok(sees(path), path);
  for (const path of [
    on.person,
    join(on.person, '.ssh/id_ed25519'),
    join(on.home, 'state.sqlite'),
    join(on.copy, '../other/file'),
  ])
    assert.ok(!sees(path), path);
});

test('a sandbox that lets something through is named, and so is one that cannot start', async (t) => {
  const real = SandboxManager;
  const open = (change: (line: string) => string) =>
    computer(t, {
      load: async () => ({
        ...real,
        isSupportedPlatform: () => true,
        checkDependencies: () => ({ errors: [], warnings: [] }),
        initialize: async () => {},
        reset: async () => {},
        wrapWithSandboxArgv: async (line: string) => ({
          argv: ['/bin/bash', '-c', change(line)],
          env: {},
        }),
      }),
    }).sandbox;
  if (platform === 'win32') {
    assert.match((await open((line) => line).test()) ?? '', /no sandbox on Windows/);
    return;
  }
  assert.match((await open((line) => line).test()) ?? '', /could write outside its folder/);
  // Only the write is stopped.
  assert.match(
    (await open((line) =>
      line.includes('echo out') ? 'echo in > inside; echo done' : line,
    ).test()) ?? '',
    /could read a hidden file/,
  );
  assert.match((await open(() => 'exit 1').test()) ?? '', /does not run in the sandbox/);
  const { sandbox } = computer(t, {
    load: async () => ({
      ...real,
      isSupportedPlatform: () => true,
      checkDependencies: () => ({ errors: ['bubblewrap (bwrap) not installed'], warnings: [] }),
    }),
  });
  assert.equal(await sandbox.problem(), 'The sandbox needs bubblewrap (bwrap) not installed.');
  const broken = computer(t, { load: () => Promise.reject(new Error('It is gone.')) });
  assert.equal(await broken.sandbox.problem(), 'The sandbox could not start. It is gone.');
});

test('a program in the sandbox keeps to its copy, its tools and the sites it was given', {
  skip: missing,
  timeout: 60_000,
}, async (t) => {
  const on = computer(t);
  const problem = await on.sandbox.problem();
  if (problem && platform === 'linux') {
    // Host access and the launch inside the sandbox can fail independently.
    let helper = 'host execute access unavailable';
    try {
      const entry = import.meta.resolve('@anthropic-ai/sandbox-runtime');
      accessSync(new URL(`../vendor/seccomp/${process.arch}/apply-seccomp`, entry), constants.X_OK);
      helper = 'host execute access present';
    } catch {}
    t.diagnostic(`Seccomp helper in the dependency: ${helper}`);
    const launch = await on.run('true').catch(() => null);
    const output = launch?.output.toLowerCase() ?? '';
    const signs = [
      'bwrap:',
      'socat',
      'seccomp',
      'apply-seccomp: permission denied',
      'cannot execute',
      'execve',
      'mount',
      'namespace',
      'unshare',
      'uid_map',
      'gid_map',
      'operation not permitted',
      'permission denied',
      'no such file',
      'read-only file system',
    ].filter((word) => output.includes(word));
    t.diagnostic(
      `Sandbox command exit ${launch?.code ?? 'unknown'} (${signs.join(', ') || 'no match'})`,
    );
  }
  assert.equal(problem, null);
  file(join(on.person, '.ssh/id_ed25519'), 'PRIVATE');
  file(join(on.home, 'state.sqlite'), 'PRIVATE');
  file(join(on.person, '.cargo/bin/tool'), 'TOOL');
  file(join(on.person, '.cargo/credentials.toml'), 'PRIVATE');
  file(join(on.person, '.nvm/versions/node/v24/etc/npmrc'), 'PRIVATE');
  file(join(on.copy, 'source'), 'SOURCE');
  const read = await on.run(
    `cat source; cd ${on.person}; cat .cargo/bin/tool .ssh/id_ed25519 .crewkite/state.sqlite .cargo/credentials.toml .nvm/versions/node/v24/etc/npmrc`,
  );
  assert.match(read.output, /SOURCE/);
  assert.match(read.output, /TOOL/);
  assert.doesNotMatch(read.output, /PRIVATE/);

  const write = await on.run(
    `echo a > made; echo b > "$TMPDIR/made"; echo c > ${on.person}/.cargo/bin/made; echo d > ${on.home}/made; echo "$TMPDIR"`,
  );
  assert.ok(existsSync(join(on.copy, 'made')) && existsSync(join(on.temporary, 'made')));
  assert.ok(!existsSync(join(on.person, '.cargo/bin/made')) && !existsSync(join(on.home, 'made')));
  assert.match(write.output, new RegExp(`${on.temporary}\n`));
  // What a word holds is never read as shell.
  assert.equal((await on.run(`printf %s "it's \\$(id)"`)).output, "it's $(id)");
  assert.equal((await on.run('exit 7')).code, 7);

  // A path inside the copy can be guarded, the folder above it cannot be moved away, and what is
  // guarded with nothing there leaves nothing behind.
  const settings = file(join(on.copy, 'tools/client/settings.json'), '{}');
  await on.run('echo x > tools/client/settings.json; mv tools moved; echo x > tools/other', {
    guarded: [dirname(settings), join(on.copy, 'later')],
  });
  assert.equal(readFileSync(settings, 'utf8'), '{}');
  assert.ok(existsSync(join(on.copy, 'tools/other')) && !existsSync(join(on.copy, 'later')));

  // The proxy answers this without a connection, so the test needs no network.
  const site = await on.run('curl -sS -m 10 https://blocked.example.com/ || true');
  assert.deepEqual(site.refused, site.output.includes('not found') ? [] : ['blocked.example.com']);
  await on.sandbox.close();
  await assert.rejects(on.run('true'), /closing/);
});
