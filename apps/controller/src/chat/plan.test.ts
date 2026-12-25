import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { ChatCatalogEntry, ChatFamily, ChatPlan, ChatPlanSlice } from '@crewkite/contracts';
import { createSyntheticRepository } from '@crewkite/testkit/repository';
import {
  assignPlan,
  doneWhenProblem,
  hasPlanBlock,
  type PlanFile,
  type PlanInputs,
  parsePlan,
  ruledOut,
} from './plan.ts';
import {
  checkpointLane,
  copyTree,
  laneCopy,
  laneFolder,
  prepareLaneCopy,
  readySlices,
  recordStep,
  replayLane,
} from './plan-lanes.ts';

const NOW = Date.parse('2026-10-28T00:00:00.000Z');
const hours = (value: number) => new Date(NOW + value * 3_600_000).toISOString();

function entry(family: ChatFamily, percent: number | null, resetsIn: number | null) {
  return {
    family,
    connected: true,
    reason: null,
    models: [
      { model: `${family}-model`, label: family, efforts: ['default'], defaultEffort: 'default' },
    ],
    defaultModel: `${family}-model`,
    remaining: [
      {
        windowId: 'weekly',
        label: 'weekly',
        percent,
        resetsAt: resetsIn === null ? null : hours(resetsIn),
        observedAt: hours(0),
      },
    ],
    accepts: null,
  } satisfies ChatCatalogEntry;
}

const slice = (
  id: number,
  difficulty: ChatPlanSlice['difficulty'],
  files: string[] = [],
  hint?: ChatPlanSlice['hint'],
): ChatPlanSlice => ({
  id,
  title: `Slice ${id}`,
  brief: 'Do the part.',
  files,
  depends: id > 1 ? [id - 1] : [],
  difficulty,
  readOnly: false,
  doneWhen: [],
  ...(hint ? { hint } : {}),
});

// The real fit check lives with the Local adapter. This one fits up to 12,000 bytes and no image.
const fits: PlanInputs['localSliceFits'] = (files, _context, image) =>
  !image && files.reduce((sum, file) => sum + file.bytes, 0) <= 12_000;

