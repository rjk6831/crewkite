import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { render } from 'ink';
import { createElement as h } from 'react';
import type { ThreadItem } from '../../../desktop/src/renderer/thread/thread-state.ts';
import { blankTurn, type TurnView } from '../../../desktop/src/renderer/thread/turn-fold.ts';
import type { ChatClient } from '../chat/client.ts';
import { connectChat } from '../chat/connect.ts';
import { startScriptedController } from '../scripted-controller.ts';
import { defaultSettings } from '../settings.ts';
import { App, openRequest, splitRows } from './app.ts';

/** A terminal the test types into. Each frame Ink writes replaces the screen. */
function terminal() {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  const waiters: { match: (screen: string) => boolean; done: () => void }[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 100,
    rows: 60,
    screen: '',
    write(chunk: string, done?: () => void) {
      done?.();
      if (chunk === '') return true;
      stdout.screen = stripVTControlCharacters(chunk);
      for (const waiter of [...waiters])
        if (waiter.match(stdout.screen)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.done();
        }
      return true;
    },
  });
  const until = (match: (screen: string) => boolean) =>
    new Promise<void>((done) => {
      if (match(stdout.screen)) done();
      else waiters.push({ match, done });
    });
  const shows = (text: string) => until((screen) => screen.includes(text));
  const hides = (text: string) => until((screen) => !screen.includes(text));
  return { stdin, stdout, shows, hides, type: (keys: string) => stdin.write(keys) };
}

test('the interactive app sends a typed message, answers a permission by digit and asks before leaving a running reply', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, [
    [
      { kind: 'permission', requestId: 'edit-1', question: 'Edit net.mjs?' },
      { kind: 'text', itemId: 'done', chunks: ['Edited ', 'net.mjs.'] },
    ],
    [{ kind: 'wait' }],
  ]);
  const client = await connectChat(home);
  t.after(() => client.transport.close());
  await client.send('RegisterProject', { path: repository });
  const screen = terminal();
  let saved = 0;
  const app = render(
    h(App, {
      client,
      settings: {
        ...defaultSettings(),
        selection: { family: 'anthropic', model: 'fixture-model', effort: 'default' },
        // Only offered: the new thread keeps asking unless the person says yes.
        permissionPolicy: 'allow-all',
      },
      settingsProblem: null,
      saveSettings: (next) => {
        saved++;
        return next;
      },
      animation: 'off',
      // The terminal started inside the project, as pnpm reports it through INIT_CWD.
      env: { NO_COLOR: '1', PATH: process.env.PATH, INIT_CWD: repository },
    }),
    {
      stdin: screen.stdin as never,
      stdout: screen.stdout as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  await screen.shows('Ask about this project');
  await screen.shows('project shop');
  screen.type('Clamp the discount');
  await screen.shows('Clamp the discount');
  screen.type('\r');
  await screen.shows('Switch it to Allow all? (y/n)');
  screen.type('n');
  await screen.shows('Press Tab to answer.');
  // A digit typed in the message box stays text; Tab gives the request focus, then 1 answers.
  screen.type('1');
  await screen.shows('│ 1');
  screen.type('\u007f');
  screen.type('\t');
  await screen.shows('Press 1 or 2 to answer, Tab to go back.');
  screen.type('1');
  await screen.shows('Edited net.mjs.');
  const [thread] = (await client.listThreads()).threads;
  assert.equal((await client.readThread(thread.id)).thread.permissionPolicy, 'ask');

  // A saved prompt lands in the box, unsent, with an unfilled placeholder named in the note.
  await client.run('SaveChatPrompt', { name: 'review', body: 'Review {{area}} for {{risk}}.' });
  screen.type('/prompt review area="the parser"');
  await screen.shows('/prompt review area="the parser"');
  screen.type('\r');
  await screen.shows('Review the parser for {{risk}}.');
  await screen.shows('Fill in risk.');
  for (let i = 0; i < 'Review the parser for {{risk}}.'.length; i++) screen.type('\u007f');
  screen.type('/prompt nothing');
  await screen.shows('│ /prompt nothing');
  screen.type('\r');
  await screen.shows('No saved prompt is named nothing.');

  // A running reply: Ctrl+C asks first, n keeps the app, Escape stops the reply.
  screen.type('Wait here');
  await screen.shows('Wait here');
  screen.type('\r');
  await screen.shows('Working');
  screen.type('\u0003');
  await screen.shows('A reply is running. Leave CrewKite?');
  screen.type('n');
  screen.type('\u001b');
  await screen.shows('Stopping.');
  await screen.shows('Stopped');
  screen.type('\u0003');
  await app.waitUntilExit();
  assert.equal(saved, 0);
});

