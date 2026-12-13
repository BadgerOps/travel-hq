import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp, loggablePath, type AppBindings } from "../../../src/server/index.js";
import type { Principal } from "../../../src/server/auth.js";
import { Keyring, TripCipher } from "../../../src/server/crypto/envelope.js";
import { TripKeyStore } from "../../../src/server/repos/trip-key.js";
import { CalendarFeedRepo } from "../../../src/server/repos/calendar-feed.js";
import { confirmationRef } from "../../../src/server/repos/confirmation.js";
import { BookingRepo } from "../../../src/server/repos/booking.js";
import { CardRepo } from "../../../src/server/repos/card.js";
import { PersonRepo } from "../../../src/server/repos/person.js";
import { TripRepo } from "../../../src/server/repos/trip.js";
import { ConflictError, ForbiddenError, TenantScopeError } from "../../../src/server/repos/base.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { CollaborativeTripRepo } from "../../../src/server/repos/collaborative-trip.js";
import { DecisionRepo } from "../../../src/server/repos/decision.js";
import { DuplicateRepo } from "../../../src/server/repos/duplicates.js";
import { AuditRepo } from "../../../src/server/repos/audit.js";
import { householdCipher } from "../../../src/server/repos/household-key.js";
import type { Booking } from "../../../src/server/repos/booking.js";
import type { Trip } from "../../../src/server/repos/trip.js";
import type { TripRollup } from "../../../src/server/repos/rollup.js";

/**
 * Issue #96: cross-household trip collaboration, adversarially.
 *
 *   Household A ("Alpha") owns trip T (and another trip T2).
 *   Household B ("Bravo") is invited onto T.
 *   Household C ("Charlie") is a bystander.
 *
 * Requests run through the real app with real household resolution against
 * D1: only the PRINCIPAL is supplied by the test, so membership changes take
 * effect exactly as they would in production.
 */

const ring = new Keyring("collab-test", {
  "collab-test": crypto.getRandomValues(new Uint8Array(32)),
});
const bindings = { DB: env.DB } as unknown as AppBindings;

const USERS = {
  aOwner: { id: "u-a-owner", email: "a-owner@example.com", household: "hh-a", role: "owner" },
  aAdmin: { id: "u-a-admin", email: "a-admin@example.com", household: "hh-a", role: "admin" },
  bOwner: { id: "u-b-owner", email: "b-owner@example.com", household: "hh-b", role: "owner" },
  bAdmin: { id: "u-b-admin", email: "b-admin@example.com", household: "hh-b", role: "admin" },
  bViewer: { id: "u-b-viewer", email: "b-viewer@example.com", household: "hh-b", role: "viewer" },
  cOwner: { id: "u-c-owner", email: "c-owner@example.com", household: "hh-c", role: "owner" },
  // Individual trip guests (0014): a viewer household_member row and a
  // trip_member row, but NO linked person -- not real household members.
  aGuest: { id: "u-a-guest", email: "a-guest@example.com", household: "hh-a", role: "viewer" },
  bGuest: { id: "u-b-guest", email: "b-guest@example.com", household: "hh-b", role: "viewer" },
} as const;
type Who = keyof typeof USERS;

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

function call(who: Who, path: string, init: RequestInit = {}, household?: string) {
  const headers = new Headers(init.headers);
  headers.set("x-test-user", who);
  if (household) headers.set("X-Travel-HQ-Household", household);
  return app.request(path, { ...init, headers }, bindings);
}
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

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
    `INSERT INTO trip (id,household_id,title,destination,created_at) VALUES
       ('t-a','hh-a','Lisbon','Lisbon',?),('t-a2','hh-a','Secret A trip',NULL,?),('t-b','hh-b','B own trip',NULL,?)`,
  )
    .bind(now, now, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO card (id,household_id,name,points_program,points_balance,created_at) VALUES
       ('card-a','hh-a','A Sapphire','UR',90000,?),('card-b','hh-b','B Venture','VR',12000,?)`,
  )
    .bind(now, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO person (id,household_id,display_name,created_at) VALUES ('p-a','hh-a','Alice Alpha',?),('p-b','hh-b','Bob Bravo',?)`,
  )
    .bind(now, now)
    .run();
  // u-b-viewer is a REAL household viewer: a linked person row, unlike an
  // individual trip guest (see the guest-only regression below).
  await env.DB.prepare(
    "INSERT INTO person (id,household_id,user_id,display_name,created_at) VALUES ('p-bv','hh-b','u-b-viewer','Val Bravo',?)",
  )
    .bind(now)
    .run();
  await env.DB.prepare("INSERT INTO trip_person (trip_id,person_id) VALUES ('t-a','p-a')").run();
});

async function expectStatus(
  who: Who,
  path: string,
  init: RequestInit,
  expected: number,
  household?: string,
) {
  const res = await call(who, path, init, household);
  expect(res.status, `${who} ${init.method ?? "GET"} ${path}: ${await res.clone().text()}`).toBe(
    expected,
  );
}

async function body<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** A owner mints a link; returns the token parsed from its #fragment. */
async function inviteToken(
  role: "contributor" | "viewer" = "contributor",
): Promise<{ url: string; token: string }> {
  const res = await call("aOwner", "/api/trips/t-a/collaborator-invites", json("POST", { role }));
  expect(res.status).toBe(201);
  const { url } = await body<{ url: string }>(res);
  return { url, token: decodeURIComponent(url.split("#")[1]!) };
}

async function joinB(role: "contributor" | "viewer" = "contributor") {
  const { token } = await inviteToken(role);
  const res = await call("bOwner", "/api/trip-invites/redeem", json("POST", { token }));
  expect(res.status).toBe(200);
}

async function createBooking(
  who: Who,
  tripId: string,
  input: Record<string, unknown>,
): Promise<Booking> {
  const res = await call(
    who,
    `/api/trips/${tripId}/bookings`,
    json("POST", { kind: "other", details: {}, ...input }),
  );
  expect(res.status, await res.clone().text()).toBe(201);
  return body<Booking>(res);
}

async function listBookings(who: Who, tripId = "t-a"): Promise<Booking[]> {
  const res = await call(who, `/api/trips/${tripId}/bookings`);
  expect(res.status).toBe(200);
  return body<Booking[]>(res);
}

async function storedConfirmation(id: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT confirmation_number FROM booking WHERE id = ?")
    .bind(id)
    .first("confirmation_number")) as string | null;
}

/** The full scenario most tests start from. */
async function scenario() {
  await joinB();
  const aPrivate = await createBooking("aOwner", "t-a", {
    title: "A private hotel",
    costCents: 40000,
    confirmationNumber: "APRIV-0001",
    paidWithCardId: "card-a",
  });
  const aShared = await createBooking("aOwner", "t-a", {
    title: "A shared dinner",
    costCents: 9000,
    confirmationNumber: "ASHR-0002",
    visibility: "shared",
    shareCost: true,
    shareConfirmation: true,
  });
  const bPrivate = await createBooking("bOwner", "t-a", {
    title: "B private flight",
    costCents: 50000,
    confirmationNumber: "BPRIV-1234",
    paidWithCardId: "card-b",
    pointsUsed: 2000,
    pointsProgram: "VR",
  });
  const bShared = await createBooking("bOwner", "t-a", {
    title: "B shared tour",
    costCents: 7000,
    confirmationNumber: "BSHR-9999",
    visibility: "shared",
    shareCost: true,
  });
  const bSharedNoCost = await createBooking("bOwner", "t-a", {
    title: "B shared spa",
    costCents: 3300,
    visibility: "shared",
  });
  return { aPrivate, aShared, bPrivate, bShared, bSharedNoCost };
}

describe("household trip invites (#96)", () => {
  it("mints a fragment-only link: the token never appears in a path or query string", async () => {
    const { url, token } = await inviteToken();
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/trip-invite");
    expect(parsed.search).toBe("");
    expect(parsed.hash.length).toBeGreaterThan(20);
    expect(url.indexOf(token)).toBeGreaterThan(url.indexOf("#"));
    // Only the hash is stored.
    const rows = await env.DB.prepare("SELECT * FROM trip_collaborator_invite").all<
      Record<string, unknown>
    >();
    expect(JSON.stringify(rows.results)).not.toContain(token);
    // Even a hand-built path-borne link is redacted in the request log.
    expect(loggablePath(`/trip-invite/${token}`)).toBe("/trip-invite/:token");
  });

  it("only lets trip-household owners/admins mint, list and revoke links", async () => {
    await expectStatus(
      "aAdmin",
      "/api/trips/t-a/collaborator-invites",
      json("POST", { role: "viewer" }),
      201,
    );
    await expectStatus(
      "bOwner",
      "/api/trips/t-a/collaborator-invites",
      json("POST", { role: "viewer" }),
      404,
    );
    await expectStatus("cOwner", "/api/trips/t-a/collaborators", {}, 404);
    const listed = await body<{ invites: { id: string }[] }>(
      await call("aOwner", "/api/trips/t-a/collaborators"),
    );
    expect(listed.invites).toHaveLength(1);
    const revoke = await call(
      "aOwner",
      `/api/trips/t-a/collaborator-invites/${listed.invites[0]!.id}`,
      { method: "DELETE" },
    );
    expect(revoke.status).toBe(200);
    expect(
      (await body<{ invites: unknown[] }>(await call("aOwner", "/api/trips/t-a/collaborators")))
        .invites,
    ).toHaveLength(0);
  });

  it("requires JSON for every mutation and refuses a token outside the body", async () => {
    const { token } = await inviteToken();
    const form = await call("bOwner", "/api/trip-invites/redeem", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ token }),
    });
    expect(form.status).toBe(415);
    const query = await call(
      "bOwner",
      `/api/trip-invites/redeem?token=${encodeURIComponent(token)}`,
      json("POST", {}),
    );
    expect(query.status).toBe(404);
    const invite = await call("aOwner", "/api/trips/t-a/collaborator-invites", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "role=viewer",
    });
    expect(invite.status).toBe(415);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n"),
    ).toBe(0);
  });

  it("previews without consuming, and only a household OWNER may redeem", async () => {
    const { token } = await inviteToken("viewer");
    const preview = await body<{ tripTitle: string; ownerHouseholdName: string; role: string }>(
      await call("bAdmin", "/api/trip-invites/preview", json("POST", { token })),
    );
    expect(preview).toMatchObject({
      tripTitle: "Lisbon",
      ownerHouseholdName: "Alpha",
      role: "viewer",
    });
    await expectStatus("bAdmin", "/api/trip-invites/redeem", json("POST", { token }), 403);
    await expectStatus("bViewer", "/api/trip-invites/redeem", json("POST", { token }), 403);
    await expectStatus("bOwner", "/api/trip-invites/redeem", json("POST", { token }), 200);
    // Single use.
    await expectStatus("cOwner", "/api/trip-invites/redeem", json("POST", { token }), 404);
  });

  it("refuses to share a trip with the household that owns it", async () => {
    const { token } = await inviteToken();
    const res = await call("aOwner", "/api/trip-invites/redeem", json("POST", { token }));
    expect(res.status).toBe(400);
    expect(
      await env.DB.prepare("SELECT accepted_at FROM trip_collaborator_invite").first("accepted_at"),
    ).toBeNull();
  });

  it("lets exactly one of two concurrent redemptions win", async () => {
    const { token } = await inviteToken();
    const results = await Promise.all([
      call("bOwner", "/api/trip-invites/redeem", json("POST", { token })),
      call("cOwner", "/api/trip-invites/redeem", json("POST", { token })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n"),
    ).toBe(1);
    const claim = await env.DB.prepare(
      "SELECT claim_id, accepted_by_household_id FROM trip_collaborator_invite",
    ).first<{
      claim_id: string;
      accepted_by_household_id: string;
    }>();
    expect(claim?.claim_id).toBeTruthy();
    const winner = await env.DB.prepare(
      "SELECT household_id FROM trip_collaborator_household",
    ).first("household_id");
    expect(claim?.accepted_by_household_id).toBe(winner);
  });

  it("lists the shared trip for the collaborating household with collaboration metadata, and nothing else of A's", async () => {
    await joinB("viewer");
    const trips = await body<Trip[]>(await call("bOwner", "/api/trips"));
    const shared = trips.find((t) => t.id === "t-a")!;
    expect(shared).toMatchObject({
      isSharedTrip: true,
      ownerHouseholdId: "hh-a",
      ownerHouseholdName: "Alpha",
      collaboratorRole: "viewer",
      accessRole: "viewer",
    });
    expect(trips.map((t) => t.id).sort()).toEqual(["t-a", "t-b"]);
    await expectStatus("bOwner", "/api/trips/t-a2", {}, 404);
    const own = (await body<Trip[]>(await call("aOwner", "/api/trips"))).find(
      (t) => t.id === "t-a",
    )!;
    expect(own).toMatchObject({ isSharedTrip: false, collaboratingHouseholdCount: 1 });
  });
});

