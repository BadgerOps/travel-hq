-- Covering partial index for the hourly orphan blob sweep's batched
-- `WHERE raw_r2_key IS NOT NULL AND raw_r2_key IN (...)` lookup
-- (InboundEmailRepo.referencedBlobKeys), avoiding full table scans on
-- inbound_email.
CREATE INDEX idx_inbound_email_raw_r2_key
  ON inbound_email(raw_r2_key, household_id, id)
  WHERE raw_r2_key IS NOT NULL;
