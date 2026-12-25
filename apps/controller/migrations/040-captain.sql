-- CrewKite Captain (ADR 0086). No settings row means Captain was never turned on, so a home that
-- never uses it holds two empty tables.
CREATE TABLE captain_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL CHECK (json_valid(body))
) STRICT;
CREATE TABLE captain_turns (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL CHECK (json_valid(body))
) STRICT;
