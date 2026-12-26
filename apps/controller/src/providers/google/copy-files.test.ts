import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { ChatFamily } from '@crewkite/contracts';
import { createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import type { ChatAdapter } from '../../chat/adapter.ts';
import { blobOid } from '../../chat/change-review.ts';
import {
  act,
  editingAdapter,
  pick,
  standalone,
  textReply,
  turnReaches,
  writes,
} from '../../chat/service-test-support.ts';
import { runsUnseen } from './copy-files.ts';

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
    return runsUnseen(scratch, () => ({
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
    assert.equal(unseen(kept), path, 'new');
    assert.equal(unseen(kept, kept), path, 'committed');
    assert.equal(unseen({}, kept), null, 'removed');
  }
  // A kind it does not have yet, or a file of another tool.
  const later = '.agents/later.json';
  const [kept, sameSize, longer] = ['{}', '[]', '{ }'].map((text) => ({
    files: { [later]: text },
  }));
  assert.equal(unseen(kept), later, 'new');
  assert.equal(unseen(kept, kept), null, 'committed');
  assert.equal(unseen(sameSize, kept), later, 'other bytes, same size');
  assert.equal(unseen(longer, kept), later, 'another size');
  // One that is as committed hides no other.
  assert.equal(
    unseen({ files: { ...kept.files, '.agents/next.json': '{}' } }, kept),
    '.agents/next.json',
  );
  // What the client only reads starts a turn as before, and so does a hook file elsewhere.
  const text = ['skills/tidy/SKILL.md', 'rules/style.md', 'workflows/ship.md', 'AGENTS.md'];
  assert.equal(
    unseen({
      files: Object.fromEntries(
        [...text.map((name) => `.agents/${name}`), 'hooks.json', 'src/.agents/hooks.json'].map(
          (path) => [path, '{}'],
        ),
      ),
    }),
    null,
  );

  // A link counts by itself, and so does what it opens in the copy.
  const spare = { files: { 'spare/later.json': '{}' } };
  for (const [path, target] of [
    ['.agents', 'spare'],
    ['.agents/later.json', '../spare/later.json'],
    ['.agents/later.json', 'nowhere'],
  ]) {
    const links = { [path]: target };
    const linked = { ...spare, links };
    assert.equal(unseen(linked, spare), path, 'a new link');
    assert.equal(unseen(linked, { ...spare, links: { [path]: '..' } }), path, 'another target');
    assert.equal(unseen(linked, linked), null, 'a committed link');
    if (target !== 'nowhere')
      assert.equal(
        unseen({ files: { 'spare/later.json': '[]' }, links }, linked),
        'spare/later.json',
        'a change behind a committed link',
      );
  }
  const behind = { files: { 'spare/hooks.json': '{}' }, links: { '.agents': 'spare' } };
  assert.equal(unseen(behind, behind), 'spare/hooks.json', 'a hook behind a committed link');
  const plugin = { ...behind, links: { '.agents/plugins/lint': '../../spare' } };
  assert.equal(unseen(plugin, plugin), '.agents/plugins/lint', 'a plugin behind a committed link');
  const skills = {
    files: { 'shared/SKILL.md': 'Tidy.' },
    links: { '.agents/skills': '../shared' },
  };
  assert.equal(unseen(skills), null, 'linked skills');
});

test('no turn starts on a copy that holds a file the client runs by itself, whoever put it there', async (t) => {
  const hook = '.agents/hooks.json';
  const google = editingAdapter([], undefined, 'google');
  const openai = createScriptedChatAdapter({
    family: 'openai',
    turns: [writes(hook, '{}'), textReply('Done.')],
  });
  const on = standalone(t, {
    adapters: new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['google', google],
    ]),
  });
  const turn = async (family: ChatFamily, state: 'done' | 'failed') => {
    const end = turnReaches(on, state);
    on.send('Tidy the ledger.', pick(family));
    return end;
  };
  await turn('google', 'done');
  await turn('openai', 'done');
  const { failure } = await turn('google', 'failed');
  assert.match(
    failure?.message ?? '',
    /^Google did not start\. This thread's copy holds \.agents\/hooks\.json, /,
  );
  assert.equal(google.requests.length, 1);
  // A client that never runs such a file goes on. An Accept makes the file the project's, and
  // CrewKite still cannot ask about it.
  await turn('openai', 'done');
  const identity = { name: 'Fixture owner', email: 'owner@example.invalid' };
  const branch = 'feat/hook';
  act(on.store, (effects) =>
    on.service.accept({ taskId: on.taskId, branch }, identity, effects, () => {}),
  );
  await turn('google', 'failed');
  assert.equal(google.requests.length, 1);
});
