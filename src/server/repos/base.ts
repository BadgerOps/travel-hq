import { log } from "../logging.js";
import type { HouseholdCipher, Keyring, TripCipher } from "../crypto/envelope.js";
import { householdCipher } from "./household-key.js";
import { tripCipher } from "./trip-key.js";

export type Role = "owner" | "admin" | "viewer";

export type HouseholdContext = {
  householdId: string;
  userId: string;
  role: Role;
  /**
   * Set only after a trip-scoped request has passed TripAccessRepo. It lets
   * an invited editor use ordinary repositories without turning that account
   * into a household-wide admin.
   */
  tripRole?: "viewer" | "editor";
  /**
   * The account's HOUSEHOLD role, preserved when a trip-scoped request
   * rewrites `role` (an invited guest is elevated to "admin" for that one
   * trip). Absent outside trip-scoped requests, where `role` already is the
   * household role. Read it through `householdRoleOf`.
   */
  householdRole?: Role;
  /**
   * Cross-tenant trip collaboration (#96). Present ONLY on the trip-scoped
   * context built for a member of household B acting on a trip owned by
   * household A, after CollaborativeTripRepo authorized it. Then:
   *
   *   householdId          = A, the TRIP household: what {scope} binds, so
   *                          trip rows (household_id = A) are reachable;
   *   collaboration.callerHouseholdId = B: whose rows the caller OWNS, whose
   *                          DEK it seals with, and whose cards it may use;
   *   collaboration.tripId = the ONE trip this context is good for.
   *
   * TenantRepo refuses to construct any repository that has not declared
   * itself collaboration-aware with such a context, so a person, card,
   * settings, inbound-email, audit or trip-list repository can never be handed
   * household A's scope on behalf of somebody from household B.
   */
  collaboration?: CollaborationScope;
};

export type CollaboratorRole = "contributor" | "viewer";

export type CollaborationScope = {
  tripId: string;
  callerHouseholdId: string;
  callerHouseholdRole: Role;
  collaboratorRole: CollaboratorRole;
};

/** The caller's real household role, whatever a trip elevation did to `role`. */
export function householdRoleOf(ctx: HouseholdContext): Role {
  return ctx.collaboration?.callerHouseholdRole ?? ctx.householdRole ?? ctx.role;
}

/**
 * The household the CALLER belongs to (and acts for). Equal to
 * `ctx.householdId` everywhere except a collaborator's trip-scoped context,
 * where `householdId` is the trip household and this is the caller's own.
 */
export function callerHouseholdOf(ctx: HouseholdContext): string {
  return ctx.collaboration?.callerHouseholdId ?? ctx.householdId;
}

const ROLES: readonly Role[] = ["owner", "admin", "viewer"];

/** Shared base for every error the repository layer throws. */
export abstract class RepoError extends Error {}

/**
 * A bug in how a repository (not a caller/request) was written: a query
 * missing its {scope} token, a token hidden in a comment/string, a query
 * shaped so the tenancy predicate can be neutralized, a caller writing the
 * reserved ?1, or an invalid identifier passed to insert(). Map to 500. The
 * .message never contains SQL or column/table names.
 */
export class TenantScopeError extends RepoError {}

/** The caller's role does not permit the attempted operation. Map to 403. */
export class ForbiddenError extends RepoError {}

/** The requested row does not exist in this household (or anywhere). Map to 404. */
export class NotFoundError extends RepoError {}

/** The request itself is malformed in a way only the repo layer can catch. Map to 400. */
export class ValidationError extends RepoError {}

/**
 * The request is well-formed but collides with state the caller may not have
 * known about, and the right answer is for a human to decide rather than for
 * the server to pick one. Map to 409 — distinct from ValidationError's 400
 * precisely because the client is expected to offer an override rather than
 * treat it as a bug in what it sent. The .message is written for that human.
 */
export class ConflictError extends RepoError {}
export class RateLimitError extends RepoError {}

