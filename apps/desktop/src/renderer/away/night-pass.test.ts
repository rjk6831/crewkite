import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type NightPassChoice, projectLabels } from '@crewkite/contracts';
import { clock } from './model.ts';
import {
  backLine,
  choiceLine,
  passedLine,
  passLine,
  passProjects,
  pickProject,
} from './night-pass.ts';

const choice = (digit: number, patch: Partial<NightPassChoice> = {}): NightPassChoice => ({
  projectId: `prj_${String(digit).repeat(26)}`,
  name: `project ${digit}`,
  level: 'merge',
  into: 'main of crew-kite/demo-shop',
  rules: String(digit).repeat(64),
  held: null,
  loops: [
    {
      recipeId: `rcp_${String(digit).repeat(26)}`,
      versionHash: 'b'.repeat(64),
      name: 'Nightly',
      next: null,
    },
  ],
  ...patch,
});
const [one, two, three] = [choice(1), choice(2, { held: 'Landing is paused.' }), choice(3)];

test('a pass names what is picked and can be covered, with the rules as they were read', () => {
  const picks = {
    [one.projectId]: {
      ...pickProject(one),
      loops: [one.loops[0], choice(9).loops[0]],
      takeBack: false,
    },
    [two.projectId]: pickProject(two),
    [three.projectId]: pickProject(three),
    [choice(7).projectId]: pickProject(choice(7)),
  };
  assert.deepEqual(passProjects([one, two, three], picks), [
    {
      projectId: one.projectId,
      rules: one.rules,
      loops: [{ recipeId: `rcp_${'1'.repeat(26)}`, versionHash: 'b'.repeat(64) }],
      takeBack: false,
    },
    { projectId: three.projectId, rules: three.rules, loops: [], takeBack: true },
  ]);
  assert.deepEqual(passProjects([one, two, three], {}), []);
});

test('a refresh cannot replace the rules or loop version picked for a night pass', () => {
  const [loop] = one.loops;
  const picks = {
    [one.projectId]: { ...pickProject(one), loops: [loop], takeBack: false },
    [three.projectId]: pickProject(three),
  };
  const changed = choice(1, { rules: 'a'.repeat(64) });
  const resaved = choice(1, { loops: [{ ...loop, versionHash: 'c'.repeat(64) }] });

  const other = { projectId: three.projectId, rules: three.rules, loops: [], takeBack: true };
  const [picked] = passProjects([one, three], picks);
  assert.deepEqual(picked.loops, [{ recipeId: loop.recipeId, versionHash: loop.versionHash }]);
  assert.deepEqual(passProjects([changed, three], picks), [other]);
  const refreshed = passProjects([resaved, three], picks);
  assert.deepEqual(
    refreshed.find(({ projectId }) => projectId === three.projectId),
    other,
  );
  assert.deepEqual(
    refreshed.flatMap(({ loops }) => loops),
    [],
  );
});

test('each line says where changes go, or why they cannot', () => {
  assert.equal(choiceLine(one), 'Merges into main of crew-kite/demo-shop');
  assert.equal(
    choiceLine({ ...one, level: 'deploy' }),
    'Merges into main of crew-kite/demo-shop, then deploys',
  );
  assert.equal(choiceLine(two), 'Landing is paused.');
  assert.match(
    backLine(one),
    /^CrewKite merges a pull request that undoes it\. The project pauses/,
  );
  assert.match(backLine({ level: 'deploy' }), / undoes it and deploys again\. The project pauses/);
  assert.equal(passLine({ pass: null, choices: [one] }), null);
  assert.equal(passedLine(['a', 'b', 'c']), 'A night pass let changes land in a, b and c.');
  assert.equal(passedLine([]), null);
  assert.equal(
    passedLine(['a', 'b'], true),
    'A night pass let changes land in a and b. The report leaves out further projects.',
  );
});

test('a later folder cannot reuse either name shown in a pass', () => {
  const record = { nightPass: ['shop', 'shop (2)'], nightPassIds: ['a', 'b'] };
  const projects = [
    { id: 'b', name: 'shop' },
    { id: 'c', name: 'shop' },
  ];
  assert.deepEqual(projectLabels(projects, record), [
    { id: 'b', name: 'shop (2)' },
    { id: 'c', name: 'shop (3)' },
  ]);
  const long = 'ก'.repeat(100);
  const labeled = projectLabels(
    projects.map((project) => ({ ...project, name: long })),
    null,
  );
  assert.deepEqual(
    labeled.map(({ name }) => name),
    ['ก'.repeat(66), `${'ก'.repeat(65)} (2)`],
  );
});

test('an open pass says where changes can still land after a refresh', () => {
  const pass = {
    since: '2026-12-25T18:00:00.000Z',
    until: '2026-12-26T01:00:00.000Z',
    projects: passProjects([one, three], {
      [one.projectId]: pickProject(one),
      [three.projectId]: pickProject(three),
    }),
  };
  const until = clock(pass.until);
  const first = `A night pass lets changes land in project 1 until ${until}.`;
  const open = `A night pass is open until ${until}.`;
  const changed = choice(3, { rules: 'f'.repeat(64) });
  const held = choice(3, { held: 'Landing is paused.' });
  const cases: [NightPassChoice[], string][] = [
    [[one, three], `A night pass lets changes land in project 1 and project 3 until ${until}.`],
    [[one, changed], `${first} The rules changed in project 3. This pass no longer applies there.`],
    [[one, held], `${first} Landing is on hold in project 3.`],
    [[one], `${first} The pass names 1 project no longer listed for merging.`],
    [[], `${open} The pass names 2 projects no longer listed for merging.`],
  ];
  for (const [choices, expected] of cases) assert.equal(passLine({ pass, choices }), expected);
});
