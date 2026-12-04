/**
 * Shared appearance catalog for Travel HQ — Aurora Field in Light and Dark modes.
 *
 * Kept dependency-free so both the Worker (Zod validation, D1 persistence) and
 * the browser bundle (CSS variable application, Appearance picker) share one
 * exact allowlist.
 */
export const DEFAULT_THEME_ID = "light" as const;

export const THEME_IDS = ["light", "dark"] as const;

export type ThemeId = (typeof THEME_IDS)[number];
export type ThemeMode = "light" | "dark";
export type ThemeTexture = "led-matrix";

export type ThemeDefinition = {
  id: ThemeId;
  name: string;
  description: string;
  mode: ThemeMode;
  fx: ThemeTexture;
  stops: readonly [string, string, string, string, string];
  /** Core interface colors; client token generator derives full tonal ramps. */
  bg: string;
  surface: string;
  surface2: string;
  text: string;
  accent: string;
  accent2: string;
  /** Ambient focal surface fills (active/idle trip heroes & auth gate). */
  heroBg: string;
  heroIdleBg: string;
  /** Used for <meta name="theme-color"> so PWA / mobile browser chrome matches. */
  themeColor: string;
};

const THEME_ID_SET: ReadonlySet<string> = new Set(THEME_IDS);

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && THEME_ID_SET.has(value);
}

export const THEMES: readonly ThemeDefinition[] = [
  {
    id: "light",
    name: "Light",
    description: "Aurora Field · Glacial sky & boreal mint",
    mode: "light",
    fx: "led-matrix",
    stops: ["#89addb", "#9ac69d", "#477e48", "#0e251a", "#050707"],
    bg: "#edf4f5",
    surface: "#f8fcfc",
    surface2: "#dfecea",
    text: "#0b1e16",
    accent: "#1b5e3c",
    accent2: "#2a668a",
    heroBg: "linear-gradient(135deg, #b8d6f0 0%, #b5dbbf 54%, #dff0ec 100%)",
    heroIdleBg: "linear-gradient(135deg, #d4e6f4 0%, #e7f3ee 100%)",
    themeColor: "#edf4f5",
  },
  {
    id: "dark",
    name: "Dark",
    description: "Aurora Field · Midnight pine & soft mint",
    mode: "dark",
    fx: "led-matrix",
    stops: ["#050707", "#0e251a", "#26543d", "#477e48", "#9ac69d"],
    bg: "#08130e",
    surface: "#10221a",
    surface2: "#172f24",
    text: "#ebf4ef",
    accent: "#9ac69d",
    accent2: "#89addb",
    heroBg: "linear-gradient(135deg, #1b3d3b 0%, #153427 52%, #0a1a13 100%)",
    heroIdleBg: "linear-gradient(135deg, #132c22 0%, #0a1812 100%)",
    themeColor: "#08130e",
  },
] as const;

export const THEME_BY_ID: Readonly<Record<ThemeId, ThemeDefinition>> = Object.fromEntries(
  THEMES.map((t) => [t.id, t]),
) as Record<ThemeId, ThemeDefinition>;
