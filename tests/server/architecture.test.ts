import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
    const { options, fileNames } = serverTsConfig();
    const program = ts.createProgram(fileNames, options);
    const offenders = program
      .getSourceFiles()
      .filter((sf) => {
        const rel = relative(SERVER_ROOT, sf.fileName);
        return !rel.startsWith("..") && !rel.startsWith(`storage${sep}`) && !rel.startsWith("storage/");
      })
      .flatMap((sf) =>
        r2MemberAccesses(program, sf).map((hit) => `${relative(SERVER_ROOT, sf.fileName)}: ${hit}`),
      );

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
      inferredAlias: "const b = env.BLOBS;\nexport async function f() { await b.put('k', 'plaintext'); }",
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
      pickDestructured: "const b: Pick<R2Bucket, 'put'> = env.BLOBS;\nconst { put } = b;\nput('k', 'v');",
    };
    const good: Record<string, string> = {
      passThrough: "declare function take(b: R2Bucket): void;\ntake(env.BLOBS);",
      optionalPassThrough: "declare function take(b?: R2Bucket): void;\ntake(env.OTHER);",
      unrelatedGet: "const m = new Map<string, string>();\nm.get('k');\nnew Headers().get('x');",
      typeOnly: "export type E = { BLOBS?: R2Bucket };",
      ownStructuralType: "const store = { put: (k: string) => k };\nstore.put('k');",
    };
    const results = r2FixtureHits({ ...prefix(bad, header), ...prefix(good, header) });
    for (const name of Object.keys(bad)) {
      expect(results[name], `fixture "${name}" should be flagged`).not.toEqual([]);
    }
    for (const name of Object.keys(good)) {
      expect(results[name], `fixture "${name}" should pass`).toEqual([]);
    }
  }, 60_000);

  it("never caches authenticated API responses in the service worker", () => {
    const source = readFileSync(join(REPO_ROOT, "public", "sw.js"), "utf8");
    expect(source).toContain('url.pathname.startsWith("/api/")');
    expect(source).toContain('url.pathname.startsWith("/assets/")');
    expect(source).toContain("caches.delete");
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
    const { version } = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    ) as { version: string };
    const changelog = readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8");

    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(newestReleaseInChangelog(changelog)).toBe(version);
  });
});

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

/** tsconfig.server.json, parsed the way tsc reads it. */
function serverTsConfig(): ts.ParsedCommandLine {
  const configPath = join(REPO_ROOT, "tsconfig.server.json");
  const read = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p));
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  return ts.parseJsonConfigFileContent(read.config, ts.sys, REPO_ROOT);
}

const R2_NAME = "R2Bucket";

/**
 * True when `type` is R2Bucket or is BUILT FROM it: a union or intersection
 * containing it, a class/interface that extends it (`interface X extends
 * R2Bucket {}`), or an alias instantiated over it (`Pick<R2Bucket, "put">`,
 * `Omit<...>`, `Readonly<...>`). Recursive with a visited set, because those
 * nest and can be self-referential.
 */
function derivesFromR2Bucket(checker: ts.TypeChecker, type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  if (type.getSymbol()?.getName() === R2_NAME || type.aliasSymbol?.getName() === R2_NAME) return true;
  const related: ts.Type[] = [];
  if (type.isUnionOrIntersection()) related.push(...type.types);
  if (type.aliasTypeArguments) related.push(...type.aliasTypeArguments);
  const objectFlags = (type as ts.ObjectType).objectFlags ?? 0;
  if (objectFlags & ts.ObjectFlags.Reference) {
    related.push((type as ts.TypeReference).target);
    related.push(...checker.getTypeArguments(type as ts.TypeReference));
  }
  if (objectFlags & ts.ObjectFlags.ClassOrInterface) {
    related.push(...(checker.getBaseTypes(type as ts.InterfaceType) ?? []));
  }
  return related.some((t) => derivesFromR2Bucket(checker, t, seen));
}

/** True when any declaration of `symbol` is a member of class/interface R2Bucket. */
function declaredOnR2Bucket(symbol: ts.Symbol | undefined): boolean {
  return (symbol?.getDeclarations() ?? []).some((decl) => {
    const owner = decl.parent;
    return (
      owner !== undefined &&
      (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) &&
      owner.name?.text === R2_NAME
    );
  });
}

