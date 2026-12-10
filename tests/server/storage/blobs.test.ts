import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { HouseholdCipher, Keyring } from "../../../src/server/crypto/envelope.js";
import { HouseholdKeyStore, householdCipher } from "../../../src/server/repos/household-key.js";
import {
  BlobKeyError,
  TenantBlobStore,
  parseTenantBlobKey,
  tenantBlobKey,
} from "../../../src/server/storage/blobs.js";
import type { BlobCategory } from "../../../src/server/storage/blobs.js";

// Issue #95: TenantBlobStore is the only door into the private BLOBS bucket.
// It must (1) confine every key to tenants/{householdId}/{category}/{id},
// (2) refuse anything that could escape that prefix, and (3) hold only
// ciphertext that opens under the owning household's DEK and exact AAD.

const kek = new Keyring("kek-1", { "kek-1": crypto.getRandomValues(new Uint8Array(32)) });
const MESSAGE = "Subject: Your trip\r\n\r\nRecord locator ZX9QPL, passport C03X72119";

function storeFor(householdId: string): TenantBlobStore {
  return TenantBlobStore.forCipher(env.BLOBS, householdCipher(env.DB, householdId, kek));
}

async function rawObject(key: string): Promise<Uint8Array | null> {
  const object = await env.BLOBS.get(key);
  return object ? new Uint8Array(await object.arrayBuffer()) : null;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM household_key");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, id, now)
      .run();
  }
  const listed = await env.BLOBS.list();
  for (const object of listed.objects) await env.BLOBS.delete(object.key);
});