test('slices stay inside the crew: the builder, the fixer for a hard slice, Local only as a crew role, the handoff rule on a limit', () => {
  const openai = { family: 'openai', model: 'openai-pinned', effort: 'high' } as const;
  const anthropic = { family: 'anthropic', model: 'anthropic-model', effort: 'medium' } as const;
  const local = { family: 'local', model: 'local-model', effort: 'default' } as const;
  const pinned = (value: ChatCatalogEntry, model: string) => ({
    ...value,
    models: [...value.models, { ...value.models[0], model, label: `${value.family} pinned` }],
  });
  const all = [
    pinned(entry('openai', 60, 10), 'openai-pinned'),
    entry('anthropic', 40, 2),
    entry('google', 80, 10),
    entry('local', null, null),
  ];
  const files: Record<string, PlanFile> = {
    'src/small.ts': { bytes: 4000, image: false },
    'src/big.ts': { bytes: 40_000, image: false },
  };
  const rows: {
    name: string;
    slices: ChatPlanSlice[];
    builder?: PlanInputs['builder'];
    fixer?: PlanInputs['fixer'];
    families?: ChatCatalogEntry[];
    autoHandoff?: boolean;
    excluded?: ChatFamily[];
    assigned?: PlanInputs['assigned'];
    sibling?: PlanInputs['sibling'];
    want: ([string, string, string] | string)[];
    candidates?: string[][];
  }[] = [
    {
      name: 'builder only: every slice runs on the builder and Local stays out of the crew',
      slices: [
        slice(1, 'easy', ['src/small.ts']),
        slice(2, 'medium'),
        slice(3, 'hard', [], { family: 'google' }),
      ],
      want: [
        [
          'openai',
          'openai-pinned',
          "Slice 1 (easy) assigned to OpenAI (openai pinned): Builder, the crew's model.",
        ],
        [
          'openai',
          'openai-pinned',
          "Slice 2 (medium) assigned to OpenAI (openai pinned): Builder, the crew's model.",
        ],
        [
          'openai',
          'openai-pinned',
          "Slice 3 (hard) assigned to OpenAI (openai pinned): Builder, the crew's model.",
        ],
      ],
      candidates: [['openai'], ['openai'], ['openai']],
    },
    {
      name: 'builder plus fixer: a hard slice goes to the fixer, the rest to the builder',
      slices: [slice(1, 'medium'), slice(2, 'hard')],
      fixer: anthropic,
      want: [
        [
          'openai',
          'openai-pinned',
          "Slice 1 (medium) assigned to OpenAI (openai pinned): Builder, the crew's model.",
        ],
        [
          'anthropic',
          'anthropic-model',
          'Slice 2 (hard) assigned to Anthropic (anthropic): Fixer, hard slice.',
        ],
      ],
      candidates: [
        ['openai', 'anthropic'],
        ['anthropic', 'openai'],
      ],
    },
    {
      name: 'a fixer on the builder model leaves a hard slice on the builder',
      slices: [slice(1, 'hard')],
      fixer: openai,
      want: [
        [
          'openai',
          'openai-pinned',
          "Slice 1 (hard) assigned to OpenAI (openai pinned): Builder, the crew's model.",
        ],
      ],
    },
    {
      name: 'a fixer out of allowance leaves a hard slice on the builder',
      slices: [slice(1, 'hard')],
      fixer: anthropic,
      families: [all[0] as ChatCatalogEntry, entry('anthropic', 0, 2), entry('google', 80, 10)],
      want: [
        [
          'openai',
          'openai-pinned',
          'Slice 1 (hard) assigned to OpenAI (openai pinned): Builder, since Anthropic has no allowance left.',
        ],
      ],
    },
    {
      name: 'Local runs a slice only as a crew role, and only when the slice fits',
      slices: [slice(1, 'easy', ['src/small.ts']), slice(2, 'medium', ['src/big.ts'])],
      builder: local,
      fixer: anthropic,
      want: [
        [
          'local',
          'local-model',
          "Slice 1 (easy) assigned to Local (local): Builder, the crew's model.",
        ],
        [
          'anthropic',
          'anthropic-model',
          "Slice 2 (medium) assigned to Anthropic (anthropic): Fixer, since the files do not fit Local's 5,478 token room.",
        ],
      ],
    },
    {
      // "Do not assign anything to Local AI" rules Local out, crew role or not (H15).
      name: 'a family the message rules out takes no slice',
      slices: [slice(1, 'easy', ['src/small.ts'])],
      builder: local,
      fixer: anthropic,
      excluded: ['local'],
      want: [
        [
          'anthropic',
          'anthropic-model',
          'Slice 1 (easy) assigned to Anthropic (anthropic): Fixer, since your message rules out Local.',
        ],
      ],
      candidates: [['anthropic']],
    },
    {
      name: 'the handoff rule skips a family the message rules out',
      slices: [slice(1, 'medium')],
      families: [
        pinned(entry('openai', 0, 10), 'openai-pinned'),
        entry('anthropic', 40, 2),
        entry('google', 80, 10),
      ],
      autoHandoff: true,
      excluded: ['google'],
      want: [
        [
          'anthropic',
          'anthropic-model',
          'Slice 1 (medium) assigned to Anthropic (anthropic): Continue on another provider, since OpenAI has no allowance left. Ranked 1 of 1 by Most allowance left.',
        ],
      ],
    },
    {
      name: 'on a limit with Continue on another provider on, the handoff rule moves the slice',
      slices: [slice(1, 'medium')],
      families: [
        pinned(entry('openai', 0, 10), 'openai-pinned'),
        entry('anthropic', 40, 2),
        entry('google', 80, 10),
      ],
      autoHandoff: true,
      want: [
        [
          'google',
          'google-model',
          'Slice 1 (medium) assigned to Google (google): Continue on another provider, since OpenAI has no allowance left. Ranked 1 of 2 by Most allowance left.',
        ],
      ],
      candidates: [['google', 'anthropic']],
    },
    {
      // Google ranks first, but the builder would run there on an API connection (ADR 0056).
      name: 'the handoff rule never moves a slice onto an API connection',
      slices: [slice(1, 'medium')],
      families: [
        pinned(entry('openai', 0, 10), 'openai-pinned'),
        entry('anthropic', 40, 2),
        entry('google', 80, 10),
      ],
      autoHandoff: true,
      assigned: (family) => (family === 'google' ? { billingMode: 'api', ready: true } : null),
      want: [
        [
          'anthropic',
          'anthropic-model',
          'Slice 1 (medium) assigned to Anthropic (anthropic): Continue on another provider, since OpenAI has no allowance left. Ranked 1 of 1 by Most allowance left.',
        ],
      ],
      candidates: [['anthropic']],
    },
    {
      // Google ranks first, but the thread would land there on the sibling of an account it ran on.
      name: 'the handoff rule never moves a slice onto the sibling of an account the thread ran on',
      slices: [slice(1, 'medium')],
      families: [
        pinned(entry('openai', 0, 10), 'openai-pinned'),
        entry('anthropic', 40, 2),
        entry('google', 80, 10),
      ],
      autoHandoff: true,
      sibling: (family) => family === 'google',
      want: [
        [
          'anthropic',
          'anthropic-model',
          'Slice 1 (medium) assigned to Anthropic (anthropic): Continue on another provider, since OpenAI has no allowance left. Ranked 1 of 1 by Most allowance left.',
        ],
      ],
      candidates: [['anthropic']],
    },
    {
      // The catalog entry is the second account's own, so its allowance counts like a first sign-in's.
      name: "a builder on a second account runs by that account's own allowance",
      slices: [slice(1, 'medium')],
      families: [pinned(entry('openai', 0, 10), 'openai-pinned'), entry('google', 80, 10)],
      assigned: (family) =>
        family === 'openai' ? { billingMode: 'subscription', ready: true } : null,
      want: [
        'Slice 1 (medium) has no model in the crew to run on: OpenAI has no allowance left. Continue on another provider is off.',
      ],
    },
    {
      name: "a builder on its assigned connection runs by that connection, not the family's allowance",
      slices: [slice(1, 'medium')],
      families: [pinned(entry('openai', 0, 10), 'openai-pinned'), entry('google', 80, 10)],
      assigned: (family, role) =>
        family === 'openai' && role === 'assistant' ? { billingMode: 'api', ready: true } : null,
      want: [
        [
          'openai',
          'openai-pinned',
          "Slice 1 (medium) assigned to OpenAI (openai pinned): Builder, the crew's model.",
        ],
      ],
    },
    {
      // The crew has no fixer, so a moved slice's fix runs as the fixer on the family it moves to.
      name: 'the handoff rule never moves a slice where its fix would run on an API connection',
      slices: [slice(1, 'medium')],
      families: [
        pinned(entry('openai', 0, 10), 'openai-pinned'),
        entry('anthropic', 40, 2),
        entry('google', 80, 10),
      ],
      autoHandoff: true,
      assigned: (family, role) =>
        family === 'google' && role === 'fixer' ? { billingMode: 'api', ready: true } : null,
      want: [
        [
          'anthropic',
          'anthropic-model',
          'Slice 1 (medium) assigned to Anthropic (anthropic): Continue on another provider, since OpenAI has no allowance left. Ranked 1 of 1 by Most allowance left.',
        ],
      ],
    },
    {
      // The crew fixer takes a hard slice, but its build still runs as the assistant there.
      name: "a fixer member is admitted by the build's own role on its family",
      slices: [slice(1, 'hard')],
      fixer: anthropic,
      assigned: (family, role) =>
        family === 'anthropic' && role === 'assistant'
          ? { billingMode: 'api', ready: false }
          : null,
      want: [
        [
          'openai',
          'openai-pinned',
          "Slice 1 (hard) assigned to OpenAI (openai pinned): Builder, since Anthropic's assigned connection is not ready.",
        ],
      ],
    },
    {
      name: 'a builder whose assigned connection is not ready takes no slice',
      slices: [slice(1, 'medium')],
      assigned: (family) => (family === 'openai' ? { billingMode: 'api', ready: false } : null),
      want: [
        "Slice 1 (medium) has no model in the crew to run on: OpenAI's assigned connection is not ready. Continue on another provider is off.",
      ],
    },
    {
      // A budget stop holds the slice. Neither the fixer nor the handoff rule takes it, and the
      // fixer stays on the card for the person to pick (ADR 0076).
      name: 'a builder on an API connection out of budget holds the slice where it is',
      slices: [slice(1, 'medium')],
      fixer: anthropic,
      autoHandoff: true,
      assigned: (family) =>
        family === 'openai'
          ? { billingMode: 'api', ready: false, refusal: 'budget-reached' }
          : null,
      want: [
        "Slice 1 (medium) is held: OpenAI's API connection reached its monthly budget. Raise budget, wait for next month or choose a provider by hand.",
      ],
      candidates: [['anthropic']],
    },
    {
      name: 'a fixer out of budget never holds a slice the builder takes first',
      slices: [slice(1, 'medium')],
      fixer: anthropic,
      autoHandoff: true,
      assigned: (family) =>
        family === 'anthropic'
          ? { billingMode: 'api', ready: false, refusal: 'budget-reached' }
          : null,
      want: [
        [
          'openai',
          'openai-pinned',
          "Slice 1 (medium) assigned to OpenAI (openai pinned): Builder, the crew's model.",
        ],
      ],
    },
    {
      name: 'the plan hint breaks a tie only among families the handoff rule ranks',
      slices: [slice(1, 'medium', [], { family: 'anthropic' })],
      families: [
        pinned(entry('openai', 0, 10), 'openai-pinned'),
        entry('google', 60, 10),
        entry('anthropic', 60, 10),
      ],
      autoHandoff: true,
      want: [
        [
          'anthropic',
          'anthropic-model',
          'Slice 1 (medium) assigned to Anthropic (anthropic): Continue on another provider, since OpenAI has no allowance left. Ranked 2 of 2 by Most allowance left. The plan hint broke a tie.',
        ],
      ],
    },
    {
      name: 'on a limit with Continue on another provider off, the slice has no model',
      slices: [slice(1, 'hard')],
      fixer: anthropic,
      families: [pinned(entry('openai', 0, 10), 'openai-pinned'), entry('google', 80, 10)],
      want: [
        'Slice 1 (hard) has no model in the crew to run on: Anthropic is not connected, and OpenAI has no allowance left. Continue on another provider is off.',
      ],
      candidates: [[]],
    },
  ];
  for (const row of rows) {
    const plan: ChatPlan = { planId: 'p1', goal: 'Ship it.', slices: row.slices };
    const inputs: PlanInputs = {
      families: row.families ?? all,
      mode: 'most-left',
      now: NOW,
      builder: row.builder ?? openai,
      fixer: row.fixer ?? null,
      autoHandoff: row.autoHandoff ?? false,
      excluded: row.excluded ?? [],
      localContext: 8192,
      localSliceFits: fits,
      files,
      ...(row.assigned ? { assigned: row.assigned } : {}),
      ...(row.sibling ? { sibling: row.sibling } : {}),
    };
    const { rows: cards, unassigned } = assignPlan(plan, inputs);
    // Same inputs, same card.
    assert.deepEqual(assignPlan(plan, inputs).rows, cards, row.name);
    assert.deepEqual(
      cards.map((card) =>
        card.assignment
          ? [card.assignment.family, card.assignment.model, card.assignment.reason]
          : unassigned[card.id],
      ),
      row.want,
      row.name,
    );
    assert.ok(
      cards.every((card) => card.status === 'queued' && card.turnId === null),
      row.name,
    );
    if (row.candidates)
      assert.deepEqual(
        cards.map((card) => card.candidates.map((value) => value.family)),
        row.candidates,
        row.name,
      );
  }

  // The plan block: the last fenced json block tagged plan counts, and a bad one says why.
  const block = (body: string) => `Here is the plan.\n\n\`\`\`json plan\n${body}\n\`\`\`\n`;
  const plan = { planId: 'p1', goal: 'Ship it.', slices: [slice(1, 'easy')] };
  assert.deepEqual(parsePlan(block(JSON.stringify(plan))), { plan });
  // A provider the message rules out, and words that rule nothing out.
  assert.deepEqual(ruledOut('Do not assign anything to Local AI.'), ['local']);
  assert.deepEqual(ruledOut("Split it in four, but don't use Google or OpenAI."), [
    'google',
    'openai',
  ]);
  assert.deepEqual(ruledOut('Run it without LM Studio.'), ['local']);
  assert.deepEqual(ruledOut('Use Local for the small parts. OpenAI takes the rest.'), []);
  // Only an explicit exclusion of the provider as a worker counts. A provider named as part of the
  // work, such as its sign-in button or its client config, rules nothing out.
  const exclusions: [string, string[]][] = [
    ["don't use Google", ['google']],
    ['no OpenAI for this', ['openai']],
    ['without Anthropic', ['anthropic']],
    ['skip local models', ['local']],
    ['do not run this on Google', ['google']],
    ['Fix the login bug without breaking the Google sign-in button.', []],
    ["Don't touch the local storage code", []],
    ['do not mock OpenAI responses', []],
    ['the local branch', []],
    ['without breaking the Anthropic adapter', []],
    ['no local changes', []],
    ["don't change the OpenAI client config", []],
  ];
  for (const [message, families] of exclusions)
    assert.deepEqual(ruledOut(message), families, message);
  // A reply with no plan block answered the person; one with a broken block goes back.
  assert.equal(hasPlanBlock('Halloween 2027 falls on a Sunday.'), false);
  const localFormat = { local: true };
  const correction = { local: true, correction: true };
  const fenced = `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``;
  const labeled = `**Plan**\n\n${fenced}`;
  const reordered = JSON.stringify({ goal: plan.goal, slices: plan.slices, planId: plan.planId });
  assert.deepEqual(parsePlan(`**Plan**\n\n\`\`\`json\n${reordered}\n\`\`\``, localFormat), {
    plan,
  });
  const example = `The example would read:\n\n${fenced}`;
  assert.equal(hasPlanBlock(labeled, localFormat), true);
  for (const draft of [fenced, labeled]) {
    assert.deepEqual(parsePlan(draft, localFormat), { plan });
    assert.ok('error' in parsePlan(draft));
  }
  assert.ok('error' in parsePlan(example, localFormat));
  assert.deepEqual(parsePlan(example, correction), { plan });
  const frame = '<|channel|>final <|constrain|>Plan<|message|>';
  for (const heading of [frame, '**Plan**\n\n', '## Plan\n\n']) {
    for (const payload of [
      JSON.stringify(plan),
      fenced,
      fenced.replace(/^```json/, '```json plan'),
    ]) {
      const framed = heading + payload;
      assert.equal(hasPlanBlock(framed, localFormat), true);
      assert.deepEqual(parsePlan(framed, localFormat), { plan });
      const quoted = framed
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      assert.ok('error' in parsePlan(`A quoted runtime example:\n${quoted}`, localFormat));
    }
  }
  assert.ok(
    'error' in parsePlan(`A runtime example:\n${frame}${JSON.stringify(plan)}`, localFormat),
  );
  assert.deepEqual(
    parsePlan(`The plan follows:\n${fenced.replace(/^```json/, '```json plan')}`, localFormat),
    { plan },
  );
  assert.equal(hasPlanBlock('**Plan**\n\nA plan is a sequence of decisions.', localFormat), false);
  assert.equal(hasPlanBlock('**Plan**\n\n{', localFormat), true);
  assert.ok('error' in parsePlan('**Plan**\n\n{', localFormat));
  assert.equal(hasPlanBlock(`${frame}{`, localFormat), true);
  assert.ok('error' in parsePlan(`${frame}{`, localFormat));
  assert.ok('error' in parsePlan(`${frame + fenced}\n${fenced}`, correction));
  assert.ok('error' in parsePlan(`${frame + JSON.stringify(plan)}\nHere is why.`, localFormat));
  assert.ok('error' in parsePlan(`<|channel|>analysis<|message|>Evidence\n${fenced}`, correction));
  assert.ok(
    'error' in
      parsePlan(
        `<|channel|>analysis<|message|>Evidence\n${block(JSON.stringify(plan))}`,
        correction,
      ),
  );

  assert.ok('error' in parsePlan(`${fenced}\n\n${fenced}`, correction));
  const oversized = {
    ...plan,
    slices: [
      {
        ...slice(1, 'easy', ['src/a.ts']),
        fileRanges: [{ path: 'src/a.ts', start: 20, end: 140 }],
      },
    ],
  };
  const range = parsePlan(
    `**Plan**\n\n\`\`\`json\n${JSON.stringify(oversized)}\n\`\`\``,
    localFormat,
  );
  assert.ok('error' in range);
  assert.deepEqual(parsePlan(frame + JSON.stringify(oversized), localFormat), range);
  assert.match(
    range.error,
    /Slice 1, "src\/a.ts": lines 20-140 cover 121 lines\. Use disjoint ranges of at most 120 lines/,
  );
  assert.equal(hasPlanBlock(block('{')), true);
  assert.equal(hasPlanBlock('```json plan\n{"planId": "p1"'), true);
  assert.deepEqual(parsePlan('No block.'), {
    error: 'The reply has no fenced json block tagged plan.',
  });
  assert.match(
    (parsePlan(block('{')) as { error: string }).error,
    /^The plan block is not valid JSON\./,
  );
  const cycle = { ...plan, slices: [slice(1, 'easy'), { ...slice(2, 'easy'), depends: [2] }] };
  assert.deepEqual(parsePlan(block(JSON.stringify(cycle))), {
    error:
      'The plan does not match the schema. Slice dependencies must name other slices of the plan, once each, without a cycle.',
  });
  const outside = { ...plan, slices: [slice(1, 'easy', ['../etc/passwd'])] };
  assert.match(
    (parsePlan(block(JSON.stringify(outside))) as { error: string }).error,
    /slices\.0\.files\.0: A plan names files by their path inside the scratch copy\./,
  );
  // A writing slice names a check while one is on, and a missing list names none. In Manual no
  // check runs, so none is needed.
  const { doneWhen: _list, ...bare } = slice(1, 'easy');
  const doneWhen: [string, ChatPlanSlice[], string[], boolean, string | null][] = [
    [
      'a writing slice with none',
      [slice(1, 'easy')],
      ['custom:1'],
      true,
      'Slice 1 changes files and names no check in doneWhen. Name checks from this list: custom:1.',
    ],
    ['a writing slice with none in Manual', [slice(1, 'easy')], ['custom:1'], false, null],
    [
      'a reading slice with none',
      [{ ...slice(1, 'easy'), readOnly: true }],
      ['custom:1'],
      true,
      null,
    ],
    [
      'a writing slice with no list',
      [bare],
      ['custom:1'],
      true,
      'Slice 1 changes files and names no check in doneWhen. Name checks from this list: custom:1.',
    ],
    ['a writing slice with no list and no check on', [bare], [], true, null],
    ['a writing slice with no list in Manual', [bare], ['custom:1'], false, null],
  ];
  for (const [name, slices, enabled, needsOne, problem] of doneWhen)
    assert.equal(doneWhenProblem(slices, enabled, needsOne), problem, name);
});

