import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { AcpAgentIdentity } from './acp/profile.ts';
import { readingArgs } from './own-rules.ts';

const agent = (version: string, args: readonly string[] = ['acp']): AcpAgentIdentity => ({
  version,
  sha256: 'a'.repeat(64),
  signerTeamId: 'TESTTEAM01',
  executable: '/agy',
  args,
  helpers: [],
});
const GLOBAL = '.gemini/antigravity-cli/settings.json';
const SHARED = '.gemini/config/config.json';
const PROJECT = '.gemini/config/projects/one.json';

test("a turn that only reads gets CrewKite's rules when any of the person's own files lets something by", (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crewkite-google-rules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let count = 0;
  const start = (files: Record<string, unknown>, client = agent('1.6.4')) => {
    const home = join(root, String(++count));
    const folder = join(home, 'turn', 'rules');
    mkdirSync(dirname(folder), { recursive: true });
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), typeof value === 'string' ? value : JSON.stringify(value));
    }
    const args = readingArgs(client, home, folder);
    if (!args?.length) return args;
    assert.deepEqual(args, ['--cli_dir_name', join('..', '..', 'turn', 'rules')]);
    return JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8'));
  };
  const allow = (...rules: string[]) => ({ permissions: { allow: rules } });

  // Nothing here lets the client act without a question, so the launch line stays as it is.
  for (const files of [
    {},
    { [GLOBAL]: '' },
    { [GLOBAL]: { toolPermission: 'request-review', permissions: { ask: ['command(rm)'] } } },
    { [GLOBAL]: { toolPermission: 'strict' }, [SHARED]: { plugins: {} } },
    { [GLOBAL]: allow('read_file(/srv)', 'read_url(example.com)') },
  ])
    assert.deepEqual(start(files), [], JSON.stringify(files));

  // One rule, one looser setting or one unreadable file in any of the three does.
  const mixed = allow('read_url(example.com)', 'mcp(*)');
  const loose: Record<string, unknown>[] = [
    { [GLOBAL]: allow('command(git)') },
    { [GLOBAL]: mixed },
    { [GLOBAL]: allow('a_kind_of_a_later_version(*)') },
    { [GLOBAL]: { toolPermission: 'always-proceed' } },
    { [GLOBAL]: { toolPermission: 'proceed-in-sandbox' } },
    { [GLOBAL]: '{"permissions":' },
    { [SHARED]: { userSettings: { globalPermissionGrants: { allow: ['write_file(*)'] } } } },
    { [PROJECT]: { permissionGrants: { allow: ['command(*)'] } } },
  ];
  for (const files of loose) {
    const settings = start(files);
    assert(['', 'request-review', undefined].includes(settings.toolPermission));
    assert.deepEqual(settings.permissions, {
      allow: files[GLOBAL] === mixed ? ['read_url(example.com)'] : [],
      ask: ['write_file(*)', 'mcp(*)', 'download_url(*)'],
      deny: ['command(*)', 'unsandboxed(*)', 'execute_url(*)'],
    });
    // A client that takes no folder does not start.
    for (const client of [agent('1.6.3'), agent('1.6.4', []), agent('unknown')])
      assert.equal(start(files, client), null);
  }

  // The rest of the person's settings, and the rules that hold the client tighter, stay.
  assert.deepEqual(
    start(
      {
        [GLOBAL]: {
          gcp: { project: 'mine' },
          toolPermission: 'strict',
          permissions: { allow: ['command(git)'], ask: ['read_url(*)'], deny: ['command(rm)'] },
        },
      },
      agent('1.7.0'),
    ),
    {
      gcp: { project: 'mine' },
      toolPermission: 'strict',
      permissions: {
        allow: [],
        ask: ['read_url(*)', 'write_file(*)', 'mcp(*)', 'download_url(*)'],
        deny: ['command(rm)', 'command(*)', 'unsandboxed(*)', 'execute_url(*)'],
      },
    },
  );
});
