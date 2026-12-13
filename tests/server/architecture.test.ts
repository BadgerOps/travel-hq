import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
// TypeScript 7: the default "typescript" export is only version metadata. The
// checker lives behind the native tsgo process and is reached through the
// synchronous API client; AST node guards come from the separate ast entry.
import {
  API,
  SymbolFlags,
  type Checker,
  type Project,
  type Symbol as TsSymbol,
  type Type,
} from "typescript/unstable/sync";
import type { FileSystem } from "typescript/unstable/fs";
import {
  type ElementAccessExpression,
  type Expression,
  type Node,
  type SourceFile,
  isClassDeclaration,
  isElementAccessExpression,
  isIdentifier,
  isInterfaceDeclaration,
  isNumericLiteral,
  isObjectBindingPattern,
  isPropertyAccessExpression,
  isStringLiteralLikeNode,
  isVariableDeclaration,
} from "typescript/unstable/ast";

// tests/server/architecture.test.ts -> src/server
const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "server");
const REPO_ROOT = join(SERVER_ROOT, "..", "..");

/**
 * An allowlist, not a denylist: a newly added directory under src/server/ is
 * banned from raw db.prepare(...) by default, not silently permitted.
 *
 * - repos/**: repositories ARE the tenancy layer. TenantRepo prepares scoped
 *   statements itself, and repo methods for join tables (e.g.
 *   TripRepo.addTraveler preparing a direct `INSERT OR IGNORE INTO
 *   trip_person`) legitimately do too, as will later repos for other join
 *   tables.
 * - auth.ts: the documented bootstrap exception. You cannot scope a query by
 *   household before you've resolved which household the request belongs to.
 * - db/**: reserved for a future migration/connection helper below the
 *   tenancy layer. Empty after the Cloudflare port (D1 migrations are
 *   wrangler-managed), which is fine — the allowlist prefix simply matches
 *   nothing.
 *
 * Everything else under src/server/ — routes above all — must go through a
 * repository.
 */
const ALLOWED_DIR_PREFIXES = [`repos${sep}`, `db${sep}`];
const ALLOWED_FILES = ["auth.ts"];

