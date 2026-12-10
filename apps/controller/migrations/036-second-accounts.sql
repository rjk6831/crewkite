-- A thread holds one assignment per role and family (ADR 0075), so it can name its OpenAI account
-- and its Anthropic account for the same role. The family is the connection's own, so every row a
-- 1.0.0 home holds keeps its meaning.
CREATE TABLE connection_assignments_next (
  task_id TEXT NOT NULL REFERENCES entities(id),
  role TEXT NOT NULL,
  family TEXT NOT NULL CHECK (family IN ('openai', 'anthropic')),
  connection_id TEXT NOT NULL REFERENCES connections(connection_id),
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (task_id, role, family)
) STRICT;
INSERT INTO connection_assignments_next(task_id, role, family, connection_id, assigned_at)
  SELECT a.task_id, a.role, c.family, a.connection_id, a.assigned_at
  FROM connection_assignments a JOIN connections c ON c.connection_id = a.connection_id
  WHERE c.family IN ('openai', 'anthropic');
DROP TABLE connection_assignments;
ALTER TABLE connection_assignments_next RENAME TO connection_assignments;

-- Each second account's own usage windows, as its reader last wrote them. A row is one account's
-- reading and is never summed with another. A connection with no row has no reading.
CREATE TABLE connection_usage (
  connection_id TEXT PRIMARY KEY REFERENCES connections(connection_id),
  body TEXT NOT NULL CHECK (json_valid(body)),
  read_at TEXT NOT NULL
) STRICT;
