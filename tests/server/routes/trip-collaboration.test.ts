import { beforeEach, describe, expect, it } from "vitest";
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
import { TenantScopeError } from "../../../src/server/repos/base.js";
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

const ring = new Keyring("collab-test", { "collab-test": crypto.getRandomValues(new Uint8Array(32)) });
const bindings = { DB: env.DB } as unknown as AppBindings;

const USERS = {
  aOwner: { id: "u-a-owner", email: "a-owner@example.com", household: "hh-a", role: "owner" },
  aAdmin: { id: "u-a-admin", email: "a-admin@example.com", household: "hh-a", role: "admin" },
  bOwner: { id: "u-b-owner", email: "b-owner@example.com", household: "hh-b", role: "owner" },
  bAdmin: { id: "u-b-admin", email: "b-admin@example.com", household: "hh-b", role: "admin" },
  bViewer: { id: "u-b-viewer", email: "b-viewer@example.com", household: "hh-b", role: "viewer" },
  cOwner: { id: "u-c-owner", email: "c-owner@example.com", household: "hh-c", role: "owner" },
} as const;
type Who = keyof typeof USERS;

const app = createApp({
  ring,
  authenticate: async (req) => {
    const who = req.headers.get("x-test-user") as Who | null;
    const user = who ? USERS[who] : undefined;
    if (!user) throw new Error("test request without x-test-user");
    return { userId: user.id, email: user.email, displayName: null, via: "override" } satisfies Principal;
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
  for (const [id, name] of [["hh-a", "Alpha"], ["hh-b", "Bravo"], ["hh-c", "Charlie"]]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)").bind(id, name, now).run();
  }
  for (const user of Object.values(USERS)) {
    await env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)").bind(user.id, user.email, now).run();
    await env.DB.prepare("INSERT INTO household_member (household_id,user_id,role) VALUES (?,?,?)")
      .bind(user.household, user.id, user.role).run();
  }
  await env.DB.prepare(
    `INSERT INTO trip (id,household_id,title,destination,created_at) VALUES
       ('t-a','hh-a','Lisbon','Lisbon',?),('t-a2','hh-a','Secret A trip',NULL,?),('t-b','hh-b','B own trip',NULL,?)`,
  ).bind(now, now, now).run();
  await env.DB.prepare(
    `INSERT INTO card (id,household_id,name,points_program,points_balance,created_at) VALUES
       ('card-a','hh-a','A Sapphire','UR',90000,?),('card-b','hh-b','B Venture','VR',12000,?)`,
  ).bind(now, now).run();
  await env.DB.prepare(
    `INSERT INTO person (id,household_id,display_name,created_at) VALUES ('p-a','hh-a','Alice Alpha',?),('p-b','hh-b','Bob Bravo',?)`,
  ).bind(now, now).run();
  await env.DB.prepare("INSERT INTO trip_person (trip_id,person_id) VALUES ('t-a','p-a')").run();
});

async function expectStatus(who: Who, path: string, init: RequestInit, expected: number, household?: string) {
  const res = await call(who, path, init, household);
  expect(res.status, `${who} ${init.method ?? "GET"} ${path}: ${await res.clone().text()}`).toBe(expected);
}

