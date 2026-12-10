import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { HouseholdSettingsRepo } from "../../../src/server/repos/household-settings.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { householdCipher } from "../../../src/server/repos/household-key.js";
import { resolveExtractionProvider } from "../../../src/server/ingest/providers.js";
import type { AnthropicClientFactory } from "../../../src/server/ingest/providers.js";

// Issue #95 review finding 5: a household's Anthropic API key is sealed under
// that household's DEK with AAD naming its settings row. Household A's sealed
// key copied into household B's row must not decrypt there — otherwise B's
// extractions would run (and bill) on A's credential.

const ring = new Keyring("kek-1", { "kek-1": crypto.getRandomValues(new Uint8Array(32)) });
const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const ctxB: HouseholdContext = { householdId: "hh-b", userId: "u2", role: "owner" };
const A_KEY = "sk-ant-household-a-secret";

beforeEach(async () => {
  for (const t of ["household_settings", "household_key", "household"])
    await env.DB.exec(`DELETE FROM ${t}`);
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, id, now)
      .run();
  }
});

/** Resolve the provider for one household and report which API key (if any) it would use. */
async function keyUsedBy(ctx: HouseholdContext): Promise<string | null> {
  const settings = await new HouseholdSettingsRepo(env.DB, ctx, ring).getIngestSettings();
  let used: string | null = null;
  const factory = ((apiKey: string) => {
    used = apiKey;
    return { create: vi.fn() };
  }) as unknown as AnthropicClientFactory;
  const provider = await resolveExtractionProvider({
    settings,
    ai: { run: vi.fn() },
    cipher: householdCipher(env.DB, ctx.householdId, ring),
    anthropicClientFactory: factory,
    logContext: "test",
  });
  // AnthropicProvider builds its client (with the key) in its constructor.
  return provider?.name === "anthropic" ? used : null;
}

describe("Anthropic API key isolation", () => {
  it("seals new keys as v2 and the owning household can use them", async () => {
    await new HouseholdSettingsRepo(env.DB, ctxA, ring).updateSettings({
      aiProvider: "anthropic",
      anthropicApiKey: A_KEY,
    });
    const row = await env.DB.prepare(
      "SELECT anthropic_api_key FROM household_settings WHERE household_id = 'hh-a'",
    ).first<{ anthropic_api_key: string }>();
    expect(row!.anthropic_api_key).toMatch(/^v2\./);
    expect(row!.anthropic_api_key).not.toContain("secret");
    expect(await keyUsedBy(ctxA)).toBe(A_KEY);
  });

  it("Household B cannot decrypt or use Household A's sealed key copied into its row", async () => {
    await new HouseholdSettingsRepo(env.DB, ctxA, ring).updateSettings({
      aiProvider: "anthropic",
      anthropicApiKey: A_KEY,
    });
    await new HouseholdSettingsRepo(env.DB, ctxB, ring).updateSettings({
      aiProvider: "anthropic",
      anthropicApiKey: "sk-ant-b",
    });
    await env.DB.prepare(
      `UPDATE household_settings
          SET anthropic_api_key = (SELECT anthropic_api_key FROM household_settings WHERE household_id = 'hh-a')
        WHERE household_id = 'hh-b'`,
    ).run();

    // Falls back to Workers AI; A's credential is never handed to a client.
    expect(await keyUsedBy(ctxB)).toBeNull();
    const stolen = (await new HouseholdSettingsRepo(env.DB, ctxB, ring).getIngestSettings())
      .anthropicApiKeyCiphertext!;
    await expect(
      householdCipher(env.DB, "hh-b", ring).open(
        { table: "household_settings", rowId: "hh-b", field: "anthropic_api_key" },
        stolen,
      ),
    ).rejects.toThrow();
  });

  it("still uses a legacy v1 key stored before #95", async () => {
    await new HouseholdSettingsRepo(env.DB, ctxA, ring).updateSettings({
      aiProvider: "anthropic",
      anthropicApiKey: "placeholder",
    });
    await env.DB.prepare(
      "UPDATE household_settings SET anthropic_api_key = ? WHERE household_id = 'hh-a'",
    )
      .bind(await ring.encrypt(A_KEY))
      .run();
    expect(await keyUsedBy(ctxA)).toBe(A_KEY);
  });
});
