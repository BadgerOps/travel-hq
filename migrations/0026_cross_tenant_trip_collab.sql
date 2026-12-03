-- Issue #96 (closes epic #85): cross-tenant trip collaboration between
-- households, and the per-item Private <-> Shared slider.
--
-- THE MODEL. A trip still belongs to exactly one household (trip.household_id,
-- "the trip household"). Another household can be invited onto it as a
-- COLLABORATING HOUSEHOLD (trip_collaborator_household) with a role of
-- `contributor` (may add its own bookings and decision options) or `viewer`.
--
-- Every booking and decision option on the trip keeps household_id = the trip
-- household -- so every existing trip-scoped query still finds it -- and gains
-- owner_household_id: WHOSE row it is. Rows are private to their owner by
-- default; an owner may slide one to `shared`, and then separately opt in to
-- sharing its cost (share_cost) and its confirmation number
-- (share_confirmation). The repositories filter every read on
--   owner_household_id = <caller household> OR visibility = 'shared'
-- and strip cost/points/card/confirmation fields the owner did not opt into.
--
-- What this migration enforces structurally (the repositories enforce the
-- same rules first; these are the backstop for any other write path):
--   * owner_household_id is never NULL after insert, never changes, and is
--     either the trip household or a household collaborating on that trip;
--   * a private row never carries share flags;
--   * a card linked to a booking belongs to the booking's OWNER household --
--     a collaborating household can link its own card to its own booking on
--     somebody else's trip, and still nobody can link anybody else's card;
--   * a trip can never be "shared" with the household that owns it.

-- ---------------------------------------------------------------------------
-- Collaborating households
-- ---------------------------------------------------------------------------
CREATE TABLE trip_collaborator_household (
  trip_id             TEXT NOT NULL REFERENCES trip(id) ON DELETE CASCADE,
  household_id        TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  role                TEXT NOT NULL CHECK (role IN ('contributor','viewer')),
  invited_by_user_id  TEXT REFERENCES user(id) ON DELETE SET NULL,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (trip_id, household_id)
);
CREATE INDEX idx_trip_collaborator_household_household
  ON trip_collaborator_household(household_id, trip_id);

CREATE TRIGGER trip_collaborator_household_not_owner_insert
BEFORE INSERT ON trip_collaborator_household
WHEN EXISTS (SELECT 1 FROM trip WHERE trip.id = NEW.trip_id AND trip.household_id = NEW.household_id)
BEGIN
  SELECT RAISE(ABORT, 'a trip cannot be shared with the household that owns it');
END;

CREATE TRIGGER trip_collaborator_household_not_owner_update
BEFORE UPDATE OF trip_id, household_id ON trip_collaborator_household
WHEN EXISTS (SELECT 1 FROM trip WHERE trip.id = NEW.trip_id AND trip.household_id = NEW.household_id)
BEGIN
  SELECT RAISE(ABORT, 'a trip cannot be shared with the household that owns it');
END;

-- ---------------------------------------------------------------------------
-- Single-use household invite links
-- ---------------------------------------------------------------------------
-- Same hardening as 0023's `invite`: the 256-bit token is returned ONCE (as a
-- /trip-invite#<token> fragment link, so it never reaches an HTTP log) and
-- only its SHA-256 is stored, so a D1 export is not a pile of live links.
-- claim_id is written by the ONE redemption whose compare-and-set won; every
-- later statement of that redemption batch is conditioned on it, so a losing
-- concurrent attempt writes nothing.
CREATE TABLE trip_collaborator_invite (
  id                        TEXT PRIMARY KEY,
  trip_id                   TEXT NOT NULL REFERENCES trip(id) ON DELETE CASCADE,
  role                      TEXT NOT NULL CHECK (role IN ('contributor','viewer')),
  token_hash                TEXT NOT NULL UNIQUE,
  claim_id                  TEXT,
  invited_by_user_id        TEXT REFERENCES user(id) ON DELETE SET NULL,
  expires_at                TEXT NOT NULL,
  accepted_at               TEXT,
  accepted_by_household_id  TEXT REFERENCES household(id) ON DELETE SET NULL,
  revoked_at                TEXT,
  created_at                TEXT NOT NULL,
  CHECK ((accepted_at IS NULL) = (claim_id IS NULL))
);
CREATE INDEX idx_trip_collaborator_invite_trip ON trip_collaborator_invite(trip_id);

