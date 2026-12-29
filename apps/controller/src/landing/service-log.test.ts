import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type TestContext, test } from 'node:test';
import {
  DEFAULT_LANDING_POLICY,
  type LandingEvent,
  type OrganizationRead,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { CLEAN, landingWorld, SUM, writes } from './landing-test-support.ts';

// Claims: every line of the record reaches the log an organization named, in order and at least
// once, whatever the network does in between, and a merge waits for it where the rules say so.

const timeout = 60_000;
type Entry = {
  computer: string;
  account: string;
  project: { id: string; name: string };
  landing: { id: string; title: string };
  line: LandingEvent & { hash: string; previous: string | null };
};
const rules = (log?: { url: string; required: boolean }): OrganizationRead => ({
  rules: { version: 1, organization: 'Acme Security', landing: {}, ...(log ? { log } : {}) },
  digest: 'd'.repeat(64),
  problem: null,
});
const LOG = { url: 'https://logs.acme.example/in', required: false };

/** A world whose organization keeps a log that answers as the test says. */
async function logged(t: TestContext, first: OrganizationRead | null, minutes = 60) {
  const now = { rules: first, answer: 200 as number | null | 'never' };
  const posts: { url: string; init: RequestInit; entries: Entry[] }[] = [];
  /** What the log took, in the order it arrived. */
  const kept: Entry[] = [];
  const w = await landingWorld(t, {
    builder: [
      writes({ 'src/total.mjs': SUM }),
      writes({ 'src/note.mjs': 'export const note = 1;\n' }),
    ],
    reviewer: [CLEAN, CLEAN],
    policy: { limits: { ...DEFAULT_LANDING_POLICY.limits, minutes } },
    organization: () => now.rules,
    log: async (url, init) => {
      const entries = JSON.parse(String(init?.body)) as Entry[];
      posts.push({ url: String(url), init: init as RequestInit, entries });
      if (now.answer === null) throw new TypeError('fetch failed');
      if (now.answer === 'never') {
        await once(init?.signal as AbortSignal, 'abort');
        throw new DOMException('Aborted', 'AbortError');
      }
      if (now.answer < 300) kept.push(...entries);
      return new Response('', { status: now.answer });
    },
  });
  /** The record of the project, as the database holds it. */
  const record = () => w.landing().records.after(0, 1000);
  const settled = () => w.until(() => kept.length >= record().length);
  const waits = () => {
    const { data } = w.command('ReadLanding', { projectId: w.project.id });
    assert(data?.kind === 'landing');
    return data.logWaits;
  };
  return { w, now, posts, kept, record, settled, waits };
}

test('each line of the record goes out once, in order, and can be checked', {
  timeout,
}, async (t) => {
  const { w, posts, kept, record, settled, waits } = await logged(t, rules(LOG));
  const landing = await w.work();
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  await settled();
  assert.deepEqual(
    kept.map(({ line }) => line),
    record().map(({ line }) => line),
  );
  let previous: string | null = null;
  for (const { landing: of, line } of kept) {
    const { hash, ...rest } = line;
    assert.equal(line.previous, previous);
    assert.equal(hash, hashCanonical({ landingId: of.id, ...rest }));
    previous = hash;
  }
  const [post] = posts;
  assert.deepEqual([post?.url, post?.init.method, post?.init.redirect], [LOG.url, 'POST', 'error']);
  const [first] = kept;
  assert.deepEqual(first?.project, { id: w.project.id, name: 'demo-shop' });
  assert.deepEqual(first?.landing, { id: landing.id, title: 'Sum the order total' });
  assert.ok(first?.computer && first.account);
  assert.deepEqual([waits(), w.retries], [null, []]);
});

test('lines wait while the log is away, after a restart too', { timeout }, async (t) => {
  const { w, now, posts, kept, record, settled, waits } = await logged(t, rules(LOG));
  now.answer = null;
  assert.equal((await w.work()).state, 'landed', 'the log does not hold a merge by itself');
  await w.until(() => waits() !== null);
  assert.match(
    waits() ?? '',
    /^\d+ lines of the record did not reach logs\.acme\.example yet\. It did not answer\. CrewKite goes on trying\.$/,
  );
  assert.deepEqual(kept, []);
  now.answer = 503;
  await w.landing().sendRecord();
  assert.match(waits() ?? '', /It answered 503\./);
  // Each try waits longer than the one before, up to a quarter of an hour.
  const pauses = w.retries.map(({ milliseconds }) => milliseconds);
  assert.deepEqual(
    pauses,
    pauses.map((_, index) => Math.min(30_000 * 2 ** index, 900_000)),
  );
  // A post on its way when CrewKite closes leaves no timer behind.
  now.answer = 'never';
  const open = w.landing().sendRecord();
  const before = posts.length;
  await w.until(() => posts.length > before);
  now.answer = 200;
  await w.restart();
  assert.equal(await open, 'CrewKite is closing.');
  assert.equal(w.retries.length, pauses.length);
  await settled();
  assert.deepEqual(
    kept.map(({ line }) => line),
    record().map(({ line }) => line),
  );
  assert.equal(waits(), null);
});

test('a merge waits until the record is there, where the rules ask for it', {
  timeout,
}, async (t) => {
  const { w, now, kept } = await logged(t, rules({ ...LOG, required: true }));
  now.answer = 500;
  const end = w.ended();
  w.send('Sum the order.');
  await w.until(() => w.landings()[0]?.step === 'checks' && w.retries.length > 3);
  const merges = () => w.writes().filter(({ method }) => method === 'PUT').length;
  assert.equal(merges(), 0);
  now.answer = 200;
  const landing = await end;
  assert.equal(landing.state, 'landed', landing.reason ?? '');
  assert.equal(merges(), 1);
  assert.ok(kept.some(({ line }) => /^Opened pull request/.test(line.text)));
});

test('a merge the log never hears of is held when its time is up, with the reason', {
  timeout,
}, async (t) => {
  const { w, now } = await logged(t, rules({ ...LOG, required: true }), 5);
  now.answer = 500;
  const landing = await w.work();
  assert.equal(landing.state, 'held');
  assert.equal(
    landing.reason,
    'It took longer than 5 minutes. The record has to be at logs.acme.example before a merge. It answered 500.',
  );
});

test('the log gets what was written since the organization asked for it, and no more after', {
  timeout,
}, async (t) => {
  const { w, now, kept, record } = await logged(t, null);
  await w.work();
  const mine = record().length;
  now.rules = rules(LOG);
  await w.work('Add a note.');
  await w.until(() => kept.length === record().length - mine);
  assert.equal(kept[0]?.line.hash, record()[mine]?.line.hash);
  const says = (text: string) =>
    w.store.transaction(() => {
      const [landing] = w.landings();
      assert(landing);
      w.landing().records.put(landing, text);
    });
  const sent = () => w.store.landingLogAt() === record().at(-1)?.sequence;
  await w.until(sent);
  // Rules that do not check out for a while send nothing and lose nothing.
  now.rules = { rules: null, digest: null, problem: 'They do not check out.' };
  says('Written in between.');
  await w.landing().sendRecord();
  assert.equal(sent(), false);
  now.rules = rules(LOG);
  await w.landing().sendRecord();
  assert.equal(kept.at(-1)?.line.text, 'Written in between.');
  // Once the organization names no log, the record is the person's alone again.
  now.rules = rules();
  says('Mine alone.');
  assert.equal(w.store.landingLogAt(), null);
  now.rules = rules(LOG);
  says('The next one for the log.');
  await w.landing().sendRecord();
  assert.deepEqual(
    kept.slice(-2).map(({ line }) => line.text),
    ['Written in between.', 'The next one for the log.'],
  );
});
