import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { InboundEmailRepo } from "../../../src/server/repos/inbound-email.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import {
  ORPHAN_GRACE_MS,
  sweepOrphanedInboundEmailBlobs,
  type BlobReferenceCandidate,
} from "../../../src/server/storage/orphans.js";
import { runScheduledTasks } from "../../../src/server/notifications/cron.js";
import { createLogger } from "../../../src/server/logging.js";
import {
  RAW_RETENTION_EXTRACTED_DAYS,
  RAW_RETENTION_UNRESOLVED_DAYS,
} from "../../../src/shared/email-retention.js";

// Issue #95: new raw mail lives DEK-sealed in the private BLOBS bucket, with
// only the object key in D1; rows written before (plaintext, v1 envelope, v2
// envelope in D1) keep reading; the retention sweep erases the object.

const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const ctxB: HouseholdContext = { householdId: "hh-b", userId: "u2", role: "owner" };
const ring = new Keyring("k1", { k1: crypto.getRandomValues(new Uint8Array(32)) });

const MESSAGE = "From: badger@example.com\r\nSubject: Flight\r\n\r\nRecord locator ABC123";

function input(overrides: Record<string, unknown> = {}) {
  return {
    from: "badger@example.com",
    to: "trips@example.foo",
    subject: "Flight",
    raw: MESSAGE,
    ...overrides,
  };
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

async function arrivedDaysAgo(id: string, days: number): Promise<void> {
  await env.DB.prepare("UPDATE inbound_email SET received_at = ? WHERE id = ?")
    .bind(daysAgo(days), id)
    .run();
}

async function columns(id: string) {
  return env.DB.prepare(
    "SELECT raw, raw_encryption, raw_r2_key, raw_purged_at FROM inbound_email WHERE id = ?",
  )
    .bind(id)
    .first<{
      raw: string;
      raw_encryption: string;
      raw_r2_key: string | null;
      raw_purged_at: string | null;
    }>();
}

async function objectExists(key: string): Promise<boolean> {
  return (await env.BLOBS.head(key)) !== null;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household_key");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, id, now)
      .run();
  }
  let cursor: string | undefined;
  do {
    const listed = await env.BLOBS.list(cursor ? { cursor } : undefined);
    if (listed.objects.length > 0) {
      await env.BLOBS.delete(listed.objects.map((object) => object.key));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
});

describe("raw mail in private R2", () => {
  it("stores the message only in R2, sealed, under the tenant prefix", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const created = await repo.create(input());

    const row = await columns(created.id);
    expect(row).toMatchObject({
      raw: "",
      raw_encryption: "envelope",
      raw_r2_key: `tenants/hh-a/inbound-email/${created.id}`,
    });
    const stored = new TextDecoder().decode(
      await (await env.BLOBS.get(row!.raw_r2_key!))!.arrayBuffer(),
    );
    expect(stored).not.toContain("ABC123");

    expect(created.raw).toBe(MESSAGE);
    expect(created.rawState).toBe("retained");
    expect((await repo.list())[0]?.raw).toBe(MESSAGE);
  });

  it("keeps an empty message out of R2 entirely", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const rejected = await repo.create(
      input({ raw: "", status: "rejected", error: "not allowlisted" }),
    );
    expect((await columns(rejected.id))?.raw_r2_key).toBeNull();
    expect(rejected.rawState).toBe("never-stored");
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("removes the object again if the row insert fails", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    // A value D1 cannot bind makes the INSERT fail after the object is put.
    await expect(repo.create(input({ subject: { not: "bindable" } }))).rejects.toThrow();
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("reports a missing object as unreadable instead of dropping the row", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const created = await repo.create(input());
    await env.BLOBS.delete((await columns(created.id))!.raw_r2_key!);
    const found = await repo.findById(created.id);
    expect(found?.rawState).toBe("unreadable");
    expect(found?.subject).toBe("Flight");
  });

  it("reports unreadable without a bucket or ring rather than throwing", async () => {
    const created = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    for (const reader of [
      new InboundEmailRepo(env.DB, ctxA, ring),
      new InboundEmailRepo(env.DB, ctxA, undefined, env.BLOBS),
    ]) {
      expect((await reader.findById(created.id))?.rawState).toBe("unreadable");
    }
  });
});

describe("adversarial: raw_r2_key tampering", () => {
  it("will not follow a key pointing at another household's object", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const repoB = new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS);
    const b = await repoB.create(input({ raw: "B's own message" }));
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?")
      .bind((await columns(a.id))!.raw_r2_key, b.id)
      .run();
    const found = await repoB.findById(b.id);
    expect(found?.rawState).toBe("unreadable");
    expect(found?.raw).not.toContain("ABC123");
  });

  it("will not follow a key pointing at a sibling row in the same household", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const first = await repo.create(input());
    const second = await repo.create(input({ raw: "second" }));
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?")
      .bind((await columns(first.id))!.raw_r2_key, second.id)
      .run();
    expect((await repo.findById(second.id))?.rawState).toBe("unreadable");
  });

  it("fails to decrypt household A's object copied into household B's prefix", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const repoB = new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS);
    const b = await repoB.create(input({ raw: "B's own message" }));
    const bKey = (await columns(b.id))!.raw_r2_key!;
    const aBytes = await (await env.BLOBS.get((await columns(a.id))!.raw_r2_key!))!.arrayBuffer();
    await env.BLOBS.put(bKey, aBytes);
    expect((await repoB.findById(b.id))?.rawState).toBe("unreadable");
  });
});

