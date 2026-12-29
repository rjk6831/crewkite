import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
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
  spawnCheckChild as spawn,
} from '../apps/controller/src/host/check-ownership.ts';
import { git } from '../apps/controller/src/host/source.ts';
import { askControllerToStop, controllerInput } from '../packages/client/src/controller-stop.ts';
import { CHAT_MESSAGE_TEXT_MAX } from '../packages/contracts/src/chat.ts';
import { GRAPH_CATALOG } from '../packages/contracts/src/graph-catalog.ts';
import type { ChatScriptStep } from '../packages/testkit/src/chat-adapter.ts';

// The controller runs the demo fixtures with a scripted chat provider, so no provider client
// starts. The first turn streams a plan, reads a file, asks before editing, edits it and reports.
// A side question and one more message follow.
const expect = base.configure({ timeout: 15000 });
const root = resolve(import.meta.dirname, '..');
const internal =
  checkOwner()?.stateRoot ??
  (existsSync(join(root, 'internal/tools'))
    ? dirname(realpathSync(join(root, 'internal/tools')))
    : join(root, 'internal'));
const node = process.execPath;
const fixtureIdentity = { name: 'CrewKite fixture', email: 'fixture@example.invalid' };
const edit = {
  path: 'net.mjs',
  content: 'export function netMinor(a, b) {\n  return Math.max(0, a - b);\n}\n',
};
const command = `node --test ${'fixtures/'.repeat(35)}net.test.mjs`;
const editTurn: ChatScriptStep[] = [
  { kind: 'text', itemId: 'plan', chunks: ['I will read net.mjs ', 'and then edit it.'] },
  { kind: 'tool', callId: 'read', toolKind: 'read', title: 'Read net.mjs' },
  { kind: 'permission', requestId: 'allow-edit', question: 'Edit net.mjs?' },
  {
    kind: 'tool',
    callId: 'edit',
    toolKind: 'edit',
    title: 'Edit net.mjs',
    write: edit,
    diff: {
      path: edit.path,
      additions: 2,
      deletions: 2,
      patch:
        "@@ -1,3 +1,3 @@\n-export function netMinor() {\n-  throw new Error('netMinor is not implemented.');\n+export function netMinor(a, b) {\n+  return Math.max(0, a - b);\n }",
    },
  },
  { kind: 'tool', callId: 'test', toolKind: 'command', title: command.slice(0, 120), command },
  { kind: 'text', itemId: 'done', chunks: ['netMinor now ', 'clamps at zero.'] },
];
// Later turns replay the last entry, so the stop step after the side question asks to edit again.
const script: ChatScriptStep[][] = [
  editTurn,
  [{ kind: 'text', itemId: 'side', chunks: ['Only orderTotal ', 'in cart.mjs calls it.'] }],
  [
    { kind: 'tool', toolKind: 'search', title: 'Search project', callId: 'find' },
    { kind: 'tool', toolKind: 'read', title: 'Read missing file', callId: 'missing', failed: true },
    { kind: 'text', itemId: 'next', chunks: ['I will check the cart.'], complete: false },
    { kind: 'tool', toolKind: 'other', title: 'list_dir', callId: 'dir' },
    ...Array.from({ length: 10 }, (_, index) => ({
      kind: 'tool' as const,
      toolKind: 'read' as const,
      title: `Read part ${index + 1}`,
      callId: `read-${index}`,
      output: `Content of part ${index + 1}`,
    })),
    { kind: 'tool', toolKind: 'search', title: 'Search cart', callId: 'search' },
    { kind: 'text', itemId: 'next', chunks: ['Added a test for a large discount.'] },
  ],
  [
    {
      kind: 'text',
      itemId: 'answer',
      chunks: ['The shop handles discounts.\n\n1. Prices\n2. Totals\n\n- Tests'],
    },
  ],
  [
    {
      kind: 'text',
      itemId: 'captain',
      chunks: [
        'One thread is quiet and has no open work.\n\n```json\n',
        JSON.stringify({
          suggestions: [
            { kind: 'message', thread: 'T1', text: 'Name the limit.', why: 'It has no name yet.' },
            {
              kind: 'start',
              project: 'P1',
              title: 'Docs',
              text: 'Write the docs.',
              why: 'Next up.',
            },
          ],
        }),
        '\n```',
      ],
    },
  ],
  [{ kind: 'text', itemId: 'named', chunks: ['The limit has a name now.'] }],
  [
    { kind: 'tool', callId: 'status', toolKind: 'command', title: 'git status' },
    { kind: 'tool', callId: 'diff', toolKind: 'command', title: 'git diff', running: true },
    ...editTurn,
  ],
];

