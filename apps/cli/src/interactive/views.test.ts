import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import type { ChatPlanState, Event } from '@crewkite/contracts';
import { createElement as h, type ReactElement } from 'react';
import {
  initialThreadState,
  reduceThread,
  threadItems,
} from '../../../desktop/src/renderer/thread/thread-state.ts';
import { connectChat } from '../chat/connect.ts';
import { startScriptedController } from '../scripted-controller.ts';
import { defaultSettings } from '../settings.ts';

// Ink picks its colour level when it loads. The views decide colour through the palette, so the
// test asks for full colour and checks that NO_COLOR leaves none.
process.env.FORCE_COLOR = '3';
const { renderToString } = await import('ink');
const views = await import('./views.ts');
const { clientLine, gaugeHex, palette } = await import('./theme.ts');
const { modelList } = await import('./pickers.ts');

const esc = String.fromCharCode(27);
const plain = (text: string) => stripVTControlCharacters(text).replace(/[ \t]+$/gm, '');
const rgb = (hex: string) =>
  `38;2;${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(';')}m`;

const plan: ChatPlanState = {
  planId: 'plan-1',
  orchestratorTurnId: 'trn_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  goal: 'Clamp the discount and cover it with tests',
  phase: 'proposed',
  slices: [
    {
      id: 1,
      title: 'Clamp the discount',
      difficulty: 'medium',
      depends: [],
      readOnly: false,
      status: 'queued',
      assignment: { family: 'anthropic', model: 'fixture-model', reason: 'Builder model.' },
      candidates: [
        { family: 'anthropic', model: 'fixture-model', reason: 'Builder model.' },
        { family: 'local', model: 'fixture-local', reason: 'Fits the Local room.' },
      ],
      turnId: null,
    },
    {
      id: 2,
      title: 'Add the tests',
      difficulty: 'easy',
      depends: [1],
      readOnly: false,
      status: 'not-run',
      assignment: null,
      candidates: [],
      turnId: null,
    },
  ],
};