describe("hard privacy boundaries between households (#96)", () => {
  it("household A never sees household B's private booking — not in lists, not by id", async () => {
    const { bPrivate, bShared, bSharedNoCost } = await scenario();
    const seen = await listBookings("aOwner");
    expect(seen.map((b) => b.title).sort()).toEqual([
      "A private hotel",
      "A shared dinner",
      "B shared spa",
      "B shared tour",
    ]);
    expect(JSON.stringify(seen)).not.toContain("BPRIV");
    expect(JSON.stringify(seen)).not.toContain("card-b");

    for (const [method, path, init] of [
      ["PUT", `/api/bookings/${bPrivate.id}`, json("PUT", { title: "pwned" })],
      ["DELETE", `/api/bookings/${bPrivate.id}`, { method: "DELETE" }],
      ["PUT", `/api/bookings/${bPrivate.id}/status`, json("PUT", { status: "cancelled" })],
      ["PUT", `/api/bookings/${bPrivate.id}/sharing`, json("PUT", { visibility: "private" })],
      ["GET", `/api/bookings/${bPrivate.id}/artifact`, {}],
      ["POST", `/api/trips/t-a/bookings/${bPrivate.id}/reveal`, json("POST", {})],
    ] as const) {
      const res = await call("aOwner", path, init as RequestInit);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(
      await env.DB.prepare("SELECT title, status FROM booking WHERE id = ?")
        .bind(bPrivate.id)
        .first(),
    ).toEqual({ title: "B private flight", status: "planned" });

    // Shared without opting into cost: no cost, points, card, people, confirmation.
    const spa = seen.find((b) => b.id === bSharedNoCost.id)!;
    expect(spa).toMatchObject({
      costCents: null,
      pointsUsed: null,
      pointsProgram: null,
      ownedByViewer: false,
      ownerHouseholdName: "Bravo",
    });
    // Shared WITH cost, but not its confirmation.
    const tour = seen.find((b) => b.id === bShared.id)!;
    expect(tour).toMatchObject({
      costCents: 7000,
      confirmationNumberMasked: null,
      hasConfirmation: false,
      personIds: [],
    });
    expect("paidWithCardId" in tour).toBe(false);
    const reveal = await call(
      "aOwner",
      `/api/trips/t-a/bookings/${bShared.id}/reveal`,
      json("POST", {}),
    );
    expect(reveal.status).toBe(403);
  });

  it("household B never sees A's private bookings, cards, people, settings, audit or other trips", async () => {
    const { aPrivate, aShared } = await scenario();
    const seen = await listBookings("bOwner");
    expect(seen.map((b) => b.title).sort()).toEqual([
      "A shared dinner",
      "B private flight",
      "B shared spa",
      "B shared tour",
    ]);
    expect(JSON.stringify(seen)).not.toContain("card-a");
    expect(JSON.stringify(seen)).not.toContain("APRIV");
    const dinner = seen.find((b) => b.id === aShared.id)!;
    expect(dinner).toMatchObject({
      costCents: 9000,
      hasConfirmation: true,
      ownedByViewer: false,
      personIds: [],
    });

    await expectStatus("bOwner", `/api/bookings/${aPrivate.id}/artifact`, {}, 404);
    await expectStatus("bOwner", `/api/bookings/${aPrivate.id}`, json("PUT", { title: "x" }), 404);
    await expectStatus(
      "bOwner",
      `/api/trips/t-a/bookings/${aPrivate.id}/reveal`,
      json("POST", {}),
      404,
    );

    expect(await body(await call("bOwner", "/api/trips/t-a/travelers"))).toEqual([]);
    const people = await body<{ id: string }[]>(await call("bOwner", "/api/people"));
    expect(people.map((p) => p.id).sort()).toEqual(["p-b", "p-bv"]);
    const cards = await body<{ id: string }[]>(await call("bOwner", "/api/cards"));
    expect(cards.map((c) => c.id)).toEqual(["card-b"]);
    await expectStatus("bOwner", "/api/trips/t-a2/bookings", {}, 404);
    await expectStatus("bOwner", "/api/trips/t-a/itinerary?personId=p-a", {}, 404);
    await expectStatus("bOwner", "/api/trips/t-a/members", {}, 404);
    // Shared-trip checklists are private per household: B sees only its own
    // items on the shared trip (never A's), and still gets 404 on A's other trips.
    await expectStatus(
      "aOwner",
      "/api/checklist",
      json("POST", { tripId: "t-a", label: "A private task" }),
      201,
    );
    expect(await body(await call("bOwner", "/api/checklist?tripId=t-a"))).toEqual([]);
    await expectStatus("bOwner", "/api/checklist?tripId=t-a2", {}, 404);
    // The trip itself stays A's: B cannot edit, delete or rename it.
    await expectStatus("bOwner", "/api/trips/t-a", json("PUT", { title: "Mine now" }), 404);
    await expectStatus("bOwner", "/api/trips/t-a", { method: "DELETE" }, 404);
    const audit = await body<unknown>(await call("bOwner", "/api/audit/activity"));
    expect(JSON.stringify(audit)).not.toContain("hh-a");
  });

  it("refuses, structurally, to build a household-data repository with a collaborator context", async () => {
    const collab = {
      householdId: "hh-a",
      userId: "u-b-owner",
      role: "admin" as const,
      collaboration: {
        tripId: "t-a",
        callerHouseholdId: "hh-b",
        callerHouseholdRole: "owner" as const,
        collaboratorRole: "contributor" as const,
      },
    };
    expect(() => new CardRepo(env.DB, collab)).toThrow(TenantScopeError);
    expect(() => new PersonRepo(env.DB, collab, ring)).toThrow(TenantScopeError);
    expect(() => new TripRepo(env.DB, collab)).toThrow(TenantScopeError);
    // A collaboration-aware repository is pinned to its trip.
    await joinB();
    await expect(new BookingRepo(env.DB, collab, ring).listByTrip("t-a2")).rejects.toThrow(
      /not found/i,
    );
  });

  it("links a household's OWN card to its own booking on a shared trip, and never another's", async () => {
    const { bPrivate, aPrivate } = await scenario();
    const own = await body<Booking[]>(await call("bOwner", "/api/trips/t-a/bookings"));
    expect(own.find((b) => b.id === bPrivate.id)?.paidWithCardId).toBe("card-b");
    await expectStatus(
      "bOwner",
      `/api/bookings/${bPrivate.id}`,
      json("PUT", { paidWithCardId: "card-a" }),
      404,
    );
    await expectStatus(
      "aOwner",
      `/api/bookings/${aPrivate.id}`,
      json("PUT", { paidWithCardId: "card-b" }),
      404,
    );
    const res = await call(
      "bOwner",
      "/api/trips/t-a/bookings",
      json("POST", { kind: "other", details: {}, title: "x", paidWithCardId: "card-a" }),
    );
    expect(res.status).toBe(404);
  });

  it("splits Your household costs from Shared trip costs and never leaks unshared spend", async () => {
    await scenario();
    const a = await body<TripRollup>(await call("aOwner", "/api/trips/t-a/rollup"));
    expect(a.totalCents).toBe(49000);
    expect(a.shared).toMatchObject({
      totalCents: 7000,
      households: [{ householdId: "hh-b", householdName: "Bravo", totalCents: 7000 }],
    });
    expect(a.points).toEqual([]);
    const b = await body<TripRollup>(await call("bOwner", "/api/trips/t-a/rollup"));
    expect(b.totalCents).toBe(60300);
    expect(b.shared?.totalCents).toBe(9000);
    // B's points balance comes from B's card portfolio, never A's.
    expect(b.points).toEqual([{ program: "VR", used: 2000, balance: 12000 }]);
  });

  it("keeps .ics feeds to the household's own bookings", async () => {
    await scenario();
    await env.DB.prepare(
      "UPDATE booking SET starts_at = '2026-12-10T10:00:00Z', starts_at_tz = 'UTC'",
    ).run();
    const { token } = await new CalendarFeedRepo(
      env.DB,
      { householdId: "hh-a", userId: "u-a-owner", role: "owner" },
      ring,
    ).create({ label: "All", includeConfirmations: true });
    const res = await app.request(`/api/calendar/${token}.ics`, {}, bindings);
    const ics = await res.text();
    expect(ics).toContain("A private hotel");
    expect(ics).toContain("ASHR-0002");
    expect(ics).not.toContain("B private flight");
    expect(ics).not.toContain("B shared tour");
    expect(ics).not.toContain("BPRIV");
  });

  it("refuses to merge bookings owned by different households", async () => {
    const { aPrivate, bShared, bPrivate } = await scenario();
    const cross = await call(
      "aOwner",
      "/api/trips/t-a/duplicates/merge",
      json("POST", { keepId: aPrivate.id, mergeIds: [bShared.id] }),
    );
    expect(cross.status).toBe(403);
    const hidden = await call(
      "aOwner",
      "/api/trips/t-a/duplicates/merge",
      json("POST", { keepId: aPrivate.id, mergeIds: [bPrivate.id] }),
    );
    expect(hidden.status).toBe(404);
    const reverse = await call(
      "bOwner",
      "/api/trips/t-a/duplicates/merge",
      json("POST", { keepId: bShared.id, mergeIds: [aPrivate.id] }),
    );
    expect(reverse.status).toBe(404);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM booking WHERE trip_id='t-a'").first("n"),
    ).toBe(5);
  });

  it("lets only the owner edit or re-share, and lets the trip household moderate SHARED rows only", async () => {
    const { bShared, aShared } = await scenario();
    await expectStatus(
      "aOwner",
      `/api/bookings/${bShared.id}`,
      json("PUT", { title: "renamed" }),
      403,
    );
    await expectStatus(
      "aOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareConfirmation: true }),
      403,
    );
    // B may not moderate A's shared row: it is a guest on A's trip.
    await expectStatus("bOwner", `/api/bookings/${aShared.id}`, { method: "DELETE" }, 403);
    await expectStatus(
      "bOwner",
      `/api/bookings/${aShared.id}/sharing`,
      json("PUT", { visibility: "private" }),
      403,
    );
    // A un-shares B's row: it goes back to B's private, and A loses sight of it.
    await expectStatus(
      "aOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "private" }),
      200,
    );
    expect((await listBookings("aOwner")).some((b) => b.id === bShared.id)).toBe(false);
    expect((await listBookings("bOwner")).find((b) => b.id === bShared.id)).toMatchObject({
      visibility: "private",
      shareCost: false,
    });
    await expectStatus("aOwner", `/api/bookings/${bShared.id}`, { method: "DELETE" }, 404);
  });
});

