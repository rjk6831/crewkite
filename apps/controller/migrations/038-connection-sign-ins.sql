-- The sign-in epoch of each second account and the identity its client last reported (ADR 0075).
-- A sign-in to another identity in the same connection moves the epoch on, so the forecast stops
-- reading the history of the account before. Forget and add again is a new connection with no
-- row. No row reads as epoch 0, so the history each account holds today keeps its key, and an
-- account starts from the identity its connection already names. A second account that was
-- signed out at upgrade has no identity on record, so its next sign-in starts at epoch 0 whoever
-- signs in.
CREATE TABLE connection_sign_ins (
  connection_id TEXT PRIMARY KEY REFERENCES connections(connection_id),
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  identity TEXT NOT NULL
) STRICT;
INSERT INTO connection_sign_ins(connection_id, epoch, identity)
  SELECT connection_id, 0, json_extract(body, '$.identity') FROM connections
  WHERE json_type(body, '$.identity') = 'text';