function logScopeBug(reason: string, detail: string): void {
  // ALWAYS logged, production included (issue #8). This used to be silenced
  // when NODE_ENV === "production", which had it exactly backwards: a tenancy
  // scope bug is the single failure this codebase most needs a trace of in
  // production, and the client only ever sees a generic 500 (mapError's
  // TenantScopeError branch), so the log line is the ONLY evidence it happened.
  //
  // The process-wide logger rather than a request-scoped child: scopeBug() is
  // called from deep inside statement preparation, which has no Hono context
  // to reach. The line is still correlatable -- the `request` line for the
  // same invocation carries the same timestamp window and the resulting 500.
  //
  // `reason` and `sql` are safe to log by construction: both are written from
  // the query TEXT and identifier names, never from bound parameter VALUES.
  // The .message on the thrown TenantScopeError stays generic; see mapError.
  log.error("tenant_scope_bug", { reason, sql: detail });
}

function scopeBug(reason: string, detail: string): never {
  logScopeBug(reason, detail);
  throw new TenantScopeError(reason);
}

const SCOPE_TOKEN = "{scope}";
// {scope} expands to household_id = ?1. ?1 is RESERVED for the household id,
// bound first by every all()/get()/run() below. Callers write ?2, ?3, ...
const SCOPE_SQL = "household_id = ?1";

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
const WRITE_KEYWORD_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;

type Hit = { index: number; depth: number };
type ParamHit = { index: number; number: number };

/**
 * Single left-to-right scan of the raw SQL that skips comments and string
 * literals, tracks paren depth, and records:
 *  - every literal {scope} token (with depth),
 *  - every bare OR / UNION / EXCEPT / INTERSECT keyword (with depth),
 *  - every positional placeholder (?, ?NNN) OUTSIDE comments/strings, with its
 *    numeric index (0 for an anonymous ?), and
 *  - `stripped`: the SQL with comments removed (string literals kept), for the
 *    write-keyword check.
 */
function scanSql(sql: string): {
  scopeHits: Hit[];
  orHits: Hit[];
  setHits: Hit[];
  paramHits: ParamHit[];
  stripped: string;
} {
  const scopeHits: Hit[] = [];
  const orHits: Hit[] = [];
  const setHits: Hit[] = [];
  const paramHits: ParamHit[] = [];
  let stripped = "";
  let depth = 0;
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const c = sql[i];

    if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      const start = i;
      i++;
      while (i < n) {
        if (sql[i] === quote && sql[i + 1] === quote) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      stripped += sql.slice(start, i);
      continue;
    }
    if (c === "(") {
      depth++;
      stripped += c;
      i++;
      continue;
    }
    if (c === ")") {
      depth--;
      stripped += c;
      i++;
      continue;
    }
    if (c === "?") {
      // A positional placeholder. Read any following digits to get its index.
      let j = i + 1;
      while (j < n && sql[j]! >= "0" && sql[j]! <= "9") j++;
      const digits = sql.slice(i + 1, j);
      paramHits.push({ index: i, number: digits.length > 0 ? Number(digits) : 0 });
      stripped += sql.slice(i, j);
      i = j;
      continue;
    }
    if (sql.startsWith(SCOPE_TOKEN, i)) {
      scopeHits.push({ index: i, depth });
      stripped += SCOPE_TOKEN;
      i += SCOPE_TOKEN.length;
      continue;
    }
    if (/[A-Za-z_]/.test(c!)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))!;
      const word = match[0].toUpperCase();
      if (word === "OR") orHits.push({ index: i, depth });
      else if (word === "UNION" || word === "EXCEPT" || word === "INTERSECT") {
        setHits.push({ index: i, depth });
      }
      stripped += match[0];
      i += match[0].length;
      continue;
    }
    stripped += c;
    i++;
  }

  return { scopeHits, orHits, setHits, paramHits, stripped };
}

