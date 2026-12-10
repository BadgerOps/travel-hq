import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import {
  InboundEmailRepo,
  INBOUND_EMAIL_STATUSES,
} from "../../../src/server/repos/inbound-email.js";
import { ForbiddenError, NotFoundError, ValidationError } from "../../../src/server/repos/base.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";

/** Seeds and reads inbound mail: new bodies are never stored without a key (#95). */
const ring = new Keyring("test-seed", { "test-seed": crypto.getRandomValues(new Uint8Array(32)) });

const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const ctxB: HouseholdContext = { householdId: "hh-b", userId: "u2", role: "admin" };

beforeEach(async () => {
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
    .bind("hh-a", "A", now)
    .run();
  await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
    .bind("hh-b", "B", now)
    .run();
});

let seq = 0;
/**
 * Each call is a DIFFERENT message: a household stores one copy per
 * Message-ID (idx_inbound_email_stored_message_id, migration 0021), so
 * fixtures that create several rows need distinct ids. The first call in a
 * test still gets the plain id the assertions below name.
 */
function baseInput() {
  return {
    from: "badger@example.com",
    to: "trips@example.foo",
    subject: "Flight confirmation ABC123",
    messageId: seq++ === 0 ? "<abc123@example.com>" : `<abc123-${seq}@example.com>`,
    raw: "From: badger@example.com\r\nSubject: Flight confirmation ABC123\r\n\r\nBody",
  };
}

beforeEach(() => {
  seq = 0;
});

