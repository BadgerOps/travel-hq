-- Partial index on booking(starts_at, id) for 5-minute notification cron sweeps.
--
-- NotificationRepo.findDueReminders and NotificationDigestRepo.findEntries both
-- filter booking by a starts_at range without a leading trip_id or household_id
-- equality predicate, while sharing the exact active-booking predicates below.
-- Indexing (starts_at, id) under those predicates switches both queries from a
-- full table scan (SCAN b) to an index range search.
CREATE INDEX IF NOT EXISTS idx_booking_starts_at_active
  ON booking(starts_at, id)
  WHERE starts_at IS NOT NULL
    AND status != 'cancelled'
    AND owner_household_id = household_id;
