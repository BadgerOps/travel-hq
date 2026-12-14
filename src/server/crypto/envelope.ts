const FORMAT = "v1";
const IV_BYTES = 12;

function bytesToB64url(bytes: Uint8Array<ArrayBuffer>): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Explicit `<ArrayBuffer>` generics below: a bare `Uint8Array` type
// annotation resolves to `Uint8Array<ArrayBufferLike>` (which includes
// SharedArrayBuffer), and workerd's `BufferSource` (from
// @cloudflare/workers-types) only accepts views backed by a concrete
// `ArrayBuffer`. Pinning the parameter keeps these values assignable
// directly to `crypto.subtle.importKey`/`encrypt`/`decrypt` without casts.
function b64urlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class Keyring {
  private readonly importedKeys = new Map<string, Promise<CryptoKey>>();

  constructor(
    private readonly activeKeyId: string,
    private readonly keys: Record<string, Uint8Array<ArrayBuffer>>,
  ) {
    if (!keys[activeKeyId]) {
      throw new Error(`Active key "${activeKeyId}" is not present in the keyring`);
    }
    for (const [id, key] of Object.entries(keys)) {
      if (key.length !== 32) {
        throw new Error(`Key "${id}" must be 32 bytes, got ${key.length}`);
      }
    }
  }

  private async importKey(id: string): Promise<CryptoKey> {
    let pending = this.importedKeys.get(id);
    if (!pending) {
      // Workers have no node:crypto; a raw AES-GCM key is non-extractable and
      // used only for encrypt/decrypt. Memoized per key id; rejected promises
      // are evicted so transient failures never poison later operations.
      pending = crypto.subtle
        .importKey("raw", this.keys[id]!, "AES-GCM", false, ["encrypt", "decrypt"])
        .catch((err: unknown) => {
          if (this.importedKeys.get(id) === pending) {
            this.importedKeys.delete(id);
          }
          throw err;
        });
      this.importedKeys.set(id, pending);
    }
    return await pending;
  }

  async encrypt(plaintext: string): Promise<string> {
    const key = await this.importKey(this.activeKeyId);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    // WebCrypto AES-GCM returns ciphertext WITH the auth tag appended.
    const ctAndTag = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        key,
        new TextEncoder().encode(plaintext),
      ),
    );
    return [FORMAT, this.activeKeyId, bytesToB64url(iv), bytesToB64url(ctAndTag)].join(".");
  }

  async decrypt(envelope: string): Promise<string> {
    const parts = envelope.split(".");
    if (parts.length !== 4 || parts[0] !== FORMAT) {
      throw new Error("Malformed encryption envelope");
    }
    const [, keyId, ivB64, ctB64] = parts as [string, string, string, string];
    if (!this.keys[keyId]) {
      throw new Error(`Cannot decrypt: unknown key id "${keyId}"`);
    }
    const key = await this.importKey(keyId);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64urlToBytes(ivB64) },
      key,
      b64urlToBytes(ctB64),
    );
    return new TextDecoder().decode(plaintext);
  }

  /** The key id new wraps are made under (the last line of the secret). */
  get activeId(): string {
    return this.activeKeyId;
  }

  /**
   * Wrap a household data key under the active KEK. `aad` binds the wrap to
   * the household and DEK version it belongs to, so a wrapped DEK copied onto
   * another household's row refuses to unwrap there.
   */
  async wrapDek(
    dek: Uint8Array<ArrayBuffer>,
    aad: string,
  ): Promise<{ kekId: string; wrapped: string }> {
    const key = await this.importKey(this.activeKeyId);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, key, dek),
    );
    return { kekId: this.activeKeyId, wrapped: `${bytesToB64url(iv)}.${bytesToB64url(ct)}` };
  }

  /** Inverse of wrapDek(). Throws on an unknown KEK id, wrong AAD, or tampering. */
  async unwrapDek(kekId: string, wrapped: string, aad: string): Promise<Uint8Array<ArrayBuffer>> {
    if (!this.keys[kekId]) {
      throw new Error(`Cannot unwrap data key: unknown key id "${kekId}"`);
    }
    const parts = wrapped.split(".");
    if (parts.length !== 2) throw new Error("Malformed wrapped data key");
    const key = await this.importKey(kekId);
    const dek = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64urlToBytes(parts[0]!), additionalData: utf8(aad) },
        key,
        b64urlToBytes(parts[1]!),
      ),
    );
    if (dek.length !== 32) throw new Error("Unwrapped data key is not 32 bytes");
    return dek;
  }
}

function utf8(s: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;
}

// ---------------------------------------------------------------------------
// v2: per-household data keys (DEK) wrapped by the server ring (KEK), with
// every ciphertext bound by AES-GCM additional authenticated data to the
// household, table, row and field it was written for. Issue #95.
// ---------------------------------------------------------------------------