describe("legacy D1 rows keep reading alongside R2 rows", () => {
  it("reads plaintext, v1 envelope and v2-in-D1 rows through a bucket-enabled repo", async () => {
    const insert = (id: string, raw: string, enc: string) =>
      env.DB.prepare(
        `INSERT INTO inbound_email (id, household_id, from_address, to_address, raw, raw_encryption, status, received_at)
         VALUES (?, 'hh-a', 'a@example.com', 'trips@example.foo', ?, ?, 'received', ?)`,
      )
        .bind(id, raw, enc, daysAgo(1))
        .run();
    await insert("legacy-plain", MESSAGE, "plaintext");
    await insert("legacy-v1", await ring.encrypt(MESSAGE), "envelope");
    const v2 = await new InboundEmailRepo(env.DB, ctxA, ring).create(input()); // ring, no bucket

    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    for (const id of ["legacy-plain", "legacy-v1", v2.id]) {
      const found = await repo.findById(id);
      expect(found?.raw, id).toBe(MESSAGE);
      expect(found?.rawState, id).toBe("retained");
    }
    expect((await columns(v2.id))?.raw).toMatch(/^v2\./);
  });
});

describe("retention purge with R2", () => {
  it("per-household sweep deletes the object, then clears the row", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const old = await repo.create(input());
    const fresh = await repo.create(input());
    await repo.markExtracted(old.id);
    await arrivedDaysAgo(old.id, RAW_RETENTION_EXTRACTED_DAYS + 1);
    const oldKey = (await columns(old.id))!.raw_r2_key!;
    const freshKey = (await columns(fresh.id))!.raw_r2_key!;

    expect(await repo.purgeExpiredRaw()).toEqual([old.id]);

    expect(await objectExists(oldKey)).toBe(false);
    expect(await objectExists(freshKey)).toBe(true);
    const row = await columns(old.id);
    expect(row).toMatchObject({ raw: "", raw_r2_key: null, raw_encryption: "plaintext" });
    expect(row?.raw_purged_at).not.toBeNull();
    expect((await repo.findById(old.id))?.rawState).toBe("purged");
    // Idempotent.
    expect(await repo.purgeExpiredRaw()).toEqual([]);
  });

  it("sweeps D1 and R2 rows together", async () => {
    const d1Row = await new InboundEmailRepo(env.DB, ctxA, ring).create(input());
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const r2Row = await repo.create(input());
    await arrivedDaysAgo(d1Row.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    await arrivedDaysAgo(r2Row.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    expect((await repo.purgeExpiredRaw()).sort()).toEqual([d1Row.id, r2Row.id].sort());
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("leaves R2 rows alone when swept without a bucket, so no object is orphaned", async () => {
    const created = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    await arrivedDaysAgo(created.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    const key = (await columns(created.id))!.raw_r2_key!;

    expect(await new InboundEmailRepo(env.DB, ctxA, ring).purgeExpiredRaw()).toEqual([]);
    expect(await InboundEmailRepo.purgeExpiredRawEverywhere(env.DB)).toBe(0);
    expect((await columns(created.id))?.raw_r2_key).toBe(key);
    expect(await objectExists(key)).toBe(true);
  });

  it("the cron sweep erases expired objects across households, and only expired ones", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const b = await new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS).create(input());
    const keep = await new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS).create(input());
    await arrivedDaysAgo(a.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    await arrivedDaysAgo(b.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);

    expect(await InboundEmailRepo.purgeExpiredRawEverywhere(env.DB, new Date(), env.BLOBS)).toBe(2);
    expect((await env.BLOBS.list()).objects.map((o) => o.key)).toEqual([
      `tenants/hh-b/inbound-email/${keep.id}`,
    ]);
    expect((await columns(a.id))?.raw_r2_key).toBeNull();
    expect((await columns(b.id))?.raw_r2_key).toBeNull();
  });

  it("the cron sweep skips a row whose stored key names another household", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const b = await new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS).create(input());
    const bKey = (await columns(b.id))!.raw_r2_key!;
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?")
      .bind(bKey, a.id)
      .run();
    await arrivedDaysAgo(a.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);

    expect(await InboundEmailRepo.purgeExpiredRawEverywhere(env.DB, new Date(), env.BLOBS)).toBe(0);
    expect((await columns(a.id))?.raw_r2_key).toBe(bKey);
    // B's object survived a delete issued on A's behalf.
    expect(await objectExists(bKey)).toBe(true);
  });
});