/**
 * Base class for all domain repositories.
 *
 * Queries MUST contain the literal {scope} token exactly once, outside any
 * comment or string literal. It expands to `household_id = ?1`. The household
 * id is RESERVED at index ?1 and bound as the FIRST value by all()/get()/run();
 * caller params start at ?2. Nothing counts anonymous ? to find a splice
 * position, so a ? in a comment or string literal cannot shift the household
 * id: it owns a fixed explicit index the caller never writes.
 *
 * A query without the token throws rather than running. So does a query shaped
 * so the predicate can be neutralized (a bare OR, or a UNION/EXCEPT/INTERSECT,
 * at or above the token's nesting depth), one where the token is hidden in a
 * comment or string literal, and one where the caller writes ?1 anywhere
 * (reserved) or ?1 appears outside the {scope} expansion.
 *
 * Bypassing all of the above requires unscoped()/unscopedRun(), which take a
 * human-readable reason so every bypass is greppable.
 */
/** A fenced write refused because the caller's trip access changed mid-request (#96). */
export const ACCESS_CHANGED = "Your access to this trip changed; reload and try again";

export abstract class TenantRepo {
  private readonly db: D1Database;
  protected readonly ctx: HouseholdContext;

  /**
   * Opt-in, per subclass (#96): may this repository be constructed with a
   * collaborator's trip-scoped context? False unless a subclass overrides it,
   * and a subclass that does is promising that every read it serves filters
   * on ownership/visibility and every query is pinned to
   * `ctx.collaboration.tripId`. tests/server/architecture.test.ts keeps the
   * list of subclasses that make that promise explicit.
   */
  static readonly collaborationAware: boolean = false;

  constructor(db: D1Database, ctx: HouseholdContext) {
    if (typeof ctx.householdId !== "string" || ctx.householdId.trim() === "") {
      throw new TenantScopeError("HouseholdContext.householdId must be a non-empty string");
    }
    if (typeof ctx.userId !== "string" || ctx.userId.trim() === "") {
      throw new TenantScopeError("HouseholdContext.userId must be a non-empty string");
    }
    if (!ROLES.includes(ctx.role)) {
      throw new TenantScopeError(`HouseholdContext.role must be one of ${ROLES.join(", ")}`);
    }
    if (ctx.collaboration !== undefined) {
      const c = ctx.collaboration;
      const repoClass = new.target as unknown as { collaborationAware?: boolean; name: string };
      if (repoClass.collaborationAware !== true) {
        throw new TenantScopeError(
          "This repository may not be used with a cross-household trip collaboration context",
        );
      }
      if (
        typeof c.tripId !== "string" ||
        c.tripId.trim() === "" ||
        typeof c.callerHouseholdId !== "string" ||
        c.callerHouseholdId.trim() === "" ||
        c.callerHouseholdId === ctx.householdId ||
        !ROLES.includes(c.callerHouseholdRole) ||
        (c.collaboratorRole !== "contributor" && c.collaboratorRole !== "viewer")
      ) {
        throw new TenantScopeError("Invalid trip collaboration context");
      }
    }
    this.db = db;
    this.ctx = ctx;
  }

  /**
   * The D1 handle, for infrastructure that is not itself a query: the key
   * stores (household/trip DEKs) a collaboration-aware repository hands a
   * value to after it has authorized the caller. Never for SQL -- every
   * statement still goes through the scoped/unscoped methods below.
   */
  protected get d1Handle(): D1Database {
    return this.db;
  }

  /** See callerHouseholdOf(). */
  protected get callerHouseholdId(): string {
    return callerHouseholdOf(this.ctx);
  }

  /** True when this request is a collaborating household acting on another household's trip. */
  protected get isCollaborator(): boolean {
    return this.ctx.collaboration !== undefined;
  }