/** `node`'s type (minus null/undefined) is, or is built from, R2Bucket. */
function isR2Bucket(checker: ts.TypeChecker, node: ts.Node): boolean {
  return derivesFromR2Bucket(checker, checker.getNonNullableType(checker.getTypeAtLocation(node)));
}

/**
 * The member being reached, resolved by name against the receiver's type.
 * Two independent signals: the receiver derives from R2Bucket, OR the member
 * symbol is DECLARED on R2Bucket — which still holds after the type has been
 * narrowed, mapped or re-wrapped beyond what derivesFromR2Bucket can see,
 * because mapped/inherited members keep their original declarations.
 */
function memberIsR2(checker: ts.TypeChecker, receiver: ts.Expression, name: string | undefined): boolean {
  if (isR2Bucket(checker, receiver)) return true;
  if (name === undefined) return false;
  const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
  const member = checker.getPropertyOfType(type, name);
  if (declaredOnR2Bucket(member)) return true;
  // Third signal: the member's own TYPE is an R2Bucket method's type, even
  // though the member was re-declared elsewhere (`{ put: R2Bucket["put"] }`).
  if (!member) return false;
  const memberType = checker.getNonNullableType(checker.getTypeOfSymbol(member));
  return declaredOnR2Bucket(memberType.getSymbol());
}

function accessedName(checker: ts.TypeChecker, node: ts.ElementAccessExpression): string | undefined {
  const arg = node.argumentExpression;
  if (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg)) return arg.text;
  const t = checker.getTypeAtLocation(arg);
  return t.isStringLiteral() ? t.value : undefined;
}

/**
 * Every member access on an R2Bucket in `sf`: `x.m`, `x[m]`, `x?.m`, and
 * destructuring members out of one (`const { put } = x`). Calls are the
 * dangerous case, but banning access is both simpler and stricter — there
 * is no legitimate reason to read a bucket member outside storage/.
 */
function r2MemberAccesses(program: ts.Program, sf: ts.SourceFile): string[] {
  const checker = program.getTypeChecker();
  const hits: string[] = [];
  const record = (node: ts.Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push(`line ${line + 1}: ${node.getText(sf).split("\n")[0]}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && memberIsR2(checker, node.expression, node.name.text)) {
      record(node);
    } else if (
      ts.isElementAccessExpression(node) &&
      memberIsR2(checker, node.expression, accessedName(checker, node))
    ) {
      record(node);
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      const init = node.initializer;
      const names = node.name.elements.map((el) => {
        const key = el.propertyName ?? el.name;
        return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
      });
      if (isR2Bucket(checker, init) || names.some((n) => memberIsR2(checker, init, n))) record(node);
    }
    ts.forEachChild(node, visit);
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
 * run the detector over each. Also asserts the fixtures compile cleanly: a
 * fixture that failed to type-check could make R2Bucket resolve to `any`
 * and the "should be flagged" cases pass for the wrong reason.
 */
function r2FixtureHits(fixtures: Record<string, string>): Record<string, string[]> {
  const { options } = serverTsConfig();
  const dir = join(SERVER_ROOT, "__arch_fixtures__");
  const pathOf = (name: string) => join(dir, `${name}.ts`);
  const virtual = new Map(Object.entries(fixtures).map(([name, src]) => [pathOf(name), src]));
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (f) => virtual.has(f) || fileExists.call(host, f);
  host.readFile = (f) => virtual.get(f) ?? readFile.call(host, f);
  host.getSourceFile = (f, lang, onError, create) => {
    const src = virtual.get(f);
    return src === undefined
      ? getSourceFile.call(host, f, lang, onError, create)
      : ts.createSourceFile(f, src, lang, true);
  };
  const program = ts.createProgram([...virtual.keys()], options, host);
  const out: Record<string, string[]> = {};
  for (const name of Object.keys(fixtures)) {
    const sf = program.getSourceFile(pathOf(name))!;
    const errors = program.getSemanticDiagnostics(sf).concat(program.getSyntacticDiagnostics(sf));
    expect(
      errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
      `fixture "${name}" must type-check`,
    ).toEqual([]);
    out[name] = r2MemberAccesses(program, sf);
  }
  return out;
}
