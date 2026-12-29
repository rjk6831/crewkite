import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AwayRead,
  Command,
  CommandResult,
  NightPassLoop,
  NightPassRead,
} from '@crewkite/contracts';
import { PassKeeper } from './night-pass.ts';

const id = (prefix: string, digit: number) => `${prefix}_${String(digit).repeat(26)}`;
const SINCE = '2026-12-25T18:00:00.000Z';
const UNTIL = '2026-12-26T01:00:00.000Z';
const rules = 'a'.repeat(64);
const loop = { recipeId: id('rcp', 0), versionHash: 'b'.repeat(64) };
const read: NightPassRead = {
  pass: null,
  choices: [
    {
      projectId: id('prj', 0),
      name: 'demo-shop',
      level: 'merge',
      into: 'main of crew-kite/demo-shop',
      rules,
      held: null,
      loops: [{ ...loop, name: 'Dependency updates', next: null }],
    },
    {
      projectId: id('prj', 1),
      name: 'billing',
      level: 'deploy',
      into: 'main of crew-kite/billing',
      rules,
      held: null,
      loops: [],
    },
  ],
};
const project = (digit: number, loops: NightPassLoop[] = [], takeBack = false) => ({
  projectId: id('prj', digit),
  rules,
  loops,
  takeBack,
});
const ask = (...projects: ReturnType<typeof project>[]) => ({
  until: UNTIL,
  projects,
  again: null,
});

function keeper(answer = true) {
  const asked: { reason: string; message: string; detail: string }[] = [];
  let now = Date.parse(SINCE);
  const pass = new PassKeeper(
    async (words) => {
      asked.push(words);
      return answer;
    },
    () => now,
  );
  const heard = (command: string, data?: CommandResult['data']) =>
    pass.heard({ command } as Command, { outcome: 'applied', data } as CommandResult);
  const open = () =>
    heard('OpenNightPass', {
      kind: 'night-pass',
      pass: { since: SINCE, until: UNTIL, projects: [project(0)] },
      choices: [],
    });
  return {
    asked,
    heard,
    open,
    pass,
    clock: (time: string) => {
      now = Date.parse(time);
    },
  };
}
const away = (active: boolean, since = SINCE) =>
  ({ active, record: { since } }) as unknown as AwayRead;

test('the person approves the projects and loops by the names the controller gives them', async () => {
  const on = keeper();
  await on.pass.approve(ask(project(0, [loop], true), project(1)), read);
  const [words] = on.asked;
  assert.match(
    words?.reason ?? '',
    /^let every change that keeps your rules merge in demo-shop, and merge and deploy in billing until \d.*, and take back a merge that breaks its base$/,
  );
  assert.match(words?.message ?? '', /^Let changes merge and deploy until \d.*\?$/);
  assert.match(
    words?.detail ?? '',
    /\nThis one approval covers every merge and every deploy until then/,
  );
  assert.match(words?.detail ?? '', /A spot check or a hold waits for you\./);
  assert.deepEqual(words?.detail.split('\n').slice(0, 2), [
    'demo-shop: main of crew-kite/demo-shop. Loops: Dependency updates. A merge that breaks it is taken back.',
    'billing: main of crew-kite/billing, then a deploy. A merge that breaks it is left for you.',
  ]);
  const without = keeper();
  await without.pass.approve(ask(project(1)), read);
  assert.doesNotMatch(without.asked[0]?.reason ?? '', /take back/);
  const merges = keeper();
  await merges.pass.approve(ask(project(0)), read);
  assert.match(
    merges.asked[0]?.reason ?? '',
    /^let every change that keeps your rules merge in demo-shop until \d/,
  );
  assert.doesNotMatch(JSON.stringify(merges.asked), /deploy/);
  await assert.rejects(keeper(false).pass.approve(ask(project(0)), read), /was not confirmed/);
});

test('nobody is asked about a project or a loop the controller does not name', async () => {
  const on = keeper();
  for (const asked of [
    ask(project(2)),
    ask(project(0), project(1, [loop])),
    ask(project(0, [{ ...loop, versionHash: 'c'.repeat(64) }])),
    { ...ask(project(0)), again: SINCE },
  ])
    await assert.rejects(on.pass.approve(asked, read));
  assert.deepEqual(on.asked, []);
});

test('changed rules or a paused project stop the whole pass before the prompt', async () => {
  const [shop, billing] = read.choices;
  const request = ask(project(0, [loop]), project(1));
  for (const change of [{ rules: 'c'.repeat(64) }, { held: 'Landing is paused.' }]) {
    const { pass, asked } = keeper();
    const choices = [shop, { ...billing, ...change }];
    await assert.rejects(pass.approve(request, { ...read, choices }));
    assert.deepEqual(asked, []);
  }
});

test('an open pass is kept for the next controller until it ends in any way', () => {
  const kept = { until: UNTIL, projects: [project(0)], again: SINCE };
  const ends: [string, (on: ReturnType<typeof keeper>) => void][] = [
    ['I am back', (on) => on.heard('SetAway')],
    ['End the pass', (on) => on.heard('CloseNightPass')],
    ['its time is over', (on) => on.clock(UNTIL)],
    ['a terminal ended the time away', (on) => on.pass.seen(away(false))],
    ['a new time away began', (on) => on.pass.seen(away(true, UNTIL))],
  ];
  assert.equal(keeper().pass.again(), null);
  for (const [name, end] of ends) {
    const on = keeper();
    on.open();
    on.heard('ReadChatThread');
    on.pass.seen(away(true));
    assert.deepEqual(on.pass.again(), kept, name);
    end(on);
    assert.equal(on.pass.again(), null, name);
  }
});
