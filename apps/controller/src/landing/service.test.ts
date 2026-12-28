import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LANDING_POLICY } from '@crewkite/contracts';
import { git, landingWorld, SUM, writes } from './landing-test-support.ts';

const timeout = 60_000;
const CHANGE = [writes({ 'src/total.mjs': SUM })];

test('merge: the commit that was reviewed and checked is the one GitHub merges, and no person is asked', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const before = w.main();
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.deepEqual(
    w.writes().map(({ method, path }) => `${method} ${path}`),
    ['POST /repos/crew-kite/demo-shop/pulls', 'PUT /repos/crew-kite/demo-shop/pulls/7/merge'],
  );
  assert.equal(w.writes()[1].input?.sha, landing.commit);
  assert.equal(git(w.bare, 'rev-parse', `refs/heads/${landing.branch}`), landing.commit);
  assert.equal(landing.mergeCommit, w.main());
  assert.equal(git(w.bare, 'rev-parse', `${w.main()}^`), before);
  assert.equal(git(w.bare, 'show', 'main:src/total.mjs'), SUM.trim());
  // The checkout the person works in is where it was.
  assert.equal(git(w.root, 'rev-parse', 'HEAD'), before);
  assert.equal(git(w.root, 'status', '--porcelain'), '');
  const [pull] = w.hub().pulls;
  assert.match(pull.body, /^No person read this change before it was opened\./);
  assert.match(
    pull.body,
    /Checks passed on this commit before the push, in a sandbox: node verify\.mjs/,
  );
  assert.match(landing.branch ?? '', /^feat\/sum-the-order-total-[0-9a-z]{6}$/);
  assert.equal(landing.repairs, 0);
  assert.deepEqual(w.notices, [
    {
      kind: 'landed',
      line: `Merged pull request #7 into main at ${landing.mergeCommit?.slice(0, 7)}. No person reviewed it.`,
    },
  ]);
});

test('a project with no saved rules lands nothing', { timeout }, async (t) => {
  assert.equal(DEFAULT_LANDING_POLICY.level, 'off');
  const w = await landingWorld(t, { builder: CHANGE, policy: { level: 'off' } });
  const free = w.finished();
  w.send('Sum the order.');
  await free;
  assert.deepEqual(w.landings(), []);
  assert.deepEqual(w.calls(), []);
  const start = w.command('StartLanding', { taskId: w.taskId });
  assert.equal(start.reason, 'landing-off');
});

test('branch: the change lands on a local branch and nothing leaves the computer', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE, policy: { level: 'branch' } });
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(git(w.root, 'rev-parse', `refs/heads/${landing.branch}`), landing.commit);
  assert.deepEqual(w.calls(), []);
  assert.equal(git(w.bare, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main');
});

test('pull-request: the landing ends once the pull request is open', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE, policy: { level: 'pull-request' } });
  const before = w.main();
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.deepEqual(
    w.writes().map(({ method }) => method),
    ['POST'],
  );
  assert.equal(w.main(), before);
  assert.equal(landing.pr?.url, 'https://github.com/crew-kite/demo-shop/pull/7');
  assert.match(w.hub().pulls[0].body, /It waits here for a person to merge\./);
});

test('deploy: the named workflow runs on the merge commit once the base is green', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: CHANGE,
    policy: { level: 'deploy', workflow: 'release.yml' },
  });
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  const last = w.writes().at(-1);
  assert.equal(last?.path, '/repos/crew-kite/demo-shop/actions/workflows/release.yml/dispatches');
  assert.equal(last?.input?.ref, 'main');
  assert.equal(landing.run?.id, '9001');
  assert.match(landing.reason ?? w.notices[0].line, /ran release\.yml on main/);
});

test('a deploy that fails pauses the project, and the next change waits', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [...CHANGE, writes({ 'src/tax.mjs': 'export const TAX = 20;\n' })],
    policy: { level: 'deploy', workflow: 'release.yml' },
  });
  w.hub({ run: { status: 'completed', conclusion: 'failure' } });
  const landing = await w.work();
  assert.equal(landing.state, 'held');
  assert.match(
    landing.reason ?? '',
    /^release\.yml ended with failure\. Landing is paused in this project\. Undo opens a pull request/,
  );
  const read = w.command('ReadLanding', { projectId: w.project.id });
  assert(read.data?.kind === 'landing');
  assert.equal(read.data.paused?.by, 'landing');
  const free = w.finished();
  w.send('Add the tax.');
  await free;
  assert.equal(w.landings().length, 1);
  assert.equal(w.command('StartLanding', { taskId: w.taskId }).reason, 'landing-paused');
  assert.equal(w.command('ResumeLanding', { projectId: w.project.id }).outcome, 'applied');
});

test('a check that turns red on the base after the merge pauses the project, and Undo only opens a pull request', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const before = git(w.bare, 'rev-parse', 'main^{tree}');
  const parked = w.parkAt('after');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const merged = w.main();
  w.hub({ checks: { ...w.hub().checks, [merged]: [{ name: 'smoke', conclusion: 'failure' }] } });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'held');
  assert.match(landing.reason ?? '', /^smoke failed on main after the merge at [0-9a-f]{7}\./);
  assert.equal(w.main(), merged);

  const undo = await w.undo({ landingId: landing.id, confirm: 'explicit' });
  assert.equal(undo.outcome, 'applied', undo.next);
  assert.equal(w.main(), merged, 'nothing merged');
  const pull = w.hub().pulls[1];
  assert.equal(pull.state, 'open');
  assert.equal(pull.title, 'revert: Sum the order total');
  assert.equal(git(w.bare, 'rev-parse', `${pull.branch}^{tree}`), before);
  assert.equal(git(w.bare, 'rev-parse', `${pull.branch}^`), merged);
  assert.equal(
    (await w.undo({ landingId: landing.id, confirm: 'explicit' })).reason,
    'landing-undone',
  );
});

test('Undo leaves in what reached the base right before the merge', { timeout }, async (t) => {
  const w = await landingWorld(t, { builder: CHANGE });
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const race = w.pushToMain({ 'src/other.mjs': 'export const other = 1;\n' });
  git(w.bare, 'update-ref', 'refs/heads/main', `${race}^`);
  w.hub({ race });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(git(w.bare, 'rev-parse', `${landing.mergeCommit}^`), race);
  const undo = await w.undo({ landingId: landing.id, confirm: 'explicit' });
  assert.equal(undo.outcome, 'applied', undo.next);
  assert.equal(
    git(w.bare, 'rev-parse', `${w.hub().pulls[1].branch}^{tree}`),
    git(w.bare, 'rev-parse', `${race}^{tree}`),
  );
});

test('the next change of a thread that merged starts from the merge, on a branch of its own', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, {
    builder: [...CHANGE, writes({ 'src/tax.mjs': 'export const TAX = 20;\n' })],
  });
  const first = await w.work();
  assert.equal(first.state, 'landed', first.reason ?? '');
  const second = await w.work('Add the tax.');
  assert.equal(second.state, 'landed', second.reason ?? '');
  assert.notEqual(second.branch, first.branch);
  assert.equal(second.pr?.number, 8);
  assert.equal(git(w.bare, 'rev-parse', `${second.commit}^`), first.mergeCommit);
  assert.equal(
    git(w.bare, 'diff', '--name-only', `${first.mergeCommit}`, `${second.mergeCommit}`),
    'src/tax.mjs',
  );
});
