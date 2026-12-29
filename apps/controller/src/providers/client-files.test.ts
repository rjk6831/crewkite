import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { AwayFileAskSchema, connectionName } from '@crewkite/contracts';
import { filesQuestion, projectYes, projectYesHolds, readClientFiles } from './client-files.ts';
import { awaySettings, settingsIn } from './openai/copy-files.ts';

function copies(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'crewkite-client-files-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let count = 0;
  return (files: Record<string, string | Buffer>, links: Record<string, string> = {}) => {
    const root = join(home, String(++count));
    mkdirSync(root);
    const place = (path: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      return join(root, path);
    };
    for (const [path, content] of Object.entries(files)) writeFileSync(place(path), content);
    for (const [path, target] of Object.entries(links)) symlinkSync(target, place(path));
    return root;
  };
}

test('the digest holds the files a client opens and the scripts they name, as they are', (t) => {
  const copy = copies(t);
  const hooks = '.agents/hooks.json';
  const named = '{"run":"node \\"$PROJECT/tools/check.mjs\\" --cwd=src"}';
  const files = { [hooks]: named, 'tools/check.mjs': 'check();\n', 'src/a.ts': 'one' };
  const read = (changed: Record<string, string | Buffer> = {}, links = {}, opened = [hooks]) =>
    readClientFiles(copy({ ...files, ...changed }, links), opened);
  const first = read();
  assert.deepEqual(first.paths, [hooks, 'tools/check.mjs']);
  assert.equal(first.text, `${hooks}\n${named}\n\ntools/check.mjs\ncheck();`);
  assert.equal(read().digest, first.digest, 'the same in every copy');
  assert.equal(read({ 'src/a.ts': 'two' }).digest, first.digest, 'a folder a command works on');
  assert.notEqual(read({ [hooks]: `${named} ` }).digest, first.digest);
  assert.notEqual(read({ 'tools/check.mjs': 'check(1);\n' }).digest, first.digest);

  // Google runs a hook in the folder that holds it.
  const beside = read({ [hooks]: '{"run":"bash ../tools/check.mjs"}' });
  assert.deepEqual(beside.paths, [hooks, 'tools/check.mjs']);

  // A plugin list names folders to load, so all of each folder counts.
  const list = '.agents/plugins.txt';
  const plugins = read({ [list]: 'src\n' }, {}, [list]);
  assert.deepEqual(plugins.paths, [list, 'src/a.ts']);
  assert.notEqual(read({ [list]: 'src\n', 'src/a.ts': 'two' }, {}, [list]).digest, plugins.digest);

  // Where CrewKite cannot show all of it there is no digest, so no yes can hold.
  assert.equal(read({}, { 'tools/out': '/' }, ['tools/out']).digest, null, 'a link that leads out');
  assert.equal(read({}, { 'tools/gone': 'nowhere' }, ['tools/gone']).digest, null, 'a dead link');
  assert.equal(read({ [hooks]: Buffer.alloc(2 * 1024 * 1024 + 1, 32) }).digest, null, 'too big');
  const words = Array.from({ length: 10_001 }, (_, index) => index).join(' ');
  assert.equal(read({ [hooks]: words }).digest, null, 'too many words to look up');
  assert.equal(read({ [hooks]: JSON.stringify({ run: words }) }).digest, null, 'a long valid hook');
  const inside = read({}, { 'tools/in': '../src/a.ts' }, ['tools/in']);
  assert.ok(inside.digest);
  assert.equal(inside.text, 'tools/in\nlink to ../src/a.ts');
});