-- ---------------------------------------------------------------------------
-- Per-trip data key
-- ---------------------------------------------------------------------------
-- Used ONLY for the confirmation numbers of bookings whose owner explicitly
-- set visibility = 'shared' AND share_confirmation = 1. Wrapped under the
-- server KEK with AAD bound to the trip id and version (never derived from,
-- and never exposing, any household DEK). Ciphertext sealed with it is a
-- `t1.` envelope whose AAD binds trip id + booking id + field, so it cannot be
-- replayed onto another booking or another trip. Un-sharing re-seals the
-- value under the owner household's DEK immediately.
CREATE TABLE trip_key (
  trip_id      TEXT PRIMARY KEY REFERENCES trip(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  wrapped_dek  TEXT NOT NULL,
  kek_id       TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- booking: owner + Private/Shared slider
-- ---------------------------------------------------------------------------
ALTER TABLE booking ADD COLUMN owner_household_id TEXT REFERENCES household(id) ON DELETE CASCADE;
ALTER TABLE booking ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
  CHECK (visibility IN ('private','shared'));
ALTER TABLE booking ADD COLUMN share_cost INTEGER NOT NULL DEFAULT 0 CHECK (share_cost IN (0,1));
ALTER TABLE booking ADD COLUMN share_confirmation INTEGER NOT NULL DEFAULT 0
  CHECK (share_confirmation IN (0,1));

-- Every existing booking was written by, and belongs to, its trip household.
UPDATE booking SET owner_household_id = household_id WHERE owner_household_id IS NULL;
CREATE INDEX idx_booking_owner_household ON booking(owner_household_id, trip_id);

-- Writers that predate this column (email import, decision promotion in older
-- code) insert without it: default it to the trip household, i.e. exactly
-- what it meant before collaboration existed.
CREATE TRIGGER booking_owner_household_default
AFTER INSERT ON booking
WHEN NEW.owner_household_id IS NULL
BEGIN
  UPDATE booking SET owner_household_id = NEW.household_id WHERE id = NEW.id;
END;

CREATE TRIGGER booking_owner_household_valid_insert
BEFORE INSERT ON booking
WHEN NEW.owner_household_id IS NOT NULL
 AND NEW.owner_household_id <> NEW.household_id
 AND NOT EXISTS (
   SELECT 1 FROM trip_collaborator_household c
    WHERE c.trip_id = NEW.trip_id AND c.household_id = NEW.owner_household_id
 )
BEGIN
  SELECT RAISE(ABORT, 'owner_household_id must be the trip household or a collaborating household');
END;

-- Ownership is permanent: NOT NULL once set, and never reassigned.
CREATE TRIGGER booking_owner_household_immutable
BEFORE UPDATE OF owner_household_id ON booking
WHEN OLD.owner_household_id IS NOT NULL
 AND NEW.owner_household_id IS NOT OLD.owner_household_id
BEGIN
  SELECT RAISE(ABORT, 'owner_household_id cannot be changed');
END;

CREATE TRIGGER booking_private_has_no_share_flags_insert
BEFORE INSERT ON booking
WHEN NEW.visibility = 'private' AND (NEW.share_cost <> 0 OR NEW.share_confirmation <> 0)
BEGIN
  SELECT RAISE(ABORT, 'a private booking cannot share its cost or confirmation');
END;

CREATE TRIGGER booking_private_has_no_share_flags_update
BEFORE UPDATE OF visibility, share_cost, share_confirmation ON booking
WHEN NEW.visibility = 'private' AND (NEW.share_cost <> 0 OR NEW.share_confirmation <> 0)
BEGIN
  SELECT RAISE(ABORT, 'a private booking cannot share its cost or confirmation');
END;

-- Replace 0024's card triggers: the card must belong to the booking's OWNER
-- household. COALESCE covers the instant between INSERT and the default
-- trigger above, where the owner is (by definition) the trip household.
DROP TRIGGER booking_paid_with_card_same_household_insert;
DROP TRIGGER booking_paid_with_card_same_household_update;

CREATE TRIGGER booking_paid_with_card_same_household_insert
BEFORE INSERT ON booking
WHEN NEW.paid_with_card_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM card
    WHERE card.id = NEW.paid_with_card_id
      AND card.household_id = COALESCE(NEW.owner_household_id, NEW.household_id)
 )
BEGIN
  SELECT RAISE(ABORT, 'paid_with_card_id must reference a card in the same household as the booking owner');
END;

CREATE TRIGGER booking_paid_with_card_same_household_update
BEFORE UPDATE OF paid_with_card_id, household_id, owner_household_id ON booking
WHEN NEW.paid_with_card_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM card
    WHERE card.id = NEW.paid_with_card_id
      AND card.household_id = COALESCE(NEW.owner_household_id, NEW.household_id)
 )
