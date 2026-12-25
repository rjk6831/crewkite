import assert from 'node:assert/strict';
import { spawn as spawnPlain } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { groupAbsent, signalGroup, spawn } from './process-group.ts';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number) {
  for (let left = 200; left > 0 && alive(pid); left--) await delay(25);
  return !alive(pid);
}
const node = (script: string, ...argv: string[]) =>
  spawn(process.execPath, ['-e', script, ...argv], {
    detached: true,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
async function firstLine(child: ReturnType<typeof node>) {
  let text = '';
  for await (const chunk of child.stdout) {
    text += chunk;
    if (text.includes('\n')) break;
  }
  return text.trim();
}
const idle = 'setInterval(() => {}, 1000)';
// A leader that starts a grandchild sharing none of its streams, then prints its ID.
const parent = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(idle)}], { stdio: 'ignore', detached: process.argv[1] === 'leave' }); child.unref(); console.log(child.pid);`;

test('an owned program gets its exact arguments and streams and returns its own exit code', async () => {
  const awkward = ['a b', '', 'say "hi"', 'end\\', 'C:\\x y\\', '%PATH%', '^&|<>', 'é 漢字'];
  const child = node(
    `let text=''; process.stdin.on('data', (c) => text += c).on('end', () => { console.log(JSON.stringify([process.argv.slice(1), text])); console.error('err'); process.exitCode = 7; })`,
    ...awkward,
  );
  child.stdin.end('input');
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => {
    out += chunk;
  });
  child.stderr.on('data', (chunk) => {
    err += chunk;
  });
  const [code] = await once(child, 'close');
  assert.deepEqual(JSON.parse(out), [awkward, 'input']);
  assert.equal(err.trim(), 'err');
  assert.equal(code, 7);
  assert.equal(groupAbsent(child.pid ?? 0), true);
});

test('stopping a group ends every process in it', async () => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    const child = node(`${parent} ${idle}`);
    const closed = once(child, 'close');
    const grandchild = Number(await firstLine(child));
    const group = child.pid ?? 0;
    assert.equal(alive(grandchild), true);
    assert.equal(groupAbsent(group), false);
    signalGroup(group, signal);
    await closed;
    assert.equal(await gone(grandchild), true, signal);
    assert.equal(groupAbsent(group), true);
    assert.throws(() => signalGroup(group, signal), { code: 'ESRCH' });
  }
});

const windowsOnly = { skip: process.platform !== 'win32' };

test(
  'a Windows group is absent only after a process its leader left behind',
  windowsOnly,
  async () => {
    // Even one that asked for a session of its own stays in the job.
    for (const mode of ['stay', 'leave']) {
      const child = node(parent, mode);
      const closed = once(child, 'close');
      const grandchild = Number(await firstLine(child));
      await closed;
      assert.equal(alive(grandchild), false, mode);
      assert.equal(groupAbsent(child.pid ?? 0), true, mode);
    }
  },
);

test('a number another program took over is never read or stopped as a group', windowsOnly, () => {
  // The program that started this test is no child of it and holds no job, as after a restart.
  assert.equal(groupAbsent(process.ppid), true);
  assert.throws(() => signalGroup(process.ppid, 'SIGKILL'), { code: 'ESRCH' });
  assert.equal(alive(process.ppid), true);
});

test(
  'a Windows group ends when the controller that started it is killed',
  windowsOnly,
  async () => {
    const seam = new URL('./process-group.ts', import.meta.url).href;
    const owner = spawnPlain(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { spawn } = await import(${JSON.stringify(seam)}); const child = spawn(process.execPath, ['-e', ${JSON.stringify(`${parent} ${idle}`)}], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] }); child.stdout.once('data', (text) => console.log(child.pid + ' ' + text)); ${idle}`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const [line] = await once(owner.stdout, 'data');
    const pids = String(line).trim().split(/\s+/).map(Number);
    assert.equal(pids.length, 2);
    assert.equal(pids.every(alive), true);
    owner.kill('SIGKILL');
    for (const pid of pids) assert.equal(await gone(pid), true);
  },
);
