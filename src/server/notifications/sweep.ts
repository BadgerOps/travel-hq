/**
 * The scheduled sweep: find what is due, claim it, send it, record what
 * happened. Issue #61.
 *
 * ── THE FOUR PROPERTIES THIS FILE EXISTS TO HOLD ──────────────────────────
 *
 * 1. IT QUERIES A RANGE, NEVER AN INSTANT. See window.ts. A five-minute cron
 *    asking for what is due "now" finds nothing, forever, silently.
 *
 * 2. IT CLAIMS BEFORE IT SENDS. `NotificationRepo.claim` inserts the ledger
 *    row first and lets the unique index arbitrate; only the winner sends.
 *    Recording the send afterwards instead would leave the window in which a
 *    retry, an overlapping tick or a redeploy mid-flight sends "your flight
 *    leaves in an hour" twice at 4am. Which is also why the deliberately
 *    OVERLAPPING window in window.ts is safe: a duplicate claim is a no-op.
 *
 * 3. IT IS FAIL-SOFT PER ITEM. Every unit of work below is wrapped so that a
 *    throw is logged and the loop continues. One household's corrupt row, one
 *    push service having a bad afternoon, one unparseable timezone — none of
 *    them may cost everybody else their reminders. `sendPush` already returns
 *    instead of throwing; the try/catch is for everything around it.
 *
 * 4. IT PRUNES DEAD ENDPOINTS. A `gone` result (404/410) deletes the
 *    subscription row. This is garbage collection with teeth, not hygiene:
 *    iOS drops a Web Push subscription when the PWA is removed from the home
 *    screen or simply goes unused, and a household that reinstalls twice a
 *    year accumulates dead endpoints forever — earning rate limits that hurt
 *    the live ones.
 *
 * ── WHAT IT DOES *NOT* DO ─────────────────────────────────────────────────
 * There is no quiet-hours rule and no suppression window anywhere in this
 * file. A 05:00 reminder before an 06:00 flight is the most valuable
 * notification the product can send. See the top of digest.ts.
 */

import { NotificationRepo } from "../repos/notification.js";
import type {
  DueDigest,
  DueReminder,
  NotificationClaim,
  NotificationClaimUpdate,
  PushOutcomeUpdate,
  PushSubscriptionRecord,
} from "../repos/notification.js";
import { NotificationDigestRepo } from "../repos/notification-digest.js";
import type { ChecklistItemsQuery } from "../repos/notification-digest.js";
import { log } from "../logging.js";
import type { Logger } from "../logging.js";
import { sendPush } from "../push/index.js";
import type { NotificationPayload, VapidConfig } from "../push/index.js";
import { DEFAULT_CONCURRENCY, mapWithConcurrency } from "./concurrency.js";
import {
  chooseDigestTimezone,
  composeDigest,
  digestLocalDate,
  firstEventTimezone,
  splitDigestEntries,
} from "./digest.js";
import type { ComposedDigest, DigestChecklistItem, DigestEntry } from "./digest.js";
import { eventLocalDate } from "./format.js";
import { reminderPayload } from "./reminders.js";
import { isStale, sweepWindow } from "./window.js";
import type { SweepWindow } from "./window.js";

/**
 * The bindings the sweep needs. Everything optional is optional because the
 * Worker must still boot, serve and ingest mail when push is not configured —
 * see `resolveVapid`.
 */
export type SweepEnv = {
  DB: D1Database;
  VAPID_PUBLIC_KEY?: string;
  /** A `wrangler secret`, never a var. Absent on a Worker that has not set it. */
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
};

export type SweepOptions = {
  /** The instant the tick believes it is. Injected by tests; defaults to real now. */
  now?: Date;
  /** Overrides the derived window entirely. Tests use it; production does not. */
  window?: Partial<SweepWindow>;
  logger?: Logger;
  /** The test seam. Passed straight through to `sendPush`. */
  fetchImpl?: typeof fetch;
  /** Overrides the env-derived VAPID config. */
  vapid?: VapidConfig;
  /** See {@link DEFAULT_CONCURRENCY}. */
  concurrency?: number;
};

