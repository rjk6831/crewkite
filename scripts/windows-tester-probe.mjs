import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { windowsInstallerName } from './package-windows.mjs';

// Installs the test build beside the real provider clients on a disposable Windows machine and
// asks it to find both, read their versions and open a sign-in. Nobody signs in, so no model runs.
assert.equal(process.platform, 'win32');
assert.equal(process.env.CI, 'true', 'This check installs CrewKite, so it runs in CI only.');
const { values } = parseArgs({ options: { directory: { type: 'string' } } });
const setup = join(realpathSync(resolve(values.directory)), windowsInstallerName);
assert.equal(spawnSync(setup, ['/S'], { timeout: 300_000 }).status, 0);
const runtime = join(process.env.LOCALAPPDATA, 'Programs/CrewKite/resources/app/runtime');
const main = pathToFileURL(join(runtime, 'apps/controller/src/main.ts')).href;
const state = mkdtempSync(join(tmpdir(), 'crewkite-tester-'));

const probe = `
const { startController } = await import(${JSON.stringify(main)});
const { controller, close } = await startController({ home: process.env.CREWKITE_HOME });
let count = 0;
const run = (command, payload) =>
  controller.execute(
    { protocol: 1, actor: { id: 'local-owner', kind: 'desktop' }, key: 'cmd_' + String(++count).padStart(26, '0'), command, expectedRevision: 0, payload },
    'local-owner',
  );
const report = { clients: {}, signIn: null, anthropic: null };
for (const family of ['openai', 'anthropic'])
  report.clients[family] = controller.chatClientFor(family).status;
report.start = await run('SignInOpenAi', { consent: 'explicit' });
for (let wait = 0; wait < 120; wait++) {
  const { state, url } = controller.providerConnections().openAiSignIn;
  report.signIn = { state, page: url && new URL(url).origin };
  if (url || state === 'failed') break;
  await new Promise((done) => setTimeout(done, 500));
}
report.anthropic = await run('CheckNativeConnection', { family: 'anthropic', consent: 'explicit' });
report.project = await run('RegisterProject', { path: process.env.TESTER_PROJECT });
report.end = await run('SignOutOpenAi', {});
console.log('REPORT ' + JSON.stringify(report));
await close();
process.exit(0);`;

// The path a new window gets after the clients were installed.
const saved = (scope) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `[Environment]::GetEnvironmentVariable('Path', '${scope}')`],
    { encoding: 'utf8' },
  ).stdout.trim();
const environment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('CREWKITE_') && !/^(?:path|home)$/i.test(name),
  ),
);
const result = spawnSync(join(runtime, 'bin/node.exe'), ['--input-type=module', '--eval', probe], {
  cwd: runtime,
  encoding: 'utf8',
  timeout: 240_000,
  env: {
    ...environment,
    PATH: `${saved('Machine')};${saved('User')}`,
    HOME: homedir(),
    TESTER_PROJECT: join(homedir(), 'CrewKite Test'),
    CREWKITE_HOME: join(state, 'home'),
  },
});
console.log(result.stdout, result.stderr);
const line = result.stdout.split(/\r?\n/).find((text) => text.startsWith('REPORT '));
assert(line, 'The installed controller gave no report.');
const report = JSON.parse(line.slice(7));
for (const family of ['openai', 'anthropic']) assert(report.clients[family].version, family);
assert.equal(report.project.outcome, 'applied');
assert.equal(report.signIn.state, 'waiting');
assert(report.signIn.page?.startsWith('https://'));
console.log('The test build found both clients and opened a sign-in.');