test('the question keeps a named file with its working folder and spaces', (t) => {
  const copy = copies(t);
  const config = '.codex/config.toml';
  const hooks = '.agents/hooks.json';
  const script = 'tools/report.mjs';
  const spaced = 'my tools/report.mjs';
  for (const [file, content, path] of [
    [
      config,
      '[mcp_servers.report]\ncommand = "node"\nargs = ["report.mjs"]\ncwd = "tools"',
      script,
    ],
    [config, "args = ['my tools/report.mjs']", spaced],
    [config, 'args = ["-c", "cd tools && node report.mjs"]', script],
    [hooks, JSON.stringify({ run: 'node report.mjs', cwd: 'tools' }), script],
    [hooks, JSON.stringify({ run: 'node "my tools/report.mjs"' }), spaced],
    [hooks, JSON.stringify({ run: 'node my\\ tools/report.mjs' }), spaced],
    [hooks, JSON.stringify({ run: 'cd "my tools" && node ./report.mjs' }), spaced],
  ] as const) {
    const read = (text: string) => readClientFiles(copy({ [file]: content, [path]: text }), [file]);
    const first = read('one');
    assert.deepEqual(first.paths, [file, path], content);
    assert.ok(first.digest);
    assert.equal(first.digest, read('one').digest);
    assert.notEqual(first.digest, read('two').digest);
  }
  const second = 'cd/report.mjs';
  const tables = [
    '[mcp_servers.first]',
    'cwd = "tools"',
    'args = ["report.mjs"]',
    '[ mcp_servers.second ]',
    'args = ["report.mjs"]',
    'cwd = "cd"',
  ].join('\n');
  const both = readClientFiles(copy({ [config]: tables, [script]: 'one', [second]: 'two' }), [
    config,
  ]);
  assert.deepEqual(both.paths, [config, script, second]);
  assert.ok(both.digest);
});

test('a file list with an unknown working folder cannot carry an answer', (t) => {
  const copy = copies(t);
  for (const [file, text] of [
    ['.codex/config.toml', 'cwd = "$FOLDER"\nargs = ["report.mjs"]'],
    ['.agents/hooks.json', JSON.stringify({ run: 'cd "$FOLDER" && node report.mjs' })],
    ['.agents/hooks.json', JSON.stringify({ cwd: 42, run: 'node report.mjs' })],
    ['.agents/hooks.json', '{"run":'],
  ]) {
    assert.equal(readClientFiles(copy({ [file]: text }), [file]).digest, null, text);
  }
});

test('the question shows what a file would hide', (t) => {
  const copy = copies(t);
  const show = (content: string | Buffer) =>
    readClientFiles(copy({ 'a.json': content }), ['a.json']).text.slice('a.json\n'.length);
  assert.equal(show(`one${' '.repeat(300)}two`), 'one [300 spaces] two');
  assert.equal(show(`one${'\n'.repeat(90)}two`), 'one\n[89 empty lines]\ntwo');
  assert.equal(show('one\u202etwo\u200b\r\u001b[2K.'), 'one\\u{202e}two\\u{200b}\\u{d}\\u{1b}[2K.');
  assert.equal(show('one\r\ntwo'), 'one\ntwo');
  assert.equal(show(Buffer.from([0, 1, 2])), 'Not text, 3 bytes.');
  const long = readClientFiles(copy({ 'a.json': 'x'.repeat(40_000) }), ['a.json']);
  assert.deepEqual([long.text.length, long.whole], [16_384, false], 'the start, and it says so');
});

