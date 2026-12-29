import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store } from '../store/index.ts';
import { assertSchemaCompatibility } from '../store/schema-compatibility.ts';
import { LandingRecords } from './records.ts';

// The parsers of an earlier release are not here. So each home below holds records as that release
// wrote them, and the tests check what keeps two releases apart: the newer one reads the older
// one's records and keeps them, the older one refuses the home the newer one opened, and the copy
// from before the upgrade opens in the older one.

const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
const at = '2026-10-15T17:00:00.000Z';
const PROJECT = 'prj_01M50838M00000000000000000';
const TASK = 'tsk_01M50838M00000000000000001';
const LANDING = 'lnd_01M50838M00000000000000012';
const repository = { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' };

const RULES_1_2 = {
  ...{ level: 'merge', remote: 'origin', base: 'main', repository, allow: [], hold: [] },
  ...{ checks: ['node verify.mjs'], sites: [], reviewer: 'other-family', tests: 'hold' },
  ...{ dependencies: 'hold', scheduled: false, workflow: null },
  limits: { repairs: 2, minutes: 60, perDay: 5, files: 40, lines: 1000, usageLeft: 20 },
};
const LANDING_1_2 = {
  ...{ id: LANDING, taskId: TASK, projectId: PROJECT, title: 'Sum the order total' },
  ...{ policyDigest: 'a'.repeat(64), startedBy: 'thread', state: 'landed', step: 'after' },
  ...{ startedAt: at, updatedAt: at, until: at, repairs: 0, fixes: 0, updates: 0 },
  ...{ branch: 'feat/sum', onto: 'b'.repeat(40), commit: 'c'.repeat(40) },
  pr: { repo: repository, number: 7, url: 'https://github.com/crew-kite/demo-shop/pull/7' },
  ...{ mergeCommit: 'd'.repeat(40), run: null, reason: null, ending: null, findings: [] },
  undo: null,
};
const AWAY_1_2 = {
  ...{ since: at, until: '2026-10-15T21:00:00.000Z', ended: null, events: [], moreEvents: 0 },
  ...{ refused: [], moreRefused: 0, restarts: 0, carried: [], sandbox: { sites: [] } },
};

const RULES_1_3 = {
  ...{ ...RULES_1_2, dependencies: 'known' },
  hooks: { push: null, merge: { path: '/opt/hooks/freeze', sha256: 'f'.repeat(64) }, deploy: null },
  scanner: { path: '/opt/hooks/scan', sha256: '9'.repeat(64) },
};
const LANDING_1_3 = {
  ...{ ...LANDING_1_2, startedBy: 'pass', line: { since: at, turn: at }, streak: null },
  back: {
    ...{ why: 'verify failed on main.', onto: 'd'.repeat(40), commit: 'e'.repeat(40) },
    ...{ pr: null, mergeCommit: null, run: null },
  },
  ...{ files: ['src/sum.mjs'], behind: null },
  scan: { commit: 'c'.repeat(40), tree: '8'.repeat(40), result: 'passed' },
};
const AWAY_1_3 = { ...AWAY_1_2, nightPass: ['Demo shop'] };

/** What each release before this one saved, and the last database step it had. */
const RELEASES = [
  { release: '1.2.0', schema: 42, rules: RULES_1_2, landing: LANDING_1_2, away: AWAY_1_2 },
  { release: '1.3.0', schema: 43, rules: RULES_1_3, landing: LANDING_1_3, away: AWAY_1_3 },
];

/** Every row of the tables these records live in. */
const rows = ({ db }: Store) =>
  ['landing_policies', 'landings', 'landing_events', 'receipts'].map((table) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
  );

function home(t: TestContext, { schema, rules, landing, away }: (typeof RELEASES)[number]) {
  const directory = mkdtempSync(join(tmpdir(), 'ck-landing-upgrade-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const previous = join(directory, 'migrations');
  mkdirSync(previous);
  for (const file of readdirSync(migrations))
    if (Number(file.slice(0, 3)) <= schema)
      copyFileSync(join(migrations, file), join(previous, file));
  mkdirSync(join(directory, 'home'));
  const database = join(directory, 'home', 'state.sqlite');
  const store = new Store(database);
  store.applyMigrations(previous);
  store.transaction(() => store.put('project', PROJECT, 1, { id: PROJECT, name: 'Demo shop' }));
  const insert = (table: string, ...values: (string | null)[]) =>
    store.db
      .prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(', ')})`)
      .run(...values);
  insert('landing_policies', PROJECT, JSON.stringify(rules), at);
  const body = JSON.stringify({ ...landing, policy: rules });
  insert('landings', LANDING, TASK, PROJECT, 'landed', at, body, at);
  const event = { at, state: 'landed', text: 'Merged as ddddddd.' };
  insert('landing_events', null, LANDING, JSON.stringify(event));
  const work = { running: 0, asking: 0, next: null };
  const read = { outcome: 'applied', data: { kind: 'away', active: false, record: away, work } };
  insert('receipts', 'away', 'e'.repeat(64), 'local-owner', JSON.stringify(read));
  const before = rows(store);
  store.close();
  return { directory, database, previous, before };
}

for (const saved of RELEASES)
  test(`a ${saved.release} home keeps its landing records, that release refuses it afterwards, and the copy goes back`, (t) => {
    const { directory, database, previous, before } = home(t, saved);
    const later = '2026-10-15T23:00:00.000Z';
    let store = new Store(database);
    store.applyMigrations(migrations);
    assert.deepEqual(rows(store), before);
    const records = new LandingRecords(store);
    const { policy } = records.policy(PROJECT);
    // The rules from before the scanner let changes merge. Without one they reach a pull request.
    const level = 'scanner' in saved.rules ? 'merge' : 'pull-request';
    assert.partialDeepStrictEqual(policy, { ...saved.rules, level });
    assert.partialDeepStrictEqual(records.get(LANDING), { ...saved.landing, policy: saved.rules });
    assert.equal(records.events(LANDING).length, 1);
    const away = store.away();
    assert.ok(away);
    assert.partialDeepStrictEqual(away, saved.away);
    // The rules and the time away are saved again, now with what only this release knows.
    store.transaction(() => {
      records.putPolicy(PROJECT, policy, later);
      store.setAway({ ...away, until: later });
    });
    assert.notDeepEqual(rows(store), before);
    store.close();

    const folder = join(directory, 'home');
    const bytes = () =>
      readdirSync(folder)
        .sort()
        .map((name) => [name, statSync(join(folder, name)).mode, readFileSync(join(folder, name))]);
    const untouched = bytes();
    assert.throws(
      () => assertSchemaCompatibility(database, previous),
      /^Error: The database needs a newer controller\.$/,
    );
    assert.deepEqual(bytes(), untouched);

    store = new Store(database);
    store.applyMigrations(migrations);
    assert.deepEqual(new LandingRecords(store).policy(PROJECT), { policy, updatedAt: later });
    assert.equal(store.away()?.until, later);
    store.close();

    const copies = readdirSync(folder).filter((name) => name.includes('.before-v'));
    assert.deepEqual(copies, [`state.sqlite.before-v${saved.schema}.sqlite`]);
    const back = join(directory, 'back.sqlite');
    copyFileSync(join(folder, copies[0] ?? ''), back);
    assertSchemaCompatibility(back, previous);
    store = new Store(back);
    store.applyMigrations(previous);
    assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, saved.schema);
    assert.deepEqual(rows(store), before);
    store.close();
  });
