import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { ChatThread, Landing, Project, Task } from '@crewkite/contracts';
import { openSandbox } from '../chat/sandbox-test-support.ts';
import { apiConnection, assignConnection, pick } from '../chat/service-test-support.ts';
import { landingWorld, SUM, writes } from './landing-test-support.ts';

// A spent budget and a sandbox that does not hold stop the project: nothing else of it lands until
// the person resumes it. Another project goes on.

const timeout = 60_000;
const LEAKS = 'A program could write outside.';
const HERE = 'Landing is paused in this project until you resume it.';
const FAULT = `The checks run in a sandbox, and it does not hold here. ${LEAKS}`;
const posix = { skip: process.platform === 'win32' && 'no sandbox on Windows', timeout };
type World = Awaited<ReturnType<typeof landingWorld>>;

/** A change in another thread, of the same project or of one of its own, and how its landing ends. */
async function another(w: World, projectId: string, title: string): Promise<Landing | undefined> {
  const { store } = w;
  const first = store.get<Task>('task', w.taskId) as Task;
  const task: Task = { ...first, id: `${first.id.slice(0, -2)}Z${title.length % 10}`, title };
  task.projectId = projectId;
  store.transaction(() => {
    if (!store.get('project', projectId)) {
      const project: Project = { ...w.project, id: projectId, name: 'corner-shop' };
      store.put('project', projectId, 0, project);
    }
    store.put('task', task.id, 0, task);
  });
  if (projectId !== w.project.id)
    assert.equal(
      w.command('SetLandingPolicy', {
        projectId,
        policy: { ...w.policy, level: 'branch' },
        confirm: 'explicit',
      }).outcome,
      'applied',
    );
  const { thread } = w.service().readThread({ taskId: w.taskId, limit: 1 });
  const set = w.act(() =>
    w.service().configure({
      taskId: task.id,
      crew: thread.crew,
      flightMode: 'glide',
      permissionPolicy: 'allow-all',
    }),
  );
  assert.equal(set.outcome, 'applied', set.next);
  const over = new Promise<void>((resolve) => {
    const stop = store.subscribe((event) => {
      if (event.type !== 'chat.thread' || event.taskId !== task.id) return;
      const { landing, crewChain } = event.payload as ChatThread;
      if (landing ? !['landed', 'held'].includes(landing.state) : crewChain?.step !== 'finished')
        return;
      stop();
      resolve();
    });
  });
  const sent = w.act((after) =>
    w.service().sendMessage(
      {
        taskId: task.id,
        text: 'Sum the order.',
        role: 'assistant',
        attachments: [],
        files: [],
        selection: pick('openai'),
      },
      after,
    ),
  );
  assert.equal(sent.outcome, 'applied', sent.next);
  await over;
  for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
  // A thread whose crew is done may have a landing that only just began.
  while (w.landing().records.running(task.id)) await new Promise((r) => setTimeout(r, 5));
  return w.landing().records.ofThread(task.id).at(-1);
}

const change = (n: number) =>
  writes({ 'src/total.mjs': SUM, 'src/tax.mjs': `export const TAX = ${n};\n` });

