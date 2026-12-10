import { TenantRepo, ForbiddenError, RateLimitError, ValidationError } from "./base.js";
import type { HouseholdContext } from "./base.js";
import { assertNotMasked } from "../crypto/envelope.js";
import type { FieldRef, Keyring } from "../crypto/envelope.js";
import { generateForwardAddress, normalizeIngestDomain } from "../ingest/address.js";
import { normalizeEmail } from "../oidc/tokens.js";
import {
  DEFAULT_WORKERS_AI_MAX_TOKENS,
  DEFAULT_WORKERS_AI_MODEL,
  MAX_WORKERS_AI_MAX_TOKENS,
  MIN_WORKERS_AI_MAX_TOKENS,
  isSupportedWorkersAiModel,
} from "../../shared/workers-ai-models.js";

/** Backwards-compatible server export of the shared extractor default. */
export const DEFAULT_AI_MODEL = DEFAULT_WORKERS_AI_MODEL;
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-4-8";
export const AI_PROVIDERS = ["workers-ai", "anthropic"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];
export const MAX_EXTRACTION_INSTRUCTIONS_CHARS = 2_000;
export const MAX_FORWARD_ADDRESS_ROTATIONS_PER_DAY = 5;
const MAX_ADDRESS_GENERATION_ATTEMPTS = 5;

/**
 * Prepares the initial `household_settings` INSERT for a newly founded
 * household (#110). Seeds the owner's normalized email into `sender_allowlist`
 * so forwarding works on try #1, and generates a fresh memorable ingest
 * address whenever `ingestDomain` is configured.
 *
 * Accepts an optional `claim` guard so `InviteStore.redeem()` can keep its
 * whole batch conditional on the winning invite claim.
 */
