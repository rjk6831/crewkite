-- A removed project takes its usage samples. Keep only the finish time that a provider reading
-- must cover before it can admit another turn. Registered projects supply their own floor.
CREATE TABLE removed_project_usage_floors (
  family TEXT PRIMARY KEY CHECK (family IN ('openai', 'anthropic', 'google')),
  ended_at TEXT NOT NULL
) STRICT;
