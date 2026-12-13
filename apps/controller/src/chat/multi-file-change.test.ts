import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { AgentEvent, ChatCrew } from '@crewkite/contracts';
import {
  createScriptedChatAdapter,
  type ScriptedChatRequest,
} from '@crewkite/testkit/chat-adapter';
import { git } from '../host/source.ts';
import {
  act,
  next,
  selection,
  standalone,
  textReply,
  turnReaches,
  writes,
} from './thread-fixture.ts';

// A small shop project. Tax is cut to the cent, and the backlog item asks for half up, set in the
// project's config. `acceptance.mjs` is the person's own check of the totals, committed at the base.
const base = {
  'package.json': JSON.stringify({
    name: 'shop',
    private: true,
    type: 'module',
    scripts: { test: 'node --test test/*.test.mjs' },
  }),
  'config/tax.json': '{ "rateBasisPoints": 700 }\n',
  'src/price.mjs': [
    "import { readFileSync } from 'node:fs';",
    '',
    "const tax = JSON.parse(readFileSync(new URL('../config/tax.json', import.meta.url), 'utf8'));",
    '',
    'export const taxMinor = (netMinor) => Math.floor((netMinor * tax.rateBasisPoints) / 10_000);',
    'export const totalMinor = (netMinor) => netMinor + taxMinor(netMinor);',
    '',
  ].join('\n'),
  'src/cents.mjs': 'export const formatMinor = (minor) => (minor / 100).toFixed(2);\n',
  'old/legacy.mjs': 'export const legacyTotal = (net) => net * 1.07;\n',
  'test/price.test.mjs': [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "import { formatMinor } from '../src/cents.mjs';",
    "import { totalMinor } from '../src/price.mjs';",
    '',
    "test('the total adds tax', () => {",
    "  assert.equal(formatMinor(totalMinor(1000)), '10.70');",
    '});',
    '',
  ].join('\n'),
  'acceptance.mjs': [
    "import assert from 'node:assert/strict';",
    "import { totalMinor } from './src/price.mjs';",
    '',
    'for (const [net, total] of [[0, 0], [1000, 1070], [2000, 2140]])',
    '  assert.equal(totalMinor(net), total);',
    "console.log('acceptance: 3 totals hold');",
    '',
  ].join('\n'),
};

// The builder changes the test, with a regression assertion the old implementation fails, the
// config and a new module. It renames one module and deletes another, and leaves the
// implementation as it was.
const regression = 'tax rounds half up to the cent';
const built = {
  'test/price.test.mjs': [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "import { formatMinor } from '../src/money.mjs';",
    "import { taxMinor, totalMinor } from '../src/price.mjs';",
    '',
    "test('the total adds tax', () => {",
    "  assert.equal(formatMinor(totalMinor(1000)), '10.70');",
    '});',
    '',
    `test('${regression}', () => {`,
    '  assert.equal(taxMinor(1050), 74);',
    '});',
    '',
  ].join('\n'),
  'config/tax.json': '{ "rateBasisPoints": 700, "rounding": "half-up" }\n',
  'src/rounding.mjs': [
    '// Integer division that rounds a half up, for amounts that are never negative.',
    'export const divideHalfUp = (numerator, denominator) =>',
    '  Math.floor((2 * numerator + denominator) / (2 * denominator));',
    '',
  ].join('\n'),
};
const fixed = [
  "import { readFileSync } from 'node:fs';",
  "import { divideHalfUp } from './rounding.mjs';",
  '',
  "const tax = JSON.parse(readFileSync(new URL('../config/tax.json', import.meta.url), 'utf8'));",
  "const divide = tax.rounding === 'half-up' ? divideHalfUp : (a, b) => Math.floor(a / b);",
  '',
  'export const taxMinor = (netMinor) => divide(netMinor * tax.rateBasisPoints, 10_000);',
  'export const totalMinor = (netMinor) => netMinor + taxMinor(netMinor);',
  '',
].join('\n');