test('each interactive view draws a scripted thread in colour and without it under NO_COLOR', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, [
    [
      { kind: 'tool', callId: 'read-1', toolKind: 'read', title: 'Read net.mjs' },
      { kind: 'tool', callId: 'read-2', toolKind: 'read', title: 'Read net.test.mjs' },
      { kind: 'text', itemId: 'plan', chunks: ['## Plan\n\n', '- clamp **the discount**\n'] },
      { kind: 'permission', requestId: 'edit-1', question: 'Edit net.mjs?' },
      {
        kind: 'tool',
        callId: 'edit-1',
        toolKind: 'edit',
        title: 'Edit net.mjs',
        write: { path: 'net.mjs', content: 'export const net = 1;\n' },
      },
      { kind: 'text', itemId: 'done', chunks: ['Done.'] },
    ],
  ]);
  const client = await connectChat(home);
  t.after(() => client.transport.close());
  const project = await client.send('RegisterProject', { path: repository });
  const task = await client.createThread((project.entity as { id: string }).id, 'Clamp it');
  const catalog = await client.readCatalog();
  const before = await client.readThread(task.id);

  // Follow the stream into the renderer's thread state until the edit asks.
  let state = reduceThread(initialThreadState(task.id), { type: 'loaded', read: before });
  const asked = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  await client.transport.subscribe(before.cursor, (event: Event) => {
    state = reduceThread(state, { type: 'events', events: [event] });
    if (event.type === 'agent.event' && event.payload.type === 'permission.requested')
      asked.resolve();
    if (event.type === 'chat.thread' && state.turnMeta && event.payload.activeTurnId === null)
      if (Object.values(state.turnMeta).some((turn) => turn.state === 'done')) settled.resolve();
  });
  await client.sendMessage({
    taskId: task.id,
    text: 'Clamp it',
    selection: { family: 'anthropic', model: 'fixture-model', effort: 'default' },
  });
  await asked.promise;
  const waiting = threadItems(state);
  await client.resolvePermission(task.id, Object.keys(state.turns)[0], 'edit-1', 'allow-once');
  await settled.promise;
  const done = threadItems(state);
  const changes = await client.readChanges(task.id);
  // The CLI publishes only the list it read. A listing that no longer matches is refused.
  assert.equal(
    (await client.accept(task.id, 'feat/clamp', undefined, 'f'.repeat(64))).reason,
    'listing-changed',
  );
  assert.equal(
    (await client.accept(task.id, 'feat/clamp', undefined, changes.listing)).outcome,
    'applied',
  );
  const accepted = (await client.readThread(task.id)).thread;
  const crew = {
    name: 'Tandem',
    members: [
      {
        role: 'builder' as const,
        selection: {
          family: 'anthropic' as const,
          model: 'fixture-model',
          effort: 'default' as const,
        },
      },
      {
        role: 'reviewer' as const,
        selection: { family: 'local' as const, model: 'fixture-local', effort: 'default' as const },
      },
    ],
  };
  const now = Date.parse('2026-10-28T12:00:00.000Z');
  const stale = {
    families: catalog.families.map((entry) =>
      entry.family === 'anthropic'
        ? {
            ...entry,
            readAt: '2026-10-28T10:00:00.000Z',
            // Read two hours ago with its reset still ahead. A reading past its reset shows no
            // percent at all, so it would draw no gauge to dot.
            remaining: entry.remaining.map((window) => ({
              ...window,
              percent: 30,
              resetsAt: '2026-10-29T00:00:00.000Z',
            })),
          }
        : entry,
    ),
  };
  // Two side questions where they were asked: one answered, one Local refused.
  const answered = done.find((item) => item.kind === 'turn');
  assert(answered?.kind === 'turn');
  const refusal = 'This request takes 9,120 tokens of the Local model.';
  const sides: typeof done = [
    { kind: 'side', key: 'side:a', question: 'Where is net used?', attempts: [answered.turn] },
    {
      kind: 'side',
      key: 'side:b',
      question: 'Why zero?',
      attempts: [
        {
          ...answered.turn,
          id: 'trn_01ARZ3NDEKTSV4RRFFQ69G5FB0',
          blocks: [],
          status: 'failed',
          failure: {
            stage: 'prompt',
            kind: 'protocol',
            message: refusal,
            providerMessage: null,
            method: null,
            code: null,
            resetsAt: null,
            nextAction: 'Shorten it.',
          },
        },
      ],
    },
  ];
  const rows = (items: typeof done, colors: ReturnType<typeof palette>) =>
    h(views.ThreadRows, {
      items,
      thread: accepted,
      colors,
      width: 96,
      frame: 0,
      animation: 'off',
      showThinking: false,
      tryWith: () => [],
    });

  const cases: {
    name: string;
    view: (colors: ReturnType<typeof palette>) => ReactElement;
    shows: (string | RegExp)[];
    columns?: number;
  }[] = [
    {
      name: 'large wordmark',
      view: (colors) => h(views.Wordmark, { columns: 100, colors }),
      // The kite's panels meet along the spar and the crossbar with no gap, and the letters use
      // half and quadrant blocks.
      shows: ['▗▟████▙▖', '▗▟████████▙▖', '▝██████████▘', ' ▗▄███▄▖', '▐██▀▀▀', '▝▜█▄▄▟█▄▄▌'],
    },
    {
      name: 'small wordmark',
      view: (colors) => h(views.Wordmark, { columns: 50, colors }),
      shows: ['▗▟▙▖', '▜██▛  CrewKite', ' ▜▛'],
      columns: 50,
    },
    {
      name: 'thread with a fold, Markdown and an open permission',
      view: (colors) => rows(waiting, colors),
      shows: [
        '› Clamp it',
        'Read 2 files',
        'Plan',
        '• clamp the discount',
        '[1] Allow once',
        '[2] Deny',
        'Thread policy: Ask each time',
      ],
    },
    {
      name: 'the terminal keeps the command, the choice and the rule that allowed it',
      view: (colors) => {
        const ask = answered.turn.blocks.find((block) => block.kind === 'permission');
        assert(ask);
        const approved = {
          ...ask,
          callId: null,
          question: 'Run?',
          detail: 'git status',
          answeredBy: 'policy' as const,
        };
        const cancelled = { ...ask, id: 'permission:later', choice: 'cancelled' };
        const blocks = [approved, cancelled];
        return rows([{ ...answered, turn: { ...answered.turn, blocks } }], colors);
      },
      shows: ['git status', 'Allow once', 'Allowed by the Permissions policy', 'Not run.'],
    },
    {
      name: 'only successful calls share a check in the terminal',
      view: (colors) => {
        const tool = answered.turn.blocks.find((block) => block.kind === 'tool');
        assert(tool);
        const blocks = (['ok', 'ok', 'error', 'running'] as const).map((status, index) => ({
          ...tool,
          id: `tool:${index}`,
          title: `Command ${index}`,
          toolKind: 'command' as const,
          status,
        }));
        return rows([{ ...answered, turn: { ...answered.turn, blocks, ended: false } }], colors);
      },
      shows: ['2 commands', '✗ Command 2', '… Command 3'],
    },
    {
      name: 'thread after the answer',
      view: (colors) => rows(done, colors),
      shows: ['Answered: Allow once', '✓ Edit net.mjs', 'Done.'],
    },
    {
      name: 'side questions where they were asked',
      view: (colors) => rows(sides, colors),
      shows: [
        'Side question · Anthropic · fixture-model · answered',
        '› Where is net used?',
        'Done.',
        'Side question · Anthropic · fixture-model · refused',
        '› Why zero?',
        refusal,
      ],
    },
    {
      name: 'changes with the diff and the accepted branch',
      view: (colors) =>
        h(views.ChangesView, {
          changes,
          selected: 0,
          thread: accepted,
          status: null,
          message: null,
          colors,
          width: 96,
        }),
      shows: [
        'Changes (1 file)',
        'net.mjs',
        '+export const net = 1;',
        'Accepted on feat/clamp',
        'P Push',
      ],
    },
    {
      name: 'crew',
      view: (colors) =>
        h(views.CrewView, {
          thread: { ...accepted, crew, flightMode: 'balanced' },
          colors,
          choices: [
            { id: 'preset:Solo', name: 'Solo', hint: 'The builder only.' },
            { id: 'preset:Tandem', name: 'Tandem', hint: 'A builder and a reviewer.' },
            { id: 'saved:crew-a', name: 'Review heavy', hint: 'Builder, Challenger. Glide.' },
          ],
          defaultId: 'saved:crew-a',
          selected: 2,
        }),
      shows: [
        'Crew: Tandem',
        /builder\s+A fixture-model/,
        /reviewer\s+L fixture-local/,
        'Flight mode: Balanced',
        'Crews',
        /2 Tandem\s+current/,
        /› 3 Review heavy\s+default\s+Builder, Challenger\. Glide\./,
        'Enter or 1-9 apply a crew',
      ],
    },
    {
      name: 'model list grouped by family with effort',
      view: (colors) => {
        const current = { family: 'anthropic', model: 'model-a', effort: 'high' } as const;
        return h(views.ModelListView, {
          groups: modelList(catalog, current, ''),
          selected: 1,
          current,
          filter: '',
          colors,
        });
      },
      shows: [
        'A Anthropic',
        /model-a\s+Scripted model A\s+low \[high\]\s+current/,
        '› model-b',
        'Left, Right effort',
      ],
    },
    {
      name: 'model list with a filter that matches nothing',
      view: (colors) =>
        h(views.ModelListView, {
          groups: modelList(catalog, null, 'none'),
          selected: 0,
          current: null,
          filter: 'none',
          colors,
        }),
      shows: ['Models  matching none', 'No connected model matches.'],
    },
    {
      name: 'plan card in Balanced',
      view: (colors) => h(views.PlanCardView, { plan, flight: 'balanced', colors }),
      shows: [
        'Plan ready. Check where each slice goes',
        '1. Queued',
        '2. Not run',
        'Local fixture-local (Fits',
        'R Run plan',
        'C Cancel',
      ],
    },
    {
      name: 'plan card after a stop',
      view: (colors) =>
        h(views.PlanCardView, { plan: { ...plan, phase: 'stopped' }, flight: 'manual', colors }),
      shows: ['Plan stopped: 0 of 2 slices done.', 'Runs after slice 1', '1-8 Run one slice'],
    },
    {
      name: 'settings with provider cards and a dotted stale gauge',
      view: (colors) =>
        h(views.SettingsView, {
          catalog: stale,
          settings: defaultSettings(),
          field: 0,
          status: null,
          nowMs: now,
          colors,
        }),
      shows: ['Theme', 'A Anthropic  Connected', '┅┅', '30% left', 'Not configured'],
    },
    {
      name: 'thread list',
      view: (colors) =>
        h(views.ThreadListView, {
          threads: [
            {
              id: task.id,
              projectId: task.projectId,
              title: 'Clamp it',
              state: 'draft',
              waitingReason: null,
              revision: 0,
              runId: null,
              next: null,
              chatActivity: 'waiting',
            },
          ],
          selected: 0,
          colors,
          complete: true,
        }),
      shows: ['Threads', '? Clamp it'],
    },
    {
      name: 'help',
      view: (colors) => h(views.HelpView, { settings: defaultSettings(), colors }),
      shows: ['Ctrl+T', '/accept branch', '/prompt name'],
    },
  ];
  for (const row of cases) {
    const colored = renderToString(row.view(palette('dark', true)), {
      columns: row.columns ?? 100,
    });
    const bare = renderToString(row.view(palette('dark', false)), { columns: row.columns ?? 100 });
    for (const expected of row.shows) {
      if (typeof expected === 'string')
        assert.ok(plain(colored).includes(expected), `${row.name}: ${expected}\n${plain(colored)}`);
      else assert.match(plain(colored), expected, row.name);
    }
    assert.equal(plain(bare), plain(colored), `${row.name}: NO_COLOR keeps the shape`);
    assert.ok(
      !bare.includes(`${esc}[38;`) && !bare.includes(`${esc}[48;`),
      `${row.name}: NO_COLOR draws no colour`,
    );
  }

  // The kite panels and the gauge take the desktop's colours: bright green when full, yellow by 60
  // percent, orange at 40 and deep red at empty.
  const wordmark = renderToString(
    h(views.Wordmark, { columns: 100, colors: palette('dark', true) }),
    { columns: 100 },
  );
  for (const panel of ['#40b0a8', '#e87860', '#4850a8', '#e0b860'])
    assert.ok(wordmark.includes(rgb(panel)));
  // Every drawn cell is a half or quadrant block, so the art has twice the resolution of whole
  // blocks, and the large mark fits the width that picks it.
  const art = plain(wordmark).split('\n');
  assert.ok(
    art.every((line) => /^[ ▀▄▌▐▖▗▘▝▚▞▙▛▜▟█]*$/u.test(line)),
    plain(wordmark),
  );
  const { LARGE_WORDMARK_COLUMNS } = await import('./brand.ts');
  assert.ok(Math.max(...art.map((line) => line.length)) < LARGE_WORDMARK_COLUMNS);
  // Each kite row is one run of cells in at most two panel colours, one each side of the spar.
  const kiteRows = wordmark.split('\n').slice(0, 6);
  for (const row of kiteRows) {
    const inks = row
      .split(`${esc}[38;2;`)
      .slice(1)
      .map((part) => [part.slice(0, part.indexOf('m')), part.slice(part.indexOf('m') + 1)])
      .filter(([, text]) => text.split(esc)[0].trim() !== '')
      .map(([colour]) => colour);
    assert.ok(inks.length > 0 && new Set(inks).size <= 2, row);
  }
  assert.equal(gaugeHex(100), '#21ab38');
  assert.equal(gaugeHex(85), '#70b620');
  assert.equal(gaugeHex(60), '#d9b412');
  assert.equal(gaugeHex(40), '#e9820c');
  assert.equal(gaugeHex(0), '#8f1414');
  const fresh = renderToString(
    h(views.UsageLine, {
      catalog: { families: [{ ...stale.families[1], readAt: '2026-10-28T11:30:00.000Z' }] },
      nowMs: now,
      colors: palette('dark', true),
    }),
    { columns: 100 },
  );
  assert.ok(fresh.includes(rgb(gaugeHex(30))) && plain(fresh).includes('██░░░░░░'));

  // The spinner turns with full animation and stays still when reduced or off.
  const spin = (frame: number, animation: 'full' | 'reduced' | 'off') =>
    renderToString(
      h(views.Spinner, { frame, animation, colors: palette('dark', true), label: 'Working' }),
    );
  assert.notEqual(spin(0, 'full'), spin(1, 'full'));
  assert.equal(spin(0, 'reduced'), spin(1, 'reduced'));
  assert.equal(spin(2, 'off'), spin(3, 'off'));
});