test('the interactive app lets /provider, the /model list and /model id set the first turn', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, [
    [{ kind: 'text', itemId: 'done', chunks: ['Done.'] }],
  ]);
  const client = await connectChat(home);
  t.after(() => client.transport.close());
  await client.send('RegisterProject', { path: repository });
  const screen = terminal();
  const app = render(
    h(App, {
      client,
      settings: {
        ...defaultSettings(),
        selection: { family: 'google', model: 'fixture-model', effort: 'default' },
      },
      settingsProblem: null,
      saveSettings: (next) => next,
      animation: 'off',
      env: { NO_COLOR: '1', PATH: process.env.PATH, INIT_CWD: repository },
    }),
    {
      stdin: screen.stdin as never,
      stdout: screen.stdout as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  // The gauge row waits for the catalog, and it names every provider, Google included.
  await screen.shows('G connect');
  await screen.shows('project shop');
  // The check reaches the disconnected controller without a confirmation prompt.
  screen.type('\u000f');
  await screen.shows('Up and Down pick a setting');
  screen.type('c');
  await screen.shows('Connect Google in Settings');
  await screen.shows('unmodified agent');
  screen.type('\u001b');
  await screen.hides('Up and Down pick a setting');
  screen.type('/provider anthropic');
  await screen.shows('/provider anthropic');
  screen.type('\r');
  await screen.shows('First message: Anthropic');
  const firstDefault = /First message: Anthropic ([^\s.]+)/.exec(screen.stdout.screen)?.[1];
  assert.equal((await client.listThreads()).threads.length, 0);
  // An ID no family lists opens the model list filtered by it, with nothing matching.
  screen.type('/model none');
  await screen.shows('/model none');
  screen.type('\r');
  await screen.shows('No connected model matches.');
  await screen.shows('No connected provider lists none.');
  for (let i = 0; i < 4; i++) screen.type('\u007f');
  await screen.shows('A Anthropic');
  // Typing filters the list, Right moves the row's effort and Enter picks it.
  const models = (await client.readCatalog()).families.find(
    (entry) => entry.family === 'anthropic',
  )?.models;
  const target = models?.find((model) => model.model !== firstDefault);
  assert.ok(target);
  const levels = target.efforts.filter((effort) => effort !== 'default');
  screen.type(target.model);
  await screen.shows(`matching ${target.model}`);
  await screen.shows(`› ${target.model}`);
  screen.type('\u001b[C');
  const effort =
    levels.length === 0
      ? target.defaultEffort
      : levels[Math.min(levels.indexOf(target.defaultEffort) + 1, levels.length - 1)];
  if (levels.length > 0) await screen.shows(`[${effort}]`);
  screen.type('\r');
  await screen.shows(`First message: Anthropic ${target.model}`);
  screen.type('/model model-a:persistent');
  await screen.shows('│ /model model-a:persistent');
  screen.type('\r');
  await screen.shows('This model does not offer that effort here.');
  // An ID typed after /model, with an effort after a colon, still applies at once.
  const direct = models?.find((model) => model.efforts.includes('high'));
  assert.ok(direct);
  screen.type(`/model ${direct.model}:high`);
  await screen.shows(`/model ${direct.model}:high`);
  screen.type('\r');
  await screen.shows(`First message: Anthropic ${direct.model} high.`);
  const chosen = direct.model;
  screen.type('Hello there');
  await screen.shows('Hello there');
  screen.type('\r');
  await screen.shows('Done.');
  const [thread] = (await client.listThreads()).threads;
  assert.deepEqual((await client.readThread(thread.id)).thread.selection, {
    family: 'anthropic',
    model: chosen,
    effort: 'high',
  });
  screen.type('\u0003');
  await app.waitUntilExit();
});