export async function initialHouseholdSettingsStatement(
  db: D1Database,
  householdId: string,
  ownerEmail: string,
  ingestDomain: string | undefined,
  at: string,
  claim?: { sql: string; params: unknown[] },
): Promise<D1PreparedStatement> {
  const email = normalizeEmail(ownerEmail);
  const allowlist = email ? JSON.stringify([email]) : "[]";
  let forwardAddress: string | null = null;
  if (ingestDomain) {
    const normalized = normalizeIngestDomain(ingestDomain);
    for (let attempt = 0; attempt < MAX_ADDRESS_GENERATION_ATTEMPTS; attempt++) {
      const candidate = generateForwardAddress(normalized);
      const clash = await db
        .prepare(
          `SELECT 1 AS taken FROM household_settings WHERE forward_address = ?
           UNION ALL
           SELECT 1 AS taken FROM retired_forward_address WHERE forward_address = ?
           LIMIT 1`,
        )
        .bind(candidate, candidate)
        .first();
      if (!clash) {
        forwardAddress = candidate;
        break;
      }
    }
    if (!forwardAddress) {
      throw new Error("Unable to allocate a unique forward address");
    }
  }

  if (claim) {
    return db
      .prepare(
        `INSERT INTO household_settings (household_id, forward_address, sender_allowlist, ai_model, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE ${claim.sql}`,
      )
      .bind(
        householdId,
        forwardAddress,
        allowlist,
        DEFAULT_WORKERS_AI_MODEL,
        at,
        at,
        ...claim.params,
      );
  }
  return db
    .prepare(
      `INSERT INTO household_settings (household_id, forward_address, sender_allowlist, ai_model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(householdId, forwardAddress, allowlist, DEFAULT_WORKERS_AI_MODEL, at, at);
}

/**
 * One wording for one condition. The pre-check in updateSettings and the
 * UNIQUE constraint that backstops it are the same rejection observed before
 * and after the write, and a caller must not be able to tell which one caught
 * it — a different message would be the only visible trace of a race the
 * caller can do nothing about.
 */
const FORWARD_ADDRESS_TAKEN = "Unable to configure forward address";

export type HouseholdSettings = {
  /** Where mail for this household is sent; null = ingest not configured. */
  forwardAddress: string | null;
  /**
   * Addresses and/or bare domains permitted to submit mail, enforced by the
   * ingest handler together with DMARC/SPF. Empty = no ingest at all.
   */
  senderAllowlist: string[];
  /** The Workers AI model id the extractor runs. */
  aiModel: string;
  /** Maximum output tokens available to Workers AI, including reasoning. */
  aiMaxTokens: number;
  aiProvider: AiProvider;
  anthropicModel: string;
  /** The only credential state exposed outside the repository. */
  anthropicKeyConfigured: boolean;
  extractionInstructions: string;
};

export type IngestHouseholdSettings = HouseholdSettings & {
  /** Encrypted envelope for runtime use only; never serialize this type. */
  anthropicApiKeyCiphertext: string | null;
};

/**
 * Every field optional: absent leaves the stored value untouched (same
 * tri-state convention as UpdatePersonInput). `forwardAddress: null` clears
 * the address; the allowlist has no null case — clearing it is `[]`.
 */
export type UpdateHouseholdSettingsInput = {
  forwardAddress?: string | null;
  senderAllowlist?: string[];
  aiModel?: string;
  aiMaxTokens?: number;
  aiProvider?: AiProvider;
  anthropicModel?: string;
  /** absent = keep, null = clear, string = encrypt and replace */
  anthropicApiKey?: string | null;
  extractionInstructions?: string;
};

/**
 * What `findHouseholdByForwardAddress` resolves for the ingest handler (#4):
 * the household the inbound To: address belongs to, plus that household's
 * settings, in one lookup — so ingest never needs to fabricate a
 * HouseholdContext just to read the allowlist and model.
 */
export type ForwardAddressMatch = {
  householdId: string;
  settings: IngestHouseholdSettings;
};

/** The defaults a household with no settings row behaves as. */
export function defaultHouseholdSettings(): HouseholdSettings {
  return {
    forwardAddress: null,
    senderAllowlist: [],
    aiModel: DEFAULT_AI_MODEL,
    aiMaxTokens: DEFAULT_WORKERS_AI_MAX_TOKENS,
    aiProvider: "workers-ai",
    anthropicModel: DEFAULT_ANTHROPIC_MODEL,
    anthropicKeyConfigured: false,
    extractionInstructions: "",
  };
}

type Row = {
  forward_address: string | null;
  sender_allowlist: string;
  ai_model: string;
  ai_max_tokens: number;
  ai_provider: string;
  anthropic_model: string;
  anthropic_api_key: string | null;
  extraction_instructions: string;
};

/**
 * The v2 AAD location of a household's sealed Anthropic API key. The settings
 * table has one row per household, keyed by household_id, so that IS the row
 * id. Shared with ingest/providers.ts, which opens what this repo seals.
 */
export function anthropicApiKeyRef(householdId: string): FieldRef {
  return { table: "household_settings", rowId: householdId, field: "anthropic_api_key" };
}

export class HouseholdSettingsRepo extends TenantRepo {
  constructor(
    db: D1Database,
    ctx: HouseholdContext,
    private readonly ring?: Keyring,
  ) {
    super(db, ctx);
  }

  async provisionForwardAddress(
    domain: string | undefined,
    regenerate = false,
    now: Date = new Date(),
  ): Promise<HouseholdSettings> {
    this.requireOwnerOrAdmin();
    if (regenerate) this.requireOwner("Only owners may regenerate the forward address");
    if (!domain) {
      if (regenerate) throw new ValidationError("Email ingest domain is not configured");
      return this.getSettings();
    }
    const normalized = normalizeIngestDomain(domain);
    const at = now.toISOString();
    const day = at.slice(0, 10);

    for (let attempt = 0; attempt < MAX_ADDRESS_GENERATION_ATTEMPTS; attempt++) {
      const address = generateForwardAddress(normalized);
      const clash = await this.unscoped<{ taken: number }>(
        "Verify generated address does not collide with active or retired tombstones",
        `SELECT 1 AS taken FROM household_settings WHERE forward_address = ?
         UNION ALL
         SELECT 1 AS taken FROM retired_forward_address WHERE forward_address = ?
         LIMIT 1`,
        address,
        address,
      );
      if (clash.length > 0) continue;

      try {
        if (!regenerate) {
          // Only populate an absent address. Concurrent first visits preserve
          // the winning address and never overwrite other settings.
          await this.unscopedBatchRun(
            "Initialize this household's settings row and populate forward_address if absent",
            [
              {
                sql: `INSERT INTO household_settings (household_id, created_at, updated_at)
                      VALUES (?, ?, ?) ON CONFLICT(household_id) DO NOTHING`,
                params: [this.ctx.householdId, at, at],
              },
              {
                sql: `UPDATE household_settings SET forward_address = ?, updated_at = ?
                      WHERE household_id = ? AND forward_address IS NULL`,
                params: [address, at, this.ctx.householdId],
              },
            ],
          );
          return this.getSettings();
        }

        // Atomic single-batch rotation (#110): enforce the per-household UTC
        // daily rotation cap (max 5/day) together with the settings UPDATE so
        // any trigger failure rolls back both the address and the counter.
        const results = await this.unscopedBatchRun(
          "Atomically enforce daily rotation limit and rotate this household's forward address",
          [
            {
              sql: `INSERT INTO household_settings (household_id, created_at, updated_at)
                    VALUES (?, ?, ?) ON CONFLICT(household_id) DO NOTHING`,
              params: [this.ctx.householdId, at, at],
            },
            {
              sql: `INSERT INTO forward_address_rotation (household_id, day, rotations, last_address)
                    SELECT ?1, ?2, 1, ?4
                     WHERE COALESCE((SELECT rotations FROM forward_address_rotation
                             WHERE household_id = ?1 AND day = ?2), 0) < ?3
                    ON CONFLICT(household_id, day) DO UPDATE
                      SET rotations = rotations + 1, last_address = excluded.last_address`,
              params: [this.ctx.householdId, day, MAX_FORWARD_ADDRESS_ROTATIONS_PER_DAY, address],
            },
            {
              sql: `UPDATE household_settings SET forward_address = ?2, updated_at = ?3
                    WHERE household_id = ?1
                      AND EXISTS (
                        SELECT 1 FROM forward_address_rotation
                         WHERE household_id = ?1 AND day = ?4 AND last_address = ?2
                      )`,
              params: [this.ctx.householdId, address, at, day],
            },
          ],
        );
        if ((results[1]?.meta.changes ?? 0) === 0) {
          throw new RateLimitError(
            `Forward address can be regenerated at most ${MAX_FORWARD_ADDRESS_ROTATIONS_PER_DAY} times per day. Try again after UTC midnight.`,
          );
        }
        return this.getSettings();
      } catch (err) {
        if (isForwardAddressConflict(err) && attempt < MAX_ADDRESS_GENERATION_ATTEMPTS - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new Error("Unable to allocate a unique forward address");
  }

  /**
   * The household's settings, or the defaults when no row exists yet.
   * Owner/admin only — see requireOwnerOrAdmin below.
   */
  async getSettings(): Promise<HouseholdSettings> {
    this.requireOwnerOrAdmin();
    const row = await this.getRow();
    return row ? toSettings(row) : defaultHouseholdSettings();
  }

  /** Internal provider configuration, including only encrypted credential data. */
  async getIngestSettings(): Promise<IngestHouseholdSettings> {
    this.requireOwnerOrAdmin();
    const row = await this.getRow();
    return row
      ? toIngestSettings(row)
      : { ...defaultHouseholdSettings(), anthropicApiKeyCiphertext: null };
  }

  /**
   * Upserts the household's single settings row. Absent fields keep their
   * stored value; the first write creates the row from the defaults plus
   * whatever the caller supplied.
   */
  async updateSettings(input: UpdateHouseholdSettingsInput): Promise<HouseholdSettings> {
    // Redundant with base.ts's own requireWrite() inside run()/insert() --
    // kept as explicit intent at the top of every mutating method, matching
    // TripRepo/BookingRepo/PersonRepo.
    this.requireWrite();

    const current = await this.getRow();

    const forwardAddress =
      input.forwardAddress === undefined
        ? (current?.forward_address ?? null)
        : normalizeForwardAddress(input.forwardAddress);
    const senderAllowlist =
      input.senderAllowlist === undefined
        ? (current?.sender_allowlist ?? "[]")
        : JSON.stringify(normalizeAllowlist(input.senderAllowlist));
    const aiModel =
      input.aiModel === undefined
        ? normalizeStoredWorkersAiModel(current?.ai_model)
        : normalizeWorkersAiModel(input.aiModel);
    const aiMaxTokens =
      input.aiMaxTokens === undefined
        ? normalizeStoredWorkersAiMaxTokens(current?.ai_max_tokens)
        : normalizeWorkersAiMaxTokens(input.aiMaxTokens);
    const aiProvider =
      input.aiProvider === undefined
        ? normalizeStoredProvider(current?.ai_provider)
        : normalizeProvider(input.aiProvider);
    const anthropicModel =
      input.anthropicModel === undefined
        ? normalizeModel(current?.anthropic_model ?? DEFAULT_ANTHROPIC_MODEL, "anthropicModel")
        : normalizeModel(input.anthropicModel, "anthropicModel");
    const extractionInstructions =
      input.extractionInstructions === undefined
        ? (current?.extraction_instructions ?? "")
        : normalizeInstructions(input.extractionInstructions);

    let anthropicApiKey = current?.anthropic_api_key ?? null;
    if (input.anthropicApiKey !== undefined) {
      // Owner-only (#92): the key bills the household's own Anthropic account,
      // so setting, replacing or clearing it is a credential decision, not
      // day-to-day configuration an admin makes.
      this.requireOwner("Only household owners may change the Anthropic API key");
      if (input.anthropicApiKey === null) {
        anthropicApiKey = null;
      } else {
        rejectMasked("anthropicApiKey", input.anthropicApiKey);
        const plaintext = input.anthropicApiKey.trim();
        if (plaintext === "") {
          throw new ValidationError("anthropicApiKey must not be blank");
        }
        if (!this.ring) {
          throw new Error("HouseholdSettingsRepo requires a Keyring to store an Anthropic API key");
        }
        // v2 under the household DEK, AAD-bound to this household's settings
        // row (#95): a sealed key copied into another household's row will
        // not open there, so it cannot be used to bill this household.
        anthropicApiKey = await this.householdCipher(this.ring).seal(
          anthropicApiKeyRef(this.ctx.householdId),
          plaintext,
        );
      }
    }
    if (aiProvider === "anthropic" && anthropicApiKey === null) {
      throw new ValidationError("An Anthropic API key is required when Anthropic is selected");
    }

    if (forwardAddress !== null) {
      // ValidationError (400), not a raw UNIQUE-constraint failure (500): two
      // households claiming one forward address would make the ingest
      // handler's To: lookup ambiguous, so the column is globally unique and
      // a clash is an ordinary bad request. The check must look across
      // households by definition, hence unscoped; the schema's UNIQUE
      // constraint remains the backstop if two writes race.
      const claims = await this.unscoped<{ household_id: string }>(
        "forward_address is globally unique; a clash check must look across households",
        "SELECT household_id FROM household_settings WHERE forward_address = ?",
        forwardAddress,
      );
      if (claims.some((c) => c.household_id !== this.ctx.householdId)) {
        throw new ValidationError(FORWARD_ADDRESS_TAKEN);
      }
    }

    const now = new Date().toISOString();
    // The pre-check above and the UNIQUE constraint answer the same question
    // at two different moments, so they must give the caller the same answer.
    // A household that loses the race between them has made exactly the
    // request the pre-check rejects — it just made it a few milliseconds
    // later — and it deserves the same 400 with the same wording, not the
    // 500 a bare D1_ERROR would map to. Scoped as tightly as possible: only
    // a forward_address clash is translated, and only when this call was
    // actually setting one, so a UNIQUE violation on any other column stays
    // the unexpected server error it is.
    try {
      if (current) {
        await this.run(
          `UPDATE household_settings
              SET forward_address = CASE WHEN ?11 THEN ?2 ELSE forward_address END,
                  sender_allowlist = ?3, ai_model = ?4,
                  ai_max_tokens = ?5, ai_provider = ?6, anthropic_model = ?7,
                  anthropic_api_key = CASE WHEN ?12 THEN ?8 ELSE anthropic_api_key END,
                  extraction_instructions = ?9, updated_at = ?10
            WHERE {scope}`,
          forwardAddress,
          senderAllowlist,
          aiModel,
          aiMaxTokens,
          aiProvider,
          anthropicModel,
          anthropicApiKey,
          extractionInstructions,
          now,
          input.forwardAddress !== undefined ? 1 : 0,
          // The credential column is written ONLY when this request set or
          // cleared it. Echoing back the value read above would let an admin
          // saving unrelated settings resurrect a key an owner had just
          // cleared or rotated between our read and this write (#92).
          input.anthropicApiKey !== undefined ? 1 : 0,
        );
      } else {
        await this.insert("household_settings", {
          forward_address: forwardAddress,
          sender_allowlist: senderAllowlist,
          ai_model: aiModel,
          ai_max_tokens: aiMaxTokens,
          ai_provider: aiProvider,
          anthropic_model: anthropicModel,
          anthropic_api_key: anthropicApiKey,
          extraction_instructions: extractionInstructions,
          created_at: now,
          updated_at: now,
        });
      }
    } catch (err) {
      if (forwardAddress !== null && isForwardAddressConflict(err)) {
        throw new ValidationError(FORWARD_ADDRESS_TAKEN);
      }
      throw err;
    }

    return this.getSettings();
  }

  /** Recipient denylist lookup before a tenant is known; tombstones never expire. */
  static async isRetiredForwardAddress(db: D1Database, to: string): Promise<boolean> {
    const row = await db
      .prepare("SELECT forward_address FROM retired_forward_address WHERE forward_address = ?")
      .bind(to.trim().toLowerCase())
      .first();
    return row !== null;
  }

  /**
   * Resolves which household an inbound message belongs to by its To:
   * address, WITHOUT a HouseholdContext — the ingest handler (#4) runs
   * before any tenant is known, which is exactly why this is static. Returns
   * the household id and its settings in one lookup so the caller can check
   * the allowlist and pick the model without a second query. `undefined`
   * means no household has claimed that address and the message must not be
   * ingested.
   *
   * Raw db.prepare is legitimate here: this file lives in repos/, the layer
   * the architecture test allows to prepare statements, and the query is
   * unscoped by definition — the household id is its OUTPUT.
   */
  static async findHouseholdByForwardAddress(
    db: D1Database,
    to: string,
  ): Promise<ForwardAddressMatch | undefined> {
    const address = to.trim().toLowerCase();
    if (address === "") return undefined;
    const row = await db
      .prepare(
        `SELECT household_id, forward_address, sender_allowlist, ai_model, ai_max_tokens
                , ai_provider, anthropic_model, anthropic_api_key, extraction_instructions
           FROM household_settings
          WHERE forward_address = ?`,
      )
      .bind(address)
      .first<Row & { household_id: string }>();
    if (!row) return undefined;
    return { householdId: row.household_id, settings: toIngestSettings(row) };
  }

  private async getRow(): Promise<Row | undefined> {
    return this.get<Row>(
      `SELECT forward_address, sender_allowlist, ai_model, ai_max_tokens, ai_provider,
              anthropic_model, anthropic_api_key, extraction_instructions
         FROM household_settings WHERE {scope}`,
    );
  }

  /**
   * Settings are owner/admin only in BOTH directions, unlike ordinary domain
   * reads: the forward address and sender allowlist decide whose mail can
   * write into this household, so even seeing them is configuration access,
   * not trip-viewing. requireWrite() would deny the same role, but its
   * message ("may not modify") would be a lie on a GET.
   */
  private requireOwnerOrAdmin(): void {
    if (this.ctx.role === "viewer") {
      throw new ForbiddenError("Viewers may not access household settings");
    }
  }
}

function toSettings(r: Row): HouseholdSettings {
  return {
    forwardAddress: r.forward_address,
    senderAllowlist: parseAllowlist(r.sender_allowlist),
    aiModel: normalizeStoredWorkersAiModel(r.ai_model),
    aiMaxTokens: normalizeStoredWorkersAiMaxTokens(r.ai_max_tokens),
    aiProvider: normalizeStoredProvider(r.ai_provider),
    anthropicModel: normalizeStoredModel(r.anthropic_model, DEFAULT_ANTHROPIC_MODEL),
    anthropicKeyConfigured: r.anthropic_api_key !== null,
    extractionInstructions:
      r.extraction_instructions.length <= MAX_EXTRACTION_INSTRUCTIONS_CHARS
        ? r.extraction_instructions
        : "",
  };
}

function toIngestSettings(r: Row): IngestHouseholdSettings {
  return {
    ...toSettings(r),
    anthropicApiKeyCiphertext: r.anthropic_api_key,
  };
}

function parseAllowlist(stored: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stored);
    if (Array.isArray(parsed) && parsed.every((e): e is string => typeof e === "string")) {
      return parsed;
    }
  } catch {
    // fall through
  }
  // Corrupt stored JSON fails CLOSED: an unreadable allowlist behaves as an
  // empty one, and an empty allowlist means no sender may submit mail.
  return [];
}

/** One non-empty local part, one @, one non-empty domain, no whitespace. */
const ADDRESS_RE = /^[^\s@]+@[^\s@]+$/;

function normalizeForwardAddress(addr: string | null): string | null {
  if (addr === null) return null;
  const normalized = addr.trim().toLowerCase();
  if (!ADDRESS_RE.test(normalized)) {
    throw new ValidationError("forwardAddress must be a single email address");
  }
  return normalized;
}

/**
 * Trims, lowercases, and de-duplicates. An entry is either a full address
 * (one @) or a bare domain (no @); anything blank, containing whitespace, or
 * with multiple @s is a bad request, named per entry so the caller can fix
 * the right line.
 */
function normalizeAllowlist(entries: string[]): string[] {
  const out: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") {
      throw new ValidationError("senderAllowlist entries must not be blank");
    }
    if (/\s/.test(entry) || (entry.match(/@/g) ?? []).length > 1) {
      throw new ValidationError(
        `senderAllowlist entry "${entry}" must be a single address or domain`,
      );
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function normalizeModel(model: string, field = "aiModel"): string {
  const normalized = model.trim();
  if (normalized === "") {
    throw new ValidationError(`${field} must not be blank`);
  }
  return normalized;
}

function normalizeWorkersAiModel(model: string): string {
  const normalized = normalizeModel(model);
  if (!isSupportedWorkersAiModel(normalized)) {
    throw new ValidationError("aiModel must be a supported Workers AI extraction model");
  }
  return normalized;
}

function normalizeStoredWorkersAiModel(model: string | undefined): string {
  const normalized = model?.trim() ?? "";
  return isSupportedWorkersAiModel(normalized) ? normalized : DEFAULT_AI_MODEL;
}

function normalizeWorkersAiMaxTokens(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < MIN_WORKERS_AI_MAX_TOKENS ||
    value > MAX_WORKERS_AI_MAX_TOKENS
  ) {
    throw new ValidationError(
      `aiMaxTokens must be an integer from ${MIN_WORKERS_AI_MAX_TOKENS} to ${MAX_WORKERS_AI_MAX_TOKENS}`,
    );
  }
  return value;
}

function normalizeStoredWorkersAiMaxTokens(value: number | undefined): number {
  return value === undefined ||
    !Number.isInteger(value) ||
    value < MIN_WORKERS_AI_MAX_TOKENS ||
    value > MAX_WORKERS_AI_MAX_TOKENS
    ? DEFAULT_WORKERS_AI_MAX_TOKENS
    : value;
}

function normalizeStoredModel(model: string, fallback: string): string {
  const normalized = model.trim();
  return normalized === "" ? fallback : normalized;
}

function normalizeProvider(provider: string): AiProvider {
  if ((AI_PROVIDERS as readonly string[]).includes(provider)) {
    return provider as AiProvider;
  }
  throw new ValidationError(`aiProvider must be one of ${AI_PROVIDERS.join(", ")}`);
}

function normalizeStoredProvider(provider: string | undefined): AiProvider {
  if (provider && (AI_PROVIDERS as readonly string[]).includes(provider)) {
    return provider as AiProvider;
  }
  return "workers-ai";
}

function normalizeInstructions(instructions: string): string {
  if (instructions.length > MAX_EXTRACTION_INSTRUCTIONS_CHARS) {
    throw new ValidationError(
      `extractionInstructions must be at most ${MAX_EXTRACTION_INSTRUCTIONS_CHARS} characters`,
    );
  }
  return instructions;
}

/**
 * True only for SQLite's UNIQUE violation on household_settings.forward_address.
 *
 * Matched on the message because that is all D1 gives us: it wraps the SQLite
 * error as `D1_ERROR: UNIQUE constraint failed: household_settings.forward_address`
 * with no structured code, and workerd may nest the original under `cause`.
 * Naming the table AND the column keeps the match narrow — a UNIQUE violation
 * anywhere else must not be laundered into a 400.
 */
const FORWARD_ADDRESS_UNIQUE_RE =
  /UNIQUE constraint failed:\s*household_settings\.forward_address/i;

function isForwardAddressConflict(err: unknown): boolean {
  for (
    let cursor: unknown = err, depth = 0;
    cursor !== null && cursor !== undefined && depth < 5;
    depth++
  ) {
    if (cursor instanceof Error) {
      if (FORWARD_ADDRESS_UNIQUE_RE.test(cursor.message)) return true;
      cursor = cursor.cause;
      continue;
    }
    return typeof cursor === "string" && FORWARD_ADDRESS_UNIQUE_RE.test(cursor);
  }
  return false;
}

function rejectMasked(field: string, value: string): void {
  try {
    assertNotMasked(field, value);
  } catch (err) {
    throw new ValidationError(err instanceof Error ? err.message : String(err));
  }
}