describe("dynamic role capping and revocation (#96)", () => {
  it("caps a member at min(household role, collaborator role)", async () => {
    await joinB("contributor");
    // A B viewer stays a viewer on a contributor trip.
    const viewerTrip = await body<Trip>(await call("bViewer", "/api/trips/t-a"));
    expect(viewerTrip.accessRole).toBe("viewer");
    await expectStatus(
      "bViewer",
      "/api/trips/t-a/bookings",
      json("POST", { kind: "other", details: {}, title: "no" }),
      403,
    );
    await expectStatus(
      "bAdmin",
      "/api/trips/t-a/bookings",
      json("POST", { kind: "other", details: {}, title: "ok" }),
      201,
    );
    // Demote the whole household: even its owner becomes read-only, at once.
    const households = (
      await body<{ households: { householdId: string }[] }>(
        await call("aOwner", "/api/trips/t-a/collaborators"),
      )
    ).households;
    expect(households.map((h) => h.householdId)).toEqual(["hh-b"]);
    await expectStatus(
      "aOwner",
      "/api/trips/t-a/collaborators/hh-b",
      json("PUT", { role: "viewer" }),
      200,
    );
    expect((await body<Trip>(await call("bOwner", "/api/trips/t-a"))).accessRole).toBe("viewer");
    await expectStatus(
      "bOwner",
      "/api/trips/t-a/bookings",
      json("POST", { kind: "other", details: {}, title: "no" }),
      403,
    );
  });

  it("revokes access the moment a user leaves household B", async () => {
    await joinB();
    await env.DB.prepare(
      "INSERT INTO household_member (household_id,user_id,role) VALUES ('hh-c','u-b-admin','owner')",
    ).run();
    await expectStatus("bAdmin", "/api/trips/t-a", {}, 200, "hh-b");
    await env.DB.prepare(
      "DELETE FROM household_member WHERE household_id='hh-b' AND user_id='u-b-admin'",
    ).run();
    await expectStatus("bAdmin", "/api/trips/t-a", {}, 403, "hh-b");
    await expectStatus("bAdmin", "/api/trips/t-a", {}, 404);
    await expectStatus("bAdmin", "/api/trips/t-a/bookings", {}, 404);
  });

  it("revokes access when household B is removed from the trip, and un-shares what B shared", async () => {
    const { bShared } = await scenario();
    await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: true }),
    );
    expect(await storedConfirmation(bShared.id)).toMatch(/^t1\./);
    await expectStatus("aOwner", "/api/trips/t-a/collaborators/hh-b", { method: "DELETE" }, 204);
    await expectStatus("bOwner", "/api/trips/t-a", {}, 404);
    await expectStatus("bOwner", "/api/trips/t-a/bookings", {}, 404);
    await expectStatus("bOwner", `/api/bookings/${bShared.id}`, json("PUT", { title: "x" }), 404);
    expect((await body<Trip[]>(await call("bOwner", "/api/trips"))).map((t) => t.id)).toEqual([
      "t-b",
    ]);
    // Nothing of B's is visible to A any more, and the trip key cannot open it.
    expect((await listBookings("aOwner")).some((b) => b.ownerHouseholdId === "hh-b")).toBe(false);
    expect(await storedConfirmation(bShared.id)).toMatch(/^v2\./);
  });

  it("lets a collaborating household's owner (only) leave", async () => {
    await joinB();
    await expectStatus("bAdmin", "/api/trips/t-a/collaborators/hh-b", { method: "DELETE" }, 403);
    await expectStatus("bOwner", "/api/trips/t-a/collaborators/hh-a", { method: "DELETE" }, 404);
    await expectStatus("bOwner", "/api/trips/t-a/collaborators/hh-b", { method: "DELETE" }, 204);
    await expectStatus("bOwner", "/api/trips/t-a", {}, 404);
  });
});

describe("per-trip key for shared confirmation numbers (#96)", () => {
  it("round-trips private -> shared (trip key, audited reveal) -> unshared (owner DEK, reveal refused)", async () => {
    const { bShared } = await scenario();
    // Private-to-B: sealed under B's household DEK.
    expect(await storedConfirmation(bShared.id)).toMatch(/^v2\./);

    const share = await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: true }),
    );
    expect(share.status).toBe(200);
    const sealed = (await storedConfirmation(bShared.id))!;
    expect(sealed).toMatch(/^t1\./);
    // The trip key opens it, bound to (trip, booking, field).
    const keys = new TripKeyStore(env.DB, "t-a", ring);
    expect(await new TripCipher("t-a", keys).open(confirmationRef(bShared.id), sealed)).toBe(
      "BSHR-9999",
    );
    await expect(
      new TripCipher("t-b", new TripKeyStore(env.DB, "t-b", ring)).open(
        confirmationRef(bShared.id),
        sealed,
      ),
    ).rejects.toThrow();
    await expect(
      new TripCipher("t-a", keys).open(confirmationRef("other-booking"), sealed),
    ).rejects.toThrow();

    const listedForA = (await listBookings("aOwner")).find((b) => b.id === bShared.id)!;
    expect(listedForA).toMatchObject({
      hasConfirmation: true,
      confirmationNumberMasked: "••••9999",
    });
    const reveal = await call(
      "aOwner",
      `/api/trips/t-a/bookings/${bShared.id}/reveal`,
      json("POST", {}),
    );
    expect(reveal.status).toBe(200);
    expect(await body(reveal)).toEqual({ value: "BSHR-9999" });
    const audits = await env.DB.prepare(
      "SELECT household_id, actor_user_id, subject_id, trip_id FROM audit_log WHERE event='confirmation_reveal' ORDER BY household_id",
    ).all();
    expect(audits.results).toEqual([
      { household_id: "hh-a", actor_user_id: "u-a-owner", subject_id: bShared.id, trip_id: "t-a" },
      { household_id: "hh-b", actor_user_id: "u-a-owner", subject_id: bShared.id, trip_id: "t-a" },
    ]);

    // Stop sharing the number: back under B's DEK, the trip key no longer opens it.
    await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: false }),
    );
    const resealed = (await storedConfirmation(bShared.id))!;
    expect(resealed).toMatch(/^v2\./);
    await expect(
      new TripCipher("t-a", keys).open(confirmationRef(bShared.id), resealed),
    ).rejects.toThrow();
    await expectStatus(
      "aOwner",
      `/api/trips/t-a/bookings/${bShared.id}/reveal`,
      json("POST", {}),
      403,
    );
    // B itself still reads its own number.
    expect(
      await body(
        await call("bOwner", `/api/trips/t-a/bookings/${bShared.id}/reveal`, json("POST", {})),
      ),
    ).toEqual({ value: "BSHR-9999" });

    // Shared again, then slid fully Private: the same re-seal happens.
    await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareConfirmation: true }),
    );
    expect(await storedConfirmation(bShared.id)).toMatch(/^t1\./);
    await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "private" }),
    );
    expect(await storedConfirmation(bShared.id)).toMatch(/^v2\./);
    await expectStatus(
      "aOwner",
      `/api/trips/t-a/bookings/${bShared.id}/reveal`,
      json("POST", {}),
      404,
    );
  });

  it("keeps sharing decisions with the owner household's owners/admins", async () => {
    const { bShared } = await scenario();
    await expectStatus(
      "bAdmin",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "private" }),
      200,
    );
    await expectStatus(
      "bViewer",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared" }),
      403,
    );
    const form = await call("bOwner", `/api/bookings/${bShared.id}/sharing`, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ visibility: "shared" }),
    });
    expect(form.status).toBe(415);
  });
});

