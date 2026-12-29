import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DesignSystem, Task } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { readAnalytics } from '../chat/analytics.ts';
import { readExportModel } from '../chat/export.ts';
import {
  awayFor,
  editingAdapter,
  pick,
  standalone,
  turnReaches,
} from '../chat/service-test-support.ts';
import { designBrief } from '../design/brief.ts';
import { DesignSystems } from '../design/service.ts';
import { taskActivityPage } from './activity.ts';
import { Store } from './index.ts';
import { assertSchemaCompatibility } from './schema-compatibility.ts';

const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
const at = '2026-10-02T09:00:00.000Z';

// Every table as sorted rows of SQL literals, so a changed byte, type or row shows.
function dump(db: DatabaseSync) {
  const tables: Record<string, string[]> = {};
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name");
  for (const { name } of names.all() as { name: string }[]) {
    const row = (
      db.prepare('SELECT name FROM pragma_table_info(?)').all(name) as { name: string }[]
    )
      .map((column) => `quote("${column.name}")`)
      .join(" || ',' || ");
    tables[name] = db
      .prepare(`SELECT ${row} AS row FROM "${name}"`)
      .all()
      .map((value) => value.row as string)
      .sort();
  }
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  assert(typeof version === 'number');
  return { version, tables };
}
type Dump = ReturnType<typeof dump>;

function inventory(home: string) {
  return readdirSync(home)
    .sort()
    .map((name) => ({
      name,
      mode: statSync(join(home, name)).mode,
      bytes: readFileSync(join(home, name)),
    }));
}

const metadata = (db: DatabaseSync) =>
  db
    .prepare('SELECT * FROM google_metadata_operations ORDER BY command_id')
    .all()
    .map((row) => ({ ...row }));

// A migration folder holding only the files a release shipped, up to `version`.
function migrationsThrough(directory: string, version: number) {
  const folder = join(directory, `migrations-${version}`);
  mkdirSync(folder);
  for (const file of readdirSync(migrations))
    if (Number(file.slice(0, 3)) <= version)
      copyFileSync(join(migrations, file), join(folder, file));
  return folder;
}

/** The same, for a folder that may be there already. */
const migrationsThroughOnce = (directory: string, version: number) =>
  existsSync(join(directory, `migrations-${version}`))
    ? join(directory, `migrations-${version}`)
    : migrationsThrough(directory, version);