describe("tenant key layout", () => {
  it("builds tenants/{householdId}/{category}/{id}", () => {
    expect(tenantBlobKey("hh-a", "inbound-email", "01J0ABC")).toBe(
      "tenants/hh-a/inbound-email/01J0ABC",
    );
    expect(storeFor("hh-a").key("inbound-email", "x1")).toBe("tenants/hh-a/inbound-email/x1");
  });

  const TRAVERSALS = [
    "..",
    ".",
    "../hh-b",
    "..%2Fhh-b",
    "a/b",
    "a\\b",
    "/abs",
    "",
    " ",
    ".hidden",
    "x\u0000y",
    "x\ny",
    "%2e%2e",
    "a".repeat(129),
  ];

  it.each(TRAVERSALS)("rejects id %j", (id) => {
    expect(() => tenantBlobKey("hh-a", "inbound-email", id)).toThrow(BlobKeyError);
  });

  it.each(TRAVERSALS)("rejects household id %j", (householdId) => {
    expect(() => tenantBlobKey(householdId, "inbound-email", "x1")).toThrow(BlobKeyError);
  });

  it("rejects categories outside the allowlist", () => {
    for (const category of ["trip-photos", "../inbound-email", "inbound-email/..", ""]) {
      expect(() => tenantBlobKey("hh-a", category as BlobCategory, "x1")).toThrow(BlobKeyError);
    }
  });

  it("rejects traversal attempts at put/get/delete before touching R2", async () => {
    const store = storeFor("hh-a");
    await expect(store.put("inbound-email", "../../hh-b/inbound-email/x", MESSAGE)).rejects.toThrow(
      BlobKeyError,
    );
    await expect(store.get("inbound-email", "..")).rejects.toThrow(BlobKeyError);
    await expect(store.delete("inbound-email", "a/b")).rejects.toThrow(BlobKeyError);
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("parses a stored key only when it is canonical AND names this household", () => {
    expect(parseTenantBlobKey("hh-a", "tenants/hh-a/inbound-email/x1")).toEqual({
      category: "inbound-email",
      id: "x1",
    });
    for (const key of [
      "tenants/hh-b/inbound-email/x1",
      "tenants/hh-a/inbound-email/x1/extra",
      "tenants/hh-a/inbound-email/../x1",
      "tenants/hh-a/../hh-b/inbound-email",
      "other/hh-a/inbound-email/x1",
      "tenants//inbound-email/x1",
      "tenants/hh-a/inbound-email/",
      "/tenants/hh-a/inbound-email/x1",
    ]) {
      expect(() => parseTenantBlobKey("hh-a", key), key).toThrow(BlobKeyError);
    }
  });

  it("refuses a cipher for a different household than the store", () => {
    expect(
      () => new TenantBlobStore(env.BLOBS, "hh-a", householdCipher(env.DB, "hh-b", kek)),
    ).toThrow(BlobKeyError);
  });
});

describe("encryption at rest", () => {
  it("puts only ciphertext and gets the plaintext back", async () => {
    const store = storeFor("hh-a");
    const key = await store.put("inbound-email", "m1", MESSAGE);
    expect(key).toBe("tenants/hh-a/inbound-email/m1");

    const stored = await rawObject(key);
    const asText = new TextDecoder().decode(stored!);
    expect(asText).not.toContain("ZX9QPL");
    expect(asText).not.toContain("C03X72119");
    expect(asText.slice(0, 2)).toBe("v2");

    expect(await store.getText("inbound-email", "m1")).toBe(MESSAGE);
    expect(await store.getTextByKey(key)).toBe(MESSAGE);
  });

  it("returns null for an object that does not exist", async () => {
    expect(await storeFor("hh-a").getText("inbound-email", "missing")).toBeNull();
  });

  it("deletes, including by a stored key", async () => {
    const store = storeFor("hh-a");
    const key = await store.put("inbound-email", "m1", MESSAGE);
    await store.deleteByKey(key);
    expect(await rawObject(key)).toBeNull();
  });

  it("a delete-only store (the retention cron) cannot read or write", async () => {
    const eraser = new TenantBlobStore(env.BLOBS, "hh-a");
    await expect(eraser.put("inbound-email", "m1", MESSAGE)).rejects.toThrow(/deletion only/);
    const key = await storeFor("hh-a").put("inbound-email", "m1", MESSAGE);
    await expect(eraser.getTextByKey(key)).rejects.toThrow(/deletion only/);
    await eraser.deleteByKey(key);
    expect(await rawObject(key)).toBeNull();
  });
});

describe("adversarial: Household A blobs under Household B", () => {
  it("B's store refuses A's key outright", async () => {
    const key = await storeFor("hh-a").put("inbound-email", "m1", MESSAGE);
    await expect(storeFor("hh-b").getTextByKey(key)).rejects.toThrow(BlobKeyError);
    await expect(storeFor("hh-b").deleteByKey(key)).rejects.toThrow(BlobKeyError);
    // ...and A's object is untouched by B's attempted delete.
    expect(await storeFor("hh-a").getTextByKey(key)).toBe(MESSAGE);
  });

  it("A's object copied byte-for-byte into B's prefix fails to decrypt under B's key", async () => {
    const keyA = await storeFor("hh-a").put("inbound-email", "m1", MESSAGE);
    const storeB = storeFor("hh-b");
    await storeB.put("inbound-email", "own", "B provisions its own DEK");
    await env.BLOBS.put(storeB.key("inbound-email", "m1"), (await rawObject(keyA))!);
    await expect(storeB.getText("inbound-email", "m1")).rejects.toThrow();
  });

  it("fails even with A's DEK when the AAD names household B", async () => {
    const keyA = await storeFor("hh-a").put("inbound-email", "m1", MESSAGE);
    const forged = TenantBlobStore.forCipher(
      env.BLOBS,
      new HouseholdCipher("hh-b", kek, new HouseholdKeyStore(env.DB, "hh-a", kek)),
    );
    await env.BLOBS.put(forged.key("inbound-email", "m1"), (await rawObject(keyA))!);
    await expect(forged.getText("inbound-email", "m1")).rejects.toThrow();
  });

  it("A's object copied to another id inside A fails (AAD binds the id)", async () => {
    const store = storeFor("hh-a");
    const key = await store.put("inbound-email", "m1", MESSAGE);
    await env.BLOBS.put(store.key("inbound-email", "m2"), (await rawObject(key))!);
    await expect(store.getText("inbound-email", "m2")).rejects.toThrow();
  });

  it("a tampered object fails authentication", async () => {
    const store = storeFor("hh-a");
    const key = await store.put("inbound-email", "m1", MESSAGE);
    const bytes = (await rawObject(key))!;
    const last = bytes.length - 1;
    bytes[last] = (bytes[last] ?? 0) ^ 0x01;
    await env.BLOBS.put(key, bytes);
    await expect(store.getText("inbound-email", "m1")).rejects.toThrow();
  });
});