test('the terminal model list follows a reopened thread and returns to the first account on /new', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, []);
  const client = await connectChat(home);
  t.after(() => client.transport.close());
  await client.run('RegisterProject', { path: repository });
  const [project] = await client.listProjects();
  const task = await client.createThread(project.id, 'Other account');
  await client.configure({
    taskId: task.id,
    selection: { family: 'anthropic', model: 'model-a', effort: 'low' },
  });
  const { data } = await client.run('AddConnection', {
    family: 'anthropic',
    billingMode: 'subscription',
  });
  assert(data?.kind === 'connection-added');
  await client.run('AssignConnection', {
    taskId: task.id,
    role: 'thread',
    connectionId: data.connection.connectionId,
    consent: 'explicit',
  });
  const screen = terminal();
  const app = render(
    h(App, {
      client,
      settings: defaultSettings(),
      settingsProblem: null,
      saveSettings: (next) => next,
      animation: 'off',
      env: { NO_COLOR: '1', PATH: process.env.PATH, INIT_CWD: repository },
    }),
    {
      stdin: screen.stdin as never,
      stdout: screen.stdout as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  t.after(() => app.unmount());
  await screen.shows('project shop');
  screen.type('\u0014');
  await screen.shows('Other account');
  screen.type('\r');
  await screen.shows('manual · Ask each time');
  await screen.shows('G connect');
  const models = async () => {
    screen.type('/model model');
    await screen.shows('│ /model model');
    screen.type('\r');
    await screen.shows('matching model');
    return screen.stdout.screen;
  };
  assert.doesNotMatch(await models(), /A Anthropic/);
  screen.type('\u001b');
  await screen.hides('matching model');
  await client.run('UnassignConnection', { taskId: task.id, role: 'thread', family: 'anthropic' });
  assert.match(await models(), /A Anthropic/);
  screen.type('\u001b');
  await screen.hides('matching model');
  screen.type('/new ');
  await screen.shows('│ /new');
  screen.type('\r');
  await screen.shows('New thread.');
  await screen.shows('G connect');
  assert.match(await models(), /A Anthropic/);
});

test('the interactive /crew list offers the presets and the crews saved in the desktop and applies one', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, [
    [{ kind: 'text', itemId: 'done', chunks: ['Done.'] }],
  ]);
  const client = await connectChat(home);
  t.after(() => client.transport.close());
  await client.send('RegisterProject', { path: repository });
  // The desktop saves crews and the default through the controller; the terminal reads them.
  await client.run('SaveCrew', {
    crew: {
      id: 'crew-a',
      name: 'Review heavy',
      members: [
        { role: 'builder', selection: null },
        { role: 'reviewer', selection: null },
      ],
      flightMode: 'balanced',
    },
  });
  await client.run('SetDefaultCrew', { id: 'saved:crew-a' });
  await client.run('SetDefaultCrew', { soloReview: false });
  const screen = terminal();
  const app = render(
    h(App, {
      client,
      settings: {
        ...defaultSettings(),
        selection: { family: 'anthropic', model: 'model-a', effort: 'low' },
      },
      settingsProblem: null,
      saveSettings: (next) => next,
      animation: 'off',
      env: { NO_COLOR: '1', PATH: process.env.PATH, INIT_CWD: repository },
    }),
    {
      stdin: screen.stdin as never,
      stdout: screen.stdout as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  await screen.shows('project shop');
  screen.type('Hello');
  await screen.shows('Hello');
  screen.type('\r');
  await screen.shows('Done.');
  // Enter takes the completion first, and the second Enter runs the command.
  screen.type('/crew');
  await screen.shows('Show the crew and the flight mode');
  screen.type('\r');
  await screen.hides('Show the crew and the flight mode');
  screen.type('\r');
  // The thread has no crew yet, so the list starts on the default.
  await screen.shows('› 5 Review heavy  default');
  assert.ok(screen.stdout.screen.includes('1 Solo'));
  assert.ok(screen.stdout.screen.includes('Self-review off in Balanced and Glide.'));
  assert.ok(screen.stdout.screen.includes('Crew: none'));
  screen.type('\r');
  await screen.shows('Crew: Review heavy.');
  const [thread] = (await client.listThreads()).threads;
  const read = (await client.readThread(thread.id)).thread;
  assert.equal(read.crew?.name, 'Review heavy');
  assert.deepEqual(
    read.crew?.members.map((member) => member.role),
    ['builder', 'reviewer'],
  );
  assert.equal(read.flightMode, 'balanced');
  // A digit applies the crew in that place.
  screen.type('2');
  await screen.shows('Crew: Tandem.');
  assert.equal((await client.readThread(thread.id)).thread.crew?.name, 'Tandem');
  screen.type('4');
  await screen.shows('Crew: Full crew tiered.');
  await screen.shows('builder Heavy');
  assert.ok(screen.stdout.screen.includes('Final review'));
  assert.ok(screen.stdout.screen.includes('Closing fix'));
  assert.equal((await client.readThread(thread.id)).thread.crew?.tiered, true);
  screen.type('\u0003');
  await app.waitUntilExit();
});

