/**
 * Everything one cron tick does. Issue #61.
 *
 * The Worker's `scheduled()` export is deliberately three lines that call
 * this, matching how `email()` delegates to `handleInboundEmail`: the entry
 * point says WHY it exists, the module says what happens.
 *
 * Two chores, in this order and for this reason:
 *
 *   1. THE NOTIFICATION SWEEP. Time-critical — a reminder is worth less every
 *      minute it is late — so it goes first and is never made to wait behind
 *      housekeeping.
 *
 *   2. THE RAW-EMAIL RETENTION PURGE. `docs/email-retention.md` has said since
 *      issue #22 that `InboundEmailRepo.purgeExpiredRawEverywhere` should be
 *      wired to a `scheduled()` handler "once a `[triggers]` block is added to
 *      wrangler.toml". This is that moment. Until now purging was purely
 *      opportunistic — it rode on ingest and the import-review writes — which
 *      meant a household that stopped using Travel HQ stopped being swept, and
 *      its expired raw messages sat there indefinitely. A cron sweeps them
 *      whether or not anybody logs in, which is the promise the Settings copy
 *      actually makes.
 *
 * Both are independently fail-soft. A push service outage must not stop the
 * retention purge, and a retention purge that hits a locked table must not
 * cost anybody their reminders.
 */

import { EmailChallengeStore } from "../repos/email-challenge.js";
import { InboundEmailRepo } from "../repos/inbound-email.js";
import { PasskeyStore } from "../repos/passkey.js";
import { sweepOrphanedInboundEmailBlobs } from "../storage/orphans.js";
import { log } from "../logging.js";
import type { Logger } from "../logging.js";
import { runNotificationSweep } from "./sweep.js";
import type { SweepEnv, SweepStats } from "./sweep.js";

export type CronEnv = SweepEnv & {
  /** The private blob bucket, so the purge can erase R2-held raw mail (#95). */
  BLOBS?: R2Bucket;
};

export type CronOptions = {
  now?: Date;
  logger?: Logger;
  fetchImpl?: typeof fetch;
};

export type CronResult = {
  /** Null when the sweep itself threw; the log line has the reason. */
  sweep: SweepStats | null;
  /** Rows redacted by the retention purge, or null if it threw. */
  purgedRawEmails: number | null;
  /**
   * Orphaned R2 objects deleted by the hourly reconciliation (#95); null if
   * it threw, did not run this tick, or there is no bucket bound.
   */
  orphanedBlobsDeleted: number | null;
  /** Expired email + WebAuthn auth challenges pruned on the hourly tick. */
  purgedAuthChallenges: number | null;
};

export async function runScheduledTasks(
  env: CronEnv,
  options: CronOptions = {},
): Promise<CronResult> {
  const logger = options.logger ?? log;
  const now = options.now ?? new Date();
  const result: CronResult = {
    sweep: null,
    purgedRawEmails: null,
    orphanedBlobsDeleted: null,
    purgedAuthChallenges: null,
  };

  try {
    result.sweep = await runNotificationSweep(env, {
      now,
      logger,
      fetchImpl: options.fetchImpl,
    });
  } catch (err) {
    logger.error("notification_sweep_failed", { reason: describe(err) });
  }

  try {
    result.purgedRawEmails = await InboundEmailRepo.purgeExpiredRawEverywhere(
      env.DB,
      now,
      env.BLOBS,
    );
    if (result.purgedRawEmails > 0) {
      logger.info("raw_email_purge", { rows: result.purgedRawEmails, source: "cron" });
    }
  } catch (err) {
    // Same policy the opportunistic callers already apply: a housekeeping
    // chore that fails is logged and swallowed. An expired row that survives
    // one more tick is a triviality.
    logger.error("raw_email_purge_failed", { reason: describe(err) });
  }

  // Hourly, not every tick: it lists the whole tenants/ prefix, and an orphan
  // only exists after a double failure. The first tick of each UTC hour
  // (minutes 0-4 under the 5-minute cron) runs it.
  if (env.BLOBS && now.getUTCMinutes() < 5) {
    try {
      const db = env.DB;
      const stats = await sweepOrphanedInboundEmailBlobs(
        env.BLOBS,
        (candidates) => InboundEmailRepo.referencedBlobKeys(db, candidates),
        { now },
      );
      result.orphanedBlobsDeleted = stats.deleted;
      if (stats.deleted > 0) {
        logger.info("orphaned_blob_purge", {
          objects: stats.deleted,
          scanned: stats.scanned,
          truncated: stats.truncated,
        });
      }
      if (stats.truncated) {
        logger.warn("orphaned_blob_purge_truncated", {
          objects: stats.deleted,
          scanned: stats.scanned,
          skipped: stats.skipped,
        });
      }
    } catch (err) {
      logger.error("orphaned_blob_purge_failed", { reason: describe(err) });
    }
  }

  // Hourly sweep of expired local-auth challenges (email codes/magic links
  // older than 24h and WebAuthn challenges older than 1h).
  if (now.getUTCMinutes() < 5) {
    try {
      const [emailRows, passkeyRows] = await Promise.all([
        EmailChallengeStore.purgeExpired(env.DB, now),
        PasskeyStore.purgeExpiredChallenges(env.DB, now),
      ]);
      result.purgedAuthChallenges = emailRows + passkeyRows;
      if (result.purgedAuthChallenges > 0) {
        logger.info("auth_challenge_purge", {
          emailChallenges: emailRows,
          webauthnChallenges: passkeyRows,
        });
      }
    } catch (err) {
      logger.error("auth_challenge_purge_failed", { reason: describe(err) });
    }
  }

  return result;
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