export type SweepStats = {
  windowFrom: string;
  windowTo: string;
  sendFrom: string;
  /** True when push is unconfigured and the sweep did nothing at all. */
  skipped: boolean;
  remindersDue: number;
  remindersSent: number;
  /** Lost the claim to another run — the expected, harmless outcome of overlap. */
  remindersDeduped: number;
  /** Past the catch-up bound: deliberately not sent. */
  remindersStale: number;
  remindersFailed: number;
  digestsDue: number;
  digestsSent: number;
  digestsDeduped: number;
  digestsStale: number;
  /** Claimed, composed, and found to have nothing worth saying. */
  digestsEmpty: number;
  digestsFailed: number;
  pushesSent: number;
  pushesPruned: number;
  pushesFailed: number;
  /** Items that threw. Non-zero means a bug, and the log lines say where. */
  errors: number;
};

export { DEFAULT_CONCURRENCY, mapWithConcurrency } from "./concurrency.js";

/** How far either side of the send instant the digest reads for content. */
const DIGEST_LOOKBEHIND_MS = 24 * 3_600_000;
const DIGEST_LOOKAHEAD_MS = 48 * 3_600_000;

/**
 * Flush buffered claim closures and push outcomes in increments matching the
 * repo batch chunk sizes so a mid-sweep Worker eviction loses at most one
 * increment of bookkeeping while keeping D1 statement counts minimal.
 */
const FLUSH_CLAIM_THRESHOLD = 22;
const FLUSH_OUTCOME_THRESHOLD = 90;

/**
 * Run one tick. Returns what it did, so the caller can log a single summary
 * line and a test can assert on counts rather than on log text.
 *
 * Never throws for anything a real database can contain: the top-level
 * queries are the only unguarded awaits, and a failure there is a failure of
 * the whole tick, which is the one case worth propagating to the platform's
 * own error reporting.
 */
