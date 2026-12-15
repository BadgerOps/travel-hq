import { describe, it, expect, beforeEach, vi } from "vitest";
import * as reminders from "../../../src/server/notifications/reminders.js";
import { env } from "cloudflare:test";
import { buildDigest, runNotificationSweep } from "../../../src/server/notifications/sweep.js";
import type { SweepStats } from "../../../src/server/notifications/sweep.js";
import { runScheduledTasks } from "../../../src/server/notifications/cron.js";
import { CATCH_UP_MINUTES } from "../../../src/server/notifications/window.js";
import { generateVapidKeys } from "../../../src/server/push/vapid.js";
import type { VapidConfig } from "../../../src/server/push/vapid.js";
import { createLogger } from "../../../src/server/logging.js";
import type { LogLevel, Logger } from "../../../src/server/logging.js";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import type { Identity } from "../../../src/server/auth.js";
import { NotificationRepo } from "../../../src/server/repos/notification.js";
import { NotificationDigestRepo } from "../../../src/server/repos/notification-digest.js";
import type { TripMember } from "../../../src/server/repos/trip-access.js";

/**
 * The sweep end to end, against a real D1: the query, the claim, the fan-out
 * and the bookkeeping. `sendPush`'s `fetchImpl` seam stands in for the push
 * service, so every assertion here is about what WOULD go out and what the
 * database looks like afterwards — no network, and no fake of our own code.
 *
 * Two households throughout, for the reason NotificationRepo's own suite
 * gives: the notification tables carry no household_id, so "an account is
 * never notified about a trip it cannot see" is enforced by SQL alone and a
 * one-household suite could not tell whether it works.
 */

/** 10:00 on 8 October, Tokyo time. Everyone reading about it lives in Boise. */
const DEPARTURE = "2026-10-08T01:00:00Z";
/** DEPARTURE minus the 60-minute default lead. */
const DUE_AT = "2026-10-08T00:00:00.000Z";
/** A tick two minutes after the reminder came due — an equality finds nothing here. */
const TICK = new Date("2026-10-08T00:02:00Z");

const AVA_PHONE = "https://updates.push.services.mozilla.com/wpush/v2/ava-phone";
const AVA_LAPTOP = "https://updates.push.services.mozilla.com/wpush/v2/ava-laptop";
const BO_PHONE = "https://updates.push.services.mozilla.com/wpush/v2/bo-phone";
const ZED_PHONE = "https://updates.push.services.mozilla.com/wpush/v2/zed-phone";

let vapid: VapidConfig;

const toB64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** A real P-256 keypair, so the payload actually encrypts instead of being faked. */
async function subscriptionKeys(): Promise<{ p256dh: string; auth: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { p256dh: toB64url(raw), auth: toB64url(crypto.getRandomValues(new Uint8Array(16))) };
}

type Reply = number | (() => never);

/** A push service stand-in: records every endpoint POSTed to, answers per endpoint. */
function stubPush(replies: Record<string, Reply> = {}) {
  const posted: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    posted.push(url);
    const reply = replies[url] ?? 201;
    if (typeof reply === "function") reply();
    return new Response(null, { status: reply as number });
  }) as unknown as typeof fetch;
  return { fetchImpl, posted };
}

function capturingLogger(): { lines: { level: LogLevel; line: string }[]; logger: Logger } {
  const lines: { level: LogLevel; line: string }[] = [];
  return { lines, logger: createLogger({}, (level, line) => lines.push({ level, line })) };
}

function sweep(options: {
  now: Date;
  fetchImpl?: typeof fetch;
  logger?: Logger;
}): Promise<SweepStats> {
  return runNotificationSweep({ DB: env.DB }, { ...options, vapid });
}

async function insertBooking(fields: {
  id: string;
  householdId: string;
  tripId: string;
  title: string;
  startsAt: string;
  startsAtTz: string | null;
  kind?: string;
  location?: string | null;
}): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO booking (id,household_id,trip_id,kind,title,location,starts_at,starts_at_tz,status,created_at)
     VALUES (?,?,?,?,?,?,?,?,'booked',?)`,
  )
    .bind(
      fields.id,
      fields.householdId,
      fields.tripId,
      fields.kind ?? "flight",
      fields.title,
      fields.location ?? null,
      fields.startsAt,
      fields.startsAtTz,
      "2026-09-01T00:00:00.000Z",
    )
    .run();
}

async function addSubscription(id: string, userId: string, endpoint: string): Promise<void> {
  const keys = await subscriptionKeys();
  await env.DB.prepare(
    `INSERT INTO push_subscription (id,user_id,endpoint,p256dh,auth,created_at,failure_count)
     VALUES (?,?,?,?,?,?,0)`,
  )
    .bind(id, userId, endpoint, keys.p256dh, keys.auth, "2026-09-01T00:00:00.000Z")
    .run();
}

async function enableDigest(userId: string, sendTime: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO notification_preference
       (user_id,digest_enabled,digest_send_time,reminders_enabled,reminder_lead_minutes,created_at,updated_at)
     VALUES (?,1,?,1,60,?,?)`,
  )
    .bind(userId, sendTime, "2026-09-01T00:00:00.000Z", "2026-09-01T00:00:00.000Z")
    .run();
}

async function setTimezone(userId: string, zone: string, updatedAt: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE user SET timezone = ?, timezone_source = 'manual', timezone_updated_at = ? WHERE id = ?",
  )
    .bind(zone, updatedAt, userId)
    .run();
}

const logRows = () =>
  env.DB.prepare(
    "SELECT user_id, kind, subject_id, event_instant, sent_at, outcome FROM notification_log ORDER BY user_id, event_instant",
  ).all<{
    user_id: string;
    kind: string;
    subject_id: string;
    event_instant: string;
    sent_at: string | null;
    outcome: string | null;
  }>();

beforeEach(async () => {
  vapid ??= { ...(await generateVapidKeys()), subject: "mailto:ops@example.com" };

  for (const table of [
    "notification_log",
    "notification_subscription",
    "push_subscription",
    "notification_preference",
    "checklist_item",
    "booking_person",
    "trip_person",
    "trip_member",
    "trip_collaborator_household",
    "booking",
    "person",
    "trip",
    "household_member",
    "household",
    "user",
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }

  const created = "2026-09-01T00:00:00.000Z";
  const household = env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)");
  await household.bind("hh-a", "A", created).run();
  await household.bind("hh-b", "B", created).run();

  const user = env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)");
  await user.bind("u-ava", "ava@example.com", created).run();
  await user.bind("u-bo", "bo@example.com", created).run();
  await user.bind("u-zed", "zed@example.com", created).run();

  const member = env.DB.prepare(
    "INSERT INTO household_member (household_id,user_id,role) VALUES (?,?,?)",
  );
  await member.bind("hh-a", "u-ava", "owner").run();
  await member.bind("hh-a", "u-bo", "admin").run();
  await member.bind("hh-b", "u-zed", "owner").run();

  const trip = env.DB.prepare(
    "INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)",
  );
  await trip.bind("t1", "hh-a", "Tokyo", created).run();
  await trip.bind("t2", "hh-b", "Elsewhere", created).run();

  const person = env.DB.prepare(
    "INSERT INTO person (id,household_id,display_name,user_id,created_at) VALUES (?,?,?,?,?)",
  );
  await person.bind("p-ava", "hh-a", "Ava", "u-ava", created).run();
  await person.bind("p-bo", "hh-a", "Bo", "u-bo", created).run();
  await person.bind("p-zed", "hh-b", "Zed", "u-zed", created).run();

  await insertBooking({
    id: "b1",
    householdId: "hh-a",
    tripId: "t1",
    title: "NRT → BOI",
    startsAt: DEPARTURE,
    startsAtTz: "Asia/Tokyo",
    location: "Narita",
  });
  await insertBooking({
    id: "b-zed",
    householdId: "hh-b",
    tripId: "t2",
    title: "Somebody else's flight",
    startsAt: DEPARTURE,
    startsAtTz: "Asia/Tokyo",
  });

  const traveller = env.DB.prepare(
    "INSERT INTO booking_person (booking_id,person_id) VALUES (?,?)",
  );
  await traveller.bind("b1", "p-ava").run();
  // Zed is deliberately NOT put on their own flight here. The access-scoping
  // test below adds that row itself, so every other test in this file starts
  // from exactly one due reminder and its counts mean what they say.

  await addSubscription("s-ava-phone", "u-ava", AVA_PHONE);
});