  /**
   * The LIVE-authority fence (#96) every collaboration-sensitive write
   * appends to its WHERE clause, so authorization is re-checked by the same
   * statement that writes -- not only by the reads before it. A request that
   * was authorized, then paused while its household was removed from the
   * trip, its member was removed from the household, or its role was
   * lowered, matches zero rows instead of writing.
   *
   *   collaborator  the caller is still an owner/admin of its OWN household,
   *                 and that household still collaborates on the trip as a
   *                 contributor;
   *   trip household  the caller is still an owner/admin of the household --
   *                 or, for an individual trip guest, still a household
   *                 member with an `editor` trip_member row. Always checked,
   *                 collaborators or not.
   *
   * `first` is the first free numbered parameter; pass "anon" to get
   * anonymous `?` placeholders for unscoped statements. Every OR is inside
   * parentheses, so the scope guard's bare-OR rule still holds.
   */
  protected writerFence(
    tripId: string,
    first: number | "anon",
  ): { sql: string; params: unknown[]; next: number } {
    let n = typeof first === "number" ? first : 0;
    const params: unknown[] = [];
    const ph = (value: unknown): string => {
      params.push(value);
      if (first === "anon") return "?";
      return `?${n++}`;
    };
    const user = this.ctx.userId;
    let sql: string;
    if (this.ctx.collaboration) {
      const caller = this.ctx.collaboration.callerHouseholdId;
      sql =
        ` AND EXISTS (SELECT 1 FROM household_member fence_m WHERE fence_m.household_id = ${ph(caller)}` +
        ` AND fence_m.user_id = ${ph(user)} AND fence_m.role IN ('owner','admin'))` +
        ` AND EXISTS (SELECT 1 FROM trip_collaborator_household fence_c WHERE fence_c.trip_id = ${ph(tripId)}` +
        ` AND fence_c.household_id = ${ph(caller)} AND fence_c.role = 'contributor')`;
    } else {
      // ALWAYS required -- there is deliberately no "trip has no
      // collaborators" shortcut: that predicate can become true mid-request
      // (the last collaborator leaves), which would turn a revoked caller's
      // in-flight write back on.
      sql = this.ctx.tripRole
        ? ` AND EXISTS (SELECT 1 FROM household_member fence_m WHERE fence_m.household_id = ${ph(this.ctx.householdId)}` +
          ` AND fence_m.user_id = ${ph(user)})` +
          ` AND EXISTS (SELECT 1 FROM trip_member fence_t WHERE fence_t.trip_id = ${ph(tripId)}` +
          ` AND fence_t.user_id = ${ph(user)} AND fence_t.role = 'editor')`
        : ` AND EXISTS (SELECT 1 FROM household_member fence_m WHERE fence_m.household_id = ${ph(this.ctx.householdId)}` +
          ` AND fence_m.user_id = ${ph(user)} AND fence_m.role IN ('owner','admin'))`;
    }
    return { sql, params, next: n };
  }

  /**
   * A fenced write changed nothing. Says which: 403 when the caller's live
   * authority (writerFence) no longer holds, otherwise the row itself moved
   * (409, or 404 with `notFound`).
   */
  protected async raiseLostWrite(tripId: string, notFound?: string): Promise<never> {
    const fence = this.writerFence(tripId, "anon");
    const { results } = await this.db
      .prepare(`SELECT 1 AS ok WHERE 1${fence.sql}`)
      .bind(...(fence.params as never[]))
      .all();
    if (results.length === 0) throw new ForbiddenError(ACCESS_CHANGED);
    if (notFound) throw new NotFoundError(notFound);
    throw new ConflictError("This changed while you were editing it; reload and try again");
  }

