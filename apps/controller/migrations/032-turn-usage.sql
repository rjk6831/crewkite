-- One row per turn on a metered provider that reached its provider (ADR 0069): the readings on each
-- side of it, the tokens its client reported, how it ended, and the provider, model, effort, graph
-- and flight mode a forecast matches on. The body is the TurnUsage contract record. task_id holds no foreign key on purpose:
-- like slice_results, a row outlives its thread, so a forecast keeps its history after the person
-- deletes a thread. The table starts empty: nothing here is inferred from turns an earlier version
-- ran.
CREATE TABLE turn_usage (
  turn_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES entities(id),
  task_id TEXT NOT NULL,
  family TEXT NOT NULL CHECK (family IN ('openai', 'anthropic', 'google')),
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
-- A forecast reads the samples of one key, newest first.
CREATE INDEX turn_usage_key ON turn_usage(family, model, effort, graph_kind, flight, ended_at);
-- A slice or send counts only when every turn anchored on it ended done, on any model.
CREATE INDEX turn_usage_anchor ON turn_usage(anchor);
-- A fit reads one account's pairs, and the recorder closes the open ones.
CREATE INDEX turn_usage_account ON turn_usage(account, ended_at);
CREATE INDEX turn_usage_open ON turn_usage(pair) WHERE pair = 'open';
-- The results export pages one project's rows, newest first.
CREATE INDEX turn_usage_project ON turn_usage(project_id, started_at);

-- The sign-in epoch of each metered provider in CrewKite. A sign-out moves it on, so a percent per
-- token fitted under one account never stands for the next. No row reads as epoch 0.
CREATE TABLE usage_accounts (
  family TEXT PRIMARY KEY CHECK (family IN ('openai', 'anthropic', 'google')),
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  changed_at TEXT NOT NULL
) STRICT;
