import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import {
  TenantRepo,
  TenantScopeError,
  ForbiddenError,
  NotFoundError,
} from "../../../src/server/repos/base.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import type { TripCipher } from "../../../src/server/crypto/envelope.js";
import { TripKeyStore } from "../../../src/server/repos/trip-key.js";

class TripProbe extends TenantRepo {
  listTitles(): Promise<{ title: string }[]> {
    return this.all<{ title: string }>("SELECT title FROM trip WHERE {scope}");
  }
  listUnscoped(): Promise<unknown[]> {
    return this.all("SELECT title FROM trip");
  }
  rename(id: string, title: string): Promise<void> {
    // Caller params: title -> ?2, id -> ?3 (household id is ?1).
    return this.run("UPDATE trip SET title = ?2 WHERE {scope} AND id = ?3", title, id);
  }
  scopeOrTautology(): Promise<unknown[]> {
    return this.all("SELECT title FROM trip WHERE {scope} OR 1=1");
  }
  scopeTokenInComment(): Promise<unknown[]> {
    return this.all("SELECT title FROM trip -- {scope}\nWHERE 1=1");
  }
  scopeTokenInString(): Promise<unknown[]> {
    return this.all("SELECT title FROM trip WHERE title != '{scope}'");
  }
  legitimateNestedOr(): Promise<{ title: string }[]> {
    return this.all<{ title: string }>(
      "SELECT title FROM trip WHERE {scope} AND (title = 'Guerneville' OR title = 'nope')",
    );
  }
  writeViaRunWithoutRequireWrite(id: string, title: string): Promise<void> {
    return this.run("UPDATE trip SET title = ?2 WHERE {scope} AND id = ?3", title, id);
  }
  insertViaInsertWithoutRequireWrite(id: string, title: string): Promise<void> {
    return this.insert("trip", { id, title, created_at: new Date().toISOString() });
  }
  insertBadTable(): Promise<void> {
    return this.insert("trip; DROP TABLE trip;--", { id: "bad", title: "x" });
  }
  insertBadColumn(): Promise<void> {
    return this.insert("trip", { "id; DROP TABLE trip;--": "bad" });
  }
  callRequireWrite(): void {
    this.requireWrite();
  }
  callRequireReveal(): void {
    this.requireReveal();
  }
  // Caller writes the RESERVED ?1 (new guard).
  callerWritesReservedIndex(): Promise<unknown[]> {
    return this.all("SELECT title FROM trip WHERE {scope} AND id = ?1");
  }
  // ?1 appears outside the {scope} expansion, in a select position (new guard).
  reservedIndexOutsideScope(): Promise<unknown[]> {
    return this.all("SELECT ?1 AS x FROM trip WHERE {scope}");
  }
  attachTraveler(tripId: string, personId: string): Promise<void> {
    return this.unscopedRun(
      "trip_person carries no household_id; ids proven scoped by the caller",
      "INSERT OR IGNORE INTO trip_person (trip_id, person_id) VALUES (?, ?)",
      tripId,
      personId,
    );
  }
  travelerIds(tripId: string): Promise<{ person_id: string }[]> {
    return this.unscoped<{ person_id: string }>(
      "trip_person carries no household_id; tripId proven scoped by the caller",
      "SELECT person_id FROM trip_person WHERE trip_id = ? ORDER BY person_id",
      tripId,
    );
  }
  unscopedWithoutReason(tripId: string): Promise<unknown[]> {
    return this.unscoped("", "SELECT person_id FROM trip_person WHERE trip_id = ?", tripId);
  }
  unscopedRunWithoutReason(tripId: string, personId: string): Promise<void> {
    return this.unscopedRun(
      "   ",
      "INSERT OR IGNORE INTO trip_person (trip_id, person_id) VALUES (?, ?)",
      tripId,
      personId,
    );
  }
  getTripCipher(ring: Keyring, tripId: string): Promise<TripCipher> {
    return this.tripCipher(ring, tripId);
  }
}

const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const ctxB: HouseholdContext = { householdId: "hh-b", userId: "u2", role: "owner" };

