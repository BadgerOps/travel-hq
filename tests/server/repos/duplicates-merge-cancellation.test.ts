import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { BookingRepo } from "../../../src/server/repos/booking.js";
import type { CreateBookingInput } from "../../../src/server/repos/booking.js";
import { CardRepo } from "../../../src/server/repos/card.js";
import { DuplicateRepo } from "../../../src/server/repos/duplicates.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { seedMembers } from "../helpers/members.js";

/**
 * Review finding #3: merging two imports of one reservation must not lose
 * the cancellation facts or the paying card. Fill-the-blanks, keeper first,
 * in both directions; the deadline moves as a pair; and an invalid source
 * value stays behind rather than aborting the merge.
 */

const ring = new Keyring("server-v1", { "server-v1": crypto.getRandomValues(new Uint8Array(32)) });
const owner: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };

const bookings = () => new BookingRepo(env.DB, owner, ring);
const duplicates = () => new DuplicateRepo(env.DB, owner, ring);

beforeEach(async () => {
  for (const table of ["booking_person", "booking", "card_perk", "card", "trip", "household"]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
    .bind("hh-a", "A", now)
    .run();
  await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
    .bind("t1", "hh-a", "Glacier", now)
    .run();
  await seedMembers(env.DB, [owner]);
});

function tour(extra: Partial<CreateBookingInput> = {}) {
  return bookings().create({
    tripId: "t1",
    kind: "other",
    title: "Red Bus tour",
    startsAt: "2026-10-09T19:30:00.000Z",
    startsAtTz: "America/Denver",
    details: {},
    ...extra,
  });
}

const FULL = {
  cancelBy: "2026-10-07T00:00:00.000Z",
  cancelByTz: "America/Denver",
  refundability: "refundable" as const,
  cancellationTerms: "Free cancellation until 6 PM two days before.",
};

describe("DuplicateRepo.merge — cancellation and payment card", () => {
  it("fills a bare keeper from the merged row", async () => {
    const card = await new CardRepo(env.DB, owner).createCard({ name: "Reserve" });
    const keeper = await tour();
    const source = await tour({ ...FULL, paidWithCardId: card.id });
    const merged = await duplicates().merge("t1", keeper.id, [source.id]);
    expect(merged).toMatchObject({ id: keeper.id, ...FULL, paidWithCardId: card.id });
  });

  it("keeps a full keeper's values when the merged row is bare (the other direction)", async () => {
    const card = await new CardRepo(env.DB, owner).createCard({ name: "Reserve" });
    const keeper = await tour({ ...FULL, paidWithCardId: card.id });
    const source = await tour();
    const merged = await duplicates().merge("t1", keeper.id, [source.id]);
    expect(merged).toMatchObject({ ...FULL, paidWithCardId: card.id });
  });

  it("lets the keeper win every conflict, and moves the deadline as a pair", async () => {
    const cards = new CardRepo(env.DB, owner);
    const mine = await cards.createCard({ name: "Keeper card" });
    const theirs = await cards.createCard({ name: "Source card" });
    const keeper = await tour({
      cancelBy: "2026-10-06T00:00:00.000Z",
      cancelByTz: "America/New_York",
      refundability: "credit_only",
      cancellationTerms: "Credit only.",
      paidWithCardId: mine.id,
    });
    const source = await tour({ ...FULL, paidWithCardId: theirs.id });
    const merged = await duplicates().merge("t1", keeper.id, [source.id]);
    expect(merged).toMatchObject({
      cancelBy: "2026-10-06T00:00:00.000Z",
      cancelByTz: "America/New_York",
      refundability: "credit_only",
      cancellationTerms: "Credit only.",
      paidWithCardId: mine.id,
    });
  });

  it("fills only the blanks, field by field", async () => {
    const keeper = await tour({ refundability: "non_refundable" });
    const source = await tour({ ...FULL });
    const merged = await duplicates().merge("t1", keeper.id, [source.id]);
    expect(merged).toMatchObject({
      refundability: "non_refundable",
      cancelBy: FULL.cancelBy,
      cancelByTz: FULL.cancelByTz,
      cancellationTerms: FULL.cancellationTerms,
    });
  });

  it("leaves an invalid legacy source value behind instead of aborting", async () => {
    const keeper = await tour();
    const source = await tour();
    await env.DB.prepare(
      "UPDATE booking SET cancel_by = 'soon', cancel_by_tz = 'America/Denver' WHERE id = ?",
    )
      .bind(source.id)
      .run();
    const merged = await duplicates().merge("t1", keeper.id, [source.id]);
    expect(merged).toMatchObject({ cancelBy: null, cancelByTz: null });
    expect(await bookings().findById(source.id)).toBeUndefined();
  });
});