// Claim: an ask a side question waits on is the one Tab and the digits answer, and a side question
// retried after later rows printed shows once below them and prints once more when it ends.
/** The app in a terminal that started inside `repository`, with a provider picked. */
function openApp(t: TestContext, client: ChatClient, repository: string) {
  const screen = terminal();
  const app = render(
    h(App, {
      client,
      settings: {
        ...defaultSettings(),
        selection: { family: 'anthropic', model: 'fixture-model', effort: 'default' },
      },
      settingsProblem: null,
      saveSettings: (next) => next,
      animation: 'off',
      env: { NO_COLOR: '1', PATH: process.env.PATH, INIT_CWD: repository },
    }),
    {
      stdin: screen.stdin as never,
      stdout: screen.stdout as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  t.after(() => app.unmount());
  return screen;
}

test('a digit never answers a request that took the place of the one Tab moved to', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, [
    [
      { kind: 'permission', requestId: 'edit-1', question: 'Edit one.mjs?' },
      { kind: 'permission', requestId: 'edit-2', question: 'Edit two.mjs?' },
      { kind: 'text', itemId: 'done', chunks: ['Both answered.'] },
    ],
  ]);
  const client = await connectChat(home);
  t.after(() => client.transport.close());
  await client.send('RegisterProject', { path: repository });
  const screen = openApp(t, client, repository);
  await screen.shows('project shop');
  screen.type('Edit both');
  await screen.shows('│ Edit both');
  screen.type('\r');
  await screen.shows('Edit one.mjs?');
  screen.type('\t');
  await screen.shows('Press 1 or 2 to answer');
  // The desktop answers the first request while the terminal still has the focus on it.
  const [thread] = (await client.listThreads()).threads;
  const { activeTurnId } = (await client.readThread(thread.id)).thread;
  assert(activeTurnId);
  await client.resolvePermission(thread.id, activeTurnId, 'edit-1', 'allow-once');
  await screen.shows('Edit two.mjs?');
  await screen.shows('Press Tab to answer.');
  screen.type('1');
  await screen.shows('│ 1');
  screen.type('\t');
  await screen.shows('Press 1 or 2 to answer');
  screen.type('1');
  await screen.shows('Both answered.');
});

test('Changes acts only on the list on screen, never on one from the thread open before', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, [
    [{ kind: 'text', itemId: 'done', chunks: ['In the second thread.'] }],
  ]);
  const real = await connectChat(home);
  t.after(() => real.transport.close());
  await real.run('RegisterProject', { path: repository });
  const [project] = await real.listProjects();
  const first = await real.createThread(project.id, 'First thread');
  const listed = {
    ...(await real.readChanges(first.id)),
    files: [
      { path: 'first-thread.mjs', status: 'modified', additions: 1, deletions: 0, hunks: [] },
    ],
  } as unknown as Awaited<ReturnType<ChatClient['readChanges']>>;
  // The first thread's list answers when the test says so, and the second one's never does.
  const answers: (() => void)[] = [];
  const acted: unknown[] = [];
  const client: ChatClient = {
    ...real,
    readChanges: (taskId) =>
      new Promise((resolve) => {
        if (taskId === first.id) answers.push(() => resolve(listed));
      }),
    discard: async (taskId, path) => {
      acted.push([taskId, path]);
      return { outcome: 'applied' };
    },
    accept: async (taskId, _branch, _message, listing) => {
      acted.push([taskId, listing]);
      return { outcome: 'applied' };
    },
  };
  const screen = openApp(t, client, repository);
  await screen.shows('project shop');
  // The space ends a command name, so Enter runs it and completes nothing.
  const submit = async (text: string) => {
    screen.type(text);
    await screen.shows(`│ ${text.trim()}`);
    screen.type('\r');
    await screen.hides(`│ ${text.trim()}`);
  };
  const leaveChanges = async () => {
    screen.type('\u001b');
    await screen.hides('first-thread.mjs');
  };
  screen.type('\u0014');
  await screen.shows('First thread');
  screen.type('\r');
  await screen.hides('First thread');
  await submit('/changes ');
  answers.shift()?.();
  await screen.shows('first-thread.mjs');
  screen.type('d');
  await screen.shows('Put first-thread.mjs back');
  screen.type('y');
  await screen.shows('Discarded first-thread.mjs.');
  screen.type('a');
  await screen.shows('New branch');
  screen.type('\r');
  await screen.shows('Accepted on ');
  await leaveChanges();
  await submit('/changes ');
  await screen.shows('first-thread.mjs');
  await leaveChanges();
  await submit('/new ');
  await submit('Second thread');
  await screen.shows('In the second thread.');
  await submit('/changes ');
  await screen.shows('Reading changes.');
  // The reads after the discard, the accept and the second visit all answer now.
  assert.equal(answers.length, 3);
  for (const answer of answers) answer();
  // Each key is read before the next one. Escape leaves the view only when nothing asked first.
  for (const key of ['a', 'd', '\u001b']) {
    await new Promise(setImmediate);
    screen.type(key);
  }
  await screen.hides('Reading changes.');
  await screen.shows('In the second thread.');
  assert.doesNotMatch(screen.stdout.screen, /first-thread\.mjs|New branch/);
  assert.deepEqual(acted, [
    [first.id, 'first-thread.mjs'],
    [first.id, listed.listing],
  ]);
});

