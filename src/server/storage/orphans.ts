import { parseAnyTenantBlobKey, tenantBlobKey } from "./blobs.js";

/**
 * Orphan reconciliation for the private BLOBS bucket (issue #95).
 *
 * InboundEmailRepo.create() puts the object BEFORE inserting its row, and
 * deletes the object again if the insert fails. If that compensating delete
 * also fails (an R2 error, the isolate dying between the two), an encrypted
 * message is left that no row points at — and the retention sweeps only ever
 * find objects THROUGH rows, so it would stay forever. This sweep finds them
 * from the other side: it walks `tenants/*\/inbound-email/*`, asks D1 (via
 * the caller-supplied batch check, since storage/ may not query D1) which
 * canonical rows still name those keys, and deletes unreferenced keys in
 * batches.
 *
 * The grace period is what keeps this from racing a live create(): an object
 * younger than it may belong to a request whose INSERT has not landed yet.
 * A day is far longer than any request and far shorter than the retention
 * windows, so nothing is kept meaningfully longer than policy allows.
 */
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ORPHAN_SWEEP_MAX_PAGES = 5;
export const DEFAULT_ORPHAN_SWEEP_MAX_OBJECTS = 2000;
export const DEFAULT_ORPHAN_SWEEP_PAGE_SIZE = 500;

const R2_DELETE_BATCH_SIZE = 1000;

export type BlobReferenceCandidate = {
  householdId: string;
  id: string;
  key: string;
};

/**
 * Returns the subset of candidate keys for which D1 has row `id` in
 * `householdId` whose `raw_r2_key` is exactly `key`.
 */
export type BlobReferenceBatchCheck = (
  candidates: readonly BlobReferenceCandidate[],
) => Promise<ReadonlySet<string>>;

export type OrphanSweepOptions = {
  now?: Date;
  graceMs?: number;
  maxPages?: number;
  maxObjects?: number;
  pageSize?: number;
};

export type OrphanSweepStats = {
  scanned: number;
  deleted: number;
  skipped: number;
  truncated: boolean;
};

export async function sweepOrphanedInboundEmailBlobs(
  bucket: R2Bucket,
  findReferenced: BlobReferenceBatchCheck,
  {
    now = new Date(),
    graceMs = ORPHAN_GRACE_MS,
    maxPages = DEFAULT_ORPHAN_SWEEP_MAX_PAGES,
    maxObjects = DEFAULT_ORPHAN_SWEEP_MAX_OBJECTS,
    pageSize = DEFAULT_ORPHAN_SWEEP_PAGE_SIZE,
  }: OrphanSweepOptions = {},
): Promise<OrphanSweepStats> {
  const stats: OrphanSweepStats = { scanned: 0, deleted: 0, skipped: 0, truncated: false };
  if (maxPages <= 0 || maxObjects <= 0 || pageSize <= 0) return stats;

  const cutoff = now.getTime() - graceMs;
  let cursor: string | undefined;
  let pages = 0;
  let hasMore = false;

  while (pages < maxPages && stats.scanned < maxObjects) {
    const limit = Math.min(pageSize, maxObjects - stats.scanned);
    const page = await bucket.list({ prefix: "tenants/", cursor, limit });
    pages++;

    const candidates: BlobReferenceCandidate[] = [];
    for (const object of page.objects) {
      stats.scanned++;
      const parsed = parseAnyTenantBlobKey(object.key);
      if (!parsed || parsed.category !== "inbound-email") {
        // Not a canonical inbound-email key: never ours to judge or delete.
        stats.skipped++;
        continue;
      }
      if (object.uploaded.getTime() > cutoff) continue;
      candidates.push({
        householdId: parsed.householdId,
        id: parsed.id,
        key: object.key,
      });
    }

    if (candidates.length > 0) {
      const referenced = await findReferenced(candidates);
      const toDelete: string[] = [];
      for (const candidate of candidates) {
        if (referenced.has(candidate.key)) continue;
        toDelete.push(tenantBlobKey(candidate.householdId, "inbound-email", candidate.id));
      }
      for (let offset = 0; offset < toDelete.length; offset += R2_DELETE_BATCH_SIZE) {
        const chunk = toDelete.slice(offset, offset + R2_DELETE_BATCH_SIZE);
        await bucket.delete(chunk);
        stats.deleted += chunk.length;
      }
    }

    if (!page.truncated) {
      hasMore = false;
      break;
    }
    hasMore = true;
    cursor = page.cursor;
  }

  stats.truncated = hasMore;
  return stats;
}
