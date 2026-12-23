import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { assertMode } from '@crewkite/client/path-mode';
import { Controller } from '../commands/controller.ts';
import { Store } from './index.ts';
import { assertSchemaCompatibility } from './schema-compatibility.ts';

const migrations = resolve('apps/controller/migrations');
const newest = readdirSync(migrations).filter((file) => /^\d{3}-.*\.sql$/.test(file)).length;
const temp = (t: TestContext, prefix: string) => {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
// A migration folder that holds only the first `version` files.
const upTo = (t: TestContext, version: number) => {
  const directory = temp(t, `ck-mig-${version}-`);
  for (const file of readdirSync(migrations))
    if (Number(file.slice(0, 3)) <= version)
      copyFileSync(join(migrations, file), join(directory, file));
  return directory;
};
const upgrade = (database: string, version: number, t: TestContext) => {
  const store = new Store(database);
  store.applyMigrations(upTo(t, version));
  return store;
};
const addRow = (store: Store, id: string) =>
  store.db
    .prepare("INSERT INTO entities(id,kind,revision,body) VALUES (?, 'project', 0, '{}')")
    .run(id);
const backups = (directory: string) =>
  readdirSync(directory)
    .filter((name) => name.includes('.before-v'))
    .sort();
const contents = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      version: db.prepare('PRAGMA user_version').get()?.user_version,
      ids: db
        .prepare('SELECT id FROM entities ORDER BY id')
        .all()
        .map((row) => row.id),
    };
  } finally {
    db.close();
  }
};

test('a newer schema refuses before changing database bytes, modes or sidecars', (t) => {
  for (const journal of ['DELETE', 'WAL']) {
    const directory = temp(t, 'ck-newer-schema-');
    const database = join(directory, 'state.sqlite');
    const writer = new DatabaseSync(database);
    try {
      writer.exec(`PRAGMA journal_mode=${journal}; CREATE TABLE retained(value TEXT);`);
      writer.exec(
        `INSERT INTO retained VALUES ('later ledger'); PRAGMA user_version=${newest + 1};`,
      );
      if (journal === 'DELETE') writer.close();
      chmodSync(database, 0o640);
      const inventory = () =>
        readdirSync(directory)
          .sort()
          .map((name) => ({
            name,
            mode: statSync(join(directory, name)).mode,
            bytes: readFileSync(join(directory, name)),
          }));
      const before = inventory();
      for (const check of [
        () => assertSchemaCompatibility(database),
        () => new Store(database),
        () =>
          new Controller({
            home: directory,
            googleUsageClient: () => {
              throw new Error('Schema refusal must precede client resolution.');
            },
          }),
      ]) {
        assert.throws(check, /needs a newer controller/, journal);
        assert.deepEqual(inventory(), before, journal);
      }
    } finally {
      if (journal === 'WAL') writer.close();
    }
  }
});

test('schema preflight refuses malformed databases and uncertain recovery files without writes', (t) => {
  for (const kind of [
    'database',
    'orphan WAL',
    'partial WAL',
    'orphan journal',
    'rollback journal',
  ]) {
    const directory = temp(t, 'ck-schema-probe-');
    const database = join(directory, 'state.sqlite');
    if (kind === 'database') writeFileSync(database, 'incomplete database');
    else {
      if (kind === 'partial WAL' || kind === 'rollback journal') {
        const writer = new DatabaseSync(database);
        writer.exec('CREATE TABLE retained(value TEXT)');
        writer.close();
      }
      writeFileSync(
        `${database}${kind.includes('journal') ? '-journal' : '-wal'}`,
        'incomplete recovery file',
      );
    }
    const inventory = () =>
      readdirSync(directory)
        .sort()
        .map((name) => ({
          name,
          mode: statSync(join(directory, name)).mode,
          bytes: readFileSync(join(directory, name)),
        }));
    const before = inventory();
    assert.throws(
      () => assertSchemaCompatibility(database),
      /could not be checked without writes/,
      kind,
    );
    assert.deepEqual(inventory(), before, kind);
  }
});

test('a pending migration leaves a private copy at the old version, a fresh database leaves none, and only the newest two stay', (t) => {
  const directory = temp(t, 'ck-backup-');
  const database = join(directory, 'state.sqlite');
  const steps = [
    { to: 5, expect: [] as string[] },
    { to: 10, expect: ['state.sqlite.before-v5.sqlite'] },
    { to: 15, expect: ['state.sqlite.before-v10.sqlite', 'state.sqlite.before-v5.sqlite'] },
    { to: 19, expect: ['state.sqlite.before-v10.sqlite', 'state.sqlite.before-v15.sqlite'] },
  ];
  const rows: string[] = [];
  let previous = 0;
  for (const step of steps) {
    const store = upgrade(database, step.to, t);
    try {
      assert.deepEqual(backups(directory), step.expect, `after upgrading to v${step.to}`);
      assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, step.to);
      if (previous > 0) {
        const copy = join(directory, `state.sqlite.before-v${previous}.sqlite`);
        assert.deepEqual(contents(copy), { version: previous, ids: [...rows].sort() });
        assertMode(copy, 0o600);
      }
      rows.push(`row-v${step.to}`);
      addRow(store, `row-v${step.to}`);
    } finally {
      store.close();
    }
    previous = step.to;
  }
});