// A home as a release left it: that release's migrations and the rows a day of use writes.
// `rows` adds what depends on the release's own schema.
function releasedHome(t: TestContext, version: number, rows: string) {
  const directory = mkdtempSync(join(tmpdir(), 'ck-upgrade-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, 'home', 'state.sqlite');
  const old = new Store(database);
  try {
    old.applyMigrations(migrationsThrough(directory, version));
    old.transaction(() => {
      old.put('project', 'prj_ledger', 1, { id: 'prj_ledger', name: 'Ledger' });
      old.put('task', 'tsk_rounding', 3, {
        id: 'tsk_rounding',
        projectId: 'prj_ledger',
        title: 'Round invoice totals half up',
      });
      old.saveReceipt('cmd_01JB7Q0V2N8W3X4Y5Z6A7B8C9D', 'ab'.repeat(32), 'desktop', {
        outcome: 'applied',
      });
      old.setCreditSpending('openai', true);
      old.setFamilyModel('anthropic', { model: 'model-b', effort: 'high' });
      old.markConnectedOnce('google');
      old.recordGoogleUsageObservation(at);
      old.putGoogleAcpSetup({
        ...old.googleAcpSetup(),
        googleTerms: { version: '2026-10-31', at },
      });
    });
    old.db.exec(`
      INSERT INTO chat_threads(task_id, body) VALUES
        ('tsk_rounding', '{"taskId":"tsk_rounding","family":"anthropic","model":"model-b"}');
      INSERT INTO chat_turns(id, task_id, sequence, body) VALUES
        ('turn_1', 'tsk_rounding', 0, '{"id":"turn_1","sequence":0,"state":"done"}'),
        ('turn_2', 'tsk_rounding', 1, '{"id":"turn_2","sequence":1,"state":"interrupted"}');
      -- The chat writer inserts an entry and then sets its body, which indexes it for search.
      INSERT INTO conversation_entries(id, task_id, body) VALUES
        ('msg_1', 'tsk_rounding', '{}'), ('msg_2', 'tsk_rounding', '{}');
      UPDATE conversation_entries SET body = '{"id":"msg_1","kind":"user-message","text":"Round totals half up.","author":{"turnId":"turn_1"}}'
        WHERE id = 'msg_1';
      UPDATE conversation_entries SET body = '{"id":"msg_2","kind":"chat-assistant","text":"invoice.ts rounds half up now.","author":{"turnId":"turn_1"}}'
        WHERE id = 'msg_2';
      INSERT INTO project_notes(id, project_id, text, created_at) VALUES
        ('note_1', 'prj_ledger', 'Totals round half up. Never truncate.', '2026-10-01T08:00:00.000Z');
      INSERT INTO chat_hunk_decisions(task_id, path, hunk, base, blob) VALUES
        ('tsk_rounding', 'src/invoice.ts', '${'c'.repeat(64)}', '${'d'.repeat(40)}', '${'e'.repeat(40)}');
      INSERT INTO saved_crews(id, name, position, body) VALUES
        ('crew_review', 'Review pair', 0, '{"id":"crew_review","name":"Review pair","steps":[]}');
      UPDATE crew_settings SET default_crew = 'saved:crew_review', imported_at = '2026-10-01T08:00:00.000Z';
      ${rows}
    `);
    return { directory, database, before: dump(old.db), metadata: metadata(old.db) };
  } finally {
    old.close();
  }
}

// Every table the home had keeps its rows byte for byte, except the ones a migration reshaped on
// purpose. A table added since starts empty: no row is invented for work an older version did.
function assertIntact(before: Dump, after: Dump, reshaped: readonly string[] = []) {
  assert.deepEqual(
    Object.keys(before.tables).filter((name) => !(name in after.tables)),
    [],
  );
  for (const [name, rows] of Object.entries(after.tables))
    if (name === 'crew_settings' && Number(before.version) < 39 && Number(after.version) >= 39)
      assert.deepEqual(
        rows,
        before.tables[name].map((row) => `${row},1`),
        name,
      );
    else if (!reshaped.includes(name)) assert.deepEqual(rows, before.tables[name] ?? [], name);
}

test('a 0.1.0 home upgrades with every row intact, old metadata rows settled by what they recorded and a copy left at its version', (t) => {
  // 0.1.0 shipped migrations 001 to 021. A settled read that ran a process group, one that never
  // spawned, and one still owned when the old controller stopped.
  const {
    database,
    before,
    metadata: rows,
  } = releasedHome(
    t,
    21,
    `INSERT INTO google_metadata_operations
      (command_id, kind, authority_revision, state, pid, process_group, started_at, finished_at)
    VALUES
      ('cmd_grouped', 'usage', 3, 'quiescent', 4242, 4242, '${at}', '${at}'),
      ('cmd_unspawned', 'acp-discover', 3, 'quiescent', NULL, NULL, '${at}', '${at}'),
      ('cmd_owned', 'acp-initialize', 4, 'unknown', 4343, 4343, '${at}', NULL);`,
  );
  const settlement: Record<string, string | null> = {
    cmd_grouped: 'legacy',
    cmd_unspawned: 'never-spawned',
    cmd_owned: null,
  };
  const settled = rows.map((row) => ({
    ...row,
    settlement: settlement[row.command_id as string],
  }));
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
    const after = dump(store.db);
    assert.equal(after.version, readdirSync(migrations).length);
    // Only the metadata table changed shape. It keeps its rows and says how each one settled.
    assertIntact(before, after, ['google_metadata_operations']);
    assert.deepEqual(metadata(store.db), settled);
  } finally {
    store.close();
  }
  const copy = new DatabaseSync(`${database}.before-v21.sqlite`, { readOnly: true });
  try {
    assert.deepEqual(dump(copy), before);
  } finally {
    copy.close();
  }
});

test('0.1.0 refuses a 0.1.0 home once it is upgraded, and writes nothing to it', (t) => {
  // schema-compatibility.ts is unchanged since v0.1.0, so with 0.1.0's 21 migrations this is the
  // check 0.1.0 runs before it opens a database.
  const { directory, database } = releasedHome(t, 21, '');
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
  } finally {
    store.close();
  }
  const home = join(directory, 'home');
  const before = inventory(home);
  assert.throws(
    () => assertSchemaCompatibility(database, join(directory, 'migrations-21')),
    /^Error: The database needs a newer controller\.$/,
  );
  assert.deepEqual(inventory(home), before);
});

