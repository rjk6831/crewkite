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

-- What each API turn cost, by the connection it ran on and the time it ended, so a month's spend
-- can be summed against a budget and the cap. connection_id and turn_id hold no foreign key on
-- purpose: like turn_usage, a row outlives its thread and its connection, so deleting a thread or
-- forgetting a connection never frees room under the cap. The rows start with every ended API turn
-- an earlier version recorded.
CREATE TABLE api_spend (
  turn_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  spend TEXT NOT NULL CHECK (json_valid(spend))
) STRICT;
-- A month's sum reads the turns that ended inside it.
CREATE INDEX api_spend_ended ON api_spend(ended_at);
INSERT INTO api_spend(turn_id, connection_id, ended_at, spend)
  SELECT id, json_extract(body, '$.connectionId'), json_extract(body, '$.endedAt'),
    json_extract(body, '$.spend')
  FROM chat_turns
  WHERE json_type(body, '$.connectionId') = 'text'
    AND json_type(body, '$.endedAt') = 'text'
    AND json_type(body, '$.spend') = 'object';

-- A second account's credit reading, written with the usage reading it came with. A row from
-- before this column has no credit reading, which reads as unknown.
ALTER TABLE connection_usage ADD COLUMN credits TEXT CHECK (credits IS NULL OR json_valid(credits));