const FORMAT_V2 = "v2";

/** Where a sealed value lives. Every part is bound into the v2 AAD. */
export type FieldRef = { table: string; rowId: string; field: string };

/**
 * AAD components may not contain the separators the AAD string is built from
 * (`|` and `:`), or two different (table, row, field) triples could serialize
 * to the same bytes and a ciphertext could be replayed between them. Ids in
 * this codebase are UUIDs and identifiers are snake_case, so this costs
 * nothing real.
 */
const AAD_PART_RE = /^[A-Za-z0-9_\-./]+$/;

function assertAadPart(name: string, value: string): void {
  if (typeof value !== "string" || !AAD_PART_RE.test(value)) {
    throw new Error(`Invalid ${name} for encryption context`);
  }
}

/** `v2|household:<id>|<table>:<rowId>:<field>` — the exact AAD for a v2 field. */
export function fieldAad(householdId: string, ref: FieldRef): string {
  assertAadPart("household id", householdId);
  assertAadPart("table", ref.table);
  assertAadPart("row id", ref.rowId);
  assertAadPart("field", ref.field);
  return `${FORMAT_V2}|household:${householdId}|${ref.table}:${ref.rowId}:${ref.field}`;
}

/** The AAD a KEK wrap of a household DEK is bound to. */
export function dekWrapAad(householdId: string, version: number): string {
  assertAadPart("household id", householdId);
  return `dek|household:${householdId}|version:${version}`;
}

/** True when a stored value is a v2 (household DEK) envelope. */
export function isV2Envelope(stored: string): boolean {
  return stored.startsWith(`${FORMAT_V2}.`);
}

/**
 * Binary v2 blob layout (R2 objects, where base64 would cost a third more
 * storage on up-to-a-megabyte messages):
 *
 *   bytes 0-1   ASCII "v2"
 *   bytes 2-5   DEK version, big-endian uint32
 *   bytes 6-17  AES-GCM IV
 *   bytes 18-   ciphertext with the 16-byte tag appended
 */
const BLOB_MAGIC = [0x76, 0x32] as const;
const BLOB_HEADER_BYTES = 2 + 4 + IV_BYTES;

/** One unwrapped household DEK. Non-extractable once imported. */
export class DataKey {
  private constructor(
    readonly version: number,
    private readonly key: CryptoKey,
  ) {}

  static async fromBytes(version: number, raw: Uint8Array<ArrayBuffer>): Promise<DataKey> {
    if (!Number.isInteger(version) || version < 1)
      throw new Error("DEK version must be a positive integer");
    if (raw.length !== 32) throw new Error(`DEK must be 32 bytes, got ${raw.length}`);
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    return new DataKey(version, key);
  }

  async sealBytes(
    aad: string,
    plaintext: Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: utf8(aad) },
        this.key,
        plaintext,
      ),
    );
    const out = new Uint8Array(BLOB_HEADER_BYTES + ct.length);
    out[0] = BLOB_MAGIC[0];
    out[1] = BLOB_MAGIC[1];
    new DataView(out.buffer).setUint32(2, this.version);
    out.set(iv, 6);
    out.set(ct, BLOB_HEADER_BYTES);
    return out;
  }

  async openBytes(aad: string, sealed: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    const { version, iv, ct } = parseSealedBlob(sealed);
    if (version !== this.version) throw new Error("Sealed blob names a different DEK version");
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, this.key, ct),
    );
  }

  async seal(aad: string, plaintext: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: utf8(aad) },
        this.key,
        utf8(plaintext),
      ),
    );
    return [FORMAT_V2, String(this.version), bytesToB64url(iv), bytesToB64url(ct)].join(".");
  }

  async open(aad: string, envelope: string): Promise<string> {
    const { version, iv, ct } = parseV2Envelope(envelope);
    if (version !== this.version) throw new Error("Envelope names a different DEK version");
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: utf8(aad) },
      this.key,
      ct,
    );
    return new TextDecoder().decode(plaintext);
  }
}

function parseV2Envelope(envelope: string): {
  version: number;
  iv: Uint8Array<ArrayBuffer>;
  ct: Uint8Array<ArrayBuffer>;
} {
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== FORMAT_V2 || !/^[1-9][0-9]{0,8}$/.test(parts[1]!)) {
    throw new Error("Malformed encryption envelope");
  }
  return { version: Number(parts[1]), iv: b64urlToBytes(parts[2]!), ct: b64urlToBytes(parts[3]!) };
}

