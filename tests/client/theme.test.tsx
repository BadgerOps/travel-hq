import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppearanceCard } from "../../src/client/components/AppearanceCard.js";
import { IdentityProvider } from "../../src/client/api/identity.js";
import {
  THEME_BOOT_KEY,
  THEME_STORAGE_KEY,
  applyTheme,
  buildThemeVars,
  contrastRatio,
  getActiveThemeId,
} from "../../src/client/lib/theme.js";
import { PERSON_CHIP_PALETTE } from "../../src/client/components/PersonChip.js";
import { DEFAULT_THEME_ID, THEMES } from "../../src/shared/themes.js";

function resolveCssVar(value: string, vars: Record<string, string>): string {
  const match = /^var\((--[^)]+)\)$/.exec(value.trim());
  if (!match) return value;
  const resolved = vars[match[1]!];
  if (!resolved) {
    throw new Error(`Missing CSS custom property ${match[1]} in buildThemeVars output`);
  }
  return resolved;
}

describe("theme engine & AppearanceCard", () => {
  beforeEach(() => {
    localStorage.clear();
    applyTheme(DEFAULT_THEME_ID, { persist: false });
  });

  it("applies Aurora Field Light and Dark modes with CSS vars, metadata, and localStorage boot snapshot", () => {
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }

    applyTheme("dark");

    expect(getActiveThemeId()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themeMode).toBe("dark");
    expect(document.documentElement.dataset.themeFx).toBe("led-matrix");
    expect(document.documentElement.style.getPropertyValue("--color-bg")).toBe("#08130e");
    expect(meta.content).toBe("#08130e");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(JSON.parse(localStorage.getItem(THEME_BOOT_KEY) ?? "{}")).toMatchObject({
      id: "dark",
      mode: "dark",
      fx: "led-matrix",
    });

    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.themeMode).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--color-bg")).toBe("#edf4f5");
  });

  it("renders Light and Dark options and syncs selection via PATCH /api/account", async () => {
    const user = userEvent.setup();
    const update = vi.fn().mockResolvedValue({
      userId: "u1",
      email: "ava@example.com",
      displayName: "Ava",
      theme: "dark",
    });

    render(<AppearanceCard api={{ account: { update } }} />);

    const group = screen.getByRole("group", { name: "Appearance mode" });
    expect(group.querySelectorAll("button")).toHaveLength(THEMES.length);
    expect(THEMES.map((t) => t.id)).toEqual(["light", "dark"]);

    await user.click(screen.getByRole("button", { name: /Dark/i }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themeMode).toBe("dark");
    expect(update).toHaveBeenCalledWith({ theme: "dark" });
    expect(await screen.findByText(/Saved Dark mode to your account/i)).toBeInTheDocument();
  });

  it("hydrates the user's D1-persisted theme when IdentityProvider loads /api/me", async () => {
    const me = vi.fn().mockResolvedValue({
      userId: "u1",
      email: "ava@example.com",
      householdId: "hh-1",
      role: "owner",
      displayName: "Ava",
      theme: "dark",
    });

    render(
      <IdentityProvider api={{ me }}>
        <div>ready</div>
      </IdentityProvider>,
    );

    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe("dark");
    });
    expect(document.documentElement.dataset.themeMode).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("emits --color-control-border with at least 3.0:1 contrast on all surfaces while preserving --color-divider", () => {
    for (const theme of THEMES) {
      const vars = buildThemeVars(theme);
      const border = vars["--color-control-border"];
      expect(border).toMatch(/^#[0-9a-f]{6}$/i);
      expect(vars["--color-divider"]).toMatch(/^rgba\(/);
      expect(contrastRatio(border, vars["--color-bg"])).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(border, vars["--color-surface"])).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(border, vars["--color-surface-2"])).toBeGreaterThanOrEqual(3.0);

      applyTheme(theme.id, { persist: false });
      expect(document.documentElement.style.getPropertyValue("--color-control-border")).toBe(
        border,
      );
    }
  });

  it.each(THEMES)(
    "meets WCAG 2.2 AA (>= 4.5:1) contrast for semantic text tokens, text-bearing neutral steps, tags, and PersonChip pairs in $id theme",
    (theme) => {
      const vars = buildThemeVars(theme);
      const surfaces = ["--color-bg", "--color-surface", "--color-surface-2"] as const;
      const hexPattern = /^#[0-9a-f]{6}$/i;

      // Semantic text tokens must be opaque 6-digit hex colors (no alpha compositing).
      expect(vars["--color-text-secondary"]).toMatch(hexPattern);
      expect(vars["--color-text-muted"]).toMatch(hexPattern);

      const textTokens = [
        "--color-text",
        "--color-text-secondary",
        "--color-text-muted",
        "--color-neutral-100",
        "--color-neutral-200",
        "--color-neutral-300",
        "--color-neutral-400",
        "--color-neutral-500",
        "--color-neutral-600",
      ] as const;

      for (const token of textTokens) {
        const fg = vars[token]!;
        expect(fg).toMatch(hexPattern);
        for (const surfaceToken of surfaces) {
          const bg = vars[surfaceToken]!;
          const ratio = contrastRatio(fg, bg);
          expect(
            ratio,
            `${theme.id}: ${token} (${fg}) on ${surfaceToken} (${bg}) was ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }

      // Every PersonChip avatar pair must achieve >= 4.5:1 for 10px initials.
      for (const [index, entry] of PERSON_CHIP_PALETTE.entries()) {
        const bg = resolveCssVar(entry.bg, vars);
        const fg = resolveCssVar(entry.fg, vars);
        const ratio = contrastRatio(fg, bg);
        expect(
          ratio,
          `${theme.id}: PERSON_CHIP_PALETTE[${index}] (${fg} on ${bg}) was ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      // Core tag token pairs must also achieve >= 4.5:1.
      const tagPairs = [
        ["--color-accent-100", "--color-accent-800"],
        ["--color-accent-2-100", "--color-accent-2-800"],
        ["--color-neutral-100", "--color-neutral-800"],
      ] as const;
      for (const [fgToken, bgToken] of tagPairs) {
        const ratio = contrastRatio(vars[fgToken]!, vars[bgToken]!);
        expect(
          ratio,
          `${theme.id}: ${fgToken} on ${bgToken} was ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    },
  );
});