export async function runNotificationSweep(
  env: SweepEnv,
  options: SweepOptions = {},
): Promise<SweepStats> {
  const logger = options.logger ?? log;
  const now = options.now ?? new Date();
  const derived = sweepWindow(now);
  const window: SweepWindow = {
    from: options.window?.from ?? derived.from,
    sendFrom: options.window?.sendFrom ?? derived.sendFrom,
    to: options.window?.to ?? derived.to,
  };
  const stats = emptyStats(window);

  const vapid = options.vapid ?? resolveVapid(env);
  if (vapid === null) {
    // Deliberately not an error: a Worker deployed before the operator has run
    // `wrangler secret put VAPID_PRIVATE_KEY` is misconfigured, not broken,
    // and it must not take claims it cannot honour. One line per tick is
    // enough to notice; taking and failing every claim would be much worse,
    // because a claim is permanent and the reminders would never re-arm.
    logger.warn("notification_sweep_unconfigured", {
      reason: "VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT are not all set",
    });
    stats.skipped = true;
    return stats;
  }

  const concurrency = normalizeConcurrency(options.concurrency);

  const [reminders, digests] = await Promise.all([
    NotificationRepo.findDueReminders(env.DB, window.from, window.to),
    NotificationRepo.findDueDigests(env.DB, window.from, window.to),
  ]);
  stats.remindersDue = reminders.length;
  stats.digestsDue = digests.length;

  if (reminders.length === 0 && digests.length === 0) {
    logger.info("notification_sweep", { ...stats });
    return stats;
  }

  type StaleItem =
    | { kind: "reminder"; due: DueReminder; key: NotificationClaim }
    | { kind: "digest"; due: DueDigest; key: NotificationClaim };

  const staleItems: StaleItem[] = [];
  const freshReminders: { due: DueReminder; key: NotificationClaim }[] = [];
  const freshDigests: { due: DueDigest; key: NotificationClaim }[] = [];

  for (const due of reminders) {
    const key = reminderClaimKey(due);
    if (isStale(due.sendAt, window)) staleItems.push({ kind: "reminder", due, key });
    else freshReminders.push({ due, key });
  }
  for (const due of digests) {
    const key = digestClaimKey(due);
    if (isStale(due.sendAt, window)) staleItems.push({ kind: "digest", due, key });
    else freshDigests.push({ due, key });
  }

  // Run idempotent bulk reads BEFORE claiming so a transient read failure never
  // leaves unclaimed notifications permanently claimed and dropped.
  const uniqueFreshUserIds = [
    ...new Set([
      ...freshReminders.map((item) => item.due.userId),
      ...freshDigests.map((item) => item.due.userId),
    ]),
  ];
  const digestWindow = computeDigestEntriesWindow(freshDigests);

  const [subscriptionsResult, entriesResult] = await Promise.allSettled([
    uniqueFreshUserIds.length > 0
      ? NotificationRepo.listPushSubscriptionsForUsers(env.DB, uniqueFreshUserIds)
      : Promise.resolve(new Map<string, PushSubscriptionRecord[]>()),
    digestWindow !== null
      ? NotificationDigestRepo.findEntriesForUsers(
          env.DB,
          freshDigests.map((item) => item.due.userId),
          digestWindow.from,
          digestWindow.to,
        )
      : Promise.resolve(new Map<string, DigestEntry[]>()),
  ]);

  let subscriptionsAvailable = true;
  let subscriptionsByUser = new Map<string, PushSubscriptionRecord[]>();
  if (subscriptionsResult.status === "fulfilled") {
    subscriptionsByUser = subscriptionsResult.value;
  } else {
    subscriptionsAvailable = false;
    stats.errors += 1;
    logger.error("notification_subscriptions_read_error", {
      userCount: uniqueFreshUserIds.length,
      reason: describe(subscriptionsResult.reason),
    });
  }

  // Prepare and compose digests before claiming so a failed digest read only
  // leaves the affected digests unclaimed (for retry on the next tick) and
  // never blocks reminders.
  type PreparedDigest = {
    due: DueDigest;
    key: NotificationClaim;
    localDate: string;
    timezone: string;
    timezoneSource: "stored" | "first-event";
    entries: DigestEntry[];
    tripIds: string[];
  };
  type CandidateDeliverableDigest = {
    due: DueDigest;
    key: NotificationClaim;
    localDate: string;
    timezoneSource: "stored" | "first-event";
    composed: ComposedDigest;
  };
  const candidateEmptyDigests: { due: DueDigest; key: NotificationClaim }[] = [];
  const candidateDeliverableDigests: CandidateDeliverableDigest[] = [];

  if (subscriptionsAvailable && freshDigests.length > 0) {
    if (entriesResult.status === "rejected") {
      stats.errors += 1;
      logger.error("notification_digest_entries_error", {
        digestCount: freshDigests.length,
        reason: describe(entriesResult.reason),
      });
    } else {
      const entriesByUser = entriesResult.value;
      const preparedDigests: PreparedDigest[] = [];
      const checklistQueries: ChecklistItemsQuery[] = [];

      for (const item of freshDigests) {
        try {
          const sendAtMs = Date.parse(item.due.sendAt);
          const sendAt = new Date(sendAtMs);
          const fromIso = new Date(sendAtMs - DIGEST_LOOKBEHIND_MS).toISOString();
          const toIso = new Date(sendAtMs + DIGEST_LOOKAHEAD_MS).toISOString();
          const entries = (entriesByUser.get(item.due.userId) ?? []).filter(
            (entry) => entry.startsAt >= fromIso && entry.startsAt < toIso,
          );

          const choice = chooseDigestTimezone({
            storedTimezone: item.due.timezone,
            timezoneUpdatedAt: item.due.timezoneUpdatedAt ?? null,
            now: sendAt,
            firstEventTimezone: donorZone(entries, item.due.localDate),
          });
          const localDate = digestLocalDate(item.due.sendAt, choice.timezone);
          const split = splitDigestEntries(entries, localDate);
          const tripIds = [...split.today, ...split.earlyTomorrow].map((entry) => entry.tripId);
          if (tripIds.length > 0) {
            checklistQueries.push({
              userId: item.due.userId,
              tripIds,
              dueOnOrBefore: localDate,
            });
          }
          preparedDigests.push({
            due: item.due,
            key: item.key,
            localDate,
            timezone: choice.timezone,
            timezoneSource: choice.source,
            entries,
            tripIds,
          });
        } catch (err) {
          stats.errors += 1;
          logger.error("notification_digest_error", {
            userId: item.due.userId,
            localDate: item.due.localDate,
            reason: describe(err),
          });
        }
      }

      let checklistReadFailed = false;
      let checklistByUser = new Map<string, DigestChecklistItem[]>();
      if (checklistQueries.length > 0) {
        try {
          checklistByUser = await NotificationDigestRepo.findChecklistItemsForUsers(
            env.DB,
            checklistQueries,
          );
        } catch (err) {
          checklistReadFailed = true;
          stats.errors += 1;
          logger.error("notification_digest_checklist_error", {
            queryCount: checklistQueries.length,
            reason: describe(err),
          });
        }
      }

      for (const prepared of preparedDigests) {
        // Only digests that depended on the failed checklist query are skipped
        // (and left unclaimed so the next tick retries them).
        if (checklistReadFailed && prepared.tripIds.length > 0) continue;
        try {
          const tripIdSet = new Set(prepared.tripIds);
          const checklist =
            tripIdSet.size === 0
              ? []
              : (checklistByUser.get(prepared.due.userId) ?? []).filter(
                  (item) => tripIdSet.has(item.tripId) && item.dueOn <= prepared.localDate,
                );
          const composed = composeDigest({
            localDate: prepared.localDate,
            entries: prepared.entries,
            checklist,
            sendAt: prepared.due.sendAt,
          });
          if (composed === null) {
            candidateEmptyDigests.push({ due: prepared.due, key: prepared.key });
            continue;
          }
          candidateDeliverableDigests.push({
            due: prepared.due,
            key: prepared.key,
            localDate: prepared.localDate,
            timezoneSource: prepared.timezoneSource,
            composed,
          });
        } catch (err) {
          stats.errors += 1;
          logger.error("notification_digest_error", {
            userId: prepared.due.userId,
            localDate: prepared.due.localDate,
            reason: describe(err),
          });
        }
      }
    }
  }

  const eligibleReminders = subscriptionsAvailable ? freshReminders : [];

  // Property 2: claim every eligible candidate BEFORE any push is sent.
  const allClaims = [
    ...staleItems.map((item) => item.key),
    ...eligibleReminders.map((item) => item.key),
    ...candidateEmptyDigests.map((item) => item.key),
    ...candidateDeliverableDigests.map((item) => item.key),
  ];

  if (allClaims.length === 0) {
    logger.info("notification_sweep", { ...stats });
    return stats;
  }

  const claimWins = await NotificationRepo.claimBatch(env.DB, allClaims, now);

  const claimClosures: NotificationClaimUpdate[] = [];
  const pushOutcomes: PushOutcomeUpdate[] = [];

  let offset = 0;
  for (const item of staleItems) {
    const won = claimWins[offset++] === true;
    if (won) {
      claimClosures.push({ claim: item.key, status: "failed", outcome: "stale" });
    }
    if (item.kind === "reminder") {
      logDroppedStale(item.key, item.due.sendAt, window, logger, {
        userId: item.due.userId,
        bookingId: item.due.bookingId,
        tripId: item.due.tripId,
      });
      stats.remindersStale += 1;
    } else {
      logDroppedStale(item.key, item.due.sendAt, window, logger, {
        userId: item.due.userId,
        localDate: item.due.localDate,
      });
      stats.digestsStale += 1;
    }
  }

  const claimedReminders: { due: DueReminder; key: NotificationClaim }[] = [];
  for (const item of eligibleReminders) {
    if (claimWins[offset++] === true) claimedReminders.push(item);
    else stats.remindersDeduped += 1;
  }

  for (const item of candidateEmptyDigests) {
    if (claimWins[offset++] === true) {
      claimClosures.push({ claim: item.key, status: "failed", outcome: "empty" });
      stats.digestsEmpty += 1;
    } else {
      stats.digestsDeduped += 1;
    }
  }

  type DeliverableDigest = {
    due: DueDigest;
    key: NotificationClaim;
    payload: NotificationPayload;
  };
  const deliverableDigests: DeliverableDigest[] = [];
  for (const candidate of candidateDeliverableDigests) {
    if (claimWins[offset++] === true) {
      logger.info("notification_digest_composed", {
        userId: candidate.due.userId,
        localDate: candidate.localDate,
        timezoneSource: candidate.timezoneSource,
        todayCount: candidate.composed.todayCount,
        earlyCount: candidate.composed.earlyCount,
        checklistCount: candidate.composed.checklistCount,
      });
      deliverableDigests.push({
        due: candidate.due,
        key: candidate.key,
        payload: candidate.composed.payload,
      });
    } else {
      stats.digestsDeduped += 1;
    }
  }

  // Serialized incremental flusher: drains bounded increments during delivery
  // and flushes everything remaining in `finally` with Promise.allSettled.
  let flushChain: Promise<void> = Promise.resolve();

  const flushPending = async (force: boolean): Promise<void> => {
    if (
      !force &&
      claimClosures.length < FLUSH_CLAIM_THRESHOLD &&
      pushOutcomes.length < FLUSH_OUTCOME_THRESHOLD
    ) {
      return;
    }
    const closuresToFlush = force
      ? claimClosures.splice(0, claimClosures.length)
      : claimClosures.splice(0, Math.min(claimClosures.length, FLUSH_CLAIM_THRESHOLD));
    const outcomesToFlush = force
      ? pushOutcomes.splice(0, pushOutcomes.length)
      : pushOutcomes.splice(0, Math.min(pushOutcomes.length, FLUSH_OUTCOME_THRESHOLD));
    if (closuresToFlush.length === 0 && outcomesToFlush.length === 0) return;

    const [outcomeRes, closureRes] = await Promise.allSettled([
      outcomesToFlush.length > 0
        ? NotificationRepo.recordPushOutcomesBatch(env.DB, outcomesToFlush)
        : Promise.resolve(undefined),
      closuresToFlush.length > 0
        ? NotificationRepo.closeClaimsBatch(env.DB, closuresToFlush)
        : Promise.resolve(undefined),
    ]);

    if (outcomeRes.status === "rejected") {
      stats.errors += 1;
      logger.error("notification_push_outcomes_flush_error", {
        count: outcomesToFlush.length,
        reason: describe(outcomeRes.reason),
      });
    }
    if (closureRes.status === "rejected") {
      stats.errors += 1;
      logger.error("notification_claim_closures_flush_error", {
        count: closuresToFlush.length,
        reason: describe(closureRes.reason),
      });
    }
  };

  const scheduleFlush = (force = false): Promise<void> => {
    flushChain = flushChain.then(() => flushPending(force));
    return flushChain;
  };

  // Track endpoints pruned during this sweep in memory so later notifications
  // for the same user skip dead endpoints without re-querying D1.
  const prunedEndpoints = new Set<string>();
  const send: Delivery = (userId, payload) =>
    deliverToUser(
      subscriptionsByUser,
      prunedEndpoints,
      pushOutcomes,
      userId,
      payload,
      vapid,
      { ...options, logger, concurrency },
      stats,
    );

  try {
    // Deliver reminders before digests so any dead endpoint pruned by a
    // reminder is already removed from memory before the same user's digest
    // sends.
    await mapWithConcurrency(claimedReminders, concurrency, async ({ due, key }) => {
      try {
        const outcome = await send(due.userId, reminderPayload(due));
        if (outcome.sent > 0) {
          claimClosures.push({ claim: key, status: "sent", at: options.now });
          stats.remindersSent += 1;
        } else {
          claimClosures.push({ claim: key, status: "failed", outcome: outcome.reason });
          stats.remindersFailed += 1;
        }
      } catch (err) {
        // Property 3. One booking's failure is one booking's failure. The
        // claim was already taken (at-most-once), so close it as failed rather
        // than leaving an open claim with no outcome that nothing will revisit.
        claimClosures.push({ claim: key, status: "failed", outcome: "error" });
        stats.remindersFailed += 1;
        stats.errors += 1;
        logger.error("notification_reminder_error", {
          userId: due.userId,
          bookingId: due.bookingId,
          tripId: due.tripId,
          reason: describe(err),
        });
      }
      if (
        claimClosures.length >= FLUSH_CLAIM_THRESHOLD ||
        pushOutcomes.length >= FLUSH_OUTCOME_THRESHOLD
      ) {
        await scheduleFlush(false);
      }
    });

    await mapWithConcurrency(deliverableDigests, concurrency, async ({ due, key, payload }) => {
      try {
        const outcome = await send(due.userId, payload);
        if (outcome.sent > 0) {
          claimClosures.push({ claim: key, status: "sent", at: options.now });
          stats.digestsSent += 1;
        } else {
          claimClosures.push({ claim: key, status: "failed", outcome: outcome.reason });
          stats.digestsFailed += 1;
        }
      } catch (err) {
        // Same as reminders: close the already-taken claim with a reason.
        claimClosures.push({ claim: key, status: "failed", outcome: "error" });
        stats.digestsFailed += 1;
        stats.errors += 1;
        logger.error("notification_digest_error", {
          userId: due.userId,
          localDate: due.localDate,
          reason: describe(err),
        });
      }
      if (
        claimClosures.length >= FLUSH_CLAIM_THRESHOLD ||
        pushOutcomes.length >= FLUSH_OUTCOME_THRESHOLD
      ) {
        await scheduleFlush(false);
      }
    });
  } finally {
    await scheduleFlush(true);
  }

  logger.info("notification_sweep", { ...stats });
  return stats;
}

