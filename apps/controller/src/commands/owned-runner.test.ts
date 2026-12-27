import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { groupAbsent, signalGroup } from '../host/process-group.ts';
import { createOwnedProjectCommandRunner } from './owned-runner.ts';
import { executablePin } from './task-operations.ts';

const fixture = (deadlineMs = 900000) => {
  const timers: Array<{ ms: number; at: number; active: boolean; work: () => void }> = [];
  let now = 0;
  const exited = Promise.withResolvers<{
    code: number | null;
    signal: NodeJS.Signals | null;
    quiescent: boolean;
  }>();
  const closed = Promise.withResolvers<void>();
  let absent = false;
  let stops = 0;
  let discarded = 0;
  const owner = {
    stdoutStream: (async function* () {})(),
    stderrStream: (async function* () {})(),
    inputCompleted: Promise.resolve({ bytes: 0 }),
    exited: exited.promise,
    closed: closed.promise,
    failed: false,
    ownershipUnknown: false,
    stop: () => {
      stops++;
    },
    quiescent: async () => absent,
    discardOutput: () => {
      discarded++;
    },
  };
  const runner = createOwnedProjectCommandRunner({
    deadlineMs,
    now: () => now,
    schedule: (work, ms) => {
      const timer = { work, ms, at: now + ms, active: true };
      timers.push(timer);
      return () => {
        timer.active = false;
      };
    },
    create: () => owner,
  });
  const execution = runner.launch(
    {
      operationId: 'cmd_test',
      executable: '/test/tool',
      executableIdentity: 'verified-prelaunch-sha256',
      executableSha256: 'a'.repeat(64),
      argv: [],
      cwd: '/scratch',
      environment: {},
      shell: false,
    },
    { intent() {}, owned() {}, quiescent() {} },
  );
  const fire = (ms: number) => {
    const timer = timers.find((value) => value.active && value.ms === ms);
    assert(timer);
    timer.active = false;
    now = Math.max(now, timer.at);
    timer.work();
  };
  return {
    execution,
    owner,
    exited,
    closed,
    fire,
    jumpTo: (time: number) => {
      now = time;
    },
    timers,
    absent: () => {
      absent = true;
    },
    stops: () => stops,
    discarded: () => discarded,
  };
};
const flush = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve();
};

test('the shared command adapter keeps deadlines through pipe closure and reports only positive ownership proof', async () => {
  const held = fixture();
  held.exited.resolve({ code: 0, signal: null, quiescent: false });
  let settled = false;
  void held.execution.terminal.then(() => {
    settled = true;
  });
  await flush();
  assert.equal(settled, false, 'Leader exit does not retire the admitted deadline.');
  held.fire(900000);
  assert.equal(held.stops(), 1);
  held.fire(3000);
  assert.equal((await held.execution.terminal).quiescent, false);
  assert.equal(
    held.discarded(),
    1,
    'Unproven output fails instead of retaining infinite publishers.',
  );

  const descendant = fixture();
  descendant.exited.resolve({ code: 0, signal: null, quiescent: false });
  descendant.closed.resolve();
  await flush();
  for (let elapsed = 0; elapsed < 100; elapsed += 25) {
    assert.equal(descendant.stops(), 0);
    descendant.fire(25);
    await flush();
  }
  assert.equal(descendant.stops(), 1, 'A group that outlives the grace is stopped.');
  descendant.absent();
  descendant.fire(25);
  const cleaned = await descendant.execution.terminal;
  assert.equal(cleaned.quiescent, true);
  assert.equal(
    cleaned.reason,
    'ownership',
    'A leftover child cannot turn into an ordinary successful exit.',
  );

  const launchUnknown = fixture();
  launchUnknown.owner.ownershipUnknown = true;
  launchUnknown.exited.resolve({ code: null, signal: 'SIGKILL', quiescent: false });
  launchUnknown.closed.resolve();
  await flush();
  assert.equal(launchUnknown.stops(), 1);
  assert(launchUnknown.timers.some((value) => value.active && value.ms === 3000));
  launchUnknown.absent();
  launchUnknown.fire(25);
  assert.equal((await launchUnknown.execution.terminal).reason, 'ownership');

  const callbackFailure = fixture();
  let closureCalls = 0;
  callbackFailure.owner.quiescent = async () => {
    closureCalls++;
    callbackFailure.owner.ownershipUnknown = true;
    return false;
  };
  callbackFailure.exited.resolve({ code: 0, signal: null, quiescent: true });
  callbackFailure.closed.resolve();
  assert.equal((await callbackFailure.execution.terminal).reason, 'ownership');
  assert.equal(closureCalls, 1, 'A failed durable closure is not replayed by polling.');
  assert.equal(callbackFailure.timers.filter((value) => value.active).length, 0);

  const stopped = fixture();
  stopped.execution.stop();
  stopped.fire(900000);
  stopped.absent();
  stopped.exited.resolve({ code: null, signal: 'SIGTERM', quiescent: true });
  stopped.closed.resolve();
  assert.equal((await stopped.execution.terminal).reason, 'stopped');

  const clean = fixture();
  clean.absent();
  clean.exited.resolve({ code: 0, signal: null, quiescent: true });
  clean.closed.resolve();
  assert.deepEqual(await clean.execution.terminal, {
    code: 0,
    signal: null,
    quiescent: true,
    reason: 'exit',
  });
  assert.equal(clean.stops(), 0);
  assert.equal(clean.timers.filter((value) => value.active).length, 0);
});