function parseSealedBlob(sealed: Uint8Array<ArrayBuffer>): {
  version: number;
  iv: Uint8Array<ArrayBuffer>;
  ct: Uint8Array<ArrayBuffer>;
} {
  if (
    sealed.length < BLOB_HEADER_BYTES + 16 ||
    sealed[0] !== BLOB_MAGIC[0] ||
    sealed[1] !== BLOB_MAGIC[1]
  ) {
    throw new Error("Malformed sealed blob");
  }
  const version = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength).getUint32(2);
  return {
    version,
    iv: sealed.slice(6, BLOB_HEADER_BYTES),
    ct: sealed.slice(BLOB_HEADER_BYTES),
  };
}

/**
 * Where a HouseholdCipher gets its DEKs. Implemented against D1 by
 * src/server/repos/household-key.ts (the only layer allowed to query D1), and
 * trivially by tests.
 */
export interface DataKeySource {
  /** The DEK new data is sealed under, provisioning one if none exists yet. */
  active(): Promise<DataKey>;
  /** A specific DEK version, for opening something sealed earlier. */
  byVersion(version: number): Promise<DataKey>;
}

/**
 * The one object a repository seals and opens household data through.
 *
 * - seal() always writes v2: DEK-encrypted, AAD-bound to household + table +
 *   row + field.
 * - open() reads v2 under the same binding, and reads legacy `v1.` envelopes
 *   transparently through the KEK ring (v1 carries no AAD; that is the very
 *   weakness v2 exists to fix, and it is retained read-only for data written
 *   before #95).
 */
export class HouseholdCipher {
  constructor(
    readonly householdId: string,
    private readonly kek: Keyring,
    private readonly keys: DataKeySource,
  ) {
    assertAadPart("household id", householdId);
  }

  async seal(ref: FieldRef, plaintext: string): Promise<string> {
    const aad = fieldAad(this.householdId, ref);
    return await (await this.keys.active()).seal(aad, plaintext);
  }

  async open(ref: FieldRef, stored: string): Promise<string> {
    // `return await` throughout: a bare returned promise defers adoption to a
    // later microtask, which workerd's rejection tracker reports as unhandled
    // even when the caller catches (see InboundEmailRepo.markExtracted).
    if (isTripEnvelope(stored))
      throw new Error("Trip-sealed value cannot be opened with a household key");
    if (!isV2Envelope(stored)) return await this.kek.decrypt(stored);
    const aad = fieldAad(this.householdId, ref);
    const { version } = parseV2Envelope(stored);
    return await (await this.keys.byVersion(version)).open(aad, stored);
  }

  /**
   * Seal bytes for object storage, bound to the same household/table/row/
   * field AAD as a column value. TenantBlobStore passes
   * `{ table: "r2/<category>", rowId: <id>, field: "body" }`.
   */
  async sealBytes(
    ref: FieldRef,
    plaintext: Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const aad = fieldAad(this.householdId, ref);
    return await (await this.keys.active()).sealBytes(aad, plaintext);
  }

  async openBytes(
    ref: FieldRef,
    sealed: Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const aad = fieldAad(this.householdId, ref);
    const { version } = parseSealedBlob(sealed);
    return await (await this.keys.byVersion(version)).openBytes(aad, sealed);
  }
}

// ---------------------------------------------------------------------------
// t1: per-TRIP data keys (issue #96). Used for exactly one thing: the
// confirmation number of a booking whose owner household explicitly set it to
// `shared` + `share_confirmation`. A trip DEK is independent of every household
// DEK (never derived from one, never wrapping one), so sharing a value with
// the other households on a trip exposes that value and nothing else.
// ---------------------------------------------------------------------------

const FORMAT_TRIP = "t1";

/** `t1|trip:<tripId>|<table>:<rowId>:<field>` -- the exact AAD for a trip-sealed field. */
export function tripFieldAad(tripId: string, ref: FieldRef): string {
  assertAadPart("trip id", tripId);
  assertAadPart("table", ref.table);
  assertAadPart("row id", ref.rowId);
  assertAadPart("field", ref.field);
  return `${FORMAT_TRIP}|trip:${tripId}|${ref.table}:${ref.rowId}:${ref.field}`;
}

/** The AAD a KEK wrap of a trip DEK is bound to. Distinct prefix from dekWrapAad. */
export function tripDekWrapAad(tripId: string, version: number): string {
  assertAadPart("trip id", tripId);
  return `tdek|trip:${tripId}|version:${version}`;
}

/** True when a stored value was sealed under a trip DEK. */
export function isTripEnvelope(stored: string): boolean {
  return stored.startsWith(`${FORMAT_TRIP}.`);
}

/**
 * Seals/opens values under one trip's DEK. Refuses anything that is not a
 * `t1.` envelope: a household-sealed (`v1.`/`v2.`) value is never readable
 * through a trip cipher, which is what makes "un-share" a real revocation.
 */
export class TripCipher {
  constructor(
    readonly tripId: string,
    private readonly keys: DataKeySource,
  ) {
    assertAadPart("trip id", tripId);
  }

