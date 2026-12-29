import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { DEFAULT_LANDING_POLICY, type LandingPolicy, landingLoosens } from '@crewkite/contracts';
import { awayFor } from '../chat/service-test-support.ts';
import { git, landingWorld, SUM, writes } from './landing-test-support.ts';
import { policyDigest } from './records.ts';

// The project's own scanner (Proposed ADR 0108). It reads the exact files of a change before the
// push, and only a pass on the commit that merges lets it merge.

const timeout = 60_000;
const skip = process.platform === 'win32' && 'A scanner is a program with a POSIX path.';
const KEY = 'AKIA-example-key';

/**
 * A world whose scanner stops on `KEY`, prints it as real ones do, and notes what it was asked and
 * what the folder held.
 */
async function scanned(
  t: TestContext,
  builder: Parameters<typeof landingWorld>[1]['builder'],
  options: Partial<Parameters<typeof landingWorld>[1]> = {},
) {
  const w = await landingWorld(t, { builder, ...options });
  const folder = join(w.directory, 'mine');
  mkdirSync(folder);
  const file = join(folder, 'scan-change');
  writeFileSync(
    file,
    `#!${realpathSync(process.execPath)}
const { appendFileSync, readdirSync, readFileSync } = require('node:fs');
const asked = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const files = Object.fromEntries(readdirSync(asked.folder + '/src').map((name) => [name, readFileSync(asked.folder + '/src/' + name, 'utf8')]));
appendFileSync(process.argv[1] + '.asked', JSON.stringify({ ...asked, held: files }) + '\\n');
if (Object.values(files).some((text) => text.includes('${KEY}'))) {
  console.error('Found ${KEY}');
  process.exit(3);
}
`,
    { mode: 0o700 },
  );
  const scanner = { path: file, sha256: null };
  const saved = w.save({ ...w.policy, scanner });
  assert.equal(saved.outcome, 'applied', saved.next);
  const asked = () =>
    existsSync(`${file}.asked`)
      ? readFileSync(`${file}.asked`, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  const facts = (id: string) =>
    w
      .landing()
      .records.events(id)
      .flatMap((event) => event.facts ?? [])
      .filter(({ name }) => name === 'scanner')
      .map(({ value }) => value);
  return { w, asked, facts, file };
}

test('the scanner reads the exact files of the commit once, before the push', {
  timeout,
  skip,
}, async (t) => {
  const { w, asked, facts, file } = await scanned(t, [writes({ 'src/total.mjs': SUM })]);
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  const [question, ...more] = asked();
  assert.deepEqual(more, []);
  assert.deepEqual(question.held, { 'total.mjs': SUM });
  assert.deepEqual(
    [question.gate, question.commit, question.onto, question.files, question.takesBack],
    ['scan', landing.commit, landing.onto, ['src/total.mjs'], false],
  );
  assert.equal(existsSync(question.folder), false);
  const tree = git(w.bare, 'rev-parse', `${landing.commit}^{tree}`);
  assert.deepEqual(landing.scan, { commit: landing.commit, tree, result: 'passed' });
  // What merged is the tree the scanner read.
  assert.equal(git(w.bare, 'rev-parse', 'main^{tree}'), tree);
  assert.match(facts(landing.id).join(), new RegExp(`^Passed on the files of tree ${tree}\\. `));
  assert.ok(facts(landing.id).join().includes(file));
  const lines = w.events(landing.id);
  assert.ok(
    lines.findIndex((line) => line.startsWith('The scanner passed on')) <
      lines.findIndex((line) => line.startsWith('Pushed ')),
  );
  assert.match(String(w.hub().pulls[0]?.body), /^- Scanner: passed on the files of this commit$/m);
});

test('a change the scanner does not pass waits alone, and what it printed is not kept', {
  timeout,
  skip,
}, async (t) => {
  const { w } = await scanned(t, [
    writes({ 'src/total.mjs': SUM, 'src/key.mjs': `export const key = '${KEY}';\n` }),
    writes({ 'src/total.mjs': SUM }),
  ]);
  const landing = await w.work();
  assert.equal(landing.state, 'held');
  assert.match(
    landing.reason ?? '',
    /^The scanner did not pass this change\. Its exit status was 3/,
  );
  assert.equal(landing.scan?.result, 'failed');
  assert.deepEqual(w.writes(), []);
  assert.equal(git(w.bare, 'branch', '--list', landing.branch as string), '');
  assert.equal(
    w.store.db.prepare("SELECT 1 FROM landings WHERE body LIKE '%' || ? || '%'").get(KEY),
    undefined,
  );
  assert.ok(!JSON.stringify(w.landing().records.events(landing.id)).includes(KEY));
  // The project goes on, and so does the next change.
  const other = w.beside('Sum the order again');
  other.send('Sum the order.');
  assert.equal((await other.ended()).state, 'landed');
});

test('a scanner that is gone or changed gives no answer, and no answer holds the change', {
  timeout,
  skip,
}, async (t) => {
  for (const spoil of [
    (file: string) => rmSync(file),
    (file: string) => writeFileSync(file, '#!/bin/sh\nexit 0\n'),
    (file: string) => writeFileSync(file, 'no program'),
  ]) {
    const { w, file } = await scanned(t, [writes({ 'src/total.mjs': SUM })]);
    spoil(file);
    const landing = await w.work();
    assert.equal(landing.state, 'held');
    assert.match(landing.reason ?? '', /^The scanner is not the file you saved these rules with\./);
    assert.equal(landing.scan?.result, 'not-run');
    assert.deepEqual(w.writes(), []);
  }
});

test('a change that moves on to a new base is read again', { timeout, skip }, async (t) => {
  const { w, asked } = await scanned(t, [writes({ 'src/total.mjs': SUM })]);
  const parked = w.parkAt('checks');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const first = w.landings()[0]?.scan;
  w.pushToMain({ 'src/other.mjs': 'export const OTHER = 1;\n' });
  w.release();
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.deepEqual(
    asked().map(({ commit }) => commit),
    [first?.commit, landing.commit],
  );
  assert.deepEqual(Object.keys(asked()[1].held), ['other.mjs', 'total.mjs']);
  assert.equal(landing.scan?.commit, landing.commit);
  assert.equal(landing.scan?.tree, git(w.bare, 'rev-parse', 'main^{tree}'));
});

test('without a scanner a change waits for the person at its pull request', {
  timeout,
}, async (t) => {
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })] });
  const none = { ...w.policy, scanner: null };
  const refused = w.save(none);
  assert.equal(refused.reason, 'landing-fixed-rules');
  assert.match(refused.next ?? '', /only where a scanner reads each one first/);
  // Rules from before the scanner, which let changes merge.
  const { policy } = w.landing().records.policy(w.project.id);
  const { scanner: _, ...old } = policy;
  w.store.db
    .prepare('UPDATE landing_policies SET body=? WHERE project_id=?')
    .run(JSON.stringify(old), w.project.id);
  assert.equal(w.landing().records.policy(w.project.id).policy.level, 'pull-request');
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(landing.policy.level, 'pull-request');
  assert.deepEqual([landing.mergeCommit, landing.scan], [null, null]);
  const [pull] = w.hub().pulls;
  assert.equal(pull?.state, 'open');
  assert.match(String(pull?.body), /^- Scanner: none set up in this project$/m);
  assert.match(String(pull?.body), /^It waits here for a person to merge\.$/m);
});