test('a plan can name disjoint bounded ranges in an existing file entry', () => {
  const parse = (fileRanges: unknown) =>
    parsePlan(
      `\`\`\`json plan
${JSON.stringify({
  planId: 'p1',
  goal: 'Read the source.',
  slices: [
    {
      id: 1,
      title: 'Read the source',
      brief: 'Read the source.',
      files: ['src/code.ts'],
      fileRanges,
      depends: [],
      difficulty: 'easy',
      readOnly: true,
    },
  ],
})}
\`\`\``,
    );
  const range = { path: 'src/code.ts', start: 10, end: 129 };
  const adjacent = { ...range, start: 130, end: 229 };
  assert.ok('plan' in parse([adjacent, range]));
  assert.ok('plan' in parse([]));
  for (const invalid of [
    [{ ...range, path: 'src/other.ts' }],
    [{ ...range, end: 130 }],
    [{ ...range, end: 9 }],
  ])
    assert.match(
      (parse(invalid) as { error: string }).error,
      /an inclusive range of up to 120 lines in a named file/,
    );
  for (const invalid of [
    [range, range],
    [range, { ...adjacent, start: 129 }],
    [{ ...adjacent, start: 129 }, range],
  ])
    assert.match((parse(invalid) as { error: string }).error, /must not overlap/);
  const tooMany = Array.from({ length: 9 }, (_, index) => ({
    ...range,
    start: index + 1,
    end: index + 1,
  }));
  assert.match((parse(tooMany) as { error: string }).error, /fileRanges.*8/);
});

