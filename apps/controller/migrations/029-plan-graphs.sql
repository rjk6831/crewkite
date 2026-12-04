-- One row per plan, with or without a recipe: the graph it runs, the rule that picked it and the
-- reason the person reads (ADR 0065). A plan is its orchestrator turn, as in slice_results, so a
-- second plan on one thread gets a row of its own. Deleting the thread for good deletes its rows.
-- graph_id is null where no catalog graph runs: a recipe run and the crew's steps. The contract
-- holds the catalog's IDs, so a new graph needs no change here. A pick before Run replaces the
-- row's pick, and Run writes the graph the plan starts with.
CREATE TABLE plan_graphs (
  orchestrator_turn_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES entities(id),
  task_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  graph_id TEXT,
  rule TEXT NOT NULL CHECK (rule IN ('recipe', 'crew', 'crew-steps', 'person')),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  picked_at TEXT NOT NULL,
  CHECK ((graph_id IS NULL) = (rule IN ('recipe', 'crew-steps')))
) STRICT;
-- A thread deleted for good takes its rows, found by this index.
CREATE INDEX plan_graphs_task ON plan_graphs(task_id);
