import type { FieldRef, HouseholdCipher } from "../crypto/envelope.js";

/**
 * The only door into the private BLOBS bucket (issue #95).
 *
 * tests/server/architecture.test.ts bans calling R2 bucket methods anywhere
 * outside src/server/storage/, so every object a household owns goes through
 * this class and therefore gets, without the caller having to remember any
 * of it:
 *
 *  1. a key of exactly `tenants/{householdId}/{category}/{id}`, where the
 *     household comes from the cipher (itself built from a validated
 *     HouseholdContext) — never from the caller;
 *  2. rejection of anything that could escape that prefix: `..`, `/`, `\`,
 *     percent-encoding, control characters, empty segments, unknown
 *     categories; and keys read back from D1 are re-parsed and must name
 *     THIS household before they are touched;
 *  3. sealing with the household DEK, AES-GCM AAD-bound to the household,
 *     category and id, before `put()` — so the bucket only ever holds
 *     ciphertext, and an object copied to another tenant's prefix (or another
 *     id) will not decrypt there.
 */

/** Every kind of object the bucket may hold. Extend deliberately. */
export const BLOB_CATEGORIES = ["inbound-email"] as const;
export type BlobCategory = (typeof BLOB_CATEGORIES)[number];

const PREFIX = "tenants";

/**
 * One path segment: starts alphanumeric (so never `.`/`..`), then
 * alphanumerics, `-` and `_` only. No `/`, `\`, `%`, `.`, whitespace or
 * control characters can appear, which is what makes traversal impossible
 * rather than merely filtered.
 */
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** A caller-supplied key, category or id that could escape the tenant prefix. */
export class BlobKeyError extends Error {}

function assertSegment(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || !SEGMENT_RE.test(value)) {
    throw new BlobKeyError(`Invalid blob ${name}`);
  }
}

function assertCategory(category: unknown): asserts category is BlobCategory {
  if (!(BLOB_CATEGORIES as readonly unknown[]).includes(category)) {
    throw new BlobKeyError("Unknown blob category");
  }
}

/** `tenants/{householdId}/{category}/{id}`, validated segment by segment. */
export function tenantBlobKey(householdId: string, category: BlobCategory, id: string): string {
  assertSegment("household id", householdId);
  assertCategory(category);
  assertSegment("id", id);
  return `${PREFIX}/${householdId}/${category}/${id}`;
}

/**
 * Parse a stored key back into its parts, refusing anything that is not
 * exactly the canonical shape for `householdId`. A key read from D1 is data,
 * and data can be wrong; this is what stops a tampered `raw_r2_key` pointing
 * one household at another's objects.
 */
export function parseTenantBlobKey(
  householdId: string,
  key: string,
): { category: BlobCategory; id: string } {
  if (typeof key !== "string") throw new BlobKeyError("Invalid blob key");
  const parts = key.split("/");
  if (parts.length !== 4 || parts[0] !== PREFIX) throw new BlobKeyError("Invalid blob key");
  const [, owner, category, id] = parts as [string, string, string, string];
  assertSegment("household id", owner);
  assertCategory(category);
  assertSegment("id", id);
  if (owner !== householdId) throw new BlobKeyError("Blob key belongs to another household");
  return { category, id };
}

/**
 * Parse a key without knowing its household in advance — for the orphan
 * sweep, which walks the whole bucket. Null for anything that is not exactly
 * canonical; the household it returns then binds every later operation.
 */
export function parseAnyTenantBlobKey(
  key: string,
): { householdId: string; category: BlobCategory; id: string } | null {
  const owner = typeof key === "string" ? key.split("/")[1] : undefined;
  if (owner === undefined) return null;
  try {
    return { householdId: owner, ...parseTenantBlobKey(owner, key) };
  } catch {
    return null;
  }
}

function blobRef(category: BlobCategory, id: string): FieldRef {
  return { table: `r2/${category}`, rowId: id, field: "body" };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class TenantBlobStore {
  /**
   * @param cipher the household cipher; its household id is the tenant. May
   *   be omitted only by callers that delete and never read or write — the
   *   retention cron, which has no reason to hold a DEK just to erase.
   */
  constructor(
    private readonly bucket: R2Bucket,
    readonly householdId: string,
    private readonly cipher?: HouseholdCipher,
  ) {
    assertSegment("household id", householdId);
    if (cipher && cipher.householdId !== householdId) {
      throw new BlobKeyError("Cipher and blob store disagree about the household");
    }
  }

  static forCipher(bucket: R2Bucket, cipher: HouseholdCipher): TenantBlobStore {
    return new TenantBlobStore(bucket, cipher.householdId, cipher);
  }

  key(category: BlobCategory, id: string): string {
    return tenantBlobKey(this.householdId, category, id);
  }

  /** Seal and store. Returns the object key, for the caller to record in D1. */
  async put(
    category: BlobCategory,
    id: string,
    data: Uint8Array<ArrayBuffer> | string,
  ): Promise<string> {
    const key = this.key(category, id);
    const bytes =
      typeof data === "string" ? (encoder.encode(data) as Uint8Array<ArrayBuffer>) : data;
    const sealed = await this.requireCipher().sealBytes(blobRef(category, id), bytes);
    await this.bucket.put(key, sealed, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { enc: "v2-dek" },
    });
    return key;
  }

  /** Fetch and open. Null when there is no such object. Throws if it will not decrypt. */
  async get(category: BlobCategory, id: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const key = this.key(category, id);
    const object = await this.bucket.get(key);
    if (!object) return null;
    const sealed = new Uint8Array(await object.arrayBuffer());
    return await this.requireCipher().openBytes(blobRef(category, id), sealed);
  }

  async getText(category: BlobCategory, id: string): Promise<string | null> {
    const bytes = await this.get(category, id);
    return bytes === null ? null : decoder.decode(bytes);
  }

  /** get() for a key read back from D1; refuses a key outside this tenant. */
  async getTextByKey(key: string): Promise<string | null> {
    const { category, id } = parseTenantBlobKey(this.householdId, key);
    return await this.getText(category, id);
  }

  async delete(category: BlobCategory, id: string): Promise<void> {
    await this.bucket.delete(this.key(category, id));
  }

  /** delete() for a key read back from D1; refuses a key outside this tenant. */
  async deleteByKey(key: string): Promise<void> {
    const { category, id } = parseTenantBlobKey(this.householdId, key);
    await this.delete(category, id);
  }

  private requireCipher(): HouseholdCipher {
    if (!this.cipher) throw new Error("This blob store was opened for deletion only");
    return this.cipher;
  }
}
