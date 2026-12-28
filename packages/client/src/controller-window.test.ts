import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Command, CommandSchema, DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import {
  giveWindowSecret,
  sealCommand,
  sealedByWindow,
  windowEnvironment,
  windowPipe,
} from './controller-window.ts';

const source = pathToFileURL(
  fileURLToPath(new URL('./controller-window.ts', import.meta.url)),
).href;
const environment = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };

/** A program that takes the secret as a controller does, then says what it and a child of it see. */
const controller = (env: NodeJS.ProcessEnv, pipe: 'pipe' | 'ignore') =>
  spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { spawnSync } from 'node:child_process';
       import { takeWindowSecret } from ${JSON.stringify(source)};
       const secret = takeWindowSecret();
       const look = 'let held = null; try { held = require("fs").readFileSync(3, "latin1"); } catch {} console.log(JSON.stringify([held, process.env.CREWKITE_WINDOW_PIPE ?? null]))';
       const child = spawnSync(process.execPath, ['-e', look], { encoding: 'utf8' }).stdout;
       console.log(JSON.stringify({ secret, again: takeWindowSecret(), child: JSON.parse(child) }));`,
    ],
    { env, stdio: ['ignore', 'pipe', 'inherit', pipe] },
  );
async function said(child: ReturnType<typeof controller>) {
  let text = '';
  child.stdout?.on('data', (chunk) => {
    text += chunk;
  });
  await once(child, 'close');
  return JSON.parse(text);
}

test('only the controller the app started gets the secret, and none of its children does', async () => {
  const started = controller({ ...environment, ...windowEnvironment }, windowPipe);
  const secret = giveWindowSecret(started);
  assert.match(secret, /^[a-f0-9]{64}$/);
  const { child, ...own } = await said(started);
  assert.deepEqual(own, { secret, again: null });
  assert.ok(!child[0] && child[1] === null, JSON.stringify(child));

  // Started from a terminal there is no pipe, whatever the environment claims.
  for (const env of [environment, { ...environment, ...windowEnvironment }])
    assert.equal((await said(controller(env, 'ignore'))).secret, null);
});

const command = (name: Command['command'], payload: object, key = '1'): Command =>
  CommandSchema.parse({
    protocol: 1,
    key: `cmd_01K5R2ABCDEFGHJKMNPQRSTV${key}0`,
    actor: { id: 'desktop', kind: 'desktop' },
    command: name,
    payload,
    expectedRevision: 0,
  });

test('a mark holds for the exact command it was made for and for no other', () => {
  const [secret, other] = ['a'.repeat(64), 'b'.repeat(64)];
  const rules = (level: string, key?: string) =>
    command(
      'SetLandingPolicy',
      {
        projectId: 'prj_01K5R2ABCDEFGHJKMNPQRSTVWX',
        policy: { ...DEFAULT_LANDING_POLICY, level },
        confirm: 'explicit',
      },
      key,
    );
  const branch = rules('branch');
  const seal = sealCommand(secret, branch);
  assert.equal(sealedByWindow(secret, branch, seal), true);
  assert.equal(sealedByWindow(secret, rules('merge'), seal), false);
  assert.equal(sealedByWindow(secret, rules('branch', '2'), seal), false);
  assert.equal(sealedByWindow(other, branch, seal), false);
  assert.equal(sealedByWindow(null, branch, seal), false);
  for (const wrong of [undefined, '', 'a'.repeat(64), `${seal} `])
    assert.equal(sealedByWindow(secret, branch, wrong), false);
  assert.equal(sealCommand(null, branch), undefined);
  // A command that lets less through needs no mark, so it carries none.
  assert.equal(sealCommand(secret, command('PauseLanding', { projectId: null })), undefined);
  assert.ok(sealCommand(secret, command('ResumeLanding', { projectId: null })));
});
