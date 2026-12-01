import { TenantBlobStore, parseAnyTenantBlobKey } from "./blobs.js";

/**
 * Orphan reconciliation for the private BLOBS bucket (issue #95).
 *
 * InboundEmailRepo.create() puts the object BEFORE inserting its row, and
 * deletes the object again if the insert fails. If that compensating delete
 * also fails (an R2 error, the isolate dying between the two), an encrypted
 * message is left that no row points at — and the retention sweeps only ever
 * find objects THROUGH rows, so it would stay forever. This sweep finds them
 * from the other side: it walks `tenants/*\/inbound-email/*`, asks D1 (via
 * the caller-supplied check, since storage/ may not query D1) whether the
 * canonical row still names exactly that key, and deletes it if not.
 *
 * The grace period is what keeps this from racing a live create(): an object
 * younger than it may belong to a request whose INSERT has not landed yet.
 * A day is far longer than any request and far shorter than the retention
 * windows, so nothing is kept meaningfully longer than policy allows.
 */
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

/** True when D1 has row `id` in `householdId` whose raw_r2_key is exactly `key`. */
export type BlobReferenceCheck = (householdId: string, id: string, key: string) => Promise<boolean>;

export type OrphanSweepStats = { scanned: number; deleted: number; skipped: number };

export async function sweepOrphanedInboundEmailBlobs(
  bucket: R2Bucket,
  isReferenced: BlobReferenceCheck,
  { now = new Date(), graceMs = ORPHAN_GRACE_MS }: { now?: Date; graceMs?: number } = {},
): Promise<OrphanSweepStats> {
  const stats: OrphanSweepStats = { scanned: 0, deleted: 0, skipped: 0 };
  const cutoff = now.getTime() - graceMs;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: "tenants/", cursor });
    for (const object of page.objects) {
      stats.scanned++;
      const parsed = parseAnyTenantBlobKey(object.key);
      if (!parsed || parsed.category !== "inbound-email") {
        // Not a canonical inbound-email key: never ours to judge or delete.
        stats.skipped++;
        continue;
      }
      if (object.uploaded.getTime() > cutoff) continue;
      if (await isReferenced(parsed.householdId, parsed.id, object.key)) continue;
      await new TenantBlobStore(bucket, parsed.householdId).delete(parsed.category, parsed.id);
      stats.deleted++;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return stats;
}
