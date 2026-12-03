-- Issues #87 and #89 (part 1): the free-cancellation radar, refundability,
-- card-linked bookings, and the travel protections a card carries.
--
-- Every column is nullable: no existing booking has a known cancellation
-- deadline or payment card, and "unknown" must stay distinguishable from a
-- recorded answer.

-- A cancellation deadline is an INSTANT plus the IANA zone the property or
-- carrier stated it in, paired exactly like starts_at/starts_at_tz:
-- "free cancellation until 6 PM local time on Oct 7" is meaningless without
-- the zone. BookingRepo/DraftBookingRepo enforce the pairing (both or
-- neither) because a CHECK cannot validate an IANA zone name.
ALTER TABLE booking ADD COLUMN cancel_by TEXT;
ALTER TABLE booking ADD COLUMN cancel_by_tz TEXT;
ALTER TABLE booking ADD COLUMN refundability TEXT
  CHECK (refundability IS NULL OR refundability IN ('refundable','credit_only','non_refundable'));
ALTER TABLE booking ADD COLUMN cancellation_terms TEXT;
-- SET NULL, not CASCADE: deleting a card from the portfolio must never take
-- a booking with it. The booking simply forgets which card paid for it.
ALTER TABLE booking ADD COLUMN paid_with_card_id TEXT
  REFERENCES card(id) ON DELETE SET NULL;

CREATE INDEX idx_booking_cancel_by
  ON booking(household_id, cancel_by)
  WHERE cancel_by IS NOT NULL;
CREATE INDEX idx_booking_paid_with_card
  ON booking(paid_with_card_id)
  WHERE paid_with_card_id IS NOT NULL;

-- The foreign key proves the card exists, not that it is THIS household's.
-- BookingRepo rejects a foreign card id with a 404 before writing; these
-- triggers are the structural backstop for any write path that does not go
-- through it (an import batch, a future migration, a hand-run statement).
CREATE TRIGGER booking_paid_with_card_same_household_insert
BEFORE INSERT ON booking
WHEN NEW.paid_with_card_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM card
    WHERE card.id = NEW.paid_with_card_id
      AND card.household_id = NEW.household_id
 )
BEGIN
  SELECT RAISE(ABORT, 'paid_with_card_id must reference a card in the same household');
END;

CREATE TRIGGER booking_paid_with_card_same_household_update
BEFORE UPDATE OF paid_with_card_id, household_id ON booking
WHEN NEW.paid_with_card_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM card
    WHERE card.id = NEW.paid_with_card_id
      AND card.household_id = NEW.household_id
 )
BEGIN
  SELECT RAISE(ABORT, 'paid_with_card_id must reference a card in the same household');
END;

-- Extraction stages the same cancellation facts on the review draft, so the
-- accept can carry them onto the booking it creates.
ALTER TABLE draft_booking ADD COLUMN cancel_by TEXT;
ALTER TABLE draft_booking ADD COLUMN cancel_by_tz TEXT;
ALTER TABLE draft_booking ADD COLUMN refundability TEXT
  CHECK (refundability IS NULL OR refundability IN ('refundable','credit_only','non_refundable'));
ALTER TABLE draft_booking ADD COLUMN cancellation_terms TEXT;

-- Card travel protections. Still no sensitive card data (no PAN, no last4):
-- these are the published benefit terms and the issuer's benefits hotline,
-- which is exactly what a traveller needs on paper when a flight is delayed.
ALTER TABLE card ADD COLUMN rental_cdw TEXT
  CHECK (rental_cdw IS NULL OR rental_cdw IN ('primary','secondary','none'));
ALTER TABLE card ADD COLUMN trip_delay_terms TEXT;
ALTER TABLE card ADD COLUMN baggage_terms TEXT;
ALTER TABLE card ADD COLUMN benefits_phone TEXT;

-- The radar's one-click "decide by" reminder needs an identity that is not its
-- label: two bookings can share a title and a formatted deadline (even on
-- different trips), and two tabs or two family members can press the button
-- at once. The key names the booking AND the exact deadline instant, so a
-- moved deadline earns a fresh reminder while a repeat press returns the
-- existing one. Uniqueness is enforced here, atomically, per household.
ALTER TABLE checklist_item ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX idx_checklist_item_dedupe_key
  ON checklist_item(household_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