describe("adversarial: sibling-object substitution against the retention sweeps (#95 finding 2)", () => {
  async function tamperedPair(repo: InboundEmailRepo) {
    const expired = await repo.create(input({ subject: "expired" }));
    const fresh = await repo.create(input({ subject: "fresh", raw: "fresh message" }));
    await arrivedDaysAgo(expired.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    const expiredKey = (await columns(expired.id))!.raw_r2_key!;
    const freshKey = (await columns(fresh.id))!.raw_r2_key!;
    // Point the EXPIRED row at the FRESH sibling's object (same household, so
    // a household-ownership check alone would pass).
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?")
      .bind(freshKey, expired.id)
      .run();
    return { expired, fresh, expiredKey, freshKey };
  }

  it("the per-household sweep refuses to delete the sibling's object", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const { expired, fresh, freshKey } = await tamperedPair(repo);

    expect(await repo.purgeExpiredRaw()).toEqual([]);
    expect(await objectExists(freshKey)).toBe(true);
    expect((await repo.findById(fresh.id))?.raw).toBe("fresh message");
    // The tampered row is skipped, not marked purged.
    expect((await columns(expired.id))?.raw_purged_at).toBeNull();
  });

  it("the cron sweep refuses to delete the sibling's object", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const { expired, fresh, freshKey } = await tamperedPair(repo);

    expect(await InboundEmailRepo.purgeExpiredRawEverywhere(env.DB, new Date(), env.BLOBS)).toBe(0);
    expect(await objectExists(freshKey)).toBe(true);
    expect((await repo.findById(fresh.id))?.raw).toBe("fresh message");
    expect((await columns(expired.id))?.raw_purged_at).toBeNull();
  });

  it("the expired row's own, now-unreferenced object is reclaimed by the orphan sweep", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const { expiredKey, freshKey } = await tamperedPair(repo);
    const later = new Date(Date.now() + ORPHAN_GRACE_MS + 60_000);
    const stats = await sweepOrphanedInboundEmailBlobs(env.BLOBS, referenced, { now: later });
    expect(stats.deleted).toBe(1);
    expect(await objectExists(expiredKey)).toBe(false);
    expect(await objectExists(freshKey)).toBe(true);
  });
});