  async seal(ref: FieldRef, plaintext: string): Promise<string> {
    const sealed = await (await this.keys.active()).seal(tripFieldAad(this.tripId, ref), plaintext);
    // DataKey.seal writes the v2 framing; re-label it so the two key spaces
    // can never be confused by a reader.
    return `${FORMAT_TRIP}${sealed.slice(FORMAT_V2.length)}`;
  }

  async open(ref: FieldRef, stored: string): Promise<string> {
    if (!isTripEnvelope(stored)) throw new Error("Not a trip-sealed value");
    const asV2 = `${FORMAT_V2}${stored.slice(FORMAT_TRIP.length)}`;
    const { version } = parseV2Envelope(asV2);
    return await (await this.keys.byVersion(version)).open(tripFieldAad(this.tripId, ref), asV2);
  }
}

/**
 * A fixed-width stand-in for a value too short to safely mask by trailing
 * characters. Carries no plaintext at all — every character is the mask
 * glyph — so it can't be told apart from another short secret of a
 * different length or content.
 */
const FULLY_MASKED = "••••••••";

/**
 * Mask a plaintext value for display. Never pass an envelope to this.
 *
 * Values of 4 characters or fewer are masked in full: `plaintext.slice(-4)`
 * on a 4-character (or shorter) value would echo back the *entire* secret
 * with a decorative prefix, which is not masking at all. Hotel and
 * car-rental confirmation codes are frequently exactly this short.
 */
export function mask(plaintext: string | null): string | null {
  if (plaintext === null) return null;
  if (plaintext.length <= 4) return FULLY_MASKED;
  return `••••${plaintext.slice(-4)}`;
}

/**
 * The character `mask()` composes its output from: U+2022 BULLET. It appears
 * in no real passport, Known Traveler, redress, or confirmation number.
 */
export const MASK_GLYPH = "•";

/**
 * Refuses a value that is plainly a masked display string being handed back
 * as if it were plaintext. Encrypting `••••2119` over a real passport number
 * destroys it silently, with a 200 response and a UI that looks correct;
 * there is no undo and no plaintext copy anywhere.
 *
 * This lives beside `mask()` rather than in one repository because `person`
 * is not the only table at risk: `BookingRepo`'s `toBooking()` masks
 * `confirmationNumber` with the same helper, so the same round-trip bug is
 * available there the moment a component reconstructs a booking body from a
 * list response. One glyph, one guard, one file — they cannot drift apart.
 *
 * It throws a plain `Error`; the repository layer is what turns it into a
 * `ValidationError` (400), because `crypto/` sits below the repo layer and
 * must not import from it.
 */
export function assertNotMasked(field: string, value: string): void {
  if (value.includes(MASK_GLYPH)) {
    throw new Error(
      `${field} looks like a masked placeholder rather than a real value. ` +
        `Omit the field to leave it unchanged, or send null to clear it.`,
    );
  }
}

const MAX_KEYRING_CACHE_ENTRIES = 4;
const keyringCache = new Map<string, Keyring>();

/**
 * Load the keyring from a secret string (a Workers secret value, not a file).
 * Contains base64 keys, one per line, as `<key_id> <base64-32-bytes>`. The
 * last non-comment line is the active key.
 *
 * Results are cached per isolate in a small bounded LRU map keyed by the raw
 * secret string so warm requests reuse both the parsed `Keyring` and its
 * memoized `CryptoKey` objects while rotated secrets miss immediately.
 * Tradeoff: after a secret rotation, up to `MAX_KEYRING_CACHE_ENTRIES` (4)
 * previous `ENCRYPTION_KEY` strings and their parsed keyrings stay in a warm
 * isolate's memory until evicted or the isolate is recycled.
 */
export function loadKeyring(contents: string): Keyring {
  const cached = keyringCache.get(contents);
  if (cached) {
    keyringCache.delete(contents);
    keyringCache.set(contents, cached);
    return cached;
  }

  const lines = contents
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (lines.length === 0) {
    throw new Error("Encryption key secret contains no keys");
  }

  const keys: Record<string, Uint8Array<ArrayBuffer>> = {};
  let activeKeyId = "";
  for (const line of lines) {
    const [id, b64] = line.split(/\s+/);
    if (!id || !b64) throw new Error("Malformed key line in encryption key secret");
    keys[id] = b64ToBytes(b64);
    activeKeyId = id;
  }
  const ring = new Keyring(activeKeyId, keys);

  if (keyringCache.size >= MAX_KEYRING_CACHE_ENTRIES) {
    const oldest = keyringCache.keys().next().value;
    if (oldest !== undefined) keyringCache.delete(oldest);
  }
  keyringCache.set(contents, ring);
  return ring;
}