  /**
   * insert() for a collaboration-sensitive row: `INSERT ... SELECT ... WHERE
   * <writerFence>`, returning whether the row was written. The household id
   * still comes from the context, never the caller.
   */
  protected async fencedInsert(
    table: string,
    values: Record<string, unknown>,
    tripId: string,
  ): Promise<boolean> {
    this.requireWrite();
    if (!IDENTIFIER_RE.test(table))
      scopeBug("fencedInsert(): invalid table identifier", `table=${table}`);
    const withScope: Record<string, unknown> = { ...values, household_id: this.ctx.householdId };
    const cols = Object.keys(withScope);
    for (const col of cols) {
      if (!IDENTIFIER_RE.test(col))
        scopeBug("fencedInsert(): invalid column identifier", `table=${table} column=${col}`);
    }
    const fence = this.writerFence(tripId, cols.length + 1);
    const sql = `INSERT INTO ${table} (${cols.join(", ")}) SELECT ${cols
      .map((_, i) => `?${i + 1}`)
      .join(", ")} WHERE 1${fence.sql}`;
    const { meta } = await this.db
      .prepare(sql)
      .bind(...(cols.map((c) => withScope[c]) as never[]), ...(fence.params as never[]))
      .run();
    return changedRows(meta) > 0;
  }

  /**
   * A collaborator context is valid for exactly one trip. Every
   * collaboration-aware method that takes a trip id calls this first, so a
   * context minted for trip T can never read household A's other trips.
   * 404, not 403: a collaborator learns nothing about A's other trip ids.
   */
  protected assertCollaborationTrip(tripId: string): void {
    if (this.ctx.collaboration && this.ctx.collaboration.tripId !== tripId) {
      throw new NotFoundError("Trip not found");
    }
  }

  private cipherMemo: { ring: Keyring; cipher: HouseholdCipher } | undefined;

  /**
   * The per-household cipher (issue #95) for this repository's household:
   * seals with the household DEK, AAD-bound to table/row/field, and still
   * opens legacy `v1.` envelopes through `ring`. The household id comes from
   * the validated context, never from a caller, so a repository cannot seal
   * or open under another tenant's key. Memoized so one repository instance
   * unwraps its DEK at most once.
   */
  protected householdCipher(ring: Keyring): HouseholdCipher {
    // The CALLER's household (#96): on a collaborator's trip-scoped context
    // `householdId` is the trip household, whose DEK the caller must never
    // be handed. Identical to householdId everywhere else.
    if (this.cipherMemo?.ring !== ring) {
      this.cipherMemo = { ring, cipher: householdCipher(this.db, this.callerHouseholdId, ring) };
    }
    return this.cipherMemo.cipher;
  }

  private readonly tripCipherMemo = new Map<
    string,
    { ring: Keyring; promise: Promise<TripCipher> }
  >();

  /**
   * The per-TRIP cipher (#96) for confirmation numbers an owner household has
   * explicitly shared with everyone on the trip. Only for a trip this
   * repository's scope can see: the trip must exist in `ctx.householdId` (the
   * trip household), and a collaborator context must be pinned to it.
   */
  protected async tripCipher(ring: Keyring, tripId: string): Promise<TripCipher> {
    this.assertCollaborationTrip(tripId);
    const memo = this.tripCipherMemo.get(tripId);
    if (memo?.ring === ring) return await memo.promise;
    const entry: { ring: Keyring; promise: Promise<TripCipher> } = {
      ring,
      promise: this.get<{ id: string }>("SELECT id FROM trip WHERE {scope} AND id = ?2", tripId)
        .then((trip) => {
          if (!trip) throw new NotFoundError("Trip not found");
          return tripCipher(this.db, tripId, ring);
        })
        .catch((err: unknown) => {
          if (this.tripCipherMemo.get(tripId) === entry) {
            this.tripCipherMemo.delete(tripId);
          }
          throw err;
        }),
    };
    this.tripCipherMemo.set(tripId, entry);
    return await entry.promise;
  }