function isAllowed(relPath: string): boolean {
  if (ALLOWED_FILES.includes(relPath)) return true;
  return ALLOWED_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

/**
 * M11: a minimal, conservative TS/JS comment stripper so this test matches
 * against code, not prose. Without it, a raw-SQL call mentioned only in a
 * comment (e.g. this very file's own doc comments) would count as a
 * violation, and -- the actual bug -- a real direct-execution call was
 * never banned at all, only the `.prepare(` spelling.
 *
 * Deliberately narrow: handles `//` and block comments, and skips over
 * `'`, `"`, and backtick string/template literal contents (so a comment
 * delimiter embedded in a string, e.g. a URL containing `//`, isn't
 * mistaken for the start of a real comment). Not a full JS/TS tokenizer --
 * doesn't need to be, since it only has to keep this allowlist check honest
 * over this repository's own source.
 */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      i = end === -1 ? n : end;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*" + "/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      out += c;
      i++;
      while (i < n) {
        if (src[i] === "\\") {
          out += src[i] + (src[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** The two raw-SQL entry points a route must never call directly. */
const BANNED_CALLS = [".prepare(", ".ex" + "ec("];

function collectTsFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      found.push(full);
    }
  }
  return found;
}

describe("architecture", () => {
  it("documents that rejected household mail is metadata-only and never forwarded", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    expect(readme).toMatch(/metadata-only `rejected` row without forwarding household mail/);
    expect(readme).not.toMatch(/metadata-only `rejected` row and forwarded/);
  });

  it("bans raw db.prepare(...)/db.exec(...) outside repos/, auth.ts, and db/", () => {
    const offenders = collectTsFiles(SERVER_ROOT)
      .filter((file) => !isAllowed(relative(SERVER_ROOT, file)))
      .filter((file) => {
        const stripped = stripComments(readFileSync(file, "utf8"));
        return BANNED_CALLS.some((needle) => stripped.includes(needle));
      });

    if (offenders.length > 0) {
      const names = offenders.map((file) => relative(SERVER_ROOT, file)).join(", ");
      throw new Error(
        `Raw db.prepare(...)/db.exec(...) found outside the repository layer in: ${names}. ` +
          `Domain access against a domain table must go through a repository ` +
          `bound to a household (see src/server/repos/base.ts) — it must not be ` +
          `prepared or executed directly in a route or any other module.`,
      );
    }

    expect(offenders).toEqual([]);
  });

  /**
   * Issue #95: R2 is reached only through src/server/storage/. TenantBlobStore
   * is what enforces the tenants/{householdId}/... prefix, rejects traversal,
   * and seals with the household DEK before put(); a route or repo touching a
   * bucket directly would skip all three. Passing a bucket THROUGH (an
   * argument, an env field) is fine — touching its members is not.
   *
   * Uses the TypeScript checker rather than text matching, so an alias the
   * compiler infers (`const b = env.BLOBS; b.put(...)`), renamed
   * destructuring, bracket access and alias chains are all seen for what
   * they are: member access on a value whose type is R2Bucket.
   */
  it("bans R2 bucket member access outside src/server/storage/", () => {
    const offenders = withProject(join(REPO_ROOT, "tsconfig.server.json"), undefined, (project) => {
      const files = project.program.getSourceFileNames().filter((fileName) => {
        const rel = relative(SERVER_ROOT, fileName);
        return (
          !rel.startsWith("..") && !rel.startsWith(`storage${sep}`) && !rel.startsWith("storage/")
        );
      });
      // Guard against a vacuous pass: a project that silently loaded none of
      // src/server would report no offenders.
      expect(files.length, "src/server files outside storage/ loaded").toBeGreaterThan(20);
      return files.flatMap((fileName) => {
        const sf = project.program.getSourceFile(fileName);
        if (!sf) throw new Error(`TypeScript listed but did not return ${fileName}`);
        return r2MemberAccesses({ project, checker: project.checker }, sf).map(
          (hit) => `${relative(SERVER_ROOT, fileName)}: ${hit}`,
        );
      });
    });

    if (offenders.length > 0) {
      throw new Error(
        `R2 bucket access outside src/server/storage/:\n  ${offenders.join("\n  ")}\n` +
          `Use TenantBlobStore (src/server/storage/blobs.ts) or another storage/ module.`,
      );
    }
    expect(offenders).toEqual([]);
  }, 60_000);

  it("the R2 detector catches aliases, destructuring and bracket access, and not pass-throughs", () => {
    const header = "declare const env: { BLOBS: R2Bucket; OTHER?: R2Bucket };\nexport {};\n";
    const bad: Record<string, string> = {
      direct: "env.BLOBS.put('k', 'plaintext');",
      inferredAlias:
        "const b = env.BLOBS;\nexport async function f() { await b.put('k', 'plaintext'); }",
      renamedDestructuring: "const { BLOBS: bucket } = env;\nbucket.get('k');",
      bracketBinding: "env['BLOBS'].delete('k');",
      bracketMethod: "const m = 'put' as const;\nenv.BLOBS[m]('k', 'v');",
      chainedAliases: "const a = env.BLOBS;\nconst b2 = a;\nconst c2 = b2;\nc2.list();",
      optionalChain: "env.OTHER?.head('k');",
      destructuredMethod: "const { put } = env.BLOBS;\nput('k', 'v');",
      inferredParam: "export function g(x: typeof env.BLOBS) { return x.get('k'); }",
      returnedAlias: "const get = () => env.BLOBS;\nget().put('k', 'v');",
      pickNarrowed: "const b: Pick<R2Bucket, 'put'> = env.BLOBS;\nb.put('k', 'v');",
      omitNarrowed: "const b: Omit<R2Bucket, 'list'> = env.BLOBS;\nb.get('k');",
      structuralNarrowed: "const b: { put: R2Bucket['put'] } = env.BLOBS;\nb.put('k', 'v');",
      extendedInterface:
        "interface ExtendedBucket extends R2Bucket {}\ndeclare const x: ExtendedBucket;\nx.get('k');",
      extendedTwice:
        "interface A extends R2Bucket {}\ninterface B extends A { extra(): void }\ndeclare const y: B;\ny.delete('k');",
      readonlyWrapped: "const r: Readonly<R2Bucket> = env.BLOBS;\nr.head('k');",
      pickDestructured:
        "const b: Pick<R2Bucket, 'put'> = env.BLOBS;\nconst { put } = b;\nput('k', 'v');",
      // A union receiver reached by a computed key with no single name. When
      // the union can't be listed (the withUnlistableUnions pass below) no
      // member symbol resolves either, so only memberIsR2's fail-closed
      // "unknown" path can catch it.
      unlistableUnion:
        "declare const k: 'get' | 'list';\ndeclare const o: { get(k: string): unknown; list(): unknown };\n" +
        "declare const s: string;\n(env.OTHER ?? Object.assign(s.match(/@/g) ?? [], o))[k]('k');",
    };
    const good: Record<string, string> = {
      passThrough: "declare function take(b: R2Bucket): void;\ntake(env.BLOBS);",
      optionalPassThrough: "declare function take(b?: R2Bucket): void;\ntake(env.OTHER);",
      unrelatedGet: "const m = new Map<string, string>();\nm.get('k');\nnew Headers().get('x');",
      typeOnly: "export type E = { BLOBS?: R2Bucket };",
      ownStructuralType: "const store = { put: (k: string) => k };\nstore.put('k');",
      // The same unlistable union shape src/ really has (`match(...) ?? []`):
      // reaching names R2Bucket does not declare must not be flagged.
      unlistableUnrelated:
        "declare const s: string;\nexport const n = (s.match(/@/g) ?? []).length + (s.match(/b/) ?? []).slice(0).length;",
    };
    const all = { ...prefix(bad, header), ...prefix(good, header) };
    for (const unlistableUnions of [false, true]) {
      const mode = unlistableUnions ? " with every union unlistable" : "";
      const results = r2FixtureHits(all, { unlistableUnions });
      for (const name of Object.keys(bad)) {
        expect(results[name], `fixture "${name}" should be flagged${mode}`).not.toEqual([]);
      }
      for (const name of Object.keys(good)) {
        expect(results[name], `fixture "${name}" should pass${mode}`).toEqual([]);
      }
    }
  }, 60_000);

  it("never caches authenticated API responses in the service worker", () => {
    const source = readFileSync(join(REPO_ROOT, "public", "sw.js"), "utf8");
    expect(source).toContain('url.pathname.startsWith("/api/")');
    expect(source).toContain('url.pathname.startsWith("/assets/")');
    expect(source).toContain("caches.delete");
  });

  /**
   * App-native sign-in (#85) only works if /auth/* reaches the Worker as a
   * navigation. Without run_worker_first the SPA fallback serves index.html
   * for it in every environment, and without the sw.js bypass a cached shell
   * can answer the redirect back from Google.
   *
   * /invite is the opposite: an SPA page whose token rides in the #fragment.
   * Nothing may route a path-borne invite token to the Worker, because any
   * URL that reaches Cloudflare is recorded by its invocation logs.
   */
  it("routes /auth/* to the Worker and past the service worker, and keeps invite tokens out of URLs", () => {
    const toml = readFileSync(join(REPO_ROOT, "wrangler.toml"), "utf8");
    const lists = [...toml.matchAll(/^run_worker_first\s*=\s*\[(.*)\]/gm)].map((m) => m[1]!);
    expect(lists.length, "one run_worker_first per environment").toBe(3);
    for (const list of lists) {
      expect(list).toContain('"/api/*"');
      expect(list).toContain('"/auth/*"');
      expect(list).not.toContain("/invite");
    }
    const sw = readFileSync(join(REPO_ROOT, "public", "sw.js"), "utf8");
    expect(sw).toContain('url.pathname.startsWith("/auth/")');

    const households = readFileSync(join(SERVER_ROOT, "routes", "households.ts"), "utf8");
    expect(households).toMatch(/\/invite#\$\{/);
    const auth = readFileSync(join(SERVER_ROOT, "routes", "auth.ts"), "utf8");
    expect(auth).not.toMatch(/authRoutes\.get\("\/invite/);
    expect(auth).not.toMatch(/start\?invite=/);
  });

  /**
   * The OIDC protocol code and the sign-in routes are NOT on the raw-SQL
   * allowlist: everything they persist goes through repos/ (SessionStore,
   * AccountStore, InviteStore), where the token-hashing and the atomic
   * batches live. This pins that so a later "quick fix" cannot add them.
   */
  it("keeps oidc/ and the auth routes off the raw-SQL allowlist", () => {
    for (const rel of [
      join("oidc", "google.ts"),
      join("oidc", "sign-in.ts"),
      join("oidc", "csrf.ts"),
      join("routes", "auth.ts"),
      join("routes", "households.ts"),
      join("routes", "local-auth.ts"),
      join("routes", "account-security.ts"),
      join("local-auth", "password.ts"),
      join("local-auth", "webauthn.ts"),
    ]) {
      expect(isAllowed(rel), rel).toBe(false);
      const stripped = stripComments(readFileSync(join(SERVER_ROOT, rel), "utf8"));
      expect(
        BANNED_CALLS.some((needle) => stripped.includes(needle)),
        rel,
      ).toBe(false);
    }
  });

  /**
   * Session and invite tokens are bearer secrets. The tables hold only
   * `token_hash`; a plaintext `token` column would make every D1 export a
   * login.
   */
  it("stores session and invite tokens only as hashes", () => {
    const migration = readFileSync(
      join(REPO_ROOT, "migrations", "0023_oidc_sessions_invites.sql"),
      "utf8",
    );
    expect(migration).toMatch(/token_hash\s+TEXT NOT NULL UNIQUE/);
    expect(migration).not.toMatch(/^\s*token\s+TEXT/m);
    for (const rel of [join("repos", "session.ts"), join("repos", "invite.ts")]) {
      const source = stripComments(readFileSync(join(SERVER_ROOT, rel), "utf8"));
      expect(source, rel).toContain("sha256Hex(");
      expect(source, rel).not.toMatch(/INSERT INTO (session|invite)[^`]*\btoken\b(?!_hash)/);
    }
  });

  /**
   * Local sign-in: an emailed code is a short-lived bearer secret and a
   * password is a long-lived one. Neither may ever be stored as typed.
   */
  it("stores email codes, magic tokens, WebAuthn challenges, and passwords only as hashes", () => {
    const migration = readFileSync(
      join(REPO_ROOT, "migrations", "0032_local_password_auth.sql"),
      "utf8",
    );
    expect(migration).toMatch(/code_hash\s+TEXT NOT NULL/);
    expect(migration).toMatch(/magic_token_hash\s+TEXT UNIQUE/);
    expect(migration).toMatch(/challenge_hash\s+TEXT NOT NULL UNIQUE/);
    expect(migration).not.toMatch(/^\s*(code|password|magic_token|challenge)\s+TEXT/m);
    const challenges = stripComments(
      readFileSync(join(SERVER_ROOT, "repos", "email-challenge.ts"), "utf8"),
    );
    expect(challenges).toContain("sha256Hex(");
    const passkeys = stripComments(readFileSync(join(SERVER_ROOT, "repos", "passkey.ts"), "utf8"));
    expect(passkeys).toContain("sha256Hex(");
    const routes = stripComments(
      readFileSync(join(SERVER_ROOT, "routes", "local-auth.ts"), "utf8"),
    );
    // Every password the routes persist goes through the KDF first.
    expect(routes).toContain("hashPassword(");
    expect(routes).not.toMatch(/passwordHash:\s*input\.data\.password\b/);
  });

  /**
   * Issue #96: cross-household trip collaboration. Reading ACROSS households is
   * the one thing the tenancy layer exists to prevent, so the repositories that
   * do it on purpose are an explicit allowlist, alongside TripAccessRepo (the
   * trip-guest precedent): a third cannot appear without editing this test.
   */
  it("keeps cross-household repositories on an explicit allowlist", () => {
    const CROSS_HOUSEHOLD_REPOS = new Set([
      join("repos", "trip-access.ts"),
      join("repos", "collaborative-trip.ts"),
    ]);
    // Tables that only exist to connect households. Reading them is crossing.
    const crossing = /\btrip_collaborator_(household|invite)\b/;
    // A per-trip read of the collaborator COUNT for the owner's own trip list
    // is not a crossing (no other household's data); it is the one exception.
    const COUNT_ONLY = new Set([join("repos", "trip.ts")]);
    // TenantRepo.writerFence(): the live-authority fence every
    // collaboration-sensitive write carries. It reads these tables only inside
    // EXISTS predicates of the caller's OWN write -- it returns no row.
    const FENCE_ONLY = new Set([join("repos", "base.ts")]);
    const offenders = collectTsFiles(SERVER_ROOT)
      .map((abs) => relative(SERVER_ROOT, abs))
      .filter((rel) => crossing.test(stripComments(readFileSync(join(SERVER_ROOT, rel), "utf8"))))
      .filter(
        (rel) => !CROSS_HOUSEHOLD_REPOS.has(rel) && !COUNT_ONLY.has(rel) && !FENCE_ONLY.has(rel),
      );
    const base = stripComments(readFileSync(join(SERVER_ROOT, "repos", "base.ts"), "utf8"));
    for (const match of base.matchAll(/[^\n]*trip_collaborator_(household|invite)[^\n]*/g)) {
      expect(
        match[0],
        "base.ts may reference collaboration tables only inside an EXISTS fence",
      ).toMatch(/EXISTS \(SELECT 1 FROM trip_collaborator_household fence_/);
    }
    expect(offenders, "cross-household tables read outside the allowlisted repositories").toEqual(
      [],
    );
    const trip = stripComments(readFileSync(join(SERVER_ROOT, "repos", "trip.ts"), "utf8"));
    for (const match of trip.matchAll(/trip_collaborator_household[^)]*/g)) {
      expect(match[0]).toMatch(/c\.trip_id = t\.id/);
    }
    for (const rel of CROSS_HOUSEHOLD_REPOS) {
      expect(readFileSync(join(SERVER_ROOT, rel), "utf8"), rel).toMatch(/extends TenantRepo/);
    }
  });

  /**
   * The trip-scoped context a collaborating household gets names the TRIP
   * household in `householdId`. TenantRepo refuses to build any repository
   * with it unless the class opts in -- and the opt-ins are listed here, so
   * adding one (a promise that every query filters on ownership and pins the
   * trip) is a reviewed decision.
   */
  it("lists every collaboration-aware repository explicitly", () => {
    const declared = collectTsFiles(join(SERVER_ROOT, "repos"))
      .flatMap((abs) => {
        const src = stripComments(readFileSync(abs, "utf8"));
        return [
          ...src.matchAll(
            /class (\w+)[^{]*\{[^]*?static (?:override )?readonly collaborationAware = true/g,
          ),
        ].map(() => relative(SERVER_ROOT, abs));
      })
      .sort();
    expect(declared).toEqual(
      [
        join("repos", "booking.ts"),
        join("repos", "decision.ts"),
        join("repos", "duplicates.ts"),
        join("repos", "itinerary.ts"),
        join("repos", "rollup.ts"),
      ].sort(),
    );
    const base = stripComments(readFileSync(join(SERVER_ROOT, "repos", "base.ts"), "utf8"));
    expect(base).toMatch(/static readonly collaborationAware: boolean = false/);
    expect(base).toMatch(/repoClass\.collaborationAware !== true/);
  });

  /** Household trip invite links: hashed at rest, carried in a #fragment, never a path. */
  it("stores trip invite tokens only as hashes and keeps them out of URLs", () => {
    const migration = readFileSync(
      join(REPO_ROOT, "migrations", "0026_cross_tenant_trip_collab.sql"),
      "utf8",
    );
    expect(migration).toMatch(/token_hash\s+TEXT NOT NULL UNIQUE/);
    expect(migration).not.toMatch(/^\s*token\s+TEXT/m);
    const repo = stripComments(
      readFileSync(join(SERVER_ROOT, "repos", "collaborative-trip.ts"), "utf8"),
    );
    expect(repo).toContain("sha256Hex(");
    expect(repo).toContain("claim_id");
    const routes = readFileSync(join(SERVER_ROOT, "routes", "trip-collaboration.ts"), "utf8");
    expect(routes).toMatch(/\/trip-invite#\$\{/);
    expect(stripComments(routes)).not.toMatch(/req\.(param|query)\(["']token/);
    const toml = readFileSync(join(REPO_ROOT, "wrangler.toml"), "utf8");
    for (const m of toml.matchAll(/^run_worker_first\s*=\s*\[(.*)\]/gm))
      expect(m[1]).not.toContain("trip-invite");
  });

  /**
   * package.json's version is not decoration: vite.config.ts substitutes it
   * into the bundle as __APP_VERSION__, and Settings shows it so a bug report
   * can name the build it came from. That number is only useful if it agrees
   * with the release CHANGELOG.md describes — a build calling itself 0.9.0
   * while the changelog's newest release is 0.8.0 sends the reader to the
   * wrong list of changes.
   *
   * Cutting a release is therefore two edits, and this test fails until both
   * are made: bump `version`, and add the matching `## <version> — <date>`
   * heading above the previous one.
   */
  it("ships the version CHANGELOG.md says is newest", () => {
    const { version } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    const changelog = readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8");

    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(newestReleaseInChangelog(changelog)).toBe(version);
  });

  /**
   * Server tests run under @cloudflare/vitest-plugin against wrangler.test.toml
   * rather than wrangler.toml so CI stays secret-free (no remote Workers AI
   * proxy or send_email binding). Keep the two configs in sync on runtime
   * settings and locally emulatable bindings (D1, R2) so tests exercise the
   * same runtime date, compatibility flags, and storage bindings as production.
   */
  it("keeps wrangler.test.toml in parity with top-level wrangler.toml", () => {
    const prod = parseWranglerTopLevel(readFileSync(join(REPO_ROOT, "wrangler.toml"), "utf8"));
    const test = parseWranglerTopLevel(readFileSync(join(REPO_ROOT, "wrangler.test.toml"), "utf8"));

    expect(prod.compatibilityDate, "wrangler.toml top-level compatibility_date").toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
    expect(test.compatibilityDate, "wrangler.test.toml compatibility_date").toBe(
      prod.compatibilityDate,
    );
    expect([...test.compatibilityFlags].sort(), "wrangler.test.toml compatibility_flags").toEqual(
      [...prod.compatibilityFlags].sort(),
    );

    expect(prod.d1Bindings.length, "wrangler.toml top-level D1 bindings").toBeGreaterThan(0);
    expect([...test.d1Bindings].sort(), "wrangler.test.toml D1 bindings").toEqual(
      [...prod.d1Bindings].sort(),
    );

    expect(prod.r2Bindings.length, "wrangler.toml top-level R2 bindings").toBeGreaterThan(0);
    expect([...test.r2Bindings].sort(), "wrangler.test.toml R2 bindings").toEqual(
      [...prod.r2Bindings].sort(),
    );

    expect(test.hasRemoteSection("ai"), "wrangler.test.toml must not declare [ai]").toBe(false);
    expect(
      test.hasRemoteSection("send_email"),
      "wrangler.test.toml must not declare send_email",
    ).toBe(false);
  });

  /**
   * flake.nix must stay aligned with package.json and the canonical GitHub
   * repository metadata so Nix builds never drift on release bumps or point
   * at legacy Forgejo URLs. Exact npmDepsHash parity against package-lock.json
   * is enforced in CI by the `nix-check` job.
   */
  it("keeps flake.nix metadata and npmDepsHash format in sync with package.json", () => {
    const flake = readFileSync(join(REPO_ROOT, "flake.nix"), "utf8");

    expect(flake, "flake.nix must derive version from package.json").toMatch(
      /\bversion\s*=\s*\(builtins\.fromJSON\s*\(builtins\.readFile\s+\.\/package\.json\)\)\.version\s*;/,
    );
    expect(flake, "flake.nix homepage must point to TravelHQ/travel-hq").toMatch(
      /\bhomepage\s*=\s*"https:\/\/github\.com\/TravelHQ\/travel-hq"\s*;/,
    );
    expect(flake, "flake.nix must not reference legacy forgejo.example.lan").not.toContain(
      "forgejo.example.lan",
    );
    expect(flake, "flake.nix must declare an SRI sha256- npmDepsHash").toMatch(
      /\bnpmDepsHash\s*=\s*"sha256-[A-Za-z0-9+/]+=*"\s*;/,
    );
  });
});

interface WranglerTopLevelConfig {
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  d1Bindings: string[];
  r2Bindings: string[];
  hasRemoteSection: (name: string) => boolean;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlString(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error(`Expected TOML array, got: ${raw}`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return [];
  return inner
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const value = parseTomlString(part);
      if (value === null) throw new Error(`Expected TOML string array item, got: ${part}`);
      return value;
    });
}

/**
 * Minimal section-aware TOML reader for wrangler*.toml parity checks. Reads
 * only top-level keys (`compatibility_date`, `compatibility_flags`) and
 * top-level `[[d1_databases]]` / `[[r2_buckets]]` entries so `[env.testing]`
 * and `[env.production]` blocks never pollute top-level comparisons, while
 * recording all table and top-level key names so remote-only bindings (`[ai]`,
 * `send_email`) are detected anywhere in `wrangler.test.toml`.
 */
function parseWranglerTopLevel(toml: string): WranglerTopLevelConfig {
  let compatibilityDate: string | null = null;
  let compatibilityFlags: string[] = [];
  const d1Bindings: string[] = [];
  const r2Bindings: string[] = [];
  const tables = new Set<string>();
  const topLevelKeys = new Set<string>();

  let sectionKind: "root" | "table" | "array" = "root";
  let sectionName = "";

  const lines = toml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = stripTomlComment(lines[i] ?? "").trim();
    if (line === "") continue;

    const arrayHeader = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (arrayHeader) {
      sectionKind = "array";
      sectionName = arrayHeader[1]!.trim();
      tables.add(sectionName);
      continue;
    }

    const tableHeader = /^\[([^\]]+)\]$/.exec(line);
    if (tableHeader) {
      sectionKind = "table";
      sectionName = tableHeader[1]!.trim();
      tables.add(sectionName);
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;

    const key = kv[1]!;
    let value = kv[2]!.trim();
    if (value.startsWith("[") && !value.endsWith("]")) {
      while (i + 1 < lines.length && !value.endsWith("]")) {
        i++;
        const next = stripTomlComment(lines[i] ?? "").trim();
        if (next !== "") value += ` ${next}`;
      }
    }

    if (sectionKind === "root") {
      topLevelKeys.add(key);
      if (key === "compatibility_date") {
        compatibilityDate = parseTomlString(value);
      } else if (key === "compatibility_flags") {
        compatibilityFlags = parseTomlStringArray(value);
      }
    } else if (sectionKind === "array" && sectionName === "d1_databases" && key === "binding") {
      const binding = parseTomlString(value);
      if (binding) d1Bindings.push(binding);
    } else if (sectionKind === "array" && sectionName === "r2_buckets" && key === "binding") {
      const binding = parseTomlString(value);
      if (binding) r2Bindings.push(binding);
    }
  }

  return {
    compatibilityDate,
    compatibilityFlags,
    d1Bindings,
    r2Bindings,
    hasRemoteSection: (name: string) =>
      topLevelKeys.has(name) ||
      [...tables].some((table) => table === name || table.endsWith(`.${name}`)),
  };
}

/**
 * The first `##` heading that names a version, reading top-down. Deliberately
 * tolerant, because the alternative — a regex tuned to today's exact heading —
 * would break on the next release for reasons that have nothing to do with
 * what this test is checking:
 *
 * - `## Unreleased` (and any other prose heading) is skipped rather than
 *   treated as a version, so entries can sit there between releases.
 * - A leading `v` is accepted, as is any suffix after the numbers: the date is
 *   separated by an em dash today and was a hyphen in older headings, and a
 *   prerelease tag (`0.2.0-rc.1`) would read as part of the version.
 * - Order in the file wins over numeric comparison, because "newest" is a
 *   question about release order and the file is already kept in it. Sorting
 *   the numbers instead would answer a subtly different question, and would
 *   have to be taught how prerelease tags rank to answer even that one.
 */
function newestReleaseInChangelog(markdown: string): string | null {
  for (const line of markdown.split("\n")) {
    const heading = /^##\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(line.trim());
    if (heading) return heading[1] ?? null;
  }
  return null;
}

/**
 * TypeScript 7 runs the compiler as a separate native process (tsgo) and
 * exposes it to JavaScript through a synchronous client
 * (`typescript/unstable/sync`): there is no in-process `ts.createProgram` any
 * more. A project is opened by its tsconfig path, and every checker call is a
 * request to that process. `fs` overlays virtual files on the real filesystem
 * (returning `undefined` falls back to disk), which is how the fixtures below
 * get type-checked without ever being written out.
 *
 * The process is always closed, even when `fn` throws, so a failing
 * assertion cannot leave a tsgo child running.
 */
function withProject<T>(
  configPath: string,
  fs: FileSystem | undefined,
  fn: (project: Project) => T,
): T {
  const api = new API({ cwd: REPO_ROOT, fs });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [configPath] });
    const project = snapshot.getProject(configPath);
    if (!project) throw new Error(`TypeScript did not load a project for ${configPath}`);
    return fn(project);
  } finally {
    api.close();
  }
}

/**
 * What the detector reads from: the project (to resolve declaration handles)
 * and the checker it asks about types. Separate so the degraded-mode test
 * can substitute a checker without touching the project.
 */
interface Detector {
  project: Project;
  checker: Checker;
}

const R2_NAME = "R2Bucket";

/**
 * "Is this R2Bucket?" has a third answer under TypeScript 7.0.2: tsgo panics
 * serializing the members of some unions that contain a tuple (seen on
 * `RegExpMatchArray | []`, from `s.match(re) ?? []`: "interface conversion:
 * checker.TypeData is *checker.TypeReference, not *checker.TupleType"). The
 * server recovers and the request throws. Such a union is UNKNOWN, never
 * "not R2" — see memberIsR2 for how unknown fails closed.
 */
type R2Verdict = boolean | "unknown";

/**
 * True when `type` is R2Bucket or is BUILT FROM it: a union or intersection
 * containing it, a class/interface that extends it (`interface X extends
 * R2Bucket {}`), or an alias instantiated over it (`Pick<R2Bucket, "put">`,
 * `Omit<...>`, `Readonly<...>`). Recursive with a visited set (by type id:
 * the client may hand back distinct objects for one checker type), because
 * those nest and can be self-referential. "unknown" when nothing matched but
 * some union's members could not be listed.
 */
function derivesFromR2Bucket(checker: Checker, type: Type, seen = new Set<number>()): R2Verdict {
  if (seen.has(type.id)) return false;
  seen.add(type.id);
  if (type.getSymbol()?.name === R2_NAME || type.getAliasSymbol()?.name === R2_NAME) return true;
  let unknown = false;
  const related: Type[] = [];
  if (type.isUnionType() || type.isIntersectionType()) {
    try {
      related.push(...type.getTypes());
    } catch {
      unknown = true;
    }
  }
  related.push(...type.getAliasTypeArguments());
  if (type.isTypeReference()) {
    related.push(type.getTarget());
    related.push(...checker.getTypeArguments(type));
  }
  if (type.isClassOrInterface()) related.push(...checker.getBaseTypes(type));
  for (const t of related) {
    const verdict = derivesFromR2Bucket(checker, t, seen);
    if (verdict === true) return true;
    if (verdict === "unknown") unknown = true;
  }
  return unknown ? "unknown" : false;
}

/** True when any declaration of `symbol` is a member of class/interface R2Bucket. */
function declaredOnR2Bucket(project: Project, symbol: TsSymbol | undefined): boolean {
  return (symbol?.declarations ?? []).some((handle) => {
    // An unresolvable handle must fail the test, not quietly read as "not
    // declared on R2Bucket" and weaken the detector.
    const decl = handle.resolve(project);
    if (!decl)
      throw new Error(`could not resolve a declaration of ${symbol?.name} in ${handle.path}`);
    const owner = decl.parent;
    return (
      owner !== undefined &&
      (isClassDeclaration(owner) || isInterfaceDeclaration(owner)) &&
      owner.name?.text === R2_NAME
    );
  });
}

/** `node`'s type minus null/undefined; undefined only if the checker has none. */
function nonNullableTypeAt(checker: Checker, node: Node): Type | undefined {
  const type = checker.getTypeAtLocation(node);
  return type && checker.getNonNullableType(type);
}

/**
 * `node`'s type (minus null/undefined) is, or is built from, R2Bucket. A node
 * the checker returns no type for is "unknown", never "not R2".
 */
function r2Verdict(checker: Checker, node: Node): R2Verdict {
  const type = nonNullableTypeAt(checker, node);
  return type === undefined ? "unknown" : derivesFromR2Bucket(checker, type);
}

/**
 * The names R2Bucket declares (get, put, list, ...), read from the real
 * @cloudflare/workers-types declaration rather than hard-coded, so a new
 * bucket method is covered the day the types gain it.
 */
const r2MemberNameCache = new WeakMap<Project, ReadonlySet<string>>();
function r2MemberNames(project: Project): ReadonlySet<string> {
  let names = r2MemberNameCache.get(project);
  if (!names) {
    const symbol = project.checker.resolveName(R2_NAME, SymbolFlags.Type);
    if (!symbol) throw new Error(`${R2_NAME} is not declared in this project`);
    const props = project.checker.getPropertiesOfType(
      project.checker.getDeclaredTypeOfSymbol(symbol),
    );
    names = new Set(props.map((p) => p.name));
    if (!names.has("put")) throw new Error(`${R2_NAME} resolved without its members`);
    r2MemberNameCache.set(project, names);
  }
  return names;
}

/**
 * The member being reached, resolved by name against the receiver's type.
 * Two independent signals: the receiver derives from R2Bucket, OR the member
 * symbol is DECLARED on R2Bucket — which still holds after the type has been
 * narrowed, mapped or re-wrapped beyond what derivesFromR2Bucket can see,
 * because mapped/inherited members keep their original declarations.
 *
 * A receiver whose composition is "unknown" (see R2Verdict) fails closed:
 * reaching any name R2Bucket declares, or a name that can't be determined,
 * counts as an R2 access.
 */
function memberIsR2(ctx: Detector, receiver: Expression, name: string | undefined): boolean {
  const { project, checker } = ctx;
  const verdict = r2Verdict(checker, receiver);
  if (verdict === true) return true;
  if (verdict === "unknown" && (name === undefined || r2MemberNames(project).has(name)))
    return true;
  if (name === undefined) return false;
  const type = nonNullableTypeAt(checker, receiver);
  const member = type && checker.getPropertyOfType(type, name);
  if (declaredOnR2Bucket(project, member)) return true;
  // Third signal: the member's own TYPE is an R2Bucket method's type, even
  // though the member was re-declared elsewhere (`{ put: R2Bucket["put"] }`).
  if (!member) return false;
  const memberType = checker.getTypeOfSymbol(member);
  const nonNullable = memberType && checker.getNonNullableType(memberType);
  return declaredOnR2Bucket(project, nonNullable?.getSymbol());
}

function accessedName(checker: Checker, node: ElementAccessExpression): string | undefined {
  const arg = node.argumentExpression;
  if (isStringLiteralLikeNode(arg) || isNumericLiteral(arg)) return arg.text;
  const t = checker.getTypeAtLocation(arg);
  return t?.isStringLiteralType() ? t.value : undefined;
}

/**
 * Every member access on an R2Bucket in `sf`: `x.m`, `x[m]`, `x?.m`, and
 * destructuring members out of one (`const { put } = x`). Calls are the
 * dangerous case, but banning access is both simpler and stricter — there
 * is no legitimate reason to read a bucket member outside storage/.
 */
function r2MemberAccesses(ctx: Detector, sf: SourceFile): string[] {
  const { checker } = ctx;
  const hits: string[] = [];
  const record = (node: Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push(`line ${line + 1}: ${node.getText(sf).split("\n")[0]}`);
  };
  const visit = (node: Node): void => {
    if (isPropertyAccessExpression(node) && memberIsR2(ctx, node.expression, node.name.text)) {
      record(node);
    } else if (
      isElementAccessExpression(node) &&
      memberIsR2(ctx, node.expression, accessedName(checker, node))
    ) {
      record(node);
    } else if (
      isVariableDeclaration(node) &&
      isObjectBindingPattern(node.name) &&
      node.initializer
    ) {
      const init = node.initializer;
      const names = node.name.elements.map((el) => {
        const key = el.propertyName ?? el.name;
        return key && (isIdentifier(key) || isStringLiteralLikeNode(key)) ? key.text : undefined;
      });
      if (r2Verdict(checker, init) === true || names.some((n) => memberIsR2(ctx, init, n)))
        record(node);
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return hits;
}

function prefix(fixtures: Record<string, string>, header: string): Record<string, string> {
  return Object.fromEntries(Object.entries(fixtures).map(([k, v]) => [k, header + v]));
}

/**
 * Type-check in-memory fixtures with the server's real compiler options
 * (so R2Bucket comes from @cloudflare/workers-types exactly as in src/) and
 * run the detector over each. The fixtures live in a virtual directory whose
 * virtual tsconfig.json extends tsconfig.server.json and includes only them;
 * everything else (the base config, node_modules) is read from disk.
 *
 * Also asserts the fixtures compile cleanly: a fixture that failed to
 * type-check could make R2Bucket resolve to an error type and the "should be
 * flagged" cases pass for the wrong reason.
 */
function r2FixtureHits(
  fixtures: Record<string, string>,
  { unlistableUnions = false }: { unlistableUnions?: boolean } = {},
): Record<string, string[]> {
  const dir = join(SERVER_ROOT, "__arch_fixtures__");
  const pathOf = (name: string) => join(dir, `${name}.ts`);
  const configPath = join(dir, "tsconfig.json");
  const virtual = new Map<string, string>([
    [
      configPath,
      JSON.stringify({
        extends: relative(dir, join(REPO_ROOT, "tsconfig.server.json")),
        include: ["*.ts"],
      }),
    ],
    ...Object.entries(fixtures).map(([name, src]): [string, string] => [pathOf(name), src]),
  ]);
  const fs: FileSystem = {
    readFile: (f) => virtual.get(f),
    fileExists: (f) => (virtual.has(f) ? true : undefined),
    directoryExists: (d) => (d === dir ? true : undefined),
    getAccessibleEntries: (d) =>
      d === dir
        ? { files: [...virtual.keys()].map((f) => relative(dir, f)), directories: [] }
        : undefined,
  };
  return withProject(configPath, fs, (project) => {
    const { program } = project;
    expect(
      [...program.getSourceFileNames()].filter((f) => f.startsWith(dir + sep)).sort(),
      "the fixture project must contain exactly the fixtures",
    ).toEqual(Object.keys(fixtures).map(pathOf).sort());
    const out: Record<string, string[]> = {};
    for (const name of Object.keys(fixtures)) {
      const file = pathOf(name);
      const sf = program.getSourceFile(file);
      if (!sf) throw new Error(`fixture "${name}" was not loaded`);
      const errors = program
        .getSemanticDiagnostics(file)
        .concat(program.getSyntacticDiagnostics(file));
      expect(
        errors.map((d) => d.text),
        `fixture "${name}" must type-check`,
      ).toEqual([]);
      const checker = unlistableUnions ? withUnlistableUnions(project.checker) : project.checker;
      out[name] = r2MemberAccesses({ project, checker }, sf);
    }
    return out;
  });
}

/**
 * `checker`, except that no union or intersection it hands out (directly, or
 * reached through another type) can list its members: getTypes() throws, as
 * it does for real under tsgo 7.0.2 on `RegExpMatchArray | []`. Running the
 * fixtures through this proves the detector does not depend on union
 * listing to catch anything: wherever a union can't be read, a fail-closed
 * path has to.
 */
function withUnlistableUnions(checker: Checker): Checker {
  const isType = (v: unknown): v is Type =>
    typeof v === "object" && v !== null && typeof (v as Partial<Type>).isUnionType === "function";
  const wrap = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(wrap) : isType(v) ? degrade(v) : v;
  const forwarding = <T extends object>(
    target: T,
    override: (prop: string | symbol) => unknown,
  ): T =>
    new Proxy(target, {
      get(t, prop) {
        const replaced = override(prop);
        if (replaced !== undefined) return replaced;
        const value: unknown = Reflect.get(t, prop, t);
        return typeof value === "function"
          ? (...args: unknown[]) => wrap((value as (...a: unknown[]) => unknown).apply(t, args))
          : value;
      },
    });
  const degrade = (type: Type): Type =>
    forwarding(type, (prop) =>
      prop === "getTypes"
        ? () => {
            throw new Error("simulated tsgo panic: union members unavailable");
          }
        : undefined,
    );
  return forwarding(checker, () => undefined);
}
