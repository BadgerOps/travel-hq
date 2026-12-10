import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";

// Each test starts from the migrated-but-empty database (isolated storage).
async function tableNames(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations', '_cf_METADATA') ORDER BY name",
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

describe("migrated schema", () => {
  beforeEach(async () => {
    // Clean the rows a prior test may have left; the schema itself persists.
    await env.DB.exec("DELETE FROM household");
  });

  it("creates every core table, including extraction drafts", async () => {
    expect(await tableNames()).toEqual([
      "ai_usage",
      "audit_log",
      "booking",
      "booking_duplicate_dismissal",
      "booking_person",
      "calendar_feed_token",
      "card",
      "card_perk",
      "checklist_item",
      "decision_group",
      "decision_option",
      "decision_vote",
      "draft_booking",
      "email_challenge",
      "forward_address_rotation",
      "household",
      "household_key",
      "household_member",
      "household_settings",
      "household_subscription",
      "inbound_email",
      "invite",
      "loyalty_account",
      "notification_log",
      "notification_preference",
      "notification_subscription",
      "person",
      "push_subscription",
      "retired_forward_address",
      "session",
      "stripe_webhook_event",
      "trip",
      "trip_collaborator_household",
      "trip_collaborator_invite",
      "trip_key",
      "trip_member",
      "trip_person",
      "user",
      "user_passkey",
      "webauthn_challenge",
      "write_claim",
    ]);
  });

  /**
   * The audit trail's whole safety argument is structural: there is nowhere in
   * `audit_log` to PUT a revealed passport or confirmation number, so no future
   * edit to a route can accidentally persist one. Asserting the column list
   * exactly is what keeps that true -- adding a `value`/`plaintext` column
   * would have to break this test first.
   *
   * `detail` is the column that could most easily become one, which is why the
   * repo accepts a list of field NAMES rather than a value bag, and why the
   * test below pins that a change entry stores names only.
   */
  it("records activity as identifiers only, with no column that could hold a revealed value", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(audit_log)").all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toEqual([
      "id",
      "household_id",
      "event",
      "actor_user_id",
      "actor_email",
      "subject_type",
      "subject_id",
      "field",
      "trip_id",
      "self_service",
      "detail",
      "at",
      "calendar_feed_id",
    ]);
  });

  /**
   * 0018 rebuilt this table (SQLite cannot ALTER a CHECK), which is the kind
   * of migration that silently drops rows, defaults, indexes, or constraints.
   * Each of those is checked here because each has a different failure: a lost
   * row is lost history, a lost default relabels it, and a lost index turns
   * the activity feed into a table scan.
   */
  it("keeps the rebuilt audit table's constraints, defaults, and indexes", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind("hh-audit", "Audit", now)
      .run();
    const insert = (
      event: string,
      subjectType: string,
      field: string | null,
      detail: string | null,
    ) =>
      env.DB.prepare(
        `INSERT INTO audit_log (id, household_id, event, actor_user_id, actor_email,
                                subject_type, subject_id, field, detail, at)
         VALUES (?, 'hh-audit', ?, 'u1', 'u1@example.com', ?, 's1', ?, ?, ?)`,
      ).bind(crypto.randomUUID(), event, subjectType, field, detail, now);

    // The widened vocabulary, and the fact that it is still a vocabulary.
    await insert("person_updated", "person", null, '{"fields":["phone"]}').run();
    await insert("member_invited", "household_member", null, null).run();
    await expect(insert("person_deleted", "person", null, null).run()).rejects.toThrow(/CHECK/i);
    await expect(insert("person_updated", "trip", null, null).run()).rejects.toThrow(/CHECK/i);

    // A reveal still has to name the one field it unmasked; a change event
    // names its fields in `detail` instead, so `field` is nullable for it.
    await expect(insert("document_reveal", "person", null, null).run()).rejects.toThrow(/CHECK/i);
    await insert("document_reveal", "person", "passport_number", null).run();

    // Defaults survived the rebuild: history is not retroactively self-service.
    expect(
      await env.DB.prepare("SELECT DISTINCT self_service FROM audit_log WHERE household_id = ?")
        .bind("hh-audit")
        .all<{ self_service: number }>(),
    ).toMatchObject({ results: [{ self_service: 0 }] });
    await expect(
      env.DB.prepare("UPDATE audit_log SET self_service = 2 WHERE household_id = ?")
        .bind("hh-audit")
        .run(),
    ).rejects.toThrow(/CHECK/i);
    // `detail` is JSON or nothing; a bare string is neither.
    await expect(
      env.DB.prepare("UPDATE audit_log SET detail = 'passport C03X72119' WHERE household_id = ?")
        .bind("hh-audit")
        .run(),
    ).rejects.toThrow(/CHECK/i);

    const indexes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='audit_log' ORDER BY name",
    ).all<{ name: string }>();
    expect(indexes.results.map((index) => index.name)).toEqual(
      expect.arrayContaining(["idx_audit_log_household_at"]),
    );
  });

  /**
   * An audit record has to outlive what it describes: deleting the booking (or
   * the trip, or the account) whose secret was revealed must not erase the
   * record of the reveal. Only the household cascade applies.
   */
  it("keeps audit rows when the revealed record is deleted, and drops them with the household", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind("hh-a", "A", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t1", "hh-a", "Guerneville", now)
      .run();
    await env.DB.prepare(
      `INSERT INTO audit_log (id, household_id, event, actor_user_id, actor_email,
                              subject_type, subject_id, field, trip_id, at)
       VALUES (?, ?, 'confirmation_reveal', ?, ?, 'booking', ?, 'confirmation_number', ?, ?)`,
    )
      .bind("a1", "hh-a", "u1", "badger@example.com", "b1", "t1", now)
      .run();

    await env.DB.prepare("DELETE FROM trip WHERE id = ?").bind("t1").run();
    expect(
      await env.DB.prepare("SELECT id FROM audit_log WHERE id = ?").bind("a1").first(),
    ).toMatchObject({ id: "a1" });

    await env.DB.prepare("DELETE FROM household WHERE id = ?").bind("hh-a").run();
    expect(
      await env.DB.prepare("SELECT id FROM audit_log WHERE id = ?").bind("a1").first(),
    ).toBeNull();
  });

  it("adds booking provenance and stable draft ordinals", async () => {
    const booking = await env.DB.prepare("PRAGMA table_info(booking)").all<{ name: string }>();
    expect(booking.results.map((column) => column.name)).toContain("source_inbound_email_id");

    const draft = await env.DB.prepare("PRAGMA table_info(draft_booking)").all<{ name: string }>();
    expect(draft.results.map((column) => column.name)).toEqual(
      expect.arrayContaining(["inbound_email_id", "ordinal", "source", "status"]),
    );
  });

  it("gives stored raw email an encryption label and a purge stamp", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(inbound_email)").all<{
      name: string;
      dflt_value: string | null;
      notnull: number;
    }>();
    const byName = new Map(columns.results.map((column) => [column.name, column]));

    // 'plaintext' is the default because every row that predates migration
    // 0015 holds a readable message; anything else would mislabel history and
    // make legacy mail unreadable.
    expect(byName.get("raw_encryption")?.dflt_value).toContain("plaintext");
    expect(byName.get("raw_encryption")?.notnull).toBe(1);
    // Nullable on purpose: NULL means "never purged", which is distinct from
    // a rejected row that was born with raw = ''.
    expect(byName.get("raw_purged_at")?.notnull).toBe(0);

    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind("hh-raw", "Raw", now)
      .run();
    await expect(
      env.DB.prepare(
        `INSERT INTO inbound_email
       (id, household_id, from_address, to_address, raw, raw_encryption, status, received_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      )
        .bind("ie-bad", "hh-raw", "a@b.com", "t@b.foo", "raw", "rot13", "received", now)
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });

  it("adds constrained extraction-agent settings with safe defaults", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(household_settings)").all<{
      name: string;
      dflt_value: string | null;
    }>();
    expect(columns.results.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "ai_provider",
        "ai_max_tokens",
        "anthropic_model",
        "anthropic_api_key",
        "extraction_instructions",
      ]),
    );
    expect(columns.results.find((column) => column.name === "ai_provider")?.dflt_value).toContain(
      "workers-ai",
    );
    expect(columns.results.find((column) => column.name === "ai_max_tokens")?.dflt_value).toBe(
      "4096",
    );

    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind("hh-provider", "Provider", now)
      .run();
    await expect(
      env.DB.prepare(
        `INSERT INTO household_settings
       (household_id, ai_provider, created_at, updated_at) VALUES (?,?,?,?)`,
      )
        .bind("hh-provider", "bogus", now, now)
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });

  it("cascades a household delete down to its trips, bookings, and inbound email", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind("hh-a", "A", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t1", "hh-a", "Mine", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO booking (id, household_id, trip_id, kind, title, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind("b1", "hh-a", "t1", "other", "Hotel", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO inbound_email (id, household_id, from_address, to_address, raw, status, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind("ie1", "hh-a", "a@example.com", "trips@example.foo", "raw", "received", now)
      .run();

    await env.DB.prepare("DELETE FROM household WHERE id = ?").bind("hh-a").run();

    const trip = await env.DB.prepare("SELECT id FROM trip WHERE id = ?").bind("t1").first();
    const booking = await env.DB.prepare("SELECT id FROM booking WHERE id = ?").bind("b1").first();
    const email = await env.DB.prepare("SELECT id FROM inbound_email WHERE id = ?")
      .bind("ie1")
      .first();
    expect(trip).toBeNull();
    expect(booking).toBeNull();
    expect(email).toBeNull();
  });

  it("stores a duplicate dismissal as one sorted pair that dies with its bookings", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind("hh-a", "A", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t1", "hh-a", "Mine", now)
      .run();
    for (const id of ["b1", "b2"]) {
      await env.DB.prepare(
        "INSERT INTO booking (id, household_id, trip_id, kind, title, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind(id, "hh-a", "t1", "other", "Hotel", now)
        .run();
    }

    // The sorted-pair invariant is the schema's job: an unsorted insert would
    // be a second row for a pair that already has one.
    await expect(
      env.DB.prepare(
        "INSERT INTO booking_duplicate_dismissal (household_id, booking_id_lo, booking_id_hi, dismissed_at) VALUES (?,?,?,?)",
      )
        .bind("hh-a", "b2", "b1", now)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    await env.DB.prepare(
      "INSERT INTO booking_duplicate_dismissal (household_id, booking_id_lo, booking_id_hi, dismissed_at) VALUES (?,?,?,?)",
    )
      .bind("hh-a", "b1", "b2", now)
      .run();

    // Deleting (or merging away) either booking retires the decision with it,
    // so a later booking cannot inherit a judgement made about something else.
    await env.DB.prepare("DELETE FROM booking WHERE id = ?").bind("b2").run();
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM booking_duplicate_dismissal").first<{
        n: number;
      }>(),
    ).toMatchObject({ n: 0 });
  });

  /**
   * The 60-minute default is the issue's (#61), and it lives in the schema so
   * a row written by anything other than NotificationRepo still gets it.
   * Reminders default ON and the digest defaults OFF: a reminder is only ever
   * about something the person already booked, a daily digest is not.
   */
  it("defaults a notification preference row to reminders on at 60 minutes and the digest off", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(notification_preference)").all<{
      name: string;
      dflt_value: string | null;
      notnull: number;
    }>();
    const byName = new Map(columns.results.map((column) => [column.name, column]));
    expect(byName.get("reminder_lead_minutes")?.dflt_value).toBe("60");
    expect(byName.get("reminder_lead_minutes")?.notnull).toBe(1);
    expect(byName.get("reminders_enabled")?.dflt_value).toBe("1");
    expect(byName.get("digest_enabled")?.dflt_value).toBe("0");
    // NULL means "enabled the digest but has not picked a time yet", which is
    // a different state from "8am".
    expect(byName.get("digest_send_time")?.notnull).toBe(0);
  });

  /**
   * The tri-state is the point: 0 is a legitimate lead time meaning "at
   * start", so "off" has to be a separate word rather than a magic number.
   */
  it("gives every booking an inherited reminder mode and rejects a fourth state", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(booking)").all<{
      name: string;
      dflt_value: string | null;
      notnull: number;
    }>();
    const byName = new Map(columns.results.map((column) => [column.name, column]));
    expect(byName.get("reminder_mode")?.dflt_value).toContain("inherit");
    expect(byName.get("reminder_mode")?.notnull).toBe(1);
    expect(byName.get("reminder_lead_minutes")?.notnull).toBe(0);

    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind("hh-rm", "Reminders", now)
      .run();
    await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
      .bind("t-rm", "hh-rm", "Trip", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO booking (id,household_id,trip_id,kind,title,created_at) VALUES (?,?,?,?,?,?)",
    )
      .bind("b-rm", "hh-rm", "t-rm", "flight", "SFO->BOI", now)
      .run();
    expect(
      await env.DB.prepare("SELECT reminder_mode FROM booking WHERE id = ?").bind("b-rm").first(),
    ).toMatchObject({ reminder_mode: "inherit" });

    await expect(
      env.DB.prepare("UPDATE booking SET reminder_mode = ? WHERE id = ?")
        .bind("sometimes", "b-rm")
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });

  /**
   * A subscription names a booking or a trip, never both and never neither --
   * "subscribed to nothing" would be a row the sweep can only ignore.
   */
  it("makes a notification subscription name exactly one subject, once per user", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind("hh-sub", "Subs", now)
      .run();
    await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
      .bind("t-sub", "hh-sub", "Trip", now)
      .run();
    await env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)")
      .bind("u-sub", "sub@example.com", now)
      .run();

    const insert = env.DB.prepare(
      `INSERT INTO notification_subscription (id, user_id, booking_id, trip_id, subscribed, created_at)
       VALUES (?,?,?,?,?,?)`,
    );
    await expect(insert.bind("ns-0", "u-sub", null, null, 1, now).run()).rejects.toThrow(/CHECK/i);
    await insert.bind("ns-1", "u-sub", null, "t-sub", 1, now).run();
    // The partial index is what stops a second opinion about the same trip.
    await expect(insert.bind("ns-2", "u-sub", null, "t-sub", 0, now).run()).rejects.toThrow(
      /UNIQUE/i,
    );
  });

  /**
   * The claim key includes the event instant on purpose: a rescheduled flight
   * has to be claimable again, or the reminder for the moved departure would
   * be suppressed as a duplicate of the one already sent for the old time.
   */
  it("claims one notification per user, kind, subject, and event instant", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)")
      .bind("u-log", "log@example.com", now)
      .run();
    const insert = env.DB.prepare(
      `INSERT INTO notification_log (id, user_id, kind, subject_id, event_instant, claimed_at)
       VALUES (?,?,?,?,?,?)`,
    );
    await insert.bind("nl-1", "u-log", "reminder", "b-1", "2026-08-02T15:00:00Z", now).run();
    await expect(
      insert.bind("nl-2", "u-log", "reminder", "b-1", "2026-08-02T15:00:00Z", now).run(),
    ).rejects.toThrow(/UNIQUE/i);
    // The flight moved; the new instant is a new claim.
    await insert.bind("nl-3", "u-log", "reminder", "b-1", "2026-08-02T19:00:00Z", now).run();
    // A digest carries the empty string rather than NULL, so successive
    // digests for the same day collide instead of both inserting.
    await insert.bind("nl-4", "u-log", "digest", "", "2026-08-02", now).run();
    await expect(
      insert.bind("nl-5", "u-log", "digest", "", "2026-08-02", now).run(),
    ).rejects.toThrow(/UNIQUE/i);
    await expect(
      insert.bind("nl-6", "u-log", "telegram", "", "2026-08-02", now).run(),
    ).rejects.toThrow(/CHECK/i);
  });

  /**
   * Every per-user notification table dies with the account. A push endpoint
   * that outlived its user would be an unaddressable device still receiving
   * that household's flight times.
   */
  it("cascades a user delete down to their endpoints, preferences, subscriptions, and claims", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind("hh-push", "Push", now)
      .run();
    await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
      .bind("t-push", "hh-push", "Trip", now)
      .run();
    await env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)")
      .bind("u-push", "push@example.com", now)
      .run();
    await env.DB.prepare(
      `INSERT INTO push_subscription (id, user_id, endpoint, p256dh, auth, created_at)
       VALUES (?,?,?,?,?,?)`,
    )
      .bind("ps-1", "u-push", "https://push.example/abc", "key", "auth", now)
      .run();
    await env.DB.prepare(
      `INSERT INTO notification_preference
         (user_id, digest_enabled, digest_send_time, created_at, updated_at)
       VALUES (?,?,?,?,?)`,
    )
      .bind("u-push", 1, "08:00", now, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO notification_subscription (id, user_id, trip_id, subscribed, created_at)
       VALUES (?,?,?,?,?)`,
    )
      .bind("ns-push", "u-push", "t-push", 1, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO notification_log (id, user_id, kind, subject_id, event_instant, claimed_at)
       VALUES (?,?,?,?,?,?)`,
    )
      .bind("nl-push", "u-push", "digest", "", "2026-08-02", now)
      .run();

    await env.DB.prepare("DELETE FROM user WHERE id = ?").bind("u-push").run();
    for (const [table, column, id] of [
      ["push_subscription", "id", "ps-1"],
      ["notification_preference", "user_id", "u-push"],
      ["notification_subscription", "id", "ns-push"],
      ["notification_log", "id", "nl-push"],
    ] as const) {
      expect(
        await env.DB.prepare(`SELECT ${column} FROM ${table} WHERE ${column} = ?`).bind(id).first(),
      ).toBeNull();
    }
  });

  /**
   * A zone is an IANA NAME, and how it was set decides who may overwrite it;
   * the repo's manual-pin rule is meaningless if the column cannot record
   * which kind of value it holds.
   */
  it("stores a user's timezone with its provenance and rejects an unknown source", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(user)").all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toEqual(
      expect.arrayContaining(["timezone", "timezone_source", "timezone_updated_at"]),
    );

    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)")
      .bind("u-tz", "tz@example.com", now)
      .run();
    await env.DB.prepare(
      "UPDATE user SET timezone = ?, timezone_source = ?, timezone_updated_at = ? WHERE id = ?",
    )
      .bind("America/Los_Angeles", "manual", now, "u-tz")
      .run();
    await expect(
      env.DB.prepare("UPDATE user SET timezone_source = ? WHERE id = ?")
        .bind("guessed", "u-tz")
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });

  it("cascades a household delete down to cards, and a card delete down to its perks", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind("hh-a", "A", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO card (id, household_id, name, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("c1", "hh-a", "Sapphire Reserve", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO card_perk (id, household_id, card_id, name, kind, value_cents, cadence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind("k1", "hh-a", "c1", "Travel credit", "statement_credit", 30000, "annual", now)
      .run();

    await env.DB.prepare("DELETE FROM card WHERE id = ?").bind("c1").run();
    expect(
      await env.DB.prepare("SELECT id FROM card_perk WHERE id = ?").bind("k1").first(),
    ).toBeNull();

    await env.DB.prepare(
      "INSERT INTO card (id, household_id, name, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("c2", "hh-a", "Amex Platinum", now)
      .run();
    await env.DB.prepare("DELETE FROM household WHERE id = ?").bind("hh-a").run();
    expect(await env.DB.prepare("SELECT id FROM card WHERE id = ?").bind("c2").first()).toBeNull();
  });
});

describe("migration 0024 — cancellation and card protections", () => {
  it("adds nullable cancellation columns to booking and draft_booking, and protections to card", async () => {
    const columns = async (table: string) =>
      new Map(
        (
          await env.DB.prepare(`PRAGMA table_info(${table})`).all<{
            name: string;
            notnull: number;
          }>()
        ).results.map((c) => [c.name, c.notnull]),
      );
    const booking = await columns("booking");
    for (const name of [
      "cancel_by",
      "cancel_by_tz",
      "refundability",
      "cancellation_terms",
      "paid_with_card_id",
    ]) {
      expect(booking.get(name)).toBe(0);
    }
    const draft = await columns("draft_booking");
    for (const name of ["cancel_by", "cancel_by_tz", "refundability", "cancellation_terms"]) {
      expect(draft.get(name)).toBe(0);
    }
    expect(draft.has("paid_with_card_id")).toBe(false);
    const card = await columns("card");
    for (const name of ["rental_cdw", "trip_delay_terms", "baggage_terms", "benefits_phone"]) {
      expect(card.get(name)).toBe(0);
    }
  });

  it("points paid_with_card_id at card with ON DELETE SET NULL", async () => {
    const keys = await env.DB.prepare("PRAGMA foreign_key_list(booking)").all<{
      table: string;
      from: string;
      on_delete: string;
    }>();
    expect(keys.results.find((k) => k.from === "paid_with_card_id")).toMatchObject({
      table: "card",
      on_delete: "SET NULL",
    });
  });
});

describe("migration 0024 — checklist reminder identity", () => {
  it("gives checklist_item a nullable dedupe_key, unique per household only when set", async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(checklist_item)").all<{
      name: string;
      notnull: number;
    }>();
    expect(columns.results.find((c) => c.name === "dedupe_key")?.notnull).toBe(0);

    const now = new Date().toISOString();
    for (const id of ["hh-k1", "hh-k2"]) {
      await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
        .bind(id, id, now)
        .run();
      await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
        .bind(`t-${id}`, id, "Trip", now)
        .run();
    }
    const insert = (id: string, household: string, key: string | null) =>
      env.DB.prepare(
        "INSERT INTO checklist_item (id,household_id,trip_id,label,dedupe_key,created_at) VALUES (?,?,?,?,?,?)",
      )
        .bind(id, household, `t-${household}`, "x", key, now)
        .run();

    await insert("c1", "hh-k1", "cancel-by:b:t");
    await expect(insert("c2", "hh-k1", "cancel-by:b:t")).rejects.toThrow(/UNIQUE/);
    // Another household may hold the same key, and NULL keys never collide.
    await insert("c3", "hh-k2", "cancel-by:b:t");
    await insert("c4", "hh-k1", null);
    await insert("c5", "hh-k1", null);
  });
});

describe("migration 0026 — cross-household trip collaboration (#96)", () => {
  const now = "2026-12-01T00:00:00.000Z";
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM household");
  });
  async function seed() {
    for (const id of ["hc-a", "hc-b", "hc-c"]) {
      await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
        .bind(id, id, now)
        .run();
    }
    await env.DB.prepare(
      "INSERT INTO trip (id,household_id,title,created_at) VALUES ('tc-1','hc-a','Trip',?)",
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "INSERT INTO card (id,household_id,name,created_at) VALUES ('card-a','hc-a','A card',?),('card-b','hc-b','B card',?)",
    )
      .bind(now, now)
      .run();
  }
  const columns = async (table: string) =>
    new Map(
      (
        await env.DB.prepare(`PRAGMA table_info(${table})`).all<{
          name: string;
          notnull: number;
          dflt_value: string | null;
        }>()
      ).results.map((c) => [c.name, c]),
    );

  it("adds owner and sharing columns to booking and decision_option with private defaults", async () => {
    const booking = await columns("booking");
    expect(booking.get("owner_household_id")).toBeDefined();
    expect(booking.get("visibility")).toMatchObject({ notnull: 1, dflt_value: "'private'" });
    expect(booking.get("share_cost")).toMatchObject({ notnull: 1, dflt_value: "0" });
    expect(booking.get("share_confirmation")).toMatchObject({ notnull: 1, dflt_value: "0" });
    const option = await columns("decision_option");
    expect(option.get("owner_household_id")).toBeDefined();
    expect(option.get("visibility")).toMatchObject({ notnull: 1, dflt_value: "'private'" });
    expect(option.get("share_cost")).toMatchObject({ notnull: 1, dflt_value: "0" });
    expect(option.has("share_confirmation")).toBe(false);
    const invite = await columns("trip_collaborator_invite");
    expect(invite.has("token")).toBe(false);
    expect(invite.get("token_hash")).toMatchObject({ notnull: 1 });
    expect(invite.has("claim_id")).toBe(true);
    const key = await columns("trip_key");
    expect([...key.keys()].sort()).toEqual([
      "created_at",
      "kek_id",
      "trip_id",
      "version",
      "wrapped_dek",
    ]);
  });

  it("defaults owner_household_id to the trip household and refuses to change or null it", async () => {
    await seed();
    await env.DB.prepare(
      "INSERT INTO booking (id,household_id,trip_id,kind,title,created_at) VALUES ('bk-1','hc-a','tc-1','other','x',?)",
    )
      .bind(now)
      .run();
    expect(
      await env.DB.prepare("SELECT owner_household_id FROM booking WHERE id='bk-1'").first(
        "owner_household_id",
      ),
    ).toBe("hc-a");
    await expect(
      env.DB.prepare("UPDATE booking SET owner_household_id='hc-b' WHERE id='bk-1'").run(),
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      env.DB.prepare("UPDATE booking SET owner_household_id=NULL WHERE id='bk-1'").run(),
    ).rejects.toThrow(/cannot be changed/);
  });

  it("only lets a collaborating household own a row on the trip", async () => {
    await seed();
    const insert = (id: string, owner: string) =>
      env.DB.prepare(
        "INSERT INTO booking (id,household_id,owner_household_id,trip_id,kind,title,created_at) VALUES (?,'hc-a',?,'tc-1','other','x',?)",
      )
        .bind(id, owner, now)
        .run();
    await expect(insert("bk-2", "hc-b")).rejects.toThrow(/collaborating household/);
    await env.DB.prepare(
      "INSERT INTO trip_collaborator_household (trip_id,household_id,role,created_at) VALUES ('tc-1','hc-b','contributor',?)",
    )
      .bind(now)
      .run();
    await insert("bk-2", "hc-b");
    await expect(insert("bk-3", "hc-c")).rejects.toThrow(/collaborating household/);
  });

  it("never shares a trip with its own household, and keeps private rows free of share flags", async () => {
    await seed();
    await expect(
      env.DB.prepare(
        "INSERT INTO trip_collaborator_household (trip_id,household_id,role,created_at) VALUES ('tc-1','hc-a','viewer',?)",
      )
        .bind(now)
        .run(),
    ).rejects.toThrow(/owns it/);
    await expect(
      env.DB.prepare(
        "INSERT INTO booking (id,household_id,trip_id,kind,title,share_cost,created_at) VALUES ('bk-4','hc-a','tc-1','other','x',1,?)",
      )
        .bind(now)
        .run(),
    ).rejects.toThrow(/private booking/);
  });

  it("checks a linked card against the booking OWNER household, never another one", async () => {
    await seed();
    await env.DB.prepare(
      "INSERT INTO trip_collaborator_household (trip_id,household_id,role,created_at) VALUES ('tc-1','hc-b','contributor',?)",
    )
      .bind(now)
      .run();
    // B links B's own card to B's own booking on A's trip.
    await env.DB.prepare(
      "INSERT INTO booking (id,household_id,owner_household_id,trip_id,kind,title,paid_with_card_id,created_at) VALUES ('bk-b','hc-a','hc-b','tc-1','other','x','card-b',?)",
    )
      .bind(now)
      .run();
    // ...but never A's card on B's booking, nor B's card on A's booking.
    await expect(
      env.DB.prepare("UPDATE booking SET paid_with_card_id='card-a' WHERE id='bk-b'").run(),
    ).rejects.toThrow(/same household/);
    await expect(
      env.DB.prepare(
        "INSERT INTO booking (id,household_id,trip_id,kind,title,paid_with_card_id,created_at) VALUES ('bk-a','hc-a','tc-1','other','x','card-b',?)",
      )
        .bind(now)
        .run(),
    ).rejects.toThrow(/same household/);
  });

  it("drops a departed household's rows with it, and invites with their trip", async () => {
    await seed();
    await env.DB.prepare(
      "INSERT INTO trip_collaborator_household (trip_id,household_id,role,created_at) VALUES ('tc-1','hc-b','contributor',?)",
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "INSERT INTO booking (id,household_id,owner_household_id,trip_id,kind,title,created_at) VALUES ('bk-b2','hc-a','hc-b','tc-1','other','x',?)",
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip_collaborator_invite (id,trip_id,role,token_hash,expires_at,created_at) VALUES ('inv-1','tc-1','viewer','h1',?,?)",
    )
      .bind(now, now)
      .run();
    await env.DB.prepare("DELETE FROM household WHERE id='hc-b'").run();
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM booking WHERE id='bk-b2'").first("n"),
    ).toBe(0);
    await env.DB.prepare("DELETE FROM trip WHERE id='tc-1'").run();
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_collaborator_invite").first("n"),
    ).toBe(0);
  });
});
