import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { _electron, expect } from '@playwright/test';
import { windowsInstallerName } from './package-windows.mjs';

// Installs, opens, updates and removes the built app on a disposable Windows machine. It changes
// the account it runs in, so it refuses to run anywhere but CI. It proves nothing about provider
// clients, Smart App Control or the SmartScreen warning.
assert.equal(process.platform, 'win32');
assert.equal(process.env.CI, 'true', 'This check installs CrewKite, so it runs in CI only.');
const { values } = parseArgs({ options: { directory: { type: 'string' } } });
const packages = realpathSync(resolve(values.directory));
const output = resolve('internal/evidence/windows');
mkdirSync(output, { recursive: true });

const setup = join(packages, windowsInstallerName);
const hash = createHash('sha256').update(readFileSync(setup)).digest('hex');
assert.equal(
  readFileSync(join(packages, 'SHA256SUMS'), 'utf8'),
  `${hash}  ${windowsInstallerName}\n`,
);
const installed = join(process.env.LOCALAPPDATA, 'Programs', 'CrewKite');
const shortcut = join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/CrewKite.lnk');
const uninstallKey =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\com.rootsnolimits.crewkite';
const step = (name) => console.log(`Windows package check: ${name}`);
const install = () => spawnSync(setup, ['/S'], { timeout: 300_000 }).status;
// Every process whose program sits in the install folder.
const running = () =>
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$env:LOCALAPPDATA\\Programs\\CrewKite\\*" } | ForEach-Object { $_.CommandLine }',
    ],
    { encoding: 'utf8' },
  )
    .split(/\r?\n/)
    .filter(Boolean);
const quiet = async () => {
  for (let wait = 0; wait < 40 && running().length; wait++)
    await new Promise((done) => setTimeout(done, 500));
  assert.deepEqual(running(), []);
};

step('install');
assert.equal(existsSync(installed), false);
assert.equal(install(), 0);
for (const entry of ['CrewKite.exe', 'Uninstall.exe', 'resources/app/runtime/bin/node.exe'])
  assert(existsSync(join(installed, entry)), entry);
assert(existsSync(shortcut));
const { version } = JSON.parse(readFileSync(join(installed, 'resources/app/package.json'), 'utf8'));
const entry = execFileSync('reg', ['query', uninstallKey], { encoding: 'utf8' });
assert.match(entry, new RegExp(`DisplayVersion\\s+REG_SZ\\s+${version.replaceAll('.', '\\.')}`));

const state = mkdtempSync(join(tmpdir(), 'crewkite-installed-'));
const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('CREWKITE_')),
  ),
  CREWKITE_HOME: join(state, 'home'),
  CREWKITE_PROFILE: join(state, 'profile'),
};
step('command line');
const line = spawnSync(`"${join(installed, 'resources/bin/crewkite.cmd')}" --version`, {
  shell: true,
  encoding: 'utf8',
  env: environment,
});
assert.equal(line.status, 0, line.stderr);
assert.match(line.stdout, new RegExp(version.replaceAll('.', '\\.')));

// The app says only that its controller is offline, so a failed start is tried again in the open.
const explain = () => {
  const runtime = join(installed, 'resources/app/runtime');
  const main = pathToFileURL(join(runtime, 'apps/controller/src/main.ts')).href;
  const result = spawnSync(
    join(runtime, 'bin/node.exe'),
    [
      '--input-type=module',
      '--eval',
      `const { startController } = await import(${JSON.stringify(main)});
const controller = await startController({ home: process.env.CREWKITE_HOME });
console.log('The controller starts on its own.');
await controller.close();
process.exit(0);`,
    ],
    { cwd: runtime, env: environment, encoding: 'utf8', timeout: 60_000 },
  );
  console.error(result.stdout, result.stderr);
};

