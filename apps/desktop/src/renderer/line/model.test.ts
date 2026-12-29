import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LineNumbers } from '@crewkite/contracts';
import { facts, fixesText, lengthText, stationsOf, track } from './model.ts';

const NUMBERS: LineNumbers = {
  entered: 4,
  landed: 2,
  firstTime: 1,
  repaired: 1,
  takenBack: 1,
  held: 1,
  picked: 0,
  unread: 0,
  stopped: 0,
  medianMs: 47 * 60_000,
  turns: 5,
  tokensIn: 1_240_000,
  tokensOut: 8_400,
  tokensInTurns: 4,
  tokensOutTurns: 4,
  spend: null,
};
const marks = (...input: Parameters<typeof track>) =>
  track(...input)
    .map(({ mark }) => mark)
    .join(' ');

test('a track ends where the rules end, and shows a fix only on a change that had one', () => {
  assert.deepEqual(stationsOf('branch'), ['build', 'review', 'fix', 'checks']);
  assert.equal(stationsOf('pull-request').at(-1), 'queue');
  assert.equal(stationsOf('deploy').at(-1), 'deploy');
  assert.equal(
    marks({ station: 'queue', fixes: 0 }, 'merge'),
    'past past skipped past here ahead ahead',
  );
  assert.equal(marks({ station: 'checks', fixes: 2 }, 'branch'), 'past past past here');
  assert.equal(marks({ station: 'build', fixes: 0 }, 'branch'), 'here ahead ahead ahead');
});

test('the fix that runs now is not told as a fix the change already had', () => {
  assert.equal(fixesText({ station: 'fix', fixes: 1 }), '');
  assert.equal(fixesText({ station: 'fix', fixes: 2 }), ', fix 2');
  assert.equal(fixesText({ station: 'merge', fixes: 1 }), ', after 1 fix');
  assert.equal(fixesText({ station: 'merge', fixes: 0 }), '');
});

test('the numbers name what they are a share of, and what nobody reported', () => {
  const value = (numbers: Partial<LineNumbers>, label: string) =>
    facts({ ...NUMBERS, ...numbers }).find((fact) => fact.label === label)?.value;
  assert.equal(value({}, 'Right the first time'), '1 of 4');
  assert.equal(value({ landed: 0, takenBack: 0, held: 0 }, 'Right the first time'), 'None yet');
  assert.equal(value({}, 'Tokens'), '1.2M in, 8.4K out (4 of 5 turns)');
  assert.equal(value({ tokensIn: null, tokensOut: null }, 'Tokens'), 'Not reported');
  assert.equal(value({}, 'Time per change'), '47 min');
  assert.equal(value({ medianMs: null }, 'Time per change'), undefined);
  assert.equal(value({}, 'Taken off by you'), undefined);
  assert.equal(value({ stopped: 2 }, 'Right the first time'), '1 of 6');
  assert.equal(value({}, 'Spot checks'), undefined);
  assert.equal(value({ picked: 2 }, 'Spot checks'), '2');
  assert.equal(value({ picked: 2, unread: 1 }, 'Spot checks'), '2, 1 to read');
  // One the person has yet to read has not come to an end.
  assert.equal(value({ picked: 2, unread: 1 }, 'Right the first time'), '1 of 4');
});

test('a length of time is told in its two largest units', () => {
  const minutes = (count: number) => lengthText(count * 60_000);
  assert.deepEqual([0, 1, 60, 190, 1440, 3130].map(minutes), [
    'under 1 min',
    '1 min',
    '1 h',
    '3 h 10 min',
    '1 d',
    '2 d 4 h',
  ]);
});
