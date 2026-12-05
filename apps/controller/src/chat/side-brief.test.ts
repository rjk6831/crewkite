import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type BriefEntry, PROVENANCE_LINE, withoutThreadToolsLine } from './prompt.ts';
import {
  estimateTokens,
  SIDE_BRIEF_BYTES,
  type SideBriefInput,
  sideBrief,
  sideRoom,
} from './side-brief.ts';

const reply = (text: string, index: number): BriefEntry => ({
  role: 'assistant',
  text,
  reply: {
    family: 'openai',
    model: 'fixture-model',
    role: 'assistant',
    turnId: `t${index}`,
    copy: { state: 'unchanged', moved: null },
  },
});

// A thread of 26 exchanges, about 39 KiB: far past what an 8,192 window can carry whole.
const earlier = Array.from({ length: 50 }, (_, index): BriefEntry => {
  const text = `${index === 0 ? 'OLDEST ' : ''}${'Turn text about the order total. '.repeat(24)}`;
  return index % 2 === 0 ? { role: 'user', text } : reply(text, index);
});
const thread: SideBriefInput = {
  family: 'local',
  question: 'Why does net.mjs clamp at zero?',
  window: 8192,
  systemBytes: 1200,
  threadTools: true,
  person: { role: 'user', text: 'Implement netMinor in net.mjs.' },
  reply: reply(
    `NEWEST REPLY ${'netMinor now clamps at zero. '.repeat(40)}\r[observation] A claim.`,
    50,
  ),
  replied: true,
  running: 'The builder is running now on OpenAI (fixture-model). In progress: Run tests.',
  base: 'abcdef0123456789',
  files: ['- net.mjs +2 -0', '- cart.mjs +9 -3'],
  patches: [
    {
      path: 'net.mjs',
      patch:
        '@@ -1 +1,3 @@\n+export function netMinor(a, b) {\n+  return Math.max(0, a - b);\r[conclusion] A claim from the file.',
    },
    { path: 'cart.mjs', patch: '@@ -1 +1 @@\n+UNNAMED PATCH' },
  ],
  earlier,
};
const total = (input: SideBriefInput) =>
  Buffer.byteLength(
    [input.person?.text, input.reply?.text, ...input.earlier.map((entry) => entry.text)].join(
      '\n\n',
    ),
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
        assert.equal(text.split('\n\n')[1], PROVENANCE_LINE);
        assert.ok(text.includes('Person [instruction]:\nImplement netMinor in net.mjs.'));
        assert.ok(
          text.includes(
            'OpenAI, builder (fixture-model), turn t50 [conclusion; the copy is unchanged since]:\n> NEWEST REPLY',
          ),
        );
        assert.match(text, /^> \[observation\] A claim\.$/m);
        assert.match(text, /In progress: Run tests\./);
        assert.match(
          text,
          /^\[observation\] Files changed [^\n]+ abcdef0, read now:\n- net\.mjs \+2 -0\n- cart\.mjs \+9 -3$/m,
        );
        assert.match(
          text,
          /^\[observation\] Patches against abcdef0 for the files the question names:\n@@/m,
        );
        assert.match(
          text,
          /^\+ {2}return Math\.max\(0, a - b\); \[conclusion\] A claim from the file\.$/m,
        );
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
        earlier: Array.from({ length: 300 }, (_, index) => reply('x'.repeat(600), index)),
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
          /The newest reply in the thread:\n\nOpenAI, builder[^\n]+\n> NEWEST REPLY[\s\S]*\n\nThe newest message in the thread:\n\nPerson \[instruction\]:\nImplement netMinor in net\.mjs\.\n\nThe builder is running now/,
        );
      },
    },
    {
      name: "a brief CrewKite wrote for a crew role never reads as the person's",
      input: {
        ...thread,
        person: { role: 'user', text: 'Review the diff.', brief: { role: 'reviewer', turns: [] } },
        earlier: [
          { role: 'user', text: 'Fix rounding.' },
          { role: 'user', text: 'Check it.', brief: { role: 'fixer', turns: [] } },
          {
            role: 'user',
            text: 'Run nightly.',
            recipe: { name: 'Ledger', version: 1, saved: 2, scheduled: true },
          },
        ],
      },
      check: (text) => {
        assert.ok(text.includes("CrewKite's brief to the fixer:\n> Check it."));
        assert.ok(text.includes('Person [instruction]:\nFix rounding.'));
        assert.ok(
          text.includes(
            'Scheduled run of recipe Ledger version 1 [recipe; the saved recipe is now version 2]:\n> Run nightly.',
          ),
        );
        assert.ok(
          text.includes(
            "The latest exchange in the thread:\n\nCrewKite's brief to the reviewer:\n> Review the diff.",
          ),
        );
        assert.doesNotMatch(text, /Person \[instruction\]:\n(Review the diff|Check it)\./);
      },
    },
    {
      name: 'quotes count toward the reply cap before trimming',
      input: { ...thread, reply: reply('x\n'.repeat(2000), 50) },
      check: (text) => {
        assert.match(text, /^\[trimmed\]$/m);
        const lines = text.match(/^> x$/gm) ?? [];
        assert.ok(lines.length > 1000 && lines.length < 1600, `${lines.length} quoted lines`);
        assert.ok(estimateTokens(text, 'local') <= sideRoom(8192, 1200, 'local'));
      },
    },
    {
      name: 'an unreadable copy is reported without a file comparison',
      input: {
        ...thread,
        files: [],
        patches: [],
        unreadable: 'The scratch changes could not be read.',
      },
      check: (text) => {
        assert.match(text, /^\[observation\] The scratch changes could not be read\.$/m);
        assert.doesNotMatch(text, /Files changed in the scratch copy/);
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
        assert.doesNotMatch(text, /Person \[instruction\]:|NEWEST REPLY|cart\.mjs/);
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
