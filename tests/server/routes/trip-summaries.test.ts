import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import type { Principal } from "../../../src/server/auth.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { BookingRepo } from "../../../src/server/repos/booking.js";
import { CollaborativeTripRepo } from "../../../src/server/repos/collaborative-trip.js";
import { TripRepo, type Trip } from "../../../src/server/repos/trip.js";
import type { TripSummariesResponse } from "../../../src/server/routes/trips.js";

const ring = new Keyring("summaries-test", {
  "summaries-test": crypto.getRandomValues(new Uint8Array(32)),
});

const USERS = {
  aOwner: { id: "u-a-owner", email: "a-owner@example.com", household: "hh-a", role: "owner" },
  aViewer: { id: "u-a-viewer", email: "a-viewer@example.com", household: "hh-a", role: "viewer" },
  aGuest: { id: "u-a-guest", email: "a-guest@example.com", household: "hh-a", role: "viewer" },
  bOwner: { id: "u-b-owner", email: "b-owner@example.com", household: "hh-b", role: "owner" },
  bGuest: { id: "u-b-guest", email: "b-guest@example.com", household: "hh-b", role: "viewer" },
  cOwner: { id: "u-c-owner", email: "c-owner@example.com", household: "hh-c", role: "owner" },
} as const;
type Who = keyof typeof USERS;

function makeApp(db: D1Database = env.DB) {
  const bindings = { DB: db } as unknown as AppBindings;
  const app = createApp({
    ring,
    authenticate: async (req) => {
      const who = req.headers.get("x-test-user") as Who | null;
      const user = who ? USERS[who] : undefined;
      if (!user) throw new Error("test request without x-test-user");
      return {
        userId: user.id,
        email: user.email,
        displayName: null,
        via: "override",
      } satisfies Principal;
    },
  });
  const call = (who: Who, path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("x-test-user", who);
    return app.request(path, { ...init, headers }, bindings);
  };
  return { app, call, bindings };
}

/**
 * Wraps a D1Database so every executed prepared statement (via all/first/run/raw
 * or batch) increments `count`.
 */
function countingDb(inner: D1Database): { db: D1Database; reset: () => void; count: () => number } {
  let queries = 0;

  function wrapStmt(stmt: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...args: unknown[]) => wrapStmt(target.bind(...args));
        }
        if (prop === "all" || prop === "first" || prop === "run" || prop === "raw") {
          return (...args: unknown[]) => {
            queries += 1;
            return (target[prop] as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  const db = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => wrapStmt(target.prepare(sql));
      }
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          queries += stmts.length;
          return target.batch(stmts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    db,
    reset: () => {
      queries = 0;
    },
    count: () => queries,
  };
}

const now = "2026-11-01T00:00:00.000Z";

beforeEach(async () => {
  await env.DB.exec("DELETE FROM household");
  await env.DB.exec("DELETE FROM user");
  for (const [id, name] of [
    ["hh-a", "Alpha"],
    ["hh-b", "Bravo"],
    ["hh-c", "Charlie"],
  ]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, name, now)
      .run();
  }
  for (const user of Object.values(USERS)) {
    await env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)")
      .bind(user.id, user.email, now)
      .run();
    await env.DB.prepare("INSERT INTO household_member (household_id,user_id,role) VALUES (?,?,?)")
      .bind(user.household, user.id, user.role)
      .run();
  }
  await env.DB.prepare(
    "INSERT INTO person (id,household_id,display_name,created_at) VALUES ('p-a','hh-a','Alice Alpha',?),('p-b','hh-b','Bob Bravo',?)",
  )
    .bind(now, now)
    .run();
  // Real household viewer (has a linked person row); aGuest/bGuest have none.
  await env.DB.prepare(
    "INSERT INTO person (id,household_id,user_id,display_name,created_at) VALUES ('p-av','hh-a','u-a-viewer','Vera Alpha',?)",
  )
    .bind(now)
    .run();
});

