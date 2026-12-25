import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import {
  DEFAULT_LANDING_POLICY,
  type Landing,
  type LandingRead,
  LandingReadSchema,
} from '@crewkite/contracts';
import { runCli } from '../main.ts';
import { startScriptedController } from '../scripted-controller.ts';
import { landingLog, landingText } from './landing.ts';

async function open(t: TestContext) {
  const { home, repository } = await startScriptedController(t, []);
  const run = async (...args: string[]) => {
    const seen = { out: '', err: '' };
    const code = await runCli([...args, '--home', home], {
      out: (text) => {
        seen.out += text;
      },
      err: (text) => {
        seen.err += text;
      },
    });
    return { code, ...seen };
  };
  const added = await run('project', 'add', repository);
  const project = /Project (prj_[0-9A-Z]{26})/.exec(added.out)?.[1] ?? '';
  assert.ok(project);
  const read = async () => {
    const { out } = await run('landing', 'show', project, '--json');
    const { kind: _kind, ...data } = JSON.parse(out).data;
    return LandingReadSchema.parse(data);
  };
  return { run, project, read };
}

test('landing is off until a level is set, and a terminal never sets one that merges', {
  timeout: 60_000,
}, async (t) => {
  const { run, project, read } = await open(t);
  const first = await run('landing', 'show', project);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /^Level\s+off: Off$/m);
  assert.deepEqual((await read()).policy, DEFAULT_LANDING_POLICY);

  for (const more of [[], ['--confirm']]) {
    const merge = await run('landing', 'set', project, '--level', 'merge', ...more);
    assert.deepEqual([merge.code, merge.out], [2, '']);
    assert.match(merge.err, /no person reading them, so this is done in the CrewKite window\./);
  }
  assert.equal((await read()).policy.level, 'off');

  const set = await run(
    ...['landing', 'set', project, '--level', 'pull-request', '--allow', 'src'],
    ...['--allow', 'docs/**', '--check', 'node --test', '--per-day', '2'],
  );
  assert.equal(set.code, 0, set.err);
  assert.match(set.out, /^Saved\.\nLevel\s+pull-request: Open a pull request$/m);
  // A second change keeps what the first one set.
  assert.equal((await run('landing', 'set', project, '--allow', 'none')).code, 0);
  assert.deepEqual((await read()).policy, {
    ...DEFAULT_LANDING_POLICY,
    level: 'pull-request',
    checks: ['node --test'],
    limits: { ...DEFAULT_LANDING_POLICY.limits, perDay: 2 },
  });
});

test('a rule that cannot be read is refused by name, and nothing is saved', {
  timeout: 60_000,
}, async (t) => {
  const { run, project, read } = await open(t);
  for (const [args, says] of [
    [['--level', 'yolo'], /--level is one of off, branch, pull-request, merge, deploy\./],
    [['--level', 'deploy'], /Name a workflow file/],
    [['--level', 'branch', '--files', '0'], /Files is a whole number from 1 to 500\./],
    [['--level', 'branch', '--allow', '../x'], /A path that may land is not a path inside/],
    [['--level', 'branch', '--check', 'a && b'], /A check is one command with plain words/],
    [[], /Name a rule to change\./],
  ] as const) {
    const { code, err } = await run('landing', 'set', project, ...args);
    assert.notEqual(code, 0, args.join(' '));
    assert.match(err, says);
  }
  assert.deepEqual((await read()).policy, DEFAULT_LANDING_POLICY);
  assert.match((await run('landing', 'start', project)).err, /That is not a thread ID/);
  assert.match((await run('landing', 'undo', 'lnd_x')).err, /starts with lnd_/);
});

test('a pause holds every project until it is resumed', { timeout: 60_000 }, async (t) => {
  const { run, project, read } = await open(t);
  assert.equal((await run('landing', 'set', project, '--level', 'branch')).code, 0);
  assert.equal((await run('landing', 'pause', 'all')).out, 'Landing is paused in every project.\n');
  assert.match((await run('landing', 'show', project)).out, /^Paused in every project\.\n/);
  // One project's Resume leaves the pause on all of them.
  await run('landing', 'resume', project);
  assert.equal((await read()).paused?.scope, 'all');
  await run('landing', 'resume', 'all');
  assert.equal((await read()).paused, null);
  assert.equal((await run('landing', 'log', project)).out, 'No landings.\n');
});

test('the list and the log say where a landing went and why it stopped', () => {
  const policy = {
    ...DEFAULT_LANDING_POLICY,
    level: 'merge' as const,
    repository: { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' },
  };
  const landing: Landing = {
    id: `lnd_${'0'.repeat(26)}`,
    taskId: `tsk_${'0'.repeat(26)}`,
    projectId: `prj_${'0'.repeat(26)}`,
    title: 'Sum the order',
    policy,
    policyDigest: 'a'.repeat(64),
    startedBy: 'thread',
    state: 'held',
    step: 'gate',
    startedAt: '2026-03-02T10:00:00.000Z',
    updatedAt: '2026-03-02T10:01:00.000Z',
    until: '2026-03-02T11:00:00.000Z',
    repairs: 0,
    updates: 0,
    branch: null,
    onto: null,
    commit: null,
    pr: null,
    mergeCommit: null,
    run: null,
    reason: 'verify.mjs: This file changes what the checks run.',
    ending: null,
    findings: [
      { rule: 'checks', path: 'verify.mjs', detail: 'This file changes what the checks run.' },
    ],
    undo: null,
  };
  const read: LandingRead = {
    projectId: landing.projectId,
    policy,
    updatedAt: landing.startedAt,
    paused: { scope: landing.projectId, at: landing.updatedAt, by: 'landing', reason: 'x broke.' },
    remoteMoved: 'origin names someone/else now.',
    repository: { host: 'github.com', owner: 'someone', name: 'else' },
    unconfirmed: 'Nothing lands here until you save these rules in the CrewKite window.',
    landings: [
      {
        landing,
        events: [{ at: landing.startedAt, state: 'checking', text: 'The thread finished.' }],
      },
    ],
  };
  const text = landingText(read);
  assert.match(
    text,
    /^origin names someone\/else now\.\nNothing lands here until you save these rules in the CrewKite window\.\nPaused in this project after a problem\. x broke\.\n/,
  );
  assert.match(text, /^Base\s+main on origin \(crew-kite\/demo-shop\)$/m);
  assert.match(text, /Held for you\s+Sum the order\s+.*verify\.mjs: This file changes/);
  const log = landingLog(read);
  assert.match(log, /The thread finished\.\n {2}- verify\.mjs: This file changes what/);
});
