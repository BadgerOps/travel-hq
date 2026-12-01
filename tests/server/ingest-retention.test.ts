import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { ENCRYPTION_UNAVAILABLE, handleInboundEmail } from "../../src/server/ingest.js";
import { ValidationError } from "../../src/server/repos/base.js";
import { Keyring } from "../../src/server/crypto/envelope.js";
import { HouseholdSettingsRepo } from "../../src/server/repos/household-settings.js";
import { InboundEmailRepo } from "../../src/server/repos/inbound-email.js";
import type { HouseholdContext } from "../../src/server/repos/base.js";
import { RAW_RETENTION_UNRESOLVED_DAYS } from "../../src/shared/email-retention.js";

const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };

// The ENCRYPTION_KEY secret's on-the-wire shape: "<key id> <base64 32 bytes>".
const KEY_BYTES = crypto.getRandomValues(new Uint8Array(32));
const ENCRYPTION_KEY = `k1 ${btoa(String.fromCharCode(...KEY_BYTES))}`;
const ring = new Keyring("k1", { k1: KEY_BYTES });

const AUTH_PASS = "mx.cloudflare.net; dkim=pass; spf=pass smtp.mailfrom=example.com; dmarc=pass";
const BODY = "Subject: Trip\r\n\r\nConfirmation ABC123 at the Grand Hotel";

function fakeMessage(
  rawText = BODY,
  { to = "trips@badgerops.foo", messageId }: { to?: string; messageId?: string } = {},
): ForwardableEmailMessage {
  const headers = new Headers({ "Authentication-Results": AUTH_PASS });
  if (messageId) headers.set("Message-ID", messageId);
  return {
    from: "badger@example.com",
    to,
    raw: new Response(rawText).body ?? new ReadableStream(),
    headers,
    rawSize: rawText.length,
    canBeForwarded: true,
    setReject: () => {},
    async forward() {
      return { messageId: "test-message-id" };
    },
    async reply() {
      return { messageId: "test-reply-id" };
    },
  };
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household_settings");
  await env.DB.exec("DELETE FROM household");
  await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
    .bind("hh-a", "A", new Date().toISOString())
    .run();
  await new HouseholdSettingsRepo(env.DB, ctxA).updateSettings({
    forwardAddress: "trips@badgerops.foo",
    senderAllowlist: ["badger@example.com"],
  });
});

