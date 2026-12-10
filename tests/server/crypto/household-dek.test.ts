import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { HouseholdCipher, Keyring, fieldAad } from "../../../src/server/crypto/envelope.js";
import type { FieldRef } from "../../../src/server/crypto/envelope.js";
import { HouseholdKeyStore, householdCipher } from "../../../src/server/repos/household-key.js";
import { PersonRepo } from "../../../src/server/repos/person.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";

// Issue #95: per-household DEKs wrapped by the server KEK, AAD-bound to
// household + table + row + field. Every test here is an attempt to make a
// value written for one place open somewhere else.

const kek = new Keyring("kek-1", { "kek-1": crypto.getRandomValues(new Uint8Array(32)) });
const REF: FieldRef = { table: "person", rowId: "p-1", field: "passport_number" };
const SECRET = "C03X72119";

beforeEach(async () => {
  await env.DB.exec("DELETE FROM person");
  await env.DB.exec("DELETE FROM household_key");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, id, now)
      .run();
  }
});

async function wrappedRow(householdId: string) {
  return env.DB.prepare("SELECT * FROM household_key WHERE household_id = ?")
    .bind(householdId)
    .first<{ household_id: string; version: number; kek_id: string; wrapped_dek: string }>();
}

describe("household DEK provisioning", () => {
  it("provisions one wrapped 256-bit DEK per household, on first seal, under the active KEK", async () => {
    expect(await wrappedRow("hh-a")).toBeNull();
    await householdCipher(env.DB, "hh-a", kek).seal(REF, SECRET);

    const row = await wrappedRow("hh-a");
    expect(row).toMatchObject({ household_id: "hh-a", version: 1, kek_id: "kek-1" });
    // The DEK itself is never stored: only its AES-GCM wrap (iv.ct+tag).
    expect(row!.wrapped_dek).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(await wrappedRow("hh-b")).toBeNull();
  });

  it("converges concurrent first seals on a single DEK", async () => {
    const a1 = householdCipher(env.DB, "hh-a", kek);
    const a2 = householdCipher(env.DB, "hh-a", kek);
    const [s1, s2] = await Promise.all([a1.seal(REF, "one"), a2.seal(REF, "two")]);

    const { results } = await env.DB.prepare(
      "SELECT * FROM household_key WHERE household_id = 'hh-a'",
    ).all();
    expect(results).toHaveLength(1);
    // Whichever request lost the race re-read the winner's key, so a fresh
    // cipher opens both values.
    const reader = householdCipher(env.DB, "hh-a", kek);
    expect(await reader.open(REF, s1)).toBe("one");
    expect(await reader.open(REF, s2)).toBe("two");
  });

  it("gives each household a different DEK", async () => {
    await householdCipher(env.DB, "hh-a", kek).seal(REF, SECRET);
    await householdCipher(env.DB, "hh-b", kek).seal(REF, SECRET);
    expect((await wrappedRow("hh-a"))!.wrapped_dek).not.toBe(
      (await wrappedRow("hh-b"))!.wrapped_dek,
    );
  });
});