const referenced = (candidates: readonly BlobReferenceCandidate[]) =>
  InboundEmailRepo.referencedBlobKeys(env.DB, candidates);

/** Wrap env.DB to count prepare() calls while delegating all execution. */
function countingDb(db: D1Database): { db: D1Database; getQueryCount: () => number } {
  let queries = 0;
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (...args: Parameters<D1Database["prepare"]>) => {
          queries++;
          return target.prepare(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return { db: proxy, getQueryCount: () => queries };
}

/** Wrap env.BLOBS to record list() options and delete() batches. */
function instrumentedBucket(bucket: R2Bucket): {
  bucket: R2Bucket;
  listCalls: R2ListOptions[];
  deleteCalls: (string | string[])[];
} {
  const listCalls: R2ListOptions[] = [];
  const deleteCalls: (string | string[])[] = [];
  const proxy = new Proxy(bucket, {
    get(target, prop, receiver) {
      if (prop === "list") {
        return (options?: R2ListOptions) => {
          listCalls.push(options ?? {});
          return target.list(options);
        };
      }
      if (prop === "delete") {
        return (keys: string | string[]) => {
          deleteCalls.push(Array.isArray(keys) ? [...keys] : keys);
          return target.delete(keys);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return { bucket: proxy, listCalls, deleteCalls };
}

/** env.BLOBS, except delete() fails — the compensating cleanup's failure mode. */
function bucketWithFailingDelete(): R2Bucket {
  return new Proxy(env.BLOBS, {
    get(target, prop, receiver) {
      if (prop === "delete") return () => Promise.reject(new Error("injected: R2 delete failed"));
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

describe("orphaned R2 objects (#95 finding 3)", () => {
  /** A failed insert whose compensating delete ALSO fails leaves an orphan. */
  async function strandOrphan(): Promise<string> {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, bucketWithFailingDelete());
    await expect(repo.create(input({ subject: { not: "bindable" } }))).rejects.toThrow();
    const { objects } = await env.BLOBS.list({ prefix: "tenants/hh-a/inbound-email/" });
    expect(objects).toHaveLength(1);
    const key = objects[0]!.key;
    // No row references it, so neither retention sweep can ever find it.
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM inbound_email").first<{ n: number }>(),
    ).toEqual({ n: 0 });
    return key;
  }

  it("leaves the orphan alone inside the grace period, then deletes it", async () => {
    const orphan = await strandOrphan();
    const kept = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const keptKey = (await columns(kept.id))!.raw_r2_key!;

    expect((await sweepOrphanedInboundEmailBlobs(env.BLOBS, referenced)).deleted).toBe(0);
    expect(await objectExists(orphan)).toBe(true);

    const later = new Date(Date.now() + ORPHAN_GRACE_MS + 60_000);
    const stats = await sweepOrphanedInboundEmailBlobs(env.BLOBS, referenced, { now: later });
    expect(stats).toMatchObject({ deleted: 1, truncated: false });
    expect(await objectExists(orphan)).toBe(false);
    // A referenced object, however old, is never touched.
    expect(await objectExists(keptKey)).toBe(true);
    expect((await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).findById(kept.id))?.raw).toBe(
      MESSAGE,
    );
  });

  it("ignores objects outside the canonical inbound-email layout and skips D1/delete on empty candidate pages", async () => {
    await env.BLOBS.put("tenants/hh-a/inbound-email/../escape", "x");
    await env.BLOBS.put("tenants/hh-a/other-category/x1", "x");
    await env.BLOBS.put("tenants/hh-a/inbound-email/x1/extra", "x");
    const later = new Date(Date.now() + ORPHAN_GRACE_MS + 60_000);
    const { db, getQueryCount } = countingDb(env.DB);
    const { bucket, deleteCalls } = instrumentedBucket(env.BLOBS);

    const stats = await sweepOrphanedInboundEmailBlobs(
      bucket,
      (candidates) => InboundEmailRepo.referencedBlobKeys(db, candidates),
      { now: later },
    );
    expect(stats).toEqual({ scanned: 3, deleted: 0, skipped: 3, truncated: false });
    expect(getQueryCount()).toBe(0);
    expect(deleteCalls).toEqual([]);
    expect((await env.BLOBS.list()).objects).toHaveLength(3);
  });

  it("uses the partial covering index idx_inbound_email_raw_r2_key for referencedBlobKeys", async () => {
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN
       SELECT household_id, id, raw_r2_key
         FROM inbound_email
        WHERE raw_r2_key IS NOT NULL
          AND raw_r2_key IN (?, ?)`,
    )
      .bind("tenants/hh-a/inbound-email/e1", "tenants/hh-a/inbound-email/e2")
      .all<{ detail: string }>();

    const details = plan.results.map((r) => r.detail).join("\n");
    expect(details).toContain("idx_inbound_email_raw_r2_key");
  });

  it("rejects tampered rows where another row or household claims a blob key", async () => {
    const repoA = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const rowA = await repoA.create(input());
    const stolenKey = "tenants/hh-a/inbound-email/orphan-target";
    await env.BLOBS.put(stolenKey, "ciphertext");
    // Point rowA (different id) at stolenKey; referencedBlobKeys must still treat stolenKey as unreferenced.
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?")
      .bind(stolenKey, rowA.id)
      .run();

    const hits = await InboundEmailRepo.referencedBlobKeys(env.DB, [
      { householdId: "hh-a", id: "orphan-target", key: stolenKey },
    ]);
    expect(hits.size).toBe(0);
  });

  it("bounds pagination with maxPages and maxObjects and reports truncated: true", async () => {
    for (let i = 0; i < 12; i++) {
      await env.BLOBS.put(`tenants/hh-a/inbound-email/obj-${String(i).padStart(2, "0")}`, "x");
    }
    const later = new Date(Date.now() + ORPHAN_GRACE_MS + 60_000);

    // maxPages = 2, pageSize = 4 -> scans 8 objects, stops truncated.
    const byPages = instrumentedBucket(env.BLOBS);
    const pageStats = await sweepOrphanedInboundEmailBlobs(
      byPages.bucket,
      async (candidates) => new Set(candidates.map((c) => c.key)),
      { now: later, maxPages: 2, pageSize: 4, maxObjects: 100 },
    );
    expect(pageStats).toEqual({ scanned: 8, deleted: 0, skipped: 0, truncated: true });
    expect(byPages.listCalls.map((c) => c.limit)).toEqual([4, 4]);

    // maxObjects = 7, pageSize = 4 -> requests limit 4 then limit 3, stops truncated.
    const byObjects = instrumentedBucket(env.BLOBS);
    const objStats = await sweepOrphanedInboundEmailBlobs(
      byObjects.bucket,
      async (candidates) => new Set(candidates.map((c) => c.key)),
      { now: later, maxPages: 10, pageSize: 4, maxObjects: 7 },
    );
    expect(objStats).toEqual({ scanned: 7, deleted: 0, skipped: 0, truncated: true });
    expect(byObjects.listCalls.map((c) => c.limit)).toEqual([4, 3]);
  });

  it("chunks D1 queries by 90 and R2 deletes in batched arrays (300-object benchmark)", async () => {
    const nowIso = new Date().toISOString();
    const retainedKeys: string[] = [];
    const orphanKeys: string[] = [];

    // Seed 250 retained blobs (row + R2 object) and 50 orphaned blobs (R2 object only).
    const insertStatements: D1PreparedStatement[] = [];
    for (let i = 0; i < 250; i++) {
      const id = `retained-${String(i).padStart(3, "0")}`;
      const key = `tenants/hh-a/inbound-email/${id}`;
      retainedKeys.push(key);
      insertStatements.push(
        env.DB.prepare(
          `INSERT INTO inbound_email (id, household_id, from_address, to_address, raw, raw_encryption, raw_r2_key, status, received_at)
           VALUES (?, 'hh-a', 'a@example.com', 'trips@example.foo', '', 'envelope', ?, 'received', ?)`,
        ).bind(id, key, nowIso),
      );
    }
    await env.DB.batch(insertStatements);

    for (let i = 0; i < 50; i++) {
      orphanKeys.push(`tenants/hh-a/inbound-email/orphan-${String(i).padStart(3, "0")}`);
    }

    await Promise.all([...retainedKeys, ...orphanKeys].map((key) => env.BLOBS.put(key, "sealed")));

    const later = new Date(Date.now() + ORPHAN_GRACE_MS + 60_000);
    const { db, getQueryCount } = countingDb(env.DB);
    const { bucket, deleteCalls } = instrumentedBucket(env.BLOBS);

    const stats = await sweepOrphanedInboundEmailBlobs(
      bucket,
      (candidates) => InboundEmailRepo.referencedBlobKeys(db, candidates),
      { now: later },
    );

    expect(stats).toEqual({ scanned: 300, deleted: 50, skipped: 0, truncated: false });
    // 300 eligible objects -> ceil(300 / 90) = 4 D1 queries (down from 300).
    expect(getQueryCount()).toBe(Math.ceil(300 / 90));
    expect(getQueryCount()).toBe(4);
    // 50 orphans -> 1 batched R2 delete call with all 50 keys (down from 50).
    expect(deleteCalls).toHaveLength(1);
    expect(Array.isArray(deleteCalls[0])).toBe(true);
    expect((deleteCalls[0] as string[]).sort()).toEqual(orphanKeys.sort());

    const remaining = (await env.BLOBS.list()).objects.map((o) => o.key).sort();
    expect(remaining).toEqual(retainedKeys.sort());
  }, 30_000);

  it("is run by the scheduled handler on the first tick of an hour and logs truncation", async () => {
    const orphan = await strandOrphan();
    const later = new Date(Date.now() + ORPHAN_GRACE_MS + 2 * 3_600_000);
    later.setUTCMinutes(0, 0, 0);
    const offTick = new Date(later.getTime() + 10 * 60_000);

    const skipped = await runScheduledTasks({ DB: env.DB, BLOBS: env.BLOBS }, { now: offTick });
    expect(skipped.orphanedBlobsDeleted).toBeNull();
    expect(await objectExists(orphan)).toBe(true);

    const logs: Array<{ level: string; record: Record<string, unknown> }> = [];
    const logger = createLogger({}, (level, line) => {
      logs.push({ level, record: JSON.parse(line) as Record<string, unknown> });
    });

    const ran = await runScheduledTasks({ DB: env.DB, BLOBS: env.BLOBS }, { now: later, logger });
    expect(ran.orphanedBlobsDeleted).toBe(1);
    expect(await objectExists(orphan)).toBe(false);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "info",
        record: expect.objectContaining({
          event: "orphaned_blob_purge",
          objects: 1,
          scanned: 1,
          truncated: false,
        }),
      }),
    );
    expect(logs.some((entry) => entry.record.event === "orphaned_blob_purge_truncated")).toBe(
      false,
    );

    // Simulate a truncated bucket response to verify warning logging on truncation.
    const truncatedLogs: Array<{ level: string; record: Record<string, unknown> }> = [];
    const truncatedLogger = createLogger({}, (level, line) => {
      truncatedLogs.push({ level, record: JSON.parse(line) as Record<string, unknown> });
    });
    const fakeTruncatedBucket = {
      list: async () => ({
        objects: [],
        truncated: true,
        cursor: "next-page",
        delimitedPrefixes: [],
      }),
      delete: async () => {},
    } as unknown as R2Bucket;

    await runScheduledTasks(
      { DB: env.DB, BLOBS: fakeTruncatedBucket },
      { now: later, logger: truncatedLogger },
    );
    expect(truncatedLogs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        record: expect.objectContaining({
          event: "orphaned_blob_purge_truncated",
        }),
      }),
    );
  });
});