test('a schema 22 home upgrades to the current schema with every table byte for byte and its thirty-four new tables empty', (t) => {
  // At schema 22, migrations 001 to 022, metadata rows carry a settlement and launches carry an
  // identity. Migrations 023 to 025 add tables and then columns to two of them, 026 adds the
  // tables for recipes, schedules, runs and results, 028 adds a column and an index, 029 adds
  // the graph each plan runs, 030 adds the effect ledger, 031 the record of each slice, and 032
  // each turn's usage and the sign-in epoch of each provider. Migration 033 adds the reading
  // floors left by removed projects. Migration 035 adds the Grok setup record, 036 the usage
  // reading of each second account, 037 the API budgets, the cap over them and the ledger of API
  // spend, which a home with no API turn leaves empty, and 038 the sign-in epoch of each second
  // account.
  const { database, before } = releasedHome(
    t,
    22,
    `INSERT INTO google_metadata_operations
      (command_id, kind, authority_revision, state, pid, process_group, started_at, finished_at,
       settlement)
    VALUES
      ('cmd_closed', 'usage', 3, 'quiescent', 4242, 4242, '${at}', '${at}', 'closed'),
      ('cmd_owned', 'acp-initialize', 4, 'owned', 4343, 4343, '${at}', NULL, NULL);
    INSERT INTO launch_identity
      (owner_kind, owner_id, boot_source, boot_digest, machine_source, machine_digest, recorded_at)
    VALUES
      ('chat-turn', 'turn_2', 'darwin-boot-session-v1', '${'a'.repeat(64)}', NULL, NULL, '${at}');`,
  );
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
    const after = dump(store.db);
    assert.equal(after.version, readdirSync(migrations).length);
    assertIntact(before, after);
    assert.deepEqual(
      Object.keys(after.tables).filter((name) => !(name in before.tables)),
      [
        'acceptance_attempts',
        'api_budget_cap',
        'api_budgets',
        'api_spend',
        'captain_settings',
        'captain_turns',
        'chat_plan_slices',
        'connection_assignments',
        'connection_sign_ins',
        'connection_usage',
        'connections',
        'dependency_preparations',
        'design_findings',
        'design_system_versions',
        'design_systems',
        'effect_ledger',
        'landing_events',
        'landing_pauses',
        'landing_policies',
        'landings',
        'plan_graphs',
        'recipe_folders',
        'recipe_runs',
        'recipe_schedules',
        'recipe_versions',
        'recipes',
        'remote_effects',
        'removed_project_usage_floors',
        'repository_policies',
        'slice_results',
        'turn_usage',
        'usage_accounts',
        'writing_rules',
        'xai_setup',
      ],
    );
  } finally {
    store.close();
  }
});

test('a 0.4.0 home keeps its saved graph picks and gains the feature run index', (t) => {
  const { directory, database, before } = releasedHome(
    t,
    32,
    `INSERT INTO plan_graphs
      (orchestrator_turn_id, project_id, task_id, plan_id, graph_id, rule, reason, picked_at)
    VALUES
      ('turn_recipe', 'prj_ledger', 'tsk_rounding', 'plan_recipe', NULL, 'recipe',
       'The recipe supplies its own graph.', '${at}'),
      ('turn_crew', 'prj_ledger', 'tsk_rounding', 'plan_crew', 'tandem', 'crew',
       'The crew uses Tandem.', '${at}'),
      ('turn_steps', 'prj_ledger', 'tsk_rounding', 'plan_steps', NULL, 'crew-steps',
       'The crew supplies its own steps.', '${at}'),
      ('turn_person', 'prj_ledger', 'tsk_rounding', 'plan_person', 'solo', 'person',
       'The person picked Solo.', '${at}');`,
  );
  assert.equal(before.version, 32);

  const store = new Store(database);
  try {
    store.applyMigrations(migrationsThrough(directory, 34));
    const after = dump(store.db);
    assert.equal(after.version, 34);
    assertIntact(before, after);
    assert.equal(
      store.db
        .prepare("SELECT partial FROM pragma_index_list('recipe_runs') WHERE name = ?")
        .get('recipe_runs_feature')?.partial,
      1,
    );
  } finally {
    store.close();
  }
});

