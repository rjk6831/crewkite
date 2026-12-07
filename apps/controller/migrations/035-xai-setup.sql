-- The Grok preview setup. No row reads as off.
CREATE TABLE xai_setup (
  profile_id TEXT PRIMARY KEY CHECK (profile_id = 'xai-grok-v1'),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  body TEXT NOT NULL CHECK (json_valid(body))
) STRICT;

-- xai is a metered family, so a usage row can name it.
CREATE TABLE turn_usage_next (
  turn_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES entities(id),
  task_id TEXT NOT NULL,
  family TEXT NOT NULL CHECK (family IN ('openai', 'anthropic', 'google', 'xai')),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  effort TEXT NOT NULL CHECK (length(effort) BETWEEN 1 AND 40),
  graph_kind TEXT,
  flight TEXT NOT NULL CHECK (flight IN ('manual', 'balanced', 'glide')),
  unit TEXT NOT NULL CHECK (unit IN ('slice', 'send', 'other')),
  anchor TEXT NOT NULL,
  account TEXT NOT NULL CHECK (length(account) BETWEEN 1 AND 120),
  pair TEXT NOT NULL CHECK (pair IN ('open', 'stands', 'lost')),
  body TEXT NOT NULL CHECK (json_valid(body)),
  started_at TEXT NOT NULL,
  ended_at TEXT
) STRICT;
INSERT INTO turn_usage_next SELECT * FROM turn_usage;
DROP TABLE turn_usage;
ALTER TABLE turn_usage_next RENAME TO turn_usage;
CREATE INDEX turn_usage_key ON turn_usage(family, model, effort, graph_kind, flight, ended_at);
CREATE INDEX turn_usage_anchor ON turn_usage(anchor);
CREATE INDEX turn_usage_account ON turn_usage(account, ended_at);
CREATE INDEX turn_usage_open ON turn_usage(pair) WHERE pair = 'open';
CREATE INDEX turn_usage_project ON turn_usage(project_id, started_at);

CREATE TABLE usage_accounts_next (
  family TEXT PRIMARY KEY CHECK (family IN ('openai', 'anthropic', 'google', 'xai')),
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  changed_at TEXT NOT NULL
) STRICT;
INSERT INTO usage_accounts_next SELECT * FROM usage_accounts;
DROP TABLE usage_accounts;
ALTER TABLE usage_accounts_next RENAME TO usage_accounts;

CREATE TABLE removed_project_usage_floors_next (
  family TEXT PRIMARY KEY CHECK (family IN ('openai', 'anthropic', 'google', 'xai')),
  ended_at TEXT NOT NULL
) STRICT;
INSERT INTO removed_project_usage_floors_next SELECT * FROM removed_project_usage_floors;
DROP TABLE removed_project_usage_floors;
ALTER TABLE removed_project_usage_floors_next RENAME TO removed_project_usage_floors;
