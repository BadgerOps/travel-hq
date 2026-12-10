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
  getActiveThemeId,
} from "../../src/client/lib/theme.js";
import { DEFAULT_THEME_ID, THEMES } from "../../src/shared/themes.js";

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const n = parseInt(clean, 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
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
});
