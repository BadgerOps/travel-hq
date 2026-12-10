import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { AuditRepo } from "../../../src/server/repos/audit.js";
import { ValidationError, ForbiddenError } from "../../../src/server/repos/base.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";

/**
 * The audit log's safety argument is that there is nowhere in it to put a
 * secret. migrations/0018 keeps that true structurally (no value column, and
 * `detail` is JSON or nothing); this repo keeps it true at the only door into
 * that column, which is what these tests are about.
 */

const owner: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const viewer: HouseholdContext = { householdId: "hh-a", userId: "u-viewer", role: "viewer" };

beforeEach(async () => {
  await env.DB.exec("DELETE FROM household");
  await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
    .bind("hh-a", "Badger", new Date().toISOString())
    .run();
});

describe("AuditRepo.record", () => {
  it("stores field NAMES, and nothing that looks like a value", async () => {
    const entry = await new AuditRepo(env.DB, owner).record({
      event: "person_updated",
      subjectType: "person",
      subjectId: "p1",
      fields: ["phone", "passport_number"],
    });
    expect(entry.fields).toEqual(["phone", "passport_number"]);
    expect(
      await env.DB.prepare("SELECT detail FROM audit_log WHERE id = ?").bind(entry.id).first(),
    ).toEqual({ detail: '{"fields":["phone","passport_number"]}' });
  });

  /**
   * The guard that matters. `fields: string[]` says "names" in the type
   * system, and nothing in the type system stops a caller from passing a value
   * anyway -- into an append-only, unencrypted, owner-readable column.
   */
  it("refuses anything that is not a bare field identifier", async () => {
    const repo = new AuditRepo(env.DB, owner);
    for (const bad of [
      "passport_number=C03X72119",
      "C03X72119",
      "passport number",
      "passportNumber",
      "",
      "'; DROP TABLE audit_log; --",
    ]) {
      await expect(
        repo.record({
          event: "person_updated",
          subjectType: "person",
          subjectId: "p1",
          fields: [bad],
        }),
      ).rejects.toThrow(ValidationError);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first()).toEqual({ n: 0 });
  });

  it("does not echo the rejected value into the error message", async () => {
    // The message is logged. Repeating a smuggled passport number in it would
    // leak it to the same place the column would have.
    await expect(
      new AuditRepo(env.DB, owner).record({
        event: "person_updated",
        subjectType: "person",
        subjectId: "p1",
        fields: ["passport_number=C03X72119"],
      }),
    ).rejects.toThrow(/^((?!C03X72119).)*$/);
  });

  it("caps and de-duplicates the field list", async () => {
    const repo = new AuditRepo(env.DB, owner);
    const entry = await repo.record({
      event: "person_updated",
      subjectType: "person",
      subjectId: "p1",
      fields: ["phone", "phone", "notes"],
    });
    expect(entry.fields).toEqual(["phone", "notes"]);

    const many = Array.from({ length: 33 }, (_, i) => `field_${i}`);
    await expect(
      repo.record({
        event: "person_updated",
        subjectType: "person",
        subjectId: "p1",
        fields: many,
      }),
    ).rejects.toThrow(ValidationError);
  });

  it("records an empty field list as no fields rather than an empty object", async () => {
    const entry = await new AuditRepo(env.DB, owner).record({
      event: "member_invited",
      subjectType: "household_member",
      subjectId: "u-new",
      fields: [],
    });
    expect(entry.fields).toBeNull();
  });

  it("still refuses an unknown event or subject type", async () => {
    const repo = new AuditRepo(env.DB, owner);
    await expect(
      repo.record({
        event: "person_deleted" as never,
        subjectType: "person",
        subjectId: "p1",
      }),
    ).rejects.toThrow(ValidationError);
    await expect(
      repo.record({ event: "person_updated", subjectType: "trip" as never, subjectId: "t1" }),
    ).rejects.toThrow(ValidationError);
  });

  it("still refuses a booking reveal that cannot name its validated trip", async () => {
    await expect(
      new AuditRepo(env.DB, owner).record({
        event: "confirmation_reveal",
        subjectType: "booking",
        subjectId: "b1",
        field: "confirmation_number",
      }),
    ).rejects.toThrow(ValidationError);
  });

  it("still refuses a reveal that does not name the field it unmasked", async () => {
    await expect(
      new AuditRepo(env.DB, owner).record({
        event: "document_reveal",
        subjectType: "person",
        subjectId: "p1",
      }),
    ).rejects.toThrow(ValidationError);
  });

  /**
   * A viewer may now act on their own record, so the row recording that they
   * did has to be writable by them -- but only that row. Everything else still
   * meets requireWrite().
   */
  it("lets a viewer record an action on their own record, and nothing else", async () => {
    const repo = new AuditRepo(env.DB, viewer);
    const mine = await repo.record({
      event: "person_updated",
      subjectType: "person",
      subjectId: "p-mine",
      selfService: true,
      fields: ["phone"],
    });
    expect(mine.selfService).toBe(true);
    expect(
      await env.DB.prepare("SELECT self_service, household_id FROM audit_log WHERE id = ?")
        .bind(mine.id)
        .first(),
    ).toEqual({ self_service: 1, household_id: "hh-a" });

    await expect(
      repo.record({ event: "person_updated", subjectType: "person", subjectId: "p-theirs" }),
    ).rejects.toThrow(ForbiddenError);
  });

  it("attributes the entry to the authenticated actor, never to an argument", async () => {
    const entry = await new AuditRepo(env.DB, {
      ...owner,
      email: "badger@example.com",
    } as HouseholdContext).record({
      event: "person_created",
      subjectType: "person",
      subjectId: "p1",
    });
    expect(entry).toMatchObject({ actorUserId: "u1", actorEmail: "badger@example.com" });
  });
});