async function title(id: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT title FROM trip WHERE id = ?")
    .bind(id)
    .first<{ title: string }>();
  return row?.title;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM person");
  await env.DB.exec("DELETE FROM trip");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind(id, id, now)
      .run();
  }
  await env.DB.prepare("INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)")
    .bind("t1", "hh-a", "Guerneville", now)
    .run();
  await env.DB.prepare("INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)")
    .bind("t2", "hh-b", "Someone Else's Trip", now)
    .run();
  await env.DB.prepare(
    "INSERT INTO person (id, household_id, display_name, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind("p-ava", "hh-a", "Ava", now)
    .run();
});

describe("TenantRepo", () => {
  it("returns only the current household's rows", async () => {
    expect((await new TripProbe(env.DB, ctxA).listTitles()).map((r) => r.title)).toEqual([
      "Guerneville",
    ]);
  });

  it("isolates a different household", async () => {
    expect((await new TripProbe(env.DB, ctxB).listTitles()).map((r) => r.title)).toEqual([
      "Someone Else's Trip",
    ]);
  });

  it("refuses a query with no {scope} placeholder", async () => {
    await expect(new TripProbe(env.DB, ctxA).listUnscoped()).rejects.toThrow(TenantScopeError);
  });

  it("rejects an empty household id at construction", () => {
    expect(() => new TripProbe(env.DB, { ...ctxA, householdId: "" })).toThrow(TenantScopeError);
  });

  it("binds correctly with the household id at ?1 and caller params at ?2+", async () => {
    await new TripProbe(env.DB, ctxA).rename("t1", "Renamed");
    expect(await title("t1")).toBe("Renamed");
  });

  it("does not update another household's row", async () => {
    await new TripProbe(env.DB, ctxA).rename("t2", "Hijacked");
    expect(await title("t2")).toBe("Someone Else's Trip");
  });

  it("throws when OR sits at the same nesting level as the scope token", async () => {
    await expect(new TripProbe(env.DB, ctxA).scopeOrTautology()).rejects.toThrow(TenantScopeError);
  });

  it("throws when the scope token is hidden inside a comment", async () => {
    await expect(new TripProbe(env.DB, ctxA).scopeTokenInComment()).rejects.toThrow(
      TenantScopeError,
    );
  });

  it("throws when the scope token is hidden inside a string literal", async () => {
    await expect(new TripProbe(env.DB, ctxA).scopeTokenInString()).rejects.toThrow(
      TenantScopeError,
    );
  });

  it("still allows an OR nested strictly deeper than the scope token", async () => {
    expect((await new TripProbe(env.DB, ctxA).legitimateNestedOr()).map((r) => r.title)).toEqual([
      "Guerneville",
    ]);
  });

  it("a viewer cannot write through run() even if the subclass never calls requireWrite()", async () => {
    const viewer = new TripProbe(env.DB, { ...ctxA, role: "viewer" });
    await expect(viewer.writeViaRunWithoutRequireWrite("t1", "Hijacked")).rejects.toThrow(
      ForbiddenError,
    );
    expect(await title("t1")).toBe("Guerneville");
  });

  it("a viewer cannot write through insert() even if the subclass never calls requireWrite()", async () => {
    const viewer = new TripProbe(env.DB, { ...ctxA, role: "viewer" });
    await expect(viewer.insertViaInsertWithoutRequireWrite("t-new", "Sneaky")).rejects.toThrow(
      ForbiddenError,
    );
    expect(await title("t-new")).toBeUndefined();
  });

  // NEW GUARD 1: a caller must not write the reserved ?1.
  it("rejects a query where the caller writes the reserved ?1", async () => {
    await expect(new TripProbe(env.DB, ctxA).callerWritesReservedIndex()).rejects.toThrow(
      TenantScopeError,
    );
  });

  // NEW GUARD 2: ?1 must never appear outside the {scope} expansion.
  it("rejects a query where ?1 appears outside the {scope} expansion", async () => {
    await expect(new TripProbe(env.DB, ctxA).reservedIndexOutsideScope()).rejects.toThrow(
      TenantScopeError,
    );
  });

  it("requireWrite() denial throws ForbiddenError, not TenantScopeError", async () => {
    const viewer = new TripProbe(env.DB, { ...ctxA, role: "viewer" });
    let caught: unknown;
    try {
      await viewer.rename("t1", "Nope");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ForbiddenError);
    expect(caught).not.toBeInstanceOf(TenantScopeError);
  });

  it("requireReveal() denies a viewer", () => {
    const viewer = new TripProbe(env.DB, { ...ctxA, role: "viewer" });
    expect(() => viewer.callRequireReveal()).toThrow(ForbiddenError);
  });

  it("unscoped()/unscopedRun() support the join-table shapes", async () => {
    const repo = new TripProbe(env.DB, ctxA);
    await repo.attachTraveler("t1", "p-ava");
    expect((await repo.travelerIds("t1")).map((r) => r.person_id)).toEqual(["p-ava"]);
  });

  it("unscoped() requires a non-empty reason", async () => {
    await expect(new TripProbe(env.DB, ctxA).unscopedWithoutReason("t1")).rejects.toThrow(
      TenantScopeError,
    );
  });

  it("unscopedRun() requires a non-empty reason", async () => {
    await expect(
      new TripProbe(env.DB, ctxA).unscopedRunWithoutReason("t1", "p-ava"),
    ).rejects.toThrow(TenantScopeError);
  });

  it("rejects an invalid table name passed to insert()", async () => {
    await expect(new TripProbe(env.DB, ctxA).insertBadTable()).rejects.toThrow(TenantScopeError);
  });

  it("rejects an invalid column name passed to insert()", async () => {
    await expect(new TripProbe(env.DB, ctxA).insertBadColumn()).rejects.toThrow(TenantScopeError);
  });

  it("rejects a whitespace-only household id at construction", () => {
    expect(() => new TripProbe(env.DB, { ...ctxA, householdId: "   " })).toThrow(TenantScopeError);
  });

  it("rejects a role outside the three permitted values", () => {
    expect(
      () =>
        new TripProbe(env.DB, { ...ctxA, role: "machine" as unknown as HouseholdContext["role"] }),
    ).toThrow(TenantScopeError);
  });
});

