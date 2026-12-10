/**
 * Seeds the `user` and `household_member` rows behind the synthetic contexts
 * a test acts as. Writes re-check live membership in SQL (#96 writer fence:
 * the caller must still be an owner/admin of the household), so a fixture
 * whose context has no membership row would be -- correctly -- refused.
 * Call it after the fixture's households exist.
 */
export async function seedMembers(
  db: D1Database,
  members: readonly { householdId: string; userId: string; role: string; email?: string }[],
): Promise<void> {
  for (const m of members) {
    await db
      .prepare("INSERT OR IGNORE INTO user (id, email, created_at) VALUES (?, ?, ?)")
      .bind(m.userId, m.email ?? `${m.userId}@members.fixture.test`, new Date().toISOString())
      .run();
    await db
      .prepare(
        "INSERT OR REPLACE INTO household_member (household_id, user_id, role) VALUES (?, ?, ?)",
      )
      .bind(m.householdId, m.userId, m.role)
      .run();
  }
}