// Claim: one backlog change across seven paths reaches a checked, accepted and reopened result
// on the product path. In Glide, the builder changes the project test with a regression
// assertion, the config and a new module, renames one module and deletes another. The gate runs
// the project tests on the old implementation and the regression assertion fails there by name.
// Its output reaches the fixer, the fixer changes the implementation, and the gate passes with
// the person's pinned acceptance check beside the tests. Changes lists the exact set, a rename as
// a delete and an add. Accept runs both checks on the frozen tree and publishes exactly that set,
// and the original checkout and index stay as they were. A service reopened on the same store
// reads the same result, starts no check and sends no provider request.
test('a multi-file change fails its regression on the old source, is fixed, checked, accepted and reopened', {
  timeout: 60000,
}, async (t) => {
  const pick = (family: 'openai' | 'anthropic') => ({ ...selection, family });
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [
      textReply('It prices orders and adds tax.'),
      [
        ...Object.entries(built).flatMap(([path, body]) => writes(path, body)),
        ...textReply('Added the rounding module, config and test. Moved cents.mjs to money.mjs.'),
      ],
      [...writes('src/price.mjs', fixed), ...textReply('Tax now rounds half up when set.')],
    ],
  });
  // The scripted client writes files. The rename and the delete happen in the copy as the
  // builder's turn starts, the way a client's own file tools would make them. The fixer's start
  // notes the implementation the failing gate ran on.
  let gated: string | undefined;
  const client = {
    ...openai,
    startTurn(request: ScriptedChatRequest, emit: (event: AgentEvent) => void) {
      const copy = request.scratch.directory;
      if (openai.requests.length === 1) {
        renameSync(join(copy, 'src/cents.mjs'), join(copy, 'src/money.mjs'));
        rmSync(join(copy, 'old'), { recursive: true });
      }
      if (request.role === 'fixer') gated = readFileSync(join(copy, 'src/price.mjs'), 'utf8');
      return openai.startTurn(request, emit);
    },
  };
  const reviewer = createScriptedChatAdapter({
    family: 'anthropic',
    turns: [textReply('The rounding and the config agree.\nFindings: 0')],
  });
  const thread = standalone(t, {
    adapters: new Map([
      ['openai', client],
      ['anthropic', reviewer],
    ] as const),
  });
  const { store, service, taskId, root, configure, read } = thread;
  for (const [path, body] of Object.entries(base)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  git(root, ['add', '--', ...Object.keys(base)]);
  git(
    root,
    ['commit', '--quiet', '--message', 'Add the shop.', '--', ...Object.keys(base)],
    undefined,
    {
      name: 'Fixture',
      email: 'fixture@example.invalid',
      at: '2026-10-15T18:00:00Z',
    },
  );
  const repo = (...args: string[]) => git(root, args).toString('utf8').trim();
  const checkout = () => [
    repo('rev-parse', 'HEAD'),
    repo('symbolic-ref', 'HEAD'),
    repo('status', '--porcelain=v1', '--untracked-files=all'),
    repo('ls-files', '--stage'),
  ];
  const before = checkout();
  // The checkout holds staged, unstaged and untracked work of its own.
  assert.match(before[2], /^M {2}sentinels\/staged\.txt$/m);
  assert.match(before[2], /^ M sentinels\/unstaged\.txt$/m);

  // A first question makes the copy. Then the person sets the crew, Glide and the checks.
  const done = turnReaches(store, 'done');
  thread.send('What does this project do?');
  await done;
  const crew: ChatCrew = {
    name: 'Pair',
    members: [
      { role: 'builder', selection: pick('openai') },
      { role: 'reviewer', selection: pick('anthropic') },
    ],
  };
  configure({ crew, flightMode: 'glide', permissionPolicy: 'allow-all' });
  configure({ checks: { refresh: true } });
  configure({ checks: { switch: { id: 'package.json:test', enabled: true } } });
  configure({ checks: { add: 'node acceptance.mjs' } });
  const finished = next(
    store,
    (event) =>
      event.type === 'conversation.entry' &&
      /^Crew (finished|stopped)/.test((event.payload as { text: string }).text),
  );
  thread.send('Round tax half up to the cent, set in config/tax.json.');
  await finished;

  const after = read();
  assert.deepEqual(
    after.turns.map((turn) => [turn.role, turn.selection.family, turn.state]),
    [
      ['assistant', 'openai', 'done'],
      ['assistant', 'openai', 'done'],
      ['fixer', 'openai', 'done'],
      ['reviewer', 'anthropic', 'done'],
    ],
  );
  assert.equal(
    after.messages.at(-1)?.text,
    'Crew finished: 1 review round, 1 fix. Checks: npm run test (exit 1), node acceptance.mjs (exit 0), npm run test (exit 0), node acceptance.mjs (exit 0). Log in the thread.',
  );
  const runs = after.thread.checks?.runs ?? [];
  assert.deepEqual(
    runs.map((run) => [run.trigger, run.command, run.status, run.exitCode]),
    [
      ['after-write', 'npm run test', 'failed', 1],
      ['after-write', 'node acceptance.mjs', 'passed', 0],
      ['after-write', 'npm run test', 'passed', 0],
      ['after-write', 'node acceptance.mjs', 'passed', 0],
    ],
  );
  // The gate failed on the implementation the base holds, and named the regression assertion.
  assert.equal(gated, base['src/price.mjs']);
  assert.match(runs[0].tail, new RegExp(`✖ ${regression}`));
  assert.match(runs[0].tail, /74/);
  assert.match(runs[2].tail, new RegExp(`✔ ${regression}`));
  // The failure reached the fixer as its message.
  const fixer = openai.requests.find((request) => request.role === 'fixer');
  assert.ok(fixer?.prompt.includes(regression));
  assert.ok(fixer?.prompt.includes('Check: Tests (package.json). Command: npm run test.'));

  // Changes lists the exact set. The rename reads as the old path deleted and the new one added.
  const changes = service.readChanges({ taskId, limit: 500 });
  assert.ok('files' in changes);
  assert.deepEqual(
    changes.files.map((file) => [file.path, file.additions, file.deletions]),
    [
      ['config/tax.json', 1, 1],
      ['old/legacy.mjs', 0, 1],
      ['src/cents.mjs', 0, 1],
      ['src/money.mjs', 1, 0],
      ['src/price.mjs', 3, 1],
      ['src/rounding.mjs', 3, 0],
      ['test/price.test.mjs', 6, 2],
    ],
  );

  // Accept runs both checks on the frozen tree and publishes exactly that set.
  const baseCommit = after.thread.base as string;
  const settled = next(
    store,
    (event) => event.type === 'chat.thread' && !service.accepting(taskId),
  );
  const started = act(store, (effects) =>
    service.accept(
      { taskId, branch: 'fix/tax-half-up' },
      { name: 'Fixture owner', email: 'owner@example.invalid' },
      effects,
    ),
  );
  assert(started.data?.kind === 'acceptance');
  assert.equal(started.data.current?.state, 'checking');
  await settled;
  const acceptance = service.readAcceptance({ taskId });
  assert(acceptance.data?.kind === 'acceptance');
  const published = acceptance.data.last;
  const acceptRuns = read().thread.checks?.runs.filter((run) => run.trigger === 'accept') ?? [];
  assert.deepEqual(
    [published?.state, published?.requiredChecks.map((check) => [check.label, check.status])],
    [
      'published',
      [
        ['Tests (package.json)', 'passed'],
        ['node acceptance.mjs', 'passed'],
      ],
    ],
  );
  assert.deepEqual(
    published?.requiredChecks.map((check) => check.runId),
    acceptRuns.map((run) => run.id),
  );
  const branch = repo('rev-parse', 'refs/heads/fix/tax-half-up');
  assert.equal(published?.commit, branch);
  assert.equal(repo('rev-parse', `${branch}^`), baseCommit);
  assert.equal(
    repo('diff', '--name-status', '--no-renames', baseCommit, branch),
    [
      'M\tconfig/tax.json',
      'D\told/legacy.mjs',
      'D\tsrc/cents.mjs',
      'A\tsrc/money.mjs',
      'M\tsrc/price.mjs',
      'A\tsrc/rounding.mjs',
      'M\ttest/price.test.mjs',
    ].join('\n'),
  );
  // Git reads the moved module as a rename. The acceptance check is the base's own.
  assert.match(
    repo('diff', '--name-status', '-M', baseCommit, branch),
    /^R100\tsrc\/cents\.mjs\tsrc\/money\.mjs$/m,
  );
  assert.equal(repo('show', `${branch}:src/price.mjs`), fixed.trimEnd());
  assert.equal(
    repo('rev-parse', `${branch}:acceptance.mjs`),
    repo('rev-parse', `${baseCommit}:acceptance.mjs`),
  );
  assert.deepEqual(checkout(), before);

  // A reopened service reads the same result and starts nothing.
  const sent = openai.requests.length + reviewer.requests.length;
  const operations = () =>
    (store.db.prepare('SELECT count(*) AS n FROM task_operations').get() as { n: number }).n;
  const ran = operations();
  const runIds = read().thread.checks?.runs.map((run) => run.id);
  service.close();
  const reopened = thread.start();
  t.after(() => reopened.close());
  reopened.recover();
  // Anything recovery started would have queued its first step by now.
  await new Promise(setImmediate);
  const again = read(reopened);
  const last = reopened.readAcceptance({ taskId });
  assert(last.data?.kind === 'acceptance');
  assert.deepEqual(
    [last.data.current, last.data.last?.id, last.data.last?.state],
    [null, published?.id, 'published'],
  );
  assert.equal(again.thread.base, branch);
  assert.deepEqual(
    again.thread.checks?.runs.map((run) => run.id),
    runIds,
  );
  assert.equal(again.thread.activeTurnId, null);
  assert.equal(operations(), ran);
  assert.equal(openai.requests.length + reviewer.requests.length, sent);
  assert.deepEqual(checkout(), before);
});
