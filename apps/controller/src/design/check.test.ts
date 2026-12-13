import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type {
  ChatThreadRead,
  ChatTurn,
  CommandResult,
  DesignEnforcement,
  DesignFinding,
  DesignSystem,
  Event,
  Task,
} from '@crewkite/contracts';
import { type ChatScriptStep, createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import type { Controller } from '../commands/controller.ts';
import { git } from '../host/source.ts';
import { setup } from '../store/controller-fixture.ts';

const selection = { family: 'openai', model: 'fixture-model', effort: 'default' } as const;
const px = (value: number) => ({
  $type: 'dimension' as const,
  $value: { value, unit: 'px' as const },
});
const system: DesignSystem = {
  schema: 1,
  tokens: {
    color: { accent: { $type: 'color', $value: '#2f6feb' } },
    type: { ui: { $type: 'fontFamily', $value: ['Inter', 'sans-serif'] } },
    spacing: { '2': px(4), '4': px(8), '6': px(12) },
    radius: { '2': px(4) },
    shadow: {},
    motion: {},
  },
  components: [],
  rules: [],
};
const reply = (text: string): ChatScriptStep[] => [{ kind: 'text', itemId: 'r', chunks: [text] }];
const listOf = (result: CommandResult) => {
  assert(result.data?.kind === 'design-findings', result.next);
  return result.data.findings;
};

function next(controller: Pick<Controller, 'store'>, match: (event: Event) => boolean) {
  return new Promise<Event>((resolve) => {
    const stop = controller.store.subscribe((event) => {
      if (!match(event)) return;
      stop();
      resolve(event);
    });
  });
}

/**
 * A project whose base commit holds src/base.css with a raw color, a saved design system in the
 * given enforcement, and a thread after one turn. Tests then write the scratch copy the way a
 * provider edit would.
 */
async function project(
  t: TestContext,
  turns: ChatScriptStep[][],
  enforcement: DesignEnforcement = 'refuse',
) {
  const adapter = createScriptedChatAdapter({ family: 'openai', turns });
  const context = await setup(t, {
    chatAdapters: new Map([['openai', adapter]]),
    identity: { name: 'Fixture owner', email: 'owner@example.invalid' },
  });
  const { controller, command, source, draft } = context;
  mkdirSync(join(source.directory, 'src'));
  writeFileSync(
    join(source.directory, 'src/base.css'),
    '.page {\n  color: #ff0000;\n  gap: var(--gap);\n}\n',
  );
  git(source.directory, ['add', '--', 'src/base.css']);
  git(source.directory, ['commit', '-qm', 'fixture'], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-10-15T18:00:00Z',
  });
  const { projectId } = draft.payload as { projectId: string };
  const task = (await controller.execute(draft, 'local-owner')).entity as Task;
  const run = (name: string, payload: object) =>
    controller.execute(command(name, payload, task.revision), 'local-owner');
  const read = (name: string, payload: object) =>
    controller.execute(command(name, payload), 'local-owner');
  const save = (body: DesignSystem, expectedVersion: number) =>
    controller.execute(
      command(
        'SaveDesignSystem',
        { projectId, path: 'design-system.json', body, expectedVersion, confirm: 'explicit' },
        0,
      ),
      'local-owner',
    );
  assert.equal((await save(system, 0)).outcome, 'applied');
  // A first save starts in report, so only another mode needs the switch.
  if (enforcement !== 'report')
    assert.equal(
      (
        await controller.execute(
          command('SetDesignEnforcement', { projectId, enforcement }, 0),
          'local-owner',
        )
      ).outcome,
      'applied',
    );
  const done = next(
    controller,
    (event) => event.type === 'chat.turn' && (event.payload as ChatTurn).state === 'done',
  );
  await run('SendChatMessage', { taskId: task.id, text: 'Style the card.', selection });
  await done;
  const scratch = adapter.requests[0]?.scratch.directory as string;
  const write = (text: string) => writeFileSync(join(scratch, 'src/card.css'), text);
  const check = async () => listOf(await run('RunDesignCheck', { taskId: task.id }));
  const by = (findings: DesignFinding[], found: string) =>
    findings.find((finding) => finding.found === found)?.id as string;
  return { controller, adapter, task, run, read, save, write, check, by, projectId };
}

