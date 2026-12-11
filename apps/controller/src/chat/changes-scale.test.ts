import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type {
  ChatChangeEntry,
  ChatChangesRead,
  ChatTurn,
  CommandResult,
  Event,
  Task,
} from '@crewkite/contracts';
import { createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import type { Controller } from '../commands/controller.ts';
import { git } from '../host/source.ts';
import { setup } from '../store/controller-fixture.ts';
import { scratchChanges } from './changes.ts';
import { patchSections } from './prompt.ts';

const selection = { family: 'openai', model: 'model-a', effort: 'default' } as const;

function turnDone(controller: Pick<Controller, 'store'>) {
  return new Promise<Event>((resolve) => {
    const stop = controller.store.subscribe((event) => {
      if (event.type !== 'chat.turn' || (event.payload as ChatTurn).state !== 'done') return;
      stop();
      resolve(event);
    });
  });
}

/**
 * A thread whose base commit holds `files` (a mode of 0o755 marks an executable), after one turn
 * that left the scratch copy as the base has it. `checkout` runs after the commit and before the
 * thread starts, so it can leave work in the checkout that the commit lacks.
 */
async function thread(
  t: TestContext,
  files: Record<string, string | { content: string; mode: number }>,
  checkout?: (directory: string) => void,
  turns = 2,
) {
  const adapter = createScriptedChatAdapter({
    family: 'openai',
    turns: Array.from({ length: turns }, () => [
      { kind: 'text' as const, itemId: 'reply', chunks: ['Done.'] },
    ]),
  });
  const context = await setup(t, {
    chatAdapters: new Map([['openai', adapter]]),
    identity: { name: 'Fixture owner', email: 'owner@example.invalid' },
  });
  const { controller, command, source } = context;
  const repo = (...args: string[]) => git(source.directory, args).toString('utf8').trim();
  for (const [path, value] of Object.entries(files)) {
    mkdirSync(join(source.directory, path, '..'), { recursive: true });
    const { content, mode } = typeof value === 'string' ? { content: value, mode: 0o644 } : value;
    writeFileSync(join(source.directory, path), content);
    chmodSync(join(source.directory, path), mode);
  }
  repo('add', '-A');
  git(source.directory, ['commit', '-qm', 'fixture'], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-12-12T18:00:00Z',
  });
  checkout?.(source.directory);
  const task = (await controller.execute(context.draft, 'local-owner')).entity as Task;
  const run = (name: string, payload: object) =>
    controller.execute(
      command(name, { taskId: task.id, ...payload }, task.revision),
      'local-owner',
    ) as Promise<CommandResult>;
  const read = (name: string, payload: object = {}) =>
    controller.execute(command(name, { taskId: task.id, ...payload }), 'local-owner');
  const send = async (text: string) => {
    const done = turnDone(controller);
    await run('SendChatMessage', { text, selection });
    await done;
  };
  await send('Edit the files.');
  const scratch = adapter.requests[0].scratch.directory;
  const page = async (payload: object = {}) => {
    const result = await read('ReadChatChanges', payload);
    assert.equal(result.outcome, 'applied', result.next);
    return result.data as ChatChangesRead;
  };
  /** Every entry across pages, and how many pages it took. */
  const all = async () => {
    const files: ChatChangeEntry[] = [];
    let after: string | undefined;
    let listing: string | null = null;
    let pages = 0;
    do {
      const next = await page({ ...(after ? { after } : {}), ...(listing ? { listing } : {}) });
      listing ??= next.listing;
      files.push(...next.files);
      after = next.next ?? undefined;
      pages++;
    } while (after);
    return { files, pages, listing };
  };
  return { controller, run, page, all, send, scratch, repo, source, adapter };
}

test('250 changed files with over 1 MiB of patch page across reads with every patch and the last hunk', {
  timeout: 60000,
}, async (t) => {
  const count = 250;
  const name = (index: number) => `many/f${String(index).padStart(3, '0')}.txt`;
  const row = (index: number, line: number, edited: boolean) =>
    `${edited && line % 16 === 0 ? 'edited' : 'line'} ${line} of file ${index}`.padEnd(40, '.');
  const text = (index: number, edited: boolean) =>
    Array.from({ length: 400 }, (_, line) => `${row(index, line + 1, edited)}\n`).join('');
  const at = await thread(
    t,
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [name(index), text(index, false)]),
    ),
  );
  for (let index = 0; index < count; index++)
    writeFileSync(join(at.scratch, name(index)), text(index, true));
  const { files, pages } = await at.all();
  assert.deepEqual(
    files.map((file) => file.path),
    Array.from({ length: count }, (_, index) => name(index)),
    'every file once, in path order',
  );
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.patch ?? ''), 0);
  assert.ok(bytes > 1024 * 1024, `${bytes} bytes of patch`);
  assert.ok(pages > 1, 'the read limit splits the list');
  for (const file of files) {
    assert.ok(file.patch?.startsWith(`--- a/${file.path}\n`), file.path);
    assert.deepEqual([file.additions, file.deletions, file.hunks.length], [25, 25, 25], file.path);
  }
  // Line 400 is the last edit, so the last hunk holds three lines of context and the edit.
  const last = files.at(-1) as ChatChangeEntry;
  assert.deepEqual(last.hunks.at(-1)?.oldStart, 397);
  const lastIndex = count - 1;
  const context = [397, 398, 399].map((line) => ` ${row(lastIndex, line, false)}`);
  const expected = [
    '@@ -397,4 +397,4 @@',
    ...context,
    `-${row(lastIndex, 400, false)}`,
    `+${row(lastIndex, 400, true)}`,
  ];
  assert.ok(last.patch?.endsWith(`${expected.join('\n')}\n`));
});

