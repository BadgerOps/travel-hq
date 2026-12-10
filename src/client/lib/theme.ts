import { useEffect, useState } from "react";
import {
  DEFAULT_THEME_ID,
  THEME_BY_ID,
  isThemeId,
  type ThemeDefinition,
  type ThemeId,
} from "../../shared/themes.js";

export const THEME_STORAGE_KEY = "travelhq.theme";
export const THEME_BOOT_KEY = "travelhq.themeBoot";

type Rgb = [number, number, number];

function parseHex(hex: string): Rgb {
  const clean = hex.replace("#", "");
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex([r, g, b]: Rgb): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return "#" + [clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

/** Linear RGB blend: weight=1 returns `a`, weight=0 returns `b`. */
function mix(a: string, b: string, weightA: number): string {
  const [r1, g1, b1] = parseHex(a);
  const [r2, g2, b2] = parseHex(b);
  const w2 = 1 - weightA;
  return toHex([r1 * weightA + r2 * w2, g1 * weightA + g2 * w2, b1 * weightA + b2 * w2]);
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** WCAG 2.2 relative luminance for an sRGB 6-digit hex color. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.2 contrast ratio between two sRGB hex colors (1 to 21). */
export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * Finds the smallest blend weight in [initialWeight, 1] mixing `fgHex` toward
 * `bgHex` whose rounded hex achieves at least `minRatio` against every surface.
 */
export function solveContrastMix(
  fgHex: string,
  bgHex: string,
  surfaces: readonly string[],
  minRatio: number,
  initialWeight: number,
): string {
  const passes = (hex: string) =>
    surfaces.every((surface) => contrastRatio(hex, surface) >= minRatio);

  const initial = mix(fgHex, bgHex, initialWeight);
  if (passes(initial)) return initial;
  if (!passes(fgHex)) return fgHex;

  let lo = initialWeight;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (passes(mix(fgHex, bgHex, mid))) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return mix(fgHex, bgHex, hi);
}

/**
 * Generates the complete set of Nocturne-compatible CSS custom properties for
 * any theme definition. Both dark and light themes preserve the semantic ramp
 * contract (`100` = highest-contrast foreground, `800/900` = subtle pill/border
 * fills) so every component remains WCAG AA readable with zero per-theme hacks.
 */
export function buildThemeVars(theme: ThemeDefinition): Record<string, string> {
  const isLight = theme.mode === "light";
  const surfaces = [theme.bg, theme.surface, theme.surface2] as const;

  const accentRamp = (color: string) =>
    isLight
      ? {
          100: mix(color, "#000000", 0.62),
          200: mix(color, "#000000", 0.78),
          300: mix(color, "#000000", 0.88),
          400: mix(color, theme.bg, 0.92),
          500: color,
          600: mix(color, theme.bg, 0.52),
          700: mix(color, theme.bg, 0.3),
          800: mix(color, theme.bg, 0.19),
          900: mix(color, theme.bg, 0.1),
        }
      : {
          100: mix(color, "#ffffff", 0.16),
          200: mix(color, "#ffffff", 0.52),
          300: mix(color, "#ffffff", 0.74),
          400: mix(color, "#ffffff", 0.88),
          500: color,
          600: mix(color, theme.bg, 0.78),
          700: mix(color, theme.bg, 0.44),
          800: mix(color, theme.bg, 0.34),
          900: mix(color, theme.bg, 0.18),
        };

  const a1 = accentRamp(theme.accent);
  const a2 = accentRamp(theme.accent2);

  const textSecondary = solveContrastMix(theme.text, theme.bg, surfaces, 7.0, 0.78);
  const textMuted = solveContrastMix(theme.text, theme.bg, surfaces, 4.6, 0.62);

  const neutral = {
    100: mix(theme.text, theme.bg, 0.96),
    200: mix(theme.text, theme.bg, 0.88),
    300: mix(theme.text, theme.bg, 0.76),
    400: solveContrastMix(theme.text, theme.bg, surfaces, 5.4, 0.64),
    500: solveContrastMix(theme.text, theme.bg, surfaces, 4.9, 0.56),
    600: solveContrastMix(theme.text, theme.bg, surfaces, 4.55, 0.48),
    700: mix(theme.text, theme.bg, 0.28),
    800: mix(theme.text, theme.bg, 0.16),
    900: mix(theme.text, theme.bg, 0.08),
  };

  const status = isLight
    ? {
        warn: "#8a560b",
        warnBg: "rgba(138, 86, 11, 0.11)",
        danger: "#b33636",
        dangerBg: "rgba(179, 54, 54, 0.11)",
        ok: "#1c6e44",
        okBg: "rgba(28, 110, 68, 0.11)",
        shared: "#1f56ab",
        sharedBg: "rgba(31, 86, 171, 0.11)",
      }
    : {
        warn: "#d9b98a",
        warnBg: "rgba(217, 185, 138, 0.12)",
        danger: "#e58a8a",
        dangerBg: "rgba(229, 138, 138, 0.12)",
        ok: "#88cfa6",
        okBg: "rgba(136, 207, 166, 0.12)",
        shared: "#8eb8ff",
        sharedBg: "rgba(142, 184, 255, 0.13)",
      };

  const shadows = isLight
    ? {
        sm: `0 0 0 1px ${rgba(theme.text, 0.13)}, 0 1px 2px ${rgba(theme.text, 0.05)}`,
        md: `0 0 0 1px ${rgba(theme.text, 0.16)}, 0 8px 22px ${rgba(theme.text, 0.1)}`,
        lg: `0 0 0 1px ${rgba(theme.text, 0.2)}, 0 18px 42px ${rgba(theme.text, 0.16)}`,
      }
    : {
        sm: `0 0 0 1px ${neutral[800]}`,
        md: `0 0 0 1px ${neutral[700]}, 0 6px 18px rgba(0, 0, 0, 0.55)`,
        lg: `0 0 0 1px ${neutral[500]}, 0 16px 40px rgba(0, 0, 0, 0.65)`,
      };

  return {
    "--color-bg": theme.bg,
    "--color-surface": theme.surface,
    "--color-surface-2": theme.surface2,
    "--color-text": theme.text,
    "--color-text-secondary": textSecondary,
    "--color-text-muted": textMuted,
    "--color-accent": theme.accent,
    "--color-accent-2": theme.accent2,
    "--color-divider": rgba(theme.text, isLight ? 0.15 : 0.16),
    "--color-control-border": mix(theme.text, theme.bg, 0.52),

    "--color-neutral-100": neutral[100],
    "--color-neutral-200": neutral[200],
    "--color-neutral-300": neutral[300],
    "--color-neutral-400": neutral[400],
    "--color-neutral-500": neutral[500],
    "--color-neutral-600": neutral[600],
    "--color-neutral-700": neutral[700],
    "--color-neutral-800": neutral[800],
    "--color-neutral-900": neutral[900],

    "--color-accent-100": a1[100],
    "--color-accent-200": a1[200],
    "--color-accent-300": a1[300],
    "--color-accent-400": a1[400],
    "--color-accent-500": a1[500],
    "--color-accent-600": a1[600],
    "--color-accent-700": a1[700],
    "--color-accent-800": a1[800],
    "--color-accent-900": a1[900],

    "--color-accent-2-100": a2[100],
    "--color-accent-2-200": a2[200],
    "--color-accent-2-300": a2[300],
    "--color-accent-2-400": a2[400],
    "--color-accent-2-500": a2[500],
    "--color-accent-2-600": a2[600],
    "--color-accent-2-700": a2[700],
    "--color-accent-2-800": a2[800],
    "--color-accent-2-900": a2[900],

    "--color-section": theme.stops[1],
    "--color-section-glow": theme.stops[2],
    "--color-section-ghost": isLight
      ? mix(theme.stops[3], theme.bg, 0.28)
      : mix(theme.stops[2], theme.bg, 0.55),

    "--color-warn": status.warn,
    "--color-warn-bg": status.warnBg,
    "--color-danger": status.danger,
    "--color-danger-bg": status.dangerBg,
    "--color-ok": status.ok,
    "--color-ok-bg": status.okBg,
    "--color-shared": status.shared,
    "--color-shared-bg": status.sharedBg,

    "--shadow-sm": shadows.sm,
    "--shadow-md": shadows.md,
    "--shadow-lg": shadows.lg,

    "--theme-hero-bg": theme.heroBg,
    "--theme-hero-idle-bg": theme.heroIdleBg,
    "--theme-s0": theme.stops[0],
    "--theme-s1": theme.stops[1],
    "--theme-s2": theme.stops[2],
    "--theme-s3": theme.stops[3],
    "--theme-s4": theme.stops[4],
  };
}

const currentThemeState = {
  id: readStoredThemeId() ?? DEFAULT_THEME_ID,
};
const listeners = new Set<() => void>();

export function readStoredThemeId(): ThemeId | null {
  try {
    const raw = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
    return isThemeId(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function getActiveThemeId(): ThemeId {
  return currentThemeState.id;
}

export function applyTheme(themeId: ThemeId, options: { persist?: boolean } = {}): void {
  const { persist = true } = options;
  const theme = THEME_BY_ID[themeId] ?? THEME_BY_ID[DEFAULT_THEME_ID];
  currentThemeState.id = theme.id;

  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.theme = theme.id;
    root.dataset.themeMode = theme.mode;
    root.dataset.themeFx = theme.fx;
    root.style.colorScheme = theme.mode;

    const vars = buildThemeVars(theme);
    for (const [key, value] of Object.entries(vars)) {
      root.style.setProperty(key, value);
    }

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = theme.themeColor;
  }

  if (persist) {
    try {
      globalThis.localStorage?.setItem(THEME_STORAGE_KEY, theme.id);
      globalThis.localStorage?.setItem(
        THEME_BOOT_KEY,
        JSON.stringify({
          id: theme.id,
          mode: theme.mode,
          fx: theme.fx,
          bg: theme.bg,
          text: theme.text,
          themeColor: theme.themeColor,
        }),
      );
    } catch {
      // Private mode or storage unavailable: stay in-memory.
    }
  }

  for (const listener of listeners) listener();
}

export function initTheme(): ThemeId {
  const initial = readStoredThemeId() ?? DEFAULT_THEME_ID;
  applyTheme(initial, { persist: false });
  return initial;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTheme(): ThemeId {
  const [themeId, setThemeId] = useState<ThemeId>(() => getActiveThemeId());
  useEffect(() => {
    setThemeId(getActiveThemeId());
    return subscribeTheme(() => setThemeId(getActiveThemeId()));
  }, []);
  return themeId;
}