const marker = join(state, 'home/smoke-reopen');
for (const pass of ['first', 'after update']) {
  step(`open, ${pass}`);
  const application = await _electron.launch({
    executablePath: join(installed, 'CrewKite.exe'),
    args: [],
    chromiumSandbox: true,
    env: environment,
    timeout: 60_000,
  });
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole('heading', { name: 'Welcome to CrewKite' }))
      .toBeVisible({ timeout: 60_000 })
      .catch((error) => {
        explain();
        throw error;
      });
    await window.screenshot({ path: join(output, `welcome-${pass.replace(' ', '-')}.png`) });
    const programs = running();
    writeFileSync(join(output, `processes-${pass.replace(' ', '-')}.txt`), programs.join('\n'));
    assert(
      programs.some((program) => program.includes('main.ts')),
      'The controller runs.',
    );
    if (pass === 'first') {
      // Windows shows notifications only for a Start menu entry that carries the app's names.
      const link = await application.evaluate(
        ({ shell }, path) => shell.readShortcutLink(path),
        shortcut,
      );
      assert.equal(link.appUserModelId, 'com.rootsnolimits.crewkite');
      step('check for updates');
      // The replies are made here, so the check does not depend on GitHub or on what is released.
      const updates = await application.evaluate(
        async ({ BrowserWindow, Menu, app, dialog, session, shell }) => {
          const page = 'https://github.com/rjk6831/crewkite/releases/tag/';
          const network = session.fromPartition('crewkite-updates').protocol;
          const help = Menu.getApplicationMenu()?.items.find((item) => item.role === 'help');
          const item = help?.submenu?.items.find(({ label }) => label === 'Check for Updates…');
          const { showMessageBox } = dialog;
          const { openExternal } = shell;
          const press = async (tag) => {
            network.handle('https', () =>
              Response.json({ tag_name: tag, html_url: `${page}${tag}` }),
            );
            const opened = [];
            shell.openExternal = async (url) => void opened.push(url);
            try {
              const message = await new Promise((resolve, reject) => {
                setTimeout(() => reject(new Error('No update message.')), 20_000);
                dialog.showMessageBox = async (_window, options) => {
                  resolve(options.message);
                  return { response: 0, checkboxChecked: false };
                };
                item.click();
              });
              await new Promise((resolve) => setTimeout(resolve, 500));
              return { message, opened };
            } finally {
              network.unhandle('https');
              dialog.showMessageBox = showMessageBox;
              shell.openExternal = openExternal;
            }
          };
          if (!item) return null;
          return {
            visible: BrowserWindow.getAllWindows()[0].isMenuBarVisible(),
            same: await press(`v${app.getVersion()}`),
            newer: await press('v999.0.0'),
          };
        },
      );
      assert.deepEqual(updates, {
        visible: true,
        same: { message: 'CrewKite is up to date', opened: [] },
        newer: {
          message: 'CrewKite 999.0.0 is available',
          opened: ['https://github.com/rjk6831/crewkite/releases/tag/v999.0.0'],
        },
      });
      writeFileSync(marker, 'kept');
      step('update refused while open');
      assert.equal(install(), 3);
      assert(existsSync(join(installed, 'CrewKite.exe')));
    }
  } finally {
    await application.close();
  }
  await quiet();
  assert.equal(readFileSync(marker, 'utf8'), 'kept');
  if (pass === 'first') {
    step('update');
    assert.equal(install(), 0);
    assert.equal(existsSync(`${installed}.old`), false);
  }
}

step('remove');
// The uninstaller copies itself out of the folder and goes on from there, so this waits for it.
assert.equal(spawnSync(join(installed, 'Uninstall.exe'), ['/S'], { cwd: tmpdir() }).status, 0);
// Its registry key goes last.
const listed = () => spawnSync('reg', ['query', uninstallKey]).status === 0;
for (let wait = 0; wait < 60 && listed(); wait++)
  await new Promise((done) => setTimeout(done, 1000));
const left = [installed, `${installed}.old`, shortcut].filter((path) => existsSync(path));
assert.deepEqual({ listed: listed(), left }, { listed: false, left: [] });
assert.equal(readFileSync(marker, 'utf8'), 'kept');
console.log('Windows package check passed.');
