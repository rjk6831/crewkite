import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LandingEvent, LandingRecordCheck } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { landingWorld, SUM, writes } from './landing-test-support.ts';
import { policyDigest } from './records.ts';

const timeout = 60_000;
type World = Awaited<ReturnType<typeof landingWorld>>;

/** One change that merged, and a way to check its project's record. */
async function merged(t: Parameters<typeof landingWorld>[0]) {
  const w = await landingWorld(t, { builder: [writes({ 'src/total.mjs': SUM })] });
  const landing = await w.work('Sum the order.');
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  return { w, landing };
}
const check = async (w: World): Promise<LandingRecordCheck> => {
  const { data } = await w.landing().checkRecord({ projectId: w.project.id });
  assert.equal(data?.kind, 'landing-record');
  return data as unknown as LandingRecordCheck;
};
const lines = (w: World) =>
  w.store.db
    .prepare('SELECT sequence,landing_id AS id,body FROM landing_events ORDER BY sequence')
    .all()
    .map(({ sequence, id, body }) => ({
      sequence: sequence as number,
      id: id as string,
      line: JSON.parse(body as string) as LandingEvent,
    }));
/** Writes a line the way another program with the database would. */
const forge = (w: World, sequence: number, line: LandingEvent) => {
  w.store.db.exec('DROP TRIGGER IF EXISTS landing_events_fixed');
  w.store.db
    .prepare('UPDATE landing_events SET body=? WHERE sequence=?')
    .run(JSON.stringify(line), sequence);
};

test('the record says who asked, which models wrote it, what ran and what let it merge', {
  timeout,
}, async (t) => {
  const { w, landing } = await merged(t);
  const facts = new Map(
    lines(w).flatMap(({ line }) =>
      (line.facts ?? []).map(({ name, value }) => [name, value] as const),
    ),
  );
  assert.equal(
    facts.get('request'),
    `1 message with the fingerprint ${hashCanonical(['Sum the order.'])}`,
  );
  assert.equal(facts.get('rules'), `merge, fingerprint ${policyDigest(landing.policy)}`);
  assert.equal(facts.get('yes'), 'You confirmed the rules in the CrewKite window');
  assert.equal(facts.get('base'), landing.onto);
  assert.equal(facts.get('models'), 'OpenAI openai-model as assistant, 1 turn');
  assert.match(
    facts.get('review') ?? '',
    /^Anthropic anthropic-model left nothing open in trn_[0-9A-Z]{26}$/,
  );
  assert.equal(facts.get('commit'), landing.commit);
  assert.equal(facts.get('checks'), 'node verify.mjs passed');
  assert.equal(facts.get('sandbox'), "They ran in CrewKite's sandbox, which reached no site");
  assert.equal(facts.get('pull-request'), landing.pr?.url);
  assert.equal(facts.get('merge'), landing.mergeCommit);

  const all = lines(w);
  const said = await check(w);
  assert.deepEqual(said, {
    kind: 'landing-record',
    projectId: w.project.id,
    lines: all.length,
    unsigned: 0,
    newest: all.at(-1)?.line.hash,
    broken: null,
    pulls: [{ landingId: landing.id, number: 7, url: landing.pr?.url, says: 'same' }],
  });
});

test('a line that was changed or taken out shows', { timeout }, async (t) => {
  const { w, landing } = await merged(t);
  const [, second, third] = lines(w);
  forge(w, second.sequence, { ...second.line, text: 'You read this change.' });
  assert.deepEqual((await check(w)).broken, {
    landingId: landing.id,
    title: landing.title,
    at: second.line.at,
  });
  forge(w, second.sequence, second.line);
  assert.equal((await check(w)).broken, null);
  // A line that no longer reads as one, and one without its fingerprint.
  forge(w, third.sequence, { text: 'x' } as LandingEvent);
  assert.equal((await check(w)).broken?.at, null);
  const { hash: _hash, ...bare } = third.line;
  forge(w, third.sequence, bare);
  assert.equal((await check(w)).broken?.at, third.line.at);
  forge(w, third.sequence, third.line);
  w.store.db.prepare('DELETE FROM landing_events WHERE sequence=?').run(second.sequence);
  const gone = await check(w);
  assert.equal(gone.broken?.at, third.line.at);
  assert.equal(gone.lines, 1);
  assert.deepEqual(gone.pulls, []);
});

test('a record written again from the start no longer fits its pull request', {
  timeout,
}, async (t) => {
  const { w } = await merged(t);
  let previous: string | null = null;
  for (const { sequence, id, line } of lines(w)) {
    const { hash: _hash, ...rest } = line;
    const next = { ...rest, text: rest.text.replace('No person', 'A person'), previous };
    // The start says someone else asked, so every line after it changes too.
    if (!previous) next.text = 'You read the change and started it.';
    previous = hashCanonical({ landingId: id, ...next });
    forge(w, sequence, { ...next, hash: previous });
  }
  const said = await check(w);
  assert.equal(said.broken, null);
  assert.deepEqual(
    said.pulls.map(({ number, says }) => [number, says]),
    [[7, 'other']],
  );
});

test('what GitHub does not say is said, and older lines count apart', { timeout }, async (t) => {
  const { w } = await merged(t);
  w.hub({ down: ['GET pulls/7'] });
  assert.deepEqual(
    (await check(w)).pulls.map(({ says }) => says),
    ['unread'],
  );
  w.hub({ down: [], pulls: w.hub().pulls.map((pull) => ({ ...pull, body: 'Mine.' })) });
  assert.deepEqual(
    (await check(w)).pulls.map(({ says }) => says),
    ['none'],
  );
  for (const { sequence, line } of lines(w)) {
    const { hash: _hash, previous: _previous, facts: _facts, ...old } = line;
    forge(w, sequence, old);
  }
  const old = await check(w);
  assert.deepEqual([old.lines, old.newest, old.broken], [0, null, null]);
  assert.equal(old.unsigned, lines(w).length);
});
