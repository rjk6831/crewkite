import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { blobOid } from '../../chat/change-review.ts';
import { filesItRuns } from './copy-files.ts';

test('a file the client runs by itself counts, committed or not, and an unknown one unless the project committed it as it is', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'crewkite-google-copy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  type Files = Record<string, string>;
  type Copy = { files?: Files; links?: Files };
  let count = 0;
  const unseen = (copy: Copy, base: Copy = {}) => {
    const scratch = join(home, String(++count));
    const place = (path: string) => {
      mkdirSync(dirname(join(scratch, path)), { recursive: true });
      return join(scratch, path);
    };
    mkdirSync(scratch);
    for (const [path, text] of Object.entries(copy.files ?? {})) writeFileSync(place(path), text);
    for (const [path, target] of Object.entries(copy.links ?? {})) symlinkSync(target, place(path));
    return filesItRuns(scratch, () => ({
      files: Object.entries(base.files ?? {}).map(([path, text]) => {
        const content = Buffer.from(text);
        const oid = blobOid(content, false);
        return { path, mode: '100644', hash: '', bytes: content.length, oid };
      }),
      links: Object.entries(base.links ?? {}).map(([path, target]) => ({ path, target })),
    }));
  };

  // The real client ran what each of these names.
  for (const path of [
    '.agents/hooks.json',
    '.agent/hooks.json',
    '_agents/hooks.json',
    '_agent/hooks.json',
    '.agents/mcp_config.json',
    '.agents/plugins/lint/hooks.json',
    '.agents/plugins.json',
    '.agents/plugins.txt',
  ]) {
    const kept = { files: { [path]: '{}' } };
    assert.deepEqual(unseen(kept), [path], 'new');
    assert.deepEqual(unseen(kept, kept), [path], 'committed');
    assert.deepEqual(unseen({}, kept), [], 'removed');
  }
  // A kind it does not have yet, or a file of another tool.
  const later = '.agents/later.json';
  const [kept, sameSize, longer] = ['{}', '[]', '{ }'].map((text) => ({
    files: { [later]: text },
  }));
  assert.deepEqual(unseen(kept), [later], 'new');
  assert.deepEqual(unseen(kept, kept), [], 'committed');
  assert.deepEqual(unseen(sameSize, kept), [later], 'other bytes, same size');
  assert.deepEqual(unseen(longer, kept), [later], 'another size');
  // One that is as committed hides no other, and the person sees both.
  assert.deepEqual(unseen({ files: { ...kept.files, '.agents/next.json': '{}' } }, kept), [
    later,
    '.agents/next.json',
  ]);
  // What the client only reads starts a turn as before, and so does a hook file elsewhere.
  const text = ['skills/tidy/SKILL.md', 'rules/style.md', 'workflows/ship.md', 'AGENTS.md'];
  assert.deepEqual(
    unseen({
      files: Object.fromEntries(
        [...text.map((name) => `.agents/${name}`), 'hooks.json', 'src/.agents/hooks.json'].map(
          (path) => [path, '{}'],
        ),
      ),
    }),
    [],
  );

  // A link counts by itself, and so does what it opens in the copy.
  const spare = { files: { 'spare/later.json': '{}' } };
  const opened = 'spare/later.json';
  for (const [path, target, all] of [
    ['.agents', 'spare', ['.agents', opened]],
    ['.agents/later.json', '../spare/later.json', ['.agents/later.json', opened]],
    ['.agents/later.json', 'nowhere', ['.agents/later.json']],
  ] as const) {
    const links = { [path]: target };
    const linked = { ...spare, links };
    assert.deepEqual(unseen(linked, spare), all, 'a new link');
    assert.deepEqual(unseen(linked, { ...spare, links: { [path]: '..' } }), all, 'another target');
    assert.deepEqual(unseen(linked, linked), [], 'a committed link');
    if (target !== 'nowhere')
      assert.deepEqual(
        unseen({ files: { [opened]: '[]' }, links }, linked),
        all,
        'a change behind a committed link',
      );
  }
  const behind = { files: { 'spare/hooks.json': '{}' }, links: { '.agents': 'spare' } };
  assert.deepEqual(unseen(behind, behind), ['.agents', 'spare/hooks.json'], 'a hook behind a link');
  const lint = '.agents/plugins/lint';
  const plugin = { ...behind, links: { [lint]: '../../spare' } };
  assert.deepEqual(unseen(plugin, plugin), [lint, 'spare/hooks.json'], 'a plugin behind a link');
  const skills = {
    files: { 'shared/SKILL.md': 'Tidy.' },
    links: { '.agents/skills': '../shared' },
  };
  assert.deepEqual(unseen(skills), [], 'linked skills');
});