test('a matching rule picks the named builder or fixer, an unmatched slice goes to the builder member, and the fit check and ranking still apply', () => {
  const main = { family: 'openai', model: 'openai-model', effort: 'high' } as const;
  const quick = { family: 'local', model: 'local-model', effort: 'default' } as const;
  const deep = { family: 'anthropic', model: 'anthropic-model', effort: 'medium' } as const;
  const fixer = { family: 'google', model: 'google-model', effort: 'default' } as const;
  const builders = [
    { name: 'Main', selection: main },
    { name: 'Quick', selection: quick },
    { name: 'Deep', selection: deep },
  ];
  const files: Record<string, PlanFile> = {
    'src/small.ts': { bytes: 4000, image: false },
    'src/big.ts': { bytes: 40_000, image: false },
  };
  const all = [
    entry('openai', 60, 10),
    entry('anthropic', 40, 2),
    entry('google', 80, 10),
    entry('local', null, null),
  ];
  const read = (value: ChatPlanSlice): ChatPlanSlice => ({ ...value, readOnly: true });
  const rows: {
    name: string;
    assign: PlanInputs['assign'];
    slices: ChatPlanSlice[];
    families?: ChatCatalogEntry[];
    want: (string | undefined)[][];
  }[] = [
    {
      name: 'the first rule that matches decides, and no match goes to the builder member',
      assign: [
        { when: { difficulty: 'easy', fitsLocal: true }, to: 'Quick' },
        { when: { difficulty: 'hard' }, to: 'Deep' },
        { when: { readOnly: true }, to: 'fixer' },
      ],
      slices: [
        slice(1, 'easy', ['src/small.ts']),
        slice(2, 'easy', ['src/big.ts']),
        slice(3, 'hard'),
        read(slice(4, 'medium')),
        slice(5, 'medium'),
      ],
      want: [
        ['local', 'Slice 1 (easy) assigned to Local (local): Quick, rule 1.', 'Quick'],
        ['openai', "Slice 2 (easy) assigned to OpenAI (openai): Main, the crew's model.", 'Main'],
        ['anthropic', 'Slice 3 (hard) assigned to Anthropic (anthropic): Deep, rule 2.', 'Deep'],
        ['google', 'Slice 4 (medium) assigned to Google (google): Fixer, rule 3.', undefined],
        ['openai', "Slice 5 (medium) assigned to OpenAI (openai): Main, the crew's model.", 'Main'],
      ],
    },
    {
      name: "a rule's builder the fit check or the ranking passes over leaves the slice to the builder member",
      assign: [
        { when: { difficulty: 'easy' }, to: 'Quick' },
        { when: { difficulty: 'hard' }, to: 'Deep' },
      ],
      slices: [slice(1, 'easy', ['src/big.ts']), slice(2, 'hard')],
      families: [entry('openai', 60, 10), entry('anthropic', 0, 2), entry('local', null, null)],
      want: [
        [
          'openai',
          "Slice 1 (easy) assigned to OpenAI (openai): Main, since the files do not fit Local's 5,478 token room.",
          'Main',
        ],
        [
          'openai',
          'Slice 2 (hard) assigned to OpenAI (openai): Main, since Anthropic has no allowance left.',
          'Main',
        ],
      ],
    },
  ];
  for (const row of rows) {
    const { rows: cards } = assignPlan(
      { planId: 'p1', goal: 'Ship it.', slices: row.slices },
      {
        families: row.families ?? all,
        mode: 'most-left',
        now: NOW,
        builder: main,
        builders,
        fixer,
        assign: row.assign,
        autoHandoff: false,
        excluded: [],
        localContext: 8192,
        localSliceFits: fits,
        files,
      },
    );
    assert.deepEqual(
      cards.map((card) => [
        card.assignment?.family,
        card.assignment?.reason,
        card.assignment?.builder,
      ]),
      row.want,
      row.name,
    );
  }
});

