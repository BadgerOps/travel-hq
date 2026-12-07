-- Per-household UTC daily counter for forward-address regenerations (#110).
-- Protects retired_forward_address from unbounded growth while serializing
-- concurrent rotation requests atomically via last_address claim matching.
CREATE TABLE forward_address_rotation (
  household_id TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  rotations INTEGER NOT NULL DEFAULT 0 CHECK (rotations >= 0),
  last_address TEXT,
  PRIMARY KEY (household_id, day)
);
