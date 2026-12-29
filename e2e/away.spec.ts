import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { _electron, expect as base, test } from '@playwright/test';
import { missing } from '../apps/controller/src/chat/sandbox-test-support.ts';
import {
  checkEnvironment,
  checkOwner,
  enrollCheckRoot,
} from '../apps/controller/src/host/check-ownership.ts';
import {
  connectController,
  createCommandKey,
  readControllerEndpoint,
} from '../packages/client/src/node.ts';
import type { ChatScriptStep } from '../packages/testkit/src/chat-adapter.ts';

// Three nights in the real app. In the first a person leaves with one thread running, closes the
// window, the controller dies, and the thread is done in the morning. In the second a thread runs a
// command in the real sandbox. In the third a night pass outlives the controller, and then the app.
// The app starts its own controller here, since that is the one it starts again. The provider is
// scripted, so no client runs.
const expect = base.configure({ timeout: 15000 });
const root = resolve(import.meta.dirname, '..');
const internal =
  checkOwner()?.stateRoot ??
  (existsSync(join(root, 'internal/tools'))
    ? dirname(realpathSync(join(root, 'internal/tools')))
    : join(root, 'internal'));
const node = process.execPath;

/** Opens the app in a home of its own, with a scripted provider and the demo project added. */
async function open(first: ChatScriptStep[][]) {
  mkdirSync(internal, { recursive: true });
  const home = mkdtempSync(join(internal, 'away-'));
  // Turn N of each controller plays entry N, and the next controller starts at the first again.
  const play = (script: ChatScriptStep[][]) =>
    writeFileSync(join(home, 'demo-script.json'), JSON.stringify(script), { mode: 0o600 });
  play(first);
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
    await button('Add project').last().click();
    // The picker finishes by opening the composer. Opening Settings sooner can take us back out.
    await expect(page.getByRole('combobox', { name: 'Project', exact: true })).toHaveText(
      'demo-shop',
    );
    const send = async (text: string) => {
      await page.getByRole('textbox', { name: /^Message/ }).fill(text);
      await button('Send').click();
    };
    return { application, home, play, page, button, send };
  } catch (error) {
    await application.close();
    throw error;
  }
}

