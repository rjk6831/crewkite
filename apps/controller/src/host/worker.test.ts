import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { programName } from '@crewkite/testkit/program';
import {
  OwnedCommand,
  type OwnedCommandLaunch,
  type OwnedCommandLifecycle,
  verifyOwnedCommandExecutable,
} from './worker.ts';

const chunkBytes = 64 * 1024;

function ownership(events: string[]): OwnedCommandLifecycle {
  return {
    intent(launch: OwnedCommandLaunch) {
      assert.equal(launch.shell, false);
      events.push('intent');
    },
    owned(group) {
      assert(group > 0);
      events.push('owned');
    },
    quiescent(group) {
      assert(group > 0);
      events.push('quiescent');
    },
    unlaunched() {
      events.push('unlaunched');
    },
  };
}

async function collect(
  source: AsyncIterable<Uint8Array> | undefined,
  onChunk: (chunk: Uint8Array) => void = () => {},
): Promise<Buffer> {
  assert(source);
  const chunks: Buffer[] = [];
  for await (const chunk of source) {
    assert(chunk.byteLength <= chunkBytes);
    onChunk(chunk);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

test('owned commands stream bounded output and keep cancellation owned through closure', {
  skip:
    process.platform !== 'darwin' &&
    'Linux process ownership is unqualified: an orphan that init never reaps keeps its group present after SIGKILL',
}, async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-owned-command-')));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const executable = realpathSync(process.execPath);
  const executableSha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
  const successEvents: string[] = [];
  const outputBytes = 1024 * 1024 + chunkBytes + 17;
  const inputBytes = 2 * 1024 * 1024 + 19;
  async function* successfulInput() {
    let remaining = inputBytes;
    while (remaining) {
      const bytes = Math.min(chunkBytes, remaining);
      yield Buffer.alloc(bytes, 66);
      remaining -= bytes;
    }
  }
  const successful = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_success',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: [
      '-e',
      `let bytes=0;process.stdin.on('data',(chunk)=>bytes+=chunk.length);process.stdin.on('end',()=>process.stdout.write(Buffer.alloc(${outputBytes},65),()=>process.stderr.write(String(bytes))));`,
    ],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: ownership(successEvents),
    input: successfulInput(),
  });
  const successfulOutput = Promise.all([
    collect(successful.stdoutStream),
    collect(successful.stderrStream),
  ]);
  const successfulExit = await successful.exited;
  assert.deepEqual(await successful.inputCompleted, { bytes: inputBytes });
  const [stdout, stderr] = await successfulOutput;
  await successful.closed;
  assert.equal(successfulExit.code, 0);
  assert.equal(successfulExit.signal, null);
  assert.equal(stdout.byteLength, outputBytes);
  assert.equal(stderr.toString('utf8'), String(inputBytes));
  assert.deepEqual(successful.stdout, []);
  assert.deepEqual(successful.stderr, []);
  assert.equal(await successful.quiescent(), true);
  assert.deepEqual(successEvents, ['intent', 'owned', 'quiescent']);

  let failedSourceClosed = false;
  async function* failedInput() {
    try {
      yield Buffer.from('partial');
      throw Error('source failed');
    } finally {
      failedSourceClosed = true;
    }
  }
  const inputFailure = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_input_failure',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: ['-e', 'process.stdin.resume();setInterval(()=>{},1000);'],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: ownership([]),
    input: failedInput(),
  });
  const failedOutput = Promise.all([
    collect(inputFailure.stdoutStream),
    collect(inputFailure.stderrStream),
  ]);
  await assert.rejects(inputFailure.inputCompleted, /source failed/);
  await Promise.all([failedOutput, inputFailure.exited, inputFailure.closed]);
  assert.equal(failedSourceClosed, true);
  assert.equal(inputFailure.failed, true);
  assert.equal(await inputFailure.quiescent(), true);

  let stoppedSourceClosed = false;
  async function* stoppedInput() {
    try {
      for (;;) {
        yield Buffer.alloc(chunkBytes, 67);
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    } finally {
      stoppedSourceClosed = true;
    }
  }
  const inputReady = Promise.withResolvers<void>();
  const inputCancellation = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_input_cancel',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: [
      '-e',
      "process.stdin.once('data',()=>{process.stdin.pause();process.stdout.write('ready');});setInterval(()=>{},1000);",
    ],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: ownership([]),
    input: stoppedInput(),
  });
  const cancelledInputOutput = Promise.all([
    collect(inputCancellation.stdoutStream, () => inputReady.resolve()),
    collect(inputCancellation.stderrStream),
  ]);
  await inputReady.promise;
  inputCancellation.stop();
  await assert.rejects(inputCancellation.inputCompleted);
  await Promise.all([cancelledInputOutput, inputCancellation.exited, inputCancellation.closed]);
  assert.equal(stoppedSourceClosed, true);
  assert.equal(await inputCancellation.quiescent(), true);

  let heldInputReturns = 0;
  const heldInput: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
        return: async () => {
          heldInputReturns += 1;
          return { done: true, value: undefined };
        },
      };
    },
  };
  const heldCancellation = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_held_input_cancel',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: ['-e', 'process.stdin.resume();setInterval(()=>{},1000);'],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: ownership([]),
    input: heldInput,
  });
  const heldOutput = Promise.all([
    collect(heldCancellation.stdoutStream),
    collect(heldCancellation.stderrStream),
  ]);
  heldCancellation.stop();
  await assert.rejects(
    Promise.race([
      heldCancellation.inputCompleted,
      new Promise((_, reject) =>
        setTimeout(() => reject(Error('input cancellation timed out')), 500),
      ),
    ]),
    /stopped/,
  );
  await Promise.all([heldOutput, heldCancellation.exited, heldCancellation.closed]);
  assert.equal(heldInputReturns, 1);
  assert.equal(await heldCancellation.quiescent(), true);

  const acquisitionFailure = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_input_acquire_failure',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: ['-e', 'process.stdin.resume();setInterval(()=>{},1000);'],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: ownership([]),
    input: {
      [Symbol.asyncIterator]() {
        throw Error('input acquisition failed');
      },
    },
  });
  const acquisitionOutput = Promise.all([
    collect(acquisitionFailure.stdoutStream),
    collect(acquisitionFailure.stderrStream),
  ]);
  await assert.rejects(acquisitionFailure.inputCompleted, /input acquisition failed/);
  await Promise.all([acquisitionOutput, acquisitionFailure.exited, acquisitionFailure.closed]);
  assert.equal(acquisitionFailure.failed, true);
  assert.equal(await acquisitionFailure.quiescent(), true);

  let throwingReturnCalls = 0;
  const throwingReturn = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_input_return_failure',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: ['-e', 'process.stdin.resume();setInterval(()=>{},1000);'],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: ownership([]),
    input: {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
          return: () => {
            throwingReturnCalls += 1;
            throw Error('input return failed');
          },
        };
      },
    },
  });
  const throwingReturnOutput = Promise.all([
    collect(throwingReturn.stdoutStream),
    collect(throwingReturn.stderrStream),
  ]);
  assert.doesNotThrow(() => throwingReturn.stop());
  await assert.rejects(throwingReturn.inputCompleted, /stopped/);
  await Promise.all([throwingReturnOutput, throwingReturn.exited, throwingReturn.closed]);
  assert.equal(throwingReturnCalls, 1);
  assert.equal(await throwingReturn.quiescent(), true);

  const cancelledEvents: string[] = [];
  const ready = Promise.withResolvers<void>();
  const stubborn = "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000);";
  const descendant = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e',${JSON.stringify(stubborn)}],{stdio:['ignore','ignore','ignore','ipc']});child.once('message',()=>process.stdout.write('ready',()=>process.exit(0)));`;
  const cancelled = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_cancel',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: ['-e', descendant],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: ownership(cancelledEvents),
  });
  let readyText = '';
  const cancelledOutput = Promise.all([
    collect(cancelled.stdoutStream, (chunk) => {
      readyText += Buffer.from(chunk).toString('utf8');
      if (readyText.includes('ready')) ready.resolve();
    }),
    collect(cancelled.stderrStream),
  ]);
  await ready.promise;
  const leaderExit = await cancelled.exited;
  assert.equal(leaderExit.code, 0);
  assert.equal(leaderExit.signal, null);
  const [beforeStop, cancelledError] = await cancelledOutput;
  await cancelled.closed;
  assert.equal(await cancelled.quiescent(), false);
  cancelled.stop();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(beforeStop.toString('utf8'), 'ready');
  assert.equal(cancelledError.byteLength, 0);
  assert.equal(await cancelled.quiescent(), true);
  assert.deepEqual(cancelledEvents, ['intent', 'owned', 'quiescent']);

  const unknownEvents: string[] = [];
  const ownershipFailure = new OwnedCommand({
    streaming: true,
    operationId: 'cmd_stream_owned_failure',
    executable,
    executableIdentity: 'verified-prelaunch-sha256',
    executableSha256,
    argv: ['-e', 'setInterval(()=>{},1000);'],
    directory,
    environment: { HOME: directory, LANG: 'C' },
    lifecycle: {
      intent() {
        unknownEvents.push('intent');
      },
      owned() {
        unknownEvents.push('owned');
        throw Error('journal unavailable');
      },
      quiescent() {
        unknownEvents.push('quiescent');
      },
    },
  });
  await Promise.all([
    collect(ownershipFailure.stdoutStream),
    collect(ownershipFailure.stderrStream),
    ownershipFailure.exited,
    ownershipFailure.closed,
  ]);
  assert.equal(await ownershipFailure.quiescent(), true);
  assert.equal(ownershipFailure.ownershipUnknown, true);
  await assert.rejects(ownershipFailure.inputCompleted, /journal unavailable/);
  assert.deepEqual(unknownEvents, ['intent', 'owned', 'quiescent']);

  assert.throws(
    () =>
      new OwnedCommand({
        streaming: true,
        operationId: 'cmd_stream_changed_identity',
        executable,
        executableIdentity: 'verified-prelaunch-sha256',
        executableSha256: '0'.repeat(64),
        argv: ['--version'],
        directory,
        environment: { HOME: directory },
        lifecycle: ownership([]),
      }),
    /identity changed/,
  );
});