test('binary, mode, uncompared and oversized files each say which case they are, with honest counts', {
  timeout: 60000,
}, async (t) => {
  const long = Array.from({ length: 30_000 }, (_, line) => `row ${line}\n`).join('');
  const wide = (mark: string) =>
    Array.from({ length: 800 }, (_, line) => `${`${mark}${line}`.padEnd(300, '.')}\n`).join('');
  const at = await thread(t, {
    'data.bin': '\0\x01',
    'run.sh': 'echo run\n',
    'tool.sh': 'echo one\n',
    'long.txt': long,
    'wide.txt': wide('a'),
  });
  writeFileSync(join(at.scratch, 'data.bin'), '\0\x02\x03');
  chmodSync(join(at.scratch, 'run.sh'), 0o755);
  writeFileSync(join(at.scratch, 'tool.sh'), 'echo two\n');
  chmodSync(join(at.scratch, 'tool.sh'), 0o755);
  writeFileSync(join(at.scratch, 'long.txt'), long.replace('row 15000\n', 'row fifteen\n'));
  writeFileSync(join(at.scratch, 'wide.txt'), wide('b'));
  const { files } = await at.all();
  const base = (await at.page()).base as string;
  const rows = [
    {
      path: 'data.bin',
      counts: [0, 0],
      note: '--- a/data.bin\n+++ b/data.bin\nBinary file\nBase 2 bytes, copy 3 bytes. ',
    },
    {
      path: 'long.txt',
      counts: [0, 0],
      note: '--- a/long.txt\n+++ b/long.txt\nNot compared by line\nThe base has 30,000 lines',
    },
    {
      path: 'run.sh',
      counts: [0, 0],
      note: '--- a/run.sh\n+++ b/run.sh\nold mode 100644\nnew mode 100755\n',
    },
    {
      path: 'tool.sh',
      counts: [1, 1],
      note: '--- a/tool.sh\n+++ b/tool.sh\nold mode 100644\nnew mode 100755\n@@ -1,1 +1,1 @@\n-echo one\n+echo two\n',
    },
    {
      path: 'wide.txt',
      counts: [800, 800],
      note: '--- a/wide.txt\n+++ b/wide.txt\nPatch too long to show\nThis patch is ',
    },
  ];
  // The Changes pages and the whole-list read the prompts use give the same answer.
  const listed = scratchChanges(at.source.directory, at.scratch, base);
  for (const row of rows)
    for (const [where, list] of [
      ['page', files],
      ['prompt', listed],
    ] as const) {
      const file = list.find((entry) => entry.path === row.path);
      assert.deepEqual([file?.additions, file?.deletions], row.counts, `${where} ${row.path}`);
      assert.ok(
        file?.patch?.startsWith(row.note),
        `${where} ${row.path}: ${file?.patch?.slice(0, 120)}`,
      );
    }
  // A provider reads each note under its file's header, never as an unnamed block.
  const sent = patchSections(listed, 1024 * 1024).join('\n');
  for (const row of rows)
    assert.ok(sent.includes(`--- a/${row.path}\n+++ b/${row.path}\n`), row.path);
});

test('uncommitted and untracked work in the checkout stays out of the copy and the accepted branch', {
  timeout: 60000,
}, async (t) => {
  const at = await thread(t, { 'a.txt': 'committed\n' }, (directory) => {
    writeFileSync(join(directory, 'a.txt'), 'uncommitted\n');
    writeFileSync(join(directory, 'sentinel.txt'), 'untracked\n');
  });
  assert.equal(readFileSync(join(at.scratch, 'a.txt'), 'utf8'), 'committed\n');
  assert.equal(existsSync(join(at.scratch, 'sentinel.txt')), false);
  writeFileSync(join(at.scratch, 'b.txt'), 'from the thread\n');
  const status = at.repo('status', '--porcelain=v1');
  const accepted = await at.run('AcceptChatChanges', { branch: 'feat/sentinels' });
  assert.equal(accepted.outcome, 'applied', accepted.next);
  assert.equal(at.repo('show', 'feat/sentinels:a.txt'), 'committed');
  assert.equal(
    at.repo('ls-tree', '--name-only', 'feat/sentinels', 'a.txt', 'b.txt', 'sentinel.txt'),
    'a.txt\nb.txt',
  );
  // Accept writes a branch and leaves the checkout and its sentinels as they were.
  assert.equal(at.repo('status', '--porcelain=v1'), status);
  assert.equal(readFileSync(join(at.source.directory, 'a.txt'), 'utf8'), 'uncommitted\n');
});