test('the design check reports values in changed files with file, line, rule and nearest token, and fails on a changed file it cannot read', {
  timeout: 30000,
}, async (t) => {
  const { controller, task, read, write, check } = await project(t, [reply('Built the card.')]);
  // The changed file declares an alias that only the unchanged base file reads with a spacing
  // property, so the alias is caught only when the whole copy goes to the scanner.
  const card = ':root {\n  --gap: 13px;\n}\n.card {\n  padding: 10px;\n  color: #2f6fea;\n}\n';
  write(card);

  const findings = await check();
  assert.deepEqual(
    findings.map(({ file, line, rule, found, nearestToken, state }) => ({
      file,
      line,
      rule,
      found,
      nearestToken,
      state,
    })),
    [
      {
        file: 'src/card.css',
        line: 2,
        rule: 'off-scale-spacing',
        found: '13px',
        nearestToken: 'spacing.6',
        state: 'open',
      },
      {
        file: 'src/card.css',
        line: 5,
        rule: 'off-scale-spacing',
        found: '10px',
        nearestToken: 'spacing.6',
        state: 'open',
      },
      {
        file: 'src/card.css',
        line: 6,
        rule: 'raw-color',
        found: '#2f6fea',
        nearestToken: 'color.accent',
        state: 'open',
      },
    ],
  );
  const listed = await read('ReadDesignFindings', { taskId: task.id });
  assert.deepEqual(listOf(listed), findings);
  assert.equal(
    listed.data?.kind === 'design-findings' && listed.data.versionHash,
    controller.store.designSystem(task.projectId)?.versionHash,
  );

  // Past 1 MiB the file is not read, and past 64 nested levels the scanner skips it. Either way its
  // findings stay as they were, the run cannot pass, and the run names the file.
  write(`${card}/*${'x'.repeat(1024 * 1024)}*/\n`);
  assert.deepEqual(await check(), findings);
  write(`${card}.deep {\n  padding: ${'calc('.repeat(65)}1px${')'.repeat(65)};\n}\n`);
  assert.deepEqual(await check(), findings);
  const thread = (await read('ReadChatThread', { taskId: task.id })).data as ChatThreadRead;
  const unread = {
    label: 'Design system',
    trigger: 'manual',
    status: 'failed',
    reason:
      '3 values go around the design system. 1 changed file was too large or unreadable and not checked.',
    named: ['Not checked: src/card.css'],
  };
  assert.deepEqual(
    thread.thread.checks?.runs.map(({ label, trigger, status, reason, tail }) => ({
      label,
      trigger,
      status,
      reason,
      named: tail.match(/^Not checked: .*$/gm),
    })),
    [
      {
        label: 'Design system',
        trigger: 'manual',
        status: 'failed',
        reason: '3 values go around the design system.',
        named: null,
      },
      unread,
      unread,
    ],
  );
  // The thread never read its project checks, so the first run read them for the list beside it.
  assert.notEqual(thread.thread.checks?.detectedAt ?? null, null);
});

