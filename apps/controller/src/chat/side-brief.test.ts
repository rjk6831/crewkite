import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutThreadToolsLine } from './prompt.ts';
import {
  estimateTokens,
  SIDE_BRIEF_BYTES,
  type SideBriefInput,
  sideBrief,
  sideRoom,
} from './side-brief.ts';

// A thread of 26 exchanges, about 39 KiB: far past what an 8,192 window can carry whole.
const earlier = Array.from({ length: 50 }, (_, index) => ({
  role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
  text: `${index === 0 ? 'OLDEST ' : ''}${'Turn text about the order total. '.repeat(24)}`,
}));
const thread: SideBriefInput = {
  family: 'local',
  question: 'Why does net.mjs clamp at zero?',
  window: 8192,
  systemBytes: 1200,
  threadTools: true,
  person: 'Implement netMinor in net.mjs.',
  reply: `NEWEST REPLY ${'netMinor now clamps at zero. '.repeat(40)}`,
  replied: true,
  running: 'The builder is running now on OpenAI (fixture-model). In progress: Run tests.',
  files: ['net.mjs +2 -0', 'cart.mjs +9 -3'],
  patches: [
    {
      path: 'net.mjs',
      patch: '@@ -1 +1,3 @@\n+export function netMinor(a, b) {\n+  return Math.max(0, a - b);',
    },
    { path: 'cart.mjs', patch: '@@ -1 +1 @@\n+UNNAMED PATCH' },
  ],
  earlier,
};
const total = (input: SideBriefInput) =>
  Buffer.byteLength(
    [input.person, input.reply, ...input.earlier.map((entry) => entry.text)].join('\n\n'),
  );

test('a side question brief fits the window its model reported', () => {
  assert.ok(total(thread) > 38 * 1024, 'the thread runs past the window');
  const rows: { name: string; input: SideBriefInput; check: (text: string) => void }[] = [
    {
      name: 'an 8,192 window keeps the question, the latest exchange and the named patch',
      input: thread,
      check: (text) => {
        assert.ok(estimateTokens(text, 'local') <= sideRoom(8192, 1200, 'local'));
        assert.ok(text.endsWith('Side question from the person:\nWhy does net.mjs clamp at zero?'));
        assert.match(text, /Person:\nImplement netMinor in net\.mjs\./);
        assert.match(text, /NEWEST REPLY/);
        assert.match(text, /In progress: Run tests\./);
        assert.match(text, /^cart\.mjs \+9 -3$/m);
        assert.match(text, /return Math\.max\(0, a - b\);/);
        assert.doesNotMatch(text, /UNNAMED PATCH/);
        assert.doesNotMatch(text, /OLDEST/);
        assert.match(text, /Older turns did not fit\. thread_turns reads them\./);
      },
    },
    {
      name: 'no reported window keeps the packet bound',
      input: {
        ...thread,
        family: 'openai',
        window: null,
        earlier: Array.from({ length: 300 }, (_, index) => ({
          role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
          text: 'x'.repeat(600),
        })),
      },
      check: (text) => {
        assert.ok(Buffer.byteLength(text) <= SIDE_BRIEF_BYTES);
        assert.ok(Buffer.byteLength(text) > 64 * 1024, 'it fills up to the bound');
      },
    },
    {
      name: 'a reply that came before the person asked again prints first, under its own heading',
      input: { ...thread, replied: false },
      check: (text) => {
        assert.doesNotMatch(text, /The latest exchange in the thread/);
        assert.match(
          text,
          /The newest reply in the thread:\n\nNEWEST REPLY[\s\S]*\n\nThe person's newest message in the thread:\n\nImplement netMinor in net\.mjs\.\n\nThe builder is running now/,
        );
      },
    },
    {
      name: "a brief CrewKite wrote for a crew role never reads as the person's",
      input: {
        ...thread,
        person: 'Review the diff.',
        personBrief: "CrewKite's brief to the reviewer",
        earlier: [
          { role: 'user', text: 'Fix rounding.' },
          { role: 'user', text: 'Check it.', brief: "CrewKite's brief to the fixer" },
        ],
      },
      check: (text) => {
        assert.ok(text.includes("CrewKite's brief to the fixer:\n> Check it."));
        assert.ok(text.includes('Person:\nFix rounding.'));
        assert.ok(
          text.includes(
            "The latest exchange in the thread:\n\nCrewKite's brief to the reviewer:\n> Review the diff.",
          ),
        );
        assert.doesNotMatch(text, /Person:\n(Review the diff|Check it)\./);
      },
    },
    {
      name: 'without thread tools the lines that name them come out',
      input: {
        ...thread,
        leftOut:
          "Left out 1 earlier reply whose copy changed, was not recorded or was a plan slice's own: t1. thread_turn reads any of them.",
      },
      check: (text) => {
        assert.match(text, /thread_turns reads them/);
        const bare = withoutThreadToolsLine(text);
        assert.doesNotMatch(bare, /thread_turn|Thread tools/);
        assert.ok(bare.startsWith('Side question to Local about this thread.'));
      },
    },
    {
      name: "project notes that fill Local's estimate leave the question alone for the exact count",
      input: { ...thread, window: 4096, systemBytes: 4436 },
      check: (text) => {
        assert.ok(text.startsWith('Side question to Local about this thread.'));
        assert.ok(text.endsWith('Side question from the person:\nWhy does net.mjs clamp at zero?'));
        assert.doesNotMatch(text, /Person:|NEWEST REPLY|cart\.mjs/);
      },
    },
  ];
  for (const row of rows) {
    const brief = sideBrief(row.input);
    assert.equal(brief.kind, 'brief', row.name);
    if (brief.kind === 'brief') row.check(brief.text);
  }
  // The reserve: the reply floor, the margin, the system context and the framing. Local counts two
  // bytes a token, so the same system context takes more of its window.
  assert.equal(sideRoom(8192, 1200, 'openai'), 4566);
  assert.equal(sideRoom(8192, 1200, 'local'), 4366);
  // A question the window cannot hold is refused with the counts. Local leaves that to the
  // adapter, which counts exactly.
  const long = sideBrief({ ...thread, family: 'openai', question: 'Why? '.repeat(4000) });
  assert.equal(long.kind, 'too-large');
  if (long.kind === 'too-large') assert.ok(long.tokens > long.room);
});
