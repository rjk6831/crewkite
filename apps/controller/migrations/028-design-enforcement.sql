-- How a project's design system holds its threads. off: no design check runs. report: the check
-- records and shows findings, and nothing fails or waits on them. refuse: an open finding fails the
-- gate and refuses Accept until the person settles it. A project that saved a design system before
-- this column existed keeps refuse, the behaviour it already had. The controller writes report when
-- a project saves its first version.
ALTER TABLE design_systems ADD COLUMN enforcement TEXT NOT NULL DEFAULT 'refuse'
  CHECK (enforcement IN ('off', 'report', 'refuse'));

-- The project's Findings view reads every thread's findings newest first, by this index.
CREATE INDEX design_findings_project ON design_findings(project_id, created_at);