// Claim: a project that saved a design system before enforcement existed keeps refuse, the
// behaviour it already had, and a project that saves its first version afterwards starts in report.
// A version 0.3.0 stored with braces in its values still reads, with the braces as plain text, so
// the project is never locked out of its own system.
test('an upgrade keeps refuse and the stored version as written, and a first save after it starts in report', (t) => {
  const saved = 'prj_01JB7Q0V2N8W3X4Y5Z6A7B8C9D';
  const fresh = 'prj_01JB7Q0V2N8W3X4Y5Z6A7B8C9E';
  const empty = { color: {}, type: {}, spacing: {}, radius: {}, shadow: {}, motion: {} };
  const size = (value: number) => ({ value, unit: 'px' });
  // 0.3.0 checked these values as one line of text each, so an import or a draft could store them.
  const stored = {
    schema: 1,
    tokens: {
      ...empty,
      color: { link: { $type: 'color', $value: '{color.blue}' } },
      type: { ui: { $type: 'fontFamily', $value: '{brand font}' } },
      shadow: {
        raised: {
          $type: 'shadow',
          $value: {
            color: '{color.shadow}',
            offsetX: size(0),
            offsetY: size(2),
            blur: size(8),
            spread: size(0),
          },
        },
      },
    },
    components: [],
    rules: [],
  };
  const hash = hashCanonical(stored);
  const { directory, database, before } = releasedHome(
    t,
    27,
    `INSERT INTO entities(id, kind, revision, body) VALUES
      ('${saved}', 'project', 0, '{"id":"${saved}","name":"Shop"}'),
      ('${fresh}', 'project', 0, '{"id":"${fresh}","name":"Docs"}');
    INSERT INTO design_systems(project_id, path, version, version_hash, delivery, updated_at)
      VALUES ('${saved}', 'design-system.json', 3, '${hash}', 1, '${at}');
    INSERT INTO design_system_versions(project_id, version, version_hash, body, saved_at)
      VALUES ('${saved}', 3, '${hash}', '${JSON.stringify(stored)}', '${at}');`,
  );
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
    const after = dump(store.db);
    assertIntact(before, after, ['design_systems']);
    assert.deepEqual(
      after.tables.design_systems,
      before.tables.design_systems?.map((row) => `${row},'refuse'`),
    );
    assert.equal(store.designSystem(saved)?.enforcement, 'refuse');
    const version = store.designSystemVersion(saved, 3);
    assert.deepEqual(version?.system, stored);
    assert.match(
      designBrief(version?.system as DesignSystem),
      /^color\.link: \{color\.blue\}\ntype\.ui: \{brand font\}\n/m,
    );

    const folder = join(directory, 'docs');
    mkdirSync(folder);
    const design = new DesignSystems({
      store,
      now: () => at,
      projectPath: (id) => (id === fresh ? folder : undefined),
    });
    store.transaction(() =>
      design.save({
        projectId: fresh,
        path: 'design-system.json',
        body: { schema: 1, tokens: empty, components: [], rules: [] },
        expectedVersion: 0,
        confirm: 'explicit',
      }),
    );
    assert.equal(store.designSystem(fresh)?.enforcement, 'report');
  } finally {
    store.close();
  }
});

// Claim: migration 035 adds the Grok setup record, and a saved record round-trips enabled,
// an older build's preview acknowledgment, the credit switch and the client identity.
test('an upgrade from schema 34 gains the xai setup record and a saved record round-trips', (t) => {
  const { database, before } = releasedHome(t, 34, '');
  assert.equal(before.version, 34);
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
    const after = dump(store.db);
    assert.equal(after.version, readdirSync(migrations).length);
    assertIntact(before, after);
    assert.deepEqual(store.xaiSetup(), {
      profileId: 'xai-grok-v1',
      revision: 0,
      enabled: false,
      creditSpending: false,
      connected: false,
      client: null,
      proofId: null,
      usage: null,
      models: [],
    });
    const saved = {
      profileId: 'xai-grok-v1' as const,
      revision: 1,
      enabled: true,
      acknowledged: true,
      creditSpending: false,
      connected: true,
      client: {
        version: '0.1.0',
        sha256: 'ab'.repeat(32),
        executable: '/usr/local/bin/grok',
      },
      proofId: null,
      usage: null,
      models: ['grok-4.7'],
    };
    store.transaction(() => store.putXaiSetup(saved));
    assert.deepEqual(store.xaiSetup(), saved);
  } finally {
    store.close();
  }
});