  /**
   * Validates the scope token's shape and rewrites {scope} to `household_id =
   * ?1`. Throws (never returns a partially-scoped string) if the token is
   * missing, duplicated, hidden in a comment/string, the query is shaped so the
   * predicate could be neutralized, or the caller writes the reserved ?1.
   */
  private scopeQuery(sql: string): string {
    const { scopeHits, orHits, setHits, paramHits } = scanSql(sql);

    if (scopeHits.length !== 1) {
      scopeBug(
        `Query must contain exactly one ${SCOPE_TOKEN} token outside comments and string literals`,
        `found ${scopeHits.length} valid occurrence(s):\n${sql}`,
      );
    }

    const { depth: scopeDepth } = scopeHits[0]!;

    if (orHits.some((h) => h.depth <= scopeDepth)) {
      scopeBug(
        "Query has an OR at or above the scope token's nesting level; it can neutralize the tenancy predicate",
        sql,
      );
    }
    if (setHits.some((h) => h.depth <= scopeDepth)) {
      scopeBug(
        "Query has a UNION/EXCEPT/INTERSECT at or above the scope token's nesting level; it can bypass the tenancy predicate",
        sql,
      );
    }
    // NEW GUARDS: ?1 is reserved for the household id, injected only by the
    // expansion below (after this scan). Any ?1 the scanner sees is the
    // caller's, and is illegal whether written as a value placeholder or in a
    // select position -- both cases are exactly "index === 1 in caller SQL".
    if (paramHits.some((p) => p.number === 1)) {
      scopeBug(
        "Query writes the reserved ?1 parameter; the household id owns ?1, caller params start at ?2",
        sql,
      );
    }

    const { index } = scopeHits[0]!;
    return sql.slice(0, index) + SCOPE_SQL + sql.slice(index + SCOPE_TOKEN.length);
  }