function makeKeyring(id = "test-kek"): Keyring {
  return new Keyring(id, { [id]: crypto.getRandomValues(new Uint8Array(32)) });
}

describe("TripKeyStore caching", () => {
  const K = 6;

  it("coalesces K concurrent byVersion(1) calls into 1 trip_key query and 2 WebCrypto operations on a warm keyring", async () => {
    const ring = makeKeyring();
    // Provision the trip_key row using a separate store instance (warms ring's KEK cache).
    await new TripKeyStore(env.DB, "t1", ring).active();

    const store = new TripKeyStore(env.DB, "t1", ring);
    const prepareSpy = vi.spyOn(env.DB, "prepare");
    const importSpy = vi.spyOn(crypto.subtle, "importKey");
    const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
    try {
      const keys = await Promise.all(Array.from({ length: K }, () => store.byVersion(1)));
      expect(keys).toHaveLength(K);
      for (const key of keys) {
        expect(key).toBe(keys[0]);
        expect(key.version).toBe(1);
      }

      const tripKeyQueries = prepareSpy.mock.calls.filter(([sql]) =>
        /FROM\s+trip_key\b/i.test(sql),
      );
      expect(tripKeyQueries).toHaveLength(1);
      expect(importSpy.mock.calls.length + decryptSpy.mock.calls.length).toBe(2);
      expect(importSpy).toHaveBeenCalledTimes(1);
      expect(decryptSpy).toHaveBeenCalledTimes(1);
    } finally {
      prepareSpy.mockRestore();
      importSpy.mockRestore();
      decryptSpy.mockRestore();
    }
  });

  it("reuses unwrapped key across active() -> byVersion(1) and byVersion(1) -> active()", async () => {
    const ring = makeKeyring();
    await new TripKeyStore(env.DB, "t1", ring).active();

    // Direction 1: active() then byVersion(1)
    {
      const store = new TripKeyStore(env.DB, "t1", ring);
      const prepareSpy = vi.spyOn(env.DB, "prepare");
      const importSpy = vi.spyOn(crypto.subtle, "importKey");
      const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
      try {
        const activeKey = await store.active();
        const byVersionKey = await store.byVersion(1);
        expect(byVersionKey).toBe(activeKey);

        const tripKeyQueries = prepareSpy.mock.calls.filter(([sql]) =>
          /FROM\s+trip_key\b/i.test(sql),
        );
        expect(tripKeyQueries).toHaveLength(1);
        expect(importSpy.mock.calls.length + decryptSpy.mock.calls.length).toBe(2);
      } finally {
        prepareSpy.mockRestore();
        importSpy.mockRestore();
        decryptSpy.mockRestore();
      }
    }

    // Direction 2: byVersion(1) then active()
    {
      const store = new TripKeyStore(env.DB, "t1", ring);
      const prepareSpy = vi.spyOn(env.DB, "prepare");
      const importSpy = vi.spyOn(crypto.subtle, "importKey");
      const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
      try {
        const byVersionKey = await store.byVersion(1);
        const activeKey = await store.active();
        expect(activeKey).toBe(byVersionKey);

        const tripKeyQueries = prepareSpy.mock.calls.filter(([sql]) =>
          /FROM\s+trip_key\b/i.test(sql),
        );
        expect(tripKeyQueries).toHaveLength(1);
        expect(importSpy.mock.calls.length + decryptSpy.mock.calls.length).toBe(2);
      } finally {
        prepareSpy.mockRestore();
        importSpy.mockRestore();
        decryptSpy.mockRestore();
      }
    }
  });

  it("evicts failed byVersion(1) entries after a missing key row or transient D1 error without poisoning active()", async () => {
    const ring = makeKeyring();

    // Missing key row: byVersion(1) fails and never provisions; active() still provisions; retry succeeds.
    {
      const store = new TripKeyStore(env.DB, "t1", ring);
      await expect(store.byVersion(1)).rejects.toThrow("No trip data key version 1");

      const rowAfterMiss = await env.DB.prepare("SELECT version FROM trip_key WHERE trip_id = ?")
        .bind("t1")
        .first<{ version: number }>();
      expect(rowAfterMiss).toBeNull();

      const provisioned = await store.active();
      expect(provisioned.version).toBe(1);

      const retried = await store.byVersion(1);
      expect(retried).toBe(provisioned);

      // Mismatched version rejects without poisoning version 1 or active().
      await expect(store.byVersion(2)).rejects.toThrow("No trip data key version 2");
      expect(await store.byVersion(1)).toBe(provisioned);
      expect(await store.active()).toBe(provisioned);
    }

    // Transient D1 error: evicted on rejection so a subsequent call succeeds.
    {
      const store = new TripKeyStore(env.DB, "t1", ring);
      const originalPrepare = env.DB.prepare.bind(env.DB);
      let failOnce = true;
      const prepareSpy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
        if (failOnce && /FROM\s+trip_key\b/i.test(sql)) {
          failOnce = false;
          const failingStmt = originalPrepare(sql);
          vi.spyOn(failingStmt, "bind").mockReturnValue({
            ...failingStmt,
            first: () => Promise.reject(new Error("transient D1 failure")),
          } as unknown as D1PreparedStatement);
          return failingStmt;
        }
        return originalPrepare(sql);
      });
      try {
        await expect(store.byVersion(1)).rejects.toThrow("transient D1 failure");
        const key = await store.byVersion(1);
        expect(key.version).toBe(1);
      } finally {
        prepareSpy.mockRestore();
      }
    }
  });
});

