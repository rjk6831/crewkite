import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { _electron, expect as base, test } from '@playwright/test';
import {
  checkEnvironment,
  checkOwner,
  enrollCheckRoot,
} from '../apps/controller/src/host/check-ownership.ts';
import type { ChatScriptStep } from '../packages/testkit/src/chat-adapter.ts';

// A night in the real app: a person leaves with one thread running, closes the window, the
// controller dies, and the thread is done in the morning. The app starts its own controller here,
// since that is the one it starts again. The provider is scripted, so no client runs.
const expect = base.configure({ timeout: 15000 });
const root = resolve(import.meta.dirname, '..');
const internal =
  checkOwner()?.stateRoot ??
  (existsSync(join(root, 'internal/tools'))
    ? dirname(realpathSync(join(root, 'internal/tools')))
    : join(root, 'internal'));
const node = process.execPath;

test('a thread left for the night outlives the window and the controller', async () => {
  test.setTimeout(90000);
  mkdirSync(internal, { recursive: true });
  const home = mkdtempSync(join(internal, 'away-'));
  // Turn N of each controller plays entry N, and the next controller starts at the first again.
  const play = (script: ChatScriptStep[][]) =>
    writeFileSync(join(home, 'demo-script.json'), JSON.stringify(script), { mode: 0o600 });
  play([
    [
      { kind: 'text', itemId: 'plan', chunks: ['I will look up the rules first.'] },
      { kind: 'permission', requestId: 'fetch', question: 'Fetch the tax rules?' },
      { kind: 'text', itemId: 'on', chunks: ['No answer, so I go on without them.'] },
      { kind: 'wait' },
    ],
  ]);
  const electronRoot = enrollCheckRoot('electron', true);
  const application = await _electron.launch({
    executablePath:
      checkOwner()?.electronExecutable ??
      createRequire(join(root, 'apps/desktop/package.json'))('electron'),
    chromiumSandbox: true,
    args: [join(root, 'apps/desktop')],
    env: {
      ...checkEnvironment(),
      PATH: process.env.PATH ?? '',
      LANG: 'en_US.UTF-8',
      HOME: home,
      CREWKITE_HOME: home,
      CREWKITE_FIXTURE_IDENTITY: '1',
      ...electronRoot.environment,
      ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
      ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
      CREWKITE_PROFILE: join(home, 'profile'),
      CREWKITE_SOURCE_NODE: node,
      CREWKITE_SOURCE_NODE_HASH: createHash('sha256').update(readFileSync(node)).digest('hex'),
    },
    timeout: 15000,
  });
  const child = application.process();
  assert(child);
  electronRoot.acknowledge(child);
  const controller = () => Number(readFileSync(join(home, 'demo-controller.pid'), 'utf8'));
  // What the app itself does, read in its main process.
  const app = () =>
    application.evaluate(({ BrowserWindow, powerSaveBlocker }) => ({
      visible: BrowserWindow.getAllWindows().map((window) => window.isVisible()),
      awake: powerSaveBlocker.isStarted(0),
    }));
  try {
    const page = await application.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(page.getByText('Controller connected', { exact: true })).toBeVisible();
    await button('Skip').click();
    await application.evaluate(
      ({ dialog }, source) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
      },
      join(home, 'demo-shop'),
    );

    await test.step('leaving refuses the question that is open and keeps the computer awake', async () => {
      await button('Add project').last().click();
      const message = page.getByPlaceholder('Ask about this project or describe a change');
      await message.fill('Add the tax to the total');
      await button('Send').click();
      await expect(page.getByText('Fetch the tax rules?', { exact: true })).toBeVisible();
      await button('Away').click();
      await expect(page.getByText('1 thread running')).toBeVisible();
      await expect(page.getByText(/^The running thread asks about some steps\./)).toBeVisible();
      await button('Leave').click();
      await expect(page.getByRole('heading', { name: /^Away until / })).toBeVisible();
      await expect.poll(async () => (await app()).awake).toBe(true);
      await button('Back to threads').click();
      await expect(page.getByText('No answer, so I go on without them.')).toBeVisible();
      await expect(
        page.getByText(/Questions your permissions do not cover are refused/),
      ).toBeVisible();
    });

    await test.step('closing the window hides it, and Quit asks before it ends the work', async () => {
      const asked = await application.evaluateHandle(({ app, dialog }) => {
        const messages: string[] = [];
        dialog.showMessageBox = (async (options: Electron.MessageBoxOptions) => {
          messages.push(options.message);
          return { response: 0, checkboxChecked: false };
        }) as typeof dialog.showMessageBox;
        app.quit();
        return messages;
      });
      await expect
        .poll(() => asked.evaluate((messages) => messages))
        .toEqual(['CrewKite is still working.']);
      // The question brings the window back, so the window closes once it is answered.
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await expect.poll(async () => (await app()).visible).toEqual([false]);
    });

    const first = controller();
    await test.step('a controller that dies starts again and the thread goes on', async () => {
      play([[{ kind: 'text', itemId: 'done', chunks: ['The total has the tax now.'] }]]);
      process.kill(first, 'SIGKILL');
      await expect.poll(controller).not.toBe(first);
      // Nothing runs once the thread is done, so the computer may sleep again.
      await expect(page.getByText('The total has the tax now.')).toBeAttached();
    });

    await test.step('the morning shows what was refused and what went on', async () => {
      await application.evaluate(({ app }) => void app.emit('activate'));
      await expect.poll(async () => (await app()).visible).toEqual([true]);
      await button('I am back').click();
      await expect(
        page.getByText(
          'While you were away: 1 finished, 1 question refused, CrewKite started again once.',
        ),
      ).toBeVisible();
      await button('See what happened').click();
      await expect(page.getByText('Fetch the tax rules?', { exact: true })).toBeVisible();
      await expect(page.getByText('Went on', { exact: true })).toBeVisible();
      await expect.poll(async () => (await app()).awake).toBe(false);
    });
  } finally {
    await application.close();
  }
});