describe("AuditRepo.listActivity", () => {
  async function seed(ctx: HouseholdContext, subjectId: string): Promise<void> {
    await new AuditRepo(env.DB, ctx).record({
      event: "person_updated",
      subjectType: "person",
      subjectId,
      fields: ["notes"],
    });
  }

  it("clamps the page size rather than trusting the caller", async () => {
    for (let i = 0; i < 3; i++) await seed(owner, `p${i}`);
    expect(await new AuditRepo(env.DB, owner).listActivity({ limit: 1 })).toHaveLength(1);
    expect(await new AuditRepo(env.DB, owner).listActivity({ limit: 0 })).toHaveLength(1);
    expect(await new AuditRepo(env.DB, owner).listActivity({ limit: 10_000 })).toHaveLength(3);
    expect(await new AuditRepo(env.DB, owner).listActivity({ limit: Number.NaN })).toHaveLength(3);
  });

  it("never crosses a household boundary, whatever the cursor points at", async () => {
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind("hh-b", "Other", new Date().toISOString())
      .run();
    await seed(owner, "p-a");
    await seed({ householdId: "hh-b", userId: "u9", role: "owner" }, "p-b");

    const mine = await new AuditRepo(env.DB, owner).listActivity();
    expect(mine.map((e) => e.subjectId)).toEqual(["p-a"]);
    expect(
      await new AuditRepo(env.DB, owner).listActivity({
        before: { at: "9999-01-01T00:00:00.000Z", id: "zzz" },
      }),
    ).toHaveLength(1);
  });
});