describe("decision board across households (#96)", () => {
  async function board() {
    await joinB();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = (who: Who, input: Record<string, unknown>) =>
      call(
        who,
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "x", cost_cents: 100, ...input }),
      );
    const bPrivate = await body<{ id: string }>(
      await opt("bOwner", { title: "B private option", cost_cents: 50000 }),
    );
    const bShared = await body<{ id: string }>(
      await opt("bOwner", { title: "B shared option", cost_cents: 42000, visibility: "shared" }),
    );
    const aOption = await body<{ id: string }>(
      await opt("aOwner", { title: "A option", cost_cents: 30000 }),
    );
    return { group, bPrivate, bShared, aOption };
  }

  it("hides other households' private options and unshared costs", async () => {
    const { group, bPrivate } = await board();
    const forA = await body<
      {
        id: string;
        options: { id: string; title: string; cost_cents: number | null; ownedByViewer: boolean }[];
      }[]
    >(await call("aOwner", "/api/trips/t-a/decisions"));
    const options = forA.find((g) => g.id === group.id)!.options;
    expect(options.map((o) => o.title).sort()).toEqual(["A option", "B shared option"]);
    expect(options.find((o) => o.title === "B shared option")).toMatchObject({
      cost_cents: null,
      ownedByViewer: false,
    });
    for (const path of [
      `/api/trips/t-a/decisions/${group.id}/options/${bPrivate.id}/choose`,
      `/api/trips/t-a/decisions/${group.id}/options/${bPrivate.id}/vote`,
    ]) {
      const res = await call(
        "aOwner",
        path,
        json(path.endsWith("vote") ? "PUT" : "POST", path.endsWith("vote") ? { vote: "up" } : {}),
      );
      expect(res.status, path).toBe(404);
    }
    await expectStatus(
      "aOwner",
      `/api/trips/t-a/decisions/${group.id}/options/${bPrivate.id}`,
      json("DELETE", {}),
      404,
    );
    await expectStatus("aOwner", `/api/trips/t-a/decisions/${group.id}`, json("DELETE", {}), 409);
    const forB = await body<{ options: { title: string }[] }[]>(
      await call("bOwner", "/api/trips/t-a/decisions"),
    );
    expect(forB[0]!.options.map((o) => o.title).sort()).toEqual([
      "B private option",
      "B shared option",
    ]);
  });

  it("promotes with the option's owner and visibility, and lets nobody promote another's private option", async () => {
    const { group, bShared, aOption } = await board();
    await expectStatus(
      "bOwner",
      `/api/trips/t-a/decisions/${group.id}/options/${aOption.id}/choose`,
      json("POST", {}),
      404,
    );
    const chosen = await body<{ bookingId: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options/${bShared.id}/choose`,
        json("POST", {}),
      ),
    );
    const row = await env.DB.prepare(
      "SELECT household_id, owner_household_id, visibility, share_cost FROM booking WHERE id = ?",
    )
      .bind(chosen.bookingId)
      .first();
    expect(row).toEqual({
      household_id: "hh-a",
      owner_household_id: "hh-b",
      visibility: "shared",
      share_cost: 0,
    });
    const forA = (await listBookings("aOwner")).find((b) => b.id === chosen.bookingId)!;
    expect(forA).toMatchObject({ costCents: null, ownedByViewer: false });
  });
});

// ---------------------------------------------------------------------------
// Adversarial review regressions (#96, review of c064abe)
// ---------------------------------------------------------------------------

const ids = {
  aOwner: { householdId: "hh-a", userId: "u-a-owner", role: "owner" } as HouseholdContext,
  bOwner: { householdId: "hh-b", userId: "u-b-owner", role: "owner" } as HouseholdContext,
};

/** B's trip-scoped collaborator context for t-a, exactly as authorizeTrip mints it. */
async function bScope(): Promise<HouseholdContext> {
  const scope = await new CollaborativeTripRepo(env.DB, ids.bOwner).collaboratorScope("t-a");
  if (!scope) throw new Error("B is not collaborating on t-a");
  return scope;
}

/**
 * Pause an in-flight repository call: after `method` resolves on THIS
 * instance, run `during` before handing its result back -- the window in
 * which a real concurrent request could act.
 */
function pauseAfter<T extends object>(repo: T, method: string, during: () => Promise<unknown>): T {
  const target = repo as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[method]!.bind(repo);
  let fired = false;
  target[method] = async (...args: unknown[]) => {
    const result = await original(...args);
    if (!fired) {
      fired = true;
      await during();
    }
    return result;
  };
  return repo;
}

async function bookingRow(id: string) {
  return await env.DB.prepare(
    "SELECT title, visibility, share_cost, share_confirmation, confirmation_number, status FROM booking WHERE id = ?",
  )
    .bind(id)
    .first<{
      title: string;
      visibility: string;
      share_cost: number;
      share_confirmation: number;
      confirmation_number: string | null;
      status: string;
    }>();
}

const removeB = () => call("aOwner", "/api/trips/t-a/collaborators/hh-b", { method: "DELETE" });
const bLeaves = () => call("bOwner", "/api/trips/t-a/collaborators/hh-b", { method: "DELETE" });

describe("finding 1: individual trip guests do not inherit household collaboration", () => {
  it("a guest of ONE of B's trips sees none of the trips shared with B, nor B's rows on them", async () => {
    const { bPrivate, bShared } = await scenario();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,created_at) VALUES ('t-b','u-b-guest','editor',?)",
    )
      .bind(now)
      .run();

    // The guest's own trip still works ...
    expect((await body<Trip[]>(await call("bGuest", "/api/trips"))).map((t) => t.id)).toEqual([
      "t-b",
    ]);
    await expectStatus("bGuest", "/api/trips/t-b", {}, 200);
    // ... but nothing shared with B is reachable: list, lookup, authorization.
    await expectStatus("bGuest", "/api/trips/t-a", {}, 404);
    await expectStatus("bGuest", "/api/trips/t-a/bookings", {}, 404);
    await expectStatus("bGuest", "/api/trips/t-a/rollup", {}, 404);
    await expectStatus("bGuest", "/api/trips/t-a/decisions", {}, 404);
    await expectStatus("bGuest", `/api/bookings/${bPrivate.id}/artifact`, {}, 404);
    await expectStatus(
      "bGuest",
      `/api/trips/t-a/bookings/${bShared.id}/reveal`,
      json("POST", {}),
      404,
    );
    await expectStatus(
      "bGuest",
      `/api/bookings/${bPrivate.id}/sharing`,
      json("PUT", { visibility: "shared" }),
      404,
    );
    const repo = new CollaborativeTripRepo(env.DB, {
      householdId: "hh-b",
      userId: "u-b-guest",
      role: "viewer",
    });
    expect(await repo.collaboratorScope("t-a")).toBeUndefined();
    expect(await repo.sharedTrips()).toEqual([]);
    expect(await repo.sharedTrip("t-a")).toBeUndefined();
    expect(await repo.tripIdForBooking(bPrivate.id)).toBeUndefined();

    // A real viewer of B (linked person) still sees the shared trip read-only.
    await expectStatus("bViewer", "/api/trips/t-a", {}, 200);
    expect((await listBookings("bViewer")).some((b) => b.id === bPrivate.id)).toBe(true);
  });
});

describe("finding 2: removal/leave fences in-flight collaborator writes", () => {
  for (const [label, revoke] of [
    ["removed", removeB],
    ["leaves", bLeaves],
  ] as const) {
    it(`a sharing request paused while B is ${label} republishes nothing`, async () => {
      const { bPrivate } = await scenario();
      const repo = pauseAfter(
        new BookingRepo(env.DB, await bScope(), ring),
        "visibleRow",
        async () => {
          expect((await revoke()).status).toBe(204);
        },
      );
      await expect(
        repo.setSharing(bPrivate.id, {
          visibility: "shared",
          shareCost: true,
          shareConfirmation: true,
        }),
      ).rejects.toThrow(ForbiddenError);
      const row = await bookingRow(bPrivate.id);
      expect(row).toMatchObject({ visibility: "private", share_cost: 0, share_confirmation: 0 });
      expect(row?.confirmation_number).toMatch(/^v2\./);
      // And A sees nothing of it.
      expect((await listBookings("aOwner")).some((b) => b.id === bPrivate.id)).toBe(false);
    });
  }

  it("fences create, edit, status and delete of bookings, and option sharing, after removal", async () => {
    const { bShared } = await scenario();
    const scope = await bScope();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "B opt", cost_cents: 100 }),
      ),
    );
    const bookings = new BookingRepo(env.DB, scope, ring);
    const decisions = new DecisionRepo(env.DB, scope);
    expect((await removeB()).status).toBe(204);

    await expect(
      bookings.create({ tripId: "t-a", kind: "other", title: "late", details: {} }),
    ).rejects.toThrow(ForbiddenError);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM booking WHERE title = 'late'").first("n"),
    ).toBe(0);
    // B's rows are private again, so its stale context can no longer write them.
    const stale = pauseAfter(new BookingRepo(env.DB, scope, ring), "visibleRow", async () => {});
    await expect(stale.update(bShared.id, { title: "late edit" })).rejects.toThrow();
    await expect(
      decisions.setOptionSharing("t-a", group.id, opt.id, {
        visibility: "shared",
        share_cost: true,
      }),
    ).rejects.toThrow();
    expect(
      await env.DB.prepare("SELECT visibility, share_cost FROM decision_option WHERE id = ?")
        .bind(opt.id)
        .first(),
    ).toEqual({ visibility: "private", share_cost: 0 });
    expect((await bookingRow(bShared.id))?.title).toBe("B shared tour");
  });

  it("an option-sharing request paused across removal changes nothing (403)", async () => {
    await joinB();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "B opt", cost_cents: 100 }),
      ),
    );
    const repo = pauseAfter(new DecisionRepo(env.DB, await bScope()), "option", async () => {
      expect((await removeB()).status).toBe(204);
    });
    await expect(
      repo.setOptionSharing("t-a", group.id, opt.id, { visibility: "shared", share_cost: true }),
    ).rejects.toThrow(ForbiddenError);
    expect(
      await env.DB.prepare("SELECT visibility, share_cost FROM decision_option WHERE id = ?")
        .bind(opt.id)
        .first(),
    ).toEqual({ visibility: "private", share_cost: 0 });
  });

  it("a booking edit paused while a household member is removed from B changes nothing", async () => {
    const { bPrivate } = await scenario();
    const repo = pauseAfter(
      new BookingRepo(env.DB, await bScope(), ring),
      "visibleRow",
      async () => {
        await env.DB.prepare(
          "UPDATE household_member SET role = 'viewer' WHERE household_id='hh-b' AND user_id='u-b-owner'",
        ).run();
      },
    );
    await expect(repo.update(bPrivate.id, { title: "demoted edit" })).rejects.toThrow(
      ForbiddenError,
    );
    expect((await bookingRow(bPrivate.id))?.title).toBe("B private flight");
  });
});

describe("finding 3: option edits never reverse a privacy change", () => {
  async function sharedOption() {
    await joinB();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", {
          title: "B opt",
          cost_cents: 100,
          visibility: "shared",
          share_cost: true,
        }),
      ),
    );
    return { group, opt };
  }
  const optionState = (id: string) =>
    env.DB.prepare("SELECT title, visibility, share_cost FROM decision_option WHERE id = ?")
      .bind(id)
      .first();
  const unshare = (groupId: string, optId: string) =>
    call(
      "aOwner",
      `/api/trips/t-a/decisions/${groupId}/options/${optId}/sharing`,
      json("PUT", { visibility: "private" }),
    );

  it("an ordinary edit racing an un-share keeps the un-share", async () => {
    const { group, opt } = await sharedOption();
    const repo = pauseAfter(new DecisionRepo(env.DB, await bScope()), "option", async () => {
      expect((await unshare(group.id, opt.id)).status).toBe(204);
    });
    await repo.saveOption("t-a", group.id, { title: "Renamed", cost_cents: 100 }, opt.id);
    expect(await optionState(opt.id)).toEqual({
      title: "Renamed",
      visibility: "private",
      share_cost: 0,
    });
  });

  it("an explicit sharing edit racing an un-share is a 409, and writes nothing", async () => {
    const { group, opt } = await sharedOption();
    const repo = pauseAfter(new DecisionRepo(env.DB, await bScope()), "option", async () => {
      expect((await unshare(group.id, opt.id)).status).toBe(204);
    });
    await expect(
      repo.saveOption(
        "t-a",
        group.id,
        { title: "Renamed", cost_cents: 100, visibility: "shared", share_cost: true },
        opt.id,
      ),
    ).rejects.toThrow(ConflictError);
    expect(await optionState(opt.id)).toEqual({
      title: "B opt",
      visibility: "private",
      share_cost: 0,
    });
  });

  it("an edit racing removal is refused (403) and writes nothing", async () => {
    const { group, opt } = await sharedOption();
    const repo = pauseAfter(new DecisionRepo(env.DB, await bScope()), "option", async () => {
      expect((await removeB()).status).toBe(204);
    });
    await expect(
      repo.saveOption("t-a", group.id, { title: "Renamed", cost_cents: 100 }, opt.id),
    ).rejects.toThrow(ForbiddenError);
    expect(await optionState(opt.id)).toEqual({
      title: "B opt",
      visibility: "private",
      share_cost: 0,
    });
  });

  it("an individual trip editor can edit an option but never share it", async () => {
    await joinB();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,created_at) VALUES ('t-a','u-a-guest','editor',?)",
    )
      .bind(now)
      .run();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "aOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "A opt", cost_cents: 100 }),
      ),
    );
    const path = `/api/trips/t-a/decisions/${group.id}/options/${opt.id}`;
    await expectStatus("aGuest", path, json("PUT", { title: "A opt 2", cost_cents: 100 }), 200);
    await expectStatus(
      "aGuest",
      path,
      json("PUT", { title: "A opt 3", cost_cents: 100, visibility: "shared" }),
      403,
    );
    await expectStatus(
      "aGuest",
      path,
      json("PUT", { title: "A opt 3", cost_cents: 100, visibility: "private" }),
      403,
    );
    expect(await optionState(opt.id)).toEqual({
      title: "A opt 2",
      visibility: "private",
      share_cost: 0,
    });
  });
});

describe("finding 4: a duplicate merge that loses its race deletes nothing", () => {
  it("leaves every source booking untouched when the keeper changed mid-merge", async () => {
    await joinB();
    const keeper = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
    });
    const source = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
      confirmationNumber: "SRC-ONLY-77",
      costCents: 4200,
    });
    const before = await bookingRow(source.id);
    const repo = pauseAfter(
      new DuplicateRepo(env.DB, ids.aOwner, ring),
      "rebindConfirmation",
      async () => {
        // A concurrent privacy change on the keeper.
        expect(
          (
            await call(
              "aOwner",
              `/api/bookings/${keeper.id}/sharing`,
              json("PUT", { visibility: "shared" }),
            )
          ).status,
        ).toBe(200);
      },
    );
    await expect(repo.merge("t-a", keeper.id, [source.id])).rejects.toThrow(ConflictError);
    expect(await bookingRow(source.id)).toEqual(before);
    expect(
      await env.DB.prepare("SELECT cost_cents FROM booking WHERE id = ?")
        .bind(source.id)
        .first("cost_cents"),
    ).toBe(4200);
    expect(await bookingRow(keeper.id)).toMatchObject({
      visibility: "shared",
      confirmation_number: null,
    });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM write_claim").first("n")).toBe(0);
    // Without the race, the same merge goes through.
    const merged = await new DuplicateRepo(env.DB, ids.aOwner, ring).merge("t-a", keeper.id, [
      source.id,
    ]);
    expect(merged.id).toBe(keeper.id);
    expect(await bookingRow(source.id)).toBeNull();
  });
});

describe("finding 5: deleting the host trip never destroys another household's items", () => {
  it("refuses (409) for the host owner and for an individual trip editor while B has items", async () => {
    const { bPrivate, bShared } = await scenario();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,created_at) VALUES ('t-a','u-a-guest','editor',?)",
    )
      .bind(now)
      .run();
    await expectStatus("aOwner", "/api/trips/t-a", { method: "DELETE" }, 409);
    await expectStatus("aGuest", "/api/trips/t-a", { method: "DELETE" }, 409);
    expect(await bookingRow(bPrivate.id)).not.toBeNull();
    expect(await bookingRow(bShared.id)).not.toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM trip WHERE id='t-a'").first("n")).toBe(
      1,
    );
  });

  it("refuses while only a private decision option of B remains, and deletes once B's items are gone", async () => {
    await joinB();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "B private", cost_cents: 1 }),
      ),
    );
    await expectStatus("aOwner", "/api/trips/t-a", { method: "DELETE" }, 409);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM decision_option WHERE id = ?")
        .bind(opt.id)
        .first("n"),
    ).toBe(1);
    await expectStatus(
      "bOwner",
      `/api/trips/t-a/decisions/${group.id}/options/${opt.id}`,
      json("DELETE", {}),
      204,
    );
    await expectStatus("aOwner", "/api/trips/t-a", { method: "DELETE" }, 204);
  });
});

describe("finding 6: revocation and re-sealing commit atomically", () => {
  class FlakyRepo extends CollaborativeTripRepo {
    static failures = 0;
    protected override ownerKeys(householdId: string) {
      const real = super.ownerKeys(householdId);
      return {
        seal: async (...args: Parameters<typeof real.seal>) => {
          if (FlakyRepo.failures > 0) {
            FlakyRepo.failures--;
            throw new Error("injected key failure");
          }
          return await real.seal(...args);
        },
      };
    }
  }

  it("rolls back entirely on a key failure, and a retry then succeeds", async () => {
    const { bShared } = await scenario();
    await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: true }),
    );
    const sealed = (await bookingRow(bShared.id))!.confirmation_number!;
    expect(sealed).toMatch(/^t1\./);

    FlakyRepo.failures = 1;
    await expect(
      new FlakyRepo(env.DB, ids.aOwner, ring).removeHousehold("t-a", "hh-b"),
    ).rejects.toThrow(/injected/);
    // Nothing happened: still collaborating, still shared, ciphertext unchanged.
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n"),
    ).toBe(1);
    expect(await bookingRow(bShared.id)).toMatchObject({
      visibility: "shared",
      share_confirmation: 1,
      confirmation_number: sealed,
    });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM write_claim").first("n")).toBe(0);

    await new FlakyRepo(env.DB, ids.aOwner, ring).removeHousehold("t-a", "hh-b");
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n"),
    ).toBe(0);
    const after = await bookingRow(bShared.id);
    expect(after).toMatchObject({ visibility: "private", share_cost: 0, share_confirmation: 0 });
    expect(after?.confirmation_number).toMatch(/^v2\./);
    expect(await body(await call("bOwner", `/api/trips/t-b/bookings`))).toEqual([]);
  });

  it("a ciphertext that changes mid-revocation is not clobbered; the revocation re-reads and completes", async () => {
    const { bShared } = await scenario();
    await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: true }),
    );
    const repo = new CollaborativeTripRepo(env.DB, ids.aOwner, ring);
    const keys = repo as unknown as {
      tripKeys: (t: string) => { open: (...a: unknown[]) => Promise<string> };
    };
    const realTripKeys = keys.tripKeys.bind(repo);
    let raced = false;
    keys.tripKeys = (t: string) => {
      const real = realTripKeys(t);
      return {
        open: async (...a: unknown[]) => {
          const plain = await real.open(...a);
          if (!raced) {
            raced = true;
            // B changes the number while A's revocation is preparing.
            expect(
              (
                await call(
                  "bOwner",
                  `/api/bookings/${bShared.id}`,
                  json("PUT", { confirmationNumber: "BSHR-NEW-1" }),
                )
              ).status,
            ).toBe(200);
          }
          return plain;
        },
      };
    };
    await repo.removeHousehold("t-a", "hh-b");
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n"),
    ).toBe(0);
    expect((await bookingRow(bShared.id))?.confirmation_number).toMatch(/^v2\./);
    // The NEW number survived, sealed under B's own key -- not the stale one.
    const stored = (await bookingRow(bShared.id))!.confirmation_number!;
    expect(
      await householdCipher(env.DB, "hh-b", ring).open(confirmationRef(bShared.id), stored),
    ).toBe("BSHR-NEW-1");
  });
});

describe("finding 7: a cross-household reveal is always on the owner's record", () => {
  it("records both households' entries even if the booking is un-shared right after decryption", async () => {
    const { bShared } = await scenario();
    await call(
      "bOwner",
      `/api/bookings/${bShared.id}/sharing`,
      json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: true }),
    );
    const revealed = await new BookingRepo(env.DB, ids.aOwner, ring).revealConfirmationDetailed(
      bShared.id,
      "t-a",
    );
    expect(revealed.value).toBe("BSHR-9999");
    // Paused here: B un-shares (and could delete) before the audit write.
    expect(
      (
        await call(
          "bOwner",
          `/api/bookings/${bShared.id}/sharing`,
          json("PUT", { visibility: "private" }),
        )
      ).status,
    ).toBe(200);
    await new AuditRepo(env.DB, ids.aOwner).recordCrossHouseholdReveal(revealed.ownerHouseholdId, {
      subjectId: bShared.id,
      tripId: "t-a",
    });
    const rows = await env.DB.prepare(
      "SELECT household_id FROM audit_log WHERE event='confirmation_reveal' AND subject_id = ? ORDER BY household_id",
    )
      .bind(bShared.id)
      .all();
    expect(rows.results).toEqual([{ household_id: "hh-a" }, { household_id: "hh-b" }]);
  });

  it("refuses to treat an own-household reveal as cross-household", async () => {
    await expect(
      new AuditRepo(env.DB, ids.aOwner).recordCrossHouseholdReveal("hh-a", {
        subjectId: "x",
        tripId: "t-a",
      }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Adversarial re-review regressions (#96, review of de3f174)
// ---------------------------------------------------------------------------

describe("re-review 1: deleting a household never destroys another household's items", () => {
  async function seedForwardAddress() {
    await env.DB.prepare(
      "INSERT INTO household_settings (household_id, forward_address, created_at, updated_at) VALUES ('hh-a','alpha@ingest.example',?,?)",
    )
      .bind(now, now)
      .run();
  }
  const deleteA = () => call("aOwner", "/api/household", json("DELETE", { confirmName: "Alpha" }));
  async function assertAIntact() {
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM household WHERE id='hh-a'").first("n"),
    ).toBe(1);
    expect(
      await env.DB.prepare(
        "SELECT forward_address FROM household_settings WHERE household_id='hh-a'",
      ).first("forward_address"),
    ).toBe("alpha@ingest.example");
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM retired_forward_address WHERE forward_address='alpha@ingest.example'",
      ).first("n"),
    ).toBe(0);
  }

  it("refuses (409) while a collaborator's booking is on one of its trips", async () => {
    await seedForwardAddress();
    const { bPrivate, bShared } = await scenario();
    expect((await deleteA()).status).toBe(409);
    await assertAIntact();
    expect(await bookingRow(bPrivate.id)).not.toBeNull();
    expect(await bookingRow(bShared.id)).not.toBeNull();
  });

  it("refuses (409) while only a collaborator's private decision option remains", async () => {
    await seedForwardAddress();
    await joinB();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "B private", cost_cents: 1 }),
      ),
    );
    expect((await deleteA()).status).toBe(409);
    await assertAIntact();
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM decision_option WHERE id = ?")
        .bind(opt.id)
        .first("n"),
    ).toBe(1);
  });

  it("refuses (409) for items a DEPARTED collaborator kept, and deletes once they are gone", async () => {
    await seedForwardAddress();
    const { bPrivate } = await scenario();
    expect((await bLeaves()).status).toBe(204);
    expect((await deleteA()).status).toBe(409);
    await assertAIntact();
    expect(await bookingRow(bPrivate.id)).not.toBeNull();

    await env.DB.prepare("DELETE FROM booking WHERE owner_household_id = 'hh-b'").run();
    expect((await deleteA()).status).toBe(204);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM household WHERE id='hh-a'").first("n"),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM retired_forward_address WHERE forward_address='alpha@ingest.example'",
      ).first("n"),
    ).toBe(1);
  });
});

describe("re-review 2: writer fences hold for host callers in numbered AND anonymous modes", () => {
  const aAdminCtx = { householdId: "hh-a", userId: "u-a-admin", role: "admin" } as HouseholdContext;
  const aGuestCtx = {
    householdId: "hh-a",
    userId: "u-a-guest",
    role: "admin",
    tripRole: "editor",
    householdRole: "viewer",
  } as HouseholdContext;
  const demoteAdmin = async () => {
    await env.DB.prepare(
      "UPDATE household_member SET role='viewer' WHERE household_id='hh-a' AND user_id='u-a-admin'",
    ).run();
  };
  const removeAdmin = async () => {
    await env.DB.prepare(
      "DELETE FROM household_member WHERE household_id='hh-a' AND user_id='u-a-admin'",
    ).run();
  };
  const revokeGuest = async () => {
    await env.DB.prepare(
      "DELETE FROM trip_member WHERE trip_id='t-a' AND user_id='u-a-guest'",
    ).run();
  };
  const callers = [
    ["host admin demoted", aAdminCtx, demoteAdmin],
    ["host admin removed", aAdminCtx, removeAdmin],
    ["individual trip editor revoked", aGuestCtx, revokeGuest],
  ] as const;

  async function setup() {
    await joinB();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,created_at) VALUES ('t-a','u-a-guest','editor',?)",
    )
      .bind(now)
      .run();
    const keeper = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
    });
    const source = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
      costCents: 500,
    });
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "aOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "A opt", cost_cents: 100 }),
      ),
    );
    return { keeper, source, group, opt };
  }
  const groupRow = (id: string) =>
    env.DB.prepare("SELECT status, booking_id FROM decision_group WHERE id = ?").bind(id).first();

  for (const [label, ctx, revoke] of callers) {
    it(`${label}: duplicate merge (anonymous fence) deletes nothing`, async () => {
      const { keeper, source } = await setup();
      const before = await bookingRow(source.id);
      const repo = pauseAfter(new DuplicateRepo(env.DB, ctx, ring), "rebindConfirmation", revoke);
      await expect(repo.merge("t-a", keeper.id, [source.id])).rejects.toThrow(ForbiddenError);
      expect(await bookingRow(source.id)).toEqual(before);
    });

    it(`${label}: chooseOption (anonymous fence) promotes nothing`, async () => {
      const { group, opt } = await setup();
      const repo = pauseAfter(new DecisionRepo(env.DB, ctx), "option", revoke);
      await expect(repo.chooseOption("t-a", group.id, opt.id)).rejects.toThrow(ForbiddenError);
      expect(await groupRow(group.id)).toEqual({ status: "open", booking_id: null });
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS n FROM booking WHERE title='A opt'").first("n"),
      ).toBe(0);
    });

    it(`${label}: reopenGroup (anonymous fence) undoes nothing`, async () => {
      const { group, opt } = await setup();
      const { bookingId } = await new DecisionRepo(env.DB, ids.aOwner).chooseOption(
        "t-a",
        group.id,
        opt.id,
      );
      const repo = pauseAfter(new DecisionRepo(env.DB, ctx), "group", revoke);
      await expect(repo.reopenGroup("t-a", group.id)).rejects.toThrow(ForbiddenError);
      expect(await groupRow(group.id)).toEqual({ status: "decided", booking_id: bookingId });
      expect(await bookingRow(bookingId)).not.toBeNull();
    });

    it(`${label}: booking edit (numbered fence) changes nothing`, async () => {
      const { keeper } = await setup();
      const repo = pauseAfter(new BookingRepo(env.DB, ctx, ring), "visibleRow", revoke);
      await expect(repo.update(keeper.id, { title: "late" })).rejects.toThrow(ForbiddenError);
      expect((await bookingRow(keeper.id))?.title).toBe("Dinner");
    });
  }

  it("the same host callers, NOT revoked, still merge, choose and reopen", async () => {
    const { keeper, source, group, opt } = await setup();
    await new DuplicateRepo(env.DB, aAdminCtx, ring).merge("t-a", keeper.id, [source.id]);
    expect(await bookingRow(source.id)).toBeNull();
    const { bookingId } = await new DecisionRepo(env.DB, aGuestCtx).chooseOption(
      "t-a",
      group.id,
      opt.id,
    );
    expect(await bookingRow(bookingId)).not.toBeNull();
    await new DecisionRepo(env.DB, aAdminCtx).reopenGroup("t-a", group.id);
    expect(await groupRow(group.id)).toEqual({ status: "open", booking_id: null });
  });
});

describe("re-review 3: a merge refuses ANY concurrent edit to a row it read", () => {
  async function pair() {
    const keeper = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
    });
    const source = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
      costCents: 4200,
    });
    return { keeper, source };
  }
  const edits: [
    string,
    (keeper: Booking, source: Booking) => Response | Promise<Response>,
    (keeper: Booking, source: Booking) => Promise<void>,
  ][] = [
    [
      "source cost",
      (_k, s) => call("aOwner", `/api/bookings/${s.id}`, json("PUT", { costCents: 9900 })),
      async (_k, s) => {
        expect(
          await env.DB.prepare("SELECT cost_cents FROM booking WHERE id = ?")
            .bind(s.id)
            .first("cost_cents"),
        ).toBe(9900);
      },
    ],
    [
      "source details",
      (_k, s) =>
        call("aOwner", `/api/bookings/${s.id}`, json("PUT", { details: { note: "window table" } })),
      async (_k, s) => {
        expect(
          await env.DB.prepare("SELECT details FROM booking WHERE id = ?")
            .bind(s.id)
            .first("details"),
        ).toContain("window table");
      },
    ],
    [
      "source card",
      (_k, s) => call("aOwner", `/api/bookings/${s.id}`, json("PUT", { paidWithCardId: "card-a" })),
      async (_k, s) => {
        expect(
          await env.DB.prepare("SELECT paid_with_card_id FROM booking WHERE id = ?")
            .bind(s.id)
            .first("paid_with_card_id"),
        ).toBe("card-a");
      },
    ],
    [
      "keeper location",
      (k) => call("aOwner", `/api/bookings/${k.id}`, json("PUT", { location: "Rua Augusta" })),
      async (k) => {
        expect(
          await env.DB.prepare("SELECT location FROM booking WHERE id = ?")
            .bind(k.id)
            .first("location"),
        ).toBe("Rua Augusta");
      },
    ],
  ];

  for (const [label, edit, verify] of edits) {
    it(`${label} edited mid-merge: 409, both rows exactly as the editor left them`, async () => {
      const { keeper, source } = await pair();
      const repo = pauseAfter(
        new DuplicateRepo(env.DB, ids.aOwner, ring),
        "rebindConfirmation",
        async () => {
          expect((await edit(keeper, source)).status).toBe(200);
        },
      );
      await expect(repo.merge("t-a", keeper.id, [source.id])).rejects.toThrow(ConflictError);
      expect(await bookingRow(source.id)).not.toBeNull();
      expect(await bookingRow(keeper.id)).not.toBeNull();
      await verify(keeper, source);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM write_claim").first("n")).toBe(0);
    });
  }

  it("merges three duplicates at once (fingerprint stays within D1's parameter limit)", async () => {
    const { keeper, source } = await pair();
    const third = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
    });
    const merged = await new DuplicateRepo(env.DB, ids.aOwner, ring).merge("t-a", keeper.id, [
      source.id,
      third.id,
    ]);
    expect(merged.costCents).toBe(4200);
    expect(await bookingRow(source.id)).toBeNull();
    expect(await bookingRow(third.id)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Final re-review regressions (#96, review of 43a11bb)
// ---------------------------------------------------------------------------

/**
 * A D1 handle that records the most parameters any single statement bound.
 * Cloudflare D1 refuses a statement with more than 100; local workerd does
 * not enforce it, so the count itself is the assertion.
 */
function countingDb(): { db: D1Database; maxParams: () => number } {
  let max = 0;
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, key) {
        if (key === "bind") {
          return (...args: unknown[]) => {
            max = Math.max(max, args.length);
            return target.bind(...args);
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrapStatement(target.prepare(sql));
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return { db, maxParams: () => max };
}

/** Like pauseAfter, but runs `during` BEFORE the method's first call. */
function pauseBefore<T extends object>(repo: T, method: string, during: () => Promise<unknown>): T {
  const target = repo as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[method]!.bind(repo);
  let fired = false;
  target[method] = async (...args: unknown[]) => {
    if (!fired) {
      fired = true;
      await during();
    }
    return original(...args);
  };
  return repo;
}

describe("final review 1: host writes re-check live membership even after the last collaborator leaves", () => {
  const aAdminCtx = { householdId: "hh-a", userId: "u-a-admin", role: "admin" } as HouseholdContext;
  const aGuestCtx = {
    householdId: "hh-a",
    userId: "u-a-guest",
    role: "admin",
    tripRole: "editor",
    householdRole: "viewer",
  } as HouseholdContext;
  const lastCollaboratorLeaves = async () => {
    await env.DB.prepare("DELETE FROM trip_collaborator_household WHERE trip_id = 't-a'").run();
  };
  const revocations = [
    [
      "host admin demoted",
      aAdminCtx,
      "UPDATE household_member SET role='viewer' WHERE household_id='hh-a' AND user_id='u-a-admin'",
    ],
    [
      "host admin removed",
      aAdminCtx,
      "DELETE FROM household_member WHERE household_id='hh-a' AND user_id='u-a-admin'",
    ],
    [
      "trip editor revoked",
      aGuestCtx,
      "DELETE FROM trip_member WHERE trip_id='t-a' AND user_id='u-a-guest'",
    ],
  ] as const;

  async function setup() {
    await joinB();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,created_at) VALUES ('t-a','u-a-guest','editor',?)",
    )
      .bind(now)
      .run();
    const keeper = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
    });
    const source = await createBooking("aOwner", "t-a", {
      title: "Dinner",
      startsAt: "2026-12-10T18:00:00Z",
      startsAtTz: "UTC",
      costCents: 500,
    });
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const opt = await body<{ id: string }>(
      await call(
        "aOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "A opt", cost_cents: 100 }),
      ),
    );
    return { keeper, source, group, opt };
  }
  const groupRow = (id: string) =>
    env.DB.prepare("SELECT status, booking_id FROM decision_group WHERE id = ?").bind(id).first();

  for (const [label, ctx, revokeSql] of revocations) {
    const revoke = async () => {
      await env.DB.prepare(revokeSql).run();
      await lastCollaboratorLeaves();
    };

    it(`${label} + last collaborator leaves: merge (anonymous) deletes nothing`, async () => {
      const { keeper, source } = await setup();
      const before = await bookingRow(source.id);
      const repo = pauseAfter(new DuplicateRepo(env.DB, ctx, ring), "rebindConfirmation", revoke);
      await expect(repo.merge("t-a", keeper.id, [source.id])).rejects.toThrow(ForbiddenError);
      expect(await bookingRow(source.id)).toEqual(before);
    });

    it(`${label} + last collaborator leaves: chooseOption (anonymous) promotes nothing`, async () => {
      const { group, opt } = await setup();
      const repo = pauseAfter(new DecisionRepo(env.DB, ctx), "option", revoke);
      await expect(repo.chooseOption("t-a", group.id, opt.id)).rejects.toThrow(ForbiddenError);
      expect(await groupRow(group.id)).toEqual({ status: "open", booking_id: null });
    });

    it(`${label} + last collaborator leaves: reopenGroup (anonymous) undoes nothing`, async () => {
      const { group, opt } = await setup();
      const { bookingId } = await new DecisionRepo(env.DB, ids.aOwner).chooseOption(
        "t-a",
        group.id,
        opt.id,
      );
      const repo = pauseAfter(new DecisionRepo(env.DB, ctx), "group", revoke);
      await expect(repo.reopenGroup("t-a", group.id)).rejects.toThrow(ForbiddenError);
      expect(await groupRow(group.id)).toEqual({ status: "decided", booking_id: bookingId });
      expect(await bookingRow(bookingId)).not.toBeNull();
    });

    it(`${label} + last collaborator leaves: booking edit (numbered) changes nothing`, async () => {
      const { keeper } = await setup();
      const repo = pauseAfter(new BookingRepo(env.DB, ctx, ring), "visibleRow", revoke);
      await expect(repo.update(keeper.id, { title: "late" })).rejects.toThrow(ForbiddenError);
      expect((await bookingRow(keeper.id))?.title).toBe("Dinner");
    });
  }

  it("a trip that never had a collaborator is fenced too", async () => {
    const keeper = await createBooking("aOwner", "t-a", { title: "Solo" });
    const repo = pauseAfter(new BookingRepo(env.DB, aAdminCtx, ring), "visibleRow", async () => {
      await env.DB.prepare(
        "UPDATE household_member SET role='viewer' WHERE household_id='hh-a' AND user_id='u-a-admin'",
      ).run();
    });
    await expect(repo.update(keeper.id, { title: "late" })).rejects.toThrow(ForbiddenError);
    expect((await bookingRow(keeper.id))?.title).toBe("Solo");
  });
});

describe("final review 2: claim statements stay within D1's 100-parameter limit", () => {
  it("removes a household with 23 trip-sealed confirmations in one atomic batch", async () => {
    await joinB();
    const created: Booking[] = [];
    for (let i = 0; i < 23; i++) {
      created.push(
        await createBooking("bOwner", "t-a", {
          title: `B ${i}`,
          confirmationNumber: `B-CONF-${i}`,
          visibility: "shared",
          shareConfirmation: true,
        }),
      );
    }
    for (const b of created) expect(await storedConfirmation(b.id)).toMatch(/^t1\./);

    const { db, maxParams } = countingDb();
    await new CollaborativeTripRepo(db, ids.aOwner, ring).removeHousehold("t-a", "hh-b");
    expect(maxParams()).toBeGreaterThan(0);
    expect(maxParams()).toBeLessThanOrEqual(100);

    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM trip_collaborator_household WHERE trip_id='t-a'",
      ).first("n"),
    ).toBe(0);
    const toB = await householdCipher(env.DB, "hh-b", ring);
    for (const [i, b] of created.entries()) {
      const row = await bookingRow(b.id);
      expect(row).toMatchObject({ visibility: "private", share_confirmation: 0 });
      expect(row!.confirmation_number).not.toMatch(/^t1\./);
      expect(await toB.open(confirmationRef(b.id), row!.confirmation_number!)).toBe(`B-CONF-${i}`);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM write_claim").first("n")).toBe(0);
  });

  // 30 is the reviewer's boundary (101 parameters under per-row binding);
  // 45 is far past it whatever the fence costs.
  it.each([30, 45])(
    "merges %i bookings on a collaborative trip in one atomic batch",
    async (count) => {
      await joinB();
      const all: Booking[] = [];
      for (let i = 0; i < count; i++) {
        all.push(
          await createBooking("aOwner", "t-a", {
            title: "Dinner",
            startsAt: "2026-12-10T18:00:00Z",
            startsAtTz: "UTC",
          }),
        );
      }
      const [keeper, ...rest] = all;
      const { db, maxParams } = countingDb();
      await new DuplicateRepo(db, ids.aOwner, ring).merge(
        "t-a",
        keeper!.id,
        rest.map((b) => b.id),
      );
      expect(maxParams()).toBeGreaterThan(0);
      expect(maxParams()).toBeLessThanOrEqual(100);
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS n FROM booking WHERE trip_id='t-a'").first("n"),
      ).toBe(1);
      expect(await bookingRow(keeper!.id)).not.toBeNull();
    },
  );

  it("a 30-booking merge that loses its race to one source edit still changes nothing", async () => {
    const all: Booking[] = [];
    for (let i = 0; i < 30; i++) {
      all.push(
        await createBooking("aOwner", "t-a", {
          title: "Dinner",
          startsAt: "2026-12-10T18:00:00Z",
          startsAtTz: "UTC",
        }),
      );
    }
    const [keeper, ...rest] = all;
    const repo = pauseAfter(
      new DuplicateRepo(env.DB, ids.aOwner, ring),
      "rebindConfirmation",
      async () => {
        expect(
          (
            await call(
              "aOwner",
              `/api/bookings/${rest[29 - 1]!.id}`,
              json("PUT", { costCents: 9900 }),
            )
          ).status,
        ).toBe(200);
      },
    );
    await expect(
      repo.merge(
        "t-a",
        keeper!.id,
        rest.map((b) => b.id),
      ),
    ).rejects.toThrow(ConflictError);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM booking WHERE trip_id='t-a'").first("n"),
    ).toBe(30);
  });
});

describe("final review 3: reopening a decision is all-or-nothing", () => {
  async function decidedByB() {
    await joinB();
    const group = await body<{ id: string }>(
      await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })),
    );
    const option = await body<{ id: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options`,
        json("POST", { title: "B hotel", cost_cents: 100, visibility: "shared" }),
      ),
    );
    const { bookingId } = await body<{ bookingId: string }>(
      await call(
        "bOwner",
        `/api/trips/t-a/decisions/${group.id}/options/${option.id}/choose`,
        json("POST", {}),
      ),
    );
    return { group, option, bookingId };
  }
  const state = async (groupId: string) => ({
    group: await env.DB.prepare("SELECT status, booking_id FROM decision_group WHERE id = ?")
      .bind(groupId)
      .first(),
    options: (
      await env.DB.prepare("SELECT id, status FROM decision_option WHERE group_id = ? ORDER BY id")
        .bind(groupId)
        .all()
    ).results,
  });

  it("a host moderator's reopen paused across B un-sharing the promoted booking: 409, zero mutations", async () => {
    const { group, bookingId } = await decidedByB();
    const before = await state(group.id);
    expect(before.group).toEqual({ status: "decided", booking_id: bookingId });
    const repo = pauseBefore(new DecisionRepo(env.DB, ids.aOwner), "unscopedBatchRun", async () => {
      expect(
        (
          await call(
            "bOwner",
            `/api/bookings/${bookingId}/sharing`,
            json("PUT", { visibility: "private" }),
          )
        ).status,
      ).toBe(200);
    });
    await expect(repo.reopenGroup("t-a", group.id)).rejects.toThrow(ConflictError);
    expect(await state(group.id)).toEqual(before);
    expect(await bookingRow(bookingId)).toMatchObject({ visibility: "private" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM write_claim").first("n")).toBe(0);
  });

  it("a reopen paused across a re-decision changes nothing either", async () => {
    const { group, bookingId } = await decidedByB();
    const repo = pauseBefore(new DecisionRepo(env.DB, ids.aOwner), "unscopedBatchRun", async () => {
      await env.DB.prepare("UPDATE decision_group SET booking_id = NULL WHERE id = ?")
        .bind(group.id)
        .run();
    });
    await expect(repo.reopenGroup("t-a", group.id)).rejects.toThrow(ConflictError);
    expect(await state(group.id)).toMatchObject({ group: { status: "decided", booking_id: null } });
    expect(await bookingRow(bookingId)).not.toBeNull();
  });

  it("the uncontested reopen still works for the moderator and the owner", async () => {
    const first = await decidedByB();
    await new DecisionRepo(env.DB, ids.aOwner).reopenGroup("t-a", first.group.id);
    expect((await state(first.group.id)).group).toEqual({ status: "open", booking_id: null });
    expect(await bookingRow(first.bookingId)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Final re-review regression (#96, review of d7b07af): management mutations
// re-check live authority inside their own SQL
// ---------------------------------------------------------------------------

describe("collaboration management refuses a caller who lost their role mid-request", () => {
  const aAdminCtx = { householdId: "hh-a", userId: "u-a-admin", role: "admin" } as HouseholdContext;
  const removeAdmin = async () => {
    await env.DB.prepare(
      "DELETE FROM household_member WHERE household_id='hh-a' AND user_id='u-a-admin'",
    ).run();
  };
  const demoteBOwner = async () => {
    await env.DB.prepare(
      "UPDATE household_member SET role='admin' WHERE household_id='hh-b' AND user_id='u-b-owner'",
    ).run();
  };
  const snapshot = async () => ({
    invites: (
      await env.DB.prepare(
        "SELECT id, role, accepted_at, revoked_at, claim_id, accepted_by_household_id FROM trip_collaborator_invite ORDER BY id",
      ).all()
    ).results,
    households: (
      await env.DB.prepare(
        "SELECT trip_id, household_id, role FROM trip_collaborator_household ORDER BY household_id",
      ).all()
    ).results,
    bookings: (
      await env.DB.prepare(
        "SELECT id, visibility, share_cost, share_confirmation, confirmation_number FROM booking ORDER BY id",
      ).all()
    ).results,
    claims: await env.DB.prepare("SELECT COUNT(*) AS n FROM write_claim").first("n"),
  });
  const repo = (ctx: HouseholdContext) => new CollaborativeTripRepo(env.DB, ctx, ring);

  it("createInvite: removed host admin -> 403, no invite written", async () => {
    const before = await snapshot();
    const r = pauseAfter(repo(aAdminCtx), "requireManager", removeAdmin);
    await expect(r.createInvite("t-a", "contributor")).rejects.toThrow(ForbiddenError);
    expect(await snapshot()).toEqual(before);
  });

  it("revokeInvite: removed host admin -> 403, invite still live and redeemable", async () => {
    const { token } = await inviteToken();
    const inviteId = (await env.DB.prepare("SELECT id FROM trip_collaborator_invite").first(
      "id",
    )) as string;
    const before = await snapshot();
    const r = pauseAfter(repo(aAdminCtx), "inviteRow", removeAdmin);
    await expect(r.revokeInvite("t-a", inviteId)).rejects.toThrow(ForbiddenError);
    expect(await snapshot()).toEqual(before);
    expect((await call("bOwner", "/api/trip-invites/redeem", json("POST", { token }))).status).toBe(
      200,
    );
  });

  it("setRole: removed host admin -> 403, role unchanged", async () => {
    await joinB("contributor");
    const before = await snapshot();
    const r = pauseAfter(repo(aAdminCtx), "requireManager", removeAdmin);
    await expect(r.setRole("t-a", "hh-b", "viewer")).rejects.toThrow(ForbiddenError);
    expect(await snapshot()).toEqual(before);
  });

  it("removeHousehold: removed host admin -> 403, membership, sharing and ciphertext untouched", async () => {
    await scenario();
    await call(
      "bOwner",
      "/api/trips/t-a/bookings",
      json("POST", {
        kind: "other",
        details: {},
        title: "B conf",
        confirmationNumber: "B-77",
        visibility: "shared",
        shareConfirmation: true,
      }),
    );
    const before = await snapshot();
    const r = pauseBefore(repo(aAdminCtx), "unscopedBatchRun", removeAdmin);
    await expect(r.removeHousehold("t-a", "hh-b")).rejects.toThrow(ForbiddenError);
    expect(await snapshot()).toEqual(before);
  });

  it("leave: demoted collaborating owner -> 403, still collaborating, nothing re-sealed", async () => {
    await scenario();
    await call(
      "bOwner",
      "/api/trips/t-a/bookings",
      json("POST", {
        kind: "other",
        details: {},
        title: "B conf",
        confirmationNumber: "B-77",
        visibility: "shared",
        shareConfirmation: true,
      }),
    );
    const before = await snapshot();
    const r = pauseBefore(repo(ids.bOwner), "unscopedBatchRun", demoteBOwner);
    await expect(r.removeHousehold("t-a", "hh-b")).rejects.toThrow(ForbiddenError);
    expect(await snapshot()).toEqual(before);
  });

  it("redeemInvite: demoted redeeming owner -> 403, invite unclaimed, no membership", async () => {
    const { token } = await inviteToken();
    const before = await snapshot();
    const r = pauseBefore(repo(ids.bOwner), "unscopedBatchRun", demoteBOwner);
    await expect(r.redeem(token)).rejects.toThrow(ForbiddenError);
    expect(await snapshot()).toEqual(before);
    // The invite is still good for an actual owner.
    await env.DB.prepare(
      "UPDATE household_member SET role='owner' WHERE household_id='hh-b' AND user_id='u-b-owner'",
    ).run();
    expect((await call("bOwner", "/api/trip-invites/redeem", json("POST", { token }))).status).toBe(
      200,
    );
  });

  it("the same calls still succeed for callers who keep their role", async () => {
    const { invite } = await repo(aAdminCtx).createInvite("t-a", "viewer");
    await repo(aAdminCtx).revokeInvite("t-a", invite.id);
    await joinB("contributor");
    expect((await repo(aAdminCtx).setRole("t-a", "hh-b", "viewer")).role).toBe("viewer");
    await repo(aAdminCtx).removeHousehold("t-a", "hh-b");
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n"),
    ).toBe(0);
  });
});

describe("BookingRepo.listByTrip key-resolution caching for shared t1. confirmations", () => {
  it("executes 2 key-resolution D1 queries (1 trip + 1 trip_key) instead of 2K across K concurrent shared bookings", async () => {
    await joinB("contributor");
    const K = 6;
    const expectedConfirmations: string[] = [];
    for (let i = 0; i < K; i++) {
      const conf = `CONF-SHARED-${String(i + 1).padStart(4, "0")}`;
      expectedConfirmations.push(conf);
      const res = await call(
        "aOwner",
        "/api/trips/t-a/bookings",
        json("POST", {
          kind: "other",
          details: {},
          title: `Shared booking ${i + 1}`,
          confirmationNumber: conf,
          visibility: "shared",
          shareConfirmation: true,
        }),
      );
      expect(res.status).toBe(201);
    }

    // Verify all K bookings are stored as t1. envelopes.
    const stored = await env.DB.prepare(
      "SELECT confirmation_number FROM booking WHERE trip_id = 't-a' ORDER BY title",
    ).all<{ confirmation_number: string }>();
    expect(stored.results).toHaveLength(K);
    for (const row of stored.results) {
      expect(row.confirmation_number.startsWith("t1.")).toBe(true);
    }

    // Read all K shared bookings concurrently through a fresh BookingRepo instance.
    const collabCtx: HouseholdContext = {
      householdId: "hh-a",
      userId: USERS.bOwner.id,
      role: "admin",
      collaboration: {
        tripId: "t-a",
        callerHouseholdId: "hh-b",
        callerHouseholdRole: "owner",
        collaboratorRole: "contributor",
      },
    };
    const bookingRepo = new BookingRepo(env.DB, collabCtx, ring);
    const prepareSpy = vi.spyOn(env.DB, "prepare");
    try {
      const bookings = await bookingRepo.listByTrip("t-a");
      expect(bookings).toHaveLength(K);
      const masked = bookings.map((b) => b.confirmationNumberMasked).sort();
      expect(masked).toEqual(expectedConfirmations.map((c) => `••••${c.slice(-4)}`).sort());

      // listByTrip runs 1 trip existence check (I5) before reading bookings;
      // key resolution for all K shared t1. confirmations adds 1 trip query
      // and 1 trip_key query (2 key-resolution queries total instead of 2K).
      const tripQueries = prepareSpy.mock.calls.filter(([sql]) =>
        /SELECT\s+id\s+FROM\s+trip\b/i.test(sql),
      );
      const tripKeyStoreQueries = prepareSpy.mock.calls.filter(([sql]) =>
        /FROM\s+trip_key\b/i.test(sql),
      );
      expect(tripQueries).toHaveLength(2);
      expect(tripKeyStoreQueries).toHaveLength(1);
    } finally {
      prepareSpy.mockRestore();
    }
  });
});