test('a 1.0.0 home keeps its API connections, and each assignment takes its connection family', (t) => {
  // 1.0.0 shipped schema 34. Its assignments were keyed by thread and role. Migration 036 keys
  // them by thread, role and family, reading the family from the connection they name, and adds
  // an empty usage table for second accounts.
  const connection = (id: string, family: string) =>
    JSON.stringify({
      backend: 'native-client',
      billingMode: 'api',
      connectionId: id,
      family,
      keepConnected: false,
      label: `${family} team key`,
      observedAt: at,
      observedMode: 'api',
      profileId: `api-${family}`,
      proofGeneration: 2,
      readiness: 'ready',
    });
  const openai = 'con_01KA0000000000000000000001';
  const anthropic = 'con_01KA0000000000000000000002';
  const { database, before } = releasedHome(
    t,
    34,
    `INSERT INTO connections(connection_id, family, billing_mode, body, created_at, updated_at)
    VALUES
      ('${openai}', 'openai', 'api', '${connection(openai, 'openai')}', '${at}', '${at}'),
      ('${anthropic}', 'anthropic', 'api', '${connection(anthropic, 'anthropic')}', '${at}', '${at}');
    INSERT INTO connection_assignments(task_id, role, connection_id, assigned_at) VALUES
      ('tsk_rounding', 'thread', '${anthropic}', '${at}'),
      ('tsk_rounding', 'reviewer', '${openai}', '${at}');`,
  );
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
    assertIntact(before, dump(store.db), ['connection_assignments']);
    assert.deepEqual(
      store.connections().map((value) => [value.connectionId, value.family, value.billingMode]),
      [
        [openai, 'openai', 'api'],
        [anthropic, 'anthropic', 'api'],
      ],
    );
    // The released fixture's task ID predates the ID format, so the rows are read as stored.
    assert.deepEqual(
      store.db
        .prepare(
          "SELECT role,family,connection_id,assigned_at FROM connection_assignments WHERE task_id='tsk_rounding' ORDER BY role",
        )
        .all()
        .map((row) => Object.values(row)),
      [
        ['reviewer', 'openai', openai, at],
        ['thread', 'anthropic', anthropic, at],
      ],
    );
    // The upgraded home has no reading for any account, and one written reads back as its own.
    assert.deepEqual(store.connectionUsage(), []);
    const window = {
      windowId: 'five-hour',
      label: 'five-hour',
      percent: 64,
      resetsAt: at,
      observedAt: at,
    };
    store.transaction(() => store.putConnectionUsage(openai, [window], at));
    assert.deepEqual(store.connectionUsage(), [
      { connectionId: openai, windows: [window], readAt: at },
    ]);
  } finally {
    store.close();
  }
});