describe("runNotificationSweep — reminders", () => {
  it("sends a reminder that came due between two ticks, which an equality on 'now' never would", async () => {
    // The row says 00:00:00 and the cron fired at 00:02:00. This is the whole
    // reason the sweep queries a range; an equality would find nothing here,
    // forever, with nothing failing to show for it.
    const { fetchImpl, posted } = stubPush();
    const stats = await sweep({ now: TICK, fetchImpl });

    expect(stats.remindersDue).toBe(1);
    expect(stats.remindersSent).toBe(1);
    expect(posted).toEqual([AVA_PHONE]);

    const { results } = await logRows();
    expect(results).toEqual([
      {
        user_id: "u-ava",
        kind: "reminder",
        subject_id: "b1",
        event_instant: DEPARTURE,
        sent_at: expect.any(String),
        outcome: "sent",
      },
    ]);
  });

  it("rings every device the account has registered, not just the newest", async () => {
    await addSubscription("s-ava-laptop", "u-ava", AVA_LAPTOP);
    const { fetchImpl, posted } = stubPush();

    await sweep({ now: TICK, fetchImpl });

    expect(posted.sort()).toEqual([AVA_LAPTOP, AVA_PHONE].sort());
  });

  it("never sends the same reminder twice, even when two runs' windows overlap", async () => {
    const { fetchImpl, posted } = stubPush();
    await sweep({ now: TICK, fetchImpl });
    // Two minutes later. The windows overlap by design — the claim is what
    // makes that safe, and this is the assertion that says so.
    const second = await sweep({ now: new Date(TICK.getTime() + 120_000), fetchImpl });

    expect(posted).toHaveLength(1);
    expect(second.remindersSent).toBe(0);
    // Two layers, and the outer one is why this run sees nothing at all:
    // findDueReminders excludes anything the ledger already names. The claim
    // underneath is what settles a genuine race -- see the next test.
    expect(second.remindersDue).toBe(0);
  });

  it("lets exactly one of two simultaneous runs send, when both see the same due row", async () => {
    // The race the claim exists for: two ticks overlapping in flight, both
    // having already read the row before either wrote the ledger. A duplicate
    // "your flight leaves in an hour" at 4am is worse than a missed one.
    const { fetchImpl, posted } = stubPush();
    const [first, second] = await Promise.all([
      sweep({ now: TICK, fetchImpl }),
      sweep({ now: TICK, fetchImpl }),
    ]);

    expect(posted).toHaveLength(1);
    expect(first.remindersSent + second.remindersSent).toBe(1);
    expect(first.remindersDeduped + second.remindersDeduped).toBe(1);
  });

  it("re-arms the reminder when the departure moves, because the claim names the instant", async () => {
    const { fetchImpl, posted } = stubPush();
    await sweep({ now: TICK, fetchImpl });

    // The flight slips three hours. Keyed on the booking alone, this would be
    // "already notified" forever — the exact moment a traveller most needs it.
    const moved = "2026-10-08T04:00:00Z";
    await env.DB.prepare("UPDATE booking SET starts_at = ? WHERE id = 'b1'").bind(moved).run();
    const second = await sweep({ now: new Date("2026-10-08T03:02:00Z"), fetchImpl });

    expect(second.remindersSent).toBe(1);
    expect(posted).toHaveLength(2);
    const { results } = await logRows();
    expect(results.map((r) => r.event_instant)).toEqual([DEPARTURE, moved]);
  });

  it("picks up a reminder a missed run left a few minutes overdue", async () => {
    const { fetchImpl, posted } = stubPush();
    const stats = await sweep({
      now: new Date(Date.parse(DUE_AT) + (CATCH_UP_MINUTES - 5) * 60_000),
      fetchImpl,
    });

    expect(stats.remindersSent).toBe(1);
    expect(posted).toEqual([AVA_PHONE]);
  });

  it("refuses one that is staler than the catch-up bound, and says so rather than going quiet", async () => {
    // A reminder for a flight that left is worse than silence. But the
    // decision has to be visible: "we chose not to send this" and "there was
    // nothing to send" must not look identical in the log stream.
    const { fetchImpl, posted } = stubPush();
    const { lines, logger } = capturingLogger();
    const stats = await sweep({
      now: new Date(Date.parse(DUE_AT) + (CATCH_UP_MINUTES + 15) * 60_000),
      fetchImpl,
      logger,
    });

    expect(stats.remindersStale).toBe(1);
    expect(stats.remindersSent).toBe(0);
    expect(posted).toEqual([]);

    const dropped = lines.filter((l) => l.line.includes("notification_dropped_stale"));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.level).toBe("warn");
    expect(JSON.parse(dropped[0]!.line)).toMatchObject({
      event: "notification_dropped_stale",
      bookingId: "b1",
      overdueMinutes: CATCH_UP_MINUTES + 15,
    });

    const { results } = await logRows();
    expect(results[0]).toMatchObject({ sent_at: null, outcome: "stale" });
  });

  it("records the stale decision so the next tick does not rediscover and re-log it", async () => {
    const late = new Date(Date.parse(DUE_AT) + (CATCH_UP_MINUTES + 15) * 60_000);
    const { fetchImpl } = stubPush();
    await sweep({ now: late, fetchImpl });

    const { lines, logger } = capturingLogger();
    const second = await sweep({ now: new Date(late.getTime() + 300_000), fetchImpl, logger });

    expect(second.remindersDue).toBe(0);
    expect(lines.filter((l) => l.line.includes("notification_dropped_stale"))).toEqual([]);
  });

  it("deletes a subscription the push service reports gone, rather than retrying it forever", async () => {
    // iOS drops a Web Push subscription when the PWA is removed or goes
    // unused. Without this, dead endpoints accumulate for the life of the
    // account and earn rate limits that hurt the live ones.
    const { fetchImpl } = stubPush({ [AVA_PHONE]: 410 });
    const stats = await sweep({ now: TICK, fetchImpl });

    expect(stats.pushesPruned).toBe(1);
    const { results } = await env.DB.prepare("SELECT id FROM push_subscription").all();
    expect(results).toEqual([]);
    const log = await logRows();
    expect(log.results[0]).toMatchObject({ sent_at: null, outcome: "gone" });
  });

  it("keeps a subscription a push service merely failed on, and counts the failure", async () => {
    const { fetchImpl } = stubPush({ [AVA_PHONE]: 503 });
    const stats = await sweep({ now: TICK, fetchImpl });

    expect(stats.pushesPruned).toBe(0);
    expect(stats.pushesFailed).toBe(1);
    const row = await env.DB.prepare(
      "SELECT failure_count FROM push_subscription WHERE endpoint = ?",
    )
      .bind(AVA_PHONE)
      .first<{ failure_count: number }>();
    expect(row?.failure_count).toBe(1);
  });

  it("finishes the sweep for everyone else when one account's send blows up", async () => {
    // Bo is on the same flight and has their own device. Ava's push service
    // throws outright; Bo's reminder must still go out.
    await env.DB.prepare(
      "INSERT INTO booking_person (booking_id,person_id) VALUES ('b1','p-bo')",
    ).run();
    await addSubscription("s-bo-phone", "u-bo", BO_PHONE);
    const { fetchImpl, posted } = stubPush({
      [AVA_PHONE]: () => {
        throw new Error("connection reset");
      },
    });

    const stats = await sweep({ now: TICK, fetchImpl });

    expect(posted.sort()).toEqual([AVA_PHONE, BO_PHONE].sort());
    expect(stats.remindersSent).toBe(1);
    expect(stats.remindersFailed).toBe(1);
    const { results } = await logRows();
    expect(results.map((r) => [r.user_id, r.outcome])).toEqual([
      ["u-ava", "retryable"],
      ["u-bo", "sent"],
    ]);
  });

  it("closes the claim as failed when building or sending a reminder throws, instead of leaving it open", async () => {
    // Every formatter on this path degrades rather than throws, so this is
    // the backstop for an unexpected bug: the claim is already taken, so the
    // ledger must still say what happened rather than sit open forever.
    const spy = vi.spyOn(reminders, "reminderPayload").mockImplementation(() => {
      throw new Error("boom");
    });
    try {
      const { fetchImpl, posted } = stubPush();
      const stats = await sweep({ now: TICK, fetchImpl });

      expect(posted).toEqual([]);
      expect(stats.remindersSent).toBe(0);
      expect(stats.remindersFailed).toBe(1);
      expect(stats.errors).toBe(1);
      const { results } = await logRows();
      expect(results).toEqual([
        expect.objectContaining({
          user_id: "u-ava",
          kind: "reminder",
          sent_at: null,
          outcome: "error",
        }),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("closes the claim with a reason when an account has no device registered at all", async () => {
    await env.DB.exec("DELETE FROM push_subscription");
    const { fetchImpl, posted } = stubPush();
    const stats = await sweep({ now: TICK, fetchImpl });

    expect(posted).toEqual([]);
    expect(stats.remindersFailed).toBe(1);
    const { results } = await logRows();
    expect(results[0]).toMatchObject({ outcome: "no-subscriptions" });
  });

  it("never notifies an account about a trip in a household it no longer belongs to", async () => {
    // Zed is still on the booking_person row for their own flight, and still
    // has a device. Revoking the membership must stop the notification: the
    // criterion is about the moment of SENDING, not the moment the row was
    // written.
    await env.DB.prepare(
      "INSERT INTO booking_person (booking_id,person_id) VALUES ('b-zed','p-zed')",
    ).run();
    await addSubscription("s-zed-phone", "u-zed", ZED_PHONE);
    const withAccess = stubPush();
    expect((await sweep({ now: TICK, fetchImpl: withAccess.fetchImpl })).remindersDue).toBe(2);

    await env.DB.exec("DELETE FROM notification_log");
    await env.DB.exec("DELETE FROM household_member WHERE user_id = 'u-zed'");
    const revoked = stubPush();
    const stats = await sweep({ now: TICK, fetchImpl: revoked.fetchImpl });

    expect(stats.remindersDue).toBe(1);
    expect(revoked.posted).toEqual([AVA_PHONE]);
  });

  it("never notifies a housemate who is not travelling and never asked to be", async () => {
    await addSubscription("s-bo-phone", "u-bo", BO_PHONE);
    const { fetchImpl, posted } = stubPush();
    await sweep({ now: TICK, fetchImpl });
    expect(posted).toEqual([AVA_PHONE]);
  });

  it("does nothing at all — not even take a claim — when VAPID is not configured", async () => {
    // A claim is permanent. Taking one the Worker cannot honour would mean
    // those reminders never re-arm once the secret is finally set.
    const { lines, logger } = capturingLogger();
    const stats = await runNotificationSweep({ DB: env.DB }, { now: TICK, logger });

    expect(stats.skipped).toBe(true);
    expect(stats.remindersDue).toBe(0);
    expect((await logRows()).results).toEqual([]);
    expect(lines.some((l) => l.line.includes("notification_sweep_unconfigured"))).toBe(true);
  });
});

describe("runNotificationSweep — the digest", () => {
  /** 07:00 in Tokyo on 8 October. */
  const DIGEST_AT = new Date("2026-10-07T22:00:00Z");

  beforeEach(async () => {
    await enableDigest("u-ava", "07:00");
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
  });

  it("sends one digest for the local day and claims it under that date", async () => {
    const { fetchImpl, posted } = stubPush();
    const stats = await sweep({ now: new Date(DIGEST_AT.getTime() + 60_000), fetchImpl });

    expect(stats.digestsSent).toBe(1);
    expect(posted).toEqual([AVA_PHONE]);
    const { results } = await logRows();
    expect(results).toEqual([
      {
        user_id: "u-ava",
        kind: "digest",
        subject_id: "",
        event_instant: "2026-10-08",
        sent_at: expect.any(String),
        outcome: "sent",
      },
    ]);
  });

  it("sends it once, however many ticks fall inside the window", async () => {
    const { fetchImpl, posted } = stubPush();
    await sweep({ now: new Date(DIGEST_AT.getTime() + 60_000), fetchImpl });
    const second = await sweep({ now: new Date(DIGEST_AT.getTime() + 360_000), fetchImpl });

    expect(posted).toHaveLength(1);
    expect(second.digestsDeduped).toBe(1);
  });

  it("stays silent about a day with nothing in it, and records that it did", async () => {
    await env.DB.exec("DELETE FROM booking_person");
    const { fetchImpl, posted } = stubPush();
    const stats = await sweep({ now: new Date(DIGEST_AT.getTime() + 60_000), fetchImpl });

    expect(stats.digestsEmpty).toBe(1);
    expect(posted).toEqual([]);
    const { results } = await logRows();
    expect(results[0]).toMatchObject({ outcome: "empty" });
  });
});

describe("buildDigest — what a day actually contains", () => {
  const dueDigest = (overrides: Partial<Parameters<typeof buildDigest>[1]> = {}) => ({
    userId: "u-ava",
    timezone: "Asia/Tokyo",
    localDate: "2026-10-08",
    sendTime: "07:00",
    sendAt: "2026-10-07T22:00:00.000Z",
    ...overrides,
  });

  beforeEach(async () => {
    await enableDigest("u-ava", "07:00");
  });

  it("lists the day's bookings with each event's own local clock time", async () => {
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
    const digest = await buildDigest(env.DB, dueDigest());

    expect(digest?.todayCount).toBe(1);
    expect(digest?.payload.title).toBe("Today: NRT → BOI");
    expect(digest?.payload.body).toBe("10:00 AM NRT → BOI");
    expect(digest?.payload.path).toBe("/trips/t1#days:2026-10-08");
  });

  it("brings tomorrow's before-dawn departure into tonight's digest as well", async () => {
    // 06:40 on the 9th, Tokyo time. The digest that would otherwise mention it
    // arrives after the traveller needed to be awake. There is no suppression
    // rule anywhere in this feature — this is purely additive.
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
    await insertBooking({
      id: "b-early",
      householdId: "hh-a",
      tripId: "t1",
      title: "Airport transfer",
      startsAt: "2026-10-08T21:40:00Z",
      startsAtTz: "Asia/Tokyo",
      kind: "car",
    });
    await env.DB.prepare(
      "INSERT INTO booking_person (booking_id,person_id) VALUES ('b-early','p-ava')",
    ).run();

    const digest = await buildDigest(env.DB, dueDigest());
    expect(digest?.earlyCount).toBe(1);
    expect(digest?.payload.body).toContain("Tomorrow 6:40 AM Airport transfer");
  });

  it("falls back to the zone of the day's first event once the stored one is stale", async () => {
    // Ava pinned Boise months ago and has been in Tokyo since Tuesday. The
    // stored zone is not wrong so much as out of date, and `timezone_updated_at`
    // is what lets the digest tell the difference.
    await setTimezone("u-ava", "America/Boise", "2026-06-01T00:00:00.000Z");
    const digest = await buildDigest(
      env.DB,
      dueDigest({ timezone: "America/Boise", sendAt: "2026-10-08T13:00:00.000Z" }),
    );

    expect(digest?.timezoneSource).toBe("first-event");
    expect(digest?.timezone).toBe("Asia/Tokyo");
    expect(digest?.localDate).toBe("2026-10-08");
    expect(digest?.todayCount).toBe(1);
  });

  it("keeps a freshly confirmed stored zone even when the trip disagrees", async () => {
    await setTimezone("u-ava", "America/Boise", "2026-10-07T12:00:00.000Z");
    const digest = await buildDigest(
      env.DB,
      dueDigest({ timezone: "America/Boise", sendAt: "2026-10-08T13:00:00.000Z" }),
    );
    expect(digest?.timezoneSource).toBe("stored");
    expect(digest?.timezone).toBe("America/Boise");
  });

  it("counts an open checklist item that is due, and skips one already done", async () => {
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
    const item = env.DB.prepare(
      `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    await item
      .bind(
        "c1",
        "hh-a",
        "t1",
        null,
        "Print boarding passes",
        "2026-10-08",
        null,
        "2026-09-01T00:00:00.000Z",
      )
      .run();
    await item
      .bind(
        "c2",
        "hh-a",
        "t1",
        null,
        "Book the shuttle",
        "2026-10-08",
        "2026-10-01T00:00:00.000Z",
        "2026-09-01T00:00:00.000Z",
      )
      .run();

    const digest = await buildDigest(env.DB, dueDigest());
    expect(digest?.checklistCount).toBe(1);
    expect(digest?.payload.body).toContain("1 task due");
  });

  it("never puts another household's trip in the digest", async () => {
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
    const digest = await buildDigest(env.DB, dueDigest());
    expect(digest?.payload.body).not.toContain("Somebody else's flight");
    expect(digest?.todayCount).toBe(1);
  });

  it("never puts a booking the account explicitly muted in the digest", async () => {
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
    await env.DB.prepare(
      `INSERT INTO notification_subscription (id,user_id,booking_id,trip_id,subscribed,created_at)
       VALUES ('ns1','u-ava','b1',NULL,0,?)`,
    )
      .bind("2026-09-01T00:00:00.000Z")
      .run();

    expect(await buildDigest(env.DB, dueDigest())).toBeNull();
  });
});

describe("runScheduledTasks", () => {
  it("sweeps notifications and purges expired raw email in the same tick", async () => {
    // docs/email-retention.md asked for exactly this once a [triggers] block
    // existed: purging used to ride on ingest, so a household that stopped
    // using Travel HQ stopped being swept.
    await env.DB.exec("DELETE FROM inbound_email");
    await env.DB.prepare(
      `INSERT INTO inbound_email
         (id,household_id,from_address,to_address,subject,message_id,raw,raw_encryption,status,received_at)
       VALUES ('ie1','hh-a','old@example.com','trips@example.foo',NULL,NULL,'Subject: Old','plaintext','received',?)`,
    )
      .bind("2026-01-01T00:00:00.000Z")
      .run();

    const { fetchImpl } = stubPush();
    const result = await runScheduledTasks({ DB: env.DB }, { now: TICK, fetchImpl });

    expect(result.purgedRawEmails).toBe(1);
    // No VAPID in this env, so the sweep declines rather than half-sending.
    expect(result.sweep?.skipped).toBe(true);
  });
});

describe("household role checks and revoked trip guest subscription pruning", () => {
  const GUEST_PHONE = "https://updates.push.services.mozilla.com/wpush/v2/guest-phone";
  const VIEWER_PHONE = "https://updates.push.services.mozilla.com/wpush/v2/viewer-phone";
  const DIGEST_AT = new Date("2026-10-07T22:00:00Z");

  it("stops all reminders, digests, checklist items, and pushes after a trip guest is revoked and prunes their subscriptions", async () => {
    const ring = new Keyring("server-v1", {
      "server-v1": crypto.getRandomValues(new Uint8Array(32)),
    });
    const appEnv = { DB: env.DB } as unknown as AppBindings;
    const ownerIdentity: Identity = {
      userId: "u-ava",
      email: "ava@example.com",
      householdId: "hh-a",
      role: "owner",
    };
    const appAs = (identity: Identity) => createApp({ verify: async () => identity, ring });
    const ownerApp = appAs(ownerIdentity);

    const jsonReq = (
      app: ReturnType<typeof createApp>,
      path: string,
      method: "POST" | "PUT",
      body: unknown,
    ) =>
      app.request(
        path,
        {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        appEnv,
      );

    // Create a second trip in the same household that the guest will remain invited to.
    await env.DB.prepare(
      "INSERT INTO trip (id,household_id,title,created_at) VALUES ('t-other','hh-a','Kyoto','2026-09-01T00:00:00.000Z')",
    ).run();
    await insertBooking({
      id: "b-other",
      householdId: "hh-a",
      tripId: "t-other",
      title: "KIX → BOI",
      startsAt: DEPARTURE,
      startsAtTz: "Asia/Tokyo",
    });

    // 1. Invite guest to t1 (to be revoked) and t-other (to remain active).
    const inviteRes = await jsonReq(ownerApp, "/api/trips/t1/members", "POST", {
      email: "guest@example.com",
      role: "viewer",
    });
    expect(inviteRes.status).toBe(201);
    const guest = (await inviteRes.json()) as TripMember;

    const otherInviteRes = await jsonReq(ownerApp, "/api/trips/t-other/members", "POST", {
      email: "guest@example.com",
      role: "viewer",
    });
    expect(otherInviteRes.status).toBe(201);

    const guestIdentity: Identity = {
      userId: guest.userId,
      email: guest.email,
      householdId: "hh-a",
      role: "viewer",
    };
    const guestApp = appAs(guestIdentity);

    // 2. Guest subscribes to t1 (trip + booking), t-other (trip), registers push endpoint, and enables digest.
    expect(
      (await jsonReq(guestApp, "/api/trips/t1/notification", "PUT", { subscribed: true })).status,
    ).toBe(204);
    expect(
      (await jsonReq(guestApp, "/api/bookings/b1/notification", "PUT", { subscribed: true }))
        .status,
    ).toBe(200);
    expect(
      (await jsonReq(guestApp, "/api/trips/t-other/notification", "PUT", { subscribed: true }))
        .status,
    ).toBe(204);

    const keys = await subscriptionKeys();
    const pushRes = await jsonReq(guestApp, "/api/notifications/subscriptions", "POST", {
      endpoint: GUEST_PHONE,
      keys,
    });
    expect(pushRes.status).toBe(201);

    await enableDigest(guest.userId, "07:00");
    await setTimezone(guest.userId, "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    // 3. Owner revokes guest from t1.
    const revokeRes = await ownerApp.request(
      `/api/trips/t1/members/${guest.userId}`,
      { method: "DELETE" },
      appEnv,
    );
    expect(revokeRes.status).toBe(204);

    // 4. Confirm GET /api/trips/t1 as guest returns 404, while t-other remains accessible.
    expect((await guestApp.request("/api/trips/t1", undefined, appEnv)).status).toBe(404);
    expect((await guestApp.request("/api/trips/t-other", undefined, appEnv)).status).toBe(200);

    // Confirm t1 + b1 notification_subscription rows were pruned while t-other subscription survived.
    const remainingSubs = await env.DB.prepare(
      "SELECT trip_id, booking_id FROM notification_subscription WHERE user_id = ? ORDER BY trip_id, booking_id",
    )
      .bind(guest.userId)
      .all<{ trip_id: string | null; booking_id: string | null }>();
    expect(remainingSubs.results).toEqual([{ trip_id: "t-other", booking_id: null }]);

    // Confirm household_member row was preserved for the remaining shared trip.
    const hhMember = await env.DB.prepare(
      "SELECT role FROM household_member WHERE household_id = 'hh-a' AND user_id = ?",
    )
      .bind(guest.userId)
      .first<{ role: string }>();
    expect(hhMember).toEqual({ role: "viewer" });

    // 5. Owner adds a new booking and checklist item on the revoked trip t1.
    await insertBooking({
      id: "b-revoked",
      householdId: "hh-a",
      tripId: "t1",
      title: "INERT_REVOKED_FLIGHT",
      startsAt: DEPARTURE,
      startsAtTz: "Asia/Tokyo",
    });
    await env.DB.prepare(
      `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
       VALUES ('c-revoked','hh-a','t1',NULL,'INERT_REVOKED_CHECKLIST_ITEM','2026-10-08',NULL,'2026-09-01T00:00:00.000Z')`,
    ).run();

    // 6. Run findDueReminders, findEntries, findChecklistItems, buildDigest, and runNotificationSweep.
    const from = new Date(TICK.getTime() - 5 * 60_000);
    const to = TICK;
    const digestFrom = new Date(DIGEST_AT.getTime() - 24 * 60 * 60_000);
    const digestTo = new Date(DIGEST_AT.getTime() + 48 * 60 * 60_000);

    const dueReminders = await NotificationRepo.findDueReminders(env.DB, from, to);
    const guestRevokedReminders = dueReminders.filter(
      (r) => r.userId === guest.userId && r.tripId === "t1",
    );
    const guestActiveReminders = dueReminders.filter(
      (r) => r.userId === guest.userId && r.tripId === "t-other",
    );
    expect(guestRevokedReminders).toHaveLength(0);
    expect(guestActiveReminders.map((r) => r.bookingId)).toEqual(["b-other"]);

    const digestEntries = await NotificationDigestRepo.findEntries(
      env.DB,
      guest.userId,
      digestFrom,
      digestTo,
    );
    expect(digestEntries.filter((e) => e.tripId === "t1")).toHaveLength(0);
    expect(digestEntries.map((e) => e.bookingId)).toEqual(["b-other"]);

    const checklistItems = await NotificationDigestRepo.findChecklistItems(
      env.DB,
      guest.userId,
      ["t1"],
      "2026-10-08",
    );
    expect(checklistItems).toHaveLength(0);

    const digest = await buildDigest(env.DB, {
      userId: guest.userId,
      timezone: "Asia/Tokyo",
      localDate: "2026-10-08",
      sendTime: "07:00",
      sendAt: DIGEST_AT.toISOString(),
    });
    expect(digest?.payload.body).not.toContain("INERT_REVOKED_FLIGHT");
    expect(digest?.payload.body).not.toContain("INERT_REVOKED_CHECKLIST_ITEM");
    expect(digest?.payload.body).toContain("KIX → BOI");

    // Remove the other trip membership too so we also verify zero pushes to GUEST_PHONE at all.
    expect(
      (
        await ownerApp.request(
          `/api/trips/t-other/members/${guest.userId}`,
          { method: "DELETE" },
          appEnv,
        )
      ).status,
    ).toBe(204);

    const { fetchImpl, posted } = stubPush();
    await sweep({ now: TICK, fetchImpl });
    expect(posted).not.toContain(GUEST_PHONE);
    expect(posted).toContain(AVA_PHONE);
  });

  it("blocks household viewer accounts from unshared trips while allowing active trip guests and household admins", async () => {
    const created = "2026-09-01T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO user (id,email,created_at) VALUES ('u-viewer','viewer@example.com',?)",
    )
      .bind(created)
      .run();
    await env.DB.prepare(
      "INSERT INTO household_member (household_id,user_id,role) VALUES ('hh-a','u-viewer','viewer')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO person (id,household_id,display_name,user_id,created_at) VALUES ('p-viewer','hh-a','Viewer','u-viewer',?)",
    )
      .bind(created)
      .run();
    // Even with stale/implicit links (booking_person and notification_subscription) on unshared trip t1,
    // a household viewer with no trip_member row must receive nothing.
    await env.DB.prepare(
      "INSERT INTO booking_person (booking_id,person_id) VALUES ('b1','p-viewer')",
    ).run();
    await env.DB.prepare(
      `INSERT INTO notification_subscription (id,user_id,booking_id,trip_id,subscribed,created_at)
       VALUES ('ns-viewer-t1','u-viewer',NULL,'t1',1,?)`,
    )
      .bind(created)
      .run();
    await env.DB.prepare(
      `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
       VALUES ('c-unshared','hh-a','t1',NULL,'Unshared task','2026-10-08',NULL,?)`,
    )
      .bind(created)
      .run();
    await addSubscription("s-viewer-phone", "u-viewer", VIEWER_PHONE);
    await enableDigest("u-viewer", "07:00");
    await setTimezone("u-viewer", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    // Household admin (Bo) on b1 should continue receiving reminders and digests normally.
    await env.DB.prepare(
      "INSERT INTO booking_person (booking_id,person_id) VALUES ('b1','p-bo')",
    ).run();
    await addSubscription("s-bo-phone", "u-bo", BO_PHONE);
    await enableDigest("u-bo", "07:00");
    await setTimezone("u-bo", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    const from = new Date(TICK.getTime() - 5 * 60_000);
    const to = TICK;
    const digestFrom = new Date(DIGEST_AT.getTime() - 24 * 60 * 60_000);
    const digestTo = new Date(DIGEST_AT.getTime() + 48 * 60 * 60_000);

    const due = await NotificationRepo.findDueReminders(env.DB, from, to);
    expect(due.map((r) => r.userId).sort()).toEqual(["u-ava", "u-bo"]);

    expect(
      await NotificationDigestRepo.findEntries(env.DB, "u-viewer", digestFrom, digestTo),
    ).toHaveLength(0);
    expect(
      await NotificationDigestRepo.findChecklistItems(env.DB, "u-viewer", ["t1"], "2026-10-08"),
    ).toHaveLength(0);
    expect(
      await buildDigest(env.DB, {
        userId: "u-viewer",
        timezone: "Asia/Tokyo",
        localDate: "2026-10-08",
        sendTime: "07:00",
        sendAt: DIGEST_AT.toISOString(),
      }),
    ).toBeNull();

    // Admin still gets digest entries and checklist items.
    expect(
      await NotificationDigestRepo.findEntries(env.DB, "u-bo", digestFrom, digestTo),
    ).toHaveLength(1);
    expect(
      await NotificationDigestRepo.findChecklistItems(env.DB, "u-bo", ["t1"], "2026-10-08"),
    ).toHaveLength(1);

    const { fetchImpl, posted } = stubPush();
    await sweep({ now: TICK, fetchImpl });
    expect(posted.sort()).toEqual([AVA_PHONE, BO_PHONE].sort());
    expect(posted).not.toContain(VIEWER_PHONE);
  });

  it("scopes trip_member checklist digest items to the trip-owning household", async () => {
    const created = "2026-09-01T00:00:00.000Z";
    const ring = new Keyring("server-v1", {
      "server-v1": crypto.getRandomValues(new Uint8Array(32)),
    });
    const appEnv = { DB: env.DB } as unknown as AppBindings;
    const appAs = (identity: Identity) => createApp({ verify: async () => identity, ring });

    // Seed trip_member viewer u-guest on Household A's trip t1, linked to a Household A person.
    await env.DB.prepare(
      "INSERT INTO user (id,email,created_at) VALUES ('u-guest','guest-scope@example.com',?)",
    )
      .bind(created)
      .run();
    await env.DB.prepare(
      "INSERT INTO household_member (household_id,user_id,role) VALUES ('hh-a','u-guest','viewer')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO person (id,household_id,display_name,user_id,created_at) VALUES ('p-guest','hh-a','Guest','u-guest',?)",
    )
      .bind(created)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,invited_by_user_id,created_at) VALUES ('t1','u-guest','viewer','u-ava',?)",
    )
      .bind(created)
      .run();
    await env.DB.prepare(
      `INSERT INTO notification_subscription (id,user_id,booking_id,trip_id,subscribed,created_at)
       VALUES ('ns-guest-t1','u-guest',NULL,'t1',1,?)`,
    )
      .bind(created)
      .run();
    await enableDigest("u-guest", "07:00");
    await setTimezone("u-guest", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    // Seed collaborating Household B as a contributor on t1.
    await env.DB.prepare(
      `INSERT INTO trip_collaborator_household (trip_id,household_id,role,invited_by_user_id,created_at)
       VALUES ('t1','hh-b','contributor','u-ava',?)`,
    )
      .bind(created)
      .run();

    // Collaborating Household B creates a private unassigned due checklist item on t1 via POST /api/checklist.
    const collabOwnerApp = appAs({
      userId: "u-zed",
      email: "zed@example.com",
      householdId: "hh-b",
      role: "owner",
    });
    const collabRes = await collabOwnerApp.request(
      "/api/checklist",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tripId: "t1",
          label: "MARKER-PRIVATE-HH-B",
          dueOn: "2026-10-08",
        }),
      },
      appEnv,
    );
    expect(collabRes.status).toBe(201);

    // u-guest must not see Household B's private checklist item in findChecklistItems or buildDigest.
    const itemsBeforeOwnerTask = await NotificationDigestRepo.findChecklistItems(
      env.DB,
      "u-guest",
      ["t1"],
      "2026-10-08",
    );
    expect(itemsBeforeOwnerTask).toEqual([]);

    const digestBeforeOwnerTask = await buildDigest(env.DB, {
      userId: "u-guest",
      timezone: "Asia/Tokyo",
      localDate: "2026-10-08",
      sendTime: "07:00",
      sendAt: DIGEST_AT.toISOString(),
    });
    expect(digestBeforeOwnerTask).not.toBeNull();
    expect(digestBeforeOwnerTask?.checklistCount).toBe(0);
    expect(digestBeforeOwnerTask?.payload.body).not.toContain("task due");

    // Collaborating household owner (u-zed) still matches their own household's item via the household_member branch.
    const collabOwnerItems = await NotificationDigestRepo.findChecklistItems(
      env.DB,
      "u-zed",
      ["t1"],
      "2026-10-08",
    );
    expect(collabOwnerItems.map((item) => item.label)).toEqual(["MARKER-PRIVATE-HH-B"]);

    // Household A adds an unassigned due item and an item assigned to u-guest's person_id on t1.
    await env.DB.prepare(
      `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
       VALUES ('c-hh-a-unassigned','hh-a','t1',NULL,'Household A family task','2026-10-08',NULL,?)`,
    )
      .bind(created)
      .run();
    await env.DB.prepare(
      `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
       VALUES ('c-hh-a-guest','hh-a','t1','p-guest','Guest assigned task','2026-10-08',NULL,?)`,
    )
      .bind(created)
      .run();

    // u-guest sees both Household A items and still never Household B's private item.
    const itemsAfterOwnerTask = await NotificationDigestRepo.findChecklistItems(
      env.DB,
      "u-guest",
      ["t1"],
      "2026-10-08",
    );
    expect(itemsAfterOwnerTask.map((item) => item.label)).toEqual([
      "Guest assigned task",
      "Household A family task",
    ]);

    const digestAfterOwnerTask = await buildDigest(env.DB, {
      userId: "u-guest",
      timezone: "Asia/Tokyo",
      localDate: "2026-10-08",
      sendTime: "07:00",
      sendAt: DIGEST_AT.toISOString(),
    });
    expect(digestAfterOwnerTask?.checklistCount).toBe(2);
    expect(digestAfterOwnerTask?.payload.body).toContain("2 tasks due");
  });
});

describe("batched sweep D1 efficiency and in-memory subscription cache", () => {
  function countPrepareCalls(db: D1Database) {
    const queries: string[] = [];
    const wrapped = {
      prepare(sql: string) {
        queries.push(sql);
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
      exec: db.exec.bind(db),
      dump: db.dump.bind(db),
      withSession: db.withSession?.bind(db),
    } as unknown as D1Database;
    return { db: wrapped, queries };
  }

  it("drops a 50-digest, 2-device sweep from 402 D1 prepare calls to 15 or fewer", async () => {
    const DIGEST_AT = new Date("2026-10-07T22:00:00Z");
    const created = "2026-09-01T00:00:00.000Z";
    const keys = await subscriptionKeys();

    // Seed 50 independent users, each with their own trip, booking, checklist
    // item, morning digest due in the window, and 2 push devices (100 devices).
    const setupStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 50; i++) {
      const uid = `u-bench-${i}`;
      const hid = `hh-bench-${i}`;
      const tid = `t-bench-${i}`;
      const pid = `p-bench-${i}`;
      const bid = `b-bench-${i}`;
      const cid = `c-bench-${i}`;
      setupStmts.push(
        env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)").bind(
          hid,
          `HH ${i}`,
          created,
        ),
        env.DB.prepare(
          "INSERT INTO user (id,email,timezone,timezone_source,timezone_updated_at,created_at) VALUES (?,?,?,?,?,?)",
        ).bind(
          uid,
          `bench-${i}@example.com`,
          "Asia/Tokyo",
          "manual",
          "2026-10-06T00:00:00.000Z",
          created,
        ),
        env.DB.prepare(
          "INSERT INTO household_member (household_id,user_id,role) VALUES (?,?,?)",
        ).bind(hid, uid, "owner"),
        env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)").bind(
          tid,
          hid,
          `Trip ${i}`,
          created,
        ),
        env.DB.prepare(
          "INSERT INTO person (id,household_id,display_name,user_id,created_at) VALUES (?,?,?,?,?)",
        ).bind(pid, hid, `Traveller ${i}`, uid, created),
        env.DB.prepare(
          `INSERT INTO booking (id,household_id,trip_id,kind,title,location,starts_at,starts_at_tz,status,created_at)
           VALUES (?,?,?,'flight',?,'Narita',?,'Asia/Tokyo','booked',?)`,
        ).bind(bid, hid, tid, `Flight ${i}`, DEPARTURE, created),
        env.DB.prepare("INSERT INTO booking_person (booking_id,person_id) VALUES (?,?)").bind(
          bid,
          pid,
        ),
        env.DB.prepare(
          `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
           VALUES (?,?,?,NULL,?,'2026-10-08',NULL,?)`,
        ).bind(cid, hid, tid, `Task ${i}`, created),
        env.DB.prepare(
          `INSERT INTO notification_preference
             (user_id,digest_enabled,digest_send_time,reminders_enabled,reminder_lead_minutes,created_at,updated_at)
           VALUES (?,1,'07:00',1,60,?,?)`,
        ).bind(uid, created, created),
        env.DB.prepare(
          `INSERT INTO push_subscription (id,user_id,endpoint,p256dh,auth,created_at,failure_count)
           VALUES (?,?,?,?,?,?,0)`,
        ).bind(
          `s-bench-${i}-a`,
          uid,
          `https://updates.push.services.mozilla.com/wpush/v2/bench-${i}-a`,
          keys.p256dh,
          keys.auth,
          created,
        ),
        env.DB.prepare(
          `INSERT INTO push_subscription (id,user_id,endpoint,p256dh,auth,created_at,failure_count)
           VALUES (?,?,?,?,?,?,0)`,
        ).bind(
          `s-bench-${i}-b`,
          uid,
          `https://updates.push.services.mozilla.com/wpush/v2/bench-${i}-b`,
          keys.p256dh,
          keys.auth,
          created,
        ),
      );
    }
    await env.DB.batch(setupStmts);

    const { db, queries } = countPrepareCalls(env.DB);
    const { fetchImpl, posted } = stubPush();

    const stats = await runNotificationSweep(
      { DB: db },
      { now: new Date(DIGEST_AT.getTime() + 60_000), fetchImpl, vapid },
    );

    expect(stats.digestsDue).toBe(50);
    expect(stats.digestsSent).toBe(50);
    expect(stats.pushesSent).toBe(100);
    expect(stats.errors).toBe(0);
    expect(posted).toHaveLength(100);

    // Baseline per-item waterfall ran 2 + 50 * (6 + 2) = 402 D1 queries.
    // Batched sweep must stay at or below 15 D1 prepare calls.
    expect(queries.length).toBeLessThanOrEqual(15);

    const { results } = await logRows();
    const sentDigests = results.filter((r) => r.kind === "digest" && r.outcome === "sent");
    expect(sentDigests).toHaveLength(50);
  });

  it("prefetches subscriptions once when a user has both a due reminder and a due digest, and skips endpoints pruned by the first push", async () => {
    // 09:00 Asia/Tokyo = 00:00 UTC, matching DUE_AT so both reminder and digest
    // are fresh in the same TICK (00:02 UTC).
    await enableDigest("u-ava", "09:00");
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
    await addSubscription("s-ava-laptop", "u-ava", AVA_LAPTOP);

    const { db, queries } = countPrepareCalls(env.DB);
    const { fetchImpl, posted } = stubPush({
      [AVA_PHONE]: 410,
      [AVA_LAPTOP]: 201,
    });

    const stats = await runNotificationSweep({ DB: db }, { now: TICK, fetchImpl, vapid });

    expect(stats.remindersDue).toBe(1);
    expect(stats.remindersSent).toBe(1);
    expect(stats.digestsDue).toBe(1);
    expect(stats.digestsSent).toBe(1);
    expect(stats.pushesPruned).toBe(1);
    expect(stats.pushesSent).toBe(2);

    // Only one SELECT against push_subscription across the whole sweep.
    const subSelects = queries.filter((sql) => /SELECT[\s\S]*FROM\s+push_subscription/i.test(sql));
    expect(subSelects).toHaveLength(1);

    // Dead phone endpoint was hit once (by reminder) and skipped by digest;
    // live laptop endpoint received both notifications.
    expect(posted.filter((url) => url === AVA_PHONE)).toHaveLength(1);
    expect(posted.filter((url) => url === AVA_LAPTOP)).toHaveLength(2);

    const remaining = await env.DB.prepare("SELECT endpoint FROM push_subscription").all<{
      endpoint: string;
    }>();
    expect(remaining.results).toEqual([{ endpoint: AVA_LAPTOP }]);
  });

  it("skips userContext in buildDigest when timezoneUpdatedAt is supplied, and falls back when omitted", async () => {
    await enableDigest("u-ava", "07:00");
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    const withField = countPrepareCalls(env.DB);
    const digestWithField = await buildDigest(withField.db, {
      userId: "u-ava",
      timezone: "Asia/Tokyo",
      timezoneUpdatedAt: "2026-10-06T00:00:00.000Z",
      localDate: "2026-10-08",
      sendTime: "07:00",
      sendAt: "2026-10-07T22:00:00.000Z",
    });
    expect(digestWithField?.todayCount).toBe(1);
    expect(withField.queries.filter((sql) => /FROM\s+user\b/i.test(sql))).toHaveLength(0);

    const withoutField = countPrepareCalls(env.DB);
    const digestWithoutField = await buildDigest(withoutField.db, {
      userId: "u-ava",
      timezone: "Asia/Tokyo",
      localDate: "2026-10-08",
      sendTime: "07:00",
      sendAt: "2026-10-07T22:00:00.000Z",
    });
    expect(digestWithoutField?.todayCount).toBe(1);
    expect(withoutField.queries.filter((sql) => /FROM\s+user\b/i.test(sql))).toHaveLength(1);
  });

  function wrapDbWithFault(
    db: D1Database,
    opts: {
      failPrepareIf?: (sql: string) => boolean;
      failBatchIf?: (sqls: string[]) => boolean;
    },
  ): D1Database {
    const stmtSql = new WeakMap<object, string>();
    return {
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        const fail = opts.failPrepareIf?.(sql) ?? false;
        const wrapStmt = (target: D1PreparedStatement): D1PreparedStatement => {
          stmtSql.set(target, sql);
          const proxy = new Proxy(target, {
            get(obj, prop, receiver) {
              if (prop === "bind") {
                return (...values: unknown[]) => wrapStmt(obj.bind(...values));
              }
              if (
                fail &&
                (prop === "all" || prop === "first" || prop === "run" || prop === "raw")
              ) {
                return async () => {
                  throw new Error(`Injected D1 read failure for: ${sql.slice(0, 60)}`);
                };
              }
              const value = Reflect.get(obj, prop, receiver);
              return typeof value === "function" ? value.bind(obj) : value;
            },
          });
          stmtSql.set(proxy, sql);
          return proxy;
        };
        return wrapStmt(stmt);
      },
      async batch(stmts: D1PreparedStatement[]) {
        const sqls = stmts.map((s) => stmtSql.get(s) ?? "");
        if (opts.failBatchIf?.(sqls)) {
          throw new Error(`Injected D1 batch failure for: ${sqls[0]?.slice(0, 60) ?? "unknown"}`);
        }
        return db.batch(stmts);
      },
      exec: db.exec.bind(db),
      dump: db.dump.bind(db),
      withSession: db.withSession?.bind(db),
    } as unknown as D1Database;
  }

  it("delivers reminders and leaves digests unclaimed for retry when findEntriesForUsers fails", async () => {
    await enableDigest("u-ava", "09:00");
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    const faultyDb = wrapDbWithFault(env.DB, {
      failPrepareIf: (sql) =>
        !/notification_log/i.test(sql) &&
        /FROM\s+booking\s+b[\s\S]*JOIN\s+user\s+u\s+ON\s+u\.id\s+IN\s*\(\?3/i.test(sql),
    });
    const firstPush = stubPush();
    const first = await runNotificationSweep(
      { DB: faultyDb },
      { now: TICK, fetchImpl: firstPush.fetchImpl, vapid },
    );

    expect(first.remindersSent).toBe(1);
    expect(first.digestsSent).toBe(0);
    expect(first.errors).toBe(1);
    expect(firstPush.posted).toEqual([AVA_PHONE]);

    // Only the reminder was claimed; the digest was NOT claimed and can retry.
    const afterFirst = await logRows();
    expect(afterFirst.results).toEqual([
      expect.objectContaining({ kind: "reminder", outcome: "sent" }),
    ]);

    // Next tick with healthy D1 delivers the digest without re-sending the reminder.
    const secondPush = stubPush();
    const second = await sweep({
      now: new Date(TICK.getTime() + 60_000),
      fetchImpl: secondPush.fetchImpl,
    });
    expect(second.remindersSent).toBe(0);
    expect(second.digestsSent).toBe(1);
    expect(second.errors).toBe(0);
    expect(secondPush.posted).toEqual([AVA_PHONE]);
  });

  it("delivers reminders and leaves affected digests unclaimed for retry when findChecklistItemsForUsers fails", async () => {
    await enableDigest("u-ava", "09:00");
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");
    await env.DB.prepare(
      `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
       VALUES ('c-retry','hh-a','t1',NULL,'Pack passport','2026-10-08',NULL,'2026-09-01T00:00:00.000Z')`,
    ).run();

    const faultyDb = wrapDbWithFault(env.DB, {
      failPrepareIf: (sql) =>
        /FROM\s+checklist_item\s+ci[\s\S]*JOIN\s+user\s+u\s+ON\s+u\.id\s+IN/i.test(sql),
    });
    const firstPush = stubPush();
    const first = await runNotificationSweep(
      { DB: faultyDb },
      { now: TICK, fetchImpl: firstPush.fetchImpl, vapid },
    );

    expect(first.remindersSent).toBe(1);
    expect(first.digestsSent).toBe(0);
    expect(first.errors).toBe(1);
    expect(firstPush.posted).toEqual([AVA_PHONE]);

    const afterFirst = await logRows();
    expect(afterFirst.results).toEqual([
      expect.objectContaining({ kind: "reminder", outcome: "sent" }),
    ]);

    const secondPush = stubPush();
    const second = await sweep({
      now: new Date(TICK.getTime() + 60_000),
      fetchImpl: secondPush.fetchImpl,
    });
    expect(second.remindersSent).toBe(0);
    expect(second.digestsSent).toBe(1);
    expect(second.errors).toBe(0);
    expect(secondPush.posted).toEqual([AVA_PHONE]);
  });

  it("leaves reminders and digests unclaimed for retry when listPushSubscriptionsForUsers fails", async () => {
    await enableDigest("u-ava", "09:00");
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    const faultyDb = wrapDbWithFault(env.DB, {
      failPrepareIf: (sql) => /SELECT[\s\S]*FROM\s+push_subscription/i.test(sql),
    });
    const firstPush = stubPush();
    const first = await runNotificationSweep(
      { DB: faultyDb },
      { now: TICK, fetchImpl: firstPush.fetchImpl, vapid },
    );

    expect(first.remindersSent).toBe(0);
    expect(first.digestsSent).toBe(0);
    expect(first.errors).toBe(1);
    expect(firstPush.posted).toEqual([]);
    expect((await logRows()).results).toEqual([]);

    const secondPush = stubPush();
    const second = await sweep({
      now: new Date(TICK.getTime() + 60_000),
      fetchImpl: secondPush.fetchImpl,
    });
    expect(second.remindersSent).toBe(1);
    expect(second.digestsSent).toBe(1);
    expect(second.errors).toBe(0);
    expect(secondPush.posted).toEqual([AVA_PHONE, AVA_PHONE]);
  });

  it("flushes claim closures even when recordPushOutcomesBatch fails, and prunes endpoints even when closeClaimsBatch fails", async () => {
    // 1. recordPushOutcomesBatch fails; closeClaimsBatch must still succeed via Promise.allSettled.
    const failPushOutcomesDb = wrapDbWithFault(env.DB, {
      failBatchIf: (sqls) => sqls.some((sql) => /push_subscription/i.test(sql)),
    });
    const firstPush = stubPush();
    const first = await runNotificationSweep(
      { DB: failPushOutcomesDb },
      { now: TICK, fetchImpl: firstPush.fetchImpl, vapid },
    );

    expect(first.remindersSent).toBe(1);
    expect(first.errors).toBe(1);
    expect((await logRows()).results).toEqual([
      expect.objectContaining({ kind: "reminder", outcome: "sent", sent_at: expect.any(String) }),
    ]);

    // 2. closeClaimsBatch fails; recordPushOutcomesBatch must still prune the 410 endpoint.
    await env.DB.exec("DELETE FROM notification_log");
    const failCloseClaimsDb = wrapDbWithFault(env.DB, {
      failBatchIf: (sqls) => sqls.some((sql) => /UPDATE\s+notification_log/i.test(sql)),
    });
    const secondPush = stubPush({ [AVA_PHONE]: 410 });
    const second = await runNotificationSweep(
      { DB: failCloseClaimsDb },
      { now: TICK, fetchImpl: secondPush.fetchImpl, vapid },
    );

    expect(second.pushesPruned).toBe(1);
    expect(second.errors).toBe(1);
    const remainingSubs = await env.DB.prepare("SELECT id FROM push_subscription").all();
    expect(remainingSubs.results).toEqual([]);
  });

  it("scopes trip_member checklist items to the trip-owning household in findChecklistItemsForUsers across mixed-access users in one chunk", async () => {
    const created = "2026-09-01T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO user (id,email,created_at) VALUES ('u-guest','guest-chunk@example.com',?)",
    )
      .bind(created)
      .run();
    // Both u-zed (owner of hh-b) and u-guest (no household owner/admin role) are trip_members on t1 (owned by hh-a).
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id,user_id,role,created_at) VALUES ('t1','u-zed','viewer',?), ('t1','u-guest','viewer',?)",
    )
      .bind(created, created)
      .run();
    // One checklist item owned by trip's household hh-a, and one owned by hh-b on the same trip_id t1.
    await env.DB.prepare(
      `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
       VALUES ('ci-owner','hh-a','t1',NULL,'Owner household task','2026-10-08',NULL,?),
              ('ci-other-hh','hh-b','t1',NULL,'Other household private task','2026-10-08',NULL,?)`,
    )
      .bind(created, created)
      .run();

    const byUser = await NotificationDigestRepo.findChecklistItemsForUsers(env.DB, [
      { userId: "u-ava", tripIds: ["t1"], dueOnOrBefore: "2026-10-08" },
      { userId: "u-zed", tripIds: ["t1"], dueOnOrBefore: "2026-10-08" },
      { userId: "u-guest", tripIds: ["t1"], dueOnOrBefore: "2026-10-08" },
    ]);

    expect((byUser.get("u-ava") ?? []).map((item) => item.id)).toEqual(["ci-owner"]);
    expect((byUser.get("u-zed") ?? []).map((item) => item.id).sort()).toEqual([
      "ci-other-hh",
      "ci-owner",
    ]);
    expect((byUser.get("u-guest") ?? []).map((item) => item.id)).toEqual(["ci-owner"]);
  });

  it("handles a sweep with more than 90 users across multi-chunk bulk reads and writes", async () => {
    const DIGEST_AT = new Date("2026-10-07T22:00:00Z");
    const created = "2026-09-01T00:00:00.000Z";
    const keys = await subscriptionKeys();
    const userCount = 95;

    // Seed 95 independent users (> 90 chunk limit) so listPushSubscriptionsForUsers,
    // findEntriesForUsers, findChecklistItemsForUsers, claimBatch, closeClaimsBatch,
    // and recordPushOutcomesBatch all execute across multiple chunks.
    const setupStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < userCount; i++) {
      const uid = `u-chunk-${i}`;
      const hid = `hh-chunk-${i}`;
      const tid = `t-chunk-${i}`;
      const pid = `p-chunk-${i}`;
      const bid = `b-chunk-${i}`;
      const cid = `c-chunk-${i}`;
      setupStmts.push(
        env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)").bind(
          hid,
          `HH Chunk ${i}`,
          created,
        ),
        env.DB.prepare(
          "INSERT INTO user (id,email,timezone,timezone_source,timezone_updated_at,created_at) VALUES (?,?,?,?,?,?)",
        ).bind(
          uid,
          `chunk-${i}@example.com`,
          "Asia/Tokyo",
          "manual",
          "2026-10-06T00:00:00.000Z",
          created,
        ),
        env.DB.prepare(
          "INSERT INTO household_member (household_id,user_id,role) VALUES (?,?,?)",
        ).bind(hid, uid, "owner"),
        env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)").bind(
          tid,
          hid,
          `Trip Chunk ${i}`,
          created,
        ),
        env.DB.prepare(
          "INSERT INTO person (id,household_id,display_name,user_id,created_at) VALUES (?,?,?,?,?)",
        ).bind(pid, hid, `Traveller Chunk ${i}`, uid, created),
        env.DB.prepare(
          `INSERT INTO booking (id,household_id,trip_id,kind,title,location,starts_at,starts_at_tz,status,created_at)
           VALUES (?,?,?,'flight',?,'Narita',?,'Asia/Tokyo','booked',?)`,
        ).bind(bid, hid, tid, `Flight Chunk ${i}`, DEPARTURE, created),
        env.DB.prepare("INSERT INTO booking_person (booking_id,person_id) VALUES (?,?)").bind(
          bid,
          pid,
        ),
        env.DB.prepare(
          `INSERT INTO checklist_item (id,household_id,trip_id,person_id,label,due_on,done_at,created_at)
           VALUES (?,?,?,NULL,?,'2026-10-08',NULL,?)`,
        ).bind(cid, hid, tid, `Task Chunk ${i}`, created),
        env.DB.prepare(
          `INSERT INTO notification_preference
             (user_id,digest_enabled,digest_send_time,reminders_enabled,reminder_lead_minutes,created_at,updated_at)
           VALUES (?,1,'07:00',1,60,?,?)`,
        ).bind(uid, created, created),
        env.DB.prepare(
          `INSERT INTO push_subscription (id,user_id,endpoint,p256dh,auth,created_at,failure_count)
           VALUES (?,?,?,?,?,?,0)`,
        ).bind(
          `s-chunk-${i}`,
          uid,
          `https://updates.push.services.mozilla.com/wpush/v2/chunk-${i}`,
          keys.p256dh,
          keys.auth,
          created,
        ),
      );
    }
    await env.DB.batch(setupStmts);

    const { fetchImpl, posted } = stubPush();
    const stats = await runNotificationSweep(
      { DB: env.DB },
      { now: new Date(DIGEST_AT.getTime() + 60_000), fetchImpl, vapid },
    );

    expect(stats.digestsDue).toBe(userCount);
    expect(stats.digestsSent).toBe(userCount);
    expect(stats.pushesSent).toBe(userCount);
    expect(stats.errors).toBe(0);
    expect(posted).toHaveLength(userCount);

    const { results } = await logRows();
    const sentDigests = results.filter((r) => r.kind === "digest" && r.outcome === "sent");
    expect(sentDigests).toHaveLength(userCount);
  });

  it("propagates claimBatch failure without sending any push notifications", async () => {
    await enableDigest("u-ava", "09:00");
    await setTimezone("u-ava", "Asia/Tokyo", "2026-10-06T00:00:00.000Z");

    const faultyDb = wrapDbWithFault(env.DB, {
      failBatchIf: (sqls) => sqls.some((sql) => /INSERT INTO notification_log/i.test(sql)),
    });
    const { fetchImpl, posted } = stubPush();

    await expect(
      runNotificationSweep({ DB: faultyDb }, { now: TICK, fetchImpl, vapid }),
    ).rejects.toThrow(/Injected D1 batch failure/);

    // Property 2: no push is ever sent when claiming fails.
    expect(posted).toEqual([]);
    expect((await logRows()).results).toEqual([]);
  });
});
