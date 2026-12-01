import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { InboundEmailRepo } from "../../../src/server/repos/inbound-email.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { RAW_RETENTION_EXTRACTED_DAYS, RAW_RETENTION_UNRESOLVED_DAYS } from "../../../src/shared/email-retention.js";

// Issue #95: new raw mail lives DEK-sealed in the private BLOBS bucket, with
// only the object key in D1; rows written before (plaintext, v1 envelope, v2
// envelope in D1) keep reading; the retention sweep erases the object.

const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const ctxB: HouseholdContext = { householdId: "hh-b", userId: "u2", role: "owner" };
const ring = new Keyring("k1", { k1: crypto.getRandomValues(new Uint8Array(32)) });

const MESSAGE = "From: badger@example.com\r\nSubject: Flight\r\n\r\nRecord locator ABC123";

function input(overrides: Record<string, unknown> = {}) {
  return { from: "badger@example.com", to: "trips@badgerops.foo", subject: "Flight", raw: MESSAGE, ...overrides };
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

async function arrivedDaysAgo(id: string, days: number): Promise<void> {
  await env.DB.prepare("UPDATE inbound_email SET received_at = ? WHERE id = ?").bind(daysAgo(days), id).run();
}

async function columns(id: string) {
  return env.DB.prepare("SELECT raw, raw_encryption, raw_r2_key, raw_purged_at FROM inbound_email WHERE id = ?")
    .bind(id)
    .first<{ raw: string; raw_encryption: string; raw_r2_key: string | null; raw_purged_at: string | null }>();
}

async function objectExists(key: string): Promise<boolean> {
  return (await env.BLOBS.head(key)) !== null;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household_key");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)").bind(id, id, now).run();
  }
  for (const object of (await env.BLOBS.list()).objects) await env.BLOBS.delete(object.key);
});

describe("raw mail in private R2", () => {
  it("stores the message only in R2, sealed, under the tenant prefix", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const created = await repo.create(input());

    const row = await columns(created.id);
    expect(row).toMatchObject({ raw: "", raw_encryption: "envelope", raw_r2_key: `tenants/hh-a/inbound-email/${created.id}` });
    const stored = new TextDecoder().decode(await (await env.BLOBS.get(row!.raw_r2_key!))!.arrayBuffer());
    expect(stored).not.toContain("ABC123");

    expect(created.raw).toBe(MESSAGE);
    expect(created.rawState).toBe("retained");
    expect((await repo.list())[0]?.raw).toBe(MESSAGE);
  });

  it("keeps an empty message out of R2 entirely", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const rejected = await repo.create(input({ raw: "", status: "rejected", error: "not allowlisted" }));
    expect((await columns(rejected.id))?.raw_r2_key).toBeNull();
    expect(rejected.rawState).toBe("never-stored");
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("removes the object again if the row insert fails", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    // A value D1 cannot bind makes the INSERT fail after the object is put.
    await expect(repo.create(input({ subject: { not: "bindable" } }))).rejects.toThrow();
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("reports a missing object as unreadable instead of dropping the row", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const created = await repo.create(input());
    await env.BLOBS.delete((await columns(created.id))!.raw_r2_key!);
    const found = await repo.findById(created.id);
    expect(found?.rawState).toBe("unreadable");
    expect(found?.subject).toBe("Flight");
  });

  it("reports unreadable without a bucket or ring rather than throwing", async () => {
    const created = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    for (const reader of [new InboundEmailRepo(env.DB, ctxA, ring), new InboundEmailRepo(env.DB, ctxA, undefined, env.BLOBS)]) {
      expect((await reader.findById(created.id))?.rawState).toBe("unreadable");
    }
  });
});

describe("adversarial: raw_r2_key tampering", () => {
  it("will not follow a key pointing at another household's object", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const repoB = new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS);
    const b = await repoB.create(input({ raw: "B's own message" }));
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?")
      .bind((await columns(a.id))!.raw_r2_key, b.id)
      .run();
    const found = await repoB.findById(b.id);
    expect(found?.rawState).toBe("unreadable");
    expect(found?.raw).not.toContain("ABC123");
  });

  it("will not follow a key pointing at a sibling row in the same household", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const first = await repo.create(input());
    const second = await repo.create(input({ raw: "second" }));
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?")
      .bind((await columns(first.id))!.raw_r2_key, second.id)
      .run();
    expect((await repo.findById(second.id))?.rawState).toBe("unreadable");
  });

  it("fails to decrypt household A's object copied into household B's prefix", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const repoB = new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS);
    const b = await repoB.create(input({ raw: "B's own message" }));
    const bKey = (await columns(b.id))!.raw_r2_key!;
    const aBytes = await (await env.BLOBS.get((await columns(a.id))!.raw_r2_key!))!.arrayBuffer();
    await env.BLOBS.put(bKey, aBytes);
    expect((await repoB.findById(b.id))?.rawState).toBe("unreadable");
  });
});

