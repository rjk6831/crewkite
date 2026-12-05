-- One row per writing slice of a plan that ran (ADR 0066). The body is the slice record contract:
-- the checks the slice declared and where each stands, the base the slice stands on, a commit and
-- a digest of the thread copy's files, and what its merge left in the thread copy. The controller
-- writes the statuses from its own check runs, and a merge and Accept read them. A plan is named by
-- its orchestrator turn, since two plans in one thread may share a plan ID. The table starts empty:
-- a plan from before it declared nothing.
CREATE TABLE chat_plan_slices (
  task_id TEXT NOT NULL REFERENCES entities(id),
  orchestrator_turn_id TEXT NOT NULL,
  slice_id INTEGER NOT NULL CHECK (slice_id BETWEEN 1 AND 8),
  body TEXT NOT NULL CHECK (json_valid(body)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, orchestrator_turn_id, slice_id)
) STRICT;