test('builders on two families start their slices together', () => {
  const pick = (family: ChatFamily) =>
    ({ family, model: `${family}-model`, effort: 'default' }) as const;
  // Main takes the medium slice and Quick the easy one, both with no dependency. One turn per
  // family is the readySlices test's claim, so only two families are checked here.
  const { rows } = assignPlan(
    {
      planId: 'p1',
      goal: 'Ship it.',
      slices: [
        { ...slice(1, 'easy'), depends: [] },
        { ...slice(2, 'medium'), depends: [] },
      ],
    },
    {
      families: [entry('openai', 60, 10), entry('anthropic', 40, 2)],
      mode: 'most-left',
      now: NOW,
      builder: pick('openai'),
      builders: [
        { name: 'Main', selection: pick('openai') },
        { name: 'Quick', selection: pick('anthropic') },
      ],
      fixer: null,
      assign: [
        { when: { difficulty: 'easy' }, to: 'Quick' },
        { when: { difficulty: 'medium' }, to: 'Main' },
      ],
      autoHandoff: false,
      excluded: [],
      localContext: null,
      localSliceFits: fits,
      files: {},
    },
  );
  assert.deepEqual(
    rows.map((row) => row.assignment?.builder),
    ['Quick', 'Main'],
  );
  assert.deepEqual(
    readySlices({ slices: rows }, new Set()).map((row) => row.id),
    [1, 2],
  );
});

