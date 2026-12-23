import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { XaiSetup } from '@crewkite/contracts';
import { programName, writeProgram } from '@crewkite/testkit/program';
import type { ChatTurnRequest } from '../../chat/adapter.ts';
import { xaiChatAdapter } from './chat.ts';
import { resolveXaiLaunch, type XaiProofError } from './profile.ts';

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const proof = 'art_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const script = `#!${process.execPath}
process.stdout.write('grok 1.2.3\\n');
`;

function setup(executable: string): XaiSetup {
  return {
    profileId: 'xai-grok-v1',
    revision: 1,
    enabled: true,
    acknowledged: true,
    creditSpending: false,
    connected: true,
    client: { version: '1.2.3', sha256: sha(executable), executable },
    proofId: proof,
    usage: null,
    models: [],
  };
}

// Claim: a turn compares grok with the digest saved at Connect. A swapped file is proved again
// and is not launched on a hash of itself. A swap that fails a check is named and never runs.
test('a swapped binary is re-checked and never runs unchecked', async () => {
  mkdirSync(resolve('internal'), { recursive: true });
  const root = mkdtempSync(resolve('internal/xai-launch-'));
  const executable = join(root, programName('grok'));
  writeProgram(executable, script);
  const environment = { HOME: userInfo().homedir, PATH: root };
  const search = {
    directories: [root],
    host: { platform: 'linux' as const, arch: 'x64' as const },
  };
  const saved = setup(executable);
  try {
    let saves = 0;
    const same = resolveXaiLaunch({
      setup: saved,
      environment,
      search,
      proved: true,
      save: () => {
        saves += 1;
      },
    });
    assert.equal(saves, 0);
    assert.equal(same?.sha256, saved.client?.sha256);

    const swapped = `${script}\nprocess.stdout.write('swapped\\n');\n`;
    writeProgram(executable, swapped);
    let recorded: string | null = null;
    const next = resolveXaiLaunch({
      setup: saved,
      environment,
      search,
      proved: true,
      save: (client) => {
        saves += 1;
        recorded = client.sha256;
      },
    });
    assert.equal(saves, 1);
    assert.equal(recorded, sha(executable));
    assert.equal(next?.sha256, sha(executable));
    assert.notEqual(next?.sha256, saved.client?.sha256);

    chmodSync(executable, 0o666);
    let refused = false;
    assert.throws(
      () =>
        resolveXaiLaunch({
          setup: saved,
          environment,
          search,
          proved: true,
          save: () => {
            refused = true;
          },
        }),
      (error: XaiProofError) => error.check === 'shared-write',
    );
    assert.equal(refused, false);

    let spawned = 0;
    const adapter = xaiChatAdapter({
      resolve: () =>
        resolveXaiLaunch({
          setup: saved,
          environment,
          search,
          proved: true,
          save: () => {
            spawned = -1;
          },
        }),
      spawn: () => {
        spawned += 1;
        throw new Error('launched');
      },
      models: () => ['grok-4.7'],
    });
    const turn: ChatTurnRequest = {
      turnId: 'trn_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      taskId: 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      role: 'assistant',
      selection: { family: 'xai', model: 'grok-4.7', effort: 'default' },
      prompt: 'Read the project.',
      systemContext: 'Scratch copy.',
      history: [],
      session: null,
      readOnly: true,
      scratch: { directory: root, base: 'a'.repeat(40), projectName: 'demo' },
      work: { directory: root, home: userInfo().homedir },
      permissionPolicy: 'ask',
      deadlineMs: 60_000,
      environment,
      now: () => Date.parse('2026-12-07T00:00:00.000Z'),
    };
    const result = await adapter.startTurn(turn, () => {}).result;
    assert.equal(spawned, 0);
    assert.match(result.failure?.message ?? '', /shared-write/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
