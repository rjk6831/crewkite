import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ChatCheck, commandWords, stageChecks } from './checks.ts';

const check = (command: string, enabled = true): ChatCheck => ({
  id: command.replace(/[^a-z]/g, '-'),
  label: command,
  kind: 'custom',
  source: 'custom',
  command,
  resolved: command,
  enabled,
  pin: null,
});
const commands = (items: readonly ChatCheck[]) => items.map((item) => item.command).join(', ');

test('a command splits into plain words, and a stage runs the checks its list and the recipe leave it', () => {
  // Claim: a command needs no shell when its words say all it does, and only its first word can
  // name one. The controller runs a stage, and the chart draws its gate, by one rule. A stage list
  // names commands the way the recipe wrote them, and it matches a thread check whose words are
  // the same.
  const words: [string, string, string[] | null][] = [
    ['plain words', 'npm  run test ', ['npm', 'run', 'test']],
    ['a shell by name', 'sh -c test', null],
    ['a shell by path', '/bin/sh -c test', null],
    ['a shell with a trailing slash', 'sh/ -c test', null],
    ['a shell in capitals', 'BASH -c test', null],
    ['a shell name later in the command', 'npm run sh', ['npm', 'run', 'sh']],
    ['a drive letter is a plain word here', 'C:sh -c test', ['C:sh', '-c', 'test']],
    ['shell syntax', 'npm test && rm x', null],
    ['nothing', '   ', null],
    ['32 words', 'a '.repeat(32), Array(32).fill('a')],
    ['33 words', 'a '.repeat(33), null],
    ['a word of 200 characters', 'x'.repeat(200), ['x'.repeat(200)]],
    ['a word of 201 characters', 'x'.repeat(201), null],
  ];
  for (const [name, command, expected] of words)
    assert.deepEqual(commandWords(command), expected, name);

  const items = [check('pnpm lint'), check('pnpm test'), check('pnpm build', false), check('make')];
  const own = ['pnpm  lint', 'pnpm test', 'pnpm build'];
  const stages: [string, readonly string[] | null, string][] = [
    ['a stage the recipe leaves out runs every enabled check', null, 'pnpm lint, pnpm test, make'],
    [
      'a list narrows the recipe checks, named with other spacing',
      ['pnpm  lint'],
      'pnpm lint, make',
    ],
    ['an empty list runs only checks the recipe does not hold', [], 'make'],
    ['a check switched off does not run though named', ['pnpm build'], 'make'],
  ];
  for (const [name, list, expected] of stages)
    assert.equal(commands(stageChecks(items, { commands: list, own })), expected, name);
});