test('a schema 36 home keeps its usage readings and API spend, and starts with no API budget', (t) => {
  // Migration 037 adds a credit reading beside each usage reading, the tables for budgets and the
  // ledger of API spend. A reading stored before it has no credits, which reads as unknown, no
  // connection gets a budget or a cap it never had, and every ended API turn enters the ledger.
  const connection = JSON.stringify({
    backend: 'native-client',
    billingMode: 'api',
    connectionId: 'con_01KA0000000000000000000001',
    family: 'openai',
    keepConnected: false,
    observedAt: at,
    observedMode: 'api',
    profileId: 'api-openai',
    proofGeneration: 1,
    readiness: 'ready',
  });
  const api = 'con_01KA0000000000000000000001';
  const window = {
    windowId: 'five-hour',
    label: 'five-hour',
    percent: 40,
    resetsAt: at,
    observedAt: at,
  };
  const spend = {
    reported: { amountMicros: 12_400_000, currency: 'USD' },
    estimated: null,
    unreportedTurns: 0,
  };
  const { database, before } = releasedHome(
    t,
    36,
    `INSERT INTO connections(connection_id, family, billing_mode, body, created_at, updated_at)
      VALUES ('${api}', 'openai', 'api', '${connection}', '${at}', '${at}');
    INSERT INTO connection_usage(connection_id, body, read_at)
      VALUES ('${api}', '${JSON.stringify([window])}', '${at}');
    INSERT INTO chat_turns(id, task_id, sequence, body) VALUES ('turn_3', 'tsk_rounding', 2,
      '${JSON.stringify({ id: 'turn_3', connectionId: api, endedAt: at, spend })}');`,
  );
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
    assertIntact(before, dump(store.db), ['connection_usage', 'api_spend']);
    const month = () =>
      store.apiSpendBetween('2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    const ledger = [{ turnId: 'turn_3', connectionId: api, endedAt: at, spend }];
    assert.deepEqual(month(), ledger);
    assert.deepEqual(store.connectionUsage(), [
      { connectionId: api, windows: [window], readAt: at },
    ]);
    assert.deepEqual(store.apiBudgets(), []);
    assert.equal(store.apiBudgetCap(), null);

    // A credit reading belongs to the usage reading it came with, so the next reading without
    // one clears it. Forget takes the connection's budget with it and leaves the cap.
    const credits = {
      state: 'available',
      balance: '12.50',
      limitReached: false,
      observedAt: at,
    } as const;
    store.transaction(() => {
      store.putConnectionUsage(api, [window], at, credits);
      store.setApiBudget(api, 50_000_000, at);
      store.setApiBudgetCap(80_000_000, at);
    });
    assert.deepEqual(store.connectionUsage()[0]?.credits, credits);
    assert.deepEqual(store.apiBudgets(), [{ connectionId: api, usdMicros: 50_000_000 }]);
    store.transaction(() => store.putConnectionUsage(api, [window], at));
    assert.equal(store.connectionUsage()[0]?.credits, undefined);
    store.transaction(() => store.deleteConnection(api));
    assert.deepEqual(store.apiBudgets(), []);
    assert.equal(store.apiBudgetCap(), 80_000_000);

    // The spend stays when the thread goes too, so nothing frees room under the cap. A settle
    // written again for the same turn replaces its row.
    store.db.exec("DELETE FROM chat_turns WHERE task_id = 'tsk_rounding'");
    store.transaction(() => store.putApiSpend('turn_3', api, at, spend));
    assert.deepEqual(month(), ledger);
  } finally {
    store.close();
  }
});

test('a schema 37 home keeps its second account on epoch 0 until another identity signs in', (t) => {
  // Migration 038 adds the sign-in epoch of each second account. An account starts at epoch 0
  // with the identity its connection already names, so its history keeps its key, and only a
  // later sign-in to another identity moves it on. Forget takes the epoch with the connection.
  const account = 'con_01KA0000000000000000000002';
  const connection = {
    backend: 'native-client',
    billingMode: 'subscription',
    connectionId: account,
    family: 'openai',
    identity: 'two@example.test',
    keepConnected: true,
    observedAt: at,
    observedMode: 'subscription',
    profileId: 'account-two',
    proofGeneration: 1,
    readiness: 'ready',
  } as const;
  const { database, before } = releasedHome(
    t,
    37,
    `INSERT INTO connections(connection_id, family, billing_mode, body, created_at, updated_at)
      VALUES ('${account}', 'openai', 'subscription', '${JSON.stringify(connection)}', '${at}', '${at}');`,
  );
  const store = new Store(database);
  try {
    store.applyMigrations(migrations);
    assertIntact(before, dump(store.db), ['connection_sign_ins']);
    assert.deepEqual(
      store.db
        .prepare('SELECT connection_id, epoch, identity FROM connection_sign_ins')
        .all()
        .map((row) => Object.values(row)),
      [[account, 0, 'two@example.test']],
    );
    // A read with no identity, as after a sign-out, keeps the epoch. Each other identity after it
    // moves the epoch on, the first one back included.
    const { identity: _identity, ...signedOut } = connection;
    const epochs = ([null, 'other@example.test', 'two@example.test'] as const).map((identity) => {
      store.transaction(() =>
        store.putConnection(identity ? { ...connection, identity } : signedOut, at),
      );
      return store.signInEpoch(account);
    });
    assert.deepEqual(epochs, [0, 1, 2]);
    store.transaction(() => store.deleteConnection(account));
    assert.equal(store.signInEpoch(account), 0);
  } finally {
    store.close();
  }
});