test('a message that was not sent leaves the thread and a gap in the stream reads it again', {
  timeout: 60_000,
}, async (t) => {
  const { home, repository } = await startScriptedController(t, [
    [{ kind: 'text', itemId: 'done', chunks: ['Read after the gap.'] }],
  ]);
  const real = await connectChat(home);
  t.after(() => real.transport.close());
  await real.run('RegisterProject', { path: repository });
  const [project] = await real.listProjects();
  const task = await real.createThread(project.id, 'Gap thread');
  // This connection delivers no event, as if the controller had dropped them all.
  let resync = () => {};
  const client: ChatClient = {
    ...real,
    sendMessage: async () => {
      throw new Error('The controller refused this message.');
    },
    // The socket client is a class, so its methods come through the prototype.
    transport: Object.assign(Object.create(real.transport) as ChatClient['transport'], {
      subscribe: async (_after, _onEvent, _snapshot, options) => {
        resync = options?.onResync ?? resync;
        return () => {};
      },
    } satisfies Partial<ChatClient['transport']>),
  };
  const screen = openApp(t, client, repository);
  await screen.shows('project shop');
  screen.type('\u0014');
  await screen.shows('Gap thread');
  screen.type('\r');
  await screen.hides('Gap thread');
  await screen.shows('A fixture-model');
  screen.type('Lost message');
  await screen.shows('│ Lost message');
  screen.type('\r');
  await screen.shows('The controller refused this message.');
  await screen.hides('› Lost message');

  const read = await real.readThread(task.id);
  const ended = Promise.withResolvers<void>();
  t.after(
    await real.transport.subscribe(read.cursor, (event) => {
      if (event.type === 'agent.event' && event.payload.type === 'turn.completed') ended.resolve();
    }),
  );
  await real.sendMessage({
    taskId: task.id,
    text: 'Sent elsewhere',
    selection: { family: 'anthropic', model: 'fixture-model', effort: 'default' },
  });
  await ended.promise;
  assert.doesNotMatch(screen.stdout.screen, /Read after the gap/);
  resync();
  await screen.shows('Read after the gap.');
});

test('a side question can be answered and never prints a row twice', () => {
  const ask = {
    kind: 'permission' as const,
    id: 'permission:p1',
    requestId: 'p1',
    callId: null,
    question: 'Read package.json?',
    detail: null,
    options: [{ id: 'once', label: 'Allow once', kind: 'allow-once' as const }],
    choice: null,
  };
  const attempt = (id: string, patch: Partial<TurnView>): TurnView => ({
    ...blankTurn(id),
    ended: true,
    status: 'done',
    ...patch,
  });
  const side = (...attempts: TurnView[]): ThreadItem => ({
    kind: 'side',
    key: 'side:msg_q',
    question: 'Where is net used?',
    attempts,
  });
  const failed = attempt('trn_s1', { status: 'failed' });
  const later: ThreadItem = {
    kind: 'system',
    key: 'sys_1',
    at: '2026-12-05T00:00:00.000Z',
    text: 'Next.',
  };
  const waiting = attempt('trn_s2', { ended: false, status: 'waiting-permission', blocks: [ask] });
  assert.deepEqual(openRequest([side(failed, waiting), later]), { turnId: 'trn_s2', block: ask });

  const printed = new Set<string>();
  const print = (items: ThreadItem[]) => {
    const rows = splitRows(items, (key) => printed.has(key));
    for (const row of rows.print) printed.add(row.key);
    return { print: rows.print.map((row) => row.key), live: rows.live.map((item) => item.key) };
  };
  assert.deepEqual(print([side(failed), later]), {
    print: ['side:msg_q:trn_s1', 'sys_1'],
    live: [],
  });
  assert.deepEqual(print([side(failed, waiting), later]), { print: [], live: ['side:msg_q'] });
  const answered = attempt('trn_s2', {});
  assert.deepEqual(print([side(failed, answered), later]), {
    print: ['side:msg_q:trn_s2'],
    live: [],
  });
});