describe("TenantRepo.tripCipher caching", () => {
  const K = 6;

  it("coalesces K concurrent tripCipher calls into 1 trip query and returns the same TripCipher instance", async () => {
    const ring = makeKeyring();
    const repo = new TripProbe(env.DB, ctxA);
    const prepareSpy = vi.spyOn(env.DB, "prepare");
    try {
      const ciphers = await Promise.all(
        Array.from({ length: K }, () => repo.getTripCipher(ring, "t1")),
      );
      expect(ciphers).toHaveLength(K);
      for (const cipher of ciphers) {
        expect(cipher).toBe(ciphers[0]);
      }

      const tripQueries = prepareSpy.mock.calls.filter(([sql]) =>
        /SELECT\s+id\s+FROM\s+trip\b/i.test(sql),
      );
      expect(tripQueries).toHaveLength(1);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it("evicts rejected entries on NotFoundError and transient D1 failure", async () => {
    const ring = makeKeyring();
    const repo = new TripProbe(env.DB, ctxA);

    // Missing trip rejects with NotFoundError and is evicted so later creation succeeds.
    await expect(repo.getTripCipher(ring, "t-late")).rejects.toThrow(NotFoundError);
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t-late", "hh-a", "Created Later", new Date().toISOString())
      .run();
    const createdCipher = await repo.getTripCipher(ring, "t-late");
    expect(createdCipher.tripId).toBe("t-late");

    // Transient D1 error on t1 is evicted so subsequent call succeeds.
    const repo2 = new TripProbe(env.DB, ctxA);
    const originalPrepare = env.DB.prepare.bind(env.DB);
    let failOnce = true;
    const prepareSpy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (failOnce && /SELECT\s+id\s+FROM\s+trip\b/i.test(sql)) {
        failOnce = false;
        const failingStmt = originalPrepare(sql);
        vi.spyOn(failingStmt, "bind").mockReturnValue({
          ...failingStmt,
          first: () => Promise.reject(new Error("transient trip query failure")),
        } as unknown as D1PreparedStatement);
        return failingStmt;
      }
      return originalPrepare(sql);
    });
    try {
      await expect(repo2.getTripCipher(ring, "t1")).rejects.toThrow("transient trip query failure");
      const cipher = await repo2.getTripCipher(ring, "t1");
      expect(cipher.tripId).toBe("t1");
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it("does not evict a newer keyring entry when an older keyring call rejects", async () => {
    const ringA = makeKeyring("kek-a");
    const ringB = makeKeyring("kek-b");
    const repo = new TripProbe(env.DB, ctxA);

    let rejectFirst!: (err: Error) => void;
    const deferredFailure = new Promise<never>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const originalPrepare = env.DB.prepare.bind(env.DB);
    let interceptFirst = true;
    const prepareSpy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (interceptFirst && /SELECT\s+id\s+FROM\s+trip\b/i.test(sql)) {
        interceptFirst = false;
        const stmt = originalPrepare(sql);
        vi.spyOn(stmt, "bind").mockReturnValue({
          ...stmt,
          first: () => deferredFailure,
        } as unknown as D1PreparedStatement);
        return stmt;
      }
      return originalPrepare(sql);
    });
    try {
      const firstCall = repo.getTripCipher(ringA, "t1");
      // Replace the memo entry with ringB before ringA fails.
      const cipherB = await repo.getTripCipher(ringB, "t1");
      expect(cipherB.tripId).toBe("t1");

      rejectFirst(new Error("stale ringA failure"));
      await expect(firstCall).rejects.toThrow("stale ringA failure");

      // ringB's cached entry must still be intact (no additional D1 query).
      const beforeCount = prepareSpy.mock.calls.filter(([sql]) =>
        /SELECT\s+id\s+FROM\s+trip\b/i.test(sql),
      ).length;
      const cipherB2 = await repo.getTripCipher(ringB, "t1");
      const afterCount = prepareSpy.mock.calls.filter(([sql]) =>
        /SELECT\s+id\s+FROM\s+trip\b/i.test(sql),
      ).length;
      expect(cipherB2).toBe(cipherB);
      expect(afterCount).toBe(beforeCount);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it("still rejects collaborator reads for other trips via assertCollaborationTrip", async () => {
    const ring = makeKeyring();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t1-other", "hh-a", "Other hh-a trip", new Date().toISOString())
      .run();

    class CollaborativeTripProbe extends TripProbe {
      static override readonly collaborationAware = true;
    }

    const collabCtx: HouseholdContext = {
      householdId: "hh-a",
      userId: "u2",
      role: "admin",
      collaboration: {
        tripId: "t1",
        callerHouseholdId: "hh-b",
        callerHouseholdRole: "owner",
        collaboratorRole: "contributor",
      },
    };
    const repo = new CollaborativeTripProbe(env.DB, collabCtx);
    const cipher = await repo.getTripCipher(ring, "t1");
    expect(cipher.tripId).toBe("t1");

    const prepareSpy = vi.spyOn(env.DB, "prepare");
    try {
      await expect(repo.getTripCipher(ring, "t1-other")).rejects.toThrow(NotFoundError);
      expect(prepareSpy).not.toHaveBeenCalled();
    } finally {
      prepareSpy.mockRestore();
    }
  });
});