test('ready slices start together with every dependency done, one per family, none while one is blocked', () => {
  type Row = { id: number; family: ChatFamily | null; depends: number[]; status: string };
  const card = (rows: Row[]) => ({
    slices: rows.map((row) => ({
      id: row.id,
      title: `Slice ${row.id}`,
      difficulty: 'medium' as const,
      depends: row.depends,
      readOnly: false,
      status: row.status as 'queued',
      assignment: row.family
        ? { family: row.family, model: `${row.family}-model`, reason: 'Ranked.' }
        : null,
      candidates: [],
      turnId: null,
    })),
  });
  const rows: {
    name: string;
    slices: Row[];
    busy: ChatFamily[];
    ready: number[];
  }[] = [
    {
      name: 'independent slices on two families start together',
      slices: [
        { id: 1, family: 'openai', depends: [], status: 'queued' },
        { id: 2, family: 'local', depends: [], status: 'queued' },
      ],
      busy: [],
      ready: [1, 2],
    },
    {
      name: 'two ready slices on one family run one after the other, in plan order',
      slices: [
        { id: 1, family: 'openai', depends: [], status: 'queued' },
        { id: 2, family: 'openai', depends: [], status: 'queued' },
      ],
      busy: [],
      ready: [1],
    },
    {
      name: 'a family answering elsewhere holds its slice back',
      slices: [
        { id: 1, family: 'openai', depends: [], status: 'queued' },
        { id: 2, family: 'local', depends: [], status: 'queued' },
      ],
      busy: ['openai'],
      ready: [2],
    },
    {
      name: 'a slice waits until every slice it depends on is done',
      slices: [
        { id: 1, family: 'openai', depends: [], status: 'done' },
        { id: 2, family: 'local', depends: [], status: 'running' },
        { id: 3, family: 'google', depends: [1, 2], status: 'queued' },
        { id: 4, family: 'anthropic', depends: [1], status: 'queued' },
      ],
      busy: ['local'],
      ready: [4],
    },
    {
      name: 'a slice with no family to run on never starts',
      slices: [
        { id: 1, family: null, depends: [], status: 'queued' },
        { id: 2, family: 'local', depends: [], status: 'queued' },
      ],
      busy: [],
      ready: [2],
    },
    {
      name: 'nothing starts while a slice is blocked',
      slices: [
        { id: 1, family: 'openai', depends: [], status: 'blocked' },
        { id: 2, family: 'local', depends: [], status: 'queued' },
      ],
      busy: [],
      ready: [],
    },
  ];
  for (const row of rows)
    assert.deepEqual(
      readySlices(card(row.slices), new Set(row.busy)).map((slice) => slice.id),
      row.ready,
      row.name,
    );
});

test('a slice replays only its own changes, and a blocked slice writes nothing until it is resolved', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-lanes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = createSyntheticRepository(join(directory, 'demo-shop'));
  const root = repository.directory;
  const base = repository.base;
  // The thread copy is the base plus slice 1's merged work, a.txt.
  const threadScratch = join(directory, 'chat', 'scratch');
  cpSync(root, threadScratch, { recursive: true, filter: (path) => basename(path) !== '.git' });
  writeFileSync(join(threadScratch, 'a.txt'), 'slice one\n');
  const at = (path: string) =>
    existsSync(join(threadScratch, path)) ? readFileSync(join(threadScratch, path), 'utf8') : null;
  type Replayed = { applied: string[]; conflicts: string[]; dropped: string[]; skipped: string[] };
  const none = { conflicts: [], dropped: [], skipped: [] };
  type Step = { step: 'build' | 'review' | 'fix'; writes: Record<string, string> };
  const rows: {
    name: string;
    steps: Step[];
    /** The thread copy changes these paths after the slice copy was made. */
    thread?: Record<string, string>;
    /** What the orchestrator's resolve turn writes in the thread copy. */
    resolve?: Record<string, string>;
    want: Replayed;
    after?: Replayed;
    files: Record<string, string | null>;
  }[] = [
    {
      name: 'a builder with no review chain replays everything it changed',
      steps: [{ step: 'build', writes: { 'b.txt': 'two\n' } }],
      want: { ...none, applied: ['b.txt'] },
      files: { 'a.txt': 'slice one\n', 'b.txt': 'two\n' },
    },
    {
      // The fixer put a.txt back where the slice started, so a.txt is no longer the slice's own.
      name: 'a path a fixer reverts stops being its own, and a later review edit there stays out',
      steps: [
        { step: 'build', writes: { 'b.txt': 'two\n' } },
        { step: 'review', writes: { 'a.txt': 'reviewer\n' } },
        { step: 'fix', writes: { 'a.txt': 'slice one\n' } },
        { step: 'review', writes: { 'a.txt': 'reviewer again\n' } },
      ],
      want: { ...none, applied: ['b.txt'], dropped: ['a.txt'] },
      files: { 'a.txt': 'slice one\n', 'b.txt': 'two\n' },
    },
    {
      // Ownership is by path: a path the builder changed stays the slice's own.
      name: "a reviewer's edits outside the slice's own paths are left out, its merged file and a new one",
      steps: [
        { step: 'build', writes: { 'b.txt': 'two\n' } },
        {
          step: 'review',
          writes: { 'a.txt': 'reviewer\n', 'b.txt': 'reviewed\n', 'e.txt': 'extra\n' },
        },
      ],
      want: { ...none, applied: ['b.txt'], dropped: ['a.txt', 'e.txt'] },
      files: { 'a.txt': 'slice one\n', 'b.txt': 'reviewed\n', 'e.txt': null },
    },
    {
      name: "a fix after a review counts as the slice's own change, and the review's edit stays out",
      steps: [
        { step: 'build', writes: { 'b.txt': 'two\n' } },
        { step: 'review', writes: { 'a.txt': 'reviewer\n' } },
        { step: 'fix', writes: { 'b.txt': 'two fixed\n' } },
      ],
      want: { ...none, applied: ['b.txt'], dropped: ['a.txt'] },
      files: { 'a.txt': 'slice one\n', 'b.txt': 'two fixed\n' },
    },
    {
      name: 'a conflict writes none of the clean paths, and the resolve then writes them',
      steps: [{ step: 'build', writes: { 'net.mjs': 'slice\n', 'c.txt': 'clean\n' } }],
      thread: { 'net.mjs': 'thread\n' },
      resolve: { 'net.mjs': 'merged\n' },
      want: { ...none, applied: [], conflicts: ['net.mjs'] },
      after: { ...none, applied: ['c.txt'] },
      files: { 'net.mjs': 'merged\n', 'c.txt': 'clean\n' },
    },
    {
      name: 'a resolve that never ends done leaves the thread copy without the clean paths',
      steps: [{ step: 'build', writes: { 'net.mjs': 'slice\n', 'c.txt': 'clean\n' } }],
      thread: { 'net.mjs': 'thread\n' },
      want: { ...none, applied: [], conflicts: ['net.mjs'] },
      files: { 'net.mjs': 'thread\n', 'c.txt': null },
    },
  ];
  rows.forEach((row, index) => {
    const folder = laneFolder(threadScratch, index + 2);
    const saved = new Map(['net.mjs', 'b.txt', 'c.txt'].map((path) => [path, at(path)] as const));
    prepareLaneCopy({ root, base, threadScratch, folder });
    const reviewed = row.steps.some((step) => step.step === 'review');
    for (const { step, writes } of row.steps) {
      for (const [path, text] of Object.entries(writes))
        writeFileSync(join(laneCopy(folder), path), text);
      // The runner records each step of a lane that has a review chain.
      if (reviewed) recordStep({ root, base, folder, writer: step !== 'review' });
    }
    for (const [path, text] of Object.entries(row.thread ?? {}))
      writeFileSync(join(threadScratch, path), text);
    const input = { root, base, threadScratch, folder };
    // The tree digest and the slice's paths serve the stale-base guard and Accept, which the
    // runner's claims cover.
    const paths = ({
      stale: _stale,
      tree: _tree,
      paths: _paths,
      ...replay
    }: ReturnType<typeof replayLane>) => replay;
    assert.deepEqual(paths(replayLane(input)), row.want, row.name);
    if (row.resolve) {
      for (const [path, text] of Object.entries(row.resolve))
        writeFileSync(join(threadScratch, path), text);
      assert.deepEqual(paths(replayLane({ ...input, resolved: true })), row.after, row.name);
    }
    for (const [path, text] of Object.entries(row.files)) assert.equal(at(path), text, row.name);
    // Each row starts from the same thread copy.
    for (const [path, text] of saved)
      if (text === null) rmSync(join(threadScratch, path), { force: true });
      else writeFileSync(join(threadScratch, path), text);
  });
});

