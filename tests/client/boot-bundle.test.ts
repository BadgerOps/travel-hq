// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "vite";

const REPO_ROOT = process.cwd();

/**
 * Extract static `import ... from "..."` and side-effect `import "..."`
 * module specifiers from a TypeScript/TSX source file (ignoring dynamic
 * `import("...")` expressions).
 */
function staticImportSpecifiers(source: string): string[] {
  const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const withoutLineComments = withoutBlockComments.replace(/^\s*\/\/.*$/gm, "");
  const specifiers: string[] = [];
  const staticImportRe =
    /(?:^|[\n;])\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const match of withoutLineComments.matchAll(staticImportRe)) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

describe("SPA boot bundle excludes cold auth, invite, and upgrade flows", () => {
  it("does not statically import cold UI components or auth.css in boot entry files", () => {
    const bootFiles = [
      "src/client/main.tsx",
      "src/client/components/AuthGate.tsx",
      "src/client/api/billing.tsx",
    ];
    const forbidden = [
      "InviteLanding",
      "MagicSignInLanding",
      "SignInScreen",
      "UpgradeModal",
      "auth.css",
    ];

    for (const relPath of bootFiles) {
      const source = readFileSync(join(REPO_ROOT, relPath), "utf8");
      const specifiers = staticImportSpecifiers(source);
      for (const spec of specifiers) {
        for (const banned of forbidden) {
          expect(
            spec,
            `${relPath} must not statically import ${banned} (found "${spec}")`,
          ).not.toContain(banned);
        }
      }
    }
  });

  it("emits separate async chunks for cold flows and excludes them and auth.css from entry assets", async () => {
    const result = await build({
      configFile: join(REPO_ROOT, "vite.config.ts"),
      logLevel: "silent",
      build: {
        write: false,
      },
    });

    const outputs = Array.isArray(result) ? result : [result];
    const items = outputs.flatMap((bundle) => ("output" in bundle ? bundle.output : []));

    const entryChunk = items.find((item) => item.type === "chunk" && item.isEntry);
    expect(entryChunk, "expected a production entry JS chunk").toBeDefined();
    if (!entryChunk || entryChunk.type !== "chunk") return;

    const normalize = (id: string) => id.replace(/\\/g, "/");
    const entryModules = entryChunk.moduleIds.map(normalize);

    const excludedFromEntry = [
      "src/client/components/InviteLanding.tsx",
      "src/client/components/auth/MagicSignInLanding.tsx",
      "src/client/components/auth/SignInScreen.tsx",
      "src/client/components/UpgradeModal.tsx",
      "src/client/lib/webauthn.ts",
      "src/client/lib/auth-error.ts",
      "src/client/lib/auth-sync.ts",
    ];

    for (const excluded of excludedFromEntry) {
      expect(
        entryModules.some((id) => id.endsWith(excluded)),
        `entry chunk ${entryChunk.fileName} must not bundle ${excluded}`,
      ).toBe(false);
    }

    const asyncChunks = items.filter((item) => item.type === "chunk" && !item.isEntry);
    const requiredAsyncModules = [
      "src/client/components/InviteLanding.tsx",
      "src/client/components/auth/MagicSignInLanding.tsx",
      "src/client/components/auth/SignInScreen.tsx",
      "src/client/components/UpgradeModal.tsx",
    ];

    for (const mod of requiredAsyncModules) {
      const owner = asyncChunks.find(
        (chunk) =>
          chunk.type === "chunk" && chunk.moduleIds.some((id) => normalize(id).endsWith(mod)),
      );
      expect(owner, `expected a separate async chunk for ${mod}`).toBeDefined();
    }

    const entryCss = items.find(
      (item) => item.type === "asset" && /^assets\/index-.*\.css$/.test(item.fileName),
    );
    expect(entryCss, "expected a production entry CSS asset").toBeDefined();
    if (!entryCss || entryCss.type !== "asset") return;

    const entryCssText =
      typeof entryCss.source === "string"
        ? entryCss.source
        : Buffer.from(entryCss.source).toString("utf8");
    expect(entryCssText).not.toContain(".auth-page");
    expect(entryCssText).not.toContain(".auth-card");
    expect(entryCssText).not.toContain(".auth-topbar");

    const separateAuthCss = items.find(
      (item) =>
        item.type === "asset" &&
        item.fileName.endsWith(".css") &&
        item.fileName !== entryCss.fileName &&
        (typeof item.source === "string"
          ? item.source
          : Buffer.from(item.source).toString("utf8")
        ).includes(".auth-page"),
    );
    expect(
      separateAuthCss,
      "expected auth.css to be emitted in a separate CSS asset",
    ).toBeDefined();
  }, 30_000);
});