async function body<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** A owner mints a link; returns the token parsed from its #fragment. */
async function inviteToken(role: "contributor" | "viewer" = "contributor"): Promise<{ url: string; token: string }> {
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

async function createBooking(who: Who, tripId: string, input: Record<string, unknown>): Promise<Booking> {
  const res = await call(who, `/api/trips/${tripId}/bookings`, json("POST", { kind: "other", details: {}, ...input }));
  expect(res.status, await res.clone().text()).toBe(201);
  return body<Booking>(res);
}

async function listBookings(who: Who, tripId = "t-a"): Promise<Booking[]> {
  const res = await call(who, `/api/trips/${tripId}/bookings`);
  expect(res.status).toBe(200);
  return body<Booking[]>(res);
}

async function storedConfirmation(id: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT confirmation_number FROM booking WHERE id = ?").bind(id).first("confirmation_number")) as string | null;
}

/** The full scenario most tests start from. */
async function scenario() {
  await joinB();
  const aPrivate = await createBooking("aOwner", "t-a", {
    title: "A private hotel", costCents: 40000, confirmationNumber: "APRIV-0001", paidWithCardId: "card-a",
  });
  const aShared = await createBooking("aOwner", "t-a", {
    title: "A shared dinner", costCents: 9000, confirmationNumber: "ASHR-0002",
    visibility: "shared", shareCost: true, shareConfirmation: true,
  });
  const bPrivate = await createBooking("bOwner", "t-a", {
    title: "B private flight", costCents: 50000, confirmationNumber: "BPRIV-1234", paidWithCardId: "card-b",
    pointsUsed: 2000, pointsProgram: "VR",
  });
  const bShared = await createBooking("bOwner", "t-a", {
    title: "B shared tour", costCents: 7000, confirmationNumber: "BSHR-9999",
    visibility: "shared", shareCost: true,
  });
  const bSharedNoCost = await createBooking("bOwner", "t-a", {
    title: "B shared spa", costCents: 3300, visibility: "shared",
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
    const rows = await env.DB.prepare("SELECT * FROM trip_collaborator_invite").all<Record<string, unknown>>();
    expect(JSON.stringify(rows.results)).not.toContain(token);
    // Even a hand-built path-borne link is redacted in the request log.
    expect(loggablePath(`/trip-invite/${token}`)).toBe("/trip-invite/:token");
  });

  it("only lets trip-household owners/admins mint, list and revoke links", async () => {
    await expectStatus("aAdmin", "/api/trips/t-a/collaborator-invites", json("POST", { role: "viewer" }), 201);
    await expectStatus("bOwner", "/api/trips/t-a/collaborator-invites", json("POST", { role: "viewer" }), 404);
    await expectStatus("cOwner", "/api/trips/t-a/collaborators", {}, 404);
    const listed = await body<{ invites: { id: string }[] }>(await call("aOwner", "/api/trips/t-a/collaborators"));
    expect(listed.invites).toHaveLength(1);
    const revoke = await call("aOwner", `/api/trips/t-a/collaborator-invites/${listed.invites[0]!.id}`, { method: "DELETE" });
    expect(revoke.status).toBe(200);
    expect((await body<{ invites: unknown[] }>(await call("aOwner", "/api/trips/t-a/collaborators"))).invites).toHaveLength(0);
  });

  it("requires JSON for every mutation and refuses a token outside the body", async () => {
    const { token } = await inviteToken();
    const form = await call("bOwner", "/api/trip-invites/redeem", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ token }),
    });
    expect(form.status).toBe(415);
    const query = await call("bOwner", `/api/trip-invites/redeem?token=${encodeURIComponent(token)}`, json("POST", {}));
    expect(query.status).toBe(404);
    const invite = await call("aOwner", "/api/trips/t-a/collaborator-invites", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "role=viewer",
    });
    expect(invite.status).toBe(415);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n")).toBe(0);
  });

  it("previews without consuming, and only a household OWNER may redeem", async () => {
    const { token } = await inviteToken("viewer");
    const preview = await body<{ tripTitle: string; ownerHouseholdName: string; role: string }>(
      await call("bAdmin", "/api/trip-invites/preview", json("POST", { token })),
    );
    expect(preview).toMatchObject({ tripTitle: "Lisbon", ownerHouseholdName: "Alpha", role: "viewer" });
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
    expect(await env.DB.prepare("SELECT accepted_at FROM trip_collaborator_invite").first("accepted_at")).toBeNull();
  });

  it("lets exactly one of two concurrent redemptions win", async () => {
    const { token } = await inviteToken();
    const results = await Promise.all([
      call("bOwner", "/api/trip-invites/redeem", json("POST", { token })),
      call("cOwner", "/api/trip-invites/redeem", json("POST", { token })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_household").first("n")).toBe(1);
    const claim = await env.DB.prepare("SELECT claim_id, accepted_by_household_id FROM trip_collaborator_invite").first<{
      claim_id: string; accepted_by_household_id: string;
    }>();
    expect(claim?.claim_id).toBeTruthy();
    const winner = await env.DB.prepare("SELECT household_id FROM trip_collaborator_household").first("household_id");
    expect(claim?.accepted_by_household_id).toBe(winner);
  });

  it("lists the shared trip for the collaborating household with collaboration metadata, and nothing else of A's", async () => {
    await joinB("viewer");
    const trips = await body<Trip[]>(await call("bOwner", "/api/trips"));
    const shared = trips.find((t) => t.id === "t-a")!;
    expect(shared).toMatchObject({
      isSharedTrip: true, ownerHouseholdId: "hh-a", ownerHouseholdName: "Alpha", collaboratorRole: "viewer", accessRole: "viewer",
    });
    expect(trips.map((t) => t.id).sort()).toEqual(["t-a", "t-b"]);
    await expectStatus("bOwner", "/api/trips/t-a2", {}, 404);
    const own = (await body<Trip[]>(await call("aOwner", "/api/trips"))).find((t) => t.id === "t-a")!;
    expect(own).toMatchObject({ isSharedTrip: false, collaboratingHouseholdCount: 1 });
  });
});

describe("hard privacy boundaries between households (#96)", () => {
  it("household A never sees household B's private booking — not in lists, not by id", async () => {
    const { bPrivate, bShared, bSharedNoCost } = await scenario();
    const seen = await listBookings("aOwner");
    expect(seen.map((b) => b.title).sort()).toEqual(["A private hotel", "A shared dinner", "B shared spa", "B shared tour"]);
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
    expect(await env.DB.prepare("SELECT title, status FROM booking WHERE id = ?").bind(bPrivate.id).first())
      .toEqual({ title: "B private flight", status: "planned" });

    // Shared without opting into cost: no cost, points, card, people, confirmation.
    const spa = seen.find((b) => b.id === bSharedNoCost.id)!;
    expect(spa).toMatchObject({ costCents: null, pointsUsed: null, pointsProgram: null, ownedByViewer: false, ownerHouseholdName: "Bravo" });
    // Shared WITH cost, but not its confirmation.
    const tour = seen.find((b) => b.id === bShared.id)!;
    expect(tour).toMatchObject({ costCents: 7000, confirmationNumberMasked: null, hasConfirmation: false, personIds: [] });
    expect("paidWithCardId" in tour).toBe(false);
    const reveal = await call("aOwner", `/api/trips/t-a/bookings/${bShared.id}/reveal`, json("POST", {}));
    expect(reveal.status).toBe(403);
  });

  it("household B never sees A's private bookings, cards, people, settings, audit or other trips", async () => {
    const { aPrivate, aShared } = await scenario();
    const seen = await listBookings("bOwner");
    expect(seen.map((b) => b.title).sort()).toEqual(["A shared dinner", "B private flight", "B shared spa", "B shared tour"]);
    expect(JSON.stringify(seen)).not.toContain("card-a");
    expect(JSON.stringify(seen)).not.toContain("APRIV");
    const dinner = seen.find((b) => b.id === aShared.id)!;
    expect(dinner).toMatchObject({ costCents: 9000, hasConfirmation: true, ownedByViewer: false, personIds: [] });

    await expectStatus("bOwner", `/api/bookings/${aPrivate.id}/artifact`, {}, 404);
    await expectStatus("bOwner", `/api/bookings/${aPrivate.id}`, json("PUT", { title: "x" }), 404);
    await expectStatus("bOwner", `/api/trips/t-a/bookings/${aPrivate.id}/reveal`, json("POST", {}), 404);

    expect(await body(await call("bOwner", "/api/trips/t-a/travelers"))).toEqual([]);
    const people = await body<{ id: string }[]>(await call("bOwner", "/api/people"));
    expect(people.map((p) => p.id)).toEqual(["p-b"]);
    const cards = await body<{ id: string }[]>(await call("bOwner", "/api/cards"));
    expect(cards.map((c) => c.id)).toEqual(["card-b"]);
    await expectStatus("bOwner", "/api/trips/t-a2/bookings", {}, 404);
    await expectStatus("bOwner", "/api/trips/t-a/itinerary?personId=p-a", {}, 404);
    await expectStatus("bOwner", "/api/trips/t-a/members", {}, 404);
    await expectStatus("bOwner", "/api/checklist?tripId=t-a", {}, 404);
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
      collaboration: { tripId: "t-a", callerHouseholdId: "hh-b", callerHouseholdRole: "owner" as const, collaboratorRole: "contributor" as const },
    };
    expect(() => new CardRepo(env.DB, collab)).toThrow(TenantScopeError);
    expect(() => new PersonRepo(env.DB, collab, ring)).toThrow(TenantScopeError);
    expect(() => new TripRepo(env.DB, collab)).toThrow(TenantScopeError);
    // A collaboration-aware repository is pinned to its trip.
    await joinB();
    await expect(new BookingRepo(env.DB, collab, ring).listByTrip("t-a2")).rejects.toThrow(/not found/i);
  });

  it("links a household's OWN card to its own booking on a shared trip, and never another's", async () => {
    const { bPrivate, aPrivate } = await scenario();
    const own = await body<Booking[]>(await call("bOwner", "/api/trips/t-a/bookings"));
    expect(own.find((b) => b.id === bPrivate.id)?.paidWithCardId).toBe("card-b");
    await expectStatus("bOwner", `/api/bookings/${bPrivate.id}`, json("PUT", { paidWithCardId: "card-a" }), 404);
    await expectStatus("aOwner", `/api/bookings/${aPrivate.id}`, json("PUT", { paidWithCardId: "card-b" }), 404);
    const res = await call("bOwner", "/api/trips/t-a/bookings", json("POST", { kind: "other", details: {}, title: "x", paidWithCardId: "card-a" }));
    expect(res.status).toBe(404);
  });

  it("splits Your household costs from Shared trip costs and never leaks unshared spend", async () => {
    await scenario();
    const a = await body<TripRollup>(await call("aOwner", "/api/trips/t-a/rollup"));
    expect(a.totalCents).toBe(49000);
    expect(a.shared).toMatchObject({ totalCents: 7000, households: [{ householdId: "hh-b", householdName: "Bravo", totalCents: 7000 }] });
    expect(a.points).toEqual([]);
    const b = await body<TripRollup>(await call("bOwner", "/api/trips/t-a/rollup"));
    expect(b.totalCents).toBe(60300);
    expect(b.shared?.totalCents).toBe(9000);
    // B's points balance comes from B's card portfolio, never A's.
    expect(b.points).toEqual([{ program: "VR", used: 2000, balance: 12000 }]);
  });

  it("keeps .ics feeds to the household's own bookings", async () => {
    await scenario();
    await env.DB.prepare("UPDATE booking SET starts_at = '2026-12-10T10:00:00Z', starts_at_tz = 'UTC'").run();
    const { token } = await new CalendarFeedRepo(env.DB, { householdId: "hh-a", userId: "u-a-owner", role: "owner" }, ring)
      .create({ label: "All", includeConfirmations: true });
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
    const cross = await call("aOwner", "/api/trips/t-a/duplicates/merge", json("POST", { keepId: aPrivate.id, mergeIds: [bShared.id] }));
    expect(cross.status).toBe(403);
    const hidden = await call("aOwner", "/api/trips/t-a/duplicates/merge", json("POST", { keepId: aPrivate.id, mergeIds: [bPrivate.id] }));
    expect(hidden.status).toBe(404);
    const reverse = await call("bOwner", "/api/trips/t-a/duplicates/merge", json("POST", { keepId: bShared.id, mergeIds: [aPrivate.id] }));
    expect(reverse.status).toBe(404);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM booking WHERE trip_id='t-a'").first("n")).toBe(5);
  });

  it("lets only the owner edit or re-share, and lets the trip household moderate SHARED rows only", async () => {
    const { bShared, aShared } = await scenario();
    await expectStatus("aOwner", `/api/bookings/${bShared.id}`, json("PUT", { title: "renamed" }), 403);
    await expectStatus("aOwner", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "shared", shareConfirmation: true }), 403);
    // B may not moderate A's shared row: it is a guest on A's trip.
    await expectStatus("bOwner", `/api/bookings/${aShared.id}`, { method: "DELETE" }, 403);
    await expectStatus("bOwner", `/api/bookings/${aShared.id}/sharing`, json("PUT", { visibility: "private" }), 403);
    // A un-shares B's row: it goes back to B's private, and A loses sight of it.
    await expectStatus("aOwner", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "private" }), 200);
    expect((await listBookings("aOwner")).some((b) => b.id === bShared.id)).toBe(false);
    expect((await listBookings("bOwner")).find((b) => b.id === bShared.id)).toMatchObject({ visibility: "private", shareCost: false });
    await expectStatus("aOwner", `/api/bookings/${bShared.id}`, { method: "DELETE" }, 404);
  });
});