describe("email() ingest raw lifecycle", () => {
  it("seals the message before it reaches D1 when a keyring is configured", async () => {
    await handleInboundEmail(fakeMessage(), { DB: env.DB, ENCRYPTION_KEY });

    const row = await env.DB.prepare("SELECT id, raw, raw_encryption FROM inbound_email")
      .first<{ id: string; raw: string; raw_encryption: string }>();
    expect(row?.raw_encryption).toBe("envelope");
    expect(row?.raw).not.toContain("ABC123");
    // No BLOBS binding in this env: sealed v2 (household DEK) in D1 instead.
    expect(row?.raw).toMatch(/^v2\./);
    expect((await InboundEmailRepo.forIngest(env.DB, "hh-a", ring).findById(row!.id))?.raw).toBe(BODY);
  });

  it("writes the message to private R2, DEK-sealed, when the BLOBS bucket is bound", async () => {
    await handleInboundEmail(fakeMessage(), { DB: env.DB, ENCRYPTION_KEY, BLOBS: env.BLOBS });

    const row = await env.DB.prepare("SELECT id, raw, raw_encryption, raw_r2_key FROM inbound_email")
      .first<{ id: string; raw: string; raw_encryption: string; raw_r2_key: string | null }>();
    // D1 holds only the pointer; the message is nowhere in the row.
    expect(row?.raw).toBe("");
    expect(row?.raw_r2_key).toBe(`tenants/hh-a/inbound-email/${row!.id}`);

    const object = await env.BLOBS.get(row!.raw_r2_key!);
    const stored = new TextDecoder().decode(await object!.arrayBuffer());
    expect(stored).not.toContain("ABC123");

    const reader = InboundEmailRepo.forIngest(env.DB, "hh-a", ring, env.BLOBS);
    const email = await reader.findById(row!.id);
    expect(email?.raw).toBe(BODY);
    expect(email?.rawState).toBe("retained");
    await env.BLOBS.delete(row!.raw_r2_key!);
  });

  for (const [label, key] of [
    ["missing", undefined],
    ["malformed", "k1 not-base64!!"],
  ] as const) {
    it(`keeps metadata only, never plaintext, when the key is ${label}`, async () => {
      // #95: the old fallback stored the body as plaintext in D1. Now nothing
      // new is written in the clear: the row records what arrived and that
      // the body was NOT stored and must be resent.
      const message = fakeMessage();
      await handleInboundEmail(message, { DB: env.DB, ENCRYPTION_KEY: key });

      const row = await env.DB.prepare("SELECT raw, raw_encryption, raw_r2_key, status, error FROM inbound_email")
        .first<{ raw: string; raw_encryption: string; raw_r2_key: string | null; status: string; error: string }>();
      expect(row).toMatchObject({ raw: "", raw_r2_key: null, status: "failed", error: ENCRYPTION_UNAVAILABLE });
      expect(JSON.stringify(row)).not.toContain("ABC123");
    });
  }

  it("never forwards a matched household's mail to the global fallback on a key outage", async () => {
    // Two tenants, one global FALLBACK_FORWARD_TO. Whoever reads that inbox
    // is not a member of either household, so neither household's mail may
    // be handed to it just because the key is broken.
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind("hh-b", "B", new Date().toISOString())
      .run();
    await new HouseholdSettingsRepo(env.DB, { householdId: "hh-b", userId: "u2", role: "owner" }).updateSettings({
      forwardAddress: "trips-b@badgerops.foo",
      senderAllowlist: ["badger@example.com"],
    });

    for (const to of ["trips@badgerops.foo", "trips-b@badgerops.foo"]) {
      const message = fakeMessage(BODY, { to });
      const forward = vi.spyOn(message, "forward");
      await handleInboundEmail(message, { DB: env.DB, FALLBACK_FORWARD_TO: "fallback@example.com" });
      expect(forward, to).not.toHaveBeenCalled();
    }

    const { results } = await env.DB.prepare(
      "SELECT household_id, raw, status, error FROM inbound_email ORDER BY household_id",
    ).all<{ household_id: string; raw: string; status: string; error: string }>();
    expect(results.map((r) => r.household_id)).toEqual(["hh-a", "hh-b"]);
    for (const row of results) {
      expect(row).toMatchObject({ raw: "", status: "failed" });
      // Honest wording: says it was not stored and must be resent, and never
      // claims a forward that did not happen.
      expect(row.error).toBe(ENCRYPTION_UNAVAILABLE);
      expect(row.error).toMatch(/not stored/);
      expect(row.error).toMatch(/resend/i);
      expect(row.error).not.toMatch(/forward/i);
    }
  });

  it("accepts the same Message-ID redelivered after the key is restored", async () => {
    const MESSAGE_ID = "<outage-redelivery@example.com>";
    await handleInboundEmail(fakeMessage(BODY, { messageId: MESSAGE_ID }), { DB: env.DB });
    expect(
      await env.DB.prepare("SELECT status, raw FROM inbound_email").all(),
    ).toMatchObject({ results: [{ status: "failed", raw: "" }] });

    // Key fixed; the sender (or Email Routing) redelivers the identical message.
    await handleInboundEmail(fakeMessage(BODY, { messageId: MESSAGE_ID }), { DB: env.DB, ENCRYPTION_KEY });

    const { results } = await env.DB.prepare(
      "SELECT id, status, raw, raw_encryption FROM inbound_email WHERE status <> 'failed'",
    ).all<{ id: string; status: string; raw: string; raw_encryption: string }>();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ raw_encryption: "envelope" });
    expect(results[0]!.raw).toMatch(/^v2\./);
    expect(results[0]!.raw).not.toContain("ABC123");
    expect((await InboundEmailRepo.forIngest(env.DB, "hh-a", ring).findById(results[0]!.id))?.raw).toBe(BODY);
  });

  it("still suppresses a redelivery of a message that WAS stored", async () => {
    const MESSAGE_ID = "<stored-once@example.com>";
    await handleInboundEmail(fakeMessage(BODY, { messageId: MESSAGE_ID }), { DB: env.DB, ENCRYPTION_KEY });
    await handleInboundEmail(fakeMessage(BODY, { messageId: MESSAGE_ID }), { DB: env.DB, ENCRYPTION_KEY });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inbound_email").first<{ n: number }>()).toEqual({ n: 1 });
  });

  it("still suppresses a redelivery of a stored message whose body retention purged", async () => {
    const MESSAGE_ID = "<purged-later@example.com>";
    await handleInboundEmail(fakeMessage(BODY, { messageId: MESSAGE_ID }), { DB: env.DB, ENCRYPTION_KEY });
    await env.DB.prepare(
      "UPDATE inbound_email SET status = 'failed', raw = '', raw_encryption = 'plaintext', raw_purged_at = ?",
    )
      .bind(new Date().toISOString())
      .run();
    await handleInboundEmail(fakeMessage(BODY, { messageId: MESSAGE_ID }), { DB: env.DB, ENCRYPTION_KEY });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inbound_email").first<{ n: number }>()).toEqual({ n: 1 });
  });

  it("refuses at the repository layer to store a new body without a key", async () => {
    await expect(
      InboundEmailRepo.forIngest(env.DB, "hh-a").create({ from: "a@example.com", to: "trips@badgerops.foo", raw: BODY }),
    ).rejects.toThrow(ValidationError);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inbound_email").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("still reads a legacy plaintext row written before encryption existed", async () => {
    await env.DB.prepare(
      `INSERT INTO inbound_email (id, household_id, from_address, to_address, raw, status, received_at)
       VALUES ('legacy', 'hh-a', 'a@example.com', 'trips@badgerops.foo', ?, 'received', ?)`,
    )
      .bind(BODY, new Date().toISOString())
      .run();
    for (const reader of [InboundEmailRepo.forIngest(env.DB, "hh-a"), InboundEmailRepo.forIngest(env.DB, "hh-a", ring)]) {
      expect((await reader.findById("legacy"))?.raw).toBe(BODY);
    }
  });

  it("sweeps expired raw as a side effect of new mail arriving", async () => {
    // No cron trigger exists for this Worker, so ingest is one of the two
    // places the retention policy actually gets enforced.
    const stale = await InboundEmailRepo.forIngest(env.DB, "hh-a", ring).create({
      from: "old@example.com",
      to: "trips@badgerops.foo",
      raw: "Subject: Old\r\n\r\nAn expired confirmation",
    });
    await env.DB.prepare("UPDATE inbound_email SET received_at = ? WHERE id = ?")
      .bind(
        new Date(Date.now() - (RAW_RETENTION_UNRESOLVED_DAYS + 1) * 86_400_000).toISOString(),
        stale.id,
      )
      .run();

    await handleInboundEmail(fakeMessage(), { DB: env.DB, ENCRYPTION_KEY });

    const reader = InboundEmailRepo.forIngest(env.DB, "hh-a", ring);
    const swept = await reader.findById(stale.id);
    expect(swept?.rawState).toBe("purged");
    expect(swept?.raw).toBe("");
    // The mail that triggered the sweep is itself untouched.
    expect((await reader.list()).filter((e) => e.rawState === "retained")).toHaveLength(1);
  });
});
