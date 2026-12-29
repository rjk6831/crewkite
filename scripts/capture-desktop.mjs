// Capture the README screenshot from the renderer preview. The preview runs the interface on
// scripted data with no controller, so the picture is stable from one machine to the next.
//
//   pnpm build && node scripts/capture-desktop.mjs [output-dir]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> design [name-prefix]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> github [name-prefix]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> work [name-prefix]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> states [name-prefix]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> states handoff
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> setup [name-prefix]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> settings [name-prefix]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> graphs [name-prefix]
//   pnpm build && node scripts/capture-desktop.mjs <output-dir> captain [name-prefix]
//
// Needs the Playwright Chromium build: `pnpm exec playwright install chromium` once per machine,
// or CREWKITE_CHROMIUM set to an installed Chrome. Writes thread.png (dark) and settings.png (dark)
// to docs/images by default. The design mode writes every named state of the Design page, its
// token sheet and editor, and the Design tab, in dark and light, plus the sheet and the editor at
// 640 px wide. The github mode writes
// every state of the GitHub part of the Changes tab, and the merge check on a remote that is not
// GitHub, in dark and light, plus a narrow window. The work mode writes the Work tab on a queued, running, dependency blocked and finished plan, in dark
// and light, with a row reached by the arrow keys, a thread held by a check with its release panel
// open, and a narrow window. The states mode writes each
// named state of the provider cards, the four ordered frames of a limit hit and handoff (prefix
// handoff, then narrow-handoff for the smallest window), Accept's required checks, the Work tab, the writing rules,
// feedback, API connections, API budgets and usage stops, in dark and light, some at the smallest
// window and some with keyboard focus. The setup mode writes the Harness card in Settings with every part set up,
// with some set up and one read failing, and with nothing set up, in dark and light, at the three
// sizes the recipes mode uses. The settings mode writes each section of both Settings scopes in
// dark and light, named scope-section, at 1440 by 900 and at the smallest window, plus Providers
// scrolled under the strip, a scope and a section reached with the arrow keys, and the inspector's
// tabs. The graphs mode writes the Graphs card in Settings > Project > Harness, a built-in graph
// and a recipe's graph full size, Pipeline as a graph this release does not run, the compact
// chart of a running plan, a stopped plan and a plan running in Manual in the thread, and the
// running plan full size with its live state, in dark and light, at 1440 by 900 and at the
// smallest window. With the inspector open at the smallest window the thread's chart is at its
// narrowest. The captain mode writes every state of the Captain page and its settings card, off
// and on, in dark and light, at 1440 by 900 and at the smallest window.
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const renderer = join(root, 'apps/desktop/out/renderer');
const output = resolve(process.argv[2] ?? join(root, 'docs/images'));
const mode = process.argv[3] ?? 'readme';
const only = process.argv[4] ?? '';
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? '/', 'http://preview').pathname;
  try {
    const body = await readFile(join(renderer, path === '/' ? 'index.html' : path));
    response.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const { port } = server.address();
mkdirSync(output, { recursive: true });

// Each step drives the preview the way a person would, so a shot proves the path works.
const sheet = (page) => page.locator('main.design-page');
// Settings opens on the section used last, and a fresh window has none, so each step picks its
// scope and then its section.
const projectSections = ['Harness', 'Context', 'Usage'];
const settingsTab = async (page, name) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const scope = projectSections.includes(name) ? 'Project' : 'App';
  await page
    .getByRole('tablist', { name: 'Settings scope' })
    .getByRole('tab', { name: scope })
    .click();
  await page.getByRole('tab', { name, exact: true }).click();
};
const settings = async (page) => {
  await settingsTab(page, 'Context');
  await page.locator('#settings-design-system').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
};
// The rail opens the Design page on the project in view.
const designPage = async (page) => {
  await page.getByRole('button', { name: 'Design', exact: true }).click();
  await sheet(page).waitFor();
};
// The page opens on the token sheet; the editor is one click away.
const tokensSheet = async (page) => {
  await designPage(page);
  // Uses show once the project scan answers.
  await sheet(page).locator('.dp-tier-uses', { hasText: 'Uses' }).first().waitFor();
};
const editor = async (page) => {
  await designPage(page);
  await sheet(page).getByRole('button', { name: 'Edit tokens' }).click();
  await sheet(page).locator('.ds-editor').waitFor();
};
const empty = async (page) => {
  await designPage(page);
  await sheet(page).locator('.ds-start').waitFor();
};
// A wide page lists the categories in its rail; a narrow one offers them in a Select, whose list
// opens at the end of the document.
const pick = async (page, name) => {
  const combobox = sheet(page).getByRole('combobox', { name: 'Category' });
  if (await combobox.isVisible()) await combobox.click();
  await page.getByRole('option', { name: new RegExp(`^${name}`) }).click();
};
const category = (name) => async (page) => {
  await editor(page);
  await pick(page, name);
};
const returned = async (page) => {
  // Coming back to the window reads the file and the record again.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await sheet(page).locator('.ds-banner.is-warning').waitFor();
};
const token = (page, label) =>
  sheet(page).getByRole('button', { name: new RegExp(`^${label.replace('.', '\\.')},`) });
const edits = async (page) => {
  await editor(page);
  await token(page, 'color.accent').click();
  await sheet(page).getByLabel('Name', { exact: true }).fill('brand');
  await page.keyboard.press('Enter');
  await pick(page, 'Spacing');
  await token(page, 'spacing.3').click();
  await sheet(page).getByLabel('Value', { exact: true }).fill('16px');
  await page.keyboard.press('Enter');
  await pick(page, 'Radius');
  await token(page, 'radius.pill').click();
  await sheet(page).getByRole('button', { name: 'Remove radius' }).click();
};
const inspector = (tab) => async (page) => {
  await page.getByRole('button', { name: 'Toggle inspector' }).click();
  await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
  await page.waitForTimeout(300);
};
const bar = (page, name) =>
  page.getByRole('group', { name: 'Selected findings' }).getByRole('button', { name });
const findingRow = (page, location) =>
  page
    .locator('tr.ds-finding')
    .filter({ has: page.getByRole('button', { name: `Open ${location} in Changes` }) });