test('allow once covers only the value it was given for, and findings sent to the fixer ride on one fixer turn', {
  timeout: 30000,
}, async (t) => {
  // The fixer folds both rules into one: the padding is fixed, and one of the two blues is gone.
  const fixed = '.note {\n  padding: var(--space-6);\n  margin: 13px;\n  color: #2f6fea;\n}\n';
  const { controller, adapter, task, run, read, write, check, by } = await project(t, [
    reply('Built the card.'),
    reply('Tightened the card.'),
    [
      {
        kind: 'tool',
        callId: 'w',
        toolKind: 'edit',
        title: 'Write src/card.css',
        write: { path: 'src/card.css', content: fixed },
      },
      ...reply('Fixed the padding.'),
    ],
    reply('The margin stays for now.'),
    reply('Clean.\nFindings: 0'),
  ]);
  write(
    '.card {\n  padding: 10px;\n  margin: 13px;\n  color: #2f6fea;\n}\n.note {\n  color: #2f6fea;\n}\n',
  );
  const findings = await check();
  const resolve = (found: string, action: string, reason?: string) =>
    run('ResolveDesignFinding', {
      findingId: by(findings, found),
      action,
      ...(reason ? { reason } : {}),
    });

  assert.equal((await resolve('#2f6fea', 'allow-once')).reason, 'invalid-command');
  const allowed = await resolve('#2f6fea', 'allow-once', 'The client keeps this blue.');
  assert.deepEqual(
    listOf(allowed).map(({ found, state, reason }) => ({ found, state, reason })),
    [
      { found: '10px', state: 'open', reason: null },
      { found: '13px', state: 'open', reason: null },
      { found: '#2f6fea', state: 'allowed', reason: 'The client keeps this blue.' },
      { found: '#2f6fea', state: 'open', reason: null },
    ],
  );
  for (const found of ['10px', '13px', '10px'])
    assert.equal((await resolve(found, 'send-to-fixer')).outcome, 'applied');

  const finished = next(
    controller,
    (event) =>
      event.type === 'conversation.entry' &&
      /^Crew (finished|stopped)/.test((event.payload as { text: string }).text),
  );
  await run('ConfigureChatThread', {
    taskId: task.id,
    crew: {
      name: 'Pair',
      members: [
        { role: 'builder', selection },
        { role: 'reviewer', selection },
      ],
    },
    flightMode: 'glide',
  });
  await run('SendChatMessage', { taskId: task.id, text: 'Tighten the card.', selection });
  // The gate after each write fails on the values left, and the second fix is the last.
  assert.equal(
    ((await finished).payload as { text: string }).text,
    'Crew finished: 1 review round, 2 fixes. Checks: Changed CSS, TSX and JSX files against version 1 (failed), Changed CSS, TSX and JSX files against version 1 (failed), Changed CSS, TSX and JSX files against version 1 (failed). Log in the thread.',
  );
  const fixers = adapter.requests.filter((request) => request.role === 'fixer');
  const listed = (index: number) => fixers[index]?.prompt.match(/^- src\/card\.css:.*$/gm);
  assert.equal(fixers.length, 2);
  // The gate after the builder sends the open blue on with the two the person sent, and leaves
  // the allowed blue alone. Each rides on the one fixer turn once.
  assert.deepEqual(listed(0), [
    '- src/card.css:2: spacing off the scale 10px. Use spacing.6.',
    '- src/card.css:3: spacing off the scale 13px. Use spacing.6.',
    '- src/card.css:7: raw color #2f6fea. Use color.accent.',
  ]);
  // The fix leaves one blue, on the allowed line, and the check cannot tell which one went. So the
  // allowance resolves, and the blue left goes to the fixer again with the margin.
  assert.deepEqual(listed(1), [
    '- src/card.css:3: spacing off the scale 13px. Use spacing.6.',
    '- src/card.css:4: raw color #2f6fea. Use color.accent.',
  ]);
  assert.deepEqual(
    listOf(await read('ReadDesignFindings', { taskId: task.id })).map(
      ({ found, line, state, reason }) => ({ found, line, state, reason }),
    ),
    [
      { found: '13px', line: 3, state: 'sent', reason: null },
      { found: '#2f6fea', line: 4, state: 'sent', reason: null },
    ],
  );
});

// Claim: a save settles a finding whose value the new version holds in any combination of modes,
// one only two non-default contexts reach included, and leaves a literal the old version held open.
test('saving a version that newly holds a found value marks that finding updated', {
  timeout: 30000,
}, async (t) => {
  const { controller, task, run, read, save, write, check, by } = await project(t, [
    reply('Built the card.'),
  ]);
  write(
    '.card {\n  color: #123456;\n  border-color: rgb(18 52 86);\n  border-radius: 6px;\n  background: #2f6feb;\n}\n',
  );
  const findings = await check();
  const checked = controller.store.designSystem(task.projectId)?.versionHash;
  const drafted = await run('ResolveDesignFinding', {
    findingId: by(findings, '#123456'),
    action: 'update-system',
  });
  assert.match(
    listOf(drafted).find((finding) => finding.found === '#123456')?.reason ?? '',
    /^Draft open\./,
  );

  const brand = { $type: 'color', $value: '#123456' } as const;
  const tokens = { ...system.tokens, color: { ...system.tokens.color, brand } };
  // Compact density keeps brand beta's radius. Its default context sets another, and density
  // applies after brand, so 6px shows only where brand beta and compact density meet.
  const modifiers = {
    brand: { default: 'acme', contexts: { acme: {}, beta: { radius: { '2': px(6) } } } },
    density: {
      default: 'comfortable',
      contexts: { comfortable: { radius: { '2': px(5) } }, compact: {} },
    },
  } as const;
  assert.equal((await save({ ...system, schema: 2, tokens, modifiers }, 1)).outcome, 'applied');
  const listed = await read('ReadDesignFindings', { taskId: task.id });
  // The literal equal to a token that version 1 already held stays open: its fix is to use it.
  assert.deepEqual(
    listOf(listed).map(({ found, state, reason, versionHash }) => ({
      found,
      state,
      reason,
      versionHash,
    })),
    [
      {
        found: '#123456',
        state: 'updated',
        reason: 'Version 2 holds this value as color.brand.',
        versionHash: checked,
      },
      {
        found: 'rgb(18 52 86)',
        state: 'updated',
        reason: 'Version 2 holds this value as color.brand.',
        versionHash: checked,
      },
      {
        found: '6px',
        state: 'updated',
        reason: 'Version 2 holds this value as radius.2.',
        versionHash: checked,
      },
      { found: '#2f6feb', state: 'open', reason: null, versionHash: checked },
    ],
  );
  assert.equal(listed.data?.kind === 'design-findings' && listed.data.versionHash, checked);
});

