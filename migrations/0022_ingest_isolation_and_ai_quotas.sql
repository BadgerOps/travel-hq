-- UTC daily counters; one atomic reservation enforces both time windows.
CREATE TABLE ai_usage (
  household_id TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  extractions INTEGER NOT NULL DEFAULT 0 CHECK (extractions >= 0),
  PRIMARY KEY (household_id, day)
);

-- Routing tombstones intentionally outlive household deletion. A retired
-- recipient must never become eligible for forwarding to the global fallback.
CREATE TABLE retired_forward_address (
  forward_address TEXT PRIMARY KEY,
  retired_at TEXT NOT NULL
);

-- The tombstone and address change commit or roll back together, including
-- competing rotations and any internal settings updates.
CREATE TRIGGER retire_household_forward_address
AFTER UPDATE OF forward_address ON household_settings
WHEN OLD.forward_address IS NOT NULL
 AND OLD.forward_address IS NOT NEW.forward_address
BEGIN
  INSERT OR IGNORE INTO retired_forward_address (forward_address, retired_at)
  VALUES (OLD.forward_address, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;