// 1.1.2 wrote schema 39 and cannot read a held turn, nor the two events that say it ended so. The
// parser of that release is not here, so this checks what keeps the two apart: the copy from before,
// the refusal, and that nothing held is in what 1.1.2 opens again.
test('a 1.1.2 home that saved a held turn is refused by 1.1.2, and its copy from before opens there again', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ck-return-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const previous = migrationsThrough(directory, 39);
  const time = awayFor();
  const on = standalone(
    t,
    {
      adapters: new Map([['xai', editingAdapter([], undefined, 'xai')]]),
      away: time.deps,
      heldAtNight: () => ({ message: 'Grok takes no turns while you are away.', next: 'Wait.' }),
    },
    previous,
  );
  time.on(on);
  const { store, taskId } = on;
  const home = dirname(on.root);
  const database = join(home, 'state.sqlite');
  const ended = turnReaches(on, 'done');
  on.send('Tidy the ledger.', pick('xai'));
  const { id: byDay } = await ended;
  const before = dump(store.db);
  assert.equal(before.version, 39);

  // The upgrade leaves a copy at the version of the home, and then a turn is held.
  store.applyMigrations(migrations);
  time.leave(8);
  const kept = turnReaches(on, 'failed');
  on.send('Tidy the rest.', pick('xai'));
  const { id: held } = await kept;
  await on.service.close();
  type Saved = {
    type?: string;
    payload: { type?: string } & Ending;
  };
  type Ending = { stopReason?: string; failure?: { kind: string } };
  const row = store.db.prepare('SELECT body FROM chat_turns WHERE id=?').get(held);
  const events = store.db
    .prepare('SELECT body FROM events ORDER BY cursor')
    .all()
    .map(({ body }) => JSON.parse(body as string) as Saved)
    .filter(({ payload }) => payload.stopReason === 'held');
  const records: [string | undefined, Ending][] = [
    ['chat_turns', JSON.parse(row?.body as string)],
    ...events.map(({ type, payload }) => [payload.type ?? type, payload] as [string, Ending]),
  ];
  assert.deepEqual(
    records.map(([name, { stopReason, failure }]) => [name, stopReason, failure?.kind]),
    [
      ['chat_turns', 'held', 'held'],
      ['turn.completed', 'held', 'held'],
      ['chat.turn', 'held', 'held'],
    ],
  );
  store.close();

  // 1.1.2 refuses the newer home before it writes anything, with a line that says why.
  const bytes = () =>
    readdirSync(home)
      .filter((name) => name.startsWith('state.sqlite'))
      .sort()
      .map((name) => [name, readFileSync(join(home, name))]);
  const untouched = bytes();
  assert.throws(
    () => assertSchemaCompatibility(database, previous),
    /^Error: The database needs a newer controller\.$/,
  );
  assert.deepEqual(bytes(), untouched);

  // The way back: the copy in place of the database, in a home of its own. It has the work from
  // before the upgrade and nothing 1.1.2 cannot read.
  const back = join(directory, 'back', 'state.sqlite');
  mkdirSync(dirname(back));
  copyFileSync(`${database}.before-v39.sqlite`, back);
  assertSchemaCompatibility(back, previous);
  const old = new Store(back);
  try {
    old.applyMigrations(previous);
    assert.deepEqual(dump(old.db), before);
    assert.doesNotMatch(JSON.stringify(before), /"held\W/);
  } finally {
    old.close();
  }

  // The newer home stays readable, on every path that parses those records.
  const again = new Store(database);
  try {
    again.applyMigrations(migrations);
    const service = on.start(again);
    const { turns } = service.readThread({ taskId, limit: 100 });
    assert.deepEqual(
      turns.map(({ id, stopReason }) => [id, stopReason]),
      [
        [byDay, 'done'],
        [held, 'held'],
      ],
    );
    assert.equal(service.readTurnEvents({ taskId, turnId: held }).outcome, 'applied');
    assert.ok(again.eventsAfter('0').length > 0);
    assert.ok(taskActivityPage(again.db, { taskId, limit: 100 }).events.length > 0);
    const source = {
      store: again,
      homes: [],
      projectPath: () => undefined,
      scratchDirectory: () => home,
    };
    assert.equal(readExportModel(source, taskId)?.turns, 2);
    const { projectId } = again.get<Task>('task', taskId) as Task;
    assert.ok(readAnalytics(again, { scope: 'project', projectId }, on.clock.now()));
    await service.close();
  } finally {
    again.close();
  }
});

// A write to GitHub in every state, as schema 39 and 40 keep it.
const EFFECTS = (['applied', 'refused', 'unknown'] as const)
  .map(
    (state, index) => `
      INSERT INTO remote_effects(id, task_id, kind, state, body, created_at, updated_at, process_group)
        VALUES ('rfx_${index}', 'tsk_rounding', '${index === 2 ? 'push' : 'merge'}', '${state}',
          '{"id":"rfx_${index}"}', '${at}', '${at}', ${index === 2 ? 4711 : 'NULL'});`,
  )
  .join('');