BEGIN
  SELECT RAISE(ABORT, 'paid_with_card_id must reference a card in the same household as the booking owner');
END;

-- One-off claim for a multi-statement write that must be all-or-nothing:
-- an atomic duplicate merge, and the revocation + re-seal when a household
-- leaves or is removed. The batch's first statement writes the claim ONLY if
-- every row involved is still exactly as the operation read it (and the
-- caller's access still holds); every later statement requires it, and the
-- last statement removes it. A lost race therefore writes nothing at all.
CREATE TABLE write_claim (
  id            TEXT PRIMARY KEY,
  household_id  TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('duplicate_merge','collaborator_revoke','decision_reopen')),
  subject_id    TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- decision_option: owner + Private/Shared slider
-- ---------------------------------------------------------------------------
ALTER TABLE decision_option ADD COLUMN owner_household_id TEXT REFERENCES household(id) ON DELETE CASCADE;
ALTER TABLE decision_option ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
  CHECK (visibility IN ('private','shared'));
ALTER TABLE decision_option ADD COLUMN share_cost INTEGER NOT NULL DEFAULT 0 CHECK (share_cost IN (0,1));

UPDATE decision_option SET owner_household_id = household_id WHERE owner_household_id IS NULL;
CREATE INDEX idx_decision_option_owner_household ON decision_option(owner_household_id);

CREATE TRIGGER decision_option_owner_household_default
AFTER INSERT ON decision_option
WHEN NEW.owner_household_id IS NULL
BEGIN
  UPDATE decision_option SET owner_household_id = NEW.household_id WHERE id = NEW.id;
END;

CREATE TRIGGER decision_option_owner_household_valid_insert
BEFORE INSERT ON decision_option
WHEN NEW.owner_household_id IS NOT NULL
 AND NEW.owner_household_id <> NEW.household_id
 AND NOT EXISTS (
   SELECT 1 FROM decision_group g
     JOIN trip_collaborator_household c ON c.trip_id = g.trip_id
    WHERE g.id = NEW.group_id AND c.household_id = NEW.owner_household_id
 )
BEGIN
  SELECT RAISE(ABORT, 'owner_household_id must be the trip household or a collaborating household');
END;

CREATE TRIGGER decision_option_owner_household_immutable
BEFORE UPDATE OF owner_household_id ON decision_option
WHEN OLD.owner_household_id IS NOT NULL
 AND NEW.owner_household_id IS NOT OLD.owner_household_id
BEGIN
  SELECT RAISE(ABORT, 'owner_household_id cannot be changed');
END;

CREATE TRIGGER decision_option_private_has_no_share_cost_insert
BEFORE INSERT ON decision_option
WHEN NEW.visibility = 'private' AND NEW.share_cost <> 0
BEGIN
  SELECT RAISE(ABORT, 'a private option cannot share its cost');
END;

CREATE TRIGGER decision_option_private_has_no_share_cost_update
BEFORE UPDATE OF visibility, share_cost ON decision_option
WHEN NEW.visibility = 'private' AND NEW.share_cost <> 0
BEGIN
  SELECT RAISE(ABORT, 'a private option cannot share its cost');
END;