test(
  'a sandbox that does not hold stops the project until I resume, and another project lands',
  posix,
  async (t) => {
    // It fails twice for the first change, once for a resume, and holds after that.
    const open = openSandbox([null, LEAKS, LEAKS, LEAKS]);
    const w = await landingWorld(t, {
      builder: [1, 2, 3].map(change),
      sandbox: () => open.sandbox,
    });
    await w.landing().sandboxRefusal({ projectId: 'prj_none', policy: w.policy }, true);
    const first = await w.work();
    assert.equal(first.state, 'held');
    assert.equal(first.reason, `${FAULT} ${HERE}`);
    const pause = () => {
      const { data } = w.command('ReadLanding', { projectId: w.project.id });
      return data?.kind === 'landing' ? data.paused : null;
    };
    const { at: _at, ...paused } = pause() ?? { at: '' };
    assert.deepEqual(paused, { scope: w.project.id, by: 'landing', reason: FAULT });

    // The next change of the project does not even begin, also after a restart.
    assert.equal(await another(w, w.project.id, 'Add the tax'), undefined);
    await w.restart();
    assert.equal(pause()?.reason, FAULT);
    const start = () => w.command('StartLanding', { taskId: w.taskId });
    assert.equal(start().reason, 'landing-paused');
    assert.match(start().next ?? '', /it does not hold here\. A program could write outside\./);

    // A resume attacks the sandbox first, and the pause stays while it leaks.
    const resume = { projectId: w.project.id };
    const refused = await w.landing().resumeRefusal(resume, true);
    assert.equal(refused?.reason, 'sandbox-unavailable');
    assert.match(refused?.next ?? '', /Fix that, then resume landing\.$/);
    assert.equal(pause()?.reason, FAULT);

    // Now it holds. The other project's change lands while this one still waits for me.
    const other = await another(w, `${w.project.id.slice(0, -2)}Z9`, 'Sum the corner shop');
    assert.equal(other?.state, 'landed', other?.reason ?? '');
    assert.equal(start().reason, 'landing-paused');

    assert.equal(await w.landing().resumeRefusal(resume, true), null);
    assert.equal(w.command('ResumeLanding', resume).outcome, 'applied');
    assert.equal(pause(), null);
    // The restart also took my yes to merging, which is a question of its own.
    assert.equal(w.save().outcome, 'applied');
    const end = w.ended();
    assert.equal(start().outcome, 'applied');
    const again = await end;
    assert.equal(again.state, 'landed', again.reason ?? '');
  },
);

test('an API budget that ends a review stops the project, and says so after a restart', {
  timeout,
}, async (t: TestContext) => {
  const w = await landingWorld(t, { builder: [1, 2].map(change), api: true });
  const now = w.now();
  const connection = 'con_01KA0000000000000000000003';
  assignConnection(w.store, w.taskId, 'reviewer', apiConnection(connection, 'anthropic', now));
  w.store.transaction(() => {
    w.store.setApiBudget(connection, 10_000_000, now);
    w.store.putApiSpend('trn_spent', connection, now, {
      reported: { amountMicros: 20_000_000, currency: 'USD' },
      estimated: null,
      unreportedTurns: 0,
    });
  });
  const stopped = w.thread(({ crewChain }) => crewChain?.step === 'stopped');
  assert.equal(w.send('Sum the order.').outcome, 'applied');
  await stopped;
  const reason =
    'A budget is spent. API billing reached its monthly budget of $10, with $20.00 spent this month.';
  await w.restart();
  const pause = w.landing().records.pause(w.project.id);
  assert.deepEqual([pause?.by, pause?.reason], ['landing', reason]);
  const texts = w
    .service()
    .readThread({ taskId: w.taskId, limit: 20 })
    .messages.map(({ text }) => text);
  assert.equal(texts.filter((text) => text === HERE).length, 1, texts.join('\n'));
  assert.deepEqual(w.writes(), []);

  // The other thread's crew has a reviewer with room. Its change still waits, and one of another
  // project lands.
  assert.equal(await another(w, w.project.id, 'Add the tax'), undefined);
  const other = await another(w, `${w.project.id.slice(0, -2)}Z9`, 'Sum the corner shop');
  assert.equal(other?.state, 'landed', other?.reason ?? '');
});

test('a pause of mine keeps its reason, and a project that lands nothing is not paused', {
  timeout,
}, async (t: TestContext) => {
  const w = await landingWorld(t, { builder: [] });
  const spent = () => w.landing().budgetSpent({ taskId: w.taskId, line: 'It is empty.' });
  const pause = () => w.landing().records.pause(w.project.id);
  w.command('PauseLanding', { projectId: w.project.id });
  spent();
  assert.equal(pause()?.by, 'person');
  w.command('ResumeLanding', { projectId: w.project.id });
  w.save({ ...w.policy, level: 'off' });
  spent();
  assert.equal(pause(), null);
  // Resuming a project that lands nothing asks nothing of the sandbox.
  assert.equal(await w.landing().resumeRefusal({ projectId: w.project.id }, true), null);
});
