import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { askControllerToStop, controllerInput } from './controller-stop.ts';

const source = pathToFileURL(fileURLToPath(new URL('./controller-stop.ts', import.meta.url))).href;

// A Windows signal ends a process on the spot, so the exit code tells a clean close from that.
test('a controller closes cleanly when asked, and a pipe that only closes leaves it running', async () => {
  const start = async () => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { onStopRequest } from ${JSON.stringify(source)};
         onStopRequest(() => process.exit(7));
         setInterval(() => {}, 1000);
         console.log('ready');`,
      ],
      { stdio: [controllerInput, 'pipe', 'inherit'] },
    );
    await once(child.stdout as NodeJS.ReadableStream, 'data');
    return child;
  };
  const asked = await start();
  askControllerToStop(asked);
  assert.deepEqual(await once(asked, 'exit'), [7, null]);

  const left = await start();
  left.stdin?.end();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(left.exitCode, null);
  left.kill('SIGKILL');
  await once(left, 'exit');
});
