-- Optional geocoded coordinates for trip map pins and one-tap directions.
-- Additive and nullable so existing rows remain valid without backfill.
ALTER TABLE booking ADD COLUMN latitude REAL;
ALTER TABLE booking ADD COLUMN longitude REAL;
ALTER TABLE booking ADD COLUMN geocoded_at TEXT;
