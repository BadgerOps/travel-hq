import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { BookingRepo } from "../../../src/server/repos/booking.js";
import { CardRepo } from "../../../src/server/repos/card.js";
import { DraftBookingRepo } from "../../../src/server/repos/draft-booking.js";
import { ImportReviewRepo } from "../../../src/server/repos/import-review.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { ForbiddenError, NotFoundError, ValidationError } from "../../../src/server/repos/base.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { seedMembers } from "../helpers/members.js";

/**
 * Issues #87 / #89: cancellation deadlines, refundability, and the card that
 * paid. The cross-household card rejection is the security-relevant half —
 * card ids are global, so the foreign key alone would let a booking point at
 * a neighbour's card and print that household's benefits on a travel packet.
 */

const ring = new Keyring("server-v1", { "server-v1": crypto.getRandomValues(new Uint8Array(32)) });
const owner: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const viewer: HouseholdContext = { householdId: "hh-a", userId: "u2", role: "viewer" };
const ownerB: HouseholdContext = { householdId: "hh-b", userId: "u3", role: "owner" };

const DEADLINE = "2026-10-07T00:00:00.000Z";

beforeEach(async () => {
  for (const table of [
    "draft_booking",
    "booking_person",
    "booking",
    "inbound_email",
    "card_perk",
    "card",
    "trip",
    "household",
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, id, now)
      .run();
  }
  await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
    .bind("t1", "hh-a", "Glacier", now)
    .run();
  await seedMembers(env.DB, [owner, viewer, ownerB]);
});

const bookings = (ctx: HouseholdContext = owner) => new BookingRepo(env.DB, ctx, ring);

type CreateInput = Parameters<BookingRepo["create"]>[0];

/**
 * Deliberately NOT `async`: an async wrapper that returns a rejected promise
 * leaves the inner rejection unhandled for a tick, which workerd reports as an
 * unhandled rejection even though `expect(...).rejects` catches the outer one.
 */
function stay(extra: Partial<CreateInput> = {}) {
  return bookings().create({
    tripId: "t1",
    kind: "lodging",
    title: "Lake McDonald Lodge",
    details: { propertyName: "Lake McDonald Lodge" },
    ...extra,
  });
}

