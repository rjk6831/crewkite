ALTER TABLE crew_settings ADD COLUMN solo_review INTEGER NOT NULL DEFAULT 1 CHECK (solo_review IN (0, 1));