// The test timeout bounds a controller that never reports ready.
function ready(child: ChildProcess) {
  let output = '';
  return new Promise<void>((done, fail) => {
    const read = (bytes: Buffer) => {
      output = (output + bytes.toString('utf8')).slice(-4096);
      if (output.split('\n').includes('CREWKITE_CONTROLLER_READY')) done();
    };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.once('exit', (code) => fail(new Error(`The controller exited (${code}). ${output}`)));
  });
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((done) => child.once('exit', done));
  const force = setTimeout(() => child.kill('SIGKILL'), 5000);
  askControllerToStop(child);
  await closed;
  clearTimeout(force);
}

test('a new thread streams a reply, asks before editing and lists the edited file', async () => {
  test.setTimeout(90000);
  mkdirSync(internal, { recursive: true });
  const home = mkdtempSync(join(internal, 'thread-'));
  const environment = {
    ...checkEnvironment(),
    PATH: process.env.PATH ?? '',
    LANG: 'en_US.UTF-8',
    HOME: home,
    CREWKITE_HOME: home,
    CREWKITE_FIXTURE_IDENTITY: '1',
  };
  // Windows cannot pause a process with a signal, so there the demo controller stands still for as
  // long as this file exists.
  const held = join(home, 'hold');
  const hold = async () => {
    if (process.platform !== 'win32') return void controller.kill('SIGSTOP');
    writeFileSync(held, '');
    // The demo controller looks for the file every 20 ms.
    await new Promise((done) => setTimeout(done, 200));
  };
  const release = () => {
    if (process.platform === 'win32') rmSync(held, { force: true });
    else controller.kill('SIGCONT');
  };
  const controller = spawn(node, [join(root, 'scripts/demo-controller.ts')], {
    cwd: root,
    env: {
      ...environment,
      CREWKITE_DEMO_CHAT_SCRIPT: JSON.stringify(script),
      CREWKITE_DEMO_HOLD: held,
    },
    stdio: [controllerInput, 'pipe', 'pipe'],
  });
  let application: Awaited<ReturnType<typeof _electron.launch>> | undefined;
  try {
    await ready(controller);
    const source = join(home, 'demo-shop');
    const checkoutBefore = git(source, ['status', '--porcelain=v1', '-z']).toString();
    const electronRoot = enrollCheckRoot('electron', true);
    application = await _electron.launch({
      executablePath:
        checkOwner()?.electronExecutable ??
        createRequire(join(root, 'apps/desktop/package.json'))('electron'),
      chromiumSandbox: true,
      args: [join(root, 'apps/desktop')],
      env: {
        ...environment,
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
    // Count probes on the same storage object the desktop bridge holds.
    const storageProbes = await application.evaluateHandle(({ safeStorage }) => {
      let probes = 0;
      const unavailable = () => {
        throw new Error('The desktop fixture has no secret storage.');
      };
      safeStorage.isEncryptionAvailable = () => {
        probes++;
        return false;
      };
      safeStorage.encryptString = unavailable;
      safeStorage.decryptString = unavailable;
      return () => probes;
    });
    const page = await application.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.getByText('Controller connected', { exact: true })).toBeVisible();
    // A project folder with one commit, as a person would add one.
    const folder = (name: string) => {
      const path = join(home, name);
      mkdirSync(path);
      writeFileSync(join(path, 'README.md'), `# ${name}\n`);
      git(path, ['init', '--quiet', '--initial-branch=main']);
      git(path, ['add', 'README.md']);
      const at = '2026-01-01T00:00:00Z';
      git(path, ['commit', '--quiet', '-m', 'first'], undefined, { ...fixtureIdentity, at });
      return path;
    };
    const title = 'Implement netMinor in net.mjs';
    const message = page.getByPlaceholder('Ask about this project or describe a change');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    const threadRow = page.getByRole('button', { name: `Actions for ${title}`, exact: true });
    const removeDemoShop = async () => {
      // The project's menu button takes no room until its row is hovered.
      await page.locator('.project-name').filter({ hasText: 'demo-shop' }).hover();
      await page.getByRole('button', { name: 'Actions for demo-shop', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Remove project', exact: true }).click();
      return page.getByRole('dialog', { name: 'Remove project' });
    };
    await test.step('the welcome keeps the project and draft across a visit to Settings', async () => {
      await page.setViewportSize({ width: 900, height: 700 });
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await expect(button('Review Anthropic')).toBeVisible();
      const clipped = await page
        .locator('.onb-family-name, .onb-family-note')
        .evaluateAll((labels) =>
          labels
            .filter((label) => label.scrollWidth > label.clientWidth)
            .map((label) => label.textContent),
        );
      expect(clipped).toEqual([]);
      await button('Continue').click();
      await page.getByLabel('Default crew', { exact: true }).click();
      await page.getByRole('option', { name: 'Solo', exact: true }).click();
      await button('Continue').click();
      const project = page.getByRole('region', { name: 'Add a project' });
      const add = project.getByRole('button', { name: 'Add project', exact: true });
      await expect(button('Continue')).toBeDisabled();
      const invalid = join(home, 'not-a-repository');
      mkdirSync(invalid);
      await application?.evaluate(
        ({ dialog }, choices) => {
          dialog.showOpenDialog = async () => ({
            canceled: false,
            filePaths: choices.splice(0, 1),
          });
        },
        [invalid, folder('another-shop'), source, source],
      );
      await add.click();
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(button('Continue')).toBeDisabled();
      await add.click();
      await expect(project.getByText('Added another-shop.')).toBeVisible();
      await button('Add another project').click();
      await expect(project.getByText('Added demo-shop.')).toBeVisible();
      await button('Continue').click();
      const first = page.getByLabel('Your first message');
      await first.fill(title);
      await button('Settings').click();
      await button('Back to threads').click();
      await expect(first).toBeVisible();
      await expect(first).toHaveValue(title);
      // Removing the chosen repository must not silently move this draft to the first one.
      const confirm = await removeDemoShop();
      await confirm.getByRole('button', { name: 'Remove project', exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(button('Collapse demo-shop')).toHaveCount(0);
      await expect(project).toBeVisible();
      await button('Add another project').click();
      await expect(project.getByText('Added demo-shop.')).toBeVisible();
      await button('Continue').click();
      await expect(first).toHaveValue(title);
      await button('Open the composer').click();
      await expect(message).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Project', exact: true })).toHaveText(
        'demo-shop',
      );
      await expect(message).toHaveValue(title);
      await expect(threadRow).toHaveCount(0);
      await page.setViewportSize({ width: 1440, height: 900 });
    });
    await test.step('retry the same draft after a first-send refusal and a visit to Settings', async () => {
      const refused = `${title}\n${'a'.repeat(CHAT_MESSAGE_TEXT_MAX)}`;
      await message.fill(refused);
      await send.click();
      await expect(threadRow).toHaveCount(1);
      await expect(message).toHaveValue(refused);
      await expect(page.locator('.th-note[role="status"]')).toHaveText(
        'Shorten the message to 65,536 characters or attach it as a file.',
      );
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(message).toBeHidden();
      await test.step('Local and MCP mount without probing secret storage on a fresh profile', async () => {
        await page.getByRole('tab', { name: 'App', exact: true }).click();
        await page.getByRole('tab', { name: 'Providers', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Local setup', exact: true })).toBeVisible();
        await page.getByRole('tab', { name: 'Tools', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'MCP servers', exact: true })).toBeVisible();
      });
      await test.step('open each catalog graph in Project Harness', async () => {
        await page.getByRole('tab', { name: 'Project', exact: true }).click();
        await page.getByRole('tab', { name: 'Harness', exact: true }).click();
        const graphs = page.getByRole('region', { name: 'Graphs', exact: true });
        for (const [name, preview] of [
          ['Solo', false],
          ['Pipeline', true],
          ['Tandem', false],
          ['Balanced', false],
          ['Fan-out review', true],
          ['Long run', true],
        ] as const) {
          const open = graphs.getByRole('button', { name: `Open ${name}`, exact: true });
          await open.click();
          const diagram = graphs.getByRole('group', {
            name: `${name} graph${preview ? ' preview' : ''}, full size`,
            exact: true,
          });
          await expect(diagram).toBeVisible();
          if (preview) {
            if (name === 'Long run' && GRAPH_CATALOG['long-run'].featureLoopOnly)
              await expect(graphs.getByText('Starts from a saved feature loop.')).toBeVisible();
            else
              await expect(graphs.getByText(/Execution unavailable in this release/)).toBeVisible();
            await expect(diagram.getByRole('button')).toHaveCount(0);
            await expect(graphs.getByText(/^Up to \d+ turns? for each slice/)).toHaveCount(0);
          }
          await graphs.getByRole('button', { name: 'All graphs', exact: true }).click();
          await expect(open).toBeFocused();
        }
      });
      await test.step('landing starts off, and a level that merges saves only after a second yes', async () => {
        await page.getByRole('tab', { name: 'Landing', exact: true }).click();
        const level = (name: string) => page.getByRole('radio', { name: new RegExp(`^${name}`) });
        const save = page.getByRole('button', { name: 'Save rules', exact: true });
        await expect(level('Off')).toBeChecked();
        await level('Open a pull request').check();
        await page.getByRole('textbox', { name: /^Checks/ }).fill('node --test');
        await save.click();
        if (missing) {
          // Its checks need the sandbox, so landing is not switched on without one.
          await expect(page.getByRole('alert')).toContainText('and it does not hold here');
          await page.getByRole('button', { name: 'Discard', exact: true }).click();
          await expect(level('Off')).toBeChecked();
          return;
        }
        await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
        const elsewhere = page.getByText('This window did not start the controller', {
          exact: false,
        });
        await expect(elsewhere).toHaveCount(0);
        await level('Merge You approve').check();
        await expect(elsewhere).toBeVisible();
        await save.click();
        await expect(page.getByRole('alert')).toContainText('only where a scanner reads each one');
        const scanner = page.getByRole('textbox', { name: 'Scanner', exact: true });
        await scanner.fill('/usr/bin/true');
        await save.click();
        const ask = page.getByRole('alertdialog', { name: /no person reads them first/ });
        await expect(ask.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(ask).toHaveCount(0);
        await expect(save).toBeFocused();
        await expect(level('Merge You approve')).toBeChecked();
        await expect(scanner).toHaveValue('/usr/bin/true');
        await save.click();
        await expect(ask.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
        await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
        // This journey started the controller itself, so the window has no secret to show it.
        await save.click();
        await ask.getByRole('button', { name: 'Let changes merge', exact: true }).click();
        await expect(page.getByRole('alert')).toContainText('quit CrewKite, open it again');
        await page.getByRole('button', { name: 'Discard', exact: true }).click();
        await expect(level('Open a pull request')).toBeChecked();
        await level('Off').check();
        await save.click();
        await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
      });
      await page.getByRole('button', { name: 'Back to threads', exact: true }).click();
      await expect(message).toHaveValue(refused);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(message).toBeHidden();
      await page.getByRole('button', { name: new RegExp(`^${title} ?,`) }).click();
      await expect(message).toHaveValue(refused);
      expect(await storageProbes.evaluate((count) => count())).toBe(0);
      await storageProbes.dispose();
      await message.fill(title);
      const picker = page.locator('.th-composer-bar .th-picker > button');
      await picker.click();
      await page
        .locator('.th-menu-group')
        .filter({ hasText: 'Scripted model B' })
        .getByRole('menuitemradio', { name: 'Use a model ID' })
        .click();
      const id = page.getByRole('textbox', { name: 'Anthropic model ID' });
      await id.fill('scripted-extra');
      await id.press('Enter');
      await expect(picker).toContainText('scripted-extra');
      await expect(message).toHaveValue(title);
      await picker.click();
      await page.getByRole('menuitemradio', { name: /Scripted model B/ }).click();
      await expect(picker).toContainText('Scripted model B');
      await send.click();
    });

    const thread = page.getByRole('region', { name: 'Thread', exact: true });
    const seen = (text: string) => expect(thread.getByText(text)).toBeVisible();
    await expect(
      thread.getByRole('heading', { name: 'Implement netMinor in net.mjs' }),
    ).toBeVisible();
    await expect(threadRow).toHaveCount(1);
    await seen('I will read net.mjs and then edit it.');
    await expect(thread.getByRole('button', { name: /Read net\.mjs/ })).toBeVisible();
    const permission = thread.getByRole('region', { name: 'Permission request' });
    await expect(permission.getByText('Edit net.mjs?')).toBeVisible();
    await permission.getByRole('button', { name: 'Allow once', exact: true }).click();
    await expect(permission.getByRole('button')).toHaveCount(0);
    await seen('netMinor now clamps at zero.');
    await test.step('one line opens the read, approved edit and full command', async () => {
      const group = thread.getByRole('button', { name: /Read 1 file, 1 edit, 1 command/ });
      await expect(group).toHaveAttribute('aria-expanded', 'false');
      await expect(permission).toBeHidden();
      await group.press('Enter');
      const edit = thread.getByRole('button', { name: /Edit net\.mjs/ });
      await expect(edit).toHaveAttribute('aria-expanded', 'false');
      await edit.press('Space');
      await seen('Edit net.mjs?');
      await expect(thread.getByText('Allow once', { exact: true })).toBeVisible();
      const testCommand = thread.getByRole('button', { name: /node --test fixtures/ });
      await testCommand.press('Enter');
      const full = thread.getByText(command, { exact: true });
      await expect(full).toBeVisible();
      expect(await full.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await seen('+  return Math.max(0, a - b);');
      await thread.getByRole('button', { name: 'Open in Changes', exact: true }).click();
      await group.press('Space');
      await expect(edit).toBeHidden();
    });
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);

    const inspector = page.getByRole('complementary', { name: 'Inspector', exact: true });
    await expect(inspector.getByRole('tab', { name: 'Changes' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const files = inspector.getByRole('tabpanel').getByRole('listitem');
    await expect(files).toHaveCount(1);
    await expect(files.first()).toContainText('net.mjs');
    // The edit lives in the scratch copy. The person's checkout stays as it was.
    assert.equal(git(source, ['status', '--porcelain=v1', '-z']).toString(), checkoutBefore);

    await test.step('a side question answers in place and keeps its state across threads', async () => {
      await message.fill('Where is netMinor used?');
      await page.getByRole('button', { name: 'Quick question', exact: true }).click();
      // A double click asks once. The line below is strict, so a second question fails it.
      await page.getByRole('button', { name: 'Send to Anthropic', exact: true }).dblclick();
      const line = thread.getByRole('button', {
        name: /^Side question · Anthropic · .* · answered/,
      });
      await expect(line).toHaveAttribute('aria-expanded', 'false');
      await expect(thread.getByText('Only orderTotal in cart.mjs calls it.')).toBeHidden();
      await line.click();
      await expect(line).toHaveAttribute('aria-expanded', 'true');
      await seen('Only orderTotal in cart.mjs calls it.');
      await thread.getByRole('button', { name: 'Open on the side', exact: true }).click();
      await expect(inspector.getByRole('tab', { name: 'Side question' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(
        inspector.getByRole('tabpanel').getByText('Only orderTotal in cart.mjs calls it.'),
      ).toBeVisible();

      await page.getByLabel('New thread', { exact: true }).click();
      await expect(line).toBeHidden();
      await page.getByRole('button', { name: new RegExp(`^${title} ?,`) }).click();
      await expect(line).toHaveAttribute('aria-expanded', 'true');
      await seen('Only orderTotal in cart.mjs calls it.');

      // The next main message and its reply land below the answered question.
      await message.fill('Add a test for a large discount.');
      await send.click();
      await seen('Added a test for a large discount.');
      const block = await thread.locator('[data-side]').boundingBox();
      const next = await thread
        .getByText('Add a test for a large discount.', { exact: true })
        .boundingBox();
      assert(block && next && next.y > block.y + block.height - 1);
    });

    await test.step('a long tool group opens in place between the text it joined', async () => {
      await page.setViewportSize({ width: 980, height: 700 });
      const failed = thread.getByRole('button', { name: /1 failed/ });
      await expect(failed).toHaveAttribute('aria-expanded', 'true');
      await expect(thread.getByRole('button', { name: 'Read missing file Failed' })).toBeVisible();
      const group = thread.getByRole('button', {
        name: /Read 10 files, listed 1 folder, searched once/,
      });
      const intro = thread.getByText('I will check the cart.', { exact: true });
      const answer = thread.getByText('Added a test for a large discount.', { exact: true });
      await expect(group).toHaveAttribute('aria-expanded', 'false');
      const top = async (locator: typeof group) => {
        const box = await locator.boundingBox();
        assert(box);
        return box.y;
      };
      expect(await top(intro)).toBeLessThan(await top(group));
      expect(await top(group)).toBeLessThan(await top(answer));
      await group.press('Enter');
      await expect(group).toHaveAttribute('aria-expanded', 'true');
      const read = thread.getByRole('button', { name: /Read part 1 / });
      await expect(thread.getByRole('button', { name: /Read part 10 / })).toBeAttached();
      await expect(read).toBeInViewport();
      await expect(group).toBeInViewport();
      await read.click();
      await seen('Content of part 1');
      await group.press('Space');
      await expect(read).toBeHidden();
      await expect(group).toHaveAttribute('aria-expanded', 'false');
      await page.setViewportSize({ width: 1440, height: 900 });
    });

    await test.step('a refused message is still in the box after a visit to another thread', async () => {
      const refused = 'a'.repeat(CHAT_MESSAGE_TEXT_MAX + 1);
      await message.fill(refused);
      await send.click();
      await expect(page.locator('.th-note[role="status"]')).toContainText('Shorten the message');
      await expect(message).toHaveValue(refused);
      await page.getByLabel('New thread', { exact: true }).click();
      await expect(message).toHaveValue('');
      await page.getByRole('button', { name: new RegExp(`^${title} ?,`) }).click();
      await expect(message).toHaveValue(refused);
      await message.fill('');
    });

    await test.step('the composer names the orchestrator that answers in Glide', async () => {
      await page.locator('.th-flight').click();
      const choose = async (name: string, option: string) => {
        await inspector.getByRole('combobox', { name, exact: true }).click();
        await page.getByRole('option', { name: option, exact: true }).click();
      };
      await expect(inspector.getByRole('combobox', { name: 'Builder', exact: true })).toHaveText(
        'Scripted model B',
      );
      await choose('Crew', 'Full crew');
      await expect(
        inspector.getByRole('combobox', { name: 'Permissions', exact: true }),
      ).toHaveText('Ask each time');
      await choose('Flight mode', 'Glide');
      await choose('Builder', 'Scripted model A');
      await choose('Orchestrator', 'Scripted model B');
      await expect(
        inspector.getByRole('combobox', { name: 'Orchestrator', exact: true }),
      ).toHaveText('Scripted model B');
      await page.getByRole('button', { name: 'Toggle inspector', exact: true }).click();
      const picker = page.locator('.th-composer-bar .th-picker > button');
      const before = await picker.innerText();
      await message.fill('What does this project do?');
      await send.click();
      await seen('The shop handles discounts.');
      await expect(thread.locator('.th-md ol').last()).toHaveCSS('list-style-type', 'decimal');
      await expect(thread.locator('.th-md ul').last()).toHaveCSS('list-style-type', 'disc');
      await expect(thread.locator('.sa-chip').last()).toContainText('Scripted model B');
      expect(before).toBe('Crew · orchestrator Scripted model B');
      await picker.click();
      await expect(inspector.getByRole('tab', { name: 'Crew' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      const orchestrator = inspector.getByRole('combobox', { name: 'Orchestrator', exact: true });
      await expect.soft(orchestrator).toBeFocused();
      await choose('Orchestrator', 'Scripted model A');
      await expect(picker).toHaveText('Crew · orchestrator Scripted model A');
      await picker.click();
      await expect(orchestrator).toBeFocused();
      await choose('Flight mode', 'Manual');
      await expect(picker).toHaveText('Anthropic · Scripted model A');
      await picker.click();
      await page.getByRole('menuitemradio', { name: /Scripted model B/ }).click();
      await expect(picker).toHaveText('Anthropic · Scripted model B');
      await expect(inspector.getByRole('combobox', { name: 'Builder', exact: true })).toHaveText(
        'Scripted model B',
      );
      await expect(orchestrator).toHaveText('Scripted model A');
      await choose('Builder', 'Scripted model A');
      await expect(picker).toHaveText('Anthropic · Scripted model A');
    });

    await test.step('chat text size follows the thread through Settings and a reload', async () => {
      const sizes = page.getByRole('group', { name: 'Chat text size', exact: true });
      const checkSize = async (pixels: string, gap: string) => {
        await expect(message).toHaveCSS('font-size', pixels);
        await expect(thread.locator('.th-bubble').first()).toHaveCSS('font-size', pixels);
        await expect(thread.locator('.th-md p').first()).toHaveCSS('font-size', pixels);
        await expect(thread.locator('.th-rows')).toHaveCSS('row-gap', gap);
      };
      await checkSize('14px', '20px');
      for (const [name, pixels, gap] of [
        ['Small', '13px', '12px'],
        ['Large', '16px', '20px'],
      ]) {
        const reading = thread.locator('.th-bubble').first();
        await reading.evaluate((node) => node.scrollIntoView({ block: 'start' }));
        await expect(reading).toBeInViewport();
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('tab', { name: 'App', exact: true }).click();
        await page.getByRole('tab', { name: 'General', exact: true }).click();
        if (name === 'Small') await expect(sizes.getByLabel('Medium')).toBeChecked();
        await sizes.getByText(name, { exact: true }).click();
        await page.getByRole('button', { name: 'Back to threads', exact: true }).click();
        await checkSize(pixels, gap);
        await expect(reading).toBeInViewport();
        await thread.getByRole('button', { name: 'Open on the side', exact: true }).click();
        await expect(inspector.getByText('Only orderTotal in cart.mjs calls it.')).toHaveCSS(
          'font-size',
          pixels,
        );
      }
      await page.reload();
      await page.getByRole('button', { name: new RegExp(`^${title} ?,`) }).click();
      await checkSize('16px', '20px');
    });

    await test.step('Captain stays hidden until it is on, and its message waits for a click', async () => {
      const open = page.getByRole('button', { name: 'Captain', exact: true });
      await expect(open).toHaveCount(0);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('tab', { name: 'App', exact: true }).click();
      await page.getByRole('tab', { name: 'Captain', exact: true }).click();
      const on = page.getByRole('switch', { name: 'Turn Captain on' });
      await expect(on).toBeDisabled();
      const card = page.getByRole('region', { name: 'Captain', exact: true });
      await card.getByLabel('Provider and model').click();
      await page.getByRole('option', { name: 'Scripted model B', exact: true }).click();
      await on.click();
      await page.getByLabel('New thread', { exact: true }).click();
      await message.fill('Keep my draft.');
      await open.click();
      const board = page.getByRole('region', { name: 'Every project', exact: true });
      await expect(board.getByText(title)).toBeVisible();
      await page.getByRole('textbox', { name: 'Ask Captain' }).fill('Where does it stand?');
      await page.getByRole('button', { name: 'Ask', exact: true }).click();
      await expect(page.getByText('One thread is quiet and has no open work.')).toBeVisible();
      const start = page.getByRole('button', { name: 'Open in New thread', exact: true });
      const replace = page.getByRole('dialog', { name: 'Replace the unsent new-thread message?' });
      await start.click();
      await expect(replace).toBeVisible();
      await replace.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(start).toBeVisible();
      await page.getByRole('button', { name: 'Back to threads', exact: true }).click();
      await expect(message).toHaveValue('Keep my draft.');
      await test.step('a file alone keeps the draft until I agree to replace it', async () => {
        const file = join(home, 'draft.txt');
        writeFileSync(file, 'Notes for this thread.');
        // Hold the file reply as a slow drop would, without relying on disk speed.
        await application?.evaluate(({ dialog, ipcMain }, path) => {
          dialog.showOpenDialog = () =>
            new Promise((resolve) => {
              ipcMain.once('finish-draft-picker', () =>
                resolve({ canceled: false, filePaths: [path] }),
              );
            });
        }, file);
        await message.fill('');
        await page.getByRole('button', { name: 'Attach files', exact: true }).click();
        await open.click();
        await start.click();
        await expect(page.getByText('Files are still loading. Try again shortly.')).toBeVisible();
        await expect(start).toBeVisible();
        await application?.evaluate(({ ipcMain }) => ipcMain.emit('finish-draft-picker'));
        await page.getByRole('button', { name: 'Back to threads', exact: true }).click();
        const chip = page.getByRole('button', { name: 'Remove draft.txt', exact: true });
        await expect(chip).toBeVisible();
        await open.click();
        await start.click();
        await expect(replace).toBeVisible();
        await replace.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(start).toBeVisible();
        await page.getByRole('button', { name: 'Back to threads', exact: true }).click();
        await expect(message).toHaveValue('');
        await expect(chip).toBeVisible();
      });
      await open.click();
      await start.click();
      await replace.getByRole('button', { name: 'Replace', exact: true }).click();
      await expect(message).toHaveValue('Write the docs.');
      await expect(page.getByRole('button', { name: 'Remove draft.txt' })).toHaveCount(0);
      await open.click();
      await expect(page.getByText('Opened in New thread', { exact: true })).toBeVisible();
      const suggestion = page.getByRole('region', { name: `Message to ${title}`, exact: true });
      await suggestion.getByRole('textbox').fill('Name the limit, please.');
      await suggestion.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(suggestion.getByText('Sent', { exact: true })).toBeVisible();
      await suggestion.getByRole('button', { name: 'Open thread', exact: true }).click();
      await seen('Name the limit, please.');
      await seen('The limit has a name now.');
    });

    const stopped = 'Stop at the ask';
    const banner = page.locator('.recovery-banner');
    await test.step('stop with an open ask settles it as not run and holds nothing', async () => {
      await page.getByLabel('New thread', { exact: true }).click();
      await message.fill(stopped);
      await send.click();
      await expect(permission.getByText('Edit net.mjs?')).toBeVisible();
      const live = thread.getByRole('button', { name: /2 tool calls, 1 running/ });
      await expect(live).toHaveAttribute('aria-expanded', 'false');
      await expect(live.getByLabel('Running')).toBeVisible();
      await page.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect(thread.getByRole('button', { name: /2 tool calls, 1 stopped/ })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      await expect(permission.getByText('Not run. The turn ended before an answer.')).toBeVisible();
      await expect(permission.getByRole('button')).toHaveCount(0);
      await expect(banner).toHaveCount(0);
    });

    const errorBanner = page.locator('.error-banner');
    // The controller is paused past the 5 second answer window, so the rename's outcome is unknown
    // and the window holds it. Resuming lets the held rename land before the person settles it.
    async function lateRename(from: string, to: string) {
      await page.getByRole('button', { name: `Actions for ${from}`, exact: true }).click();
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
      const field = page.locator('.rail-title-field');
      await field.fill(to);
      await hold();
      try {
        await field.press('Enter');
        await expect(banner).toContainText(
          'Renaming the thread got no answer from the controller.',
        );
      } finally {
        release();
      }
      await expect(page.getByText('Controller connected', { exact: true })).toBeVisible();
    }
    const renamed = 'Clamp netMinor';
    await test.step('a late rename is held, named, and Retry says it went through', async () => {
      await lateRename(stopped, renamed);
      // The refusal reads in the workspace banner. The rail row keeps only the status and name.
      await expect(errorBanner).toBeVisible();
      const row = page.locator('.rail-thread').filter({ hasText: stopped });
      await expect(row.locator('p')).toHaveCount(0);
      await errorBanner.getByRole('button', { name: 'Dismiss error' }).click();
      await banner.getByRole('button', { name: 'Retry exact command', exact: true }).click();
      await expect(banner).toContainText('Renaming the thread went through.');
      await expect(banner.getByRole('button', { name: 'Retry exact command' })).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: `Actions for ${renamed}`, exact: true }),
      ).toBeVisible();
      await banner.getByRole('button', { name: 'Dismiss', exact: true }).click();
      await expect(banner).toHaveCount(0);
    });

    await test.step('discard drops a held change after a confirm that names it', async () => {
      await lateRename(renamed, 'Clamp netMinor at zero');
      await banner.getByRole('button', { name: 'Discard', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: 'Discard held change' });
      await expect(confirm.getByText('Discard renaming the thread?')).toBeVisible();
      await confirm.getByRole('button', { name: 'Discard change', exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(banner).toContainText(
        'Renaming the thread was discarded. CrewKite will not send it again.',
      );
      await expect(banner.getByRole('button', { name: 'Discard' })).toHaveCount(0);
    });

    await test.step('a folded project stays folded across a reload', async () => {
      const first = page.getByRole('button', { name: `Actions for ${title}`, exact: true });
      await page.getByRole('button', { name: 'Collapse demo-shop', exact: true }).click();
      await expect(first).toBeHidden();
      await page.reload();
      await expect(page.getByText('Controller connected', { exact: true })).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Expand demo-shop', exact: true }),
      ).toBeVisible();
      await expect(first).toBeHidden();
      await page.getByRole('button', { name: 'Expand demo-shop', exact: true }).click();
      await expect(first).toBeVisible();
    });

    await test.step('a project added here or by another client shows at once', async () => {
      const picked = folder('picked-shop');
      await application?.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      }, picked);
      await page.getByRole('button', { name: 'Add project', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Collapse picked-shop' })).toBeVisible();
      // The first project loads at launch. Return to the second one for its saved threads.
      await page.getByRole('button', { name: 'New thread in demo-shop', exact: true }).click();
      await expect(threadRow).toBeVisible();
      // The rail reads its threads again when a project arrives. An open row menu stays open, in a
      // project that is neither the first nor the selected one too.
      await page.getByRole('button', { name: 'New thread in picked-shop', exact: true }).click();
      await threadRow.click();
      const rename = page.getByRole('menuitem', { name: 'Rename', exact: true });
      await expect(rename).toBeVisible();
      const added = spawn(
        node,
        [join(root, 'apps/cli/src/main.ts'), 'project', 'add', folder('cli-shop')],
        {
          cwd: root,
          env: environment,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const [code] = await once(added, 'exit');
      assert.equal(code, 0);
      await expect(page.getByRole('button', { name: 'Collapse cli-shop' })).toBeVisible();
      await expect(rename).toBeVisible();
      await rename.press('Escape');
      await expect(rename).toHaveCount(0);
      await expect(threadRow).toBeVisible();
    });

    await test.step('two folders with one name stay distinct across Settings', async () => {
      mkdirSync(join(home, 'second'));
      const other = folder(join('second', 'picked-shop'));
      await application?.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      }, other);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const selected = page.locator('.project-name[aria-current="true"] .project-title');
      await button('Add project').click();
      await expect(selected).toHaveText('picked-shop (2)');
      await button('New thread in picked-shop').click();
      await expect(selected).toHaveText('picked-shop');
      await button('Add project').click();
      await expect(selected).toHaveText('picked-shop (2)');

      await button('Settings').click();
      await page.getByRole('tab', { name: 'Project', exact: true }).click();
      await page.getByRole('tab', { name: 'Landing', exact: true }).click();
      const pick = page.getByRole('combobox', { name: 'Project', exact: true });
      await pick.click();
      await expect(page.getByRole('option', { name: 'picked-shop', exact: true })).toBeVisible();
      await page.getByRole('option', { name: 'picked-shop (2)', exact: true }).click();
      await expect(pick).toHaveText('picked-shop (2)');

      await page.getByRole('tab', { name: 'App', exact: true }).click();
      await page.getByRole('tab', { name: 'Captain', exact: true }).click();
      const second = page.getByRole('switch', { name: 'picked-shop (2)', exact: true });
      await expect(second).toBeChecked();
      await second.click();
      await expect(second).not.toBeChecked();
      await expect(page.getByRole('switch', { name: 'picked-shop', exact: true })).toBeChecked();
      await button('Back to threads').click();
    });

    const threadFolders = () =>
      readdirSync(join(home, 'chat')).filter((name) => name.startsWith('tsk_')).length;
    await test.step('delete goes through a held change and takes the hold with it', async () => {
      // The discard above left the rename it dropped on the controller, so either name may show.
      const actions = page.getByRole('button', { name: /^Actions for (Clamp netMinor|Hold me)/ });
      const name = ((await actions.getAttribute('aria-label')) ?? '').slice('Actions for '.length);
      const folders = threadFolders();
      await lateRename(name, 'Hold me');
      const retry = banner.getByRole('button', { name: 'Retry exact command', exact: true });
      await expect(retry).toBeVisible();
      await actions.click();
      await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: 'Delete thread' });
      await confirm.getByRole('button', { name: 'Delete thread', exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(actions).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await expect.poll(threadFolders).toBe(folders - 1);
    });

    await test.step('remove project takes its threads and leaves its folder as it was', async () => {
      const confirm = await removeDemoShop();
      await expect(
        confirm.getByText(/^This deletes 1 thread and its scratch copy, 0 recipes/),
      ).toBeVisible();
      await expect(confirm.locator('code')).toContainText('demo-shop');
      await confirm.getByRole('button', { name: 'Remove project', exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Collapse demo-shop' })).toHaveCount(0);
      await expect(threadRow).toHaveCount(0);
      await expect.poll(threadFolders).toBe(0);
      assert.equal(git(source, ['for-each-ref', 'refs/crewkite']).toString(), '');
      assert.equal(git(source, ['status', '--porcelain=v1', '-z']).toString(), checkoutBefore);
    });

    await test.step('Reconnect starts a controller when the last one has ended', async () => {
      await stop(controller);
      await page.getByRole('button', { name: 'Reconnect controller', exact: true }).click();
      await expect(page.getByText('Controller connected', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Collapse cli-shop' })).toBeVisible();
    });
  } finally {
    await application?.close();
    if (controller.exitCode === null && controller.signalCode === null) release();
    await stop(controller);
  }
});
