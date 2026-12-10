import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";

// Migration 0021 adds a partial unique index on (household_id, message_id)
// for stored rows. Nothing enforced that before, so it first clears the
// Message-ID on later duplicates. This replays those two statements, taken
// verbatim from the migration, against a database that has the duplicates
// the old race could have produced.

function migrationStatements(): { dedupe: string; createIndex: string } {
  const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0021_"));
  if (!migration) throw new Error("migration 0021 not found");
  // The migration reader may keep a statement's leading `--` comment block
  // attached to it (the one in use after the dependency upgrades does), so
  // match on the SQL that follows the comments.
  const statements = migration.queries.map(withoutLeadingComments);
  const dedupe = statements.find((q) => /^UPDATE inbound_email\s+SET message_id = NULL/i.test(q));
  const createIndex = statements.find((q) =>
    /^CREATE UNIQUE INDEX idx_inbound_email_stored_message_id/.test(q),
  );
  if (!dedupe || !createIndex) throw new Error("expected statements missing from migration 0021");
  return { dedupe, createIndex };
}

function withoutLeadingComments(sql: string): string {
  return sql.replace(/^(?:\s*--[^\n]*(?:\n|$))*\s*/, "");
}

async function insert(
  id: string,
  household: string,
  messageId: string,
  receivedAt: string,
  extra: Partial<{ status: string; raw: string }> = {},
) {
  await env.DB.prepare(
    `INSERT INTO inbound_email (id, household_id, from_address, to_address, message_id, raw, status, received_at)
     VALUES (?, ?, 'a@example.com', 'trips@example.com', ?, ?, ?, ?)`,
  )
    .bind(id, household, messageId, extra.raw ?? "v2.1.x.y", extra.status ?? "received", receivedAt)
    .run();
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, id, now)
      .run();
  }
});

describe("migration 0021 stored Message-ID uniqueness", () => {
  it("keeps the earliest stored copy's Message-ID, clears later ones, then indexes cleanly", async () => {
    const { dedupe, createIndex } = migrationStatements();
    await env.DB.exec("DROP INDEX idx_inbound_email_stored_message_id");
    try {
      await insert("first", "hh-a", "<m@x>", "2026-01-01T00:00:00.000Z");
      await insert("second", "hh-a", "<m@x>", "2026-01-02T00:00:00.000Z", { status: "extracted" });
      await insert("outage", "hh-a", "<m@x>", "2025-12-31T00:00:00.000Z", {
        status: "failed",
        raw: "",
      });
      await insert("other-household", "hh-b", "<m@x>", "2026-01-03T00:00:00.000Z");

      await env.DB.prepare(dedupe).run();
      await env.DB.prepare(createIndex).run();
    } finally {
      await env.DB.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_inbound_email_stored_message_id ON inbound_email(household_id, message_id) WHERE message_id IS NOT NULL AND NOT (status = 'failed' AND raw = '' AND raw_r2_key IS NULL AND raw_purged_at IS NULL)",
      );
    }

    const { results } = await env.DB.prepare(
      "SELECT id, message_id FROM inbound_email ORDER BY id",
    ).all();
    expect(results).toEqual([
      { id: "first", message_id: "<m@x>" },
      { id: "other-household", message_id: "<m@x>" },
      // The metadata-only outage row is outside the index; it keeps its id.
      { id: "outage", message_id: "<m@x>" },
      { id: "second", message_id: null },
    ]);
  });

  it("is enforced: a second stored row with the same Message-ID is refused", async () => {
    await insert("first", "hh-a", "<m@x>", "2026-01-01T00:00:00.000Z");
    await expect(insert("second", "hh-a", "<m@x>", "2026-01-02T00:00:00.000Z")).rejects.toThrow(
      /UNIQUE/,
    );
    // ...but not a metadata-only failed row, nor another household's copy.
    await insert("outage", "hh-a", "<m@x>", "2026-01-03T00:00:00.000Z", {
      status: "failed",
      raw: "",
    });
    await insert("b", "hh-b", "<m@x>", "2026-01-04T00:00:00.000Z");
  });
});