// ------------------------------------------------------------------ reminders

function reminderClaimKey(due: DueReminder): NotificationClaim {
  return {
    userId: due.userId,
    kind: "reminder",
    // The instant is half the claim key on purpose: keyed on the booking
    // alone, a rescheduled flight would be "already notified" forever.
    subjectId: due.bookingId,
    eventInstant: due.startsAt,
  };
}

// -------------------------------------------------------------------- digests

function digestClaimKey(due: DueDigest): NotificationClaim {
  return {
    userId: due.userId,
    kind: "digest",
    // A digest has no subject row; the empty string IS its subject. The column
    // is NOT NULL precisely so the unique index can see it.
    subjectId: "",
    eventInstant: due.localDate,
  };
}

function computeDigestEntriesWindow(
  digests: readonly { due: DueDigest }[],
): { from: Date; to: Date } | null {
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const { due } of digests) {
    const ms = Date.parse(due.sendAt);
    if (!Number.isFinite(ms)) continue;
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
  }
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return null;
  return {
    from: new Date(minMs - DIGEST_LOOKBEHIND_MS),
    to: new Date(maxMs + DIGEST_LOOKAHEAD_MS),
  };
}

export type BuiltDigest = {
  payload: NotificationPayload;
  localDate: string;
  timezone: string;
  timezoneSource: "stored" | "first-event";
  todayCount: number;
  earlyCount: number;
  checklistCount: number;
};

