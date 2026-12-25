import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { measureLocalFileRanges, runTool } from './local-tools.ts';
import type { ThreadReads } from './thread-reader.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'local-tools-'));
  const scratch = join(root, 'scratch');
  const outside = join(root, 'outside');
  mkdirSync(scratch);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'outside\n');
  return { root, scratch, outside, context: { scratch, environment: { PATH: process.env.PATH } } };
}

test('Local range sizing counts complete source and refuses unreadable sections', () => {
  const { root, scratch, outside } = fixture();
  try {
    const utf8 = 'é\r\nleave this gap out\nnext';
    writeFileSync(join(scratch, 'utf8.txt'), utf8);
    writeFileSync(join(scratch, 'long-line.txt'), 'a'.repeat(501));
    writeFileSync(join(scratch, 'too-large.txt'), 'abcd\n'.repeat(14_000));
    const wide = `${'é'.repeat(45)}${'x'.repeat(455)}\n`.repeat(120);
    writeFileSync(join(scratch, 'wide.txt'), wide);
    symlinkSync(outside, join(scratch, 'outside'));
    const range = (path: string, end = 1) =>
      measureLocalFileRanges(scratch, path, [{ start: 1, end }]);
    assert.deepEqual(range('utf8.txt'), { bytes: Buffer.byteLength('é\r\n') });
    assert.deepEqual(range('utf8.txt', 3), { bytes: Buffer.byteLength(utf8) });
    assert.deepEqual(
      measureLocalFileRanges(scratch, 'utf8.txt', [
        { start: 3, end: 3 },
        { start: 1, end: 1 },
      ]),
      { bytes: Buffer.byteLength('é\r\nnext') },
    );
    assert.deepEqual(
      measureLocalFileRanges(scratch, 'utf8.txt', [
        { start: 1, end: 1 },
        { start: 4, end: 4 },
      ]),
      { range: { path: 'utf8.txt', span: { start: 4, end: 4 }, lines: 3 } },
    );
    for (const file of ['too-large.txt', 'outside/secret.txt', 'new.txt'])
      assert.deepEqual(range(file), { range: { path: file } }, file);
    assert.deepEqual(range('long-line.txt'), {
      range: { path: 'long-line.txt', span: { start: 1, end: 1 } },
    });
    assert.deepEqual(range('utf8.txt', 4), {
      range: { path: 'utf8.txt', span: { start: 1, end: 4 }, lines: 3 },
    });
    assert.ok(Buffer.byteLength(wide) < 64 * 1024);
    assert.deepEqual(range('wide.txt', 120), {
      range: { path: 'wide.txt', span: { start: 1, end: 120 } },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('edit refuses a missing or repeated match and applies a unique one with a diff', async () => {
  const { root, scratch, context } = fixture();
  try {
    const file = join(scratch, 'a.ts');
    const original = 'const a = 1;\nconst b = 1;\nconst c = 2;\n';
    writeFileSync(file, original);

    const repeated = await runTool('edit', { path: 'a.ts', old: '= 1;', new: '= 3;' }, context);
    assert.equal(repeated.status, 'error');
    assert.match(repeated.output, /appears 2 times/);
    const missing = await runTool('edit', { path: 'a.ts', old: 'const d', new: 'x' }, context);
    assert.equal(missing.status, 'error');
    assert.match(missing.output, /not found/);
    assert.equal(readFileSync(file, 'utf8'), original);

    const unique = await runTool(
      'edit',
      { path: 'a.ts', old: 'const c = 2;', new: 'const c = 4;' },
      context,
    );
    assert.equal(unique.status, 'ok');
    assert.equal(unique.kind, 'edit');
    assert.equal(readFileSync(file, 'utf8'), 'const a = 1;\nconst b = 1;\nconst c = 4;\n');
    assert.deepEqual(unique.diff, {
      path: 'a.ts',
      additions: 1,
      deletions: 1,
      patch: [
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,3 +1,3 @@',
        ' const a = 1;',
        ' const b = 1;',
        '-const c = 2;',
        '+const c = 4;',
        '',
      ].join('\n'),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('edit can use copied line numbers when the unnumbered text matches once', async () => {
  const { root, scratch, context } = fixture();
  try {
    const first = "        'tasks-dir': { type: 'string', multiple: true },";
    const last = "        'timeout-minutes': { type: 'string' },";
    const tag = "        tag: { type: 'string', multiple: true },";
    const old = `${first}\n85: ${last}`;
    const next = `${first}\n85: ${tag}\n86: ${last}`;
    const source = `${first}\n${last}\n`;
    const edited = `${first}\n${tag}\n${last}\n`;
    const path = 'cli.ts';
    const file = join(scratch, path);
    for (const { name, before, after, status } of [
      { name: 'numbered excerpt', before: source, after: edited, status: 'ok' },
      {
        name: 'CRLF source',
        before: source.replaceAll('\n', '\r\n'),
        after: edited.replaceAll('\n', '\r\n'),
        status: 'ok',
      },
      {
        name: 'ambiguous excerpt',
        before: source + source,
        after: source + source,
        status: 'error',
      },
      { name: 'literal match', before: `${old}\n`, after: `${next}\n`, status: 'ok' },
    ]) {
      writeFileSync(file, before);
      const result = await runTool('edit', { path, old, new: next }, context);
      assert.equal(result.status, status, name);
      assert.equal(readFileSync(file, 'utf8'), after, name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a listing never runs a program that the settings in the copy name', async () => {
  const { root, scratch, context } = fixture();
  try {
    const ran = join(root, 'ran');
    writeFileSync(join(root, 'named.sh'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o700 });
    writeFileSync(join(scratch, '.gitignore'), 'build/\n');
    mkdirSync(join(scratch, 'build'));
    writeFileSync(join(scratch, 'build', 'out.py'), 'def built():\n');
    writeFileSync(join(scratch, 'main.py'), 'def main():\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: scratch, stdio: 'ignore' });
    git('init', '--quiet');
    git('add', '--all');
    git('config', 'core.fsmonitor', join(root, 'named.sh'));
    const found = await runTool('search', { pattern: '^def ' }, context);
    assert.equal(found.output, 'main.py:1: def main():');
    assert.equal(existsSync(ran), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('search lists a copy that sits in an ignored folder of another repository', async () => {
  const { root, scratch, context } = fixture();
  try {
    execFileSync('git', ['init', '--quiet', root]);
    writeFileSync(join(root, '.gitignore'), 'scratch/\n');
    writeFileSync(join(scratch, 'main.py'), 'import os\n\ndef main():\n    pass\n');
    const found = await runTool('search', { pattern: '^def ' }, context);
    assert.equal(found.output, 'main.py:3: def main():');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a command keeps a character whole when its output arrives in pieces', async () => {
  const { root, context } = fixture();
  try {
    // One byte first, so every two-byte character sits across an even read size.
    writeFileSync(join(root, 'print.mjs'), "process.stdout.write('a' + '\u00e9'.repeat(200_000));");
    let output = '';
    await runTool(
      'run',
      { command: `'${process.execPath}' '${join(root, 'print.mjs')}'` },
      { ...context, permitted: true, onOutput: (text: string) => (output += text) },
    );
    assert.equal(output === `a${'\u00e9'.repeat(200_000)}`, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tools refuse paths that leave the scratch copy', async () => {
  const { root, scratch, outside, context } = fixture();
  try {
    symlinkSync(outside, join(scratch, 'link'));
    // A link whose target does not exist yet would create the file wherever it points.
    symlinkSync(join(outside, 'later.txt'), join(scratch, 'dangling.txt'));
    // `here` is the copy itself, so the kernel takes `here/..` to the folder above it. Read as
    // text, the same target names a decoy folder inside the copy.
    symlinkSync('.', join(scratch, 'here'));
    symlinkSync('here/../outside', join(scratch, 'escape'));
    mkdirSync(join(scratch, 'outside'));
    writeFileSync(join(scratch, 'outside', 'secret.txt'), 'decoy\n');
    mkdirSync(join(scratch, '.git'));
    writeFileSync(join(scratch, '.git', 'config'), '[core]\n');
    for (const [name, args, reason] of [
      ['read_range', { path: '../outside/secret.txt', start: 1, end: 1 }, /outside the project/],
      [
        'read_range',
        { path: join(outside, 'secret.txt'), start: 1, end: 1 },
        /outside the project/,
      ],
      ['read_range', { path: 'link/secret.txt', start: 1, end: 1 }, /through a link/],
      [
        'read_range',
        { path: join(scratch, '..', 'outside', 'secret.txt'), start: 1, end: 1 },
        /outside the project/,
      ],
      ['write', { path: 'link/new.txt', content: 'x' }, /through a link/],
      ['write', { path: 'dangling.txt', content: 'x' }, /through a link/],
      ['read_range', { path: 'escape/secret.txt', start: 1, end: 1 }, /through a link/],
      ['write', { path: 'escape/new.txt', content: 'x' }, /through a link/],
      // The same path in full. Other programs would open the file outside.
      [
        'read_range',
        { path: `${scratch}/here/../outside/secret.txt`, start: 1, end: 1 },
        /through a link/,
      ],
      ['edit', { path: '.git/config', old: '[core]', new: '[hooks]' }, /inside \.git/],
      ['write', { path: 'src/.GIT/config', content: 'x' }, /inside \.git/],
      ['write', { path: 'GIT~1/config', content: 'x' }, /inside \.git/],
    ] as const) {
      // Windows reads the `..` in that target as text, so the link names the decoy there.
      if (process.platform === 'win32' && args.path.startsWith('escape/')) continue;
      const outcome = await runTool(name, args, context);
      assert.equal(outcome.status, 'error', `${name} ${args.path}`);
      assert.match(outcome.output, reason);
    }
    assert.equal(existsSync(join(outside, 'new.txt')), false);
    assert.equal(existsSync(join(outside, 'later.txt')), false);
    // A model copies the absolute path it was shown. Inside the copy, it is the same file.
    writeFileSync(join(scratch, 'inside.txt'), 'kept\n');
    const absolute = await runTool(
      'read_range',
      { path: join(scratch, 'inside.txt'), start: 1, end: 1 },
      context,
    );
    assert.equal(absolute.status, 'ok', absolute.output);
    assert.match(absolute.output, /kept/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('thread tools read through the reader, are cut to the Local room and fail without one', async () => {
  const { root, scratch, context } = fixture();
  try {
    const long = 'x'.repeat(5000);
    const seen: unknown[] = [];
    const threads: ThreadReads = {
      turns: (args) => {
        seen.push(args);
        return {
          turns: [
            {
              id: 'trn_01J00000000000000000000001',
              sequence: 1,
              family: 'anthropic',
              model: 'model-a',
              role: 'assistant',
              status: 'done',
              startedAt: '2026-10-28T00:00:00.000Z',
              endedAt: null,
              reply: 'Renamed n.',
              changedFiles: 2,
            },
          ],
        };
      },
      turn: () => ({
        id: 'trn_01J00000000000000000000001',
        reply: long,
        truncated: false,
        copy: 'the copy is unchanged since',
        trace: [],
        files: ['a.ts'],
      }),
      diff: () => ({ diff: '--- a/a.ts', more: 'c1' }),
      checks: () => ({ lines: ['lint ok'] }),
      live: () => ({ state: 'none' }),
    };
    const run = (name: string, args: Record<string, unknown>, threadBytes = 4096) =>
      runTool(name, args, { ...context, threads, threadBytes });
    const turns = await run('thread_turns', { since: '0', limit: 5 });
    assert.equal(turns.status, 'ok', turns.output);
    assert.match(turns.output, /#1 trn_01J00000000000000000000001 anthropic model-a assistant/);
    // Numbers sent as strings reach the reader as numbers, with the schema default applied.
    assert.deepEqual(seen, [{ since: 0, limit: 5 }]);
    const cut = await run('thread_turn', { id: 'trn_01J00000000000000000000001' }, 1024);
    assert.match(cut.output, /\[cut to fit the Local context/);
    assert(Buffer.byteLength(cut.output) <= 1024);
    // No room left gives an empty read, and a room smaller than the notice gets the text alone.
    const none = await run('thread_turn', { id: 'trn_01J00000000000000000000001' }, 0);
    assert.equal(none.status, 'ok');
    assert.equal(none.output, '');
    const tiny = await run('thread_turn', { id: 'trn_01J00000000000000000000001' }, 20);
    assert.equal(Buffer.byteLength(tiny.output), 20);
    assert.doesNotMatch(tiny.output, /cut to fit/);
    assert.match((await run('thread_diff', {})).output, /cursor "c1"/);
    const dense = `+${'()[]{}'.repeat(16)}é\n+last changed line`;
    const page = (cursor?: string) =>
      runTool(
        'thread_diff',
        { cursor },
        {
          ...context,
          threadBytes: 256,
          threads: {
            ...threads,
            diff: (args) => ({
              diff: Buffer.from(dense)
                .subarray(Number(args.cursor ?? 0))
                .toString(),
              more: null,
            }),
          },
          fitsDiff: async (text) => Buffer.byteLength(text) <= 96,
        },
      );
    const first = (await page()).output;
    const more = /\n\[more: call thread_diff with cursor "(\d+)"\]$/.exec(first);
    assert.ok(more);
    const second = (await page(more[1])).output;
    assert.equal(first.slice(0, more.index) + second, dense);

    assert.match((await run('thread_checks', {})).output, /lint ok/);
    assert.equal((await run('thread_live', {})).output, 'No turn is running.');
    const bad = await run('thread_turn', { id: 'nope' });
    assert.equal(bad.status, 'error');
    const without = await runTool('thread_live', {}, context);
    assert.equal(without.status, 'error');
    assert.match(without.output, /not available/);
    assert.equal(existsSync(scratch), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bounded file read returns complete numbered lines and the next start', async () => {
  const { root, scratch, context } = fixture();
  try {
    writeFileSync(
      join(scratch, 'notes.txt'),
      ['one', 'tŵo', 'three', 'four', 'five', 'six', ''].join('\n'),
    );
    const first = 'notes.txt lines 2-3 of 6\n2: tŵo\n3: three\nNext start: 4';
    for (const limit of [
      { readBytes: Buffer.byteLength(first) },
      {
        fitsRange: async (text: string) =>
          Buffer.byteLength(JSON.stringify(text)) <= Buffer.byteLength(JSON.stringify(first)),
      },
    ]) {
      const page = await runTool(
        'read_range',
        { path: 'notes.txt', start: 2, end: 6 },
        { ...context, ...limit },
      );
      assert.equal(page.output, first);
      const next = await runTool('read_range', { path: 'notes.txt', start: 4, end: 6 }, context);
      assert.equal(next.output, 'notes.txt lines 4-6 of 6\n4: four\n5: five\n6: six');
    }
    const tiny = await runTool(
      'read_range',
      { path: 'notes.txt', start: 2, end: 6 },
      { ...context, readBytes: 5 },
    );
    assert.equal(tiny.output, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('read_range reads lines of a file past the whole-file limit and gives the same answer as a small one', async () => {
  const { root, scratch, context } = fixture();
  try {
    // Over the 8 MiB whole-file read, with a last line that has no newline.
    const row = (index: number) => `line ${index} ${'x'.repeat(90)}`;
    const count = 100_000;
    const body = `${Array.from({ length: count }, (_, index) => row(index + 1)).join('\n')}`;
    writeFileSync(join(scratch, 'big.log'), body);
    writeFileSync(join(scratch, 'small.log'), `${row(1)}\n${row(2)}\n${row(3)}`);
    const cases: [string, number, number, RegExp][] = [
      ['big.log', 1, 2, /^big\.log lines 1-2 of 100000\n1: line 1 x+\n2: line 2 x+$/],
      [
        'big.log',
        99_999,
        100_000,
        /^big\.log lines 99999-100000 of 100000\n99999: line 99999 x+\n100000: line 100000 x+$/,
      ],
      ['small.log', 2, 3, /^small\.log lines 2-3 of 3\n2: line 2 x+\n3: line 3 x+$/],
    ];
    for (const [path, start, end, expected] of cases) {
      const read = await runTool('read_range', { path, start, end }, context);
      assert.equal(read.status, 'ok', path);
      assert.match(read.output, expected, `${path} ${start}-${end}`);
    }
    const past = await runTool(
      'read_range',
      { path: 'big.log', start: 100_001, end: 100_001 },
      context,
    );
    assert.equal(past.status, 'error');
    assert.match(past.output, /has 100000 lines/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('search covers every file and says how many were too large to search', async () => {
  const { root, scratch, context } = fixture();
  try {
    // More files than the old 20,000-file walk, with the only match sorted last.
    const many = join(scratch, 'many');
    mkdirSync(many);
    for (let index = 0; index < 20_050; index++)
      writeFileSync(join(many, `f${String(index).padStart(5, '0')}.txt`), 'nothing here\n');
    writeFileSync(join(many, 'zz-last.txt'), 'needle\n');
    writeFileSync(join(scratch, 'huge.txt'), `needle\n${'y'.repeat(1024 * 1024)}`);
    const found = await runTool('search', { pattern: 'needle' }, context);
    assert.equal(
      found.output,
      'many/zz-last.txt:1: needle\n1 file over 1 MiB was not searched. Use read_range or run on them.',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('read_range on a large file cuts long lines on a character, keeps CRLF breaks and a last bare CR', async () => {
  const { root, scratch, context } = fixture();
  try {
    // Line 1 is one byte then two-byte characters, so the 2,000 byte keep ends inside one.
    // Line 2 ends in CRLF. A filler line takes the file past 8 MiB. The last line ends in a bare CR.
    const body = Buffer.concat([
      Buffer.from(`a${'é'.repeat(3000)}\n`),
      Buffer.from('crlf\r\n'),
      Buffer.from(`${'z'.repeat(9 * 1024 * 1024)}\n`),
      Buffer.from('end\r'),
    ]);
    writeFileSync(join(scratch, 'mixed.log'), body);
    const read = await runTool('read_range', { path: 'mixed.log', start: 1, end: 4 }, context);
    assert.equal(read.status, 'ok');
    const rows = read.output.split('\n');
    assert.equal(rows[0], 'mixed.log lines 1-4 of 4');
    assert.equal(rows[1], `1: a${'é'.repeat(499)} [line cut]`);
    assert.equal(rows[2], '2: crlf');
    assert.equal(rows[3], `3: ${'z'.repeat(500)} [line cut]`);
    assert.equal(rows[4], '4: end\r');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