describe("dynamic role capping and revocation (#96)", () => {
  it("caps a member at min(household role, collaborator role)", async () => {
    await joinB("contributor");
    // A B viewer stays a viewer on a contributor trip.
    const viewerTrip = await body<Trip>(await call("bViewer", "/api/trips/t-a"));
    expect(viewerTrip.accessRole).toBe("viewer");
    await expectStatus("bViewer", "/api/trips/t-a/bookings", json("POST", { kind: "other", details: {}, title: "no" }), 403);
    await expectStatus("bAdmin", "/api/trips/t-a/bookings", json("POST", { kind: "other", details: {}, title: "ok" }), 201);
    // Demote the whole household: even its owner becomes read-only, at once.
    const households = (await body<{ households: { householdId: string }[] }>(await call("aOwner", "/api/trips/t-a/collaborators"))).households;
    expect(households.map((h) => h.householdId)).toEqual(["hh-b"]);
    await expectStatus("aOwner", "/api/trips/t-a/collaborators/hh-b", json("PUT", { role: "viewer" }), 200);
    expect((await body<Trip>(await call("bOwner", "/api/trips/t-a"))).accessRole).toBe("viewer");
    await expectStatus("bOwner", "/api/trips/t-a/bookings", json("POST", { kind: "other", details: {}, title: "no" }), 403);
  });

  it("revokes access the moment a user leaves household B", async () => {
    await joinB();
    await env.DB.prepare("INSERT INTO household_member (household_id,user_id,role) VALUES ('hh-c','u-b-admin','owner')").run();
    await expectStatus("bAdmin", "/api/trips/t-a", {}, 200, "hh-b");
    await env.DB.prepare("DELETE FROM household_member WHERE household_id='hh-b' AND user_id='u-b-admin'").run();
    await expectStatus("bAdmin", "/api/trips/t-a", {}, 403, "hh-b");
    await expectStatus("bAdmin", "/api/trips/t-a", {}, 404);
    await expectStatus("bAdmin", "/api/trips/t-a/bookings", {}, 404);
  });

  it("revokes access when household B is removed from the trip, and un-shares what B shared", async () => {
    const { bShared } = await scenario();
    await call("bOwner", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: true }));
    expect(await storedConfirmation(bShared.id)).toMatch(/^t1\./);
    await expectStatus("aOwner", "/api/trips/t-a/collaborators/hh-b", { method: "DELETE" }, 204);
    await expectStatus("bOwner", "/api/trips/t-a", {}, 404);
    await expectStatus("bOwner", "/api/trips/t-a/bookings", {}, 404);
    await expectStatus("bOwner", `/api/bookings/${bShared.id}`, json("PUT", { title: "x" }), 404);
    expect((await body<Trip[]>(await call("bOwner", "/api/trips"))).map((t) => t.id)).toEqual(["t-b"]);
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

    const share = await call("bOwner", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: true }));
    expect(share.status).toBe(200);
    const sealed = (await storedConfirmation(bShared.id))!;
    expect(sealed).toMatch(/^t1\./);
    // The trip key opens it, bound to (trip, booking, field).
    const keys = new TripKeyStore(env.DB, "t-a", ring);
    expect(await new TripCipher("t-a", keys).open(confirmationRef(bShared.id), sealed)).toBe("BSHR-9999");
    await expect(new TripCipher("t-b", new TripKeyStore(env.DB, "t-b", ring)).open(confirmationRef(bShared.id), sealed)).rejects.toThrow();
    await expect(new TripCipher("t-a", keys).open(confirmationRef("other-booking"), sealed)).rejects.toThrow();

    const listedForA = (await listBookings("aOwner")).find((b) => b.id === bShared.id)!;
    expect(listedForA).toMatchObject({ hasConfirmation: true, confirmationNumberMasked: "••••9999" });
    const reveal = await call("aOwner", `/api/trips/t-a/bookings/${bShared.id}/reveal`, json("POST", {}));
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
    await call("bOwner", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "shared", shareCost: true, shareConfirmation: false }));
    const resealed = (await storedConfirmation(bShared.id))!;
    expect(resealed).toMatch(/^v2\./);
    await expect(new TripCipher("t-a", keys).open(confirmationRef(bShared.id), resealed)).rejects.toThrow();
    await expectStatus("aOwner", `/api/trips/t-a/bookings/${bShared.id}/reveal`, json("POST", {}), 403);
    // B itself still reads its own number.
    expect(await body(await call("bOwner", `/api/trips/t-a/bookings/${bShared.id}/reveal`, json("POST", {})))).toEqual({ value: "BSHR-9999" });

    // Shared again, then slid fully Private: the same re-seal happens.
    await call("bOwner", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "shared", shareConfirmation: true }));
    expect(await storedConfirmation(bShared.id)).toMatch(/^t1\./);
    await call("bOwner", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "private" }));
    expect(await storedConfirmation(bShared.id)).toMatch(/^v2\./);
    await expectStatus("aOwner", `/api/trips/t-a/bookings/${bShared.id}/reveal`, json("POST", {}), 404);
  });

  it("keeps sharing decisions with the owner household's owners/admins", async () => {
    const { bShared } = await scenario();
    await expectStatus("bAdmin", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "private" }), 200);
    await expectStatus("bViewer", `/api/bookings/${bShared.id}/sharing`, json("PUT", { visibility: "shared" }), 403);
    const form = await call("bOwner", `/api/bookings/${bShared.id}/sharing`, {
      method: "PUT", headers: { "content-type": "text/plain" }, body: JSON.stringify({ visibility: "shared" }),
    });
    expect(form.status).toBe(415);
  });
});

