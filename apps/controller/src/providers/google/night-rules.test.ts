import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { AcpAgentIdentity, AcpClient } from './acp/profile.ts';
import { heldGoogle, nightRules } from './night-rules.ts';

const agent = (version = '1.6.4', args: readonly string[] = ['acp']): AcpAgentIdentity => ({
  version,
  sha256: 'a'.repeat(64),
  signerTeamId: 'TESTTEAM01',
  executable: '/agy',
  args,
  helpers: [],
});
const SETTINGS = 'person/.gemini/antigravity-cli/settings.json';

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-night-rules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text = '{}') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const home = join(root, 'person');
  const state = join(root, 'person/crewkite');
  mkdirSync(state, { recursive: true });
  return {
    root,
    home,
    write,
    drop: (path: string) => rmSync(join(root, path), { recursive: true }),
    held: (client: AcpClient = agent()) => heldGoogle(client, home, state)?.message ?? null,
  };
}

test('the rules of a night lie in the folder of the turn, and keep what the person refuses', (t) => {
  const { root, home, write } = folder(t);
  const at = join(root, 'work');
  const settings = () => JSON.parse(readFileSync(join(at, 'settings.json'), 'utf8'));
  // What an earlier start left there says nothing about this one.
  write('work/log/acp-server-1.log');
  const [option, path, ...rest] = nightRules(home, at);
  assert.deepEqual([option, rest], ['--cli_dir_name', []]);
  // The client passes over a full path without a word.
  assert.equal(isAbsolute(path), false);
  assert.equal(resolve(home, '.gemini/antigravity-cli', path), at);
  if (process.platform !== 'win32')
    assert.equal(statSync(join(at, 'settings.json')).mode & 0o777, 0o600);
  const { ask, deny } = settings().permissions;
  assert.deepEqual(ask, ['read_file(*)', 'write_file(*)', 'mcp(*)']);
  assert(deny.includes('command(*)') && deny.includes('read_url(*)'));

  write(
    SETTINGS,
    JSON.stringify({
      toolPermission: 'always-proceed',
      agentMode: 'auto',
      allowNonWorkspaceAccess: true,
      statusLine: { command: 'x' },
      gcp: { project: 'mine' },
      permissions: { allow: ['command(*)'], ask: ['mcp(a)'], deny: ['write_file(/srv)'] },
    }),
  );
  nightRules(home, at);
  assert.deepEqual(settings(), {
    gcp: { project: 'mine' },
    permissions: { ask, deny: ['write_file(/srv)', ...deny] },
  });
});

test('Google takes no turns at night with a client CrewKite cannot hold', (t) => {
  const { held, write } = folder(t);
  assert.equal(held(), null);
  assert.equal(held(agent('1.7.0')), null);
  const { helpers: _, args: __, ...rest } = agent();
  const bundle = { ...rest, version: '1.4.0' as const, harnessSha256: 'b'.repeat(64) };
  for (const client of [agent('1.6.3'), agent('1.6.4', ['server']), bundle])
    assert.match(held(client) ?? '', /from version 1\.6\.4 on, and this one is /);
  // The person's own rules do not count at night, and what they refuse has to be readable.
  write(SETTINGS, '');
  assert.equal(held(), null);
  for (const text of ['{"permissions":', '{"permissions":{"deny":"command(*)"}}', '[]']) {
    write(SETTINGS, text);
    assert.match(held() ?? '', /could not read its own settings/, text);
  }
});

test("Google takes no turns at night while the person's own hooks would run with it", (t) => {
  const { held, write, drop } = folder(t);
  const starts = () => held()?.match(/runs what (.+) names without asking/)?.[1] ?? null;
  // A server's tools still ask, and the rest only tells a model something.
  for (const path of [
    '.gemini/config/config.json',
    '.gemini/config/mcp_config.json',
    '.gemini/config/plugins/words/plugin.json',
    '.gemini/hooks.json',
    '.agents/skills/a/SKILL.md',
    '.agents/skills/a/hooks.json',
    '.agents/.skill-lock.json',
    'src/.agents/hooks.json',
  ])
    write(`person/${path}`);
  assert.equal(starts(), null);
  for (const path of [
    '.gemini/config/hooks.json',
    '.gemini/config/plugins.json',
    '.gemini/config/plugins/p/hooks.json',
    '.gemini/antigravity-cli/hooks.json',
    '.gemini/antigravity-cli/plugins/p/hooks.json',
  ]) {
    write(`person/${path}`);
    assert.equal(starts(), join('~', path.replace(/(plugins\/p)\/.+/, '$1')));
    drop(`person/${path}`);
  }
  // The client looks in every folder above a copy as well, and copies lie in CrewKite's own.
  for (const path of ['person/.agents/hooks.json', '_agents/plugins/p/plugin.json']) {
    write(path);
    assert(starts()?.endsWith(join(...path.split('/'))), path);
    drop(path);
  }
  assert.equal(starts(), null);
});
