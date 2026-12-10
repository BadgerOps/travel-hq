import { TenantRepo, NotFoundError, householdRoleOf } from "./base.js";

export type TripRollup = {
  bookedCents: number;
  plannedCents: number;
  totalCents: number;
  /**
   * Count of `draft` bookings excluded from `totalCents`. Draft/cancelled
   * exclusion from the total is the recorded decision (an unreviewed parsed
   * email must not move the stated cost) — this field exists so a client can
   * disclose the exclusion instead of silently showing a total that doesn't
   * sum to the visible rows. Cancelled bookings aren't counted here: they
   * don't render as a row on Overview at all (it filters them out before
   * OverviewTab ever sees them), so there is nothing for their exclusion to
   * look inconsistent with.
   */
  draftCount: number;
  /**
   * `balance` is the household's available points in that program, summed
   * over the card portfolio (card.points_balance) — null when no card carries
   * the program. Program-level on purpose: a booking records points_program,
   * not which card paid, so per-card attribution would be invented data (see
   * the card-perks design spec). Optional in the type so pre-cards client
   * fixtures remain valid; the server always includes it.
   */
  points: { program: string; used: number; balance?: number | null }[];
  /**
   * Cross-household collaboration (#96). Every figure above is YOUR
   * household's: the bookings the caller's household owns on this trip.
   * `shared` is the spend OTHER households on the trip explicitly opted to
   * share (visibility = shared AND share_cost). A private booking, or a
   * shared one whose owner kept its cost to itself, never contributes to
   * either -- not even as a count. Optional in the type for older fixtures.
   */
  shared?: {
    bookedCents: number;
    plannedCents: number;
    totalCents: number;
    households: { householdId: string; householdName: string | null; totalCents: number }[];
  };
};

export class RollupRepo extends TenantRepo {
  /** Splits own vs. explicitly shared spend and pins a collaborator to its trip (#96). */
  static override readonly collaborationAware = true;

  /**
   * Cost and points totals for one trip. Draft and cancelled bookings are
   * excluded — an unreviewed parsed email must not move the stated cost.
   *
   * Existence-checks the trip first, the same way BookingRepo.listByTrip
   * does (I5). Without it "this trip does not exist" and "this trip has no
   * bookings" are both `200 {totalCents: 0}`, so a stale or mistyped trip id
   * renders as a real, empty trip — and the sibling /bookings call in
   * TripDetail's Promise.all 404s on the identical id, leaving the page in
   * two contradictory states at once.
   */
  async forTrip(tripId: string): Promise<TripRollup> {
    this.assertCollaborationTrip(tripId);
    const caller = this.callerHouseholdId;
    const trip = await this.get<{ id: string }>(
      "SELECT id FROM trip WHERE {scope} AND id = ?2",
      tripId,
    );
    if (!trip) throw new NotFoundError("Trip not found in this household");

    const costs = await this.all<{ status: string; total: number }>(
      `SELECT status, COALESCE(SUM(cost_cents), 0) AS total
         FROM booking
        WHERE {scope} AND trip_id = ?2 AND owner_household_id = ?3
          AND status IN ('booked', 'planned')
        GROUP BY status`,
      tripId,
      caller,
    );

    const bookedCents = costs.find((c) => c.status === "booked")?.total ?? 0;
    const plannedCents = costs.find((c) => c.status === "planned")?.total ?? 0;

    const draft = await this.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM booking
        WHERE {scope} AND trip_id = ?2 AND owner_household_id = ?3 AND status = 'draft'`,
      tripId,
      caller,
    );

    const used = await this.all<{ program: string; used: number }>(
      `SELECT points_program AS program, COALESCE(SUM(points_used), 0) AS used
         FROM booking
        WHERE {scope} AND trip_id = ?2 AND owner_household_id = ?3
          AND status IN ('booked', 'planned')
          AND points_program IS NOT NULL
          AND points_used IS NOT NULL
        GROUP BY points_program
        ORDER BY points_program`,
      tripId,
      caller,
    );

    // The card portfolio's balance per program (issue #2): lets the rollup
    // say "12,500 UR used · 85,000 available" instead of a bare usage count.
    // Queried only when the trip actually used points and the caller may see
    // their own household's card portfolio (household writers only; household
    // viewers and individual trip guests receive balance: null). The join is
    // in JS because bookings know a program, never a card.
    const canSeeCards =
      householdRoleOf(this.ctx) !== "viewer" && !(this.ctx.tripRole && !this.isCollaborator);
    let balances = new Map<string, number>();
    if (used.length > 0 && canSeeCards) {
      // The CALLER household's card portfolio, never the trip household's:
      // on a shared trip those are two different households (#96).
      const rows = await this.unscoped<{ program: string; balance: number }>(
        "points balances pinned to the caller's own household's cards",
        `SELECT points_program AS program, COALESCE(SUM(points_balance), 0) AS balance
           FROM card
          WHERE household_id = ?
            AND points_program IS NOT NULL
            AND points_balance IS NOT NULL
          GROUP BY points_program`,
        caller,
      );
      balances = new Map(rows.map((r) => [r.program, r.balance]));
    }

    const sharedRows = await this.all<{
      household_id: string;
      name: string | null;
      status: string;
      total: number;
    }>(
      `SELECT owner_household_id AS household_id,
              (SELECT name FROM household h WHERE h.id = booking.owner_household_id) AS name,
              status, COALESCE(SUM(cost_cents), 0) AS total
         FROM booking
        WHERE {scope} AND trip_id = ?2 AND owner_household_id <> ?3
          AND visibility = 'shared' AND share_cost = 1
          AND status IN ('booked', 'planned')
        GROUP BY owner_household_id, status
        ORDER BY owner_household_id`,
      tripId,
      caller,
    );
    const byHousehold = new Map<
      string,
      { householdId: string; householdName: string | null; totalCents: number }
    >();
    let sharedBooked = 0;
    let sharedPlanned = 0;
    for (const r of sharedRows) {
      if (r.status === "booked") sharedBooked += r.total;
      else sharedPlanned += r.total;
      const entry = byHousehold.get(r.household_id) ?? {
        householdId: r.household_id,
        householdName: r.name,
        totalCents: 0,
      };
      entry.totalCents += r.total;
      byHousehold.set(r.household_id, entry);
    }

    return {
      shared: {
        bookedCents: sharedBooked,
        plannedCents: sharedPlanned,
        totalCents: sharedBooked + sharedPlanned,
        households: [...byHousehold.values()],
      },
      bookedCents,
      plannedCents,
      totalCents: bookedCents + plannedCents,
      draftCount: draft?.count ?? 0,
      points: used.map((p) => ({ ...p, balance: balances.get(p.program) ?? null })),
    };
  }
}