async function shareTrip(
  ownerCtx: { householdId: string; userId: string; role: "owner" },
  tripId: string,
  collabCtx: { householdId: string; userId: string; role: "owner" },
) {
  const ownerCollab = new CollaborativeTripRepo(env.DB, ownerCtx, ring);
  const { token } = await ownerCollab.createInvite(tripId, "contributor");
  const guestCollab = new CollaborativeTripRepo(env.DB, collabCtx, ring);
  await guestCollab.redeem(token);
}

describe("GET /api/trip-summaries", () => {
  it("returns lightweight summaries without sensitive fields and skips cancelled trips", async () => {
    const aCtx = { householdId: "hh-a", userId: "u-a-owner", role: "owner" as const };
    const tripRepo = new TripRepo(env.DB, aCtx);
    const bookingRepo = new BookingRepo(env.DB, aCtx, ring);

    const activeTrip = await tripRepo.create({
      title: "Kyoto Autumn",
      startsOn: "2026-11-10",
      endsOn: "2026-11-18",
    });
    const cancelledTrip = await tripRepo.create({
      title: "Cancelled Ski",
      startsOn: "2026-12-01",
      endsOn: "2026-12-05",
    });
    await tripRepo.update(cancelledTrip.id, { status: "cancelled" });

    await env.DB.prepare(
      "INSERT INTO card (id,household_id,name,points_program,points_balance,created_at) VALUES ('card-a','hh-a','Sapphire','UR',50000,?)",
    )
      .bind(now)
      .run();

    const lodge = await bookingRepo.create({
      tripId: activeTrip.id,
      kind: "lodging",
      title: "Park Hyatt Kyoto",
      startsAt: "2026-11-10T06:00:00Z",
      startsAtTz: "Asia/Tokyo",
      endsAt: "2026-11-14T03:00:00Z",
      endsAtTz: "Asia/Tokyo",
      confirmationNumber: "SECRET-CONF-9988",
      costCents: 250000,
      pointsUsed: 40000,
      pointsProgram: "Hyatt",
      paidWithCardId: "card-a",
      status: "booked",
      cancelBy: "2026-11-08T15:00:00Z",
      cancelByTz: "Asia/Tokyo",
      refundability: "refundable",
      cancellationTerms: "Free cancellation up to 48h prior",
      details: {
        propertyName: "Park Hyatt Kyoto",
        checkInDate: "2026-11-10",
        checkOutDate: "2026-11-14",
        notes: "Private anniversary note",
      },
    });
    await bookingRepo.assignPerson(lodge.id, "p-a");

    // Cancelled booking on the active trip should also be excluded.
    await bookingRepo.create({
      tripId: activeTrip.id,
      kind: "activity",
      title: "Cancelled Tour",
      status: "cancelled",
      details: {},
    });

    // Booking on the cancelled trip should not be queried/returned.
    await bookingRepo.create({
      tripId: cancelledTrip.id,
      kind: "lodging",
      title: "Hidden Chalet",
      status: "booked",
      details: { propertyName: "Hidden Chalet" },
    });

    const { call } = makeApp();
    const res = await call("aOwner", "/api/trip-summaries");
    expect(res.status).toBe(200);
    const data = (await res.json()) as TripSummariesResponse;

    expect(data.trips.map((t) => t.id)).toEqual([activeTrip.id, cancelledTrip.id]);
    expect(data.bookingsByTrip[cancelledTrip.id]).toBeUndefined();
    expect(data.bookingsByTrip[activeTrip.id]).toHaveLength(1);

    const summary = data.bookingsByTrip[activeTrip.id]![0]! as Record<string, unknown>;
    expect(summary).toEqual({
      id: lodge.id,
      tripId: activeTrip.id,
      title: "Park Hyatt Kyoto",
      status: "booked",
      startsAt: "2026-11-10T06:00:00Z",
      startsAtTz: "Asia/Tokyo",
      endsAt: "2026-11-14T03:00:00Z",
      cancelBy: "2026-11-08T15:00:00Z",
      cancelByTz: "Asia/Tokyo",
      refundability: "refundable",
      ownedByViewer: true,
      details: { checkInDate: "2026-11-10", checkOutDate: "2026-11-14" },
      personIds: ["p-a"],
    });

    // Sensitive and bloated fields must never appear in BookingSummary.
    for (const forbidden of [
      "confirmationNumberMasked",
      "confirmation_number",
      "costCents",
      "pointsUsed",
      "pointsProgram",
      "paidWithCardId",
      "sourceInboundEmailId",
      "cancellationTerms",
      "hasConfirmation",
    ]) {
      expect(summary).not.toHaveProperty(forbidden);
    }
    expect(JSON.stringify(summary)).not.toContain("SECRET-CONF-9988");
    expect(JSON.stringify(summary)).not.toContain("Private anniversary note");
  });

  it("enforces household tenancy, trip_member viewer scoping, and cross-household sharing rules", async () => {
    const aCtx = { householdId: "hh-a", userId: "u-a-owner", role: "owner" as const };
    const bCtx = { householdId: "hh-b", userId: "u-b-owner", role: "owner" as const };
    const aTrips = new TripRepo(env.DB, aCtx);
    const aBookings = new BookingRepo(env.DB, aCtx, ring);

    const tShared = await aTrips.create({ title: "Lisbon Together", startsOn: "2026-11-15" });
    const tPrivate = await aTrips.create({ title: "Alpha Secret", startsOn: "2026-11-20" });

    // Owner creates one private and one shared booking on tShared, both assigned to p-a.
    const aPrivateB = await aBookings.create({
      tripId: tShared.id,
      kind: "other",
      title: "Alpha Private Flight",
      status: "booked",
      visibility: "private",
      details: {},
    });
    await aBookings.assignPerson(aPrivateB.id, "p-a");

    const aSharedB = await aBookings.create({
      tripId: tShared.id,
      kind: "lodging",
      title: "Shared Villa",
      status: "booked",
      visibility: "shared",
      details: {
        propertyName: "Shared Villa",
        checkInDate: "2026-11-15",
        checkOutDate: "2026-11-19",
      },
    });
    await aBookings.assignPerson(aSharedB.id, "p-a");

    await aBookings.create({
      tripId: tPrivate.id,
      kind: "other",
      title: "Secret Flight",
      status: "booked",
      details: {},
    });

    // Share tShared with household B.
    await shareTrip(aCtx, tShared.id, bCtx);

    // Collaborator B creates one private booking and one shared booking on tShared.
    const bScope = await new CollaborativeTripRepo(env.DB, bCtx, ring).collaboratorScope(
      tShared.id,
    );
    expect(bScope).toBeDefined();
    const bBookingsOnShared = new BookingRepo(env.DB, bScope!, ring);
    const bPrivateB = await bBookingsOnShared.create({
      tripId: tShared.id,
      kind: "other",
      title: "Bravo Private Flight",
      status: "booked",
      visibility: "private",
      details: {},
    });
    const bSharedB = await bBookingsOnShared.create({
      tripId: tShared.id,
      kind: "other",
      title: "Bravo Shared Dinner",
      status: "booked",
      visibility: "shared",
      details: {},
    });

    // Grant aGuest (viewer with no linked person) trip_member access ONLY to tPrivate.
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,created_at) VALUES (?,?,?,?)",
    )
      .bind(tPrivate.id, "u-a-guest", "viewer", now)
      .run();

    // Grant bGuest (viewer with no linked person in hh-b) no trip_member rows at all.
    const { call } = makeApp();

    // 1. Collaborator B owner: sees only tShared, sees A's shared booking (ownedByViewer: false, personIds: [])
    //    and B's own bookings (ownedByViewer: true), never A's private booking or tPrivate.
    const bRes = await call("bOwner", "/api/trip-summaries");
    expect(bRes.status).toBe(200);
    const bData = (await bRes.json()) as TripSummariesResponse;
    expect(bData.trips.map((t) => t.id)).toEqual([tShared.id]);
    expect(bData.bookingsByTrip[tPrivate.id]).toBeUndefined();
    const bSummaries = bData.bookingsByTrip[tShared.id]!;
    expect(bSummaries.map((b) => b.id).sort()).toEqual(
      [aSharedB.id, bPrivateB.id, bSharedB.id].sort(),
    );
    const seenAShared = bSummaries.find((b) => b.id === aSharedB.id)!;
    expect(seenAShared.ownedByViewer).toBe(false);
    expect(seenAShared.personIds).toEqual([]);
    const seenBPrivate = bSummaries.find((b) => b.id === bPrivateB.id)!;
    expect(seenBPrivate.ownedByViewer).toBe(true);

    // 2. Owner A: sees both tShared and tPrivate. On tShared, sees own bookings (with personIds)
    //    and B's shared booking (ownedByViewer: false, personIds: []), never B's private booking.
    const aRes = await call("aOwner", "/api/trip-summaries");
    expect(aRes.status).toBe(200);
    const aData = (await aRes.json()) as TripSummariesResponse;
    expect(aData.trips.map((t) => t.id).sort()).toEqual([tShared.id, tPrivate.id].sort());
    const aOnShared = aData.bookingsByTrip[tShared.id]!;
    expect(aOnShared.map((b) => b.id).sort()).toEqual(
      [aPrivateB.id, aSharedB.id, bSharedB.id].sort(),
    );
    expect(aOnShared.find((b) => b.id === aSharedB.id)!.personIds).toEqual(["p-a"]);
    expect(aOnShared.find((b) => b.id === bSharedB.id)!.ownedByViewer).toBe(false);
    expect(aOnShared.find((b) => b.id === bSharedB.id)!.personIds).toEqual([]);

    // 3. Household viewer with trip_member access to ONE trip (aGuest -> tPrivate):
    //    receives summaries ONLY for tPrivate.
    const aGuestRes = await call("aGuest", "/api/trip-summaries");
    expect(aGuestRes.status).toBe(200);
    const aGuestData = (await aGuestRes.json()) as TripSummariesResponse;
    expect(aGuestData.trips.map((t) => t.id)).toEqual([tPrivate.id]);
    expect(Object.keys(aGuestData.bookingsByTrip)).toEqual([tPrivate.id]);
    expect(aGuestData.bookingsByTrip[tShared.id]).toBeUndefined();

    // 4. Individual trip guest in collaborating household (bGuest, no linked person):
    //    does NOT inherit trips shared with hh-b.
    const bGuestRes = await call("bGuest", "/api/trip-summaries");
    expect(bGuestRes.status).toBe(200);
    const bGuestData = (await bGuestRes.json()) as TripSummariesResponse;
    expect(bGuestData.trips).toEqual([]);
    expect(bGuestData.bookingsByTrip).toEqual({});

    // 5. Bystander household C: sees nothing.
    const cRes = await call("cOwner", "/api/trip-summaries");
    expect(cRes.status).toBe(200);
    const cData = (await cRes.json()) as TripSummariesResponse;
    expect(cData.trips).toEqual([]);
    expect(cData.bookingsByTrip).toEqual({});
  });

  it("chunks queries cleanly when a household has more than 90 trips", async () => {
    const aCtx = { householdId: "hh-a", userId: "u-a-owner", role: "owner" as const };
    const tripRepo = new TripRepo(env.DB, aCtx);
    const bookingRepo = new BookingRepo(env.DB, aCtx, ring);

    const tripIds: string[] = [];
    for (let i = 0; i < 95; i++) {
      const trip = await tripRepo.create({ title: `Trip ${i}` });
      tripIds.push(trip.id);
    }
    await bookingRepo.create({
      tripId: tripIds[0]!,
      kind: "other",
      title: "First trip item",
      status: "booked",
      details: {},
    });
    await bookingRepo.create({
      tripId: tripIds[94]!,
      kind: "other",
      title: "Last trip item",
      status: "booked",
      details: {},
    });

    const { call } = makeApp();
    const res = await call("aOwner", "/api/trip-summaries");
    expect(res.status).toBe(200);
    const data = (await res.json()) as TripSummariesResponse;
    expect(data.trips).toHaveLength(95);
    expect(data.bookingsByTrip[tripIds[0]!]!.map((b) => b.title)).toEqual(["First trip item"]);
    expect(data.bookingsByTrip[tripIds[94]!]!.map((b) => b.title)).toEqual(["Last trip item"]);
  });

  it("reduces 30 household trips + 1 shared trip from 29 requests / >=85 queries / 280 decrypts to 1 request / <=8 queries / 0 decrypts", async () => {
    const aCtx = { householdId: "hh-a", userId: "u-a-owner", role: "owner" as const };
    const bCtx = { householdId: "hh-b", userId: "u-b-owner", role: "owner" as const };
    const aTrips = new TripRepo(env.DB, aCtx);
    const bTrips = new TripRepo(env.DB, bCtx);
    const aBookings = new BookingRepo(env.DB, aCtx, ring);
    const bBookings = new BookingRepo(env.DB, bCtx, ring);

    // Seed 30 household trips: 2 active/upcoming, 25 past/complete, 3 cancelled.
    const ownTripIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      const status = i < 2 ? "planning" : i < 27 ? "complete" : "cancelled";
      const trip = await aTrips.create({
        title: `Household Trip ${i + 1}`,
        startsOn: i < 2 ? "2026-12-01" : "2025-05-01",
        endsOn: i < 2 ? "2026-12-05" : "2025-05-05",
      });
      if (status !== "planning") {
        await aTrips.update(trip.id, { status });
      }
      ownTripIds.push(trip.id);

      for (let j = 0; j < 10; j++) {
        const b = await aBookings.create({
          tripId: trip.id,
          kind: "lodging",
          title: `Hotel ${i}-${j}`,
          startsAt: "2026-12-01T15:00:00Z",
          startsAtTz: "UTC",
          confirmationNumber: `CONF-${i}-${j}-SECRET`,
          costCents: 18500,
          status: "booked",
          details: {
            propertyName: `Hotel ${i}-${j}`,
            checkInDate: "2026-12-01",
            checkOutDate: "2026-12-05",
          },
        });
        await aBookings.assignPerson(b.id, "p-a");
      }
    }

    // Seed 1 shared trip owned by B and shared with A, with 10 encrypted shared bookings.
    const sharedTrip = await bTrips.create({
      title: "Shared Reunion",
      startsOn: "2026-12-10",
      endsOn: "2026-12-15",
    });
    await shareTrip(bCtx, sharedTrip.id, aCtx);
    for (let j = 0; j < 10; j++) {
      await bBookings.create({
        tripId: sharedTrip.id,
        kind: "lodging",
        title: `Shared Cabin ${j}`,
        startsAt: "2026-12-10T15:00:00Z",
        startsAtTz: "UTC",
        confirmationNumber: `SHARED-CONF-${j}`,
        visibility: "shared",
        shareConfirmation: true,
        status: "booked",
        details: {
          propertyName: `Shared Cabin ${j}`,
          checkInDate: "2026-12-10",
          checkOutDate: "2026-12-15",
        },
      });
    }

    // Use a fixed-identity app so D1 counts reflect only route + repository queries.
    const counter = countingDb(env.DB);
    const bindings = { DB: counter.db } as unknown as AppBindings;
    const benchApp = createApp({
      ring,
      verify: async () => ({
        householdId: "hh-a",
        userId: "u-a-owner",
        email: "a-owner@example.com",
        role: "owner",
      }),
    });

    const visibleConfSpy = vi.spyOn(
      BookingRepo.prototype as unknown as {
        visibleConfirmation: (...args: unknown[]) => Promise<string | null>;
      },
      "visibleConfirmation",
    );
    const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");

    // --- Baseline: GET /api/trips + GET /api/trips/:id/bookings for all 28 non-cancelled trips ---
    counter.reset();
    visibleConfSpy.mockClear();
    decryptSpy.mockClear();

    const baselineStart = performance.now();
    let baselineRequests = 0;
    let baselineBytes = 0;

    const tripsRes = await benchApp.request("/api/trips", {}, bindings);
    baselineRequests += 1;
    expect(tripsRes.status).toBe(200);
    const tripsText = await tripsRes.text();
    baselineBytes += new TextEncoder().encode(tripsText).byteLength;
    const listedTrips = JSON.parse(tripsText) as Trip[];
    const nonCancelled = listedTrips.filter((t) => t.status !== "cancelled");
    expect(nonCancelled).toHaveLength(28);

    for (const trip of nonCancelled) {
      const bRes = await benchApp.request(`/api/trips/${trip.id}/bookings`, {}, bindings);
      baselineRequests += 1;
      expect(bRes.status).toBe(200);
      const bText = await bRes.text();
      baselineBytes += new TextEncoder().encode(bText).byteLength;
    }
    const baselineMs = performance.now() - baselineStart;
    const baselineQueries = counter.count();
    const baselineVisibleConfCalls = visibleConfSpy.mock.calls.length;
    const baselineDecryptCalls = decryptSpy.mock.calls.length;

    expect(baselineRequests).toBe(29);
    expect(baselineQueries).toBeGreaterThanOrEqual(85);
    expect(baselineVisibleConfCalls).toBe(280);
    // Note: each envelope decryption calls subtle.decrypt for DEK unwrap + payload decrypt
    // (or cached DEK + payload decrypt), so subtle.decrypt >= 280.
    expect(baselineDecryptCalls).toBeGreaterThanOrEqual(280);

    // --- Post-fix: single GET /api/trip-summaries ---
    counter.reset();
    visibleConfSpy.mockClear();
    decryptSpy.mockClear();

    const postStart = performance.now();
    const summaryRes = await benchApp.request("/api/trip-summaries", {}, bindings);
    expect(summaryRes.status).toBe(200);
    const summaryText = await summaryRes.text();
    const postMs = performance.now() - postStart;
    const postBytes = new TextEncoder().encode(summaryText).byteLength;
    const postQueries = counter.count();
    const postVisibleConfCalls = visibleConfSpy.mock.calls.length;
    const postDecryptCalls = decryptSpy.mock.calls.length;

    const summaryPayload = JSON.parse(summaryText) as TripSummariesResponse;
    expect(summaryPayload.trips).toHaveLength(31);
    expect(Object.keys(summaryPayload.bookingsByTrip)).toHaveLength(28);
    expect(summaryPayload.bookingsByTrip[sharedTrip.id]).toHaveLength(10);
    expect(summaryPayload.bookingsByTrip[ownTripIds[0]!]).toHaveLength(10);
    expect(summaryPayload.bookingsByTrip[ownTripIds[29]!]).toBeUndefined();

    expect(postQueries).toBeLessThanOrEqual(8);
    expect(postVisibleConfCalls).toBe(0);
    expect(postDecryptCalls).toBe(0);
    expect(postBytes).toBeLessThan(baselineBytes);
    expect(postMs).toBeLessThan(baselineMs);

    console.info(
      `[trip-summaries benchmark] baseline: reqs=${baselineRequests}, d1=${baselineQueries}, visibleConf=${baselineVisibleConfCalls}, decrypt=${baselineDecryptCalls}, bytes=${baselineBytes}, ms=${baselineMs.toFixed(1)} | post-fix: reqs=1, d1=${postQueries}, visibleConf=${postVisibleConfCalls}, decrypt=${postDecryptCalls}, bytes=${postBytes}, ms=${postMs.toFixed(1)}`,
    );

    visibleConfSpy.mockRestore();
    decryptSpy.mockRestore();
  }, 30_000);
});
