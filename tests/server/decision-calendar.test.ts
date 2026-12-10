import { AuditRepo } from "../../src/server/repos/audit.js";
import { log } from "../../src/server/logging.js";
import { beforeEach, describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:test";
import { DecisionRepo } from "../../src/server/repos/decision.js";
import { CalendarFeedRepo, hashFeedToken } from "../../src/server/repos/calendar-feed.js";
import { BookingRepo } from "../../src/server/repos/booking.js";
import { RollupRepo } from "../../src/server/repos/rollup.js";
import { CardRepo } from "../../src/server/repos/card.js";
import { Keyring } from "../../src/server/crypto/envelope.js";
import { createApp, type AppBindings } from "../../src/server/index.js";
import { calendar } from "../../src/server/calendar.js";
const ctx = { householdId: "d-h", userId: "d-u", role: "owner" as const };
const ring = new Keyring("test", {
  test: crypto.getRandomValues(new Uint8Array(32)),
});
const bindings = { DB: env.DB } as AppBindings;
const app = () =>
  createApp({
    ring,
    verify: async () => ({ ...ctx, email: "decision@example.com" }),
  });
const json = (method: string, body: unknown = {}) => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
beforeEach(async () => {
  await env.DB.exec("DROP TRIGGER IF EXISTS fail_decision");
  await env.DB.exec("DROP TRIGGER IF EXISTS fail_feed_audit");
  await env.DB.exec("DELETE FROM household WHERE id IN ('d-h','other')");
  await env.DB.exec("DELETE FROM user WHERE id IN ('d-u','d-v')");
  for (const [id, email] of [
    ["d-u", "decision@example.com"],
    ["d-v", "viewer@example.com"],
  ])
    await env.DB.prepare("INSERT INTO user(id,email,created_at) VALUES(?,?,?)")
      .bind(id, email, "2026-01-01")
      .run();
  for (const h of ["d-h", "other"])
    await env.DB.prepare("INSERT INTO household(id,name,created_at) VALUES(?,?,?)")
      .bind(h, h, "2026-01-01")
      .run();
  await env.DB.prepare(
    "INSERT INTO household_member VALUES('d-h','d-u','owner'),('d-h','d-v','viewer')",
  ).run();
  await env.DB.prepare(
    "INSERT INTO trip(id,household_id,title,created_at) VALUES('d-t','d-h','Trip','2026-01-01'),('foreign-t','other','Other','2026-01-01')",
  ).run();
  await env.DB.prepare(
    "INSERT INTO person(id,household_id,user_id,display_name,created_at) VALUES('d-p','d-h','d-v','Viewer','2026-01-01')",
  ).run();
});
async function options() {
  const r = new DecisionRepo(env.DB, ctx);
  const g = await r.createGroup("d-t", "Flights");
  const a = await r.saveOption("d-t", g.id, { title: "A", cost_cents: 25000 });
  const b = await r.saveOption("d-t", g.id, { title: "B", cost_cents: 30000 });
  return { r, g, a, b };
}
describe("decision isolation and promotion", () => {
  it("excludes options from rollup and bookings; chooses and reopens atomically", async () => {
    const { r, g, a } = await options();
    expect((await new RollupRepo(env.DB, ctx).forTrip("d-t")).totalCents).toBe(0);
    expect(await new BookingRepo(env.DB, ctx, ring).listByTrip("d-t")).toHaveLength(0);
    await r.chooseOption("d-t", g.id, a.id);
    expect(
      (await r.list("d-t"))
        .find((group) => group.id === g.id)!
        .options.map((o) => o.status)
        .sort(),
    ).toEqual(["archived", "chosen"]);
    expect((await new RollupRepo(env.DB, ctx).forTrip("d-t")).totalCents).toBe(25000);
    await expect(r.chooseOption("d-t", g.id, a.id)).rejects.toThrow();
    await r.reopenGroup("d-t", g.id);
    expect((await new RollupRepo(env.DB, ctx).forTrip("d-t")).totalCents).toBe(0);
    expect(
      (await r.list("d-t"))
        .find((group) => group.id === g.id)!
        .options.every((o) => o.status === "open"),
    ).toBe(true);
  });
  it("allows only one concurrent winner", async () => {
    const { r, g, a, b } = await options();
    const outcomes = await Promise.allSettled([
      r.chooseOption("d-t", g.id, a.id),
      r.chooseOption("d-t", g.id, b.id),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await new BookingRepo(env.DB, ctx, ring).listByTrip("d-t")).toHaveLength(1);
  });
  it("rolls back an entire promotion if a later statement fails", async () => {
    const { r, g, a } = await options();
    await env.DB.exec(
      "CREATE TRIGGER fail_decision BEFORE UPDATE ON decision_group BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    await expect(r.chooseOption("d-t", g.id, a.id)).rejects.toThrow();
    expect(await new BookingRepo(env.DB, ctx, ring).listByTrip("d-t")).toHaveLength(0);
    expect((await r.list("d-t")).find((group) => group.id === g.id)!.status).toBe("open");
  });
  it("blocks cross-tenant options, votes, and wrong-parent writes", async () => {
    const { r, g, a } = await options();
    const other = new DecisionRepo(env.DB, { ...ctx, householdId: "other" });
    await expect(other.vote("foreign-t", g.id, a.id, "up")).rejects.toThrow();
    await expect(
      other.saveOption("foreign-t", g.id, { title: "X", cost_cents: 1 }, a.id),
    ).rejects.toThrow();
    const g2 = await r.createGroup("d-t", "Other");
    await expect(r.vote("d-t", g2.id, a.id, "up")).rejects.toThrow();
    await r.vote("d-t", g.id, a.id, "up", "first");
    await r.vote("d-t", g.id, a.id, "favorite", "latest");
    expect(
      (await r.list("d-t"))
        .find((group) => group.id === g.id)!
        .options.find((option) => option.id === a.id)!.votes,
    ).toEqual([{ user_id: "d-u", vote: "favorite", note: "latest" }]);
    await r.vote("d-t", g.id, a.id, null);
    expect(
      (await r.list("d-t"))
        .find((group) => group.id === g.id)!
        .options.find((option) => option.id === a.id)!.votes,
    ).toEqual([]);
  });
  it("computes net cost from an unused selected household credit and CPP", async () => {
    const { r, g } = await options();
    const cards = new CardRepo(env.DB, ctx);
    const card = await cards.createCard({ name: "Card" });
    const perk = await cards.createPerk(card.id, {
      name: "Travel",
      kind: "statement_credit",
      valueCents: 10000,
      cadence: "one_time",
    });
    await r.saveOption("d-t", g.id, {
      title: "Points",
      cost_cents: 15000,
      points_used: 10000,
      cash_comparable_cents: 35000,
      credit_perk_id: perk.id,
    });
    const o = (await r.list("d-t"))
      .find((group) => group.id === g.id)!
      .options.find((o) => o.title === "Points")!;
    expect(o.netCents).toBe(5000);
    expect(o.cpp).toBe(3);
  });
  it("enforces trip viewer access while allowing their own vote", async () => {
    const { r, g, a } = await options();
    const viewer = new DecisionRepo(env.DB, {
      ...ctx,
      userId: "d-v",
      role: "viewer",
    });
    await expect(viewer.list("d-t")).rejects.toThrow();
    await env.DB.prepare(
      "INSERT INTO trip_member(trip_id,user_id,role,invited_by_user_id,created_at) VALUES('d-t','d-v','viewer','d-u','2026-01-01')",
    ).run();
    await viewer.vote("d-t", g.id, a.id, "up");
    await expect(viewer.chooseOption("d-t", g.id, a.id)).rejects.toThrow();
    expect(
      (await r.list("d-t"))
        .find((group) => group.id === g.id)!
        .options.find((option) => option.id === a.id)!.votes[0]!.user_id,
    ).toBe("d-v");
  });
});
describe("decision validation and editing", () => {
  it("updates and deletes options and groups without touching bookings", async () => {
    const { r, g, a, b } = await options();
    await r.updateGroup("d-t", g.id, "Hotels");
    await r.saveOption("d-t", g.id, { title: "Revised", cost_cents: 123 }, a.id);
    await r.deleteOption("d-t", g.id, b.id);
    const group = (await r.list("d-t")).find((row) => row.id === g.id)!;
    expect(group.title).toBe("Hotels");
    expect(group.options.map((o) => o.title)).toEqual(["Revised"]);
    await r.deleteGroup("d-t", g.id);
    expect(await r.list("d-t")).toEqual([]);
  });
  it("validates kind details, timing, nonnegative spend and foreign credits", async () => {
    const { r, g } = await options();
    for (const invalid of [
      { title: "Bad", cost_cents: -1 },
      { title: "Bad", cost_cents: 1, kind: "flight" },
      { title: "Bad", cost_cents: 1, starts_at: "2026-12-01T12:00:00" },
      { title: "Bad", cost_cents: 1, starts_at: "2026-12-01T12:00:00Z" },
      { title: "Bad", cost_cents: 1, starts_at_tz: "evil\r\nBEGIN:VEVENT" },
      { title: "Bad", cost_cents: 1, credit_perk_id: "foreign" },
      { title: "Bad", cost_cents: 1, household_id: "other" },
    ])
      await expect(r.saveOption("d-t", g.id, invalid)).rejects.toThrow();
  });
  it("freezes decided options and rolls back a failed undo", async () => {
    const { r, g, a } = await options();
    await r.chooseOption("d-t", g.id, a.id);
    await expect(
      r.saveOption("d-t", g.id, { title: "Bad", cost_cents: 1 }, a.id),
    ).rejects.toThrow();
    await expect(r.deleteOption("d-t", g.id, a.id)).rejects.toThrow();
    await expect(r.deleteGroup("d-t", g.id)).rejects.toThrow();
    await env.DB.exec(
      "CREATE TRIGGER fail_decision BEFORE DELETE ON booking BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    await expect(r.reopenGroup("d-t", g.id)).rejects.toThrow();
    expect((await r.list("d-t")).find((row) => row.id === g.id)!.status).toBe("decided");
    expect(await new BookingRepo(env.DB, ctx, ring).listByTrip("d-t")).toHaveLength(1);
  });
});

describe("decision list batching and visibility", () => {
  it("runs a constant number of D1 queries across roles as groups and options scale", async () => {
    await env.DB.prepare(
      "INSERT INTO trip_member(trip_id,user_id,role,invited_by_user_id,created_at) VALUES('d-t','d-v','viewer','d-u','2026-01-01')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO trip_collaborator_household(trip_id,household_id,role,invited_by_user_id,created_at) VALUES('d-t','other','viewer','d-u','2026-01-01')",
    ).run();
    await env.DB.prepare(
      "INSERT OR REPLACE INTO user(id,email,created_at) VALUES('d-c','collab@example.com','2026-01-01')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO household_member(household_id,user_id,role) VALUES('other','d-c','viewer')",
    ).run();

    const writer = new DecisionRepo(env.DB, ctx);
    const householdViewer = new DecisionRepo(env.DB, {
      ...ctx,
      userId: "d-v",
      role: "viewer",
    });
    const tripGuestEditor = new DecisionRepo(env.DB, {
      ...ctx,
      userId: "d-v",
      role: "admin",
      tripRole: "editor",
      householdRole: "viewer",
    });
    const collabViewer = new DecisionRepo(env.DB, {
      householdId: "d-h",
      userId: "d-c",
      role: "viewer",
      householdRole: "viewer",
      collaboration: {
        tripId: "d-t",
        callerHouseholdId: "other",
        callerHouseholdRole: "viewer",
        collaboratorRole: "viewer",
      },
    });

    const countQueries = async (repo: DecisionRepo) => {
      const spy = vi.spyOn(env.DB, "prepare");
      try {
        const result = await repo.list("d-t");
        return { count: spy.mock.calls.length, result };
      } finally {
        spy.mockRestore();
      }
    };

    try {
      // Empty trip: returns [] immediately without fetching cards, options, or votes.
      const emptyTrip = await countQueries(writer);
      expect(emptyTrip.result).toEqual([]);
      expect(emptyTrip.count).toBe(2);

      // Seed initial groups (1 with shared options + votes, 1 empty).
      const g1 = await writer.createGroup("d-t", "Flights");
      const g2 = await writer.createGroup("d-t", "Empty group");
      const o1 = await writer.saveOption("d-t", g1.id, {
        title: "Morning flight",
        cost_cents: 25000,
        visibility: "shared",
      });
      const o2 = await writer.saveOption("d-t", g1.id, {
        title: "Evening flight",
        cost_cents: 30000,
        visibility: "shared",
      });
      await writer.vote("d-t", g1.id, o1.id, "up", "great time");
      await householdViewer.vote("d-t", g1.id, o1.id, "favorite", "works for me");

      expect((await countQueries(writer)).count).toBe(6);
      expect((await countQueries(householdViewer)).count).toBe(5);
      expect((await countQueries(tripGuestEditor)).count).toBe(4);
      expect((await countQueries(collabViewer)).count).toBe(4);

      // Scale up G and O substantially and verify query counts stay constant.
      for (let i = 0; i < 4; i++) {
        const g = await writer.createGroup("d-t", `Scaled group ${i}`);
        for (let j = 0; j < 2; j++) {
          const opt = await writer.saveOption("d-t", g.id, {
            title: `Scaled option ${i}-${j}`,
            cost_cents: 10000 + i * 100 + j,
            visibility: "shared",
          });
          await writer.vote("d-t", g.id, opt.id, "up", `note ${i}-${j}`);
        }
      }

      const scaledWriter = await countQueries(writer);
      expect(scaledWriter.count).toBe(6);
      expect(scaledWriter.result).toHaveLength(6);
      expect(scaledWriter.result.find((g) => g.id === g2.id)?.options).toEqual([]);
      expect(
        scaledWriter.result.find((g) => g.id === g1.id)!.options.find((o) => o.id === o2.id)!.votes,
      ).toEqual([]);
      expect((await countQueries(householdViewer)).count).toBe(5);
      expect((await countQueries(tripGuestEditor)).count).toBe(4);
      expect((await countQueries(collabViewer)).count).toBe(4);
    } finally {
      await env.DB.exec("DELETE FROM user WHERE id = 'd-c'");
    }
  });

  it("preserves ordering, empty groups, unvoted options, and cross-household private option hiding", async () => {
    await env.DB.prepare(
      "INSERT INTO trip_collaborator_household(trip_id,household_id,role,invited_by_user_id,created_at) VALUES('d-t','other','contributor','d-u','2026-01-01')",
    ).run();
    await env.DB.prepare(
      "INSERT OR REPLACE INTO user(id,email,created_at) VALUES('d-c','collab@example.com','2026-01-01')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO household_member(household_id,user_id,role) VALUES('other','d-c','owner')",
    ).run();

    const owner = new DecisionRepo(env.DB, ctx);
    const collab = new DecisionRepo(env.DB, {
      householdId: "d-h",
      userId: "d-c",
      role: "owner",
      householdRole: "owner",
      collaboration: {
        tripId: "d-t",
        callerHouseholdId: "other",
        callerHouseholdRole: "owner",
        collaboratorRole: "contributor",
      },
    });

    try {
      // Deterministic timestamps for ordering assertions.
      await env.DB.prepare(
        "INSERT INTO decision_group(id,household_id,trip_id,title,status,created_at) VALUES('g-b','d-h','d-t','Group B','open','2026-01-01T00:00:00Z'),('g-a','d-h','d-t','Group A','open','2026-01-01T00:00:00Z'),('g-empty','d-h','d-t','Group Empty','open','2026-01-02T00:00:00Z')",
      ).run();

      // Group A: owner private (with vote), owner shared (with 2 votes), collab private (with vote), owner unvoted shared.
      await env.DB.prepare(
        `INSERT INTO decision_option(id,household_id,group_id,title,kind,details,cost_cents,status,created_at,owner_household_id,visibility,share_cost)
         VALUES
           ('o-2','d-h','g-a','Owner shared','other','{}',20000,'open','2026-01-01T00:00:00Z','d-h','shared',1),
           ('o-1','d-h','g-a','Owner private','other','{}',10000,'open','2026-01-01T00:00:00Z','d-h','private',0),
           ('o-3','d-h','g-a','Collab private','other','{}',30000,'open','2026-01-01T00:00:01Z','other','private',0),
           ('o-4','d-h','g-a','Owner shared unvoted','other','{}',40000,'open','2026-01-01T00:00:02Z','d-h','shared',0)`,
      ).run();

      // Group B: only owner private option so collaborator sees an empty options list for Group B.
      await env.DB.prepare(
        `INSERT INTO decision_option(id,household_id,group_id,title,kind,details,cost_cents,status,created_at,owner_household_id,visibility,share_cost)
         VALUES('o-b1','d-h','g-b','Hidden from collab','other','{}',5000,'open','2026-01-01T00:00:00Z','d-h','private',0)`,
      ).run();

      await owner.vote("d-t", "g-a", "o-1", "up", "owner secret vote");
      await owner.vote("d-t", "g-a", "o-2", "up", "owner vote");
      await collab.vote("d-t", "g-a", "o-2", "favorite", "collab vote");
      await collab.vote("d-t", "g-a", "o-3", "up", "collab secret vote");
      await owner.vote("d-t", "g-b", "o-b1", "down", "hidden vote");

      const ownerGroups = await owner.list("d-t");
      expect(ownerGroups.map((g) => g.id)).toEqual(["g-a", "g-b", "g-empty"]);
      expect(ownerGroups[0]!.options.map((o) => o.id)).toEqual(["o-1", "o-2", "o-4"]);
      expect(ownerGroups[0]!.options[0]!.votes).toEqual([
        { user_id: "d-u", vote: "up", note: "owner secret vote" },
      ]);
      // Votes ordered by user_id ('d-c' < 'd-u') and do not include option_id.
      expect(ownerGroups[0]!.options[1]!.votes).toEqual([
        { user_id: "d-c", vote: "favorite", note: "collab vote" },
        { user_id: "d-u", vote: "up", note: "owner vote" },
      ]);
      expect("option_id" in ownerGroups[0]!.options[1]!.votes[0]!).toBe(false);
      expect(ownerGroups[0]!.options[2]!.votes).toEqual([]);
      expect(ownerGroups[1]!.options.map((o) => o.id)).toEqual(["o-b1"]);
      expect(ownerGroups[2]!.options).toEqual([]);

      const collabGroups = await collab.list("d-t");
      expect(collabGroups.map((g) => g.id)).toEqual(["g-a", "g-b", "g-empty"]);
      // Collaborator sees shared options + its own private option, never owner's private options.
      expect(collabGroups[0]!.options.map((o) => o.id)).toEqual(["o-2", "o-3", "o-4"]);
      expect(collabGroups[0]!.options[0]!.votes).toEqual([
        { user_id: "d-c", vote: "favorite", note: "collab vote" },
        { user_id: "d-u", vote: "up", note: "owner vote" },
      ]);
      expect(collabGroups[0]!.options[1]!.votes).toEqual([
        { user_id: "d-c", vote: "up", note: "collab secret vote" },
      ]);
      expect(collabGroups[0]!.options[2]!.votes).toEqual([]);
      expect(collabGroups[1]!.options).toEqual([]);
      expect(collabGroups[2]!.options).toEqual([]);

      // When a trip has groups but zero visible options for the caller, the vote query is skipped.
      await env.DB.prepare("DELETE FROM decision_option WHERE id IN ('o-2','o-3','o-4')").run();
      const spy = vi.spyOn(env.DB, "prepare");
      try {
        const noVisible = await collab.list("d-t");
        expect(noVisible.map((g) => ({ id: g.id, options: g.options }))).toEqual([
          { id: "g-a", options: [] },
          { id: "g-b", options: [] },
          { id: "g-empty", options: [] },
        ]);
        // 1 access + 1 groups + 2 cards/perks (collab owner) + 1 options + 0 votes = 5
        expect(spy.mock.calls.length).toBe(5);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await env.DB.exec("DELETE FROM user WHERE id = 'd-c'");
    }
  });
});

describe("private calendar feeds", () => {
  it("stores only hashes, returns no token on list, defaults to omitting confirmation and costs, revokes to 404", async () => {
    await new BookingRepo(env.DB, ctx, ring).create({
      tripId: "d-t",
      kind: "other",
      title: "Trip event",
      startsAt: "2026-11-01T01:30:00-06:00",
      startsAtTz: "America/Denver",
      confirmationNumber: "SECRET123",
      costCents: 123456,
      details: { passport: "PRIVATE" },
    });
    const a = app();
    const created = await a.request(
      "/api/calendar-feeds",
      json("POST", { label: "Phone" }),
      bindings,
    );
    expect(created.status).toBe(201);
    const f = (await created.json()) as { id: string; token: string };
    const row = await env.DB.prepare("SELECT * FROM calendar_feed_token WHERE id=?")
      .bind(f.id)
      .first();
    expect(row?.token_hash).toBe(await hashFeedToken(f.token));
    expect(JSON.stringify(row)).not.toContain(f.token);
    const list = await a.request("/api/calendar-feeds", {}, bindings);
    expect(await list.text()).not.toContain("token");
    const response = await a.request(`/api/calendar/${f.token}.ics`, {}, bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toContain("DTSTART:20261101T073000Z");
    for (const secret of ["SECRET123", "123456", "PRIVATE", "passport"])
      expect(text).not.toContain(secret);
    expect(
      (await a.request(`/api/calendar-feeds/${f.id}`, { method: "DELETE" }, bindings)).status,
    ).toBe(415);
    expect((await a.request(`/api/calendar-feeds/${f.id}`, json("DELETE"), bindings)).status).toBe(
      204,
    );
    expect((await a.request(`/api/calendar/${f.token}.ics`, {}, bindings)).status).toBe(404);
  });
  it("serves capability without authentication and decrypts opt-in confirmations", async () => {
    await new BookingRepo(env.DB, ctx, ring).create({
      tripId: "d-t",
      kind: "other",
      title: "Event",
      startsAt: "2026-07-01T12:00:00Z",
      startsAtTz: "America/Boise",
      confirmationNumber: "ABC123",
      details: {},
    });
    const f = await new CalendarFeedRepo(env.DB, ctx, ring).create({
      label: "Confirmations",
      includeConfirmations: true,
    });
    const unauth = createApp({
      ring,
      verify: async () => {
        throw new Error("must not authenticate");
      },
    });
    const res = await unauth.request(`/api/calendar/${f.token}.ics`, {}, bindings);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Confirmation: ABC123");
    expect((await unauth.request(`/api/calendar/${"a".repeat(64)}.ics`, {}, bindings)).status).toBe(
      404,
    );
  });
  it("scopes viewers to their own person and current shared trips; denies demoted household tokens", async () => {
    const repo = new CalendarFeedRepo(env.DB, { ...ctx, role: "viewer", userId: "d-v" }, ring);
    await expect(repo.create({ label: "Bad", personId: "someone" })).rejects.toThrow();
    await expect(repo.create({ label: "Bad", includeConfirmations: true })).rejects.toThrow();
    const f = await repo.create({ label: "Mine" });
    expect((await repo.list())[0]!.person_id).toBe("d-p");
    await expect(new CalendarFeedRepo(env.DB, ctx, ring).revoke(f.id)).rejects.toThrow();
    const household = await new CalendarFeedRepo(env.DB, ctx, ring).create({
      label: "Household",
    });
    await env.DB.prepare("UPDATE household_member SET role='viewer' WHERE user_id='d-u'").run();
    expect((await app().request(`/api/calendar/${household.token}.ics`, {}, bindings)).status).toBe(
      404,
    );
  });
  it("escapes CRLF injection and folds UTF-8 lines to 75 octets", () => {
    const text = calendar([
      {
        id: "one",
        title: "é".repeat(100) + "\r\nEND:VEVENT\nBEGIN:VEVENT;,\\",
        location: "a\rb",
        startsAt: "2026-07-01T12:00:00Z",
        endsAt: null,
        confirmation: null,
      },
    ]);
    expect(text.match(/\r\nBEGIN:VEVENT\r\n/g)).toHaveLength(1);
    expect(text.replace(/\r\n /g, "")).toContain("\\nEND:VEVENT\\nBEGIN:VEVENT\\;\\,\\\\");
    expect(text).toContain("LOCATION:a\\nb");
    for (const line of text.split("\r\n"))
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    expect(text.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });
  it("requires JSON for create and decision mutations", async () => {
    const a = app();
    expect(
      (await a.request("/api/calendar-feeds", { method: "POST", body: "label=x" }, bindings))
        .status,
    ).toBe(415);
    const { g } = await options();
    expect(
      (await a.request(`/api/trips/d-t/decisions/${g.id}/reopen`, { method: "POST" }, bindings))
        .status,
    ).toBe(415);
  });
});

describe("calendar access changes", () => {
  it("filters personal feeds and removes events when a trip share is revoked", async () => {
    const bookings = new BookingRepo(env.DB, ctx, ring);
    await bookings.create({
      tripId: "d-t",
      kind: "other",
      title: "Visible only while shared",
      startsAt: "2026-12-01T12:00:00Z",
      startsAtTz: "UTC",
      details: {},
    });
    await env.DB.prepare("INSERT INTO trip_person VALUES('d-t','d-p')").run();
    const viewer = new CalendarFeedRepo(env.DB, { ...ctx, userId: "d-v", role: "viewer" }, ring);
    const f = await viewer.create({ label: "Personal" });
    const fetchFeed = () => app().request(`/api/calendar/${f.token}.ics`, {}, bindings);
    expect(await (await fetchFeed()).text()).not.toContain("Visible only");
    await env.DB.prepare(
      "INSERT INTO trip_member(trip_id,user_id,role,invited_by_user_id,created_at) VALUES('d-t','d-v','viewer','d-u','2026-01-01')",
    ).run();
    expect(await (await fetchFeed()).text()).toContain("Visible only while shared");
    await env.DB.prepare("DELETE FROM trip_member WHERE user_id='d-v'").run();
    expect(await (await fetchFeed()).text()).not.toContain("Visible only");
    await env.DB.prepare("DELETE FROM household_member WHERE user_id='d-v'").run();
    expect((await fetchFeed()).status).toBe(404);
  });
  it("rejects cross-household token management and malformed JSON", async () => {
    const f = await new CalendarFeedRepo(env.DB, ctx, ring).create({
      label: "Mine",
    });
    const other = new CalendarFeedRepo(env.DB, { ...ctx, householdId: "other" }, ring);
    expect(await other.list()).toEqual([]);
    await expect(other.revoke(f.id)).rejects.toThrow();
    expect(
      (
        await app().request(
          "/api/calendar-feeds",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{",
          },
          bindings,
        )
      ).status,
    ).toBe(400);
  });
});

describe("adversarial calendar and decision regressions", () => {
  async function booking(title: string, confirmationNumber?: string) {
    return new BookingRepo(env.DB, ctx, ring).create({
      tripId: "d-t",
      kind: "other",
      title,
      startsAt: "2026-12-01T12:00:00Z",
      startsAtTz: "UTC",
      details: {},
      confirmationNumber,
    });
  }
  async function feed(personId: string | null = null, includeConfirmations = true) {
    return new CalendarFeedRepo(env.DB, ctx, ring).create({
      label: "Export",
      personId,
      includeConfirmations,
    });
  }
  const fetchFeed = (token: string) => app().request(`/api/calendar/${token}.ics`, {}, bindings);

  it("personal feeds exclude another traveler's assigned booking and confirmation", async () => {
    await env.DB.prepare(
      "INSERT INTO person(id,household_id,display_name,created_at) VALUES('alice','d-h','Alice','2026-01-01')",
    ).run();
    await env.DB.prepare("INSERT INTO trip_person VALUES('d-t','alice'),('d-t','d-p')").run();
    const alice = await booking("Alice only", "ALICE-SECRET");
    const bob = await booking("Bob only", "BOB-SECRET");
    await booking("Unassigned shared stay", "SHARED-SECRET");
    await env.DB.prepare("INSERT INTO booking_person VALUES(?,?),(?,?)")
      .bind(alice.id, "alice", bob.id, "d-p")
      .run();
    const f = await feed("d-p");
    const res = await fetchFeed(f.token);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Bob only");
    expect(text).toContain("BOB-SECRET");
    expect(text).toContain("Unassigned shared stay");
    expect(text).not.toContain("Alice only");
    expect(text).not.toContain("ALICE-SECRET");
    expect(
      (await new AuditRepo(env.DB, ctx).listReveals()).some((e) => e.subjectId === alice.id),
    ).toBe(false);
    // The same personal filter applies to actual household viewers.
    await env.DB.prepare(
      "INSERT INTO trip_member(trip_id,user_id,role,invited_by_user_id,created_at) VALUES('d-t','d-v','viewer','d-u','2026-01-01')",
    ).run();
    const own = await new CalendarFeedRepo(
      env.DB,
      { ...ctx, userId: "d-v", role: "viewer" },
      ring,
    ).create({ label: "Bob" });
    const ownText = await (await fetchFeed(own.token)).text();
    expect(ownText).toContain("Bob only");
    expect(ownText).toContain("Unassigned shared stay");
    expect(ownText).not.toContain("Alice only");
    expect(ownText).not.toContain("ALICE-SECRET");
  });

  it("household admin HTTP requests may see and apply credits while guest editors cannot", async () => {
    const { r, g } = await options();
    const cards = new CardRepo(env.DB, ctx);
    const card = await cards.createCard({ name: "Card" });
    const perk = await cards.createPerk(card.id, {
      name: "Credit",
      kind: "statement_credit",
      valueCents: 10000,
      cadence: "one_time",
    });
    const input = {
      title: "Credit option",
      cost_cents: 15000,
      credit_perk_id: perk.id,
    };
    await env.DB.prepare("UPDATE household_member SET role='admin' WHERE user_id='d-u'").run();
    const admin = createApp({
      ring,
      verify: async () => ({
        ...ctx,
        role: "admin",
        email: "decision@example.com",
      }),
    });
    const path = `/api/trips/d-t/decisions/${g.id}/options`;
    expect((await admin.request(path, json("POST", input), bindings)).status).toBe(201);
    const adminGroups = (await (
      await admin.request("/api/trips/d-t/decisions", {}, bindings)
    ).json()) as Awaited<ReturnType<typeof r.list>>;
    expect(
      adminGroups.flatMap((g) => g.options).find((o) => o.title === "Credit option")?.netCents,
    ).toBe(5000);
    await env.DB.prepare(
      "INSERT INTO trip_member(trip_id,user_id,role,invited_by_user_id,created_at) VALUES('d-t','d-v','editor','d-u','2026-01-01')",
    ).run();
    const guest = createApp({
      ring,
      verify: async () => ({
        ...ctx,
        userId: "d-v",
        role: "viewer",
        email: "viewer@example.com",
      }),
    });
    expect((await guest.request(path, json("POST", input), bindings)).status).toBe(403);
    expect(
      (await guest.request(path, json("POST", { title: "No credit", cost_cents: 15000 }), bindings))
        .status,
    ).toBe(201);
    const guestGroups = (await (
      await guest.request("/api/trips/d-t/decisions", {}, bindings)
    ).json()) as Awaited<ReturnType<typeof r.list>>;
    expect(
      guestGroups.flatMap((g) => g.options).find((o) => o.title === "Credit option")?.netCents,
    ).toBe(15000);
    await env.DB.prepare("UPDATE trip_member SET role='viewer' WHERE user_id='d-v'").run();
    expect((await guest.request(path, json("POST", input), bindings)).status).toBe(403);
  });

  it("omits wrong-AAD confirmations without losing healthy events or logging secrets", async () => {
    const healthy = await booking("Healthy", "HEALTHY-SECRET");
    const corrupt = await booking("Corrupt", "CORRUPT-SECRET");
    await env.DB.prepare(
      "UPDATE booking SET confirmation_number=(SELECT confirmation_number FROM booking WHERE id=?) WHERE id=?",
    )
      .bind(healthy.id, corrupt.id)
      .run();
    const f = await feed();
    const warning = vi.spyOn(log, "warn");
    try {
      const res = await fetchFeed(f.token);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain("SUMMARY:Healthy");
      expect(text).toContain("SUMMARY:Corrupt");
      expect(text.match(/Confirmation: HEALTHY-SECRET/g)).toHaveLength(1);
      expect(text).not.toContain("CORRUPT-SECRET");
      expect(warning).toHaveBeenCalledWith("calendar_confirmation_unreadable", {
        householdId: "d-h",
        bookingId: corrupt.id,
        feedId: f.id,
        errorClass: expect.any(String),
      });
      const logs = JSON.stringify(warning.mock.calls);
      for (const secret of [f.token, "HEALTHY-SECRET", "CORRUPT-SECRET"])
        expect(logs).not.toContain(secret);
      expect((await new AuditRepo(env.DB, ctx).listReveals()).map((e) => e.subjectId)).toEqual([
        healthy.id,
      ]);
    } finally {
      warning.mockRestore();
    }
  });

  it("exports date-only lodging with an exclusive all-day checkout date", async () => {
    await new BookingRepo(env.DB, ctx, ring).create({
      tripId: "d-t",
      kind: "lodging",
      title: "Date-only stay",
      details: {
        propertyName: "Hotel",
        checkInDate: "2026-12-03",
        checkOutDate: "2026-12-06",
      },
    });
    const f = await feed(null, false);
    const res = await fetchFeed(f.token);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("SUMMARY:Date-only stay");
    expect(text).toContain("DTSTART;VALUE=DATE:20261203\r\n");
    expect(text).toContain("DTEND;VALUE=DATE:20261206\r\n");
    expect(text).not.toContain("DTSTART:");
  });

  it("removes cancelled trips from feeds and includes them again after restore", async () => {
    await booking("Restorable");
    const f = await feed(null, false);
    expect(await (await fetchFeed(f.token)).text()).toContain("Restorable");
    await env.DB.prepare("UPDATE trip SET status='cancelled' WHERE id='d-t'").run();
    expect(await (await fetchFeed(f.token)).text()).not.toContain("Restorable");
    await env.DB.prepare("UPDATE trip SET status='planning' WHERE id='d-t'").run();
    expect(await (await fetchFeed(f.token)).text()).toContain("Restorable");
  });

  it("audits each exported confirmation under the issuer with feed metadata and fails closed on audit errors", async () => {
    const b = await booking("Audited", "AUDITED-SECRET");
    await booking("No confirmation");
    const defaults = await feed(null, false);
    await fetchFeed(defaults.token);
    expect(await new AuditRepo(env.DB, ctx).listReveals()).toEqual([]);
    const f = await feed();
    expect((await fetchFeed(f.token)).status).toBe(200);
    const entries = await new AuditRepo(env.DB, ctx).listReveals();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      event: "confirmation_reveal",
      actorUserId: "d-u",
      actorEmail: "decision@example.com",
      subjectType: "booking",
      subjectId: b.id,
      tripId: "d-t",
      field: "confirmation_number",
      calendarFeedId: f.id,
    });
    const stored = await env.DB.prepare("SELECT * FROM audit_log").all();
    for (const secret of [f.token, "AUDITED-SECRET"])
      expect(JSON.stringify(stored.results)).not.toContain(secret);
    await env.DB.exec(
      "CREATE TRIGGER fail_feed_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
    );
    const denied = await fetchFeed(f.token);
    expect(denied.status).toBe(500);
    expect(await denied.text()).not.toContain("AUDITED-SECRET");
  });
});

describe("bounded calendar window and batched audit writes", () => {
  it("excludes bookings older than 365 days while keeping ongoing multi-day stays", async () => {
    const bookings = new BookingRepo(env.DB, ctx, ring);
    // Reference `now` is 2026-12-10T12:00:00Z -> cutoff date is 2025-12-10.
    const now = new Date("2026-12-10T12:00:00Z");

    const oldSingle = await bookings.create({
      tripId: "d-t",
      kind: "other",
      title: "Old single-point",
      startsAt: "2025-12-09T23:59:00Z",
      startsAtTz: "UTC",
      confirmationNumber: "OLD-SINGLE-SECRET",
      details: {},
    });
    await bookings.create({
      tripId: "d-t",
      kind: "other",
      title: "Old ended range",
      startsAt: "2025-12-01T10:00:00Z",
      startsAtTz: "UTC",
      endsAt: "2025-12-09T18:00:00Z",
      endsAtTz: "UTC",
      confirmationNumber: "OLD-RANGE-SECRET",
      details: {},
    });
    const ongoingTimed = await bookings.create({
      tripId: "d-t",
      kind: "other",
      title: "Ongoing multi-day timed",
      startsAt: "2025-12-05T10:00:00Z",
      startsAtTz: "UTC",
      endsAt: "2025-12-10T08:00:00Z",
      endsAtTz: "UTC",
      confirmationNumber: "ONGOING-TIMED-SECRET",
      details: {},
    });
    const boundaryTimed = await bookings.create({
      tripId: "d-t",
      kind: "other",
      title: "Cutoff boundary timed",
      startsAt: "2025-12-10T00:00:00Z",
      startsAtTz: "UTC",
      confirmationNumber: "BOUNDARY-SECRET",
      details: {},
    });
    await bookings.create({
      tripId: "d-t",
      kind: "lodging",
      title: "Old date-only lodging",
      confirmationNumber: "OLD-LODGING-SECRET",
      details: {
        propertyName: "Old Hotel",
        checkInDate: "2025-12-01",
        checkOutDate: "2025-12-09",
      },
    });
    const ongoingLodging = await bookings.create({
      tripId: "d-t",
      kind: "lodging",
      title: "Ongoing date-only lodging",
      confirmationNumber: "ONGOING-LODGING-SECRET",
      details: {
        propertyName: "Ongoing Hotel",
        checkInDate: "2025-12-05",
        checkOutDate: "2025-12-10",
      },
    });
    const futureEvent = await bookings.create({
      tripId: "d-t",
      kind: "other",
      title: "Future trip",
      startsAt: "2027-03-15T12:00:00Z",
      startsAtTz: "UTC",
      confirmationNumber: "FUTURE-SECRET",
      details: {},
    });

    const repo = new CalendarFeedRepo(env.DB, ctx, ring);
    const created = await repo.create({
      label: "Windowed",
      includeConfirmations: true,
    });
    const resolved = (await CalendarFeedRepo.resolve(env.DB, created.token))!;
    const events = await repo.events(resolved, now);

    expect(events.map((e) => e.title).sort()).toEqual([
      "Cutoff boundary timed",
      "Future trip",
      "Ongoing date-only lodging",
      "Ongoing multi-day timed",
    ]);
    const auditedIds = (await new AuditRepo(env.DB, ctx).listReveals())
      .map((e) => e.subjectId)
      .sort();
    expect(auditedIds).toEqual(
      [ongoingTimed.id, boundaryTimed.id, ongoingLodging.id, futureEvent.id].sort(),
    );
    expect(auditedIds).not.toContain(oldSingle.id);
  });

  it("fails closed with 500 and rolls back all audit rows when a multi-chunk batch fails", async () => {
    const bookings = new BookingRepo(env.DB, ctx, ring);
    const today = new Date().toISOString().slice(0, 10);
    const ids: string[] = [];
    for (let i = 0; i < 15; i++) {
      const b = await bookings.create({
        tripId: "d-t",
        kind: "other",
        title: `Confirmed ${i}`,
        startsAt: `${today}T12:${String(i).padStart(2, "0")}:00Z`,
        startsAtTz: "UTC",
        confirmationNumber: `SECRET-FAIL-${i}`,
        details: {},
      });
      ids.push(b.id);
    }
    const f = await new CalendarFeedRepo(env.DB, ctx, ring).create({
      label: "FailClosedBatch",
      includeConfirmations: true,
    });
    // Abort on the 12th booking (lands in chunk 2 of the 10+5 batch).
    const failTargetId = ids[11]!;
    await env.DB.exec(
      `CREATE TRIGGER fail_feed_audit BEFORE INSERT ON audit_log WHEN NEW.subject_id = '${failTargetId}' BEGIN SELECT RAISE(ABORT, 'chunk 2 failure'); END`,
    );

    const res = await app().request(`/api/calendar/${f.token}.ics`, {}, bindings);
    expect(res.status).toBe(500);
    const body = await res.text();
    for (let i = 0; i < 15; i++) {
      expect(body).not.toContain(`SECRET-FAIL-${i}`);
    }
    expect(await new AuditRepo(env.DB, ctx).listReveals()).toEqual([]);
  });

  it("bounds D1 round-trips and prepared statements for N=50 historical bookings (M=10 in-window)", async () => {
    const bookings = new BookingRepo(env.DB, ctx, ring);
    const now = new Date();
    const recentDate = now.toISOString().slice(0, 10);
    const oldDate = new Date(now.getTime() - 400 * 86_400_000).toISOString().slice(0, 10);

    // 40 historical bookings outside the 365-day window + 10 in-window bookings = 50 total.
    for (let i = 0; i < 40; i++) {
      await bookings.create({
        tripId: "d-t",
        kind: "other",
        title: `Historical ${i}`,
        startsAt: `${oldDate}T10:${String(i).padStart(2, "0")}:00Z`,
        startsAtTz: "UTC",
        confirmationNumber: `OLD-CONF-${i}`,
        details: {},
      });
    }
    const inWindowIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const b = await bookings.create({
        tripId: "d-t",
        kind: "other",
        title: `Recent ${i}`,
        startsAt: `${recentDate}T10:${String(i).padStart(2, "0")}:00Z`,
        startsAtTz: "UTC",
        confirmationNumber: `RECENT-CONF-${i}`,
        details: {},
      });
      inWindowIds.push(b.id);
    }

    const f = await new CalendarFeedRepo(env.DB, ctx, ring).create({
      label: "PerfTest",
      includeConfirmations: true,
    });

    const prepareSpy = vi.spyOn(env.DB, "prepare");
    const batchSpy = vi.spyOn(env.DB, "batch");
    try {
      const res = await app().request(`/api/calendar/${f.token}.ics`, {}, bindings);
      expect(res.status).toBe(200);
      const text = await res.text();
      for (let i = 0; i < 10; i++) {
        expect(text).toContain(`RECENT-CONF-${i}`);
      }
      expect(text).not.toContain("OLD-CONF-");

      // 1 resolve + 1 bookings + 1 issuer + 1 household_key + 1 feed-token check + ceil(10/10)=1 batch INSERT = 6 prepares
      // and 1 db.batch() call (constant round-trips vs 104 before).
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0]![0]).toHaveLength(1);
      expect(prepareSpy).toHaveBeenCalledTimes(6);

      // Direct repo.events() with 25 in-window bookings uses 5 D1 round-trips
      // (bookings + issuer + household_key + feed-token check + 1 batch of ceil(25/10)=3 statements).
      for (let i = 10; i < 25; i++) {
        await bookings.create({
          tripId: "d-t",
          kind: "other",
          title: `Recent ${i}`,
          startsAt: `${recentDate}T11:${String(i).padStart(2, "0")}:00Z`,
          startsAtTz: "UTC",
          confirmationNumber: `RECENT-CONF-${i}`,
          details: {},
        });
      }
      const resolved = (await CalendarFeedRepo.resolve(env.DB, f.token))!;
      prepareSpy.mockClear();
      batchSpy.mockClear();

      const events = await new CalendarFeedRepo(env.DB, ctx, ring).events(resolved, now);
      expect(events).toHaveLength(25);
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0]![0]).toHaveLength(3);
      // 4 single-statement prepares + 3 chunked INSERT prepares = 7 total statements, 5 D1 round-trips.
      expect(prepareSpy).toHaveBeenCalledTimes(7);
    } finally {
      prepareSpy.mockRestore();
      batchSpy.mockRestore();
    }

    const reveals = await new AuditRepo(env.DB, ctx).listReveals();
    // 10 from the first poll + 25 from the second poll.
    expect(reveals).toHaveLength(35);
    for (const id of inWindowIds) {
      expect(reveals.filter((r) => r.subjectId === id)).toHaveLength(2);
    }
  });
});

it("rejects content-line injection in all-day dates", () => {
  expect(() =>
    calendar([
      {
        id: "date-injection",
        title: "Stay",
        location: null,
        allDay: true,
        startsAt: "2026-12-01\r\nBEGIN:VEVENT",
        endsAt: "2026-12-03",
        confirmation: null,
      },
    ]),
  ).toThrow("Invalid all-day calendar date");
});