const states = [
  ['card-empty', 'design-empty', settings],
  ['card-record', 'design-record', settings],
  [
    'sheet-empty',
    'design-empty',
    async (page) => {
      await empty(page);
      await sheet(page).getByRole('list', { name: 'Files found in this project' }).waitFor();
    },
  ],
  ['importing', 'design-probing', empty],
  [
    'import-draft',
    'design-empty',
    async (page) => {
      await empty(page);
      await sheet(page)
        .getByRole('button', { name: /src\/styles\/tokens\.css/ })
        .click();
    },
  ],
  [
    'template-crewkite',
    'design-empty',
    async (page) => {
      await empty(page);
      await sheet(page)
        .getByRole('button', { name: /CrewKite tokens/ })
        .click();
    },
  ],
  [
    'describe',
    'design-empty',
    async (page) => {
      await empty(page);
      await sheet(page)
        .getByLabel('Describe colors, type and density.')
        .fill('Calm greys, one blue accent, dense tables.');
      await sheet(page).getByRole('button', { name: 'Draft', exact: true }).click();
      // The live region repeats the banner's sentence, so the wait names the banner.
      await sheet(page)
        .locator('.ds-banner.is-draft')
        .getByText('Draft from your description. Review every value before you save.')
        .waitFor();
    },
  ],
  [
    'describe-refused',
    'design-describe-refused',
    async (page) => {
      await empty(page);
      await sheet(page)
        .getByLabel('Describe colors, type and density.')
        .fill('Calm greys, one blue accent, dense tables.');
      await sheet(page).getByRole('button', { name: 'Draft', exact: true }).click();
      await sheet(page).getByText('Connect a provider in Settings, then draft again.').waitFor();
    },
  ],
  [
    'enforcement',
    'findings',
    async (page) => {
      await designPage(page);
      await sheet(page).getByRole('button', { name: 'Enforcement Refuse' }).click();
      await page.getByRole('menu', { name: 'Enforcement' }).waitFor();
      // The arrows move between modes and change nothing until one is picked.
      await page.keyboard.press('ArrowUp');
    },
  ],
  ['tokens-sheet', 'design-tiers', tokensSheet],
  [
    'mode-switch',
    'design-tiers',
    async (page) => {
      await tokensSheet(page);
      await sheet(page)
        .getByRole('button', { name: /^View as/ })
        .click();
      const modes = page.getByRole('dialog', { name: 'View as' });
      for (const name of ['Dark', 'High contrast', 'Compact', 'Reduced motion'])
        await modes.locator('label', { hasText: new RegExp(`^${name}$`) }).click();
    },
  ],
  [
    'token-detail',
    'design-tiers',
    async (page) => {
      await tokensSheet(page);
      await sheet(page).locator('[data-token="color.button.background"]').click();
      await page.getByRole('dialog', { name: 'color.button.background' }).waitFor();
    },
  ],
  [
    'ledger',
    'findings',
    async (page) => {
      await designPage(page);
      await sheet(page)
        .getByRole('tab', { name: /^Findings/ })
        .click();
      await sheet(page).getByRole('button', { name: 'Places of #3b82f6' }).click();
    },
  ],
  [
    'preview-saved',
    'design-tiers',
    async (page) => {
      await designPage(page);
      await sheet(page).getByRole('tab', { name: 'Preview' }).click();
      await sheet(page).locator('.pv-sample').first().waitFor();
    },
  ],
  [
    'preview-draft',
    'design-record',
    async (page) => {
      await editor(page);
      await token(page, 'color.accent').click();
      await sheet(page).getByLabel('Value', { exact: true }).fill('#6d28d9');
      await page.keyboard.press('Enter');
      await sheet(page).getByRole('tab', { name: 'Preview' }).click();
      await sheet(page).getByLabel('Sample sheet, unsaved draft').waitFor();
    },
  ],
  // The import and export dialog: an export of one file, one of several, and an import read.
  [
    'transfer-export',
    'design-tiers',
    async (page) => {
      await designPage(page);
      await sheet(page).getByRole('button', { name: 'Import and export' }).click();
      await page.getByRole('region', { name: /^tokens\.css/ }).waitFor();
    },
  ],
  [
    'transfer-files',
    'design-tiers',
    async (page) => {
      await designPage(page);
      await sheet(page).getByRole('button', { name: 'Import and export' }).click();
      await page.getByText('W3C tokens', { exact: true }).click();
      await page.getByRole('region', { name: /^design\.tokens\.json/ }).waitFor();
    },
  ],
  [
    'transfer-import',
    'design-record',
    async (page) => {
      await designPage(page);
      await sheet(page).getByRole('button', { name: 'Import and export' }).click();
      await page.getByText('Import', { exact: true }).click();
      await page.getByText('CSS custom properties', { exact: true }).click();
      await page.getByLabel('File', { exact: true }).fill('src/styles/tokens.css');
      await page.getByRole('button', { name: 'Read files' }).click();
      await page.locator('.tx-result, .tx-pane .ds-field-error').first().waitFor();
    },
  ],
  ['colors', 'design-record', editor],
  ['type', 'design-record', category('Type')],
  ['spacing', 'design-record', category('Spacing')],
  ['radius', 'design-record', category('Radius')],
  ['shadow', 'design-record', category('Shadow')],
  ['motion', 'design-record', category('Motion')],
  ['components', 'design-record', category('Components')],
  ['rules', 'design-record', category('Rules')],
  [
    'invalid-token',
    'design-record',
    async (page) => {
      await editor(page);
      await token(page, 'color.accent').click();
      await sheet(page).getByLabel('Value', { exact: true }).fill('#12345');
    },
  ],
  [
    'conflict',
    'design-conflict',
    async (page) => {
      await editor(page);
      await returned(page);
    },
  ],
  [
    'stale-version',
    'design-stale',
    async (page) => {
      await editor(page);
      await returned(page);
    },
  ],
  ['file-missing', 'design-missing', editor],
  ['file-invalid', 'design-invalid', editor],
  ['diff-live', 'design-record', edits],
  [
    'diff-review',
    'design-record',
    async (page) => {
      await edits(page);
      await page.keyboard.press('ControlOrMeta+s');
      await sheet(page).getByRole('heading', { name: 'Review version 5' }).waitFor();
    },
  ],
  [
    'saved',
    'design-record',
    async (page) => {
      await edits(page);
      await sheet(page).getByRole('button', { name: 'Review and save' }).click();
      await sheet(page).getByRole('button', { name: 'Save version 5' }).click();
      await sheet(page)
        .getByText(/^Version 5, saved/)
        .waitFor();
    },
  ],
  [
    'close-confirm',
    'design-record',
    async (page) => {
      await edits(page);
      await sheet(page).getByRole('button', { name: 'Back to threads' }).click();
    },
  ],
  ['findings', 'findings', inspector('Design')],
  [
    'findings-menu',
    'findings',
    async (page) => {
      await inspector('Design')(page);
      await page.getByRole('button', { name: /^Actions for Raw color/ }).click();
    },
  ],
  [
    'findings-allow-once',
    'findings',
    async (page) => {
      await inspector('Design')(page);
      const row = findingRow(page, 'src/components/card.css:22');
      await row.focus();
      await page.keyboard.press('Space');
      await bar(page, 'Allow once').click();
      await page
        .getByRole('textbox', { name: /Why may 13px stay/ })
        .fill('The legacy header keeps 13px until it moves.');
    },
  ],
  [
    'findings-sent',
    'findings',
    async (page) => {
      await inspector('Design')(page);
      await findingRow(page, 'src/components/card.css:14').focus();
      await page.keyboard.press('Space');
      await bar(page, 'Send to fixer').click();
      await page.getByText(/on the fixer's next turn/).waitFor();
    },
  ],
  ['findings-states', 'findings-states', inspector('Design')],
  ['findings-empty', 'findings-empty', inspector('Design')],
  ['findings-no-check', 'findings-none', inspector('Design')],
  [
    'findings-running',
    'findings-running',
    async (page) => {
      await inspector('Design')(page);
      await page.getByRole('button', { name: 'Run again' }).click();
      await page.getByText('Checking changed files.').waitFor();
    },
  ],
  [
    'findings-error',
    'findings-error',
    async (page) => {
      await inspector('Design')(page);
      await page.getByRole('button', { name: 'Run again' }).first().click();
      await page.locator('.ds-findings-error').waitFor();
    },
  ],
  ['findings-cap', 'findings-cap', inspector('Design')],
  ['findings-older', 'findings-older', inspector('Design')],
  ['changes-counts', 'findings', inspector('Changes')],
  [
    'changes-at-line',
    'findings',
    async (page) => {
      await inspector('Design')(page);
      await page
        .getByRole('button', { name: 'Open src/components/card.css:22 in Changes' })
        .click();
      await page.locator('.th-hunk-line.is-target').waitFor();
    },
  ],
  [
    'update-system',
    'findings',
    async (page) => {
      await inspector('Design')(page);
      await findingRow(page, 'src/components/card.css:22').focus();
      await page.keyboard.press('Space');
      await bar(page, 'Update the system').click();
      await sheet(page)
        .getByText(/as a new token/)
        .waitFor();
    },
  ],
];
// States that need the keyboard's focus ring or a media setting the default window does not have.
// The fourth entry is extra context options.
states.push(
  ['motion-reduced', 'design-record', category('Motion'), { reducedMotion: 'reduce' }],
  [
    'path-refused',
    'design-empty',
    async (page) => {
      await empty(page);
      await sheet(page)
        .getByRole('button', { name: /^Neutral/ })
        .click();
      await sheet(page).getByLabel('File', { exact: true }).fill('../outside.json');
    },
  ],
  [
    'filter-no-match',
    'design-record',
    async (page) => {
      await editor(page);
      await page.keyboard.press('ControlOrMeta+f');
      await page.waitForTimeout(100);
      await page.keyboard.type('teal');
    },
  ],
  [
    'focus-rail',
    'design-record',
    async (page) => {
      await editor(page);
      await sheet(page).getByRole('option', { selected: true }).focus();
      await page.keyboard.press('ArrowDown');
    },
  ],
  [
    'focus-swatch',
    'design-record',
    async (page) => {
      await editor(page);
      await sheet(page).getByRole('option', { selected: true }).focus();
      await page.keyboard.press('Enter');
    },
  ],
  [
    'focus-grid-row',
    'findings',
    async (page) => {
      await inspector('Design')(page);
      await page.locator('tr.ds-finding').first().focus();
      await page.keyboard.press('ArrowDown');
    },
  ],
);

// The narrow layout: the rail becomes a Select and the diff a panel behind a button.
const narrow = [
  ['narrow-sheet', 'design-tiers', tokensSheet],
  ['narrow-editor', 'design-record', edits],
  [
    'narrow-changes',
    'design-record',
    async (page) => {
      await edits(page);
      await sheet(page)
        .getByRole('button', { name: /^Review changes/ })
        .click();
    },
  ],
  [
    'narrow-empty',
    'design-empty',
    async (page) => {
      await empty(page);
      await sheet(page).getByRole('list', { name: 'Files found in this project' }).waitFor();
    },
  ],
];

// The GitHub part of the Changes tab. Each step opens Changes on a gh- preview state, drives it
// the way a person would and brings the part it shows into view.
const button = (page, name) => page.getByRole('button', { name, exact: true });
const into = async (locator) => {
  await locator.scrollIntoViewIfNeeded();
  await locator.page().waitForTimeout(150);
};
const changesTab = async (page) => {
  await inspector('Changes')(page);
  await page.getByText('Pushed feat/net-minor to origin').or(button(page, 'Push branch')).waitFor();
};
const proposed = async (page) => {
  await changesTab(page);
  await button(page, 'Open pull request').click();
  await page.getByText('Waiting for you').waitFor();
  await into(page.locator('.th-gh-write').first());
};
const confirmed = async (page, state) => {
  await proposed(page);
  await page.locator('.th-gh-write').getByRole('button', { name: 'Open pull request' }).click();
  await page.getByText(state, { exact: true }).waitFor();
  await into(page.locator('.th-gh-write').first());
};
const region = (page, name) => page.getByRole('region', { name });
const merging = async (page) => {
  await changesTab(page);
  await into(region(page, 'Merge'));
  await button(page, 'Squash and merge').click();
};
// On a remote that is not GitHub the merge check takes a base the person names.
const plainCheck = async (page, base, send = true) => {
  await changesTab(page);
  const form = page.getByRole('form', { name: 'Merge check' });
  await into(form);
  if (base === null) return;
  await form.getByLabel('Base branch').fill(base);
  if (!send) return into(form);
  await form.getByRole('button', { name: /^Check merge/ }).click();
  await form
    .getByRole(base === 'main' ? 'status' : 'alert')
    .last()
    .waitFor();
  await into(form);
};
const githubStates = [
  [
    'push-confirm',
    'gh-push',
    async (page) => {
      await changesTab(page);
      await button(page, 'Push branch').click();
      await page.getByText(/^Push commit/).waitFor();
    },
  ],
  [
    'push-unknown',
    'gh-push-unknown',
    async (page) => {
      await changesTab(page);
      await button(page, 'Push branch').click();
      await button(page, 'Push').click();
      await page.getByText('Unknown', { exact: true }).waitFor();
      await into(page.locator('.th-gh-write').first());
    },
  ],
  [
    'push-settle',
    'gh-push-unknown',
    async (page) => {
      await changesTab(page);
      await button(page, 'Push branch').click();
      await button(page, 'Push').click();
      await button(page, 'Check').click();
      await button(page, 'I checked GitHub').click();
      await page.getByLabel('Mark as done on GitHub').check();
      await page.getByLabel('Note').fill('feat/net-minor is at c41f9a2 on GitHub.');
      await into(page.locator('.th-gh-settle'));
    },
  ],
  ['pr-proposed', 'gh-pr', proposed],
  [
    'pr-edit',
    'gh-pr',
    async (page) => {
      await proposed(page);
      await page.getByRole('button', { name: 'Edit title and description' }).click();
      await page.getByLabel('Title', { exact: true }).fill('feat: add netMinor with input checks');
      await page.getByLabel('Open as a draft').check();
      await into(page.locator('.th-gh-form'));
    },
  ],
  ['pr-sending', 'gh-pr-sending', (page) => confirmed(page, 'Sending')],
  ['pr-refused', 'gh-pr-refused', (page) => confirmed(page, 'Refused')],
  ['pr-unknown', 'gh-pr-unknown', (page) => confirmed(page, 'Unknown')],
  [
    'pr-checked',
    'gh-pr-unknown',
    async (page) => {
      await confirmed(page, 'Unknown');
      await button(page, 'Check').click();
      await page.getByText('Pull request #12').waitFor();
    },
  ],
  ['pr-open', 'gh-open', changesTab],
  ['pr-draft', 'gh-draft', changesTab],
  [
    'pr-ready-preview',
    'gh-draft',
    async (page) => {
      await changesTab(page);
      await button(page, 'Ready for review').click();
      await page.getByText('Waiting for you').waitFor();
      await into(page.locator('.th-gh-write').first());
    },
  ],
  [
    'pr-update-preview',
    'gh-open',
    async (page) => {
      await changesTab(page);
      await button(page, 'Update title and description').click();
      await page.getByLabel('Title', { exact: true }).fill('feat: add netMinor with input checks');
      await button(page, 'Preview update').click();
      await page.getByText('Waiting for you').waitFor();
      await into(page.locator('.th-gh-write').first());
    },
  ],
  [
    'rerun-preview',
    'gh-open',
    async (page) => {
      await changesTab(page);
      await button(page, 'Rerun failed jobs').click();
      await page.getByText('Waiting for you').waitFor();
      await into(page.locator('.th-gh-write').first());
    },
  ],
  [
    'comments',
    'gh-open',
    async (page) => {
      await changesTab(page);
      await into(region(page, 'Review comments'));
    },
  ],
  [
    'comments-sent',
    'gh-open',
    async (page) => {
      await changesTab(page);
      const comments = region(page, 'Review comments');
      await comments.getByRole('checkbox').nth(0).check();
      await comments.getByRole('checkbox').nth(2).check();
      await button(page, 'Send 2 to fixer').click();
      await page.getByText('2 comments sent to the fixer.').waitFor();
      await into(comments);
    },
  ],
  [
    'comments-moved',
    'gh-moved',
    async (page) => {
      await changesTab(page);
      await into(region(page, 'Review comments'));
    },
  ],
  [
    'reply-preview',
    'gh-open',
    async (page) => {
      await changesTab(page);
      const comments = region(page, 'Review comments');
      await comments.getByRole('button', { name: 'Reply' }).first().click();
      await comments
        .getByLabel('Reply to mira-k')
        .fill('Zero is what checkout shows today. I kept it and added a test for it.');
      await button(page, 'Preview reply').click();
      await page.getByText('Waiting for you').waitFor();
      await into(comments.locator('.th-gh-write'));
    },
  ],
  [
    'reply-done',
    'gh-open',
    async (page) => {
      await changesTab(page);
      const comments = region(page, 'Review comments');
      await comments.getByRole('button', { name: 'Reply' }).first().click();
      await comments
        .getByLabel('Reply to mira-k')
        .fill('Zero is what checkout shows today. I kept it and added a test for it.');
      await button(page, 'Preview reply').click();
      await button(page, 'Post reply').click();
      await comments.getByText('Done', { exact: true }).waitFor();
      await into(comments.locator('.th-gh-write'));
    },
  ],
  [
    'merge-waits-on-checks',
    'gh-open',
    async (page) => {
      await changesTab(page);
      await into(region(page, 'Merge'));
    },
  ],
  [
    'merge-head-moved',
    'gh-moved',
    async (page) => {
      await changesTab(page);
      await into(region(page, 'Merge'));
    },
  ],
  [
    'merge-ready',
    'gh-green',
    async (page) => {
      await changesTab(page);
      await into(region(page, 'Merge'));
    },
  ],
  [
    'merge-preview',
    'gh-green',
    async (page) => {
      await merging(page);
      await page.getByText('Waiting for you').waitFor();
      await into(region(page, 'Merge'));
    },
  ],
  [
    'merge-not-ready',
    'gh-blocked',
    async (page) => {
      await changesTab(page);
      await into(region(page, 'Merge'));
      await page.getByText(/^Branch protection blocks this merge/).waitFor();
    },
  ],
  [
    'merge-conflicts',
    'gh-conflict',
    async (page) => {
      await merging(page);
      await button(page, 'Resolve conflicts').waitFor();
      await into(region(page, 'Merge'));
    },
  ],
  [
    'merge-resolving',
    'gh-conflict',
    async (page) => {
      await merging(page);
      await button(page, 'Resolve conflicts').click();
      await page.getByText(/^The fixer resolves 1 file/).waitFor();
      await into(page.getByText(/^The merge with origin\/main waits in the copy/));
    },
  ],
  [
    'merge-unknown',
    'gh-merge-unknown',
    async (page) => {
      await merging(page);
      await button(page, 'Squash and merge c41f9a2').click();
      await page.getByText('Unknown', { exact: true }).waitFor();
      await into(region(page, 'Merge'));
    },
  ],
  [
    'merge-settle',
    'gh-merge-unknown',
    async (page) => {
      await merging(page);
      await button(page, 'Squash and merge c41f9a2').click();
      await page.getByText('Unknown', { exact: true }).waitFor();
      await button(page, 'Check').click();
      await button(page, 'I checked GitHub').click();
      await page.getByLabel('Mark as not sent').check();
      await page.getByLabel('Note').fill('PR #12 is still open and shows no merge.');
      await into(page.locator('.th-gh-settle'));
    },
  ],
  [
    'merge-settled',
    'gh-merge-unknown',
    async (page) => {
      await merging(page);
      await button(page, 'Squash and merge c41f9a2').click();
      await page.getByText('Unknown', { exact: true }).waitFor();
      await button(page, 'Check').click();
      await button(page, 'I checked GitHub').click();
      await page.getByLabel('Mark as not sent').check();
      await page.getByLabel('Note').fill('PR #12 is still open and shows no merge.');
      await button(page, 'Confirm').click();
      await page.getByText('Not sent', { exact: true }).waitFor();
      await into(region(page, 'Merge'));
    },
  ],
  [
    'merge-done',
    'gh-green',
    async (page) => {
      await merging(page);
      await button(page, 'Squash and merge c41f9a2').click();
      await page.getByText('Merged as 5a0e2d9, into main').waitFor();
    },
  ],
  ['plain-check', 'gh-plain', (page) => plainCheck(page, null)],
  ['plain-check-bad-base', 'gh-plain', (page) => plainCheck(page, 'Release/1.2', false)],
  ['plain-check-passed', 'gh-plain', (page) => plainCheck(page, 'main')],
  ['plain-check-refused', 'gh-plain', (page) => plainCheck(page, 'release/next')],
  // Two pushes to origin, which is not GitHub here, that have no settled result. The first one's
  // git is gone, and the second one's may still run. Both show under Writes with no result.
  [
    'plain-pushes',
    'gh-plain-pushes',
    async (page) => {
      await changesTab(page);
      await into(page.getByRole('region', { name: 'Writes with no result' }));
    },
  ],
  [
    'plain-pushes-settle',
    'gh-plain-pushes',
    async (page) => {
      await changesTab(page);
      await button(
        page,
        'Check the push of 9d3c7a1e5f2b to feat/net-minor-totals on origin',
      ).click();
      await button(
        page,
        'I checked origin for the push of 9d3c7a1e5f2b to feat/net-minor-totals on origin',
      ).click();
      await page.getByLabel('Mark as done on origin').check();
      await page.getByLabel('Note').fill('feat/net-minor-totals is at 9d3c7a1 on origin.');
      await into(page.locator('.th-gh-settle'));
    },
  ],
  [
    'plain-pushes-running',
    'gh-plain-pushes',
    async (page) => {
      await changesTab(page);
      await button(
        page,
        'Check the push of 2b7e4f9a0c3d to feat/net-minor-rounding on origin',
      ).click();
      await page
        .getByText('feat/net-minor-rounding is not on origin now.', { exact: false })
        .waitFor();
      await button(
        page,
        'I checked origin for the push of 2b7e4f9a0c3d to feat/net-minor-rounding on origin',
      ).click();
      await into(page.locator('.th-gh-settle'));
    },
  ],
  // A second Check that reads nothing new says so in its own row.
  [
    'plain-pushes-unchanged',
    'gh-plain-pushes',
    async (page) => {
      await changesTab(page);
      const check = button(
        page,
        'Check the push of 9d3c7a1e5f2b to feat/net-minor-totals on origin',
      );
      await check.click();
      await button(
        page,
        'I checked origin for the push of 9d3c7a1e5f2b to feat/net-minor-totals on origin',
      ).waitFor();
      await check.click();
      await page.getByText('CrewKite checked origin again. Nothing changed.').waitFor();
      await into(page.getByRole('region', { name: 'Writes with no result' }));
    },
  ],
  [
    'plain-pushes-settled',
    'gh-plain-pushes',
    async (page) => {
      await changesTab(page);
      await button(
        page,
        'Check the push of 9d3c7a1e5f2b to feat/net-minor-totals on origin',
      ).click();
      await button(
        page,
        'I checked origin for the push of 9d3c7a1e5f2b to feat/net-minor-totals on origin',
      ).click();
      await page.getByLabel('Mark as done on origin').check();
      await page.getByLabel('Note').fill('feat/net-minor-totals is at 9d3c7a1 on origin.');
      await button(
        page,
        'Confirm what you saw for the push of 9d3c7a1e5f2b to feat/net-minor-totals on origin',
      ).click();
      await page
        .getByText('You marked the push of feat/net-minor-totals as done on origin.')
        .waitFor();
      await into(page.getByRole('region', { name: 'Writes with no result' }));
    },
  ],
  // A pull request open for an earlier branch, with no result, shows apart from the current
  // branch's steps.
  [
    'held-elsewhere',
    'gh-held-elsewhere',
    async (page) => {
      await changesTab(page);
      await button(
        page,
        'Check the pull request from feat/net-minor-totals at 9d3c7a1e5f2b',
      ).click();
      await button(
        page,
        'I checked GitHub for the pull request from feat/net-minor-totals at 9d3c7a1e5f2b',
      ).click();
      await into(page.locator('.th-gh-settle'));
    },
  ],
  // A GitHub thread with an open pull request offers Merge and Check merge together.
  [
    'pr-check-merge',
    'gh-green',
    async (page) => {
      await changesTab(page);
      await into(page.getByRole('form', { name: 'Merge check' }));
    },
  ],
];
// The narrow window keeps the inspector beside a thread a third as wide.
const githubNarrow = [
  'push-confirm',
  'pr-proposed',
  'pr-open',
  'comments',
  'merge-preview',
  'plain-check-passed',
];

// The Work tab. Each step opens it on a work- preview state.
const slices = (page) => page.getByRole('list', { name: 'Slices' });
const workTab = async (page) => {
  await inspector('Work')(page);
  await slices(page).waitFor();
};
const workStates = [
  ['queued', 'work-queued', workTab],
  ['running', 'work-running', workTab],
  ['dependency-blocked', 'work-blocked', workTab],
  ['finished', 'work-finished', workTab],
  [
    'keyboard',
    'work-running',
    async (page) => {
      await workTab(page);
      await slices(page).getByRole('button').first().focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
    },
  ],
  [
    'held-release',
    'work-held',
    async (page) => {
      await inspector('Work')(page);
      await page.getByRole('button', { name: 'Release the thread' }).click();
      await page.getByRole('textbox', { name: 'What you checked' }).waitFor();
    },
  ],
];
const workNarrow = ['running', 'dependency-blocked'];

// The named states of the screens the checks, dependency, writing rule and feedback work touched.
// A state whose control is missing fails its step, and the run names it at the end.
// Only the page's own scroll area moves. The preview banner makes the window one line taller than
// the app, so the window itself stays where it is.
const atTop = async (locator) => {
  await locator.evaluate((element) => {
    element.scrollIntoView({ block: 'start' });
    document.scrollingElement?.scrollTo(0, 0);
  });
  await locator.page().waitForTimeout(200);
};
const providerCard = (family) => async (page) => {
  await settingsTab(page, 'Providers');
  await atTop(page.locator(`#st-card-${family}`));
};
const rulesCard = (page) =>
  page
    .locator('section.st-card')
    .filter({ has: page.getByRole('heading', { name: 'Writing rules' }) });
const rules = async (page) => {
  await settingsTab(page, 'Rules');
  await atTop(rulesCard(page));
};
const rulesPreviewed = async (page) => {
  await rules(page);
  await rulesCard(page).getByRole('button', { name: 'Preview', exact: true }).click();
  await page.getByRole('heading', { name: /rules block in AGENTS\.md/ }).waitFor();
  await atTop(page.getByRole('heading', { name: 'Export' }));
};
const feedback = async (page) => {
  await settingsTab(page, 'General');
  await page.getByRole('button', { name: 'Send feedback' }).click();
  await page
    .getByLabel('What happened')
    .fill('The Work tab kept the stale line after I installed.');
  await page.getByLabel('App version').check();
  await atTop(page.getByRole('heading', { name: 'Feedback' }));
};
const accepting = async (page) => {
  await inspector('Changes')(page);
  await button(page, 'Accept to branch').click();
  await page.waitForTimeout(300);
  await into(page.locator('form.th-changes'));
};
const checksCard = async (page) => {
  await page.getByRole('region', { name: 'Checks' }).waitFor();
  await into(page.getByRole('region', { name: 'Checks' }));
};
const tabTo = async (locator) => {
  await locator.focus();
  await locator.page().keyboard.press('Shift+Tab');
  await locator.page().keyboard.press('Tab');
};
// The Checks card in the thread offers the same button, so these reach the Work tab's own.
const workPrepare = (page) =>
  page
    .getByRole('region', { name: 'Blocked by' })
    .getByRole('button', { name: 'Prepare dependencies' });
const prepared = async (page) => {
  await workTab(page);
  await workPrepare(page).click();
  // The Checks card and the Work tab share one Prepare, so both show how it ended.
  await page
    .getByText(/^Dependencies prepared/)
    .first()
    .waitFor();
};
// The way from a connected provider to the first accepted change: the welcome's last step, and
// the reply that edited a file once its permission is answered.
const welcome = async (page) => {
  await settingsTab(page, 'General');
  await page.getByRole('button', { name: 'Show the welcome again' }).click();
  for (let step = 0; step < 3; step++) await button(page, 'Continue').click();
  await page.getByRole('heading', { name: 'Start with a message' }).waitFor();
};
const replied = async (page) => {
  // The queued message would start a new turn once this one ends.
  await page.getByRole('button', { name: /^Remove/ }).click();
  await page.getByRole('button', { name: /^Allow once/ }).click();
  await page.getByText(/^All three tests pass/).waitFor();
  await page.waitForTimeout(400);
};
// Accounts: each provider card's Accounts section, from none to a checked API connection or a
// second account, Forget's question in place, and Use API billing on the Crew tab's roles.
const accountsSection = (page, family) => page.locator(`#st-card-${family} .st-accounts`);
const connectionsSettings = async (page, family = 'openai') => {
  await settingsTab(page, 'Providers');
  await atTop(accountsSection(page, family));
};
const connectionAdded = (family, label) => async (page) => {
  const id = family.toLowerCase();
  await connectionsSettings(page, id);
  const section = accountsSection(page, id);
  await section.getByLabel('Label', { exact: true }).fill(label);
  await section.getByRole('button', { name: 'Add API connection' }).click();
  await section.getByRole('button', { name: 'Copy the sign-in line' }).waitFor();
  await atTop(section);
};
const connectionChecked = (family, label, outcome) => async (page) => {
  const id = family.toLowerCase();
  await connectionAdded(family, label)(page);
  const section = accountsSection(page, id);
  await section.getByRole('button', { name: 'Check sign-in' }).click();
  await section.getByText(outcome).first().waitFor();
  await atTop(section);
};
const secondAccount = (family) => (page) => connectionsSettings(page, family);
const secondDuplicate = async (page) => {
  await connectionsSettings(page, 'openai');
  const section = accountsSection(page, 'openai');
  await section.getByRole('button', { name: 'Check sign-in' }).click();
  await section.getByText('This account is already connected.').waitFor();
  await atTop(section);
};
const limitCard = async (page) => {
  const card = page.getByRole('region', { name: 'Every provider in this set reached its limit' });
  await card.waitFor();
  await into(card);
};
const roleChoices = async (page) => {
  await inspector('Crew')(page);
  await page.getByRole('combobox', { name: 'Builder: Use API billing' }).click();
  await page.getByRole('option', { name: 'Client work (Anthropic)' }).waitFor();
};
// The handoff frames drive one empty thread on OpenAI, whose window is used up in the preview, so a
// first message stops on its limit. Each frame adds one step, in the order a short demo plays them.
const handoffRequest = async (page) => {
  await page
    .getByRole('textbox', { name: 'Message', exact: true })
    .fill('Add netMinor to net.mjs and reject negative input.');
};
const handoffLimit = async (page) => {
  await handoffRequest(page);
  await button(page, 'Send').click();
  const offer = page.getByRole('region', { name: 'Continue on another provider' });
  await offer.getByRole('button', { name: /^Continue on Anthropic/ }).waitFor();
  await into(offer);
};
const handoffContinued = async (page) => {
  await handoffLimit(page);
  await page.getByRole('button', { name: /^Continue on Anthropic/ }).click();
  await page.getByText(/^Continued on Anthropic/).waitFor();
};
const handoffDone = async (page) => {
  await handoffContinued(page);
  await page.getByText(/This is a scripted reply from Anthropic/).waitFor();
  await page.waitForTimeout(400);
};
// The plan card with lanes on both account sets, before Run and after (ADR 0077).
const planCardShown = async (page) => {
  const card = page.getByRole('region', { name: 'Plan', exact: true });
  await card.waitFor();
  await card.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(200);
};
const laneSetFocused = async (page) => {
  await planCardShown(page);
  const lane = page.getByRole('group', { name: 'Account set for slice 3' });
  await lane.getByRole('button', { name: 'Set 1' }).focus();
  await page.keyboard.press('Tab');
};

const touched = [
  ['handoff-01-request', 'handoff', handoffRequest],
  ['handoff-02-limit', 'handoff', handoffLimit],
  ['handoff-03-continued', 'handoff', handoffContinued],
  ['handoff-04-done', 'handoff', handoffDone],
  ['welcome-last-step', 'onboarding', welcome],
  ['reply-edited', 'onboarding', replied],
  ['provider-fresh', 'provider-fresh', providerCard('openai')],
  ['provider-stale', 'provider-stale', providerCard('openai')],
  ['provider-stale-google', 'provider-stale', providerCard('google')],
  ['provider-blocked', 'provider-blocked', providerCard('google')],
  ['provider-sign-in', 'provider-sign-in', providerCard('anthropic')],
  ['client-none', 'client-none', providerCard('openai')],
  ['client-untrusted', 'client-untrusted', providerCard('openai')],
  ['client-app-copy', 'client-app-copy', providerCard('openai')],
  ['client-fetched', 'client-fetched', providerCard('openai')],
  ['client-signed-in', 'client-signed-in', providerCard('openai')],
  ['changes-folder-gone', 'changes-folder-gone', inspector('Changes')],
  ['check-preparing', 'accept-preparing', accepting],
  ['check-running', 'accept-running', accepting],
  ['check-passed', 'accept-passed', accepting],
  ['check-failed', 'accept-failed', accepting],
  ['check-owner-unknown', 'accept-unknown', accepting],
  ['check-mutated', 'accept-mutated', accepting],
  ['check-preparation-stale', 'accept-stale', accepting],
  ['checks-card-stale', 'work-blocked', checksCard],
  ['graph-queued', 'work-queued', workTab],
  ['graph-running', 'work-running', workTab],
  ['graph-dependency-blocked', 'work-blocked', workTab],
  ['graph-finished', 'work-finished', workTab],
  ['graph-prepared', 'work-blocked', prepared],
  ['plan-sets-proposed', 'accounts-plan', planCardShown],
  ['plan-sets-focus', 'accounts-plan', laneSetFocused],
  ['plan-sets-running', 'accounts-plan-running', planCardShown],
  ['rules-settings', 'rules', rules],
  ['rules-export-preview', 'rules', rulesPreviewed],
  [
    'rules-stale-preview',
    'rules-stale',
    async (page) => {
      await rulesPreviewed(page);
      await page.getByRole('button', { name: 'Write file' }).click();
      await page.getByText(/changed since the preview/).waitFor();
    },
  ],
  ['feedback-preview', 'feedback', feedback],
  ['connections-empty', 'connections', connectionsSettings],
  ['connections-sign-in', 'connections', connectionAdded('OpenAI', 'Team key')],
  [
    'connections-ready',
    'connections',
    connectionChecked('OpenAI', 'Team key', 'Ready. The client reports API billing.'),
  ],
  [
    'connections-mismatch',
    'connections-mismatch',
    connectionChecked('Anthropic', 'Client work', /^This folder is signed in to an Anthropic/),
  ],
  ['connections-console-line', 'connections', connectionAdded('Anthropic', 'Client work')],
  [
    'connections-console-signed-out',
    'connections-console',
    connectionChecked('Anthropic', 'Client work', /^Anthropic account 1 now reads signed out/),
  ],
  [
    'connections-forget',
    'connections-ready',
    async (page) => {
      await connectionsSettings(page);
      await button(page, 'Forget').first().click();
      await page.getByText(/^Forget OpenAI API billing\?/).waitFor();
    },
  ],
  ['accounts-added', 'accounts-added', secondAccount('openai')],
  ['accounts-ready', 'accounts-ready', secondAccount('openai')],
  ['accounts-capped', 'accounts-capped', secondAccount('anthropic')],
  ['accounts-unknown', 'accounts-unknown', secondAccount('openai')],
  ['accounts-disconnected', 'accounts-disconnected', secondAccount('anthropic')],
  ['accounts-mismatch', 'accounts-mismatch', secondAccount('anthropic')],
  ['accounts-duplicate', 'accounts-duplicate', secondDuplicate],
  ['accounts-crew', 'accounts-hand', inspector('Crew')],
  [
    'accounts-set-two',
    'accounts-set-two',
    async (page) => {
      await page.getByRole('group', { name: 'Account set' }).waitFor();
    },
  ],
  ['accounts-paused', 'accounts-paused', limitCard],
  ['accounts-paused-wait', 'accounts-paused-wait', limitCard],
  ['role-api-billing-choices', 'connections-ready', roleChoices],
  [
    'role-api-billing-assigned',
    'connections-ready',
    async (page) => {
      await roleChoices(page);
      await page.getByRole('option', { name: 'Client work (Anthropic)' }).click();
      await page.getByText('Provider charges may apply.').first().waitFor();
    },
  ],
  // Usage stops: the Crew tab's roles and its stop section, the crew pill with the next send's
  // forecast under the box, and the plan card's forecast above Run plan.
  [
    'usage-stops-roles',
    'usage-stops',
    async (page) => {
      await inspector('Crew')(page);
      await page.getByRole('group', { name: 'Reviewer: Anthropic usage stop' }).waitFor();
    },
  ],
  [
    'usage-stops-crew',
    'usage-stops',
    async (page) => {
      await inspector('Crew')(page);
      await page.getByText(/^No history yet for Google/).waitFor();
      // The automatic handoff switch sits just above, so the shot shows the two together.
      await page
        .getByText('Continue on another provider when a limit is reached')
        .evaluate((node) => node.scrollIntoView({ block: 'start' }));
    },
  ],
  [
    'usage-stops-composer',
    'usage-stops',
    async (page) => {
      await page
        .getByRole('textbox', { name: 'Message', exact: true })
        .fill('Cover netMinor with a property test.');
      await page.getByText(/of OpenAI's .* window per send/).waitFor();
    },
  ],
  [
    'usage-stops-plan',
    'usage-stops',
    async (page) => {
      const lines = page.getByRole('list', { name: 'Usage forecast' });
      await lines.waitFor();
      await lines.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    },
  ],
  // Keyboard focus: the first rule switch, a feedback box and the Prepare action, each reached by
  // Tab so the ring is the one a keyboard sees.
  [
    'focus-rules-switch',
    'rules',
    async (page) => {
      await rules(page);
      await tabTo(rulesCard(page).getByRole('switch').first());
    },
  ],
  [
    'focus-feedback',
    'feedback',
    async (page) => {
      await feedback(page);
      await tabTo(page.getByLabel('Operating system'));
    },
  ],
  [
    'focus-prepare',
    'work-blocked',
    async (page) => {
      await workTab(page);
      await tabTo(workPrepare(page));
    },
  ],
  [
    'focus-connection-copy',
    'connections',
    async (page) => {
      await connectionAdded('OpenAI', 'Team key')(page);
      await tabTo(page.getByRole('button', { name: 'Copy the sign-in line' }));
    },
  ],
];
// The provider rail with one or two accounts on OpenAI and Anthropic. Each shot waits for the
// rail's lines and then focuses the right cell of OpenAI, so its hover sentence shows. The Google
// and Grok pair is in every state, so a change to it shows in all of them.
const railStates = [
  'rail-one',
  'rail-two-sub',
  'rail-sub-api',
  'rail-two-api',
  'rail-api-only',
  'rail-signed-out',
  'rail-credit',
  'rail-local-running',
  'rail-local-long',
  'rail-local-empty',
  'rail-local-off',
];
const railState = async (page) => {
  await page.locator('.rail-usage .rail-line').first().waitFor();
};
for (const name of railStates) touched.push([name, name, railState]);
touched.push([
  'rail-two-sub-focus',
  'rail-two-sub',
  async (page) => {
    await railState(page);
    await page.locator('.rail-usage .rail-split').nth(1).locator('.rail-line').last().focus();
  },
]);
// API budgets: each state puts one API connection beside the OpenAI sign-in, a half cell, and
// one alone on Anthropic, a full line. The limit and cap states also show the thread's card, the
// warning and cap states the budget lines in Settings, and one shot has keyboard focus on the
// budget field.
const budgetStates = [
  'budget-none',
  'budget-under',
  'budget-warning',
  'budget-limit',
  'budget-cap',
  'budget-estimate',
  'budget-unreported',
];
const budgetCard = async (page) => {
  await railState(page);
  const card = page.getByRole('region', { name: /^API (budget|cap) reached$/ });
  await card.waitFor();
  await into(card);
};
for (const name of budgetStates)
  touched.push([
    `rail-${name}`,
    name,
    name === 'budget-limit' || name === 'budget-cap' ? budgetCard : railState,
  ]);
touched.push(
  [
    'rail-budget-unreported-hover',
    'budget-unreported',
    async (page) => {
      await railState(page);
      await page.locator('.rail-usage .rail-line[data-kind="api"]').last().focus();
    },
  ],
  [
    'rail-budget-limit-half-hover',
    'budget-limit',
    async (page) => {
      await railState(page);
      await page.locator('.rail-usage .rail-split .rail-line[data-kind="api"]').focus();
    },
  ],
  [
    'budget-limit-raise',
    'budget-limit',
    async (page) => {
      await budgetCard(page);
      await button(page, 'Raise budget').click();
      await page.getByLabel('New monthly budget for Client work in dollars').waitFor();
    },
  ],
  ['budget-settings-warning', 'budget-warning', connectionsSettings],
  [
    'budget-settings-cap',
    'budget-cap',
    async (page) => {
      await settingsTab(page, 'Providers');
      await atTop(page.locator('#st-card-api-cap'));
    },
  ],
  [
    'focus-budget-field',
    'budget-under',
    async (page) => {
      await connectionsSettings(page);
      const field = accountsSection(page, 'openai').getByLabel('Monthly budget');
      await field.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await tabTo(field);
    },
  ],
);
// The smallest window the app allows.
const touchedNarrow = [
  ...railStates,
  'handoff-01-request',
  'handoff-02-limit',
  'handoff-03-continued',
  'handoff-04-done',
  'plan-sets-proposed',
  'plan-sets-focus',
  'plan-sets-running',
  ...budgetStates.map((name) => `rail-${name}`),
  'rail-budget-unreported-hover',
  'budget-settings-warning',
  'usage-stops-crew',
  'provider-sign-in',
  'check-failed',
  'check-preparation-stale',
  'graph-dependency-blocked',
  'rules-export-preview',
  'feedback-preview',
  'connections-sign-in',
  'connections-mismatch',
  'connections-console-line',
  'connections-console-signed-out',
  'role-api-billing-assigned',
];

// The Captain page's named states. Off, nothing in the rail names it, and Settings turns it on.
const captain =
  (step = async () => {}) =>
  async (page) => {
    await page.getByRole('button', { name: 'Captain', exact: true }).click();
    await page.getByRole('region', { name: 'Every project' }).waitFor();
    await step(page);
  };
const suggested = (page, name) => page.getByRole('region', { name });
const captainStates = [
  ['settings-off', 'settings', (page) => settingsTab(page, 'Captain')],
  [
    'settings-on',
    'captain-empty',
    async (page) => {
      await settingsTab(page, 'Captain');
      await page.getByRole('switch', { name: 'docs-site' }).click();
    },
  ],
  ['empty', 'captain-empty', captain()],
  ['answer', 'captain-answer', captain()],
  [
    'unsent',
    'captain-answer',
    async (page) => {
      await settingsTab(page, 'Captain');
      await page.getByRole('switch', { name: 'docs-site' }).click();
      await captain(async () => {
        await page.getByText('Captain no longer sends this one').scrollIntoViewIfNeeded();
      })(page);
    },
  ],
  ['running', 'captain-running', captain()],
  ['limit', 'captain-limit', captain()],
  ['held', 'captain-held', captain()],
  [
    'moved',
    'captain-moved',
    captain(async (page) => {
      const card = suggested(page, 'Message to Move webhooks to the new queue');
      await card.getByRole('button', { name: 'Send', exact: true }).click();
      await card.getByRole('button', { name: 'Send anyway' }).waitFor();
      await card.scrollIntoViewIfNeeded();
    }),
  ],
  [
    'sent',
    'captain-answer',
    captain(async (page) => {
      const card = suggested(page, 'Message to Move webhooks to the new queue');
      await card.getByRole('button', { name: 'Send', exact: true }).click();
      await card.getByText('Sent', { exact: true }).waitFor();
      await suggested(page, 'Retry failed invoice emails')
        .getByRole('button', { name: 'Dismiss' })
        .click();
      await card.scrollIntoViewIfNeeded();
    }),
  ],
  [
    'started',
    'captain-answer',
    captain(async (page) => {
      await page.getByRole('button', { name: 'Open in New thread' }).click();
      await page.getByRole('textbox', { name: 'Message' }).waitFor();
    }),
  ],
  [
    'asked',
    'captain-empty',
    captain(async (page) => {
      await page.getByRole('button', { name: 'What needs me first, and why?' }).click();
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Open in New thread' }).waitFor();
    }),
  ],
];

// The Recipes page's named states. Each opens the page from the rail and then takes its step.
const openRecipes = (page) => page.getByRole('button', { name: 'Recipes', exact: true }).click();
const recipe =
  (step = async () => {}) =>
  async (page) => {
    await openRecipes(page);
    await page.getByRole('heading', { name: 'Steps' }).waitFor();
    await step(page);
  };
const editRecipe = async (page) => {
  await page.getByRole('spinbutton', { name: 'Most slices' }).fill('6');
  await page.getByRole('button', { name: 'Add check' }).click();
  await page.getByRole('textbox', { name: 'Check 3 command' }).fill('pnpm build');
};
const reviewRecipe = async (page) => {
  await editRecipe(page);
  await page.getByRole('button', { name: 'Review changes' }).click();
  await page.getByRole('heading', { name: 'Review changes' }).waitFor();
};
const saveRecipe = (waitFor) => async (page) => {
  await reviewRecipe(page);
  await page.getByRole('button', { name: /^Save version/ }).click();
  await page.getByText(waitFor).first().waitFor();
};
const schedules = (step) => async (page) => {
  await openRecipes(page);
  await page.getByRole('tab', { name: 'Loops' }).click();
  await step(page);
};
const resultsView = (step) => async (page) => {
  await openRecipes(page);
  await page.getByRole('tab', { name: 'Results' }).click();
  await step(page);
};
const recipeStates = [
  [
    'empty',
    'recipes-empty',
    async (page) => {
      await openRecipes(page);
      await page.getByText('No recipes in this project yet.').waitFor();
    },
  ],
  ['clean', 'recipes-clean', recipe()],
  ['edited', 'recipes-clean', recipe(editRecipe)],
  [
    'problem',
    'recipes-clean',
    recipe(async (page) => {
      await page.getByRole('combobox', { name: 'Starts' }).click();
      await page.getByRole('option', { name: 'Every' }).click();
      await page.getByRole('button', { name: 'Review changes' }).click();
      await page.getByText('A loop needs a run limit.').first().waitFor();
    }),
  ],
  ['review', 'recipes-clean', recipe(reviewRecipe)],
  ['review-schedule', 'recipes-schedule', recipe(reviewRecipe)],
  ['saved', 'recipes-clean', recipe(saveRecipe(/Saved version 5\./))],
  ['stale', 'recipes-stale', recipe(saveRecipe(/saved again as version 5 while you edited/))],
  ['refused', 'recipes-refused', recipe(saveRecipe(/changed on disk since the last save/))],
  ['changed-edits', 'recipes-moved', recipe(saveRecipe(/changed on disk since the last save/))],
  [
    'reverted',
    'recipes-clean',
    recipe(async (page) => {
      await page.getByRole('spinbutton', { name: 'Most slices' }).fill('6');
      await page.getByRole('button', { name: 'Review changes' }).click();
      await page.getByRole('button', { name: 'Revert' }).click();
      await page.getByText('Nothing differs from version 4.', { exact: true }).waitFor();
    }),
  ],
  [
    'forget-edits',
    'recipes-clean',
    recipe(async (page) => {
      await editRecipe(page);
      await page.getByRole('button', { name: 'Forget this recipe' }).click();
      await page.getByText('Your unsaved changes go with it.').waitFor();
    }),
  ],
  [
    'run',
    'recipes-clean',
    recipe(async (page) => {
      await page.getByRole('button', { name: 'Run', exact: true }).click();
      await page
        .getByRole('textbox', { name: 'Request' })
        .fill('Clamp the discount at zero and add a test for it.');
    }),
  ],
  [
    'version',
    'recipes-clean',
    recipe(async (page) => {
      await page.getByRole('combobox', { name: 'Version' }).click();
      await page.getByRole('option', { name: /^3,/ }).click();
      await page.getByText('Version 3 of 4. Read only.').waitFor();
    }),
  ],
  [
    'report',
    'recipes-clean',
    recipe(async (page) => {
      await page.getByRole('button', { name: /Audit report/ }).click();
      await page.getByText('End with the report.').waitFor();
    }),
  ],
  [
    'new',
    'recipes-clean',
    recipe(async (page) => {
      await page.getByRole('button', { name: 'New recipe' }).click();
      await page.getByText('Not saved yet').waitFor();
    }),
  ],
  [
    'leave',
    'recipes-clean',
    recipe(async (page) => {
      await editRecipe(page);
      await page.getByRole('button', { name: /Audit report/ }).click();
      await page.getByRole('button', { name: 'Keep editing' }).waitFor();
    }),
  ],
  [
    'keyboard',
    'recipes-clean',
    recipe(async (page) => {
      await page.getByRole('button', { name: /Build and review/ }).focus();
      await page.keyboard.press('ArrowDown');
    }),
  ],
  ['not-ready', 'recipes-not-ready', recipe()],
  ['unrecorded', 'recipes-unrecorded', recipe()],
  ['changed', 'recipes-changed', recipe()],
  [
    'changed-file',
    'recipes-changed',
    recipe(async (page) => {
      await page.getByRole('button', { name: "Review the file's version" }).click();
      await page.getByText("This is the file's version, read only.").waitFor();
    }),
  ],
  ['missing', 'recipes-missing', recipe()],
  [
    'invalid',
    'recipes-invalid',
    async (page) => {
      await openRecipes(page);
      await page
        .getByText(/no longer reads as a recipe/)
        .first()
        .waitFor();
    },
  ],
  ['schedule', 'recipes-schedule', recipe()],
  ['paused', 'recipes-paused', recipe()],
  ['stopped', 'recipes-stopped', recipe()],
  [
    'schedules',
    'recipes-schedules',
    schedules(async (page) => {
      await page.getByRole('button', { name: 'Open Build and review' }).waitFor();
    }),
  ],
  [
    'schedules-empty',
    'recipes-schedules-empty',
    schedules(async (page) => {
      await page.getByText('No loops. Give a recipe a trigger to add one.').waitFor();
    }),
  ],
  [
    'schedules-refused',
    'recipes-schedules-refused',
    schedules(async (page) => {
      await page.getByRole('button', { name: 'Resume Nightly fixes' }).click();
      await page
        .getByText('The recipe file changed on disk. Review it and save, then try again.')
        .waitFor();
    }),
  ],
  [
    'schedules-other',
    'recipes-schedules',
    schedules(async (page) => {
      await page.getByRole('button', { name: 'Open Dependency bumps' }).click();
      await page.getByText(/could not read this project's recipes/).waitFor();
    }),
  ],
  [
    'results',
    'recipes-results',
    resultsView(async (page) => {
      await page.getByRole('heading', { name: 'By role and model' }).waitFor();
    }),
  ],
  [
    'results-export',
    'recipes-results',
    resultsView(async (page) => {
      await page.getByRole('button', { name: 'Export JSON' }).click();
      await page.getByText('Wrote 43 records to crewkite-results.json.').waitFor();
    }),
  ],
  [
    'results-export-cancelled',
    'recipes-results-cancelled',
    resultsView(async (page) => {
      await page.getByRole('button', { name: 'Export JSON' }).click();
      await page.waitForTimeout(300);
    }),
  ],
  [
    'results-export-failed',
    'recipes-results-failed',
    resultsView(async (page) => {
      await page.getByRole('button', { name: 'Export JSON' }).click();
      await page.getByText('The file could not be written there. Choose another place.').waitFor();
    }),
  ],
  [
    'results-empty',
    'recipes-results-empty',
    resultsView(async (page) => {
      await page.getByText('No results yet. They start with the next plan run.').waitFor();
    }),
  ],
  [
    'draft',
    'work-finished',
    async (page) => {
      await workTab(page);
      await page.getByRole('button', { name: 'Save as recipe' }).click();
      await page.getByText(/^Drafted from/).waitFor();
    },
  ],
];
// The Harness card's named states. Each opens Settings and waits until every row has read.
const setupCard = (line) => async (page) => {
  await settingsTab(page, 'Harness');
  const card = page.locator('section[aria-labelledby="settings-harness"]');
  await card.getByText(line).waitFor();
  await page.waitForFunction(
    () => !document.querySelector('.st-setup')?.textContent?.includes('Reading.'),
  );
  // Only the settings column scrolls, so the rail stays where it is.
  await card.evaluate((node) => {
    const column = node.closest('.settings-page');
    if (column)
      column.scrollTop +=
        node.getBoundingClientRect().top - column.getBoundingClientRect().top - 16;
  });
};
const setupStates = [
  ['setup-full', 'setup-full', setupCard(/steps recorded/)],
  ['setup-partial', 'setup-partial', setupCard(/Could not be read/)],
  ['setup-empty', 'setup-empty', setupCard('No loops.')],
];
// Each Settings section of both scopes, named scope-section, Providers scrolled under the strip,
// a scope and a section reached with the arrow keys, and every section at the smallest window.
const tabShot = (name) => async (page) => {
  await settingsTab(page, name);
  await page.waitForTimeout(300);
};
const settled = async (page) =>
  page.waitForFunction(
    () => !document.querySelector('.st-setup')?.textContent?.includes('Reading.'),
  );
const settingsSections = [
  ['app-providers', 'provider-fresh', tabShot('Providers')],
  ['app-crews', 'settings', tabShot('Crews')],
  ['app-captain', 'settings', tabShot('Captain')],
  ['app-rules', 'settings', tabShot('Rules')],
  ['app-tools', 'settings', tabShot('Tools')],
  ['app-general', 'settings', tabShot('General')],
  [
    'project-harness',
    'setup-full',
    async (page) => {
      await tabShot('Harness')(page);
      await settled(page);
    },
  ],
  ['project-context', 'setup-full', tabShot('Context')],
  [
    'project-usage',
    'settings',
    async (page) => {
      await tabShot('Usage')(page);
      await page.getByRole('region', { name: 'Usage analytics' }).waitFor();
    },
  ],
];
const settingsStates = [
  ...settingsSections,
  [
    'app-providers-scrolled',
    'provider-fresh',
    async (page) => {
      await tabShot('Providers')(page);
      await page.locator('.settings-page').evaluate((node) => node.scrollBy(0, 1400));
      await page.waitForTimeout(200);
    },
  ],
  [
    'keyboard-scope',
    'setup-full',
    async (page) => {
      await tabShot('Providers')(page);
      await page.getByRole('tab', { name: 'App', exact: true }).focus();
      await page.keyboard.press('ArrowRight');
      await page.getByRole('tab', { name: 'Project', selected: true }).waitFor();
      await settled(page);
    },
  ],
  [
    'keyboard-section',
    'settings',
    async (page) => {
      await tabShot('Providers')(page);
      await page.getByRole('tab', { name: 'Providers', exact: true }).focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.getByRole('tab', { name: 'Rules', selected: true }).waitFor();
    },
  ],
  // The thread inspector shares the tab style, so one shot shows its tabs unchanged.
  ['inspector-tabs', 'work-queued', inspector('Work')],
];
// The Graphs card and the flow charts. Each state starts on a running plan with the Balanced graph
// and a recipe whose saved version sets a graph of its own.
const graphsCard = (page) => page.locator('section[aria-labelledby="settings-graphs"]');
// The section strip stays at the top of the settings column, so the card scrolls to just under it.
const underStrip = async (page) => {
  await graphsCard(page).evaluate((node) => {
    const column = node.closest('.settings-page');
    const strip = column?.querySelector('.st-nav');
    if (column && strip)
      column.scrollTop +=
        node.getBoundingClientRect().top - strip.getBoundingClientRect().bottom - 12;
  });
  await page.waitForTimeout(200);
};
const graphsList = async (page) => {
  await settingsTab(page, 'Harness');
  await graphsCard(page).getByRole('heading', { name: 'Split by difficulty' }).waitFor();
  await underStrip(page);
};
const graphOpen = (name) => async (page) => {
  await graphsList(page);
  await page.getByRole('button', { name: `Open ${name}`, exact: true }).click();
  await underStrip(page);
};
const threadGraph = (page) => page.getByRole('region', { name: 'Graph: Balanced' });
const inThread = async (page) => {
  await threadGraph(page).waitFor();
  await threadGraph(page).evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(200);
};
const graphStates = [
  ['graphs-list', 'graphs-running', graphsList],
  [
    'graphs-unsupported',
    'graphs-running',
    async (page) => {
      await graphsList(page);
      await graphsCard(page)
        .getByRole('heading', { name: 'Pipeline', exact: true })
        .evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(200);
    },
  ],
  ['graph-full-builtin', 'graphs-running', graphOpen('Balanced')],
  ['graph-full-recipe', 'graphs-running', graphOpen('Split by difficulty')],
  ['graph-thread-live', 'graphs-running', inThread],
  ['graph-thread-stopped', 'graphs-stopped', inThread],
  ['graph-thread-manual', 'graphs-manual', inThread],
  // A step's button with the keyboard's focus ring. Shift sets keyboard modality and opens nothing.
  [
    'graph-thread-focus',
    'graphs-running',
    async (page) => {
      await inThread(page);
      await threadGraph(page).locator('.gc-hit').first().focus();
      await page.keyboard.press('Shift');
    },
  ],
  // The inspector takes its share of the window, so the thread's chart is at its narrowest.
  [
    'graph-thread-narrowest',
    'graphs-running',
    async (page) => {
      await inspector('Work')(page);
      await inThread(page);
    },
  ],
  [
    'graph-full-live',
    'graphs-running',
    async (page) => {
      await threadGraph(page).getByRole('button', { name: 'Open full size' }).click();
      await graphsCard(page)
        .getByRole('heading', { name: /the plan in/ })
        .waitFor();
      await underStrip(page);
    },
  ],
];
const recipeNarrow = [
  'empty',
  'clean',
  'schedule',
  'paused',
  'problem',
  'review-schedule',
  'changed',
  'changed-file',
  'unrecorded',
  'version',
  'new',
  'leave',
  'run',
  'stale',
  'changed-edits',
  'reverted',
  'draft',
  'schedules',
  'schedules-empty',
  'schedules-refused',
  'results',
  'results-empty',
];

const browser = await chromium.launch(
  process.env.CREWKITE_CHROMIUM ? { executablePath: process.env.CREWKITE_CHROMIUM } : {},
);
async function open(theme, query, viewport, options = {}) {
  const context = await browser.newContext({ viewport, ...options });
  const page = await context.newPage();
  await page.addInitScript((mode) => {
    try {
      localStorage.setItem('crewkite-theme-mode', mode);
    } catch {}
  }, theme);
  await page.goto(`http://127.0.0.1:${port}/index.html?preview=1${query}`);
  await page.getByText('Preview data', { exact: true }).waitFor();
  return { context, page };
}
try {
  if (mode === 'design') {
    const wide = { width: 1440, height: 900 };
    const runs = [
      ...states.flatMap(([name, state, step, options]) =>
        ['dark', 'light'].map((theme) => [`${name}-${theme}`, state, step, theme, wide, options]),
      ),
      ...narrow.flatMap(([name, state, step]) =>
        ['dark', 'light'].map((theme) => [
          `${name}-${theme}`,
          state,
          step,
          theme,
          { width: 640, height: 900 },
        ]),
      ),
    ].filter(([name]) => name.startsWith(only));
    for (const [name, state, step, theme, viewport, options] of runs) {
      const { context, page } = await open(theme, `&state=${state}`, viewport, options);
      await page.waitForTimeout(400);
      await step(page);
      // The pointer rests outside the window, so no hover state lands in the shot.
      await page.mouse.move(viewport.width - 1, viewport.height - 1);
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(output, `${name}.png`), animations: 'disabled' });
      await context.close();
    }
    console.log(`Wrote ${runs.length} design states to ${output}`);
  } else if (mode === 'github' || mode === 'work') {
    const [named, narrowNames, label] =
      mode === 'github' ? [githubStates, githubNarrow, 'GitHub'] : [workStates, workNarrow, 'Work'];
    const sizes = [
      ['', { width: 1440, height: 900 }],
      ['narrow-', { width: 960, height: 900 }],
    ];
    const runs = sizes
      .flatMap(([prefix, viewport]) =>
        named
          .filter(([name]) => !prefix || narrowNames.includes(name))
          .flatMap(([name, state, step]) =>
            ['dark', 'light'].map((theme) => [
              `${prefix}${name}-${theme}`,
              state,
              step,
              theme,
              viewport,
            ]),
          ),
      )
      .filter(([name]) => name.startsWith(only));
    for (const [name, state, step, theme, viewport] of runs) {
      const { context, page } = await open(theme, `&state=${state}`, viewport);
      await page.waitForTimeout(400);
      await step(page);
      await page.mouse.move(viewport.width - 1, viewport.height - 1);
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(output, `${name}.png`), animations: 'disabled' });
      await context.close();
    }
    console.log(`Wrote ${runs.length} ${label} states to ${output}`);
  } else if (
    mode === 'states' ||
    mode === 'recipes' ||
    mode === 'setup' ||
    mode === 'settings' ||
    mode === 'graphs' ||
    mode === 'captain'
  ) {
    // The Recipes page turns to one column under 960, so its narrow shots sit below that.
    const [states, narrow, small] =
      mode === 'recipes'
        ? [recipeStates, recipeNarrow, { width: 900, height: 900 }]
        : mode === 'setup'
          ? [setupStates, setupStates.map(([name]) => name), { width: 900, height: 900 }]
          : mode === 'settings'
            ? [settingsStates, settingsSections.map(([name]) => name), { width: 1080, height: 700 }]
            : mode === 'graphs'
              ? [graphStates, graphStates.map(([name]) => name), { width: 1080, height: 700 }]
              : mode === 'captain'
                ? [captainStates, captainStates.map(([name]) => name), { width: 1080, height: 700 }]
                : [touched, touchedNarrow, { width: 1080, height: 700 }];
    const sizes = [
      ['', { width: 1440, height: 900 }],
      // The settings mode's small size is the smallest window the app allows, and its names say so.
      [['settings', 'graphs', 'captain'].includes(mode) ? 'smallest-' : 'narrow-', small],
      // The smallest window the app allows keeps the list beside a one-column recipe.
      ...(mode === 'recipes' || mode === 'setup'
        ? [['smallest-', { width: 1080, height: 700 }]]
        : []),
    ];
    const runs = sizes
      .flatMap(([prefix, viewport]) =>
        states
          .filter(([name]) => !prefix || narrow.includes(name))
          .flatMap(([name, state, step]) =>
            ['dark', 'light'].map((theme) => [
              `${prefix}${name}-${theme}`,
              state,
              step,
              theme,
              viewport,
            ]),
          ),
      )
      .filter(([name]) => name.startsWith(only));
    const failed = [];
    for (const [name, state, step, theme, viewport] of runs) {
      const { context, page } = await open(theme, `&state=${state}`, viewport);
      // A missing control fails its state in seconds, so one gap does not hold the run.
      page.setDefaultTimeout(8000);
      try {
        await page.waitForTimeout(400);
        await step(page);
        await page.mouse.move(viewport.width - 1, viewport.height - 1);
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(output, `${name}.png`), animations: 'disabled' });
      } catch (error) {
        failed.push(`${name}: ${error.message.split('\n')[0]}`);
      } finally {
        await context.close();
      }
    }
    console.log(`Wrote ${runs.length - failed.length} states to ${output}`);
    if (failed.length) {
      console.log(`Not written:\n${failed.join('\n')}`);
      process.exitCode = 1;
    }
  } else {
    const { context, page } = await open('dark', '', { width: 1440, height: 900 });
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(output, 'thread.png'), animations: 'disabled' });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(output, 'settings.png'), animations: 'disabled' });
    await context.close();
    console.log(`Wrote thread.png and settings.png to ${output}`);
  }
} finally {
  await browser.close();
  server.close();
}
