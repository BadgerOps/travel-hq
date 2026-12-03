import { ConflictError, NotFoundError, TenantRepo, ValidationError } from "./base.js";
import { normalizeHouseholdName } from "./account.js";

export type Household = { id: string; name: string };

/**
 * The `household` row itself (#92): read by any member, renamed or deleted
 * only by an owner.
 *
 * `household` has no `household_id` column -- its `id` IS the tenant -- so
 * the statements go through the unscoped helpers, pinned to the context's
 * household id, never to an argument.
 */
export class HouseholdRepo extends TenantRepo {
  async current(): Promise<Household> {
    const [row] = await this.unscoped<Household>(
      "the household row is keyed by its own id, which is the caller's context household",
      "SELECT id, name FROM household WHERE id = ?",
      this.ctx.householdId,
    );
    if (!row) throw new NotFoundError("Household not found");
    return row;
  }

  async rename(name: string): Promise<Household> {
    this.requireOwner("Only household owners may rename the household");
    const normalized = normalizeHouseholdName(name);
    await this.unscopedRun(
      "the household row is keyed by its own id, which is the caller's context household",
      "UPDATE household SET name = ? WHERE id = ?",
      normalized,
      this.ctx.householdId,
    );
    return this.current();
  }

  /**
   * Deletes the household and, through ON DELETE CASCADE, everything it owns
   * -- including its `household_key` rows, which crypto-shreds every sealed
   * D1 field and R2 blob it ever wrote (#95): the ciphertext that survives in
   * a backup or an un-swept bucket object is unreadable without that DEK.
   *
   * The caller must type the household's current name. A delete is not
   * undoable, and an owner of two households must not be able to delete the
   * wrong one because the switcher was on the other.
   *
   * The forward address is cleared FIRST, inside the same batch, so 0022's
   * trigger tombstones it in retired_forward_address: mail still in flight to
   * a deleted household's address is refused, never routed to a future
   * claimant.
   */
  async delete(confirmName: string): Promise<void> {
    this.requireOwner("Only household owners may delete the household");
    const current = await this.current();
    if (confirmName.trim() !== current.name) {
      throw new ValidationError("Type the household's name exactly to confirm deleting it");
    }
    // #96: the cascade would also destroy OTHER households' bookings and
    // decision options on this household's trips -- including private ones
    // and ones kept after a collaborator left. Both statements carry the same
    // predicate, so while any foreign-owned item remains neither runs: the
    // forward address is not retired, nothing is deleted, and the caller gets
    // a 409 (same rule as deleting a single trip).
    const noForeignItems = `
      NOT EXISTS (SELECT 1 FROM trip t JOIN booking b ON b.trip_id = t.id
                   WHERE t.household_id = ? AND b.owner_household_id <> t.household_id)
      AND NOT EXISTS (SELECT 1 FROM trip t JOIN decision_group g ON g.trip_id = t.id
                        JOIN decision_option o ON o.group_id = g.id
                       WHERE t.household_id = ? AND o.owner_household_id <> t.household_id)`;
    const id = this.ctx.householdId;
    const results = await this.unscopedBatchRun(
      "deleting the caller's own household by its id; forward-address retirement must land in the same transaction",
      [
        {
          sql: `UPDATE household_settings SET forward_address = NULL WHERE household_id = ? AND ${noForeignItems}`,
          params: [id, id, id],
        },
        { sql: `DELETE FROM household WHERE id = ? AND ${noForeignItems}`, params: [id, id, id] },
      ],
    );
    if ((results[1]?.meta?.changes ?? 0) === 0) {
      throw new ConflictError(
        "Another household still has bookings or options on one of this household's trips, so it can't be deleted. " +
          "Ask them to remove their items first.",
      );
    }
  }
}