describe("v2 envelopes", () => {
  it("round-trips and carries the DEK version, never the plaintext", async () => {
    const cipher = householdCipher(env.DB, "hh-a", kek);
    const sealed = await cipher.seal(REF, SECRET);
    expect(sealed).toMatch(/^v2\.1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain(SECRET);
    expect(await cipher.open(REF, sealed)).toBe(SECRET);
  });

  it("still opens a legacy v1 envelope through the KEK ring", async () => {
    const legacy = await kek.encrypt(SECRET);
    expect(legacy).toMatch(/^v1\.kek-1\./);
    expect(await householdCipher(env.DB, "hh-a", kek).open(REF, legacy)).toBe(SECRET);
  });

  it("uses the exact AAD format v2|household:<id>|<table>:<rowId>:<field>", () => {
    expect(fieldAad("hh-a", REF)).toBe("v2|household:hh-a|person:p-1:passport_number");
  });

  it("refuses AAD components that could alias another location", () => {
    for (const bad of [
      { ...REF, rowId: "p-1:passport_number" },
      { ...REF, table: "person|x" },
      { ...REF, field: "" },
    ]) {
      expect(() => fieldAad("hh-a", bad)).toThrow(/invalid/i);
    }
    expect(() => fieldAad("hh:a", REF)).toThrow(/invalid/i);
  });
});

describe("adversarial: Household A ciphertext under Household B", () => {
  it("fails under Household B's own key", async () => {
    const sealedA = await householdCipher(env.DB, "hh-a", kek).seal(REF, SECRET);
    // B has a DEK of its own (version 1 too), so the version lookup succeeds
    // and it is the key itself that refuses.
    await householdCipher(env.DB, "hh-b", kek).seal(REF, "b's own value");
    await expect(householdCipher(env.DB, "hh-b", kek).open(REF, sealedA)).rejects.toThrow();
  });

  it("fails even when B is handed A's DEK, because the AAD names household A", async () => {
    const sealedA = await householdCipher(env.DB, "hh-a", kek).seal(REF, SECRET);
    // A forged cipher: household B's identity, household A's key material.
    // This is what a bug that loads the wrong household's key row would do.
    const forged = new HouseholdCipher("hh-b", kek, new HouseholdKeyStore(env.DB, "hh-a", kek));
    await expect(forged.open(REF, sealedA)).rejects.toThrow();
  });

  it("fails when B has no DEK at all", async () => {
    const sealedA = await householdCipher(env.DB, "hh-a", kek).seal(REF, SECRET);
    await expect(householdCipher(env.DB, "hh-b", kek).open(REF, sealedA)).rejects.toThrow(
      /no data key/i,
    );
  });

  it("refuses A's wrapped DEK copied onto B's key row (the wrap is household-bound)", async () => {
    const sealedA = await householdCipher(env.DB, "hh-a", kek).seal(REF, SECRET);
    const a = await wrappedRow("hh-a");
    await env.DB.prepare(
      "INSERT INTO household_key (household_id, version, kek_id, wrapped_dek, created_at) VALUES (?,?,?,?,?)",
    )
      .bind("hh-b", 1, a!.kek_id, a!.wrapped_dek, new Date().toISOString())
      .run();
    await expect(householdCipher(env.DB, "hh-b", kek).open(REF, sealedA)).rejects.toThrow();
  });

  it("cannot be unwrapped by a different KEK ring", async () => {
    const sealedA = await householdCipher(env.DB, "hh-a", kek).seal(REF, SECRET);
    const otherKek = new Keyring("kek-1", { "kek-1": crypto.getRandomValues(new Uint8Array(32)) });
    await expect(householdCipher(env.DB, "hh-a", otherKek).open(REF, sealedA)).rejects.toThrow();
  });
});

describe("adversarial: wrong AAD within one household", () => {
  const cases: [string, FieldRef][] = [
    ["another row", { ...REF, rowId: "p-2" }],
    ["another field", { ...REF, field: "redress_number" }],
    ["another table", { ...REF, table: "booking" }],
  ];
  for (const [label, wrong] of cases) {
    it(`fails when opened as ${label}`, async () => {
      const cipher = householdCipher(env.DB, "hh-a", kek);
      const sealed = await cipher.seal(REF, SECRET);
      await expect(cipher.open(wrong, sealed)).rejects.toThrow();
    });
  }

  it("fails on a single flipped ciphertext character", async () => {
    const cipher = householdCipher(env.DB, "hh-a", kek);
    const sealed = await cipher.seal(REF, SECRET);
    const last = sealed.at(-2) === "A" ? "B" : "A";
    const tampered = `${sealed.slice(0, -2)}${last}${sealed.at(-1)}`;
    await expect(cipher.open(REF, tampered)).rejects.toThrow();
  });
});

describe("adversarial: PersonRepo end to end", () => {
  const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
  const ctxB: HouseholdContext = { householdId: "hh-b", userId: "u2", role: "owner" };

  it("stores document numbers as v2 and a column copied across households will not reveal", async () => {
    const ava = await new PersonRepo(env.DB, ctxA, kek).create({
      displayName: "Ava",
      passportNumber: SECRET,
    });
    const bob = await new PersonRepo(env.DB, ctxB, kek).create({
      displayName: "Bob",
      passportNumber: "B0000001",
    });

    const stolen = await env.DB.prepare("SELECT passport_number FROM person WHERE id = ?")
      .bind(ava.id)
      .first<{ passport_number: string }>();
    expect(stolen!.passport_number).toMatch(/^v2\./);

    // A database-level attacker (or an unscoped-SQL bug) moves A's sealed
    // passport onto B's row. Under v1 this decrypted cleanly in B.
    await env.DB.prepare("UPDATE person SET passport_number = ? WHERE id = ?")
      .bind(stolen!.passport_number, bob.id)
      .run();
    await expect(
      new PersonRepo(env.DB, ctxB, kek).revealDocument(bob.id, "passport_number"),
    ).rejects.toThrow();
  });

  it("a column copied between two people in the SAME household will not reveal either", async () => {
    const repo = new PersonRepo(env.DB, ctxA, kek);
    const ava = await repo.create({ displayName: "Ava", passportNumber: SECRET });
    const cal = await repo.create({ displayName: "Cal" });
    await env.DB.prepare(
      "UPDATE person SET passport_number = (SELECT passport_number FROM person WHERE id = ?) WHERE id = ?",
    )
      .bind(ava.id, cal.id)
      .run();
    await expect(repo.revealDocument(cal.id, "passport_number")).rejects.toThrow();
    expect((await repo.revealDocument(ava.id, "passport_number")).value).toBe(SECRET);
  });

  it("keeps revealing a legacy v1 passport written before #95", async () => {
    const repo = new PersonRepo(env.DB, ctxA, kek);
    const ava = await repo.create({ displayName: "Ava" });
    await env.DB.prepare("UPDATE person SET passport_number = ? WHERE id = ?")
      .bind(await kek.encrypt(SECRET), ava.id)
      .run();
    expect((await repo.revealDocument(ava.id, "passport_number")).value).toBe(SECRET);
    expect((await repo.findById(ava.id))?.passportNumberMasked).toBe("••••2119");
  });
});
