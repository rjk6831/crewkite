-- Long run records its catalog pick and looks up feature attempts in the recipe run history.
ALTER TABLE plan_graphs RENAME TO old_plan_graphs;
DROP INDEX plan_graphs_task;
CREATE TABLE plan_graphs (
  orchestrator_turn_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES entities(id),
  task_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  graph_id TEXT,
  rule TEXT NOT NULL CHECK (rule IN ('recipe', 'crew', 'crew-steps', 'person', 'feature-loop')),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  picked_at TEXT NOT NULL,
  CHECK ((graph_id IS NULL) = (rule IN ('recipe', 'crew-steps')))
) STRICT;
INSERT INTO plan_graphs SELECT * FROM old_plan_graphs;
DROP TABLE old_plan_graphs;
CREATE INDEX plan_graphs_task ON plan_graphs(task_id);
CREATE INDEX recipe_runs_feature ON
  recipe_runs(recipe_id, json_extract(body,'$.feature.key'), started_at, id)
  WHERE json_extract(body,'$.feature.key') IS NOT NULL;