  protected async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
    const scoped = this.scopeQuery(sql);
    const { results } = await this.db
      .prepare(scoped)
      .bind(this.ctx.householdId, ...params)
      .all<T>();
    return results;
  }

  protected async get<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const scoped = this.scopeQuery(sql);
    const row = await this.db
      .prepare(scoped)
      .bind(this.ctx.householdId, ...params)
      .first<T>();
    return row ?? undefined;
  }

  protected async run(sql: string, ...params: unknown[]): Promise<void> {
    if (isWriteQuery(sql)) this.requireWrite();
    const scoped = this.scopeQuery(sql);
    await this.db
      .prepare(scoped)
      .bind(this.ctx.householdId, ...params)
      .run();
  }

  /**
   * run() for a compare-and-set: identical scoping, but it returns how many
   * rows the statement actually changed instead of discarding that.
   *
   * A conditional write (`... AND status = 'received'`) carries its own
   * outcome in that number. Zero means the guard did not hold — another
   * worker moved the row between this caller's read and its write — and
   * throwing away the count is precisely what turns a lost race into a
   * reported success. A caller that asserts an exact count gets optimistic
   * concurrency with no lock and no second read to race against.
   */
  protected async runChanges(sql: string, ...params: unknown[]): Promise<number> {
    if (isWriteQuery(sql)) this.requireWrite();
    const scoped = this.scopeQuery(sql);
    const { meta } = await this.db
      .prepare(scoped)
      .bind(this.ctx.householdId, ...params)
      .run();
    return changedRows(meta);
  }

  /**
   * Inserts are the one case with no WHERE clause to scope. The household id is
   * supplied by the context, not the caller, so a caller cannot insert into
   * another tenant even if they try. Placeholders here are anonymous ? bound in
   * column order -- there is no {scope} expansion and no ?1 reservation.
   */
  protected async insert(table: string, values: Record<string, unknown>): Promise<void> {
    this.requireWrite();
    await this.insertRow(table, values);
  }

  /**
   * insert()'s body, minus the role gate, so `roleExemptInsert()` cannot drift
   * from it. Everything that makes an insert tenant-safe — the household id
   * coming from context rather than the caller, and both identifier checks —
   * lives here and is therefore shared by both entry points. Private: the
   * choice about the role gate belongs to the two callers above.
   */
  private async insertRow(table: string, values: Record<string, unknown>): Promise<void> {
    if (!IDENTIFIER_RE.test(table)) {
      scopeBug("insert(): invalid table identifier", `table=${table}`);
    }
    const withScope: Record<string, unknown> = { ...values, household_id: this.ctx.householdId };
    const cols = Object.keys(withScope);
    for (const col of cols) {
      if (!IDENTIFIER_RE.test(col)) {
        scopeBug("insert(): invalid column identifier", `table=${table} column=${col}`);
      }
    }
    const sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols
      .map(() => "?")
      .join(", ")})`;
    await this.db
      .prepare(sql)
      .bind(...cols.map((c) => withScope[c] as never))
      .run();
  }

  /** Denies viewer (may read but not modify). */
  protected requireWrite(): void {
    if (this.ctx.role === "viewer") {
      throw new ForbiddenError("Viewers may not modify data");
    }
  }

  /**
   * Household administration (#92): member/invite management, role changes,
   * credentials, rename and delete. Denies `admin` as well as `viewer` --
   * an admin edits everyone's travel data, but does not govern the household.
   * A trip-scoped editor is mapped to `admin` (trip-authorization.ts), so it
   * is denied here too.
   */
  protected requireOwner(message = "Only household owners may do this"): void {
    if (this.ctx.role !== "owner" || this.ctx.tripRole) {
      throw new ForbiddenError(message);
    }
  }

  /**
   * Trip editors remain household viewers. A trip-scoped write may only use
   * a person already visible through one of that account's shared trips;
   * otherwise a guessed household person id could be pulled into the shared
   * trip and disclosed.
   */
  protected async requireVisiblePerson(personId: string): Promise<void> {
    if (!this.ctx.tripRole) return;
    const person = await this.get<{ id: string }>(
      `SELECT id FROM person
        WHERE {scope} AND id = ?2
          AND id IN (
            SELECT tp.person_id
              FROM trip_person tp
              JOIN trip_member tm ON tm.trip_id = tp.trip_id
             WHERE tm.user_id = ?3
            UNION
            SELECT bp.person_id
              FROM booking_person bp
              JOIN booking b ON b.id = bp.booking_id
              JOIN trip_member tm ON tm.trip_id = b.trip_id
             WHERE tm.user_id = ?3
          )`,
      personId,
      this.ctx.userId,
    );
    if (!person) throw new NotFoundError("Person not found in an accessible trip");
  }

  /**
   * A scoped write whose authority comes from the ROW, not from the role.
   *
   * `requireWrite()` answers "may this role change household data?", and for
   * almost everything that is the right question. It is the wrong question for
   * a person editing their OWN record: since #7's profile work a `viewer` owns
   * the row linked to their `user_id` and may edit it, and may reveal their own
   * document numbers — which in turn has to write its own audit row, or the
   * reveal 500s on the log entry that proves it happened.
   *
   * The `unscoped*` family is NOT the hatch for this. It escapes SCOPE, and
   * scope is not what is in the way — `unscopedRun()` applies `requireWrite()`
   * itself and refuses a viewer for exactly the same reason `run()` does.
   *
   * So this skips the role gate and NOTHING ELSE. Scope expansion, the ?1
   * reservation, the OR/UNION depth guard and the single-token check all still
   * apply, because they are what keeps one household out of another's rows —
   * and a caller who has proved the row is theirs has said nothing about which
   * household it lives in. The `reason` is mandatory for the same purpose it
   * serves on `unscoped*`: every bypass is greppable and explains itself.
   *
   * CALLERS MUST PROVE OWNERSHIP FIRST. This helper checks nothing about who
   * the row belongs to; it only declines to ask about the role. Establish that
   * `person.user_id === ctx.userId` (or that the row records this caller's own
   * action) BEFORE calling, or this is simply a hole in the write gate.
   */
  protected async roleExemptRun(reason: string, sql: string, ...params: unknown[]): Promise<void> {
    this.requireReason(reason);
    const scoped = this.scopeQuery(sql);
    await this.db
      .prepare(scoped)
      .bind(this.ctx.householdId, ...(params as never[]))
      .run();
  }

  /** The insert counterpart of roleExemptRun(). Same contract, same warning. */
  protected async roleExemptInsert(
    reason: string,
    table: string,
    values: Record<string, unknown>,
  ): Promise<void> {
    this.requireReason(reason);
    await this.insertRow(table, values);
  }

  private requireReason(reason: string): void {
    if (typeof reason !== "string" || reason.trim() === "") {
      throw new TenantScopeError("unscoped access requires a non-empty, human-readable reason");
    }
  }

  /**
   * Escape hatch for SQL against tables that carry no household_id of their own
   * (pure join tables). Bypasses every guarantee above: no {scope}, no OR/UNION
   * guard, no identifier validation, no ?1 reservation. Every call site must
   * supply a reason so a bypass is greppable and self-documenting. Read-only.
   */
  protected async unscoped<T>(reason: string, sql: string, ...params: unknown[]): Promise<T[]> {
    this.requireReason(reason);
    const { results } = await this.db
      .prepare(sql)
      .bind(...(params as never[]))
      .all<T>();
    return results;
  }

  /** The mutation counterpart of unscoped(). Same rules apply. */
  protected async unscopedRun(reason: string, sql: string, ...params: unknown[]): Promise<void> {
    this.requireReason(reason);
    if (isWriteQuery(sql)) this.requireWrite();
    await this.db
      .prepare(sql)
      .bind(...(params as never[]))
      .run();
  }

  /**
   * unscopedRun() for several statements that must succeed or fail together.
   * D1 has no interactive transactions; `db.batch()` is its atomic unit —
   * the statements execute sequentially in one implicit transaction and a
   * failure rolls back the ones before it. Same rules as unscopedRun(): a
   * single human-readable reason covers the batch, and any write statement
   * in it requires a writing role.
   */
  protected async unscopedBatchRun(
    reason: string,
    statements: { sql: string; params: unknown[] }[],
  ): Promise<D1Result[]> {
    this.requireReason(reason);
    if (statements.some((s) => isWriteQuery(s.sql))) this.requireWrite();
    if (statements.length === 0) return [];
    return await this.db.batch(
      statements.map((s) => this.db.prepare(s.sql).bind(...(s.params as never[]))),
    );
  }

  /**
   * Guards reads of encrypted/sensitive fields the same way requireWrite()
   * guards mutations. A viewer may see masked output but must not unmask it.
   */
  protected requireReveal(): void {
    if (this.ctx.role === "viewer") {
      throw new ForbiddenError("Viewers may not reveal encrypted fields");
    }
  }
}

/**
 * True if sql, with comments stripped, begins (after whitespace) with a write
 * keyword. Stripping comments first closes the gap where a leading comment hid
 * the real keyword from a naive regex anchored at ^.
 */
function isWriteQuery(sql: string): boolean {
  return WRITE_KEYWORD_RE.test(scanSql(sql).stripped);
}

/**
 * How many rows a write actually touched, from D1's run metadata.
 *
 * `changes` is SQLite's own count of rows modified by the statement and is
 * what a compare-and-set needs. `rows_written` is D1's billing/accounting
 * figure — it counts index pages as well as rows, so it can exceed the row
 * count and must never stand in for an exact comparison. It is used only as
 * a coarse did-anything-happen fallback for a driver that omits `changes`,
 * which is strictly better than reading `undefined` as zero and declaring
 * every successful write a lost race.
 */
function changedRows(meta: D1Meta): number {
  const changes: unknown = meta.changes;
  if (typeof changes === "number") return changes;
  const rowsWritten: unknown = meta.rows_written;
  return typeof rowsWritten === "number" && rowsWritten > 0 ? 1 : 0;
}