for (const [from, steps] of [
  [39, [42]],
  [39, [40, 42]],
  [40, [42]],
  [39, [43]],
  [40, [43]],
  [40, [42, 43]],
  [39, [44]],
  [40, [44]],
] as const)
  test(`a schema ${from} home reaches ${steps.join(' and then ')} with every row intact and nothing turned on`, (t) => {
    const { directory, database, before } = releasedHome(t, from, EFFECTS);
    assert.equal(before.version, from);
    const copies = [before];
    const store = new Store(database);
    try {
      for (const step of steps) {
        store.applyMigrations(migrationsThroughOnce(directory, step));
        if (step !== steps.at(-1)) copies.push(dump(store.db));
      }
      const after = dump(store.db);
      assert.equal(after.version, steps.at(-1));
      // The writes to GitHub move to a new table for one more kind, and come out as they were.
      assertIntact(before, after);
      assert.equal(after.tables.remote_effects.length, 3);
      for (const table of [
        ...['captain_settings', 'captain_turns', 'landing_policies'],
        ...['landings', 'landing_events', 'landing_pauses'],
      ])
        assert.deepEqual(after.tables[table], [], table);
      // Both indexes are back: one unknown write of a kind still holds its place in a thread.
      const write = (id: string, kind: string, task = 'tsk_rounding') =>
        store.db
          .prepare('INSERT INTO remote_effects VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
          .run(id, task, kind, 'sent', '{}', at, at);
      assert.throws(() => write('rfx_8', 'push'), /UNIQUE/);
      assert.throws(() => write('rfx_8', 'pr-open', 'tsk_gone'), /FOREIGN KEY/);
      write('rfx_9', 'dispatch');
      assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      store.close();
    }
    // A single start at schema 40 must leave the copy from 40, even when it crosses 42.
    const home = dirname(database);
    const untouched = inventory(home);
    assert.deepEqual(
      untouched.map(({ name }) => name).filter((name) => name.includes('.before-v')),
      [from, ...steps.slice(0, -1)].map((version) => `state.sqlite.before-v${version}.sqlite`),
    );
    for (const saved of copies) {
      const back = join(directory, `back-${saved.version}.sqlite`);
      copyFileSync(`${database}.before-v${saved.version}.sqlite`, back);
      const previous = migrationsThroughOnce(directory, saved.version);
      assertSchemaCompatibility(back, previous);
      const copy = new Store(back);
      try {
        copy.applyMigrations(previous);
        assert.deepEqual(dump(copy.db), saved);
      } finally {
        copy.close();
      }
    }
    for (const version of [39, 40, 42, 43].filter((old) => old < (steps.at(-1) ?? 0)))
      assert.throws(
        () => assertSchemaCompatibility(database, migrationsThroughOnce(directory, version)),
        /^Error: The database needs a newer controller\.$/,
      );
    assert.deepEqual(inventory(home), untouched);
  });

// Before they had their numbers, my own trial builds gave Captain 040 and Landing 041. Such a home
// is not upgraded by guesswork. It is refused, and keeps every row.
for (const [version, own] of [
  [40, ['041-captain.sql']],
  [41, ['041-captain.sql', '042-landing.sql']],
] as const)
  test(`a home of a trial build at schema ${version} is refused and keeps every row`, (t) => {
    const { directory, database } = releasedHome(t, 39, EFFECTS);
    const trial = migrationsThrough(directory, 38);
    copyFileSync(join(migrations, '039-solo-review.sql'), join(trial, '039-solo-review.sql'));
    own.forEach((file, index) => {
      copyFileSync(join(migrations, file), join(trial, `0${40 + index}${file.slice(3)}`));
    });
    const store = new Store(database);
    try {
      store.applyMigrations(trial);
      store.db.exec(`INSERT INTO captain_settings VALUES (1, '{"trial":true}')`);
      const before = dump(store.db);
      assert.equal(before.version, version);
      for (let start = 0; start < 2; start++) {
        assert.throws(() => store.applyMigrations(migrations), /already exists/);
        assert.deepEqual(dump(store.db), before);
      }
    } finally {
      store.close();
    }
  });