test('a database already at the newest version takes no copy', (t) => {
  const directory = temp(t, 'ck-backup-');
  const database = join(directory, 'state.sqlite');
  upgrade(database, newest, t).close();
  upgrade(database, newest, t).close();
  assert.deepEqual(backups(directory), []);
});

test('a copy never overwrites an existing file', (t) => {
  const directory = temp(t, 'ck-backup-');
  const database = join(directory, 'state.sqlite');
  upgrade(database, 5, t).close();
  const taken = join(directory, 'state.sqlite.before-v5.sqlite');
  writeFileSync(taken, 'not a database');
  upgrade(database, 10, t).close();
  assert.equal(readFileSync(taken, 'utf8'), 'not a database');
  assert.deepEqual(backups(directory), [
    'state.sqlite.before-v5-2.sqlite',
    'state.sqlite.before-v5.sqlite',
  ]);
  assert.equal(contents(join(directory, 'state.sqlite.before-v5-2.sqlite')).version, 5);
});

// Sets the age of a copy, so the order of two copies never depends on the clock's granularity.
const setTime = (directory: string, name: string, seconds: number) =>
  utimesSync(join(directory, name), seconds, seconds);
const removeDatabase = (database: string) => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${database}${suffix}`, { force: true });
};

test('a restored older database keeps the copy it just wrote and the newest copy of another version', (t) => {
  const directory = temp(t, 'ck-backup-');
  const database = join(directory, 'state.sqlite');
  upgrade(database, 5, t).close();
  upgrade(database, 10, t).close();
  upgrade(database, 15, t).close();
  assert.deepEqual(backups(directory), [
    'state.sqlite.before-v10.sqlite',
    'state.sqlite.before-v5.sqlite',
  ]);
  setTime(directory, 'state.sqlite.before-v5.sqlite', 1000);
  setTime(directory, 'state.sqlite.before-v10.sqlite', 2000);
  // The person restores a database from before all of this and upgrades it again.
  removeDatabase(database);
  upgrade(database, 3, t).close();
  upgrade(database, newest, t).close();
  assert.deepEqual(backups(directory), [
    'state.sqlite.before-v10.sqlite',
    'state.sqlite.before-v3.sqlite',
  ]);
  assert.equal(contents(join(directory, 'state.sqlite.before-v3.sqlite')).version, 3);
});

test('repeated failed upgrades keep the one copy of another version and drop their own older copies', (t) => {
  const directory = temp(t, 'ck-backup-');
  const database = join(directory, 'state.sqlite');
  upgrade(database, 4, t).close();
  upgrade(database, 5, t).close();
  assert.deepEqual(backups(directory), ['state.sqlite.before-v4.sqlite']);
  setTime(directory, 'state.sqlite.before-v4.sqlite', 1000);
  const broken = upTo(t, 5);
  writeFileSync(join(broken, '006-broken.sql'), 'SELECT * FROM table_that_does_not_exist;');
  for (let attempt = 1; attempt <= 3; attempt++) {
    const store = new Store(database);
    try {
      assert.throws(() => store.applyMigrations(broken), /table_that_does_not_exist/);
      assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 5);
    } finally {
      store.close();
    }
    const names = backups(directory);
    assert.equal(names.length, 2, `after failure ${attempt}`);
    assert(names.includes('state.sqlite.before-v4.sqlite'), `after failure ${attempt}`);
    // Each failure writes one copy of its own and removes the one the failure before it wrote.
    assert.equal(
      names.filter((name) => name.includes('-v5')).length,
      1,
      `after failure ${attempt}`,
    );
    for (const name of names) if (name.includes('-v5')) setTime(directory, name, 1000 + attempt);
  }
  assert.equal(contents(join(directory, 'state.sqlite.before-v4.sqlite')).version, 4);
});

test('a backup that cannot be written stops the upgrade with a plain line and the cause', (t) => {
  const directory = temp(t, 'ck-backup-');
  // The copy's name adds 18 characters, which takes this one past the 255 a name may hold. SQLite
  // on Windows opens a whole path of 260, so there the folder counts too.
  const room = process.platform === 'win32' ? 240 - directory.length : 240;
  const database = join(directory, `${'d'.repeat(room)}.sqlite`);
  upgrade(database, 5, t).close();
  const store = new Store(database);
  try {
    assert.throws(
      () => store.applyMigrations(upTo(t, 10)),
      (error: Error) => {
        const [first, second] = error.message.split('\n');
        assert.equal(
          first,
          `Could not back up the database before upgrading it. Free space in ${directory} and start again.`,
        );
        assert.match(second ?? '', /ENAMETOOLONG|name too long|unable to open/i);
        return true;
      },
    );
    assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 5);
  } finally {
    store.close();
  }
});
