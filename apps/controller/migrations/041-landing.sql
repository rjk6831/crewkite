-- Landing (ADR 0087): a project's policy for merging without a person, each landing it ran and
-- what happened in it. A project with no policy row lands nothing.
CREATE TABLE landing_policies (
  project_id TEXT PRIMARY KEY REFERENCES entities(id),
  body TEXT NOT NULL CHECK (json_valid(body)),
  updated_at TEXT NOT NULL
) STRICT;

-- task_id holds no foreign key: the record of what merged outlives its thread and goes with the
-- project.
CREATE TABLE landings (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES entities(id),
  state TEXT NOT NULL CHECK (state IN
    ('checking', 'repairing', 'publishing', 'waiting', 'landed', 'held', 'stopped')),
  merged_at TEXT,
  body TEXT NOT NULL CHECK (json_valid(body)),
  started_at TEXT NOT NULL
) STRICT;
CREATE INDEX landings_project ON landings(project_id, started_at);
CREATE INDEX landings_task ON landings(task_id);
-- One landing runs per thread.
CREATE UNIQUE INDEX landings_running ON landings(task_id)
  WHERE state IN ('checking', 'repairing', 'publishing', 'waiting');

CREATE TABLE landing_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  landing_id TEXT NOT NULL REFERENCES landings(id),
  body TEXT NOT NULL CHECK (json_valid(body))
) STRICT;
CREATE INDEX landing_events_landing ON landing_events(landing_id);
-- A line of the record is written once. Removing the project removes it.
CREATE TRIGGER landing_events_fixed BEFORE UPDATE ON landing_events
BEGIN
  SELECT RAISE(ABORT, 'A landing event is never changed.');
END;

-- A stop for every project ('all') or for one. It holds until the person resumes it.
CREATE TABLE landing_pauses (
  scope TEXT PRIMARY KEY CHECK (length(scope) BETWEEN 1 AND 64),
  body TEXT NOT NULL CHECK (json_valid(body))
) STRICT;

-- The kinds gain dispatch, which starts a deploy workflow. SQLite cannot change a CHECK in place.
CREATE TABLE remote_effects_next (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES entities(id),
  kind TEXT NOT NULL CHECK (kind IN ('push', 'pr-open', 'pr-update', 'pr-ready', 'pr-draft',
    'review-reply', 'rerun', 'merge', 'dispatch')),
  state TEXT NOT NULL CHECK (state IN
    ('proposed', 'confirmed', 'sent', 'applied', 'refused', 'unknown', 'cancelled')),
  body TEXT NOT NULL CHECK (json_valid(body)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  process_group INTEGER CHECK (process_group IS NULL OR process_group >= 0)
) STRICT;
INSERT INTO remote_effects_next(id, task_id, kind, state, body, created_at, updated_at, process_group)
  SELECT id, task_id, kind, state, body, created_at, updated_at, process_group FROM remote_effects;
DROP TABLE remote_effects;
ALTER TABLE remote_effects_next RENAME TO remote_effects;
CREATE INDEX remote_effects_task ON remote_effects(task_id);
CREATE UNIQUE INDEX remote_effects_in_flight ON remote_effects(task_id, kind)
  WHERE state IN ('confirmed', 'sent', 'unknown');