describe("decision board across households (#96)", () => {
  async function board() {
    await joinB();
    const group = await body<{ id: string }>(await call("aOwner", "/api/trips/t-a/decisions", json("POST", { title: "Hotel" })));
    const opt = (who: Who, input: Record<string, unknown>) =>
      call(who, `/api/trips/t-a/decisions/${group.id}/options`, json("POST", { title: "x", cost_cents: 100, ...input }));
    const bPrivate = await body<{ id: string }>(await opt("bOwner", { title: "B private option", cost_cents: 50000 }));
    const bShared = await body<{ id: string }>(await opt("bOwner", { title: "B shared option", cost_cents: 42000, visibility: "shared" }));
    const aOption = await body<{ id: string }>(await opt("aOwner", { title: "A option", cost_cents: 30000 }));
    return { group, bPrivate, bShared, aOption };
  }

  it("hides other households' private options and unshared costs", async () => {
    const { group, bPrivate } = await board();
    const forA = await body<{ id: string; options: { id: string; title: string; cost_cents: number | null; ownedByViewer: boolean }[] }[]>(
      await call("aOwner", "/api/trips/t-a/decisions"),
    );
    const options = forA.find((g) => g.id === group.id)!.options;
    expect(options.map((o) => o.title).sort()).toEqual(["A option", "B shared option"]);
    expect(options.find((o) => o.title === "B shared option")).toMatchObject({ cost_cents: null, ownedByViewer: false });
    for (const path of [
      `/api/trips/t-a/decisions/${group.id}/options/${bPrivate.id}/choose`,
      `/api/trips/t-a/decisions/${group.id}/options/${bPrivate.id}/vote`,
    ]) {
      const res = await call("aOwner", path, json(path.endsWith("vote") ? "PUT" : "POST", path.endsWith("vote") ? { vote: "up" } : {}));
      expect(res.status, path).toBe(404);
    }
    await expectStatus("aOwner", `/api/trips/t-a/decisions/${group.id}/options/${bPrivate.id}`, json("DELETE", {}), 404);
    await expectStatus("aOwner", `/api/trips/t-a/decisions/${group.id}`, json("DELETE", {}), 409);
    const forB = await body<{ options: { title: string }[] }[]>(await call("bOwner", "/api/trips/t-a/decisions"));
    expect(forB[0]!.options.map((o) => o.title).sort()).toEqual(["B private option", "B shared option"]);
  });

  it("promotes with the option's owner and visibility, and lets nobody promote another's private option", async () => {
    const { group, bShared, aOption } = await board();
    await expectStatus("bOwner", `/api/trips/t-a/decisions/${group.id}/options/${aOption.id}/choose`, json("POST", {}), 404);
    const chosen = await body<{ bookingId: string }>(
      await call("bOwner", `/api/trips/t-a/decisions/${group.id}/options/${bShared.id}/choose`, json("POST", {})),
    );
    const row = await env.DB.prepare("SELECT household_id, owner_household_id, visibility, share_cost FROM booking WHERE id = ?")
      .bind(chosen.bookingId).first();
    expect(row).toEqual({ household_id: "hh-a", owner_household_id: "hh-b", visibility: "shared", share_cost: 0 });
    const forA = (await listBookings("aOwner")).find((b) => b.id === chosen.bookingId)!;
    expect(forA).toMatchObject({ costCents: null, ownedByViewer: false });
  });
});