test('a path collision between slices preserves the merged file or directory', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-replay-paths-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { directory: root, base } = createSyntheticRepository(join(directory, 'demo-shop'));
  const write = (copy: string, path: string, text: string) => {
    const file = join(copy, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const rows = [
    { first: 'shape/nested/keep.txt', second: 'shape', checked: false },
    { first: 'shape', second: 'shape/nested/keep.txt', checked: true },
  ];
  rows.forEach(({ first, second, checked }, index) => {
    const threadScratch = join(directory, String(index), 'scratch');
    cpSync(root, threadScratch, { recursive: true, filter: (path) => basename(path) !== '.git' });
    const inputs = [1, 2].map((id) => {
      const input = { root, base, threadScratch, folder: laneFolder(threadScratch, id) };
      prepareLaneCopy(input);
      return input;
    });
    const [prior, next] = inputs;
    write(laneCopy(prior.folder), first, 'first slice\n');
    write(laneCopy(next.folder), second, 'second slice\n');
    write(laneCopy(next.folder), 'clean.txt', 'independent edit\n');
    const { tree } = recordStep({ ...next, writer: true });
    const input = checked
      ? { ...next, expectedLane: tree, checkpoint: checkpointLane({ ...next, tree }) }
      : next;

    const merged = replayLane(prior);
    assert.deepEqual(merged.applied, [first]);
    const actualTree = () => copyTree(root, base, threadScratch);
    assert.equal(merged.tree, actualTree());
    const blocked = replayLane({ ...input, expected: merged.tree });
    assert.deepEqual(blocked.conflicts, [second]);
    assert.deepEqual(blocked.applied, []);
    assert.equal(blocked.tree, actualTree());
    assert.equal(readFileSync(join(threadScratch, first), 'utf8'), 'first slice\n');
    assert.equal(existsSync(join(threadScratch, 'clean.txt')), false);

    const partial = replayLane({ ...input, resolved: true, expected: blocked.tree });
    assert.deepEqual(partial.applied, ['clean.txt']);
    assert.deepEqual(partial.skipped, [second]);
    assert.deepEqual(partial.paths, ['clean.txt']);
    assert.equal(partial.tree, actualTree());
    assert.equal(readFileSync(join(threadScratch, first), 'utf8'), 'first slice\n');

    rmSync(join(threadScratch, first));
    const stale = replayLane({ ...input, resolved: true, expected: partial.tree });
    assert.equal(stale.stale, true);
    assert.equal(stale.tree, actualTree());
    const retried = replayLane({ ...input, resolved: true, expected: stale.tree });
    assert.deepEqual(retried.applied, [second]);
    assert.equal(retried.tree, actualTree());
    assert.equal(readFileSync(join(threadScratch, second), 'utf8'), 'second slice\n');

    const dependent = { root, base, threadScratch, folder: laneFolder(threadScratch, 3) };
    prepareLaneCopy(dependent);
    const copy = laneCopy(dependent.folder);
    rmSync(join(copy, 'shape'), { recursive: true });
    write(copy, first, 'replacement slice\n');
    const replacement = replayLane(dependent);
    assert.deepEqual(replacement.applied, [first, second].sort());
    assert.equal(replacement.tree, actualTree());
    assert.equal(readFileSync(join(threadScratch, first), 'utf8'), 'replacement slice\n');
  });
});

// Claim: a crew model out of included allowance still takes its slices when the person allowed
// credit spending for its family and the provider reports credits it can spend. Without that
// permission, or without usable credits, the slice moves on as before. Credits never outrank a
// family with allowance left, whatever the mode.
test('a syntax failure in the projected merge leaves clean paths unapplied', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-merge-syntax-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { directory: root, base } = createSyntheticRepository(join(directory, 'demo-shop'));
  const threadScratch = join(directory, 'chat', 'scratch');
  cpSync(root, threadScratch, { recursive: true, filter: (path) => basename(path) !== '.git' });
  const folder = laneFolder(threadScratch, 1);
  const input = { root, base, threadScratch, folder };
  prepareLaneCopy(input);
  writeFileSync(join(laneCopy(folder), 'net.mjs'), 'export const net = 1;\n');
  writeFileSync(join(laneCopy(folder), 'clean.txt'), 'change\n');
  writeFileSync(join(threadScratch, 'net.mjs'), 'export const net = 2;\n');
  assert.deepEqual(replayLane(input).conflicts, ['net.mjs']);
  writeFileSync(join(threadScratch, 'net.mjs'), 'export const net = ;\n');
  assert.throws(() => replayLane({ ...input, resolved: true }), /net\.mjs.*syntax gate/);
  assert.equal(existsSync(join(threadScratch, 'clean.txt')), false);
});