test('the terminal client line keeps the fix and leaves out the desktop card buttons', () => {
  const fetchAction = "Fetch CrewKite's own client";
  assert.equal(
    clientLine({
      message: `The client was not found on this computer. Install it with the vendor's installer, then press Check again. Or press ${fetchAction} to fetch the newest published build into CrewKite's own folder.`,
      fetchAction,
    }),
    "The client was not found on this computer. Install it with the vendor's installer.",
  );
});

test('a project choice shows its scope and end time before the person answers', () => {
  const reason = 'All threads in Demo Shop until 15:00. Choose Ask each time again to clear it.';
  const view = renderToString(
    h(views.PermissionPrompt, {
      block: {
        kind: 'permission',
        id: 'permission:settings',
        requestId: 'settings',
        callId: null,
        question: 'Let OpenAI use these files?',
        files: { paths: ['.codex/config.toml'], whole: true },
        detail: null,
        reason,
        choice: null,
        options: [
          { id: 'project', kind: 'allow-project', label: 'Allow for this project until 3 January' },
          { id: 'deny', kind: 'deny', label: 'Deny' },
        ],
      },
      colors: palette('dark', false),
      focused: true,
      policy: 'ask',
    }),
    { columns: 100 },
  );
  assert.ok(plain(view).includes(reason));
});