/**
 * Assemble one user's day. Exported so a test can assert on the composed
 * payload — including the previous-evening heads-up and the stale-timezone
 * fallback — without going anywhere near a push service.
 *
 * The order of the three decisions matters and is not interchangeable:
 * fetch by INSTANT (the only thing SQLite can compare), then choose the ZONE
 * (which needs those rows, because the fallback donor is the day's first
 * event), then choose the DATE (which needs the zone).
 */
export async function buildDigest(db: D1Database, due: DueDigest): Promise<BuiltDigest | null> {
  const sendAt = new Date(due.sendAt);
  const entries = await NotificationDigestRepo.findEntries(
    db,
    due.userId,
    new Date(sendAt.getTime() - DIGEST_LOOKBEHIND_MS),
    new Date(sendAt.getTime() + DIGEST_LOOKAHEAD_MS),
  );

  const context =
    due.timezoneUpdatedAt === undefined
      ? await NotificationDigestRepo.userContext(db, due.userId)
      : undefined;
  const choice = chooseDigestTimezone({
    storedTimezone: context?.timezone ?? due.timezone,
    timezoneUpdatedAt:
      due.timezoneUpdatedAt !== undefined
        ? due.timezoneUpdatedAt
        : (context?.timezoneUpdatedAt ?? null),
    now: sendAt,
    firstEventTimezone: donorZone(entries, due.localDate),
  });
  const localDate = digestLocalDate(due.sendAt, choice.timezone);

  const split = splitDigestEntries(entries, localDate);
  const tripIds = [...split.today, ...split.earlyTomorrow].map((entry) => entry.tripId);
  const checklist = await NotificationDigestRepo.findChecklistItems(
    db,
    due.userId,
    tripIds,
    localDate,
  );

  const composed = composeDigest({ localDate, entries, checklist, sendAt: due.sendAt });
  if (composed === null) return null;
  return {
    payload: composed.payload,
    localDate,
    timezone: choice.timezone,
    timezoneSource: choice.source,
    todayCount: composed.todayCount,
    earlyCount: composed.earlyCount,
    checklistCount: composed.checklistCount,
  };
}