test('a slice merges its edit to a file whose committed version the syntax gate cannot read', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-merge-flow-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { directory: root } = createSyntheticRepository(join(directory, 'demo-shop'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  const typed = 'export const size = (n: number): string => String(n);\n';
  writeFileSync(join(root, 'size.js'), typed);
  git('add', 'size.js');
  git('commit', '-q', '-m', 'add size.js');
  const base = git('rev-parse', 'HEAD');
  const threadScratch = join(directory, 'chat', 'scratch');
  cpSync(root, threadScratch, { recursive: true, filter: (path) => basename(path) !== '.git' });
  const input = { root, base, threadScratch, folder: laneFolder(threadScratch, 1) };
  prepareLaneCopy(input);
  writeFileSync(join(laneCopy(input.folder), 'size.js'), `${typed}export const two = size(2);\n`);
  assert.equal(recordStep({ ...input, writer: true, syntax: true }).paths, 1);
  assert.deepEqual(replayLane(input).applied, ['size.js']);
});

test('a checked replay refuses to drop a path its declared check read', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-merge-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { directory: root, base } = createSyntheticRepository(join(directory, 'demo-shop'));
  const threadScratch = join(directory, 'chat', 'scratch');
  cpSync(root, threadScratch, { recursive: true, filter: (path) => basename(path) !== '.git' });
  for (const id of [1, 2]) {
    const folder = laneFolder(threadScratch, id);
    const input = { root, base, threadScratch, folder };
    prepareLaneCopy(input);
    const copy = laneCopy(folder);
    writeFileSync(join(copy, 'a.txt'), 'build\n');
    recordStep({ ...input, writer: true });
    writeFileSync(join(copy, 'b.txt'), 'review\n');
    recordStep({ ...input, writer: false });
    writeFileSync(join(copy, 'a.txt'), 'fix\n');
    const { tree } = recordStep({ ...input, writer: true });
    const checked = {
      ...input,
      expectedLane: tree,
      ...(id === 2 ? { checkpoint: checkpointLane({ ...input, tree }) } : {}),
    };
    assert.throws(() => replayLane(checked), /declared checks read changes outside the slice/);
    assert.equal(existsSync(join(threadScratch, 'a.txt')), false);
    assert.equal(existsSync(join(threadScratch, 'b.txt')), false);
    writeFileSync(join(threadScratch, 'b.txt'), 'review\n');
    assert.deepEqual(replayLane(checked).applied, ['a.txt']);
    rmSync(join(threadScratch, 'a.txt'));
    rmSync(join(threadScratch, 'b.txt'));
  }
});

test('a crew model at zero allowance keeps its slices when credits it may spend carry it', () => {
  const sol = { family: 'openai' as const, model: 'openai-model', effort: 'high' as const };
  const argon = { family: 'google' as const, model: 'google-model', effort: 'default' as const };
  const credited = (state: string, allowed: boolean | undefined) => ({
    ...entry('openai', 0, 120),
    ...(allowed === undefined ? {} : { creditSpending: allowed }),
    credits: {
      state: state as 'available',
      balance: '9730',
      limitReached: false,
      observedAt: hours(0),
    },
  });
  const plan: ChatPlan = {
    planId: 'p1',
    goal: 'Harden the helpers.',
    slices: [slice(1, 'easy'), slice(2, 'medium'), slice(3, 'hard')],
  };
  const assign = (openai: ChatCatalogEntry, mode: PlanInputs['mode'] = 'most-left') =>
    assignPlan(plan, {
      families: [openai, entry('google', 50, 1)],
      mode,
      now: NOW,
      builder: sol,
      fixer: argon,
      autoHandoff: true,
      excluded: [],
      localContext: null,
      localSliceFits: fits,
      files: {},
    }).rows.map((row) => row.assignment?.family ?? null);
  // Credits on and usable: the builder keeps the easy and medium slices, the fixer the hard one.
  assert.deepEqual(assign(credited('available', true)), ['openai', 'openai', 'google']);
  assert.deepEqual(assign(credited('unlimited', true)), ['openai', 'openai', 'google']);
  assert.deepEqual(assign(credited('available', true), 'resets-first'), [
    'openai',
    'openai',
    'google',
  ]);
  // Credits off, never set, none or unknown: every slice goes to the family with allowance.
  for (const [state, allowed] of [
    ['available', false],
    ['available', undefined],
    ['none', true],
    ['unknown', true],
  ] as const)
    assert.deepEqual(
      assign(credited(state, allowed)),
      ['google', 'google', 'google'],
      `${state} ${allowed}`,
    );
});