// Claim: a command whose spawn created no process releases its intent, whether the spawn throws
// at once or reports the error later, and never records a group.
test('an owned command that never started reports unlaunched and never owned', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-unlaunched-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const rows = [
    // macOS refuses a file with no shebang at once. A Linux C library can hand the same file to
    // /bin/sh, which starts a process, so the row runs only where the refusal is the platform's.
    ...(process.platform === 'darwin'
      ? [{ fixture: 'no shebang', text: 'exit 0\n', thrown: 'ENOEXEC' }]
      : []),
    { fixture: 'missing interpreter', text: `#!${join(directory, 'absent')}\n`, thrown: null },
  ];
  // On Windows the group exists before the program: its helper starts, cannot start the program and
  // ends, so the record is of an empty group that is gone.
  const launched =
    process.platform === 'win32' ? ['intent', 'owned', 'quiescent'] : ['intent', 'unlaunched'];
  for (const row of rows) {
    const executable = join(directory, programName(row.fixture.replaceAll(' ', '-')));
    writeFileSync(executable, row.text, { mode: 0o755 });
    const events: string[] = [];
    let command: OwnedCommand | undefined;
    let thrown: string | null = null;
    try {
      command = new OwnedCommand({
        streaming: true,
        operationId: 'cmd_unlaunched',
        executable,
        executableIdentity: 'verified-prelaunch-sha256',
        executableSha256: createHash('sha256').update(row.text).digest('hex'),
        argv: [],
        directory,
        environment: { HOME: directory, LANG: 'C' },
        lifecycle: ownership(events),
      });
    } catch (error) {
      thrown = (error as NodeJS.ErrnoException).code ?? null;
    }
    if (command) {
      await Promise.all([
        collect(command.stdoutStream),
        collect(command.stderrStream),
        command.exited,
        command.closed,
      ]);
      // The Windows helper took the empty input before it found no program to start.
      if (process.platform === 'win32') await command.inputCompleted.catch(() => {});
      else await assert.rejects(command.inputCompleted);
      assert.equal(await command.quiescent(), true, row.fixture);
      assert.equal(command.ownershipUnknown, false, row.fixture);
    }
    assert.deepEqual([thrown, events], [row.thrown, launched], row.fixture);
  }
});

test('an owned command accepts a client build up to 512 MiB and refuses a larger one', (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewkite-worker-size-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sized = (name: string, bytes: number) => {
    const path = join(directory, programName(name));
    const file = openSync(path, 'w');
    ftruncateSync(file, bytes);
    closeSync(file);
    chmodSync(path, 0o755);
    return path;
  };
  // The Anthropic client 2.1.316 is larger than 256 MiB.
  const large = sized('large-client', 300 * 1024 * 1024);
  const digest = createHash('sha256').update(readFileSync(large)).digest('hex');
  assert.doesNotThrow(() => verifyOwnedCommandExecutable(large, digest));
  const oversized = sized('oversized-client', 512 * 1024 * 1024 + 1);
  assert.throws(
    () => verifyOwnedCommandExecutable(oversized, digest),
    /Command executable identity is invalid/,
  );
});
