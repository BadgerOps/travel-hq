import { TenantRepo, RepoError } from "./base.js";
import type { HouseholdContext } from "./base.js";
import type { ExtractionProvider } from "../ingest/providers.js";

export type AiQuotaEnv = {
  AI_DAILY_EXTRACTION_LIMIT?: string;
  AI_MONTHLY_EXTRACTION_LIMIT?: string;
};
export class AiQuotaError extends RepoError {
  constructor() {
    super(
      "Workers AI extraction limit reached. Try again after the UTC quota resets or use your own Anthropic key.",
    );
  }
}
function cap(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("Invalid AI extraction quota configuration");
  }
  return Number(value);
}
export class AiUsageRepo extends TenantRepo {
  constructor(
    private readonly usageDb: D1Database,
    ctx: HouseholdContext,
  ) {
    super(usageDb, ctx);
  }

  async usage(env: AiQuotaEnv, now = new Date()) {
    const day = now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const row = await this.get<{ monthly: number; daily: number }>(
      `SELECT COALESCE(SUM(extractions), 0) AS monthly,
              COALESCE(SUM(CASE WHEN day = ?2 THEN extractions ELSE 0 END), 0) AS daily
         FROM ai_usage WHERE {scope} AND substr(day, 1, 7) = ?3`,
      day,
      month,
    );
    return {
      ...row!,
      month,
      dailyLimit: cap(env.AI_DAILY_EXTRACTION_LIMIT, 20),
      monthlyLimit: cap(env.AI_MONTHLY_EXTRACTION_LIMIT, 200),
    };
  }

  async reserve(env: AiQuotaEnv, now = new Date()): Promise<void> {
    this.requireWrite();
    const day = now.toISOString().slice(0, 10);
    // A single SQLite write serializes competing reservations. Both predicates
    // and the inserted household use this repository's trusted context.
    const result = await this.usageDb
      .prepare(`
      INSERT INTO ai_usage (household_id, day, extractions)
      SELECT ?1, ?2, 1 WHERE
        (SELECT COALESCE(SUM(extractions), 0) FROM ai_usage
          WHERE household_id = ?1 AND substr(day, 1, 7) = ?3) < ?4
        AND (SELECT COALESCE(SUM(extractions), 0) FROM ai_usage
          WHERE household_id = ?1 AND day = ?2) < ?5
      ON CONFLICT(household_id, day) DO UPDATE SET extractions = extractions + 1
    `)
      .bind(
        this.ctx.householdId,
        day,
        day.slice(0, 7),
        cap(env.AI_MONTHLY_EXTRACTION_LIMIT, 200),
        cap(env.AI_DAILY_EXTRACTION_LIMIT, 20),
      )
      .run();
    if (result.meta.changes === 0) throw new AiQuotaError();
  }

  /** Charge attempts, including provider failures; BYO providers are exempt. */
  limit(provider: ExtractionProvider | undefined, env: AiQuotaEnv): ExtractionProvider | undefined {
    if (!provider || provider.name !== "workers-ai") return provider;
    return {
      name: provider.name,
      extract: async (prompt) => {
        await this.reserve(env);
        return provider.extract(prompt);
      },
    };
  }
}
