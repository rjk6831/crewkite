-- The monthly budget the person set on one API connection, in millionths of a US dollar, the unit
-- turn spend uses. A connection with no row has no budget, which is a valid state. CrewKite never
-- reads or sets a budget at the provider.
CREATE TABLE api_budgets (
  connection_id TEXT PRIMARY KEY REFERENCES connections(connection_id),
  usd_micros INTEGER NOT NULL CHECK (usd_micros > 0),
  updated_at TEXT NOT NULL
) STRICT;

-- The one monthly cap over every API connection together. No row means no cap.
CREATE TABLE api_budget_cap (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  usd_micros INTEGER NOT NULL CHECK (usd_micros > 0),
  updated_at TEXT NOT NULL
) STRICT;

-- A second account's credit reading, written with the usage reading it came with. A row from
-- before this column has no credit reading, which reads as unknown.
ALTER TABLE connection_usage ADD COLUMN credits TEXT CHECK (credits IS NULL OR json_valid(credits));
