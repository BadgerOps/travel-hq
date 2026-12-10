import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { BookingRepo } from "../../../src/server/repos/booking.js";
import { DuplicateRepo } from "../../../src/server/repos/duplicates.js";
import { HouseholdCipher, Keyring } from "../../../src/server/crypto/envelope.js";
import type { DataKey, DataKeySource } from "../../../src/server/crypto/envelope.js";
import { HouseholdKeyStore } from "../../../src/server/repos/household-key.js";
import { ConflictError } from "../../../src/server/repos/base.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import type { CreateBookingInput } from "../../../src/server/repos/booking.js";
import { seedMembers } from "../helpers/members.js";

// Issue #95 review finding 1: merging duplicates moves a v2 confirmation
// number onto the keeper, which requires opening it under the source row's
// AAD and re-sealing it under the keeper's. If either step fails, the merge
// must abort BEFORE its batch runs — carrying the source ciphertext over and
// deleting the source row would leave a value whose AAD names a row that no
// longer exists, unrecoverable forever.

const ring = new Keyring("server-v1", { "server-v1": crypto.getRandomValues(new Uint8Array(32)) });
const ctx: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };

/** The real D1 key store, with switchable failures on either path. */
class FlakyKeys implements DataKeySource {
  failOpen = false;
  failSeal = false;
  private readonly real = new HouseholdKeyStore(env.DB, "hh-a", ring);
  active(): Promise<DataKey> {
    return this.failSeal
      ? Promise.reject(new Error("injected: active DEK unavailable"))
      : this.real.active();
  }
  byVersion(version: number): Promise<DataKey> {
    return this.failOpen
      ? Promise.reject(new Error("injected: DEK lookup failed"))
      : this.real.byVersion(version);
  }
}

class FlakyDuplicateRepo extends DuplicateRepo {
  constructor(private readonly keys: FlakyKeys) {
    super(env.DB, ctx, ring);
  }
  protected override householdCipher(): HouseholdCipher {
    return new HouseholdCipher("hh-a", ring, this.keys);
  }
}

function flight(over: Partial<CreateBookingInput> = {}): CreateBookingInput {
  return {
    tripId: "t1",
    kind: "flight",
    title: "Delta 1423 SEA-JFK",
    startsAt: "2026-09-04T14:30:00.000Z",
    startsAtTz: "America/Los_Angeles",
    details: { carrier: "Delta", flightNumber: "1423", originIata: "sea", destinationIata: "jfk" },
    ...over,
  };
}

async function snapshot() {
  const [booking, people, drafts] = await Promise.all([
    env.DB.prepare("SELECT * FROM booking ORDER BY id").all(),
    env.DB.prepare("SELECT * FROM booking_person ORDER BY booking_id, person_id").all(),
    env.DB.prepare("SELECT * FROM draft_booking ORDER BY id").all(),
  ]);
  return { booking: booking.results, people: people.results, drafts: drafts.results };
}

beforeEach(async () => {
  for (const table of [
    "draft_booking",
    "booking_person",
    "booking",
    "trip",
    "household_key",
    "household",
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
    .bind("hh-a", "A", now)
    .run();
  await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
    .bind("t1", "hh-a", "Tokyo", now)
    .run();
  await seedMembers(env.DB, [ctx]);
});

async function seed() {
  const bookings = new BookingRepo(env.DB, ctx, ring);
  const keep = await bookings.create(flight({ title: "Delta 1423" }));
  const dup = await bookings.create(
    flight({ title: "DL1423", confirmationNumber: "HX7T2Q", location: "SEA" }),
  );
  return { bookings, keep, dup };
}

describe("DuplicateRepo.merge with an un-movable v2 confirmation", () => {
  for (const [label, arm] of [
    ["the source key lookup fails", (k: FlakyKeys) => (k.failOpen = true)],
    ["sealing for the keeper fails", (k: FlakyKeys) => (k.failSeal = true)],
  ] as const) {
    it(`aborts with zero mutations when ${label}, and a retry then succeeds`, async () => {
      const { bookings, keep, dup } = await seed();
      const before = await snapshot();
      const keys = new FlakyKeys();
      arm(keys);

      await expect(new FlakyDuplicateRepo(keys).merge("t1", keep.id, [dup.id])).rejects.toThrow(
        ConflictError,
      );

      // Nothing moved, nothing deleted, nothing re-pointed.
      expect(await snapshot()).toEqual(before);
      expect(await bookings.revealConfirmation(dup.id)).toBe("HX7T2Q");
      expect(await bookings.revealConfirmation(keep.id)).toBeNull();

      // The transient failure clears; the same merge now goes through and the
      // confirmation is readable on the keeper.
      keys.failOpen = false;
      keys.failSeal = false;
      const merged = await new FlakyDuplicateRepo(keys).merge("t1", keep.id, [dup.id]);
      expect(merged.location).toBe("SEA");
      expect(await bookings.revealConfirmation(keep.id)).toBe("HX7T2Q");
      expect((await bookings.listByTrip("t1")).map((b) => b.id)).toEqual([keep.id]);
    });
  }

  it("aborts with zero mutations when the source envelope is corrupt", async () => {
    const { keep, dup } = await seed();
    await env.DB.prepare(
      "UPDATE booking SET confirmation_number = 'v2.1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB' WHERE id = ?",
    )
      .bind(dup.id)
      .run();
    const before = await snapshot();
    await expect(
      new DuplicateRepo(env.DB, ctx, ring).merge("t1", keep.id, [dup.id]),
    ).rejects.toThrow(ConflictError);
    expect(await snapshot()).toEqual(before);
    expect(before.booking.map((b) => (b as { id: string }).id).sort()).toEqual(
      [keep.id, dup.id].sort(),
    );
  });

  it("still carries a legacy v1 confirmation verbatim (no AAD to rebind)", async () => {
    const { bookings, keep, dup } = await seed();
    await env.DB.prepare("UPDATE booking SET confirmation_number = ? WHERE id = ?")
      .bind(await ring.encrypt("LEGACY1"), dup.id)
      .run();
    const keys = new FlakyKeys();
    keys.failOpen = true;
    keys.failSeal = true;
    await new FlakyDuplicateRepo(keys).merge("t1", keep.id, [dup.id]).catch(() => undefined);
    // v1 needs no DEK: the batch ran even with every DEK path failing. (The
    // final toBooking() read may still fail on the injected cipher; the
    // stored result is what matters.)
    expect(await bookings.revealConfirmation(keep.id)).toBe("LEGACY1");
  });
});