test('a group that disappears during natural cleanup preserves the leader exit', async () => {
  const refused = fixture();
  refused.exited.resolve({ code: 128, signal: null, quiescent: false });
  refused.closed.resolve();
  await flush();
  refused.fire(25);
  await flush();
  assert.equal(refused.stops(), 0);

  refused.absent();
  refused.fire(25);
  assert.deepEqual(await refused.execution.terminal, {
    code: 128,
    signal: null,
    quiescent: true,
    reason: 'exit',
  });
  assert.equal(refused.stops(), 0);
  assert.equal(refused.timers.filter((value) => value.active).length, 0);
});

test('stop and deadline keep their outcome when the group disappears during natural cleanup', async () => {
  for (const reason of ['stopped', 'deadline'] as const) {
    const command = fixture(40);
    command.exited.resolve({ code: 128, signal: null, quiescent: false });
    command.closed.resolve();
    await flush();
    assert.equal(command.stops(), 0);
    if (reason === 'stopped') command.execution.stop();
    else command.jumpTo(40);

    command.absent();
    command.fire(25);
    assert.deepEqual(await command.execution.terminal, {
      code: 128,
      signal: null,
      quiescent: true,
      reason,
    });
    assert.equal(command.stops(), 1);
    assert.equal(command.timers.filter((value) => value.active).length, 0);
  }
});

for (const reason of ['stopped', 'deadline'] as const)
  test(`an end that waits to be read at the cleanup limit reads as ${reason}`, async () => {
    const command = fixture();
    if (reason === 'stopped') command.execution.stop();
    else command.fire(900000);
    assert.equal(command.stops(), 1);
    command.fire(3000);
    // The loop reads the end only after the timer that was due with it.
    setImmediate(() => {
      command.absent();
      command.exited.resolve({ code: 0, signal: null, quiescent: true });
      command.closed.resolve();
    });
    assert.deepEqual(await command.execution.terminal, {
      code: 0,
      signal: null,
      quiescent: true,
      reason,
    });
    assert.equal(command.stops(), 1);
    assert.equal(command.discarded(), 0);
    assert.equal(command.timers.filter((value) => value.active).length, 0);
  });

for (const reason of ['stopped', 'deadline'] as const)
  test(`a close on the second turn after the cleanup limit reads as ${reason}`, async () => {
    const command = fixture();
    if (reason === 'stopped') command.execution.stop();
    else command.fire(900000);
    command.fire(3000);
    // The first turn reads the last output and the second reads the end of the stream.
    setImmediate(() => {
      command.absent();
      command.exited.resolve({ code: 0, signal: null, quiescent: true });
      setImmediate(() => command.closed.resolve());
    });
    assert.deepEqual(await command.execution.terminal, {
      code: 0,
      signal: null,
      quiescent: true,
      reason,
    });
    assert.equal(command.stops(), 1);
    assert.equal(command.discarded(), 0);
    assert.equal(command.timers.filter((value) => value.active).length, 0);
  });

test('a close after the second turn comes too late, and the command stays unknown', async () => {
  for (const reason of ['stopped', 'deadline'] as const) {
    const command = fixture();
    if (reason === 'stopped') command.execution.stop();
    else command.fire(900000);
    command.fire(3000);
    let late = false;
    const closed = Promise.withResolvers<void>();
    setImmediate(() => {
      command.absent();
      command.exited.resolve({ code: 0, signal: null, quiescent: true });
      setImmediate(() =>
        setImmediate(() => {
          late = true;
          command.closed.resolve();
          closed.resolve();
        }),
      );
    });
    const unknown = { code: 0, signal: null, quiescent: false, reason: 'ownership' };
    assert.deepEqual(await command.execution.terminal, unknown);
    assert.equal(late, false, 'The limit does not wait for a third turn.');
    await closed.promise;
    await nextTurn();
    assert.deepEqual(await command.execution.terminal, unknown);
    assert.equal(command.discarded(), 1);
    assert.equal(command.timers.filter((value) => value.active).length, 0);
  }
});