/**
 * The zone the fallback borrows: the first event of the day as the STORED
 * zone reckons it, falling back to the first event in the whole fetched
 * window. Provisional by necessity — the day is what the zone is being chosen
 * to decide — but it only ever has to name the right *place*, and a window
 * that spans one person's trip agrees about that whichever day it picks.
 */
function donorZone(entries: readonly DigestEntry[], provisionalDate: string): string | null {
  const sameDay = entries.filter(
    (entry) => eventLocalDate(entry.startsAt, entry.startsAtTz) === provisionalDate,
  );
  return firstEventTimezone(sameDay.length > 0 ? sameDay : entries);
}

// ------------------------------------------------------------------- delivery

type Delivery = (userId: string, payload: NotificationPayload) => Promise<DeliveryOutcome>;

export type DeliveryOutcome = {
  /** How many endpoints accepted it. Zero means the notification did not land. */
  sent: number;
  pruned: number;
  failed: number;
  /** A short reason for `markFailed`, meaningful only when `sent === 0`. */
  reason: string;
};

/**
 * Push one payload to EVERY device the user has registered. Several is the
 * normal case, not the exotic one: `push_subscription` is keyed per browser,
 * and a phone plus a laptop is two endpoints that should both ring.
 */
async function deliverToUser(
  subscriptionsByUser: Map<string, PushSubscriptionRecord[]>,
  prunedEndpoints: Set<string>,
  pushOutcomes: PushOutcomeUpdate[],
  userId: string,
  payload: NotificationPayload,
  vapid: VapidConfig,
  options: SweepOptions & { logger: Logger; concurrency: number },
  stats: SweepStats,
): Promise<DeliveryOutcome> {
  const subscriptions = (subscriptionsByUser.get(userId) ?? []).filter(
    (subscription) => !prunedEndpoints.has(subscription.endpoint),
  );
  if (subscriptions.length === 0) {
    return { sent: 0, pruned: 0, failed: 0, reason: "no-subscriptions" };
  }

  const outcome: DeliveryOutcome = { sent: 0, pruned: 0, failed: 0, reason: "" };
  const reasons: string[] = [];

  await mapWithConcurrency(subscriptions, options.concurrency, async (subscription) => {
    // sendPush never throws; this guard is for the bookkeeping around it.
    try {
      const result = await sendPush({
        subscription: {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        payload,
        vapid,
        now: options.now?.getTime(),
        fetchImpl: options.fetchImpl,
        logger: options.logger,
        logFields: { subscriptionId: subscription.id, userId },
      });

      switch (result.outcome) {
        case "sent":
          pushOutcomes.push({ kind: "success", endpoint: subscription.endpoint, at: options.now });
          outcome.sent += 1;
          stats.pushesSent += 1;
          return;
        case "gone": {
          // Property 4. The push service has told us this row is dead; the
          // only correct response is to delete it and drop it from memory.
          prunedEndpoints.add(subscription.endpoint);
          const remaining = subscriptionsByUser.get(userId);
          if (remaining) {
            subscriptionsByUser.set(
              userId,
              remaining.filter((entry) => entry.endpoint !== subscription.endpoint),
            );
          }
          pushOutcomes.push({ kind: "prune", endpoint: subscription.endpoint });
          outcome.pruned += 1;
          stats.pushesPruned += 1;
          reasons.push("gone");
          options.logger.info("push_subscription_pruned", {
            subscriptionId: subscription.id,
            userId,
            status: result.status,
          });
          return;
        }
        case "invalid":
          // A config problem (`invalid_vapid_key`, `invalid_payload`) is OUR
          // bug and must not be charged to the subscription's failure streak;
          // `invalid_subscription` genuinely is the row's fault.
          if (result.code === "invalid_subscription") {
            pushOutcomes.push({ kind: "failure", endpoint: subscription.endpoint });
          } else {
            options.logger.error("push_send_misconfigured", {
              subscriptionId: subscription.id,
              code: result.code,
            });
          }
          outcome.failed += 1;
          stats.pushesFailed += 1;
          reasons.push(result.code);
          return;
        default:
          // retryable / failed. Counted, not pruned: a 502 from a push service
          // is not evidence the subscription is dead.
          pushOutcomes.push({ kind: "failure", endpoint: subscription.endpoint });
          outcome.failed += 1;
          stats.pushesFailed += 1;
          reasons.push(result.outcome);
      }
    } catch (err) {
      outcome.failed += 1;
      stats.pushesFailed += 1;
      stats.errors += 1;
      reasons.push("error");
      options.logger.error("push_send_error", {
        subscriptionId: subscription.id,
        userId,
        reason: describe(err),
      });
    }
  });

  outcome.reason = outcome.sent > 0 ? "sent" : (reasons[0] ?? "failed");
  return outcome;
}

// -------------------------------------------------------------------- shared

/**
 * Log that an overdue notification was dropped as `stale` (its claim and
 * `outcome = 'stale'` closure are handled by the bulk claim/close batches).
 */
function logDroppedStale(
  key: NotificationClaim,
  sendAt: string,
  window: SweepWindow,
  logger: Logger,
  fields: Record<string, unknown>,
): void {
  const overdueMinutes = Math.round((window.to.getTime() - Date.parse(sendAt)) / 60_000);
  logger.warn("notification_dropped_stale", {
    ...fields,
    kind: key.kind,
    dueAt: sendAt,
    overdueMinutes: Number.isFinite(overdueMinutes) ? overdueMinutes : null,
    catchUpEndedAt: window.sendFrom.toISOString(),
  });
}

/**
 * A VAPID config, or null when the Worker has not been given one. All three
 * values or none: a keypair without a subject is refused by push services,
 * and half a config is worse than an absent one because it fails at the point
 * of delivery rather than at the point of configuration.
 */
export function resolveVapid(env: SweepEnv): VapidConfig | null {
  const publicKey = (env.VAPID_PUBLIC_KEY ?? "").trim();
  const privateKey = (env.VAPID_PRIVATE_KEY ?? "").trim();
  const subject = (env.VAPID_SUBJECT ?? "").trim();
  if (publicKey === "" || privateKey === "" || subject === "") return null;
  return { publicKey, privateKey, subject };
}

function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return DEFAULT_CONCURRENCY;
  return Math.floor(value);
}

function emptyStats(window: SweepWindow): SweepStats {
  return {
    windowFrom: window.from.toISOString(),
    windowTo: window.to.toISOString(),
    sendFrom: window.sendFrom.toISOString(),
    skipped: false,
    remindersDue: 0,
    remindersSent: 0,
    remindersDeduped: 0,
    remindersStale: 0,
    remindersFailed: 0,
    digestsDue: 0,
    digestsSent: 0,
    digestsDeduped: 0,
    digestsStale: 0,
    digestsEmpty: 0,
    digestsFailed: 0,
    pushesSent: 0,
    pushesPruned: 0,
    pushesFailed: 0,
    errors: 0,
  };
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
