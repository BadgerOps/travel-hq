import { DataKey, TripCipher, tripDekWrapAad } from "../crypto/envelope.js";
import type { DataKeySource, Keyring } from "../crypto/envelope.js";

type TripKeyRow = { version: number; kek_id: string; wrapped_dek: string };

/**
 * The D1 side of the per-trip data key (issue #96): one random 256-bit DEK per
 * trip, wrapped under the server KEK with AAD bound to the trip id, created on
 * first need.
 *
 * Like HouseholdKeyStore this is infrastructure, not a TenantRepo: callers are
 * the collaboration-aware repositories, which have ALREADY authorized the
 * caller for `tripId` (and pinned their context to it) before asking for a
 * cipher. There is no input here that widens the trip.
 *
 * The trip key protects only confirmation numbers an owner household has
 * explicitly shared; it never wraps, derives from, or is derived from any
 * household DEK.
 */
export class TripKeyStore implements DataKeySource {
  private readonly cache = new Map<number, Promise<DataKey>>();
  private row: Promise<DataKey> | undefined;

  constructor(
    private readonly db: D1Database,
    private readonly tripId: string,
    private readonly kek: Keyring,
  ) {}

  async active(): Promise<DataKey> {
    this.row ??= this.loadOrProvision().catch((err: unknown) => {
      this.row = undefined;
      throw err;
    });
    return await this.row;
  }

  async byVersion(version: number): Promise<DataKey> {
    let pending = this.cache.get(version);
    if (!pending) {
      const source = this.row;
      const promise: Promise<DataKey> = (source ?? this.existing())
        .then((key) => {
          if (!key || key.version !== version) {
            throw new Error(`No trip data key version ${version}`);
          }
          this.row ??= Promise.resolve(key);
          return key;
        })
        .catch((err: unknown) => {
          if (this.cache.get(version) === promise) {
            this.cache.delete(version);
          }
          throw err;
        });
      pending = promise;
      this.cache.set(version, pending);
    }
    return await pending;
  }

  private async existing(): Promise<DataKey | null> {
    const row = await this.read();
    return row ? await this.unwrap(row) : null;
  }

  private async read(): Promise<TripKeyRow | null> {
    return await this.db
      .prepare("SELECT version, kek_id, wrapped_dek FROM trip_key WHERE trip_id = ?")
      .bind(this.tripId)
      .first<TripKeyRow>();
  }

  private async unwrap(row: TripKeyRow): Promise<DataKey> {
    const raw = await this.kek.unwrapDek(
      row.kek_id,
      row.wrapped_dek,
      tripDekWrapAad(this.tripId, row.version),
    );
    return await DataKey.fromBytes(row.version, raw);
  }

  private async loadOrProvision(): Promise<DataKey> {
    const found = await this.read();
    if (found) return await this.unwrap(found);
    const dek = crypto.getRandomValues(new Uint8Array(32));
    const { kekId, wrapped } = await this.kek.wrapDek(dek, tripDekWrapAad(this.tripId, 1));
    await this.db
      .prepare(
        `INSERT INTO trip_key (trip_id, version, kek_id, wrapped_dek, created_at)
         SELECT ?, 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM trip WHERE id = ?)
         ON CONFLICT (trip_id) DO NOTHING`,
      )
      .bind(this.tripId, kekId, wrapped, new Date().toISOString(), this.tripId)
      .run();
    // Re-read: a concurrent request may have provisioned first, and theirs wins.
    const row = await this.read();
    if (!row) throw new Error("Trip data key could not be provisioned");
    return await this.unwrap(row);
  }
}

/** The cipher for one trip's shared confirmation numbers. */
export function tripCipher(db: D1Database, tripId: string, kek: Keyring): TripCipher {
  return new TripCipher(tripId, new TripKeyStore(db, tripId, kek));
}
