import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const CLIENT_ROOT = join(process.cwd(), "src/client");

function collectFiles(dir: string, ext: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectFiles(full, ext));
    } else if (entry.endsWith(ext)) {
      results.push(full);
    }
  }
  return results.sort();
}

function collectCssFiles(dir: string): string[] {
  return collectFiles(dir, ".css");
}

function extractMediaBlock(css: string, mediaPrelude: string): string | null {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const startIndex = stripped.indexOf(mediaPrelude);
  if (startIndex === -1) return null;
  const openBraceIndex = stripped.indexOf("{", startIndex + mediaPrelude.length);
  if (openBraceIndex === -1) return null;

  let depth = 0;
  for (let i = openBraceIndex; i < stripped.length; i += 1) {
    if (stripped[i] === "{") {
      depth += 1;
    } else if (stripped[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return stripped.slice(openBraceIndex + 1, i);
      }
    }
  }
  return null;
}

describe("client stylesheet accessibility invariants (WCAG 1.4.4 & 1.4.10)", () => {
  const cssFiles = collectCssFiles(CLIENT_ROOT);

  it("defines a semantic rem typography token scale in src/client/styles.css", () => {
    const stylesCss = readFileSync(join(CLIENT_ROOT, "styles.css"), "utf8");
    const tokens = [
      "--text-2xs",
      "--text-xs",
      "--text-sm",
      "--text-md",
      "--text-base",
      "--text-lg",
      "--text-xl",
      "--text-2xl",
      "--text-3xl",
      "--text-4xl",
      "--text-5xl",
    ];
    for (const token of tokens) {
      expect(stylesCss).toMatch(new RegExp(`${token}:\\s*[0-9.]+rem;`));
    }
  });

  it("contains zero fixed px font-size declarations across all client stylesheets", () => {
    expect(cssFiles.length).toBeGreaterThanOrEqual(14);
    const violations: string[] = [];
    for (const file of cssFiles) {
      const content = readFileSync(file, "utf8");
      const lines = content.split("\n");
      lines.forEach((line, idx) => {
        if (/font-size\s*:[^;]*\b\d+(\.\d+)?px\b/i.test(line)) {
          violations.push(`${relative(process.cwd(), file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("overrides .table-scroll to overflow: visible under @media print in packet.css", () => {
    const packetCss = readFileSync(join(CLIENT_ROOT, "trip/packet.css"), "utf8");
    const printBlockIndex = packetCss.indexOf("@media print");
    expect(printBlockIndex).toBeGreaterThan(-1);
    const printBlock = packetCss.slice(printBlockIndex);
    expect(printBlock).toMatch(/\.table-scroll\s*\{\s*overflow:\s*visible;\s*\}/);
  });

  it("resets .auth-hero min-height and flex growth under @media (max-width: 860px) in auth.css", () => {
    const authCss = readFileSync(join(CLIENT_ROOT, "components/auth/auth.css"), "utf8");
    const mobileBlock = extractMediaBlock(authCss, "@media (max-width: 860px)");
    expect(mobileBlock).not.toBeNull();
    const heroMatch = (mobileBlock ?? "").match(/\.auth-hero\s*\{([^}]*)\}/);
    expect(heroMatch).not.toBeNull();
    const heroRules = heroMatch?.[1] ?? "";
    expect(heroRules).toMatch(/min-height:\s*(?:0|auto)\s*;/);
    expect(heroRules).toMatch(/flex:\s*(?:0\s+0\s+auto|none)\s*;/);
    const mainHeroMatch = (mobileBlock ?? "").match(/\.auth-main--hero\s*\{([^}]*)\}/);
    expect(mainHeroMatch).not.toBeNull();
    expect(mainHeroMatch?.[1] ?? "").toMatch(/justify-content:\s*flex-start\s*;/);
  });

  it("defines shared responsive .form-grid rules and eliminates inline 1fr 1fr form grids", () => {
    const stylesCss = readFileSync(join(CLIENT_ROOT, "styles.css"), "utf8");
    expect(stylesCss).toMatch(
      /\.form-grid[\s\S]*?grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*12rem\),\s*1fr\)\);[\s\S]*?gap:\s*12px;/,
    );
    expect(stylesCss).toMatch(/\.form-grid\s*>\s*\*[\s\S]*?min-width:\s*0;/);
    expect(stylesCss).toMatch(/\.booking-fields--datetime/);

    const migratedForms = [
      "components/TripForm.tsx",
      "imports/CreateImportedTripDialog.tsx",
      "components/ChecklistTaskDialog.tsx",
      "components/PersonFields.tsx",
      "cards/CardForm.tsx",
      "cards/PerkForm.tsx",
    ];
    for (const relPath of migratedForms) {
      const source = readFileSync(join(CLIENT_ROOT, relPath), "utf8");
      expect(source, `${relPath} should not hardcode inline 1fr 1fr grids`).not.toMatch(
        /gridTemplateColumns:\s*["']1fr 1fr["']/,
      );
      expect(source, `${relPath} should use .form-grid`).toContain('className="form-grid"');
    }
  });

  it("has no inline fixed-fraction grid columns anywhere in client components", () => {
    // A hardcoded "1fr 1fr" (or "2fr 1fr", "1fr 1fr 1fr", ...) never collapses
    // on narrow screens or at 200% zoom. Responsive patterns (repeat(auto-fit,
    // minmax(...)), minmax(...), auto) are fine; use .form-grid for forms.
    const fixedFractions = /gridTemplateColumns:\s*["'`](?:\s*\d*\.?\d+fr){2,}\s*["'`]/;
    const offenders = collectFiles(CLIENT_ROOT, ".tsx")
      .filter((file) => fixedFractions.test(readFileSync(file, "utf8")))
      .map((file) => relative(CLIENT_ROOT, file));
    expect(offenders).toEqual([]);
  });
});