test('the turn after the cleanup limit proves nothing by itself', async () => {
  for (const missing of ['close', 'group'] as const) {
    const command = fixture();
    command.execution.stop();
    command.fire(3000);
    setImmediate(() => {
      command.exited.resolve({ code: 0, signal: null, quiescent: missing === 'close' });
      if (missing === 'close') command.absent();
      else command.closed.resolve();
    });
    const terminal = await command.execution.terminal;
    assert.equal(terminal.quiescent, false, missing);
    assert.equal(terminal.reason, 'ownership', missing);
    assert.equal(command.discarded(), 1, missing);
    assert.equal(command.timers.filter((value) => value.active).length, 0);
  }
});

// Every wait on a real program ends here, whether the program does or not.
const REAL_PROGRAM_MS = 20_000;
const CLEANUP_MS = 5000;

for (const { reason, last } of [
  { reason: 'stopped', last: '' },
  { reason: 'deadline', last: '' },
  { reason: 'stopped', last: 'last words' },
  { reason: 'deadline', last: 'last words' },
] as const)
  test(`a real program that ended while the loop was held reads as ${reason}${last && ' with its output'}`, {
    // Windows reports the end of a program from its helper, and there is no ps.
    skip: process.platform === 'win32',
  }, async (t) => {
    const program = `process.on('SIGTERM',()=>{require('node:fs').writeSync(1,${JSON.stringify(last)});process.exit(143)});process.stdout.write('ready');setInterval(()=>{},1e6)`;
    const pin = executablePin(process.execPath);
    const timers: Array<{ ms: number; work: () => void }> = [];
    const journal: string[] = [];
    let group = 0;
    const end = performance.now() + REAL_PROGRAM_MS;
    const left = () => Math.max(1, Math.ceil(end - performance.now()));
    const within = async <T>(what: string, work: Promise<T>): Promise<T> => {
      const limit = Promise.withResolvers<never>();
      const timer = setTimeout(() => limit.reject(Error(`${what} took too long.`)), left());
      try {
        return await Promise.race([work, limit.promise]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      const execution = createOwnedProjectCommandRunner({
        deadlineMs: 900000,
        now: () => 0,
        schedule: (work, ms) => {
          timers.push({ ms, work });
          return () => {};
        },
      }).launch(
        {
          operationId: 'cmd_held',
          executable: pin.path,
          executableIdentity: 'verified-prelaunch-sha256',
          executableSha256: pin.sha256,
          argv: ['-e', program],
          cwd: realpathSync(tmpdir()),
          environment: {},
          shell: false,
        },
        {
          intent: () => void journal.push('intent'),
          owned: (value) => {
            group = value;
            journal.push('owned');
          },
          quiescent: () => void journal.push('quiescent'),
        },
      );
      const ready = Promise.withResolvers<void>();
      let text = '';
      const read = async (source: AsyncIterable<Uint8Array>) => {
        for await (const chunk of source) {
          text += Buffer.from(chunk).toString();
          ready.resolve();
        }
      };
      const output = Promise.allSettled([read(execution.stdout), read(execution.stderr)]);
      await within('The start', ready.promise);
      const fire = (ms: number) => timers.find((timer) => timer.ms === ms)?.work();
      // An `l` says that a thread of the program is still ending, so its end is not there to read.
      const dead = () =>
        /^Z[^l]*$/.test(
          execFileSync('ps', ['-o', 'stat=', '-p', String(group)], { timeout: 2000 })
            .toString()
            .trim(),
        );
      // One timer callback stops the program, holds the loop until the program is dead, and then
      // reaches the cleanup limit, as a held loop does.
      const held = Promise.withResolvers<void>();
      setTimeout(() => {
        try {
          if (reason === 'stopped') execution.stop();
          else fire(900000);
          while (!dead())
            if (performance.now() >= end) throw Error('The program did not end while held.');
          fire(3000);
          held.resolve();
        } catch (error) {
          held.reject(error);
        }
      }, 0);
      await within('The held loop', held.promise);
      assert.deepEqual(await within('The result', execution.terminal), {
        code: 143,
        signal: null,
        quiescent: true,
        reason,
      });
      await within('The output', output);
      assert.equal(text, `ready${last}`);
      assert.deepEqual(journal, ['intent', 'owned', 'quiescent']);
    } finally {
      // Once the runner has proved the group gone, its number may belong to another program.
      if (group && !journal.includes('quiescent')) {
        const limit = performance.now() + CLEANUP_MS;
        while (!groupAbsent(group) && performance.now() < limit) {
          try {
            signalGroup(group, 'SIGKILL');
          } catch {
            // A group that has just gone, or whose dead leader is not reaped yet.
          }
          await nextTurn();
        }
        if (!groupAbsent(group)) t.diagnostic(`Process group ${group} is still there.`);
      }
    }
  });
