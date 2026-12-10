import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const CLIENT_ROOT = join(process.cwd(), "src/client");

function collectCssFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectCssFiles(full));
    } else if (entry.endsWith(".css")) {
      results.push(full);
    }
  }
  return results.sort();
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
});
