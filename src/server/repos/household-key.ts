import { DataKey, HouseholdCipher, dekWrapAad } from "../crypto/envelope.js";
import type { DataKeySource, Keyring } from "../crypto/envelope.js";

type KeyRow = { version: number; kek_id: string; wrapped_dek: string };

/**
 * The D1 side of the two-tier key hierarchy (issue #95): loads a household's
 * wrapped DEKs from `household_key`, unwraps them with the server KEK ring,
 * and provisions the first one on demand.
 *
 * Not a TenantRepo, deliberately. Provisioning is infrastructure, not a
 * household data write: a viewer editing their own person row (roleExemptRun)
 * and the email ingest handler (no user at all) both need a DEK to seal with,
 * and neither should be refused by the role gate. Every statement below is
 * nevertheless pinned to `this.householdId`, which the caller takes from an
 * already-validated HouseholdContext — there is no input that widens it.
 * It lives under repos/ because that is the only layer the architecture test
 * lets prepare SQL.
 *
 * Cached per instance: one request seals and opens many fields, and each
 * unwrap is an AES-GCM operation plus a D1 round trip.
 */
export class HouseholdKeyStore implements DataKeySource {
  private readonly cache = new Map<number, Promise<DataKey>>();
  private activeVersion: Promise<number> | undefined;

  constructor(
    private readonly db: D1Database,
    private readonly householdId: string,
    private readonly kek: Keyring,
  ) {}

  async active(): Promise<DataKey> {
    this.activeVersion ??= this.resolveActiveVersion().catch((err: unknown) => {
      this.activeVersion = undefined;
      throw err;
    });
    return await this.byVersion(await this.activeVersion);
  }

  byVersion(version: number): Promise<DataKey> {
    let pending = this.cache.get(version);
    if (!pending) {
      pending = this.load(version).catch((err: unknown) => {
        // Do not cache a failure: a transient D1 error must not poison every
        // later open in this request.
        this.cache.delete(version);
        throw err;
      });
      this.cache.set(version, pending);
    }
    return pending;
  }

  private async resolveActiveVersion(): Promise<number> {
    const existing = await this.latest();
    if (existing) return existing.version;
    await this.provision(1);
    // Re-read rather than trusting our own insert: a concurrent request may
    // have provisioned first, and ON CONFLICT DO NOTHING means THEIR key is
    // the one that exists. Everybody converges on the stored row.
    const row = await this.latest();
    if (!row) throw new Error("Household data key disappeared immediately after provisioning");
    return row.version;
  }

  private async latest(): Promise<KeyRow | null> {
    return this.db
      .prepare(
        `SELECT version, kek_id, wrapped_dek FROM household_key
          WHERE household_id = ? ORDER BY version DESC LIMIT 1`,
      )
      .bind(this.householdId)
      .first<KeyRow>();
  }

  private async provision(version: number): Promise<void> {
    const dek = crypto.getRandomValues(new Uint8Array(32));
    const { kekId, wrapped } = await this.kek.wrapDek(dek, dekWrapAad(this.householdId, version));
    await this.db
      .prepare(
        `INSERT INTO household_key (household_id, version, kek_id, wrapped_dek, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (household_id, version) DO NOTHING`,
      )
      .bind(this.householdId, version, kekId, wrapped, new Date().toISOString())
      .run();
  }

  private async load(version: number): Promise<DataKey> {
    const row = await this.db
      .prepare(
        `SELECT version, kek_id, wrapped_dek FROM household_key
          WHERE household_id = ? AND version = ?`,
      )
      .bind(this.householdId, version)
      .first<KeyRow>();
    if (!row) throw new Error(`No data key version ${version} for this household`);
    const raw = await this.kek.unwrapDek(
      row.kek_id,
      row.wrapped_dek,
      dekWrapAad(this.householdId, row.version),
    );
    return await DataKey.fromBytes(row.version, raw);
  }
}

/**
 * A prepared INSERT of a brand-new household's first DEK, for callers that
 * must create the household and its key in ONE `db.batch()` (signup, invite
 * redemption). The DEK is generated and wrapped here, before the batch, so the
 * batch itself is pure SQL and either every row lands or none does -- there is
 * never a household that exists without a key, or a key without a household.
 *
 * `guard` is an optional SQL predicate (with its own params) the insert is
 * conditioned on, e.g. "the invite was claimed by this batch".
 */
export async function initialHouseholdKeyStatement(
  db: D1Database,
  householdId: string,
  kek: Keyring,
  now: string,
  guard?: { sql: string; params: unknown[] },
): Promise<D1PreparedStatement> {
  const dek = crypto.getRandomValues(new Uint8Array(32));
  const { kekId, wrapped } = await kek.wrapDek(dek, dekWrapAad(householdId, 1));
  return db
    .prepare(
      `INSERT INTO household_key (household_id, version, kek_id, wrapped_dek, created_at)
       SELECT ?, 1, ?, ?, ? WHERE ${guard ? guard.sql : "1"}`,
    )
    .bind(householdId, kekId, wrapped, now, ...((guard?.params ?? []) as never[]));
}

/** The HouseholdCipher for one household, backed by its `household_key` rows. */
export function householdCipher(
  db: D1Database,
  householdId: string,
  kek: Keyring,
): HouseholdCipher {
  return new HouseholdCipher(householdId, kek, new HouseholdKeyStore(db, householdId, kek));
}
