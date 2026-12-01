-- UTC daily counters; one atomic reservation enforces both time windows.
CREATE TABLE ai_usage (
  household_id TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  extractions INTEGER NOT NULL DEFAULT 0 CHECK (extractions >= 0),
  PRIMARY KEY (household_id, day)
);