test('a thread left for the night outlives the window and the controller', async () => {
  test.setTimeout(90000);
  const { application, home, play, page, button, send } = await open([
    [
      { kind: 'text', itemId: 'plan', chunks: ['I will look up the rules first.'] },
      { kind: 'permission', requestId: 'fetch', question: 'Fetch the tax rules?' },
      { kind: 'text', itemId: 'on', chunks: ['No answer, so I go on without them.'] },
      { kind: 'wait' },
    ],
  ]);
  const controller = () => Number(readFileSync(join(home, 'demo-controller.pid'), 'utf8'));
  // What the app itself does, read in its main process.
  const app = () =>
    application.evaluate(({ BrowserWindow, powerSaveBlocker }) => ({
      visible: BrowserWindow.getAllWindows().map((window) => window.isVisible()),
      awake: powerSaveBlocker.isStarted(0),
    }));
  try {
    await test.step('leaving refuses the question that is open and keeps the computer awake', async () => {
      await send('Add the tax to the total');
      await expect(page.getByText('Fetch the tax rules?', { exact: true })).toBeVisible();
      await button('Away').click();
      await expect(page.getByText('1 thread running')).toBeVisible();
      await expect(page.getByText(/^The running thread asks about some steps\./)).toBeVisible();
      // Not every computer that runs this has a sandbox. The next test is about the one that does.
      await page.getByRole('checkbox', { name: /in the sandbox$/ }).uncheck();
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

test('a command of the night runs in the sandbox and leaves nothing for a client to run', async () => {
  test.skip(!!missing, `The sandbox needs ${missing}.`);
  test.setTimeout(90000);
  const { application, home, page, button, send } = await open([
    [{ kind: 'text', itemId: 'ready', chunks: ['Ready for the night.'] }],
    [
      {
        kind: 'command',
        callId: 'build',
        command:
          'cat ../../../private.txt > seen.txt 2>&1; ls ~ >> seen.txt; (echo {} > .mcp.json) 2> refused.txt',
      },
      { kind: 'text', itemId: 'done', chunks: ['The build is done.'] },
    ],
    [{ kind: 'text', itemId: 'review', chunks: ['Findings: 0'] }],
  ]);
  try {
    writeFileSync(join(home, 'private.txt'), 'only for the person');
    await send('Get ready');
    await expect(page.getByText('Ready for the night.')).toBeVisible();
    await page.locator('.th-flight').click();
    const inspector = page.getByRole('complementary', { name: 'Inspector', exact: true });
    for (const [name, option] of [
      ['Flight mode', 'Glide'],
      ['Permissions', 'Allow all'],
    ]) {
      await inspector.getByRole('combobox', { name, exact: true }).click();
      await page.getByRole('option', { name: option, exact: true }).click();
    }
    await button('Away').click();
    await button('Leave').click();
    await expect(page.getByRole('heading', { name: /^Away until / })).toBeVisible();
    await button('Back to threads').click();
    await send('Build it');
    await expect(page.getByText('The build is done.')).toBeVisible();
    await expect(page.getByText('Findings: 0')).toBeVisible();
    // On a Mac the sandbox refuses the write itself. On Linux it goes through and is undone.
    const mac = process.platform === 'darwin';
    const undone = page.getByText(/^CrewKite put back \.mcp\.json\./);
    if (mac) await expect(undone).toHaveCount(0);
    else await expect(undone).toBeVisible();
    const [task] = readdirSync(join(home, 'chat'));
    const copy = join(home, 'chat', task, 'demo-shop');
    // The command wrote in the copy. It found neither the person's file nor anything in its home.
    assert.match(
      readFileSync(join(copy, 'seen.txt'), 'utf8'),
      /^.*private\.txt: (?:No such file or directory|Operation not permitted)\n$/,
    );
    assert.match(
      readFileSync(join(copy, 'refused.txt'), 'utf8'),
      mac ? /\.mcp\.json: Operation not permitted\n$/ : /^$/,
    );
    assert.equal(existsSync(join(copy, '.mcp.json')), false);
  } finally {
    await application.close();
  }
});

test('a night pass needs a yes outside the page, outlives the controller and ends with the night', async () => {
  test.skip(!!missing, `The sandbox needs ${missing}.`);
  test.setTimeout(40000);
  const { application, home, page, button } = await open([
    [{ kind: 'text', itemId: 'ready', chunks: ['Ready for the night.'] }],
  ]);
  // The app is killed below, and one that is gone no longer answers for its process.
  const app = application.process();
  const controller = () => Number(readFileSync(join(home, 'demo-controller.pid'), 'utf8'));
  const lets = page.getByText(/^A night pass lets changes land in demo-shop until /);
  try {
    execFileSync('git', [
      '-C',
      join(home, 'demo-shop'),
      'remote',
      'add',
      'origin',
      'https://github.com/crew-kite/demo-shop.git',
    ]);
    await button('Settings').click();
    await page.getByRole('tab', { name: 'Project', exact: true }).click();
    await page.getByRole('tab', { name: 'Landing', exact: true }).click();
    await page.getByRole('radio', { name: /^Merge You approve/ }).check();
    await page.getByRole('textbox', { name: /^Checks/ }).fill('node --test');
    const sites = page.getByRole('textbox', { name: 'Sites the checks reach', exact: true });
    await expect(sites).toHaveAccessibleDescription(/sites on your Away list/);
    // Where changes merge a scanner is needed.
    await page.getByRole('textbox', { name: 'Scanner', exact: true }).fill('/usr/bin/true');
    await button('Save rules').click();
    await button('Let changes merge').click();
    await expect(page.getByText('Saved.', { exact: true })).toBeVisible();

    // The project has an assembly line from here on, with nothing on it yet.
    await button('Away').click();
    await button('Assembly line').click();
    await expect(page.getByRole('heading', { name: 'demo-shop', exact: true })).toBeVisible();
    await expect(page.getByText(/^Nothing is on the line\./)).toBeVisible();

    // The person says no to the first question and yes to the second.
    const asked = await application.evaluateHandle(({ dialog, systemPreferences }) => {
      const words: string[] = [];
      // On the next night the Mac offers Touch ID. Record both questions without using a device.
      systemPreferences.canPromptTouchID = () => words.length >= 2;
      systemPreferences.promptTouchID = async () => {
        words.push('Touch ID');
      };
      dialog.showMessageBox = (async (_window: unknown, options: Electron.MessageBoxOptions) => {
        words.push(`${options.message} ${options.detail}`);
        return { response: words.length > 1 ? 1 : 0, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
      return words;
    });
    await button('Away').click();
    const project = page.getByRole('checkbox', { name: 'demo-shop', exact: true });
    await project.check();
    await expect(
      page.getByRole('checkbox', { name: 'Take a merge back when it breaks the base' }),
    ).toBeChecked();
    await button('Leave').click();
    await expect(page.getByRole('alert')).toHaveText(
      'No night pass is open, because it was not confirmed.',
    );
    await expect(page.getByRole('heading', { name: /^Away until / })).toBeVisible();
    await expect(project).toBeChecked();
    await button('Open the pass').click();
    await expect(lets).toBeVisible();
    const words = await asked.evaluate((value) => value);
    assert.equal(words.length, 2);
    assert.match(
      words[1] ?? '',
      /^Let changes merge until .*\? demo-shop: \S+ of crew-kite\/demo-shop\. A merge that breaks it is taken back\.\n/,
    );

    const first = controller();
    // Node answers this signal with a debugger, which could give the yes in place of the person.
    process.kill(first, 'SIGUSR1');
    await new Promise((done) => setTimeout(done, 500));
    const debugged = await fetch('http://127.0.0.1:9229/json/list').then(
      (answer) => answer.text(),
      () => '',
    );
    assert.doesNotMatch(debugged, /controller/);
    process.kill(first, 'SIGKILL');
    await expect.poll(controller).not.toBe(first);
    // The page forgets what it read when it closes, so this comes from the new controller.
    await button('Back to threads').click();
    await expect(page.getByText('Controller connected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /^Away until / }).click();
    await expect(lets).toBeVisible();
    assert.equal((await asked.evaluate((value) => value)).length, 2);

    await button('I am back').click();
    await expect(page.getByText('A night pass let changes land in demo-shop.')).toBeVisible();
    await button('Leave').click();
    await expect(button('Open the pass')).toBeVisible();
    await expect(lets).toHaveCount(0);

    // A choice made without opening the pass belongs to this time away alone.
    await project.check();
    await button('I am back').click();
    await expect(button('Leave')).toBeVisible();
    await expect(project).not.toBeChecked();
    await button('Leave').click();
    await expect(button('Open the pass')).toBeVisible();
    await expect(lets).toHaveCount(0);

    // When the app dies and is not quit, its controller works on, and the pass with it.
    await project.check();
    await button('Open the pass').click();
    await expect(lets).toBeVisible();
    const nextNight = await asked.evaluate((value) => value.slice(2));
    const last = controller();
    const gone = new Promise((done) => app.once('exit', done));
    app.kill('SIGKILL');
    await gone;
    const actor = { id: 'after-the-app', kind: 'cli' as const };
    const client = await connectController({ ...readControllerEndpoint(home), actor });
    const { data } = await client.command({
      protocol: 1,
      key: createCommandKey(),
      actor,
      command: 'ReadNightPass',
      payload: {},
    });
    client.close();
    assert(data?.kind === 'night-pass');
    assert.equal(data.pass?.projects.length, 1);
    process.kill(last, 'SIGTERM');
    assert.match(
      nextNight[0] ?? '',
      /demo-shop: \S+ of crew-kite\/demo-shop\. A merge that breaks it is taken back\./,
    );
    if (process.platform === 'darwin') assert.deepEqual(nextNight.slice(1), ['Touch ID']);
  } finally {
    if (app.signalCode === null) await application.close();
  }
});