describe("InboundEmailRepo", () => {
  it("creates a received row by default and round-trips every field", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const created = await repo.create(baseInput());

    expect(created.id).toBeTruthy();
    expect(created.status).toBe("received");
    expect(created.error).toBeNull();
    expect(created.from).toBe("badger@example.com");
    expect(created.to).toBe("trips@example.foo");
    expect(created.subject).toBe("Flight confirmation ABC123");
    expect(created.messageId).toBe("<abc123@example.com>");
    expect(created.raw).toContain("Body");
    expect(created.receivedAt).toBeTruthy();
    expect(await repo.findById(created.id)).toEqual(created);
  });

  it("defaults optional metadata (subject, messageId, error) to null", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const created = await repo.create({ from: "a@b.com", to: "trips@example.foo", raw: "raw" });
    expect(created.subject).toBeNull();
    expect(created.messageId).toBeNull();
    expect(created.error).toBeNull();
  });

  it("creates rejected and failed rows with a reason", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const rejected = await repo.create({
      ...baseInput(),
      status: "rejected",
      error: "sender is not on the household allowlist",
    });
    expect(rejected.status).toBe("rejected");
    expect(rejected.error).toBe("sender is not on the household allowlist");

    const failed = await repo.create({
      ...baseInput(),
      status: "failed",
      error: "Ingest failed: boom",
    });
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("Ingest failed: boom");
  });

  it("refuses to create a row born extracted — that state is transition-only", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    await expect(repo.create({ ...baseInput(), status: "extracted" as never })).rejects.toThrow(
      ValidationError,
    );
  });

  it("is tenant-scoped: household B never sees A's mail", async () => {
    const created = await new InboundEmailRepo(env.DB, ctxA, ring).create(baseInput());
    const repoB = new InboundEmailRepo(env.DB, ctxB, ring);
    expect(await repoB.findById(created.id)).toBeUndefined();
    expect(await repoB.list()).toEqual([]);
    expect(await repoB.listByStatus("received")).toEqual([]);
  });

  it("forIngest writes scoped to the resolved household with a synthetic context", async () => {
    const created = await InboundEmailRepo.forIngest(env.DB, "hh-a", ring).create(baseInput());
    const rows = await env.DB.prepare("SELECT household_id FROM inbound_email WHERE id = ?")
      .bind(created.id)
      .all<{ household_id: string }>();
    expect(rows.results).toEqual([{ household_id: "hh-a" }]);
    expect(await new InboundEmailRepo(env.DB, ctxB, ring).findById(created.id)).toBeUndefined();
  });

  it("blocks a viewer from creating rows", async () => {
    const viewer = new InboundEmailRepo(env.DB, { ...ctxA, role: "viewer" });
    await expect(viewer.create(baseInput())).rejects.toThrow(ForbiddenError);
  });

  it("lists newest first; listByStatus filters and returns queue (oldest-first) order", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const first = await repo.create({ ...baseInput(), subject: "first" });
    const second = await repo.create({ ...baseInput(), subject: "second" });
    const rejected = await repo.create({
      ...baseInput(),
      subject: "spam",
      status: "rejected",
      error: "nope",
    });

    expect((await repo.list()).map((e) => e.id)).toEqual([rejected.id, second.id, first.id]);
    expect((await repo.listByStatus("received")).map((e) => e.id)).toEqual([first.id, second.id]);
    expect((await repo.listByStatus("rejected")).map((e) => e.id)).toEqual([rejected.id]);
    expect(await repo.listByStatus("extracted")).toEqual([]);
  });

  it("rejects an unknown status in listByStatus", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    await expect(repo.listByStatus("bogus" as never)).rejects.toThrow(ValidationError);
  });

  it("marks a received row extracted (the #6 success transition)", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const created = await repo.create(baseInput());
    const extracted = await repo.markExtracted(created.id);
    expect(extracted.status).toBe("extracted");
    expect(extracted.error).toBeNull();
    expect((await repo.findById(created.id))?.status).toBe("extracted");
  });

  it("marks a received row failed with a reason (the #6 failure transition)", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const created = await repo.create(baseInput());
    const failed = await repo.markFailed(created.id, "extractor returned no JSON");
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("extractor returned no JSON");
    expect((await repo.findById(created.id))?.error).toBe("extractor returned no JSON");
  });

  it("requires a non-empty reason for markFailed", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const created = await repo.create(baseInput());
    await expect(repo.markFailed(created.id, "  ")).rejects.toThrow(ValidationError);
  });

  it("throws NotFoundError when transitioning a row that is not in this household", async () => {
    const created = await new InboundEmailRepo(env.DB, ctxA, ring).create(baseInput());
    const repoB = new InboundEmailRepo(env.DB, ctxB, ring);
    await expect(repoB.markExtracted(created.id)).rejects.toThrow(NotFoundError);
    await expect(repoB.markFailed(created.id, "x")).rejects.toThrow(NotFoundError);
    // And the row in A is untouched.
    expect((await new InboundEmailRepo(env.DB, ctxA, ring).findById(created.id))?.status).toBe(
      "received",
    );
  });

  it("only transitions out of received — terminal states never move again", async () => {
    const repo = new InboundEmailRepo(env.DB, ctxA, ring);
    const extracted = await repo.create(baseInput());
    await repo.markExtracted(extracted.id);
    await expect(repo.markExtracted(extracted.id)).rejects.toThrow(ValidationError);
    await expect(repo.markFailed(extracted.id, "again")).rejects.toThrow(ValidationError);

    const rejected = await repo.create({ ...baseInput(), status: "rejected", error: "nope" });
    await expect(repo.markExtracted(rejected.id)).rejects.toThrow(ValidationError);
  });

  it("blocks a viewer from transitioning rows", async () => {
    const created = await new InboundEmailRepo(env.DB, ctxA, ring).create(baseInput());
    const viewer = new InboundEmailRepo(env.DB, { ...ctxA, role: "viewer" });
    await expect(viewer.markExtracted(created.id)).rejects.toThrow(ForbiddenError);
  });

  it("blocks household viewers and elevated trip guests from findById while keeping forIngest working", async () => {
    const created = await InboundEmailRepo.forIngest(env.DB, "hh-a", ring).create(baseInput());

    const viewer = new InboundEmailRepo(env.DB, { ...ctxA, role: "viewer" }, ring);
    await expect(viewer.findById(created.id)).rejects.toThrow(ForbiddenError);

    const elevatedTripEditor = new InboundEmailRepo(
      env.DB,
      { ...ctxA, role: "admin", householdRole: "viewer", tripRole: "editor" },
      ring,
    );
    await expect(elevatedTripEditor.findById(created.id)).rejects.toThrow(ForbiddenError);

    const ingestRead = await InboundEmailRepo.forIngest(env.DB, "hh-a", ring).findById(created.id);
    expect(ingestRead?.id).toBe(created.id);
    expect(ingestRead?.raw).toContain("Body");
  });

  it("keeps the exported status vocabulary in sync with the schema CHECK", async () => {
    expect(INBOUND_EMAIL_STATUSES).toEqual(["received", "extracted", "failed", "rejected"]);
    // The CHECK constraint rejects anything outside the vocabulary.
    const now = new Date().toISOString();
    await expect(
      env.DB.prepare(
        "INSERT INTO inbound_email (id, household_id, from_address, to_address, raw, status, received_at) VALUES (?,?,?,?,?,?,?)",
      )
        .bind("bad", "hh-a", "a@b.com", "t@b.foo", "raw", "bogus", now)
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });

  describe("findMetadataByIds", () => {
    it("returns an empty Map without querying when given no ids", async () => {
      const prepareSpy = vi.spyOn(env.DB, "prepare");
      try {
        const repo = new InboundEmailRepo(env.DB, ctxA);
        const result = await repo.findMetadataByIds([]);
        expect(result.size).toBe(0);
        expect(prepareSpy).not.toHaveBeenCalled();
      } finally {
        prepareSpy.mockRestore();
      }
    });

    it("deduplicates ids, skips missing ids, and isolates across households", async () => {
      const repoAWithRing = new InboundEmailRepo(env.DB, ctxA, ring);
      const repoBWithRing = new InboundEmailRepo(env.DB, ctxB, ring);

      const first = await repoAWithRing.create({ ...baseInput(), subject: "First trip" });
      const second = await repoAWithRing.create({
        ...baseInput(),
        subject: "Rejected mail",
        status: "rejected",
        error: "not allowlisted",
      });
      const otherHousehold = await repoBWithRing.create({ ...baseInput(), subject: "Household B" });

      const repoA = new InboundEmailRepo(env.DB, ctxA);
      const result = await repoA.findMetadataByIds([
        first.id,
        first.id,
        second.id,
        "missing-id",
        otherHousehold.id,
      ]);

      expect(result.size).toBe(2);
      expect(result.get(first.id)).toEqual({
        id: first.id,
        from: first.from,
        to: first.to,
        subject: "First trip",
        status: "received",
        error: null,
        receivedAt: first.receivedAt,
      });
      expect(result.get(second.id)).toEqual({
        id: second.id,
        from: second.from,
        to: second.to,
        subject: "Rejected mail",
        status: "rejected",
        error: "not allowlisted",
        receivedAt: second.receivedAt,
      });
      expect(result.has("missing-id")).toBe(false);
      expect(result.has(otherHousehold.id)).toBe(false);
    });

    it("chunks queries over 90 unique ids below D1's bind-parameter limit", async () => {
      const now = new Date().toISOString();
      const ids: string[] = [];
      const statements: D1PreparedStatement[] = [];
      for (let i = 0; i < 95; i++) {
        const id = `bulk-email-${String(i).padStart(3, "0")}`;
        ids.push(id);
        statements.push(
          env.DB.prepare(
            `INSERT INTO inbound_email
               (id, household_id, from_address, to_address, subject, raw, raw_encryption, status, received_at)
             VALUES (?, 'hh-a', ?, 'trips@example.foo', ?, 'sealed-blob', 'envelope', 'received', ?)`,
          ).bind(id, `sender${i}@example.com`, `Subject ${i}`, now),
        );
      }
      await env.DB.batch(statements);

      const repo = new InboundEmailRepo(env.DB, ctxA);
      const result = await repo.findMetadataByIds(ids);
      expect(result.size).toBe(95);
      expect(result.get(ids[0]!)?.subject).toBe("Subject 0");
      expect(result.get(ids[94]!)?.subject).toBe("Subject 94");
    });

    it("reads sealed rows without a keyring and logs zero console.warn calls", async () => {
      const created = await new InboundEmailRepo(env.DB, ctxA, ring).create(baseInput());
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const repoWithoutRing = new InboundEmailRepo(env.DB, ctxA);
        const result = await repoWithoutRing.findMetadataByIds([created.id]);
        expect(result.get(created.id)).toEqual({
          id: created.id,
          from: created.from,
          to: created.to,
          subject: created.subject,
          status: created.status,
          error: created.error,
          receivedAt: created.receivedAt,
        });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