// Claim: enforcement decides what a design finding holds back. Off runs no design check at the gate
// or at Accept. Report records the finding and says so, and the chain and Accept go on. A finding
// the person sends in report still starts the fixer. Refuse fails the gate, sends the finding to
// the fixer and refuses Accept. Whatever was recorded, the project's findings read lists it.
test('off checks nothing, report shows findings without holding anything, and refuse holds the gate and Accept', {
  timeout: 90000,
}, async (t) => {
  const reported =
    "Design system: 1 value goes around the design system. Enforcement is Report, so the chain goes on and the findings wait in the thread's Design tab.";
  const sent = 'Design system: The fixer runs on the findings sent to it.';
  const spent =
    'Design system: The findings sent to the fixer are still there after 2 fixes, so the chain goes on.';
  const cases: [
    DesignEnforcement,
    string[],
    [string, string][],
    string,
    string | undefined,
    boolean?,
  ][] = [
    ['off', [], [], 'applied', undefined],
    ['report', [reported], [['#ff0000', 'open']], 'applied', undefined],
    [
      'report',
      [reported, sent, reported, sent, reported, spent],
      [['#ff0000', 'sent']],
      'applied',
      undefined,
      true,
    ],
    [
      'refuse',
      [
        'Checks failed: Design system. The fixer runs on their output.',
        'Checks failed: Design system. The fixer runs on their output.',
        'Checks failed: Design system. They still fail after 2 fixes, so the chain goes on.',
      ],
      [['#ff0000', 'sent']],
      'blocked',
      'design-system-findings',
    ],
  ];
  for (const [enforcement, lines, findings, accepted, reason, send] of cases) {
    const fixes = enforcement === 'refuse' || send ? 2 : 0;
    const { controller, adapter, task, run, read, write, check, projectId } = await project(
      t,
      [
        reply('Built the card.'),
        reply('Tightened the card.'),
        ...(fixes ? [reply('Left it.'), reply('Left it.')] : []),
        reply('Clean.\nFindings: 0'),
      ],
      enforcement,
    );
    write('.card {\n  color: #ff0000;\n}\n');
    if (send) {
      const [finding] = await check();
      const sentOne = await run('ResolveDesignFinding', {
        findingId: finding?.id,
        action: 'send-to-fixer',
      });
      assert.equal(sentOne.outcome, 'applied');
    }
    const finished = next(
      controller,
      (event) =>
        event.type === 'conversation.entry' &&
        /^Crew (finished|stopped)/.test((event.payload as { text: string }).text),
    );
    await run('ConfigureChatThread', {
      taskId: task.id,
      crew: {
        name: 'Pair',
        members: [
          { role: 'builder', selection },
          { role: 'reviewer', selection },
        ],
      },
      flightMode: 'glide',
    });
    await run('SendChatMessage', { taskId: task.id, text: 'Tighten the card.', selection });
    await finished;
    const thread = (await read('ReadChatThread', { taskId: task.id })).data as ChatThreadRead;
    assert.deepEqual(
      thread.messages.flatMap((message) =>
        message.author.kind === 'system' && /^(Checks|Design system)/.test(message.text)
          ? [message.text]
          : [],
      ),
      lines,
      enforcement,
    );
    assert.equal(
      adapter.requests.filter((request) => request.role === 'fixer').length,
      fixes,
      enforcement,
    );
    assert.deepEqual(
      listOf(await read('ReadDesignFindings', { taskId: task.id })).map(({ found, state }) => [
        found,
        state,
      ]),
      findings,
      enforcement,
    );
    // The project's own read lists the same rows, so the Findings page needs no thread.
    const all = await read('ReadProjectDesignFindings', { projectId });
    assert(all.data?.kind === 'project-design-findings', enforcement);
    assert.deepEqual(
      [all.data.findings.map(({ found, state }) => [found, state]), all.data.total],
      [findings, findings.length],
      enforcement,
    );
    const accept = await run('AcceptChatChanges', {
      taskId: task.id,
      branch: `feat/${enforcement}${send ? '-sent' : ''}`,
    });
    assert.deepEqual([accept.outcome, accept.reason], [accepted, reason], enforcement);
  }
});