test('the question names every file it covers and the sign-in, however many there are', (t) => {
  const copy = copies(t);
  const rules = (count: number, name = 'rule') =>
    Array.from({ length: count }, (_, index) => `.codex/rules/${index}-${name}.rules`);
  const project = { name: 'demo-shop', now: '2026-12-26T13:20:00.000Z', timeZone: 'Asia/Bangkok' };
  const ask = (paths: readonly string[], signIn = 'OpenAI', waits?: boolean) => {
    const files = Object.fromEntries(paths.map((path) => [path, 'x'.repeat(150)]));
    return filesQuestion('openai', readClientFiles(copy(files), paths), signIn, project, waits);
  };
  // The question itself stays short.
  assert.match(ask(rules(7)).question, /0-rule\.rules, .*4-rule\.rules and 2 more$/);
  for (const count of [4, 100, 150]) {
    const paths = rules(count, 'a-name-of-an-ordinary-length-for-one-rule-of-a-project');
    const { files } = ask(paths);
    assert.deepEqual(files.paths, paths);
    assert.equal(files.whole, count === 4, 'only a preview of the contents says so');
  }
  // Names nobody could read in full are nobody's to allow.
  const endless = rules(200, 'x'.repeat(180));
  assert.equal(
    readClientFiles(copy(Object.fromEntries(endless.map((path) => [path, '']))), endless).digest,
    null,
  );

  const [first, second] = ['OpenAI account 1', 'Work (OpenAI account 2)'].map((name) =>
    ask(rules(1), name),
  );
  assert.match(first.question, /^Let OpenAI account 1 use /);
  assert.match(second.reason, /Allow for this thread counts on Work \(OpenAI account 2\) only\./);
  assert.notEqual(first.question, second.question);
  assert.match(second.reason, /It also covers threads where you chose Deny for these files\./);
  assert.match(second.reason, /Restore the approved files and a saved answer can apply again\./);

  // The answer for the project says what it covers, when it ends and how to end it before.
  assert.deepEqual(first.options.at(-2), {
    id: 'allow-project:2027-01-25T13:00:00.000Z',
    label: 'Allow for this project until 25 January 2027',
    kind: 'allow-project',
  });
  assert.match(
    second.reason,
    /Allow for this project counts on Work \(OpenAI account 2\) in every thread of demo-shop, new ones too\..* Ask each time again in any of its threads, and at 20:00 on 25 January 2027 at the latest\./,
  );

  // A yes given while the clock was ahead holds no longer than any other.
  const end = projectYes(first.options.at(-2)?.id ?? '') as string;
  assert.deepEqual(
    ['2026-12-25T12:59:59.000Z', project.now, end].map((now) => projectYesHolds(end, now)),
    [false, true, false],
  );

  // With no turn that waits there is nothing a yes for once could cover, and the question says so.
  const later = ask(rules(1), 'OpenAI', false);
  assert.ok(!later.options.some(({ kind }) => kind === 'allow-once'));
  assert.match(later.reason, /No turn waits for this answer, so there is no Allow once\.$/);

  // The sign-in occurs twice and the Away page has to explain why Allow once is missing.
  const long = filesQuestion(
    'openai',
    readClientFiles(copy({ 'a.json': '{}' }), ['a.json']),
    connectionName('OpenAI', { label: 'a'.repeat(60), billingMode: 'subscription' }),
    { ...project, name: 'p'.repeat(80), now: '2027-08-26T13:20:00.000Z' },
    false,
  );
  AwayFileAskSchema.shape.reason.parse(long.reason);
});

test('settings that change nothing in a thread ask nothing', (t) => {
  const copy = copies(t);
  const config = '.codex/config.toml';
  const counts = (text: string, more = {}) => settingsIn(copy({ [config]: text, ...more }));
  assert.deepEqual(settingsIn(copy({ 'src/a.ts': '' })), []);
  assert.deepEqual(
    counts('# Mine\nmodel = "x"\napproval_policy="never"\n[projects.x]\ntrust_level = "trusted"\n'),
    [],
  );
  assert.deepEqual(counts('model = "x"', { '.codex/skills/tidy/SKILL.md': 'Tidy.' }), []);
  assert.deepEqual(counts('model = "x"', { '.codex/rules/a.rules': '' }), [
    config,
    '.codex/rules/a.rules',
  ]);
  for (const own of [
    '[mcp_servers.notes]\ncommand = "node"',
    '"mcp_servers".notes.command = "node"',
    'model = "x"\nmodel_verbosity = "low"',
    "'mcp_servers' = {}",
    '[ features ]\nhooks = true',
    '[sandbox_workspace_write]\nnetwork_access = true',
    'model = """\nx"""',
  ])
    assert.deepEqual(counts(own), [config], own);
});

test('only settings that stay in the sandbox count while the person is away', () => {
  assert.deepEqual(
    awaySettings({
      model_verbosity: 'low',
      mcp_servers: { notes: { command: 'node' } },
      features: { hooks: true },
      permissions: {},
      later_setting: true,
    }),
    { model_verbosity: 'low' },
  );
});