test('the morning report says what the scanner came to, and a way back is read too', {
  timeout,
  skip,
}, async (t) => {
  const away = awayFor();
  // The base holds what the scanner stops on, and the change takes it out.
  const { w, asked } = await scanned(
    t,
    [writes({ 'src/total.mjs': SUM, 'src/key.mjs': 'export const key = null;\n' })],
    { away, files: { 'src/key.mjs': `export const key = '${KEY}';\n` } },
  );
  away.leave(10, { sites: [] });
  const rules = policyDigest(w.landing().records.policy(w.project.id).policy);
  const opened = w.command('OpenNightPass', {
    since: away.away.current()?.since,
    until: away.until(10),
    projects: [{ projectId: w.project.id, rules, loops: [], takeBack: true }],
    again: null,
  });
  assert.equal(opened.outcome, 'applied', opened.next);
  const parked = w.parkAt('after');
  const end = w.ended();
  w.send('Sum the order.');
  await parked;
  const merge = w.main();
  w.hub({
    checks: { ...w.hub().checks, [merge]: [{ name: 'smoke', conclusion: 'failure' }] },
  });
  w.release();
  const landing = await end;
  assert.deepEqual(
    asked().map(({ takesBack }) => takesBack),
    [false, true],
  );
  assert.equal(landing.back?.mergeCommit ?? null, null);
  assert.match(landing.reason ?? '', /The scanner did not pass this change/);
  assert.equal(w.main(), merge);
  const { changes } = w.landing().report(away.away.record());
  assert.match(changes[0]?.line ?? '', / Scanner: failed\.$/);
});

test('naming, changing or taking away the scanner asks for as much as a looser rule', () => {
  const one = { path: '/opt/scan', sha256: 'a'.repeat(64) };
  const rules = (scanner: LandingPolicy['scanner']): LandingPolicy => ({
    ...DEFAULT_LANDING_POLICY,
    level: 'pull-request',
    scanner,
  });
  assert.equal(landingLoosens(rules(one), rules({ ...one })), false);
  assert.equal(landingLoosens(rules(null), rules(one)), true);
  assert.equal(landingLoosens(rules(one), rules(null)), true);
  assert.equal(landingLoosens(rules(one), rules({ ...one, sha256: 'b'.repeat(64) })), true);
});