describe("BookingRepo — cancellation facts", () => {
  it("stores a paired deadline, refundability and terms, and reads them back", async () => {
    const created = await stay({
      cancelBy: DEADLINE,
      cancelByTz: "America/Denver",
      refundability: "refundable",
      cancellationTerms: "  Free cancellation until 6 PM two days before arrival.  ",
    });
    expect(created).toMatchObject({
      cancelBy: DEADLINE,
      cancelByTz: "America/Denver",
      refundability: "refundable",
      cancellationTerms: "Free cancellation until 6 PM two days before arrival.",
      paidWithCardId: null,
    });
    const listed = await bookings().listByTrip("t1");
    expect(listed[0]).toMatchObject({ cancelBy: DEADLINE, refundability: "refundable" });
  });

  it("defaults every new field to null (not recorded)", async () => {
    expect(await stay()).toMatchObject({
      cancelBy: null,
      cancelByTz: null,
      refundability: null,
      cancellationTerms: null,
      paidWithCardId: null,
    });
  });

  it("rejects a deadline without its zone, and a zone without its deadline", async () => {
    await expect(stay({ cancelBy: DEADLINE })).rejects.toThrow(ValidationError);
    await expect(stay({ cancelByTz: "America/Denver" })).rejects.toThrow(ValidationError);
    await expect(stay({ cancelBy: DEADLINE, cancelByTz: "Mars/Olympus" })).rejects.toThrow(/IANA/);
    await expect(
      stay({ cancelBy: "2026-10-07 18:00", cancelByTz: "America/Denver" }),
    ).rejects.toThrow(/instant/);
  });

  it("enforces the pairing on the EFFECTIVE post-patch pair", async () => {
    const created = await stay({ cancelBy: DEADLINE, cancelByTz: "America/Denver" });
    await expect(bookings().update(created.id, { cancelByTz: null })).rejects.toThrow(
      ValidationError,
    );
    await expect(bookings().update(created.id, { cancelBy: null })).rejects.toThrow(
      ValidationError,
    );
    // Moving only the instant keeps the stored zone — still paired.
    const moved = await bookings().update(created.id, { cancelBy: "2026-10-06T00:00:00.000Z" });
    expect(moved).toMatchObject({
      cancelBy: "2026-10-06T00:00:00.000Z",
      cancelByTz: "America/Denver",
    });
    const cleared = await bookings().update(created.id, { cancelBy: null, cancelByTz: null });
    expect(cleared).toMatchObject({ cancelBy: null, cancelByTz: null });
  });

  it("rejects an unknown refundability and over-long terms", async () => {
    await expect(stay({ refundability: "maybe" as unknown as "refundable" })).rejects.toThrow(
      ValidationError,
    );
    await expect(stay({ cancellationTerms: "x".repeat(2001) })).rejects.toThrow(ValidationError);
    const created = await stay();
    await expect(
      bookings().update(created.id, { refundability: "sometimes" as unknown as "refundable" }),
    ).rejects.toThrow(ValidationError);
  });

  it("the CHECK constraint is the backstop for refundability", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO booking (id,household_id,trip_id,kind,title,refundability,created_at) VALUES (?,?,?,?,?,?,?)",
      )
        .bind("b-x", "hh-a", "t1", "other", "X", "maybe", new Date().toISOString())
        .run(),
    ).rejects.toThrow();
  });

  it("refuses a viewer", async () => {
    const created = await stay();
    await expect(
      bookings(viewer).update(created.id, { refundability: "non_refundable" }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe("BookingRepo — paid_with_card_id", () => {
  it("links a booking to a card in the same household", async () => {
    const card = await new CardRepo(env.DB, owner).createCard({ name: "Sapphire Reserve" });
    const created = await stay({ paidWithCardId: card.id });
    expect(created.paidWithCardId).toBe(card.id);

    const unlinked = await bookings().update(created.id, { paidWithCardId: null });
    expect(unlinked.paidWithCardId).toBeNull();
  });

  it("rejects another household's card on create with a 404, writing nothing", async () => {
    const foreign = await new CardRepo(env.DB, ownerB).createCard({ name: "Neighbour's Amex" });
    await expect(stay({ paidWithCardId: foreign.id })).rejects.toThrow(NotFoundError);
    await expect(stay({ paidWithCardId: foreign.id })).rejects.toThrow(
      "Card not found in this household",
    );
    expect(await bookings().listByTrip("t1")).toEqual([]);
  });

  it("rejects another household's card on update with a 404, leaving the stored card", async () => {
    const mine = await new CardRepo(env.DB, owner).createCard({ name: "Mine" });
    const foreign = await new CardRepo(env.DB, ownerB).createCard({ name: "Theirs" });
    const created = await stay({ paidWithCardId: mine.id });

    await expect(
      bookings().update(created.id, { paidWithCardId: foreign.id, title: "Renamed" }),
    ).rejects.toThrow(NotFoundError);

    const after = await bookings().findById(created.id);
    // The whole patch is refused, not just the card.
    expect(after).toMatchObject({ paidWithCardId: mine.id, title: "Lake McDonald Lodge" });
  });

  it("rejects an id that is no card at all with the same 404", async () => {
    await expect(stay({ paidWithCardId: "no-such-card" })).rejects.toThrow(NotFoundError);
  });

  it("the database refuses a cross-household card even when the repo is bypassed", async () => {
    const foreign = await new CardRepo(env.DB, ownerB).createCard({ name: "Theirs" });
    await expect(
      env.DB.prepare(
        "INSERT INTO booking (id,household_id,trip_id,kind,title,paid_with_card_id,created_at) VALUES (?,?,?,?,?,?,?)",
      )
        .bind("b-raw", "hh-a", "t1", "other", "Raw", foreign.id, new Date().toISOString())
        .run(),
    ).rejects.toThrow(/same household/);

    const created = await stay();
    await expect(
      env.DB.prepare("UPDATE booking SET paid_with_card_id = ? WHERE id = ?")
        .bind(foreign.id, created.id)
        .run(),
    ).rejects.toThrow(/same household/);
  });

  it("deleting the card forgets it on the booking instead of deleting the booking", async () => {
    const cards = new CardRepo(env.DB, owner);
    const card = await cards.createCard({ name: "Retired card" });
    const created = await stay({ paidWithCardId: card.id });
    await cards.deleteCard(card.id);
    const after = await bookings().findById(created.id);
    expect(after).toBeDefined();
    expect(after!.paidWithCardId).toBeNull();
  });
});

describe("CardRepo — travel protections", () => {
  it("stores and clears protections, treating blank text as not recorded", async () => {
    const repo = new CardRepo(env.DB, owner);
    const card = await repo.createCard({
      name: "Sapphire Reserve",
      rentalCdw: "primary",
      tripDelayTerms: "$500 after 6 hours",
      baggageTerms: "  ",
      benefitsPhone: "+1 (800) 555-0100",
    });
    expect(card).toMatchObject({
      rentalCdw: "primary",
      tripDelayTerms: "$500 after 6 hours",
      baggageTerms: null,
      benefitsPhone: "+1 (800) 555-0100",
    });

    const updated = await repo.updateCard(card.id, { rentalCdw: null, baggageTerms: "$100/day" });
    expect(updated).toMatchObject({
      rentalCdw: null,
      baggageTerms: "$100/day",
      tripDelayTerms: "$500 after 6 hours",
    });
    const [listed] = await repo.listWithPerks();
    expect(listed).toMatchObject({ baggageTerms: "$100/day", benefitsPhone: "+1 (800) 555-0100" });
  });

  it("rejects an unknown CDW level and a phone that is not a phone", async () => {
    const repo = new CardRepo(env.DB, owner);
    await expect(
      repo.createCard({ name: "X", rentalCdw: "tertiary" as unknown as "primary" }),
    ).rejects.toThrow(ValidationError);
    await expect(repo.createCard({ name: "X", benefitsPhone: "call me maybe" })).rejects.toThrow(
      ValidationError,
    );
  });
});

describe("imports carry cancellation facts onto the booking", () => {
  beforeEach(async () => {
    await env.DB.prepare(
      "INSERT INTO inbound_email (id,household_id,from_address,to_address,subject,raw,received_at) VALUES (?,?,?,?,?,?,?)",
    )
      .bind(
        "mail-1",
        "hh-a",
        "hotel@example.com",
        "trips@example.com",
        "Your stay",
        "raw",
        new Date().toISOString(),
      )
      .run();
  });

  it("stages them on the draft, lets a reviewer correct them, and accepts them into the booking", async () => {
    const drafts = DraftBookingRepo.forIngest(env.DB, "hh-a");
    const [draft] = await drafts.createMany([
      {
        inboundEmailId: "mail-1",
        ordinal: 0,
        kind: "lodging",
        title: "Lake McDonald Lodge",
        source: "ai",
        cancelBy: DEADLINE,
        cancelByTz: "America/Denver",
        refundability: "refundable",
        cancellationTerms: "Free cancellation until 48 hours before check-in.",
        extracted: { details: { propertyName: "Lake McDonald Lodge" } },
      },
    ]);
    expect(draft).toMatchObject({ cancelBy: DEADLINE, refundability: "refundable" });

    const pending = await new ImportReviewRepo(env.DB, owner, ring).listPending();
    expect(pending[0]).toMatchObject({
      cancelBy: DEADLINE,
      cancelByTz: "America/Denver",
      refundability: "refundable",
    });

    // A reviewer corrects the policy before accepting.
    const editor = new DraftBookingRepo(env.DB, owner);
    await expect(editor.update(draft!.id, { cancelByTz: null })).rejects.toThrow(ValidationError);
    await editor.update(draft!.id, { refundability: "credit_only" });

    await new ImportReviewRepo(env.DB, owner, ring).acceptIntoTrip([draft!.id], "t1");
    const [booking] = await bookings().listByTrip("t1");
    expect(booking).toMatchObject({
      cancelBy: DEADLINE,
      cancelByTz: "America/Denver",
      refundability: "credit_only",
      cancellationTerms: "Free cancellation until 48 hours before check-in.",
      paidWithCardId: null,
    });
  });

  it("refuses an unpaired deadline at draft creation", async () => {
    await expect(
      DraftBookingRepo.forIngest(env.DB, "hh-a").createMany([
        {
          inboundEmailId: "mail-1",
          ordinal: 0,
          kind: "other",
          title: "Tour",
          source: "ai",
          cancelBy: DEADLINE,
        },
      ]),
    ).rejects.toThrow(ValidationError);
  });

  it("degrades a legacy draft's unusable deadline to none instead of failing the accept", async () => {
    await env.DB.prepare(
      `INSERT INTO draft_booking (
         id, household_id, inbound_email_id, ordinal, kind, title, source,
         extracted_json, status, created_at, cancel_by, cancel_by_tz, refundability
       ) VALUES ('d-legacy', 'hh-a', 'mail-1', 0, 'other', 'Tour', 'ai', '{}', 'pending', ?, 'soon', NULL, 'non_refundable')`,
    )
      .bind(new Date().toISOString())
      .run();
    await new ImportReviewRepo(env.DB, owner, ring).acceptIntoTrip(["d-legacy"], "t1");
    const [booking] = await bookings().listByTrip("t1");
    expect(booking).toMatchObject({
      cancelBy: null,
      cancelByTz: null,
      refundability: "non_refundable",
    });
  });
});
