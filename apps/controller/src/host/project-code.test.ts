import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { signalGroup, spawn } from './process-group.ts';
import { projectCodeRuns, runsProjectCode } from './project-code.ts';

test('project code counts as running until the last process of its group is gone', async () => {
  assert.equal(projectCodeRuns(), false);
  // The first process ends at once and leaves another behind, as a check could.
  const child = spawn(
    process.execPath,
    [
      '-e',
      "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).unref();",
    ],
    { detached: true, env: process.env, stdio: ['ignore', 'ignore', 'ignore'] },
  );
  const group = child.pid as number;
  runsProjectCode(group);
  assert.equal(projectCodeRuns(), true);
  if (process.platform !== 'win32') await once(child, 'exit');
  assert.equal(projectCodeRuns(), true);
  signalGroup(group, 'SIGKILL');
  for (let left = 200; left > 0 && projectCodeRuns(); left--) await delay(25);
  assert.equal(projectCodeRuns(), false);
});
