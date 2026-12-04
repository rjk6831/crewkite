-- One row for each effect a chat thread or a webhook performs outside the controller's database:
-- Accept writing a branch, a push, a GitHub write and a webhook post. A row starts before its
-- effect is dispatched and only moves forward. A row still requested, dispatched or unresolved is
-- read against its authority before the same effect is tried again. A GitHub write keeps its
-- remote_effects row, and its ledger row shares that ID. `authority` names what a reconcile
-- reads: a local ref, a remote ref, the remote_effects row or the receipt of a post.
-- `process_group` is the group a plain git push runs in, so a second push can prove the first one
-- gone. A schedule's webhook post, and one whose thread was deleted, name no thread.
CREATE TABLE effect_ledger (
  id TEXT PRIMARY KEY,
  -- The contract names the kinds. A new kind of effect needs no migration.
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  task_id TEXT REFERENCES entities(id),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 1024),
  authority TEXT NOT NULL CHECK (json_valid(authority)),
  state TEXT NOT NULL CHECK (state IN ('requested', 'dispatched', 'acknowledged', 'committed',
    'verified', 'unresolved', 'refused', 'cancelled', 'settled')),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 600),
  process_group INTEGER CHECK (process_group IS NULL OR process_group > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX effect_ledger_task ON effect_ledger(task_id, created_at);
-- Startup and a retry read only the rows nothing has settled.
CREATE INDEX effect_ledger_open ON effect_ledger(kind, subject)
  WHERE state IN ('requested', 'dispatched', 'unresolved');