describe("AuditRepo.recordCalendarFeedReveals", () => {
  const feedId = "feed-1";
  const otherUserFeedId = "feed-u2";
  const otherHouseholdFeedId = "feed-hh-b";

  beforeEach(async () => {
    await env.DB.exec("DROP TRIGGER IF EXISTS fail_batch_audit");
    await env.DB.exec("DELETE FROM user WHERE id IN ('u1', 'u2', 'u-viewer')");
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind("hh-b", "Other", now)
      .run();
    for (const [id, email] of [
      ["u1", "owner@example.com"],
      ["u2", "other@example.com"],
      ["u-viewer", "viewer@example.com"],
    ]) {
      await env.DB.prepare("INSERT INTO user (id, email, created_at) VALUES (?, ?, ?)")
        .bind(id, email, now)
        .run();
    }
    await env.DB.prepare(
      "INSERT INTO calendar_feed_token (id, household_id, user_id, label, token_hash, include_confirmations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(feedId, "hh-a", "u1", "Owner feed", "a".repeat(64), 1, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO calendar_feed_token (id, household_id, user_id, label, token_hash, include_confirmations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(otherUserFeedId, "hh-a", "u2", "Other user feed", "b".repeat(64), 1, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO calendar_feed_token (id, household_id, user_id, label, token_hash, include_confirmations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(otherHouseholdFeedId, "hh-b", "u1", "Other household feed", "c".repeat(64), 1, now)
      .run();
  });

  it("chunks > 10 rows into a single atomic D1 batch and writes exact audit rows", async () => {
    const repo = new AuditRepo(env.DB, {
      ...owner,
      email: "owner@example.com",
    } as HouseholdContext);
    const reveals = Array.from({ length: 25 }, (_, i) => ({
      subjectId: `b-${i}`,
      tripId: `t-${i % 3}`,
    }));

    const prepareSpy = vi.spyOn(env.DB, "prepare");
    const batchSpy = vi.spyOn(env.DB, "batch");
    try {
      const entries = await repo.recordCalendarFeedReveals(feedId, reveals);
      expect(entries).toHaveLength(25);
      expect(entries[0]).toMatchObject({
        event: "confirmation_reveal",
        actorUserId: "u1",
        actorEmail: "owner@example.com",
        calendarFeedId: feedId,
        subjectType: "booking",
        subjectId: "b-0",
        field: "confirmation_number",
        tripId: "t-0",
        selfService: false,
        fields: null,
      });

      // 1 token validation SELECT + ceil(25 / 10) = 3 chunked INSERT statements in 1 batch.
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0]![0]).toHaveLength(3);
      expect(prepareSpy).toHaveBeenCalledTimes(4);
    } finally {
      prepareSpy.mockRestore();
      batchSpy.mockRestore();
    }

    const stored = await env.DB.prepare(
      "SELECT household_id, event, actor_user_id, actor_email, calendar_feed_id, subject_type, subject_id, field, trip_id, self_service, detail FROM audit_log ORDER BY subject_id",
    ).all();
    expect(stored.results).toHaveLength(25);
    expect(stored.results[0]).toEqual({
      household_id: "hh-a",
      event: "confirmation_reveal",
      actor_user_id: "u1",
      actor_email: "owner@example.com",
      calendar_feed_id: feedId,
      subject_type: "booking",
      subject_id: "b-0",
      field: "confirmation_number",
      trip_id: "t-0",
      self_service: 0,
      detail: null,
    });
  });

  it("returns [] on an empty list without running SQL", async () => {
    const repo = new AuditRepo(env.DB, owner);
    const prepareSpy = vi.spyOn(env.DB, "prepare");
    const batchSpy = vi.spyOn(env.DB, "batch");
    try {
      expect(await repo.recordCalendarFeedReveals(feedId, [])).toEqual([]);
      expect(prepareSpy).not.toHaveBeenCalled();
      expect(batchSpy).not.toHaveBeenCalled();
    } finally {
      prepareSpy.mockRestore();
      batchSpy.mockRestore();
    }
  });

  it("rejects viewers with ForbiddenError for both non-empty and empty lists", async () => {
    const repo = new AuditRepo(env.DB, viewer);
    await expect(
      repo.recordCalendarFeedReveals(feedId, [{ subjectId: "b-1", tripId: "t-1" }]),
    ).rejects.toThrow(ForbiddenError);
    await expect(repo.recordCalendarFeedReveals(feedId, [])).rejects.toThrow(ForbiddenError);
  });

  it("rejects unknown, empty, other-user, or cross-household feed ids", async () => {
    const repo = new AuditRepo(env.DB, owner);
    for (const badFeed of ["", "   ", "nonexistent", otherUserFeedId, otherHouseholdFeedId]) {
      await expect(
        repo.recordCalendarFeedReveals(badFeed, [{ subjectId: "b-1", tripId: "t-1" }]),
      ).rejects.toThrow(ValidationError);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first()).toEqual({ n: 0 });
  });

  it("validates every subjectId and tripId before running any SQL", async () => {
    const repo = new AuditRepo(env.DB, owner);
    const prepareSpy = vi.spyOn(env.DB, "prepare");
    try {
      await expect(
        repo.recordCalendarFeedReveals(feedId, [
          { subjectId: "b-1", tripId: "t-1" },
          { subjectId: "   ", tripId: "t-1" },
        ]),
      ).rejects.toThrow(ValidationError);
      await expect(
        repo.recordCalendarFeedReveals(feedId, [
          { subjectId: "b-1", tripId: "t-1" },
          { subjectId: "b-2", tripId: "" },
        ]),
      ).rejects.toThrow(ValidationError);
      expect(prepareSpy).not.toHaveBeenCalled();
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it("rolls back the entire multi-chunk batch atomically when a trigger aborts a later chunk", async () => {
    const repo = new AuditRepo(env.DB, owner);
    const reveals = Array.from({ length: 25 }, (_, i) => ({
      subjectId: `b-${i}`,
      tripId: "t-1",
    }));
    // Trigger fires on row 15 (chunk 2 of the 10+10+5 batch).
    await env.DB.exec(
      "CREATE TRIGGER fail_batch_audit BEFORE INSERT ON audit_log WHEN NEW.subject_id = 'b-15' BEGIN SELECT RAISE(ABORT, 'injected trigger failure'); END",
    );

    await expect(repo.recordCalendarFeedReveals(feedId, reveals)).rejects.toThrow();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first()).toEqual({ n: 0 });
  });
});