describe("legacy D1 rows keep reading alongside R2 rows", () => {
  it("reads plaintext, v1 envelope and v2-in-D1 rows through a bucket-enabled repo", async () => {
    const insert = (id: string, raw: string, enc: string) =>
      env.DB.prepare(
        `INSERT INTO inbound_email (id, household_id, from_address, to_address, raw, raw_encryption, status, received_at)
         VALUES (?, 'hh-a', 'a@example.com', 'trips@badgerops.foo', ?, ?, 'received', ?)`,
      )
        .bind(id, raw, enc, daysAgo(1))
        .run();
    await insert("legacy-plain", MESSAGE, "plaintext");
    await insert("legacy-v1", await ring.encrypt(MESSAGE), "envelope");
    const v2 = await new InboundEmailRepo(env.DB, ctxA, ring).create(input()); // ring, no bucket

    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    for (const id of ["legacy-plain", "legacy-v1", v2.id]) {
      const found = await repo.findById(id);
      expect(found?.raw, id).toBe(MESSAGE);
      expect(found?.rawState, id).toBe("retained");
    }
    expect((await columns(v2.id))?.raw).toMatch(/^v2\./);
  });
});

describe("retention purge with R2", () => {
  it("per-household sweep deletes the object, then clears the row", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const old = await repo.create(input());
    const fresh = await repo.create(input());
    await repo.markExtracted(old.id);
    await arrivedDaysAgo(old.id, RAW_RETENTION_EXTRACTED_DAYS + 1);
    const oldKey = (await columns(old.id))!.raw_r2_key!;
    const freshKey = (await columns(fresh.id))!.raw_r2_key!;

    expect(await repo.purgeExpiredRaw()).toEqual([old.id]);

    expect(await objectExists(oldKey)).toBe(false);
    expect(await objectExists(freshKey)).toBe(true);
    const row = await columns(old.id);
    expect(row).toMatchObject({ raw: "", raw_r2_key: null, raw_encryption: "plaintext" });
    expect(row?.raw_purged_at).not.toBeNull();
    expect((await repo.findById(old.id))?.rawState).toBe("purged");
    // Idempotent.
    expect(await repo.purgeExpiredRaw()).toEqual([]);
  });

  it("sweeps D1 and R2 rows together", async () => {
    const d1Row = await new InboundEmailRepo(env.DB, ctxA, ring).create(input());
    const repo = new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS);
    const r2Row = await repo.create(input());
    await arrivedDaysAgo(d1Row.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    await arrivedDaysAgo(r2Row.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    expect((await repo.purgeExpiredRaw()).sort()).toEqual([d1Row.id, r2Row.id].sort());
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("leaves R2 rows alone when swept without a bucket, so no object is orphaned", async () => {
    const created = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    await arrivedDaysAgo(created.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    const key = (await columns(created.id))!.raw_r2_key!;

    expect(await new InboundEmailRepo(env.DB, ctxA, ring).purgeExpiredRaw()).toEqual([]);
    expect(await InboundEmailRepo.purgeExpiredRawEverywhere(env.DB)).toBe(0);
    expect((await columns(created.id))?.raw_r2_key).toBe(key);
    expect(await objectExists(key)).toBe(true);
  });

  it("the cron sweep erases expired objects across households, and only expired ones", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const b = await new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS).create(input());
    const keep = await new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS).create(input());
    await arrivedDaysAgo(a.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);
    await arrivedDaysAgo(b.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);

    expect(await InboundEmailRepo.purgeExpiredRawEverywhere(env.DB, new Date(), env.BLOBS)).toBe(2);
    expect((await env.BLOBS.list()).objects.map((o) => o.key)).toEqual([`tenants/hh-b/inbound-email/${keep.id}`]);
    expect((await columns(a.id))?.raw_r2_key).toBeNull();
    expect((await columns(b.id))?.raw_r2_key).toBeNull();
  });

  it("the cron sweep skips a row whose stored key names another household", async () => {
    const a = await new InboundEmailRepo(env.DB, ctxA, ring, env.BLOBS).create(input());
    const b = await new InboundEmailRepo(env.DB, ctxB, ring, env.BLOBS).create(input());
    const bKey = (await columns(b.id))!.raw_r2_key!;
    await env.DB.prepare("UPDATE inbound_email SET raw_r2_key = ? WHERE id = ?").bind(bKey, a.id).run();
    await arrivedDaysAgo(a.id, RAW_RETENTION_UNRESOLVED_DAYS + 1);

    expect(await InboundEmailRepo.purgeExpiredRawEverywhere(env.DB, new Date(), env.BLOBS)).toBe(0);
    expect((await columns(a.id))?.raw_r2_key).toBe(bKey);
    // B's object survived a delete issued on A's behalf.
    expect(await objectExists(bKey)).toBe(true);
  });
});