test('Unicode paths in either normal form reach Changes and Accept byte for byte', {
  timeout: 60000,
}, async (t) => {
  // Spelled through normalize, so no editor or formatter can change which form the test holds.
  const composed = 'docs/café menu.txt'.normalize('NFC');
  const decomposed = 'docs/naïve.txt'.normalize('NFD');
  const at = await thread(t, { [composed]: 'one\n' });
  writeFileSync(join(at.scratch, composed), 'two\n');
  writeFileSync(join(at.scratch, decomposed), 'new\n');
  const { files } = await at.all();
  assert.deepEqual(
    files.map((file) => [file.path, file.additions, file.deletions]),
    [
      [composed, 1, 1],
      [decomposed, 1, 0],
    ].sort(),
  );
  const accepted = await at.run('AcceptChatChanges', { branch: 'feat/unicode' });
  assert.equal(accepted.outcome, 'applied', accepted.next);
  // git on macOS composes paths typed as arguments, so the tree is read by its raw entries.
  const entries = git(at.source.directory, ['ls-tree', '-rz', 'feat/unicode', 'docs'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((record) => record.split('\t') as [string, string]);
  assert.deepEqual(
    entries.map(([, path]) => Buffer.from(path).toString('hex')).sort(),
    [composed, decomposed].map((path) => Buffer.from(path).toString('hex')).sort(),
  );
  const oid = entries.find(([, path]) => path === decomposed)?.[0].split(' ')[2] as string;
  assert.equal(at.repo('cat-file', 'blob', oid), 'new');
});

test('a copy a crash left part way is removed and made again before the next turn', {
  timeout: 60000,
}, async (t) => {
  const at = await thread(t, { 'a.txt': 'committed\n', 'b.txt': 'base\n' });
  // A crash during the copy leaves the folder with some files and the thread not marked ready.
  unlinkSync(join(at.scratch, 'b.txt'));
  writeFileSync(join(at.scratch, 'partial.tmp'), 'half written');
  const row = at.controller.store.db.prepare('SELECT task_id, body FROM chat_threads').get() as {
    task_id: string;
    body: string;
  };
  at.controller.store.db
    .prepare('UPDATE chat_threads SET body=? WHERE task_id=?')
    .run(JSON.stringify({ ...JSON.parse(row.body), scratchReady: false }), row.task_id);
  await at.send('Continue.');
  assert.equal(at.adapter.requests[1].scratch.directory, at.scratch);
  assert.equal(readFileSync(join(at.scratch, 'b.txt'), 'utf8'), 'base\n');
  assert.equal(existsSync(join(at.scratch, 'partial.tmp')), false);
  assert.equal((await at.page()).total, 0);
});

test('a partial accept moves the base under a file the copy kept, and the resumed session hears it', {
  timeout: 60000,
}, async (t) => {
  const numbered = Array.from({ length: 20 }, (_, line) => `line ${line + 1}\n`).join('');
  const edited = numbered.replace('line 2\n', 'line two\n').replace('line 18\n', 'line eighteen\n');
  const at = await thread(t, { 'a.txt': numbered }, undefined, 3);
  writeFileSync(join(at.scratch, 'a.txt'), edited);
  // The second turn's session records the copy with both hunks against the base.
  await at.send('Look at a.txt.');
  const [first] = (await at.page()).files[0].hunks;
  const decided = await at.run('DecideChatHunk', {
    path: 'a.txt',
    hunk: first.key,
    decision: 'accepted',
  });
  assert.equal(decided.outcome, 'applied', decided.next);
  const accepted = await at.run('AcceptChatChanges', { branch: 'feat/one-hunk' });
  assert.equal(accepted.outcome, 'applied', accepted.next);
  // The copy is the same bytes, and the file now differs from the new base by one hunk.
  assert.equal(readFileSync(join(at.scratch, 'a.txt'), 'utf8'), edited);
  await at.send('Go on.');
  const request = at.adapter.requests[2];
  assert.ok(request.session, 'the session resumes with a delta');
  assert.match(request.prompt, /^\[observation\] Files changed in the scratch copy since then/m);
  assert.match(request.prompt, /^- a\.txt /m);
});
