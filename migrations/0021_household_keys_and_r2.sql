-- Issue #95: per-household data keys, and private R2 storage for raw mail.
--
-- TWO-TIER KEYS. Until now every sealed column in every household was
-- encrypted directly under the one server key ring (ENCRYPTION_KEY), with no
-- additional authenticated data: a `v1.` envelope copied from household A's
-- passport column into household B's -- or from one booking row into another
-- -- decrypted cleanly wherever it landed. From this migration on:
--
--   * The ENCRYPTION_KEY ring is a KEY-ENCRYPTION KEY (KEK). It never seals
--     user data directly again; it only wraps data keys.
--   * Each household gets its own random 256-bit DATA-ENCRYPTION KEY (DEK),
--     stored here wrapped (AES-GCM) under the KEK. The wrap is itself bound to
--     the household id and version as AAD, so a wrapped DEK row copied to
--     another household refuses to unwrap.
--   * New ciphertext is a `v2.<dek-version>.<iv>.<ct>` envelope sealed under
--     the household DEK with AAD
--         v2|household:<household id>|<table>:<row id>:<field>
--     so a v2 value only opens in the exact household, table, row and column
--     it was written for.
--
-- `v1.` envelopes already in D1 keep decrypting through the KEK ring exactly
-- as before (src/server/crypto/envelope.ts HouseholdCipher.open). No backfill
-- is needed or attempted: a migration has no access to the key ring, and the
-- two formats coexist indefinitely.
--
-- `version` exists so a household's DEK can be rotated without a flag day:
-- the highest version is the one new data is sealed with, and every envelope
-- names the version it needs. `kek_id` names the ring entry that wrapped this
-- row, so a KEK rotation can find the rows still wrapped under a retiring key.
CREATE TABLE household_key (
  household_id  TEXT    NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL CHECK (version >= 1),
  kek_id        TEXT    NOT NULL,
  -- `<iv>.<ciphertext+tag>`, base64url, of the 32 raw DEK bytes.
  wrapped_dek   TEXT    NOT NULL,
  created_at    TEXT    NOT NULL,
  PRIMARY KEY (household_id, version)
);

-- PRIVATE R2 FOR RAW MAIL. A forwarded confirmation is up to a megabyte of the
-- densest personal data the product holds. New messages are sealed with the
-- household DEK and written to the private BLOBS bucket under
-- tenants/<household id>/inbound-email/<inbound email id>; this column holds
-- that object key and `raw` stays ''. NULL means the message (if any) is in
-- `raw` -- every row written before this migration, plus any row written by a
-- path that had no bucket binding -- and is read exactly as before.
--
-- The retention sweep deletes the object first and then clears this column,
-- so a cleared column always means the object is gone (or never existed).
ALTER TABLE inbound_email ADD COLUMN raw_r2_key TEXT;
